import { maskPii } from './pii-mask.js'

const MAX_CAUSE_DEPTH = 5

function defineHidden(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: false,
    writable: true,
    configurable: true
  })
}

/**
 * Returns a copy of an error with personal data masked from its message, stack, `cause` chain and
 * `AggregateError.errors` (MongoDB driver errors included). The prototype is kept, so the logged `error.type` is the
 * real class name. The original error is untouched and is still the one the caller rethrows.
 * @param {unknown} error
 * @param {number} [depth]
 * @returns {unknown}
 */
export function toSafeError(error, depth = 0) {
  if (typeof error === 'string') {
    return maskPii(error)
  }
  if (!(error instanceof Error)) {
    return error
  }
  const safe = Object.create(Object.getPrototypeOf(error))
  defineHidden(safe, 'message', maskPii(String(error.message ?? '')))
  if (typeof error.stack === 'string') {
    defineHidden(safe, 'stack', maskPii(error.stack))
  }
  if (Object.hasOwn(error, 'name')) {
    defineHidden(safe, 'name', error.name)
  }
  if (error.code !== undefined) {
    safe.code = error.code
  }
  if (depth < MAX_CAUSE_DEPTH) {
    copyNestedErrors(error, safe, depth + 1)
  }
  return safe
}

function copyNestedErrors(error, safe, depth) {
  if (error.cause !== undefined) {
    safe.cause = toSafeError(error.cause, depth)
  }
  if (Array.isArray(error.errors)) {
    safe.errors = error.errors.map((inner) => toSafeError(inner, depth))
  }
}
