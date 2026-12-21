import { logError } from '#/common/helpers/logging/trace-log.js'

function logLockFailure(logger, resource) {
  if (!logger) {
    return
  }
  logError({
    logger,
    journey: 'LOCK',
    reference: resource,
    entity: 'MONGO-LOCK',
    fn: 'acquireLock',
    message: 'FAILURE',
    event: {
      category: 'database',
      action: 'lock-acquire',
      outcome: 'failure',
      reason: 'lock-unavailable'
    }
  })
}

export async function acquireLock(locker, resource, logger) {
  const lock = await locker.lock(resource)
  if (!lock) {
    logLockFailure(logger, resource)
    return null
  }
  return lock
}

export async function requireLock(locker, resource) {
  const lock = await locker.lock(resource)
  if (!lock) {
    throw new Error(`Failed to acquire lock for ${resource}`)
  }
  return lock
}
