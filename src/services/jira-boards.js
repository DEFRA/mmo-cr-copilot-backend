import { logWarn } from '#/common/helpers/logging/trace-log.js'
import { HOUR_MS } from '#/common/helpers/time.js'
import { PROJECTS_COLLECTION } from '#/services/projects.js'
import { projectJiraKeys } from '#/services/jira-scope.js'

const BOARD_CHECK_EVERY_MS = HOUR_MS
const lastBoardCheck = new Map()

/** Scrum boards across all of a project's Jira keys, de-duplicated by id. */
export async function discoverProjectBoards(client, projectKeys) {
  const perKey = await Promise.all(
    projectKeys.map((key) => client.discoverBoards(key))
  )
  const byId = new Map(perKey.flat().map((board) => [board.id, board]))
  return [...byId.values()]
}

const isChosen = (project) =>
  project.jira?.boardSource === 'admin' || project.jira?.boardSource === 'none'

/**
 * Picks the project's Jira board when exactly one scrum board exists (ADR 0016).
 * Never throws; returns the detected board, or null when nothing changed.
 * An admin's choice, or no Jira key or connection, leaves the project alone.
 */
export async function ensureProjectBoard({
  db,
  client,
  project,
  logger,
  now = new Date(),
  force = false
}) {
  const keys = projectJiraKeys(project)
  if (isChosen(project) || keys.length === 0 || !client?.isConfigured()) {
    return null
  }
  const last = lastBoardCheck.get(project.slug) ?? 0
  if (!force && now.getTime() - last < BOARD_CHECK_EVERY_MS) {
    return null
  }
  lastBoardCheck.set(project.slug, now.getTime())
  try {
    const boards = await discoverProjectBoards(client, keys)
    if (boards.length !== 1) {
      return null
    }
    const [board] = boards
    // Skipped when an admin chose in the meantime.
    const { modifiedCount } = await db
      .collection(PROJECTS_COLLECTION)
      .updateOne(
        {
          slug: project.slug,
          'jira.boardSource': { $nin: ['admin', 'none'] }
        },
        {
          $set: {
            'jira.boardId': board.id,
            'jira.boardLabel': board.label,
            'jira.boardSource': 'detected'
          }
        }
      )
    return modifiedCount > 0 ? board : null
  } catch (err) {
    logWarn({
      logger,
      journey: 'JIRA',
      reference: project.slug,
      entity: 'BOARD-DISCOVERY',
      fn: 'ensureProjectBoard',
      message: 'FAILURE',
      data: { errorCode: err?.code ?? err?.name },
      event: {
        category: 'api',
        action: 'jira-board-discovery',
        outcome: 'failure',
        reason: 'boards-unavailable'
      }
    })
    return null
  }
}
