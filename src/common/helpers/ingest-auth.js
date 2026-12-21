import Boom from '@hapi/boom'

import { logWarn } from '#/common/helpers/logging/trace-log.js'
import { config } from '#/config.js'
import { isTokenValid } from '#/common/helpers/verify-token.js'

export const INGEST_TOKEN_HEADER = 'x-ingest-token'

/**
 * Guards the ingest endpoint with the shared secret the dashboard frontend
 * presents. The token is only ever empty in local development — config.js
 * refuses to start a deployed environment without one.
 */
export function requireIngestToken(request, h) {
  const expected = config.get('ingest.token')

  if (!expected) {
    logWarn({
      logger: request.logger,
      journey: 'INGEST',
      entity: 'INGEST-AUTH',
      fn: 'requireIngestToken',
      message: 'SKIPPED',
      data: { reason: 'token-not-configured' },
      event: {
        category: 'authentication',
        action: 'ingest-auth',
        outcome: 'unknown',
        reason: 'token-not-configured'
      }
    })
    return h.continue
  }

  if (!isTokenValid(request.headers[INGEST_TOKEN_HEADER], expected)) {
    logWarn({
      logger: request.logger,
      journey: 'INGEST',
      entity: 'INGEST-AUTH',
      fn: 'requireIngestToken',
      message: 'FAILURE',
      event: {
        category: 'authentication',
        action: 'ingest-auth',
        outcome: 'failure',
        reason: 'invalid-token'
      }
    })
    throw Boom.unauthorized('Invalid ingest token')
  }

  return h.continue
}
