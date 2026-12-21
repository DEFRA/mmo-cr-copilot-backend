import Boom from '@hapi/boom'

import { logWarn } from '#/common/helpers/logging/trace-log.js'

/**
 * Validation failures must never echo the submitted payload back or into logs.
 * A joi ValidationError carries `_original` (the whole body) plus a
 * `context.value` per detail, and analytics payloads contain contributor
 * identities — so only field paths and joi's type codes are logged, and the
 * caller gets a generic 400.
 */
export function failAction(request, _h, error) {
  const details = error?.details ?? []

  logWarn({
    logger: request.logger,
    journey: 'VALIDATION',
    entity: 'REQUEST',
    fn: 'failAction',
    message: 'FAILURE',
    data: {
      errorType: 'validation',
      issueCount: details.length,
      types: details.map((detail) => detail.type).join(',')
    },
    event: {
      category: 'web',
      action: 'validate-request',
      outcome: 'failure',
      reason: 'invalid-input'
    }
  })

  throw Boom.badRequest('Invalid request input')
}
