import {
  logError,
  logInfo,
  logWarn
} from '#/common/helpers/logging/trace-log.js'

const LOG_JOURNEY = 'SONAR'
const LOG_ACTION_CREDENTIAL = 'sonar-credential-validation'
const LOG_ENTITY_CREDENTIAL = 'SONAR-CREDENTIAL'
const UNAUTHORISED = 401
const MAX_ERROR_BODY_CHARS = 200

export class SonarHttpError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'SonarHttpError'
    this.status = status
  }
}

export function createSonarGet(settings) {
  const { apiBase, token, hasToken, cacheTtlMs, logger, requestInit } = settings
  const cache = new Map()
  const authHeaders = hasToken ? { Authorization: `Bearer ${token}` } : {}

  return async function sonarGet(pathname, params) {
    const url = `${apiBase}${pathname}?${new URLSearchParams(params)}`
    const cached = cache.get(url)
    if (cached && cached.expires > Date.now()) {
      return cached.data
    }

    let response = await fetch(url, requestInit(authHeaders))
    // A bad/expired/revoked token 401s SonarCloud even for PUBLIC projects. If
    // a token was sent and rejected, retry once anonymously so public projects
    // still work and only genuinely private ones stay unreachable.
    if (response.status === UNAUTHORISED && hasToken) {
      logWarn({
        logger,
        journey: LOG_JOURNEY,
        reference: pathname,
        entity: 'SONAR-REQUEST',
        fn: 'get',
        message: 'RETRY',
        data: { statusCode: UNAUTHORISED },
        event: {
          category: 'api',
          action: 'sonar-request',
          outcome: 'failure',
          reason: 'token-rejected'
        }
      })
      response = await fetch(url, requestInit())
    }
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new SonarHttpError(
        response.status,
        `${pathname} → ${response.status} ${body.slice(0, MAX_ERROR_BODY_CHARS)}`
      )
    }
    const data = await response.json()
    cache.set(url, { expires: Date.now() + cacheTtlMs, data })
    return data
  }
}

/**
 * Diagnostic only: each call already retries anonymously on 401, but nothing
 * else fails loudly enough when the token is simply wrong.
 */
export async function validateToken(ctx) {
  if (!ctx.hasToken) {
    return
  }
  try {
    const response = await fetch(
      `${ctx.apiBase}/api/authentication/validate`,
      ctx.requestInit({ Authorization: `Bearer ${ctx.token}` })
    )
    const body = await response.json()
    if (body?.valid === false) {
      logError({
        logger: ctx.logger,
        journey: LOG_JOURNEY,
        entity: LOG_ENTITY_CREDENTIAL,
        fn: 'validateToken',
        message: 'FAILURE',
        data: { reason: 'invalid-credential' },
        event: {
          category: 'authentication',
          action: LOG_ACTION_CREDENTIAL,
          outcome: 'failure',
          reason: 'invalid-credential'
        }
      })
    } else {
      logInfo({
        logger: ctx.logger,
        journey: LOG_JOURNEY,
        entity: LOG_ENTITY_CREDENTIAL,
        fn: 'validateToken',
        message: 'SUCCESS',
        event: {
          category: 'authentication',
          action: LOG_ACTION_CREDENTIAL,
          outcome: 'success'
        }
      })
    }
  } catch (error) {
    logWarn({
      logger: ctx.logger,
      journey: LOG_JOURNEY,
      entity: LOG_ENTITY_CREDENTIAL,
      fn: 'validateToken',
      message: 'FAILURE',
      data: { errorCode: error?.code ?? error?.name },
      event: {
        category: 'authentication',
        action: LOG_ACTION_CREDENTIAL,
        outcome: 'failure',
        reason: 'validation-unavailable'
      }
    })
  }
}
