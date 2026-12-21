import {
  TEST_IDS,
  createSigningKeys,
  signAccessToken,
  signV1AccessToken,
  unsignedToken,
  validClaims
} from '#/test-helpers/entra-tokens.js'
import { devToken, grantAccess } from '#/test-helpers/auth-headers.js'

const INGEST_TOKEN = 'test-ingest-token'
const CONFIG_KEYS = {
  'auth.devBypass': false,
  'auth.entraTenantId': TEST_IDS.tenant,
  'auth.entraBackendClientId': TEST_IDS.backendClient,
  'auth.allowedClientIds': TEST_IDS.dashboardClient,
  'auth.acceptV1Tokens': false
}

describe('#entra-auth strategy', () => {
  let server
  let keys
  let logged
  let previous
  let config

  const bearer = (token) => ({ authorization: `Bearer ${token}` })
  const get = (url, headers) => server.inject({ url, headers })
  const tokenFor = (claims, options) => signAccessToken(keys, claims, options)

  beforeAll(async () => {
    ;({ config } = await import('#/config.js'))
    previous = Object.fromEntries(
      Object.keys(CONFIG_KEYS).map((key) => [key, config.get(key)])
    )
    for (const [key, value] of Object.entries(CONFIG_KEYS)) {
      config.set(key, value)
    }
    process.env.INGEST_TOKEN = INGEST_TOKEN
    config.set('ingest.token', INGEST_TOKEN)

    keys = await createSigningKeys()
    const { createServer } = await import('#/server.js')
    server = await createServer({ jwks: keys.jwks })
    await server.initialize()
    server.ext('onRequest', (request, h) => {
      // The trace-log helpers skip a level the logger has switched off.
      request.logger.isLevelEnabled = () => true
      const wrap = (level) => {
        const original = request.logger[level].bind(request.logger)
        request.logger[level] = (...args) => {
          logged.push({ level, args })
          return original(...args)
        }
      }
      ;['warn', 'info', 'error', 'debug'].forEach(wrap)
      return h.continue
    })
  })

  afterAll(async () => {
    await server.stop({ timeout: 1000 })
    for (const [key, value] of Object.entries(previous)) {
      config.set(key, value)
    }
    config.set('ingest.token', '')
    delete process.env.INGEST_TOKEN
  })

  beforeEach(async () => {
    logged = []
    await server.db.collection('role_mappings').deleteMany({})
    await server.db.collection('projects').deleteMany({})
    await server.db.collection('repositories').deleteMany({})
  })

  const authFailure = () =>
    logged.find(
      ({ args }) =>
        args[0]?.event?.category === 'authentication' &&
        args[0]?.event?.outcome === 'failure'
    )

  const expectNoJwtLogged = () => {
    expect(JSON.stringify(logged)).not.toMatch(/eyJ/)
  }

  describe('authentication failures', () => {
    test('Should answer 401 with a Bearer challenge when no token is sent', async () => {
      const { statusCode, headers } = await get('/api/projects')

      expect(statusCode).toBe(401)
      expect(headers['www-authenticate']).toBe(
        'Bearer realm="mmo-cr-copilot-backend"'
      )
    })

    test('Should answer 401 invalid_request for a non-Bearer scheme', async () => {
      const { statusCode, headers } = await get('/api/projects', {
        authorization: 'Basic eDp5'
      })

      expect(statusCode).toBe(401)
      expect(headers['www-authenticate']).toContain('error="invalid_request"')
    })

    test.each([
      [
        'wrong audience',
        () => tokenFor({}, { audience: 'api://other' }),
        'audience'
      ],
      [
        'v1 issuer',
        () =>
          tokenFor(
            {},
            { issuer: `https://sts.windows.net/${TEST_IDS.tenant}/` }
          ),
        'version'
      ],
      ['expired', () => tokenFor({}, { expiresAt: 1 }), 'expired'],
      [
        'tampered',
        async () => {
          const [h, , s] = (await tokenFor({})).split('.')
          const p = Buffer.from(JSON.stringify(validClaims())).toString(
            'base64url'
          )
          return `${h}.${p}.${s}`
        },
        'signature'
      ],
      ['alg none', async () => unsignedToken(), 'signature'],
      [
        'unauthorised client',
        () => tokenFor({ azp: TEST_IDS.otherClient }),
        'client'
      ]
    ])('Should answer 401 invalid_token for %s', async (_, make, reason) => {
      const token = await make()

      const { statusCode, headers } = await get('/api/projects', bearer(token))

      expect(statusCode).toBe(401)
      expect(headers['www-authenticate']).toContain('error="invalid_token"')
      expect(authFailure().args[0].event).toMatchObject({
        outcome: 'failure',
        reason
      })
      expectNoJwtLogged()
    })

    test('Should never log the caller object id when a token is rejected', async () => {
      const token = await tokenFor({}, { audience: 'api://other' })

      const { statusCode } = await get('/api/projects', bearer(token))

      expect(statusCode).toBe(401)
      expect(authFailure().args[1]).toMatch(
        /^\[AUTHENTICATION\]\[ACCESS-TOKEN\]\[logFailure\]\[FAILURE\]/
      )
      expect(authFailure().args[0].user).toBeUndefined()
      expect(JSON.stringify(logged)).not.toContain(TEST_IDS.oid)
    })

    test('Should answer 403 insufficient_scope when access_as_user is missing', async () => {
      const token = await tokenFor({ scp: 'other' })

      const { statusCode, headers } = await get('/api/projects', bearer(token))

      expect(statusCode).toBe(403)
      expect(headers['www-authenticate']).toContain(
        'error="insufficient_scope"'
      )
    })

    test('Should answer 403 for group overage and log the reason', async () => {
      const token = await tokenFor({ groups: undefined, hasgroups: true })

      const { statusCode } = await get('/api/projects', bearer(token))

      expect(statusCode).toBe(403)
      expect(authFailure().args[0].event.reason).toBe('group-overage')
      expectNoJwtLogged()
    })

    test('Should refuse a dev token when the bypass is off', async () => {
      const { statusCode } = await get(
        '/api/projects',
        bearer(devToken({ oid: 'someone' }))
      )

      expect(statusCode).toBe(401)
    })
  })

  describe('authenticated requests', () => {
    test('Should serve an empty project list to a valid token with no mappings', async () => {
      const token = await tokenFor({})

      const { statusCode, result } = await get('/api/projects', bearer(token))

      expect(statusCode).toBe(200)
      expect(result.projects).toEqual([])
      const success = logged.find(({ level }) => level === 'debug')
      expect(success.args[1]).toMatch(
        /^\[AUTHENTICATION\]\[ACCESS-TOKEN\]\[authenticate\]\[SUCCESS\]/
      )
      expect(JSON.stringify(logged)).not.toContain(TEST_IDS.oid)
    })

    test('Should ignore a roles claim without an admin mapping', async () => {
      const token = await tokenFor({ roles: ['Dashboard.Admin'] })

      const { statusCode } = await get('/api/role-mappings', bearer(token))

      expect(statusCode).toBe(403)
    })

    test('Should grant admin only through the role mapping', async () => {
      await grantAccess(server.db)
      const token = await tokenFor({
        groups: ['AG-Users-CopilotAnalytics-Dashboard-Admin']
      })

      const { statusCode } = await get('/api/role-mappings', bearer(token))

      expect(statusCode).toBe(200)
    })

    test('Should validate the token on every request', async () => {
      const token = await tokenFor(
        {},
        { expiresAt: Math.floor(Date.now() / 1000) + 3600 }
      )
      const first = await get('/api/auth/me', bearer(token))
      const second = await get('/api/auth/me', bearer(`${token}x`))

      expect(first.statusCode).toBe(200)
      expect(second.statusCode).toBe(401)
    })
  })

  describe('v1 access tokens', () => {
    const v1TokenFor = (claims, options) =>
      signV1AccessToken(keys, claims, options)

    test('Should refuse a v1 token while AUTH_ACCEPT_V1_TOKENS is off', async () => {
      const { statusCode, headers } = await get(
        '/api/auth/me',
        bearer(await v1TokenFor({}))
      )

      expect(statusCode).toBe(401)
      expect(headers['www-authenticate']).toContain('error="invalid_token"')
      expect(authFailure().args[0].event.reason).toBe('version')
      expectNoJwtLogged()
    })

    describe('with AUTH_ACCEPT_V1_TOKENS on', () => {
      beforeAll(() => config.set('auth.acceptV1Tokens', true))
      afterAll(() => config.set('auth.acceptV1Tokens', false))

      test('Should serve /api/auth/me to a valid v1 token', async () => {
        const { statusCode, result } = await get(
          '/api/auth/me',
          bearer(await v1TokenFor({}))
        )

        expect(statusCode).toBe(200)
        expect(result.user.email).toBe('test.user@example.test')
      })

      test('Should authorize a v1 token whose group has a role mapping', async () => {
        await grantAccess(server.db)
        const token = await v1TokenFor({
          groups: ['AG-Users-CopilotAnalytics-Dashboard-Admin']
        })

        const { statusCode, result } = await server.inject({
          method: 'POST',
          url: '/api/auth/authorize',
          headers: bearer(token)
        })

        expect(statusCode).toBe(200)
        expect(result.user.roles).toEqual(['Dashboard.Admin'])
      })

      test('Should answer 401 for a v1 token from an unlisted client and log only the reason', async () => {
        const token = await v1TokenFor({ appid: TEST_IDS.otherClient })

        const { statusCode } = await get('/api/auth/me', bearer(token))

        expect(statusCode).toBe(401)
        expect(authFailure().args[0].event.reason).toBe('client')
        expectNoJwtLogged()
        expect(JSON.stringify(logged)).not.toContain('test.user@example.test')
      })

      test('Should answer 403 insufficient_scope for a v1 token without access_as_user', async () => {
        const { statusCode, headers } = await get(
          '/api/auth/me',
          bearer(await v1TokenFor({ scp: 'other' }))
        )

        expect(statusCode).toBe(403)
        expect(headers['www-authenticate']).toContain(
          'error="insufficient_scope"'
        )
      })
    })
  })

  describe('routes that stay open', () => {
    test('Should serve /health without a token', async () => {
      expect((await get('/health')).statusCode).toBe(200)
    })

    test('Should reach the ingest handlers without a bearer token once the ingest token matches', async () => {
      const { statusCode } = await server.inject({
        method: 'POST',
        url: '/api/payloads',
        headers: { 'x-ingest-token': INGEST_TOKEN },
        payload: {}
      })

      // Past authentication: the handler's own validation rejects the empty body
      expect(statusCode).toBe(400)
    })

    test('Should keep auth disabled on exactly the expected routes', () => {
      const open = server
        .table()
        .filter((route) => route.settings.auth === false)
        .map((route) => `${route.method.toUpperCase()} ${route.path}`)
        .sort()

      expect(open).toEqual([
        'GET /api/ingest/repositories/{fullName}',
        'GET /health',
        'POST /api/payloads',
        'POST /api/survival'
      ])
    })
  })
})

describe('#entra-auth start-up', () => {
  const TENANT = '99999999-9999-4999-8999-999999999996'
  const KEYS = {
    'auth.devBypass': false,
    'auth.entraTenantId': TENANT,
    'auth.acceptV1Tokens': true
  }
  let config
  let previous
  let fetchSpy

  beforeAll(async () => {
    ;({ config } = await import('#/config.js'))
    previous = Object.fromEntries(
      Object.keys(KEYS).map((key) => [key, config.get(key)])
    )
    for (const [key, value] of Object.entries(KEYS)) {
      config.set(key, value)
    }
  })

  afterAll(() => {
    for (const [key, value] of Object.entries(previous)) {
      config.set(key, value)
    }
  })

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ keys: [] }), {
          headers: { 'content-type': 'application/json' }
        })
    )
  })

  afterEach(() => fetchSpy.mockRestore())

  test('Should log the v1.0 setting and warm both signing key sets', async () => {
    const Hapi = (await import('@hapi/hapi')).default
    const { entraAuth } = await import('#/plugins/entra-auth.js')
    const logger = { info: vi.fn(), warn: vi.fn() }
    const server = Hapi.server()
    server.decorate('server', 'logger', logger)
    await server.register(entraAuth)

    await server.start()
    try {
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2))
    } finally {
      await server.stop()
    }

    expect(fetchSpy.mock.calls.map(([url]) => String(url)).sort()).toEqual([
      `https://login.microsoftonline.com/${TENANT}/discovery/keys`,
      `https://login.microsoftonline.com/${TENANT}/discovery/v2.0/keys`
    ])
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({ action: 'accept-v1-tokens' })
      }),
      expect.stringMatching(/^\[AUTHENTICATION\]\[ACCESS-TOKEN\]\[warm\]/)
    )
  })
})
