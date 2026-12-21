import { logDebug, logWarn } from '#/common/helpers/logging/trace-log.js'
import { DAY_MS, MINUTE_MS } from '#/common/helpers/time.js'

const LOG_JOURNEY = 'JIRA'
const LOG_ENTITY = 'BOARD-SPRINTS'
const LOG_ACTION = 'jira-sprints'

export const JIRA_SPRINTS_COLLECTION = 'jira-sprints'
const SPRINTS_STALE_MS = 10 * MINUTE_MS

const inflightRefreshes = new Map()

const toDate = (value) => {
  const date = value ? new Date(value) : null
  return date && !Number.isNaN(date.getTime()) ? date : null
}
const nextUtcMidnight = (now) =>
  new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS + DAY_MS)

// A sprint of another board can appear on this one (it was moved); only its origin board owns it.
function toCachedSprint(boardId, sprint, refreshedAt) {
  return {
    boardId,
    sprintId: sprint.id,
    label:
      typeof sprint.name === 'string' ? sprint.name : `Sprint ${sprint.id}`,
    state: sprint.state ?? null,
    startDate: toDate(sprint.startDate),
    endDate: toDate(sprint.endDate),
    completeDate: toDate(sprint.completeDate),
    refreshedAt
  }
}

async function refreshBoardSprints({ db, client, boardId }) {
  const refreshedAt = new Date()
  const raw = await client.getBoardSprints(boardId)
  const own = raw.filter(
    (sprint) =>
      Number.isInteger(sprint?.id) &&
      (sprint.originBoardId === undefined ||
        sprint.originBoardId === null ||
        sprint.originBoardId === boardId)
  )
  const collection = db.collection(JIRA_SPRINTS_COLLECTION)
  if (own.length > 0) {
    await collection.bulkWrite(
      own.map((sprint) => ({
        updateOne: {
          filter: { boardId, sprintId: sprint.id },
          update: { $set: toCachedSprint(boardId, sprint, refreshedAt) },
          upsert: true
        }
      })),
      { ordered: false }
    )
  }
  await collection.deleteMany({
    boardId,
    sprintId: { $nin: own.map((sprint) => sprint.id) }
  })
}

/** Refreshes a board's cached sprints from Jira; concurrent callers share one refresh. */
export function refreshSprintCache({ db, client, boardId }) {
  const pending = inflightRefreshes.get(boardId)
  if (pending) {
    return pending
  }
  const refresh = refreshBoardSprints({ db, client, boardId }).finally(() =>
    inflightRefreshes.delete(boardId)
  )
  inflightRefreshes.set(boardId, refresh)
  return refresh
}

/** A board's cached sprints, oldest start first. */
export function loadCachedSprints(db, boardId) {
  return db
    .collection(JIRA_SPRINTS_COLLECTION)
    .find({ boardId }, { projection: { _id: 0 } })
    .sort({ startDate: 1 })
    .toArray()
}

const isStale = (sprints, now) =>
  sprints.length === 0 ||
  now.getTime() -
    Math.max(
      ...sprints.map((sprint) => toDate(sprint.refreshedAt)?.getTime() ?? 0)
    ) >
    SPRINTS_STALE_MS

/**
 * A board's cached sprints, refreshed from Jira when the cache is stale. A Jira
 * failure serves whatever is cached.
 */
export async function loadFreshSprints({
  db,
  client,
  boardId,
  project,
  now = new Date(),
  logger
}) {
  const cached = await loadCachedSprints(db, boardId)
  if (!isStale(cached, now)) {
    return cached
  }
  try {
    await refreshSprintCache({ db, client, boardId })
    return await loadCachedSprints(db, boardId)
  } catch (err) {
    logWarn({
      logger,
      journey: LOG_JOURNEY,
      reference: project?.slug,
      entity: LOG_ENTITY,
      fn: 'loadFreshSprints',
      message: 'FAILURE',
      data: { errorCode: err?.code ?? err?.name, cached: cached.length },
      event: {
        category: 'api',
        action: LOG_ACTION,
        outcome: 'failure',
        reason: 'sprints-unavailable'
      }
    })
    return cached
  }
}

const endOf = (sprint) => sprint.completeDate ?? sprint.endDate
const isStarted = (sprint) =>
  (sprint.state === 'active' || sprint.state === 'closed') && sprint.startDate

/** The sprints that have started, oldest first, each with its 1-based position on the board. */
export function startedSprints(cached) {
  return cached
    .map((sprint) => ({
      ...sprint,
      startDate: toDate(sprint.startDate),
      endDate: toDate(sprint.endDate),
      completeDate: toDate(sprint.completeDate)
    }))
    .filter(isStarted)
    .sort((a, b) => a.startDate - b.startDate)
    .map((sprint, i) => ({ ...sprint, index: i + 1 }))
}

const present = (sprint, { state, end = endOf(sprint) } = {}) => ({
  id: sprint.sprintId,
  index: sprint.index,
  label: sprint.label,
  start: sprint.startDate.toISOString(),
  end: end.toISOString(),
  state: state ?? sprint.state
})

function activeSprint(started, now, logger, project) {
  const active = started.filter(
    (sprint) => sprint.state === 'active' && sprint.startDate <= now
  )
  if (active.length === 0) {
    return null
  }
  if (active.length > 1) {
    logDebug({
      logger,
      journey: LOG_JOURNEY,
      reference: project?.slug,
      entity: LOG_ENTITY,
      fn: 'activeSprint',
      message: 'PARALLEL',
      data: { activeCount: active.length },
      event: {
        category: 'api',
        action: LOG_ACTION,
        outcome: 'success',
        reason: 'parallel-sprints'
      }
    })
  }
  const current = active.at(-1)
  // An overdue sprint Jira still calls active keeps the window around now.
  const end =
    current.endDate && current.endDate > now
      ? current.endDate
      : nextUtcMidnight(now)
  return present(current, { end })
}

function gapWindow(cached, started, now) {
  const lastClosed = started
    .filter((sprint) => sprint.state === 'closed' && endOf(sprint))
    .sort((a, b) => endOf(a) - endOf(b))
    .at(-1)
  if (!lastClosed) {
    return null
  }
  const nextStart = cached
    .filter((sprint) => sprint.state === 'future' && toDate(sprint.startDate))
    .map((sprint) => toDate(sprint.startDate))
    .filter((date) => date > now)
    .sort((a, b) => a - b)[0]
  const start = endOf(lastClosed)
  const end = nextStart ?? nextUtcMidnight(now)
  if (end <= start) {
    return null
  }
  return {
    id: null,
    index: lastClosed.index + 1,
    label: 'Between sprints',
    start: start.toISOString(),
    end: end.toISOString(),
    state: 'gap'
  }
}

/**
 * Newest-first sprints from cached Jira sprints: the active sprint (or a gap
 * window when none is active), then closed sprints. Null when the cadence should be used.
 */
export function buildJiraSprints(
  cached,
  { count, now = new Date(), logger, project } = {}
) {
  const started = startedSprints(cached)
  if (started.length === 0) {
    return null
  }
  const first =
    activeSprint(started, now, logger, project) ??
    gapWindow(cached, started, now)
  if (!first) {
    return null
  }
  const closed = started
    .filter((sprint) => sprint.state === 'closed')
    .filter((sprint) => endOf(sprint) && endOf(sprint) > sprint.startDate)
    .sort((a, b) => b.startDate - a.startDate)
    .map((sprint) => present(sprint))
  return [first, ...closed].slice(0, count)
}
