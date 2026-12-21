import { getTraceId } from '@defra/hapi-tracing'
import { loggerOptions } from './logger-options.js'

vi.mock('@defra/hapi-tracing', () => ({
  getTraceId: vi.fn()
}))

describe('#loggerOptions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test('Should configure standard options', () => {
    expect(loggerOptions.ignorePaths).toContain('/health')
    expect(loggerOptions.nesting).toBe(true)
    expect(typeof loggerOptions.level).toBe('string')
    expect(Array.isArray(loggerOptions.redact.paths)).toBe(true)
  })

  test('Should return trace ID in mixin when available', () => {
    vi.mocked(getTraceId).mockReturnValue('trace-xyz-123')

    const mixinValues = loggerOptions.mixin()
    expect(mixinValues).toEqual({ trace: { id: 'trace-xyz-123' } })
  })

  test('Should return empty object in mixin when trace ID is not available', () => {
    vi.mocked(getTraceId).mockReturnValue(undefined)

    const mixinValues = loggerOptions.mixin()
    expect(mixinValues).toEqual({})
  })

  test('Should dynamically load pino-pretty format when configured', async () => {
    const previous = { ...process.env }
    process.env.LOG_FORMAT = 'pino-pretty'
    vi.resetModules()

    try {
      const { loggerOptions: prettyOptions } =
        await import('./logger-options.js')
      expect(prettyOptions.stream).toBeDefined()
    } finally {
      process.env = previous
      vi.resetModules()
    }
  })

  test('Should fall back to ECS when pino-pretty cannot be resolved', async () => {
    const previous = { ...process.env }
    process.env.LOG_FORMAT = 'pino-pretty'
    vi.resetModules()
    vi.doMock('pino-pretty', () => {
      throw new Error("Cannot find package 'pino-pretty'")
    })

    try {
      const { loggerOptions: fallbackOptions } =
        await import('./logger-options.js')
      expect(fallbackOptions.stream).toBeUndefined()
      expect(fallbackOptions.formatters).toBeDefined()
    } finally {
      vi.doUnmock('pino-pretty')
      process.env = previous
      vi.resetModules()
    }
  })

  describe('Shared log destination', () => {
    afterEach(() => {
      vi.doUnmock('@defra/cdp-auditing')
      vi.resetModules()
    })

    test('Should share one destination between the app, request and audit loggers for ECS', async () => {
      const previous = { ...process.env }
      process.env.LOG_FORMAT = 'ecs'
      const setAuditDestination = vi.fn()
      vi.resetModules()
      vi.doMock('@defra/cdp-auditing', () => ({ setAuditDestination }))

      try {
        const { logDestination } = await import('./logger-options.js')
        const { requestLogger } = await import('./request-logger.js')

        expect(logDestination).toBeDefined()
        expect(requestLogger.options.stream).toBe(logDestination)
        expect(setAuditDestination).toHaveBeenCalledWith(logDestination)
      } finally {
        process.env = previous
      }
    })

    test('Should keep the pino-pretty stream and set no shared destination', async () => {
      const previous = { ...process.env }
      process.env.LOG_FORMAT = 'pino-pretty'
      const setAuditDestination = vi.fn()
      vi.resetModules()
      vi.doMock('@defra/cdp-auditing', () => ({ setAuditDestination }))

      try {
        const { logDestination, loggerOptions: prettyOptions } =
          await import('./logger-options.js')
        const { requestLogger } = await import('./request-logger.js')

        expect(logDestination).toBeUndefined()
        expect(requestLogger.options.stream).toBe(prettyOptions.stream)
        expect(setAuditDestination).not.toHaveBeenCalled()
      } finally {
        process.env = previous
      }
    })
  })

  describe('Request messages', () => {
    test('Should leave the path out of the request complete message', () => {
      const request = {
        method: 'put',
        path: '/api/projects/CRAR/user-groups',
        raw: { res: { headersSent: true, statusCode: 404 } }
      }

      expect(loggerOptions.customRequestCompleteMessage(request, 3)).toBe(
        '[HTTP][REQUEST][onResponse][COMPLETE][{"method":"PUT","statusCode":404,"durationMs":3}]'
      )
    })

    test('Should mask personal data in the request error message', () => {
      expect(
        loggerOptions.customRequestErrorMessage(
          {},
          new Error('dup [key]\n jane@example.com')
        )
      ).toBe('[HTTP][REQUEST][onRequestError][FAILURE][dup key REDACTED-EMAIL]')
    })
  })

  test('Should mask personal data in logged errors for ECS', async () => {
    const previous = { ...process.env }
    process.env.LOG_FORMAT = 'ecs'
    vi.resetModules()

    try {
      const { loggerOptions: ecsOptions } = await import('./logger-options.js')
      const formatted = ecsOptions.formatters.log({
        err: new Error('No account for jane@example.com')
      })

      expect(formatted.error.message).toBe('No account for REDACTED-EMAIL')
      expect(JSON.stringify(formatted)).not.toContain('jane@example.com')
      expect(ecsOptions.formatters.log({ a: 1 })).not.toHaveProperty('error')
    } finally {
      process.env = previous
      vi.resetModules()
    }
  })
})
