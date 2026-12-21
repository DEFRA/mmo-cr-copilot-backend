import { describe, expect, test, vi } from 'vitest'

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn()
}))
vi.mock('./logger.js', () => ({ createLogger: () => mockLogger }))

const {
  formatLogMessage,
  logInfo,
  logWarn,
  logDebug,
  logError,
  toEcsFields,
  toSafeError
} = await import('./trace-log.js')

const base = {
  journey: 'J',
  reference: 'R',
  entity: 'E',
  fn: 'f',
  message: 'M'
}
const withReference = { event: { reference: 'R' } }

describe('formatLogMessage', () => {
  test('orders tokens', () => {
    expect(formatLogMessage(base)).toBe('[J][R][E][f][M]')
  })

  test.each([undefined, null, ''])('omits a %j reference', (reference) => {
    expect(formatLogMessage({ ...base, reference })).toBe('[J][E][f][M]')
  })

  test('strips brackets and newlines', () => {
    expect(formatLogMessage({ ...base, message: 'a[b]\r\nc' })).toBe(
      '[J][R][E][f][abc]'
    )
  })

  test('serialises object data', () => {
    expect(formatLogMessage({ ...base, data: { a: 1 } })).toBe(
      '[J][R][E][f][M][{"a":1}]'
    )
  })

  test('treats array data as extra tokens', () => {
    expect(formatLogMessage({ ...base, data: ['x', { a: 1 }] })).toBe(
      '[J][R][E][f][M][x][{"a":1}]'
    )
  })

  test('marks circular data as unserialisable', () => {
    const circular = {}
    circular.self = circular
    expect(formatLogMessage({ ...base, data: circular })).toBe(
      '[J][R][E][f][M][UNSERIALISABLE]'
    )
  })

  test('names values JSON cannot represent by their type', () => {
    expect(formatLogMessage({ ...base, data: () => 1 })).toBe(
      '[J][R][E][f][M][function]'
    )
  })

  test('skips null, undefined and empty tokens', () => {
    expect(
      formatLogMessage({ ...base, entity: null, data: [undefined, '', 'x'] })
    ).toBe('[J][R][f][M][x]')
  })

  test('masks personal data in the message and data only', () => {
    expect(
      formatLogMessage({
        ...base,
        message: 'No account for jane@example.com',
        data: { telephone: '07700 900123' }
      })
    ).toBe(
      '[J][R][E][f][No account for REDACTED-EMAIL][{"telephone":"REDACTED-PHONE"}]'
    )
  })

  test('writes structure tokens exactly as given', () => {
    expect(
      formatLogMessage({
        journey: 'CATCH-SUBMISSION',
        reference: 'GBR-ABC123-161226-101500',
        entity: 'CATCH-RECORD',
        fn: 'submitCatchRecord',
        message: 'SUCCESS'
      })
    ).toBe(
      '[CATCH-SUBMISSION][GBR-ABC123-161226-101500][CATCH-RECORD][submitCatchRecord][SUCCESS]'
    )
  })
})

describe('log functions', () => {
  test.each([
    ['info', logInfo],
    ['warn', logWarn],
    ['debug', logDebug]
  ])('%s writes the formatted message', (level, log) => {
    log(base)
    expect(mockLogger[level]).toHaveBeenCalledWith(
      withReference,
      '[J][R][E][f][M]'
    )
  })

  test('skips formatting when the level is disabled', () => {
    const logger = { debug: vi.fn(), isLevelEnabled: () => false }
    logDebug({ ...base, logger })
    expect(logger.debug).not.toHaveBeenCalled()
  })

  test('logError appends error code and message and keeps a masked err', () => {
    const error = Object.assign(new Error('boom'), { code: 'E1' })
    logError({ ...base, message: 'FAILURE', error, data: 'x' })

    const [fields, message] = mockLogger.error.mock.calls.at(-1)
    expect(message).toBe('[J][R][E][f][FAILURE][E1][boom][x]')
    expect(fields.err).toBeInstanceOf(Error)
    expect(fields.err).toMatchObject({ code: 'E1', message: 'boom' })
  })

  test('logError falls back to the error name', () => {
    logError({ ...base, error: new TypeError('bad') })
    expect(mockLogger.error.mock.calls.at(-1)[1]).toBe(
      '[J][R][E][f][M][TypeError][bad]'
    )
  })

  test('logError logs a non-error rejection as a masked token', () => {
    logError({ ...base, error: 'failed for jane@example.com' })
    expect(mockLogger.error).toHaveBeenLastCalledWith(
      { ...withReference, err: 'failed for REDACTED-EMAIL' },
      '[J][R][E][f][M][failed for REDACTED-EMAIL]'
    )
  })

  test('logError without an error logs the message only', () => {
    logError({ ...base, data: ['a'] })
    expect(mockLogger.error).toHaveBeenLastCalledWith(
      withReference,
      '[J][R][E][f][M][a]'
    )
  })

  test('uses a custom logger', () => {
    const logger = { info: vi.fn() }
    logInfo({ ...base, logger })
    expect(logger.info).toHaveBeenCalledWith(withReference, '[J][R][E][f][M]')
  })

  test('logs the message only when there is no reference or event', () => {
    const logger = { info: vi.fn() }
    logInfo({ ...base, reference: undefined, logger })
    expect(logger.info).toHaveBeenCalledWith('[J][E][f][M]')
  })

  test('writes the ECS event next to the masked err', () => {
    const logger = { error: vi.fn() }
    logError({
      ...base,
      logger,
      event: { category: 'authentication', outcome: 'failure' },
      durationMs: 2,
      error: new Error('boom')
    })
    const [fields] = logger.error.mock.calls[0]
    expect(fields.event).toEqual({
      category: 'authentication',
      outcome: 'failure',
      reference: 'R',
      duration: 2_000_000
    })
    expect(fields.err.message).toBe('boom')
  })

  test('never throws when the logger throws', () => {
    const logger = {
      info: () => {
        throw new Error('x')
      }
    }
    expect(() => logInfo({ ...base, logger })).not.toThrow()
  })
})

describe('toEcsFields', () => {
  test('keeps only the ECS event fields CDP indexes, as strings', () => {
    expect(
      toEcsFields({
        event: {
          category: 'authentication',
          action: 'sign-in',
          outcome: 'success',
          reason: 404,
          type: true,
          kind: 'event',
          dataset: 'dropped',
          user: { id: 'dropped' }
        }
      })
    ).toEqual({
      event: {
        category: 'authentication',
        action: 'sign-in',
        outcome: 'success',
        reason: '404',
        type: 'true',
        kind: 'event'
      }
    })
  })

  test('drops values that are not scalars', () => {
    expect(
      toEcsFields({ event: { reason: { a: 1 }, outcome: Number.NaN } })
    ).toEqual({})
  })

  test('masks personal data in event values', () => {
    expect(toEcsFields({ event: { reason: 'jane@example.com' } })).toEqual({
      event: { reason: 'REDACTED-EMAIL' }
    })
  })

  test('converts durationMs to nanoseconds and never goes negative', () => {
    expect(toEcsFields({ durationMs: 1.5 })).toEqual({
      event: { duration: 1_500_000 }
    })
    expect(toEcsFields({ durationMs: -1 })).toEqual({ event: { duration: 0 } })
  })

  test('strips brackets and line breaks from the reference', () => {
    expect(toEcsFields({ reference: 'a[b]\nc' })).toEqual({
      event: { reference: 'abc' }
    })
  })

  test('returns nothing for an empty entry', () => {
    expect(toEcsFields()).toEqual({})
  })
})

describe('toSafeError', () => {
  class MongoServerError extends Error {
    constructor(message) {
      super(message)
      this.code = 11000
      this.keyValue = { email: 'jane@example.com' }
    }
  }

  test('masks a MongoDB duplicate-key error and keeps its class and code', () => {
    const driverError = new MongoServerError(
      'E11000 duplicate key error collection: users index: email_1 dup key: { email: "jane@example.com" }'
    )

    const safe = toSafeError(driverError)

    expect(safe).not.toBe(driverError)
    expect(safe).toBeInstanceOf(MongoServerError)
    expect(safe.constructor.name).toBe('MongoServerError')
    expect(safe.code).toBe(11000)
    expect(safe.message).toBe(
      'E11000 duplicate key error collection: users index: email_1 dup key: { REDACTED }'
    )
    expect(safe.stack).not.toContain('jane@example.com')
    expect(JSON.stringify(safe)).not.toContain('jane@example.com')
    expect(driverError.message).toContain('jane@example.com')
  })

  test('masks personal data in the cause chain and aggregated errors', () => {
    const error = new AggregateError(
      [new Error('call 07700 900123')],
      'save failed',
      { cause: new Error('No account for jane@example.com') }
    )

    const safe = toSafeError(error)

    expect(safe.cause.message).toBe('No account for REDACTED-EMAIL')
    expect(safe.errors[0].message).toBe('call REDACTED-PHONE')
  })

  test('stops following a self-referencing cause chain', () => {
    const error = new Error('loop')
    error.cause = error

    expect(() => toSafeError(error)).not.toThrow()
  })

  test('keeps an own name and tolerates a missing message and stack', () => {
    const error = Object.assign(new Error('x'), {
      name: 'CustomError',
      stack: undefined
    })
    error.message = undefined

    const safe = toSafeError(error)

    expect(safe.name).toBe('CustomError')
    expect(safe.message).toBe('')
    expect(safe.stack).toBeUndefined()
  })

  test('returns other non-error values unchanged', () => {
    const value = { reason: 'x' }
    expect(toSafeError(value)).toBe(value)
    expect(toSafeError(undefined)).toBeUndefined()
  })
})
