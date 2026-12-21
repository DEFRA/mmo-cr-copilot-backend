import { logError } from '#/common/helpers/logging/trace-log.js'

const statusServiceUnavailable = 503

/**
 * Platform health check. Reports unhealthy when MongoDB is unreachable so a
 * task with a dead connection pool is taken out of the load balancer rather
 * than left accepting requests it cannot serve.
 */
export const health = {
  method: 'GET',
  path: '/health',
  options: { auth: false },
  handler: async (request, h) => {
    try {
      await request.db.admin().ping()
    } catch (error) {
      logError({
        logger: request.logger,
        journey: 'HEALTH',
        entity: 'MONGO-DB',
        fn: 'handler',
        message: 'FAILURE',
        error,
        event: {
          category: 'database',
          action: 'ping',
          outcome: 'failure',
          reason: 'mongo-ping-failed'
        }
      })

      return h
        .response({ message: 'unhealthy', dependencies: { mongodb: 'down' } })
        .code(statusServiceUnavailable)
    }

    return h.response({ message: 'success' })
  }
}
