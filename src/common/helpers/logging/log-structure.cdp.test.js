import { readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { createPipeline } from '@defra/cdp-log-pipeline'
import { ecsFormat } from '@elastic/ecs-pino-format'
import { pino } from 'pino'

import { formatLogMessage, logError, logInfo, logWarn } from './trace-log.js'

// Replays log lines through CDP's own copy of its log pipeline (Fluent Bit, OpenSearch Ingestion, index mapping),
// so a line that CDP would mask, strip or reject fails here instead of disappearing in OpenSearch.
const cdp = createPipeline({ serviceName: 'test', serviceVersion: 'test' })

function findSrcDir() {
  let dir = dirname(fileURLToPath(import.meta.url))
  while (basename(dir) !== 'src') {
    dir = dirname(dir)
  }
  return dir
}

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      return sourceFiles(path)
    }
    return entry.name.endsWith('.js') && !entry.name.endsWith('.test.js')
      ? [path]
      : []
  })
}

const LOGGING_CALL = /\blog(?:Info|Warn|Debug|Error)\(/
const TOKEN_LITERAL =
  /\b(?:journey|entity|fn|message|category|action|outcome|reason)\s*:\s*'([^']+)'/g
const CONSTANT_LITERAL =
  /\bconst\s+(?:LOG_\w+|\w*JOURNEY\w*|\w*ENTITY\w*)\s*=\s*'([^']+)'/g

function literalTokens() {
  const srcDir = findSrcDir()
  const tokens = new Map()
  for (const file of sourceFiles(srcDir)) {
    const source = readFileSync(file, 'utf8')
    if (!LOGGING_CALL.test(source)) {
      continue
    }
    for (const pattern of [TOKEN_LITERAL, CONSTANT_LITERAL]) {
      for (const [, token] of source.matchAll(pattern)) {
        tokens.set(token, relative(srcDir, file))
      }
    }
  }
  return [...tokens]
}

function captureEcsLogger() {
  const lines = []
  const stream = new Writable({
    write(chunk, _encoding, done) {
      lines.push(...chunk.toString().split('\n').filter(Boolean))
      done()
    }
  })
  const logger = pino(
    { ...ecsFormat({ serviceName: 'test', serviceVersion: 'test' }) },
    stream
  )
  return { logger, lines }
}

const HOSTILE_DYNAMIC =
  'user=jsmith name Jane Doe passw0rd1 Address 1 High Street postcode SW1A 1AA jane@example.com'

describe('#log structure (CDP)', () => {
  const tokens = literalTokens()

  test('finds the literal tokens used in code', () => {
    expect(tokens.length).toBeGreaterThan(0)
  })

  test.each(tokens)('%s (%s) reaches OpenSearch unmasked', (token) => {
    const message = `[${token}][next]`
    const { outcome, doc } = cdp(
      JSON.stringify({ 'log.level': 'info', message })
    )

    expect(outcome).toBe('indexed')
    expect(doc.message).toBe(message)
  })

  test('dynamic MESSAGE and data cannot mask the structure', () => {
    const prefix = '[JOURNEY][REF-1][ENTITY][fn]'
    const message = formatLogMessage({
      journey: 'JOURNEY',
      reference: 'REF-1',
      entity: 'ENTITY',
      fn: 'fn',
      message: HOSTILE_DYNAMIC,
      data: { username: 'jsmith' }
    })
    const { doc } = cdp(JSON.stringify({ 'log.level': 'info', message }))

    expect(doc.message.startsWith(prefix)).toBe(true)
  })
})

describe('#log lines (CDP)', () => {
  test('keep the message and the ECS event fields', () => {
    const { logger, lines } = captureEcsLogger()

    logInfo({
      logger,
      journey: 'AUTHENTICATION',
      reference: 'REF-1',
      entity: 'SIGN-IN',
      fn: 'callback',
      message: 'SUCCESS',
      event: {
        category: 'authentication',
        action: 'sign-in',
        outcome: 'success'
      },
      durationMs: 12
    })
    const { outcome, doc } = cdp(lines[0])

    expect(outcome).toBe('indexed')
    expect(doc.message).toBe(
      '[AUTHENTICATION][REF-1][SIGN-IN][callback][SUCCESS]'
    )
    expect(doc.event).toEqual({
      category: 'authentication',
      action: 'sign-in',
      outcome: 'success',
      reference: 'REF-1',
      duration: 12_000_000
    })
  })

  test('keep a masked error in the ECS error fields', () => {
    const { logger, lines } = captureEcsLogger()

    logError({
      logger,
      journey: 'AUTHENTICATION',
      entity: 'TOKEN',
      fn: 'verify',
      message: 'FAILURE',
      error: new Error('No account for jane@example.com')
    })
    const { outcome, doc } = cdp(lines[0])

    expect(outcome).toBe('indexed')
    expect(doc.error.message).toBe('No account for REDACTED-EMAIL')
    expect(JSON.stringify(doc)).not.toContain('jane@example.com')
  })

  test('never carry a user or arbitrary event data', () => {
    const { logger, lines } = captureEcsLogger()

    logWarn({
      logger,
      journey: 'AUTHENTICATION',
      entity: 'TOKEN',
      fn: 'verify',
      message: 'FAILURE',
      event: { outcome: 'failure', reason: { nested: true }, user: 'x' }
    })
    const { outcome, doc } = cdp(lines[0])

    expect(outcome).toBe('indexed')
    expect(doc.user).toBeUndefined()
    expect(doc.event).toEqual({ outcome: 'failure' })
  })
})
