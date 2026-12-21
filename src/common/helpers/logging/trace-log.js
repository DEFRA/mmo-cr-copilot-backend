import { createLogger } from './logger.js'
import { maskPii } from './pii-mask.js'
import { toSafeError } from './safe-error.js'

export { toSafeError }

function toToken(value) {
  if (typeof value === 'string') {
    return value.replaceAll(/[[\]\r\n]/g, '')
  }
  try {
    return JSON.stringify(value) ?? typeof value
  } catch {
    return 'UNSERIALISABLE'
  }
}

function toList(data) {
  return Array.isArray(data) ? data : [data]
}

function toBracketed(tokens) {
  return tokens
    .filter((token) => token !== undefined && token !== null && token !== '')
    .map((token) => `[${toToken(token)}]`)
    .join('')
}

/**
 * Builds `[JOURNEY][REFERENCE][ENTITY][JS_FUNCTION][MESSAGE][data...]`. The structure tokens are written exactly as
 * given (they must not contain CDP trigger words, see log-structure.cdp.test.js); the dynamic MESSAGE and data
 * tokens have personal data masked (see pii-mask.js) and are then left to the CDP log pipeline as they are.
 * @param {{journey?: string, reference?: string, entity?: string, fn?: string, message?: string, data?: unknown}} entry
 * @returns {string}
 */
export function formatLogMessage({
  journey,
  reference,
  entity,
  fn,
  message,
  data
}) {
  const structure = toBracketed([journey, reference, entity, fn])
  const dynamic = toBracketed([message, ...toList(data)])
  return structure + maskPii(dynamic)
}

const ECS_EVENT_FIELDS = [
  'category',
  'action',
  'outcome',
  'reason',
  'type',
  'kind'
]
const NANOSECONDS_PER_MILLISECOND = 1_000_000

// A string, boolean or finite number as text; anything else (objects included) is undefined.
function scalarText(value) {
  if (typeof value === 'string') {
    return value
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false'
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value.toString()
  }
  return undefined
}

/**
 * Builds the ECS `event` object for an entry. CDP keeps only an allow-list of fields in OpenSearch and rejects a whole
 * line when a field has the wrong type, so only the `event.*` text fields it indexes are written, always as strings,
 * plus `event.reference` (the REFERENCE token) and `event.duration` (nanoseconds, from `durationMs`). Anything else
 * is dropped. Never pass personal data here; values are masked as a safety net only.
 * @param {{event?: Record<string, unknown>, reference?: string, durationMs?: number}} entry
 * @returns {{event?: Record<string, string | number>}}
 */
export function toEcsFields({ event, reference, durationMs } = {}) {
  const ecs = {}
  for (const key of ECS_EVENT_FIELDS) {
    const text = scalarText(event?.[key])
    if (text !== undefined) {
      ecs[key] = maskPii(text)
    }
  }
  const referenceText = scalarText(reference)
  if (referenceText) {
    ecs.reference = toToken(referenceText)
  }
  if (typeof durationMs === 'number' && Number.isFinite(durationMs)) {
    ecs.duration = Math.max(
      0,
      Math.round(durationMs * NANOSECONDS_PER_MILLISECOND)
    )
  }
  return Object.keys(ecs).length > 0 ? { event: ecs } : {}
}

function write(entry, level, build) {
  try {
    const logger = entry.logger ?? createLogger()
    if (logger.isLevelEnabled?.(level) === false) {
      return
    }
    const { fields = {}, message } = build()
    const merged = { ...toEcsFields(entry), ...fields }
    if (Object.keys(merged).length > 0) {
      logger[level](merged, message)
    } else {
      logger[level](message)
    }
  } catch {
    // logging must never throw
  }
}

export const logInfo = (entry) =>
  write(entry, 'info', () => ({ message: formatLogMessage(entry) }))
export const logWarn = (entry) =>
  write(entry, 'warn', () => ({ message: formatLogMessage(entry) }))
export const logDebug = (entry) =>
  write(entry, 'debug', () => ({ message: formatLogMessage(entry) }))

function errorTokens(error) {
  if (error === undefined || error === null) {
    return []
  }
  if (error instanceof Error) {
    return [error.code ?? error.name, error.message]
  }
  return [error]
}

/** Logs a failure: the masked error code/name and message are appended, and the masked error is kept in `err` (ECS). */
export function logError(entry) {
  write(entry, 'error', () => {
    const error = toSafeError(entry.error)
    const message = formatLogMessage({
      ...entry,
      data: [...errorTokens(error), ...toList(entry.data)]
    })
    return { fields: error === undefined ? {} : { err: error }, message }
  })
}
