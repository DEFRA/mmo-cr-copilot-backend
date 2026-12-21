import Boom from '@hapi/boom'

import {
  PROJECT_ROLES,
  assertProjectRole,
  loadProject,
  requireDashboardAdmin,
  requireUser,
  resolveProjectRole
} from '#/common/helpers/project-access.js'
import {
  AI_NATIVE_JIRA_KEY_MESSAGE,
  JIRA_KEY_REQUIRED_MESSAGE,
  complexityModelSchema,
  hasRequiredJiraKey,
  projectCreateSchema,
  projectPayloadsQuerySchema,
  projectSlugParamSchema,
  projectSprintsQuerySchema,
  projectUpdateSchema,
  sprintCalendarSchema,
  sprintSourceSchema
} from '#/schemas/project.js'
import { AUDIT_ACTIONS, AUDIT_ENTITIES } from '#/schemas/audit-log.js'
import {
  PROJECT_SLUG_CONFLICT_MESSAGE,
  createProject,
  deleteProject,
  findProject,
  findProjectPayloads,
  resolveProjectSprints,
  listProjects,
  setSprintCalendar,
  setSprintSource,
  updateProject
} from '#/services/projects.js'
import {
  discoverProjectBoards,
  ensureProjectBoard
} from '#/services/jira-boards.js'
import { refreshSprintCache } from '#/services/jira-sprints.js'
import { projectJiraKeys } from '#/services/jira-scope.js'
import { logWarn } from '#/common/helpers/logging/trace-log.js'
import { recordAuditEvent } from '#/services/audit-logs.js'
import {
  deleteMappingsForProject,
  invalidateRoleCache
} from '#/services/role-mappings.js'
import {
  DEFAULT_COMPLEXITY_MODEL,
  recomputeComplexity
} from '#/services/complexity.js'

const statusCreated = 201
const statusNoContent = 204
const PROJECT_PATH = '/api/projects/{slug}'

const actorOf = (user) => ({ oid: user.oid, name: user.name })

async function auditProject(request, user, action, after, before) {
  const slug = after?.slug ?? before?.slug
  const pick = (p) =>
    p && {
      name: p.name,
      type: p.type,
      jiraKey: p.jira?.projectKeys?.[0] ?? null
    }
  await recordAuditEvent(
    request.db,
    {
      action,
      entity: 'project',
      entityId: slug,
      projectSlug: slug,
      summary: `Project ${slug}: ${action.replace('project.', '').replace('.', ' ')}`,
      before: pick(before),
      after: pick(after),
      actor: actorOf(user)
    },
    request.logger
  )
}

// The project named in the path, if it exists and the caller may read it.
async function readableProject(request) {
  return (await loadProject(request)).project
}

// Discovery never fails the request that triggered it.
function detectBoardInBackground(request, project) {
  void ensureProjectBoard({
    db: request.db,
    client: request.server.jira,
    project,
    logger: request.logger,
    force: true
  })
}

function refreshSprintsInBackground(request, boardId) {
  refreshSprintCache({
    db: request.db,
    client: request.server.jira,
    boardId
  }).catch((err) => {
    logWarn({
      logger: request.logger,
      journey: 'JIRA',
      entity: 'BOARD-SPRINTS',
      fn: 'refreshSprintsInBackground',
      message: 'FAILURE',
      data: { errorCode: err?.code ?? err?.name },
      event: {
        category: 'api',
        action: 'jira-sprints',
        outcome: 'failure',
        reason: 'sprints-unavailable'
      }
    })
  })
}

function logBoardsUnavailable(request, err) {
  logWarn({
    logger: request.logger,
    journey: 'JIRA',
    entity: 'BOARDS',
    fn: 'logBoardsUnavailable',
    message: 'FAILURE',
    data: { errorCode: err?.code ?? err?.name },
    event: {
      category: 'api',
      action: 'jira-boards',
      outcome: 'failure',
      reason: 'boards-unavailable'
    }
  })
}

const NOT_A_PROJECT_BOARD = 'That board is not a scrum board of this project'
const HTTP_NOT_FOUND = 404

async function discoverOrBadGateway(request, project) {
  try {
    return await discoverProjectBoards(
      request.server.jira,
      projectJiraKeys(project)
    )
  } catch (err) {
    logBoardsUnavailable(request, err)
    throw Boom.badGateway('Jira boards are unavailable')
  }
}

// A board only the admin may choose: a scrum board of one of the project's Jira keys.
async function verifyBoard(request, project, boardId) {
  const jira = request.server.jira
  try {
    const board = await jira.getBoard(boardId)
    const boards = await discoverProjectBoards(jira, projectJiraKeys(project))
    if (board?.type !== 'scrum' || !boards.some((b) => b.id === boardId)) {
      throw Boom.badRequest(NOT_A_PROJECT_BOARD)
    }
    return { id: board.id, label: board.label }
  } catch (err) {
    if (err.isBoom) {
      throw err
    }
    if (err.status === HTTP_NOT_FOUND) {
      throw Boom.badRequest(NOT_A_PROJECT_BOARD)
    }
    logBoardsUnavailable(request, err)
    throw Boom.badGateway('Jira boards are unavailable')
  }
}

const presentProject = (project, role) => ({ ...project, role })

// A set Jira key may change but not be removed; the type rule is checked against the project as it will be stored.
function assertJiraKeyRule(existing, changes) {
  const storedKeys = existing?.jira?.projectKeys ?? []
  const requestedKeys = changes.jira?.projectKeys
  if (storedKeys.length > 0 && requestedKeys?.length === 0) {
    throw Boom.badRequest(JIRA_KEY_REQUIRED_MESSAGE)
  }
  const resulting = {
    type: changes.type ?? existing?.type,
    jira: { projectKeys: requestedKeys ?? storedKeys }
  }
  if (!hasRequiredJiraKey(resulting)) {
    throw Boom.badRequest(AI_NATIVE_JIRA_KEY_MESSAGE)
  }
}

export const projectsRoutes = [
  {
    method: 'GET',
    path: '/api/projects/{slug}/complexity-model',
    options: { validate: { params: projectSlugParamSchema } },
    handler: async (request, h) => {
      const project = await readableProject(request)
      return h.response(project.complexity ?? DEFAULT_COMPLEXITY_MODEL)
    }
  },
  {
    method: 'PUT',
    path: '/api/projects/{slug}/complexity-model',
    options: {
      validate: {
        params: projectSlugParamSchema,
        payload: complexityModelSchema
      }
    },
    handler: async (request, h) => {
      const auth = requireDashboardAdmin(request)
      const project = await readableProject(request)
      const before = project.complexity ?? DEFAULT_COMPLEXITY_MODEL
      const after = { ...request.payload, version: (before.version ?? 1) + 1 }
      await request.db
        .collection('projects')
        .updateOne(
          { slug: project.slug },
          { $set: { complexity: after, updatedAt: new Date() } }
        )
      await recordAuditEvent(
        request.db,
        {
          action: 'complexity-model.updated',
          entity: 'complexity-model',
          entityId: project.slug,
          projectSlug: project.slug,
          summary: `Complexity model for ${project.slug} changed to version ${after.version}`,
          before,
          after,
          actor: { oid: auth.user.oid, name: auth.user.name }
        },
        request.logger
      )
      return h.response(after)
    }
  },
  {
    method: 'POST',
    path: '/api/admin/complexity/recompute',
    handler: async (request, h) => {
      const auth = requireDashboardAdmin(request)
      const updated = await recomputeComplexity(request.db)
      await recordAuditEvent(
        request.db,
        {
          action: 'complexity.recomputed',
          entity: 'complexity-model',
          entityId: 'all',
          summary: `Complexity recomputed for ${updated} pull requests`,
          after: { updated },
          actor: { oid: auth.user.oid, name: auth.user.name }
        },
        request.logger
      )
      return h.response({ updated })
    }
  },
  {
    method: 'GET',
    path: '/api/projects',
    handler: async (request, h) => {
      const user = requireUser(request)
      const projects = await listProjects(request.db)
      const visible = projects.flatMap((project) => {
        const role = resolveProjectRole(user, project)
        return role ? [presentProject(project, role)] : []
      })
      return h.response({ projects: visible })
    }
  },
  {
    method: 'POST',
    path: '/api/projects',
    options: {
      validate: {
        payload: projectCreateSchema
      }
    },
    handler: async (request, h) => {
      const { user } = requireDashboardAdmin(request)
      const existing = await findProject(request.db, request.payload.slug)
      if (existing) {
        throw Boom.conflict(PROJECT_SLUG_CONFLICT_MESSAGE)
      }
      assertJiraKeyRule(null, request.payload)
      const project = await createProject(request.db, request.payload)
      invalidateRoleCache()
      detectBoardInBackground(request, project)
      await auditProject(request, user, 'project.created', project, null)
      return h.response(project).code(statusCreated)
    }
  },
  {
    method: 'GET',
    path: PROJECT_PATH,
    options: {
      validate: {
        params: projectSlugParamSchema
      }
    },
    handler: async (request, h) => {
      const { project, role } = await loadProject(request)
      return h.response(presentProject(project, role))
    }
  },
  {
    method: 'PUT',
    path: PROJECT_PATH,
    options: {
      validate: {
        params: projectSlugParamSchema,
        payload: projectUpdateSchema
      }
    },
    handler: async (request, h) => {
      const { user } = requireDashboardAdmin(request)
      const existing = await findProject(request.db, request.params.slug)
      if (!existing || existing.archivedAt) {
        throw Boom.notFound(`Project '${request.params.slug}' not found`)
      }
      assertJiraKeyRule(existing, request.payload)
      const project = await updateProject(
        request.db,
        request.params.slug,
        request.payload
      )
      if (request.payload.jira?.projectKeys !== undefined) {
        detectBoardInBackground(request, project)
      }
      await auditProject(request, user, 'project.updated', project, existing)
      return h.response(project)
    }
  },
  {
    method: 'DELETE',
    path: PROJECT_PATH,
    options: {
      validate: {
        params: projectSlugParamSchema
      }
    },
    handler: async (request, h) => {
      const { user } = requireDashboardAdmin(request)
      const existing = await findProject(request.db, request.params.slug)
      if (!existing || existing.archivedAt) {
        throw Boom.notFound(`Project '${request.params.slug}' not found`)
      }
      await deleteProject(request.db, request.params.slug)
      await deleteMappingsForProject(
        request.db,
        request.params.slug,
        actorOf(user),
        request.logger
      )
      invalidateRoleCache()
      await auditProject(request, user, 'project.archived', null, existing)
      return h.response().code(statusNoContent)
    }
  },
  {
    method: 'GET',
    path: '/api/projects/{slug}/payloads',
    options: {
      validate: {
        params: projectSlugParamSchema,
        query: projectPayloadsQuerySchema
      }
    },
    handler: async (request, h) => {
      const project = await findProject(request.db, request.params.slug)
      if (!project || project.archivedAt) {
        throw Boom.notFound(`Project '${request.params.slug}' not found`)
      }
      assertProjectRole(request, project)
      const payloads = await findProjectPayloads(
        request.db,
        request.params.slug,
        request.query
      )
      return h.response({ payloads })
    }
  },
  {
    method: 'GET',
    path: '/api/projects/{slug}/sprints',
    options: {
      validate: {
        params: projectSlugParamSchema,
        query: projectSprintsQuerySchema
      }
    },
    handler: async (request, h) => {
      const project = await findProject(request.db, request.params.slug)
      if (!project || project.archivedAt) {
        throw Boom.notFound(`Project '${request.params.slug}' not found`)
      }
      assertProjectRole(request, project)
      const result = await resolveProjectSprints(project, request.server.jira, {
        db: request.db,
        count: request.query?.count,
        logger: request.logger
      })
      return h.response(result)
    }
  },
  {
    method: 'PUT',
    path: '/api/projects/{slug}/sprint-calendar',
    options: {
      validate: {
        params: projectSlugParamSchema,
        payload: sprintCalendarSchema
      }
    },
    handler: async (request, h) => {
      const { project, user, role } = await loadProject(
        request,
        PROJECT_ROLES.admin
      )
      const updated = await setSprintCalendar(
        request.db,
        project.slug,
        request.payload
      )
      if (!updated) {
        throw Boom.notFound(`Project '${project.slug}' not found`)
      }
      const toAudit = (calendar) =>
        calendar && {
          cadenceDays: calendar.cadenceDays,
          anchorDate: new Date(calendar.anchorDate).toISOString()
        }
      await recordAuditEvent(
        request.db,
        {
          action: AUDIT_ACTIONS.sprintCalendarUpdated,
          entity: AUDIT_ENTITIES.sprintCalendar,
          entityId: project.slug,
          projectSlug: project.slug,
          summary: `Sprint period for ${project.slug} changed`,
          before: toAudit(project.sprintCalendar) ?? null,
          after: toAudit(updated.sprintCalendar),
          actor: actorOf(user)
        },
        request.logger
      )
      return h.response(presentProject(updated, role))
    }
  },
  {
    method: 'GET',
    path: '/api/projects/{slug}/jira/boards',
    options: { validate: { params: projectSlugParamSchema } },
    handler: async (request, h) => {
      const { project } = await loadProject(request, PROJECT_ROLES.admin)
      if (
        !request.server.jira?.isConfigured() ||
        projectJiraKeys(project).length === 0
      ) {
        return h.response({ boards: [] })
      }
      return h.response({
        boards: await discoverOrBadGateway(request, project)
      })
    }
  },
  {
    method: 'PUT',
    path: '/api/projects/{slug}/jira/board',
    options: {
      validate: {
        params: projectSlugParamSchema,
        payload: sprintSourceSchema
      }
    },
    handler: async (request, h) => {
      const { project, user, role } = await loadProject(
        request,
        PROJECT_ROLES.admin
      )
      const { boardId } = request.payload
      const board =
        boardId === null ? null : await verifyBoard(request, project, boardId)
      const updated = await setSprintSource(request.db, project.slug, board)
      if (!updated) {
        throw Boom.notFound(`Project '${project.slug}' not found`)
      }
      const toAudit = (p) => ({
        boardId: p.jira?.boardId ?? null,
        boardSource: p.jira?.boardSource ?? null
      })
      await recordAuditEvent(
        request.db,
        {
          action: AUDIT_ACTIONS.sprintSourceUpdated,
          entity: AUDIT_ENTITIES.sprintSource,
          entityId: project.slug,
          projectSlug: project.slug,
          summary: `Sprint source for ${project.slug} changed`,
          before: toAudit(project),
          after: toAudit(updated),
          actor: actorOf(user)
        },
        request.logger
      )
      if (board) {
        refreshSprintsInBackground(request, board.id)
      }
      return h.response(presentProject(updated, role))
    }
  }
]
