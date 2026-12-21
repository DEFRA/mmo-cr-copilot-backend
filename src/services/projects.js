import Boom from '@hapi/boom'

import {
  DEFAULT_SPRINT_ANCHOR,
  DEFAULT_SPRINT_LENGTH_DAYS
} from '#/schemas/project.js'
import { buildJiraSprints, loadFreshSprints } from '#/services/jira-sprints.js'
import { PAYLOADS_COLLECTION, toPayload } from '#/services/payloads.js'

export const PROJECTS_COLLECTION = 'projects'
export const REPOSITORIES_COLLECTION = 'repositories'

export const PROJECT_SLUG_CONFLICT_MESSAGE =
  'That project slug is already in use'
export const SONAR_KEY_CONFLICT_MESSAGE =
  'That SonarCloud project key is already in use'
export const JIRA_KEY_CONFLICT_MESSAGE =
  'The Jira project key was changed by someone else'

const sameKeys = (a, b) =>
  a.length === b.length && a.every((key, i) => key === b[i])

const DUPLICATE_KEY_ERROR = 11000

const toDate = (value) => (value ? new Date(value) : undefined)
const toIso = (value) => (value instanceof Date ? value.toISOString() : value)

// Strips Mongo storage internals and converts BSON dates to ISO strings.
function toProject(doc) {
  if (!doc) {
    return null
  }
  const { _id, ...rest } = doc
  return {
    ...rest,
    ...(rest.createdAt !== undefined
      ? { createdAt: toIso(rest.createdAt) }
      : {}),
    ...(rest.updatedAt !== undefined
      ? { updatedAt: toIso(rest.updatedAt) }
      : {}),
    ...(rest.archivedAt !== undefined
      ? { archivedAt: toIso(rest.archivedAt) }
      : {}),
    ...(rest.adoptionStartDate !== undefined
      ? { adoptionStartDate: toIso(rest.adoptionStartDate) }
      : {})
  }
}

// Formats a mapped repository record for API callers.
function toRepository(doc) {
  if (!doc) {
    return null
  }
  const { _id, ...rest } = doc
  return {
    ...rest,
    ...(rest.mappedAt !== undefined ? { mappedAt: toIso(rest.mappedAt) } : {})
  }
}

// Returns all active projects sorted alphabetically by name.
export async function listProjects(db) {
  const docs = await db
    .collection(PROJECTS_COLLECTION)
    .find({ archivedAt: null })
    .sort({ name: 1 })
    .toArray()

  return docs.map(toProject)
}

// Returns project matching slug or null when not found.
export async function findProject(db, slug) {
  const doc = await db.collection(PROJECTS_COLLECTION).findOne({ slug })
  return doc ? toProject(doc) : null
}

// Creates an active project with creation and update timestamps.
export async function createProject(db, projectData) {
  const now = new Date()
  const document = {
    ...projectData,
    createdAt: now,
    updatedAt: now,
    archivedAt: null
  }
  if (projectData.adoptionStartDate) {
    document.adoptionStartDate = toDate(projectData.adoptionStartDate)
  }
  if (document.jira?.storyPointsField) {
    document.jira = { ...document.jira, storyPointsFieldSource: 'admin' }
  }
  try {
    await db.collection(PROJECTS_COLLECTION).insertOne(document)
  } catch (error) {
    if (error?.code === DUPLICATE_KEY_ERROR) {
      throw Boom.conflict(PROJECT_SLUG_CONFLICT_MESSAGE)
    }
    throw error
  }
  return toProject(document)
}

function applyJiraFields($set, jira) {
  if (!jira) {
    return
  }
  // Per-field paths, so sync-owned fields such as jira.lastSyncedAt survive an edit.
  for (const [key, value] of Object.entries(jira)) {
    $set[`jira.${key}`] = value
  }
  // An admin's field wins over detection; null hands the choice back to detection.
  if (!Object.hasOwn(jira, 'storyPointsField')) {
    return
  }
  if (jira.storyPointsField === null) {
    $set['jira.storyPointsFieldSource'] = null
    $set['jira.storyPointsFieldDetectedAt'] = null
  } else {
    $set['jira.storyPointsFieldSource'] = 'admin'
  }
}

function buildProjectUpdateSet(updateData, now) {
  const { jira, ...rest } = updateData
  const $set = { ...rest, updatedAt: now }
  applyJiraFields($set, jira)
  if (updateData.adoptionStartDate !== undefined) {
    $set.adoptionStartDate = updateData.adoptionStartDate
      ? toDate(updateData.adoptionStartDate)
      : null
  }
  return $set
}

async function prepareJiraKeyChange(collection, slug, jira, $set, $unset) {
  const current = await collection.findOne(
    { slug },
    { projection: { 'jira.projectKeys': 1 } }
  )
  if (!current) {
    return null
  }
  const storedKeys = current.jira?.projectKeys ?? []
  // Pinned to the key just read, so the resets below belong to the key they replace (ADR 0013).
  const filter = storedKeys.length
    ? { slug, 'jira.projectKeys': storedKeys }
    : { slug, 'jira.projectKeys.0': { $exists: false } }
  if (storedKeys.length > 0 && !sameKeys(storedKeys, jira.projectKeys)) {
    $set['jira.lastSyncedAt'] = null
    $set['jira.detectedStatuses'] = []
    $set['jira.detectedStatusesAt'] = null
    // The board belongs to the old key; discovery picks one again (ADR 0016).
    $unset['jira.boardId'] = ''
    $unset['jira.boardLabel'] = ''
    $unset['jira.boardSource'] = ''
  }
  return filter
}

// Updates an existing project and stamps updatedAt.
export async function updateProject(db, slug, updateData) {
  const { jira } = updateData
  const $set = buildProjectUpdateSet(updateData, new Date())
  const collection = db.collection(PROJECTS_COLLECTION)
  if (jira) {
    // A dotted path cannot be created inside a null sub-document.
    await collection.updateOne(
      { slug, jira: { $type: 'null' } },
      { $set: { jira: {} } }
    )
  }
  const $unset = {}
  const hasKeyUpdate = jira?.projectKeys !== undefined
  const filter = hasKeyUpdate
    ? await prepareJiraKeyChange(collection, slug, jira, $set, $unset)
    : { slug }
  if (!filter) {
    return null
  }
  const update = Object.keys($unset).length ? { $set, $unset } : { $set }
  const result = await collection.findOneAndUpdate(filter, update, {
    returnDocument: 'after'
  })
  if (!result && hasKeyUpdate) {
    throw Boom.conflict(JIRA_KEY_CONFLICT_MESSAGE)
  }
  return toProject(result)
}

// Replaces an active project's sprint calendar; null when the project is gone.
export async function setSprintCalendar(db, slug, sprintCalendar) {
  const result = await db
    .collection(PROJECTS_COLLECTION)
    .findOneAndUpdate(
      { slug, archivedAt: null },
      { $set: { sprintCalendar, updatedAt: new Date() } },
      { returnDocument: 'after' }
    )
  return result ? toProject(result) : null
}

// Soft-deletes a project by setting archivedAt and updatedAt.
export async function deleteProject(db, slug) {
  const now = new Date()
  const result = await db
    .collection(PROJECTS_COLLECTION)
    .findOneAndUpdate(
      { slug },
      { $set: { archivedAt: now, updatedAt: now } },
      { returnDocument: 'after' }
    )
  return result ? toProject(result) : null
}

// Returns all mapped repositories sorted by full name.
export async function listRepositories(db) {
  const docs = await db
    .collection(REPOSITORIES_COLLECTION)
    .find({})
    .sort({ fullName: 1 })
    .toArray()

  return docs.map(toRepository)
}

// Returns repository record matching fullName or null.
export async function findRepository(db, fullName) {
  const doc = await db.collection(REPOSITORIES_COLLECTION).findOne({ fullName })
  return doc ? toRepository(doc) : null
}

/** A trimmed SonarCloud key, or null for '', whitespace and null; undefined passes through. */
export function normaliseSonarKey(key) {
  if (key === undefined) {
    return undefined
  }
  const trimmed = typeof key === 'string' ? key.trim() : ''
  return trimmed || null
}

const sonarKeyConflict = () => Boom.conflict(SONAR_KEY_CONFLICT_MESSAGE)

// One SonarCloud project per repository; the unique index is the backstop for races.
async function assertSonarKeyFree(db, fullName, sonarProjectKey) {
  if (!sonarProjectKey) {
    return
  }
  const taken = await db
    .collection(REPOSITORIES_COLLECTION)
    .findOne({ sonarProjectKey, fullName: { $ne: fullName } })
  if (taken) {
    throw sonarKeyConflict()
  }
}

async function writeRepository(db, fullName, update) {
  try {
    return await db
      .collection(REPOSITORIES_COLLECTION)
      .findOneAndUpdate({ fullName }, update, { returnDocument: 'after' })
  } catch (error) {
    if (error?.code === DUPLICATE_KEY_ERROR) {
      throw sonarKeyConflict()
    }
    throw error
  }
}

// Upserts a repository mapping and updates existing payloads; any SonarCloud key is kept.
export async function mapRepository(db, { fullName, projectSlug, mappedBy }) {
  const mappedAt = new Date()
  const $set = {
    fullName,
    projectSlug,
    mappedAt,
    ...(mappedBy !== undefined ? { mappedBy } : {})
  }

  const doc = await db
    .collection(REPOSITORIES_COLLECTION)
    .findOneAndUpdate(
      { fullName },
      { $set },
      { upsert: true, returnDocument: 'after' }
    )

  await db
    .collection(PAYLOADS_COLLECTION)
    .updateMany({ repository: fullName }, { $set: { projectSlug } })

  return toRepository(doc)
}

/** Sets or clears one repository's SonarCloud key; null when the repository is unknown. */
export async function setRepositorySonarKey(db, fullName, sonarProjectKey) {
  const key = normaliseSonarKey(sonarProjectKey) ?? null
  await assertSonarKeyFree(db, fullName, key)
  const doc = await writeRepository(db, fullName, {
    $set: { sonarProjectKey: key }
  })
  return toRepository(doc)
}

// Removes a repository mapping and unassigns existing payloads.
export async function unmapRepository(db, fullName) {
  const { deletedCount } = await db
    .collection(REPOSITORIES_COLLECTION)
    .deleteOne({ fullName })

  await db
    .collection(PAYLOADS_COLLECTION)
    .updateMany({ repository: fullName }, { $set: { projectSlug: null } })

  return deletedCount > 0
}

// Finds distinct repositories in payloads that are not currently mapped.
export async function findUnassignedRepositories(db) {
  const mapped = await db
    .collection(REPOSITORIES_COLLECTION)
    .distinct('fullName')
  const mappedSet = new Set(mapped)

  const unassignedInPayloads = await db
    .collection(PAYLOADS_COLLECTION)
    .distinct('repository', {
      $or: [{ projectSlug: null }, { projectSlug: { $exists: false } }]
    })

  const allPayloadRepos = await db
    .collection(PAYLOADS_COLLECTION)
    .distinct('repository')

  const unassigned = new Set(unassignedInPayloads)
  for (const repo of allPayloadRepos) {
    if (!mappedSet.has(repo)) {
      unassigned.add(repo)
    }
  }

  return [...unassigned].filter(Boolean).sort((a, b) => a.localeCompare(b))
}

// A PR is in a window when any commit lands in it; backfills share one calculatedAt.
function activityInWindow(range) {
  return {
    $or: [
      { commitBreakdown: { $elemMatch: { committedAt: range } } },
      { 'commitBreakdown.committedAt': { $exists: false }, calculatedAt: range }
    ]
  }
}

// Queries payloads scoped to projectSlug returning latest payload per PR.
export async function findProjectPayloads(db, projectSlug, { from, to } = {}) {
  const range = {}
  if (from) {
    range.$gte = new Date(from)
  }
  if (to) {
    range.$lt = new Date(to)
  }
  const windowed = Object.keys(range).length > 0

  const pipeline = [
    { $match: { projectSlug } },
    { $sort: { calculatedAt: -1 } },
    {
      $group: {
        _id: { repository: '$repository', prNumber: '$prNumber' },
        doc: { $first: '$$ROOT' }
      }
    },
    { $replaceRoot: { newRoot: '$doc' } },
    ...(windowed ? [{ $match: activityInWindow(range) }] : []),
    { $sort: { calculatedAt: -1 } }
  ]

  const docs = await db
    .collection(PAYLOADS_COLLECTION)
    .aggregate(pipeline)
    .toArray()

  return docs.map(toPayload)
}

// Generates count sprint objects based on the project sprint calendar.
export function getProjectSprints(project, count = 5, now = new Date()) {
  const calendar = project?.sprintCalendar || {
    cadenceDays: DEFAULT_SPRINT_LENGTH_DAYS,
    anchorDate: new Date(DEFAULT_SPRINT_ANCHOR)
  }
  const cadenceDays = calendar.cadenceDays ?? DEFAULT_SPRINT_LENGTH_DAYS
  const anchorDate = calendar.anchorDate
    ? new Date(calendar.anchorDate)
    : new Date(DEFAULT_SPRINT_ANCHOR)

  const sprintLengthMs = cadenceDays * 24 * 60 * 60 * 1000
  const current = Math.floor(
    (now.getTime() - anchorDate.getTime()) / sprintLengthMs
  )
  const sprints = []

  // Newest first: the sprint containing `now`, then the ones before it.
  for (let i = 0; i < count; i += 1) {
    const offset = current - i
    const start = new Date(anchorDate.getTime() + offset * sprintLengthMs)
    const end = new Date(start.getTime() + sprintLengthMs)
    sprints.push({
      index: offset + 1,
      start,
      end,
      label: `Sprint ${offset + 1}`
    })
  }

  return sprints
}

const toCadenceSprint = (sprint) => ({
  id: null,
  index: sprint.index,
  label: sprint.label,
  start: sprint.start.toISOString(),
  end: sprint.end.toISOString(),
  state: 'cadence'
})

/**
 * Newest-first sprints from the project's Jira board (cached, refreshed when
 * stale) or, when there is none or Jira has nothing usable, the fixed cadence.
 */
export async function resolveProjectSprints(
  project,
  jira,
  { db, count = 5, now = new Date(), logger } = {}
) {
  const boardId = project?.jira?.boardId
  if (boardId && jira?.isConfigured()) {
    const cached = await loadFreshSprints({
      db,
      client: jira,
      boardId,
      project,
      now,
      logger
    })
    const sprints = buildJiraSprints(cached, { count, now, logger, project })
    if (sprints) {
      return {
        source: 'jira',
        board: {
          id: boardId,
          label: project.jira.boardLabel ?? `Board ${boardId}`
        },
        sprints
      }
    }
  }
  return {
    source: 'cadence',
    board: null,
    sprints: getProjectSprints(project, count, now).map(toCadenceSprint)
  }
}

// Sets (admin) or clears (none) the project's Jira board; null when the project is gone.
export async function setSprintSource(db, slug, board) {
  const collection = db.collection(PROJECTS_COLLECTION)
  await collection.updateOne(
    { slug, jira: { $type: 'null' } },
    { $set: { jira: {} } }
  )
  const update = board
    ? {
        $set: {
          'jira.boardId': board.id,
          'jira.boardLabel': board.label,
          'jira.boardSource': 'admin',
          updatedAt: new Date()
        }
      }
    : {
        $set: { 'jira.boardSource': 'none', updatedAt: new Date() },
        $unset: { 'jira.boardId': '', 'jira.boardLabel': '' }
      }
  const result = await collection.findOneAndUpdate(
    { slug, archivedAt: null },
    update,
    { returnDocument: 'after' }
  )
  return result ? toProject(result) : null
}
