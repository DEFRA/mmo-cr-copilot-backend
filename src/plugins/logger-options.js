import { pino } from 'pino'
import { ecsFormat } from '@elastic/ecs-pino-format'
import { setAuditDestination } from '@defra/cdp-auditing'
import { getTraceId } from '@defra/hapi-tracing'
import { config } from '#/config.js'
import { maskPii } from '#/common/helpers/logging/pii-mask.js'
import { toSafeError } from '#/common/helpers/logging/safe-error.js'

const logConfig = config.get('log')
const serviceName = config.get('serviceName')
const serviceVersion = config.get('serviceVersion')

// pino-pretty is a devDependency, so it is absent from the deployed image.
async function loadPrettyFormatter() {
  try {
    const { default: pinoPretty } = await import('pino-pretty')
    return { stream: pinoPretty() }
  } catch {
    return null
  }
}

// CDP never obfuscates error.message or error.stack_trace, so every `err` (hapi-pino's request errors included) is
// masked before the ECS formatter turns it into the error fields.
function withSafeErrors(ecs) {
  return {
    ...ecs,
    formatters: {
      ...ecs.formatters,
      log: (object) =>
        ecs.formatters.log(
          object.err === undefined
            ? object
            : { ...object, err: toSafeError(object.err) }
        )
    }
  }
}

const formatters = {
  ecs: withSafeErrors(ecsFormat({ serviceVersion, serviceName })),
  'pino-pretty':
    logConfig.format === 'pino-pretty' ? await loadPrettyFormatter() : null
}

export const loggerOptions = {
  enabled: logConfig.isEnabled,
  ignorePaths: ['/health'],
  redact: {
    paths: logConfig.redact,
    remove: true
  },
  level: logConfig.level,
  ...(formatters[logConfig.format] ?? formatters.ecs),
  nesting: true,
  // The path stays in the indexed `url.path` field; in the message CDP's keyword patterns would mask parts of it.
  customRequestCompleteMessage: (request, responseTime) =>
    `[HTTP][REQUEST][onResponse][COMPLETE][${JSON.stringify({
      method: request.method.toUpperCase(),
      statusCode: request.raw.res.headersSent
        ? request.raw.res.statusCode
        : null,
      durationMs: responseTime
    })}]`,
  customRequestErrorMessage: (_request, error) =>
    `[HTTP][REQUEST][onRequestError][FAILURE][${maskPii(
      String(error?.message ?? '').replaceAll(/[[\]\r\n]/g, '')
    )}]`,
  mixin() {
    const mixinValues = {}
    const traceId = getTraceId()
    if (traceId) {
      mixinValues.trace = { id: traceId }
    }
    return mixinValues
  }
}

// App, request and audit logs share one stdout writer: separate writers can interleave large JSON lines and the
// CDP logging sidecar then cannot parse them. pino-pretty brings its own stream, so it keeps the default wiring.
const usesPrettyStream = Boolean(loggerOptions.stream)

export const logDestination = usesPrettyStream
  ? undefined
  : pino.destination({ fd: 1, sync: false })

if (logDestination) {
  setAuditDestination(logDestination)
}
