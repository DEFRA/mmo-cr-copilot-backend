import {
  TOKEN_ERRORS,
  TokenError,
  createJwksResolver,
  verifyAccessToken
} from '#/common/helpers/token-validator.js'
import {
  ISSUER,
  TEST_IDS,
  TEST_SETTINGS,
  V1_AUDIENCE,
  V1_ISSUER,
  createSigningKeys,
  signAccessToken,
  signV1AccessToken,
  unsignedToken,
  validClaims,
  validV1Claims
} from '#/test-helpers/entra-tokens.js'

describe('#verifyAccessToken', () => {
  let keys
  let otherKeys
  const now = () => Math.floor(Date.now() / 1000)

  beforeAll(async () => {
    keys = await createSigningKeys()
    otherKeys = await createSigningKeys()
  })

  const verify = (token, settings = {}) =>
    verifyAccessToken(token, {
      jwks: keys.jwks,
      settings: { ...TEST_SETTINGS, ...settings }
    })

  const sign = (claims, options) => signAccessToken(keys, claims, options)

  describe('valid tokens', () => {
    test('Should return the caller claims with group names kept exactly', async () => {
      const claims = await verify(
        await sign({ groups: ['AG-Mixed-Case', 'ag-mixed-case'] })
      )

      expect(claims).toEqual({
        oid: TEST_IDS.oid,
        tid: TEST_IDS.tenant,
        name: 'Test User',
        email: 'test.user@example.test',
        groups: ['AG-Mixed-Case', 'ag-mixed-case']
      })
    })

    test('Should accept a client-secret or certificate flow (azpacr 1 or 2)', async () => {
      await expect(verify(await sign({ azpacr: '2' }))).resolves.toBeDefined()
      await expect(verify(await sign({ azpacr: 1 }))).resolves.toBeDefined()
    })

    test('Should tolerate 60 seconds of clock skew either way', async () => {
      await expect(
        verify(await sign({}, { notBefore: now() + 30 }))
      ).resolves.toBeDefined()
      await expect(
        verify(await sign({}, { expiresAt: now() - 30 }))
      ).resolves.toBeDefined()
    })

    test('Should treat a token with no groups claim as having no groups', async () => {
      const claims = await verify(await sign({ groups: undefined }))

      expect(claims.groups).toEqual([])
    })
  })

  describe('rejected tokens', () => {
    const wrongKey = async () =>
      signAccessToken(keys, {}, { key: otherKeys.privateKey })

    test.each([
      [
        'wrong audience',
        () => sign({}, { audience: 'api://someone-else' }),
        TOKEN_ERRORS.audience
      ],
      [
        'the App ID URI as audience',
        () => sign({}, { audience: `api://${TEST_IDS.backendClient}` }),
        TOKEN_ERRORS.audience
      ],
      ['missing scp', () => sign({ scp: undefined }), TOKEN_ERRORS.scope],
      [
        'wrong scp',
        () => sign({ scp: 'user_impersonation' }),
        TOKEN_ERRORS.scope
      ],
      [
        'scp that only contains the scope as a substring',
        () => sign({ scp: 'access_as_user_extra' }),
        TOKEN_ERRORS.scope
      ],
      [
        'v1 issuer',
        () =>
          sign(
            { ver: '1.0' },
            { issuer: `https://sts.windows.net/${TEST_IDS.tenant}/` }
          ),
        TOKEN_ERRORS.version
      ],
      [
        'issuer for another tenant',
        () =>
          sign(
            {},
            {
              issuer: `https://login.microsoftonline.com/${TEST_IDS.otherClient}/v2.0`
            }
          ),
        TOKEN_ERRORS.issuer
      ],
      [
        'wrong tid',
        () => sign({ tid: TEST_IDS.otherClient }),
        TOKEN_ERRORS.tenant
      ],
      ['missing tid', () => sign({ tid: undefined }), TOKEN_ERRORS.tenant],
      ['ver 1.0', () => sign({ ver: '1.0' }), TOKEN_ERRORS.version],
      ['missing ver', () => sign({ ver: undefined }), TOKEN_ERRORS.version],
      [
        'azp not in the allow-list',
        () => sign({ azp: TEST_IDS.otherClient }),
        TOKEN_ERRORS.client
      ],
      ['missing azp', () => sign({ azp: undefined }), TOKEN_ERRORS.client],
      [
        'azpacr 0 (public client)',
        () => sign({ azpacr: '0' }),
        TOKEN_ERRORS.client
      ],
      [
        'missing azpacr',
        () => sign({ azpacr: undefined }),
        TOKEN_ERRORS.client
      ],
      [
        'an expired token beyond tolerance',
        () => sign({}, { expiresAt: now() - 120 }),
        TOKEN_ERRORS.expired
      ],
      [
        'nbf in the future beyond tolerance',
        () => sign({}, { notBefore: now() + 300 }),
        TOKEN_ERRORS.notYetValid
      ],
      ['alg none', async () => unsignedToken(), TOKEN_ERRORS.signature],
      [
        'HS256 signed with the public key material',
        async () => {
          const { SignJWT } = await import('jose')
          return new SignJWT(validClaims())
            .setProtectedHeader({ alg: 'HS256', kid: keys.kid })
            .setIssuer(ISSUER)
            .setAudience(TEST_IDS.backendClient)
            .setIssuedAt()
            .setNotBefore(now())
            .setExpirationTime('1h')
            .sign(new TextEncoder().encode('shared-secret-shared-secret-1234'))
        },
        TOKEN_ERRORS.signature
      ],
      [
        'a tampered payload',
        async () => {
          const [header, , signature] = (await sign({})).split('.')
          const payload = Buffer.from(
            JSON.stringify({ ...validClaims(), oid: TEST_IDS.dashboardClient })
          ).toString('base64url')
          return `${header}.${payload}.${signature}`
        },
        TOKEN_ERRORS.signature
      ],
      ['a signature from another key', wrongKey, TOKEN_ERRORS.signature],
      ['a missing oid', () => sign({ oid: undefined }), TOKEN_ERRORS.subject],
      [
        'an oid that is not a GUID',
        () => sign({ oid: 'someone' }),
        TOKEN_ERRORS.subject
      ],
      [
        'group overage via hasgroups',
        () => sign({ groups: undefined, hasgroups: true }),
        TOKEN_ERRORS.overage
      ],
      [
        'group overage via _claim_names',
        () =>
          sign({
            groups: undefined,
            _claim_names: { groups: 'src1' },
            _claim_sources: { src1: { endpoint: 'https://graph.example' } }
          }),
        TOKEN_ERRORS.overage
      ],
      ['a malformed token', async () => 'not.a.jwt', TOKEN_ERRORS.signature]
    ])('Should reject %s', async (_, makeToken, code) => {
      const error = await verify(await makeToken()).catch((e) => e)

      expect(error).toBeInstanceOf(TokenError)
      expect(error.code).toBe(code)
    })

    test.each([undefined, '', null])(
      'Should reject a missing token (%s)',
      async (token) => {
        await expect(verify(token)).rejects.toMatchObject({
          code: TOKEN_ERRORS.missing
        })
      }
    )

    test('Should refuse a valid token when Entra is not configured', async () => {
      await expect(
        verify(await sign({}), { tenantId: '' })
      ).rejects.toMatchObject({ code: TOKEN_ERRORS.jwks })
    })

    test('Should report an unavailable signing key', async () => {
      const unknownKey = await createSigningKeys('another-kid')
      const token = await signAccessToken(unknownKey)

      await expect(verify(token)).rejects.toMatchObject({
        code: TOKEN_ERRORS.jwks
      })
    })
  })

  describe('v1 access tokens', () => {
    const verifyV1 = (token, settings = {}) =>
      verify(token, { acceptV1Tokens: true, ...settings })
    const signV1 = (claims, options) => signV1AccessToken(keys, claims, options)

    test('Should accept a v1 token for the App ID URI audience and map upn to email', async () => {
      const claims = await verifyV1(await signV1({}))

      expect(claims).toEqual({
        oid: TEST_IDS.oid,
        tid: TEST_IDS.tenant,
        name: 'Test User',
        email: 'test.user@example.test',
        groups: ['AG-Test-Project-User']
      })
    })

    test('Should accept a v1 token whose audience is the bare client ID', async () => {
      await expect(
        verifyV1(await signV1({}, { audience: TEST_IDS.backendClient }))
      ).resolves.toBeDefined()
    })

    test('Should fall back to unique_name when upn is absent', async () => {
      const claims = await verifyV1(
        await signV1({ upn: undefined, unique_name: 'legacy@example.test' })
      )

      expect(claims.email).toBe('legacy@example.test')
    })

    test('Should prefer email over upn', async () => {
      const claims = await verifyV1(
        await signV1({ email: 'mail@example.test' })
      )

      expect(claims.email).toBe('mail@example.test')
    })

    test('Should accept a client-secret or certificate flow (appidacr 1 or 2)', async () => {
      await expect(
        verifyV1(await signV1({ appidacr: '2' }))
      ).resolves.toBeDefined()
      await expect(
        verifyV1(await signV1({ appidacr: 1 }))
      ).resolves.toBeDefined()
    })

    test('Should still accept v2 tokens when v1 tokens are accepted', async () => {
      const claims = await verifyV1(await sign({}))

      expect(claims.email).toBe('test.user@example.test')
    })

    test('Should reject a v1 token when v1 tokens are not accepted', async () => {
      await expect(verify(await signV1({}))).rejects.toMatchObject({
        code: TOKEN_ERRORS.version
      })
    })

    test.each([
      [
        'a v1 issuer for another tenant',
        () =>
          signV1(
            {},
            { issuer: `https://sts.windows.net/${TEST_IDS.otherClient}/` }
          ),
        TOKEN_ERRORS.issuer
      ],
      ['a malformed token', async () => 'not.a.jwt', TOKEN_ERRORS.signature],
      [
        'a wrong tid',
        () => signV1({ tid: TEST_IDS.otherClient }),
        TOKEN_ERRORS.tenant
      ],
      [
        'a v1 issuer claiming ver 2.0',
        () => signV1({ ver: '2.0' }),
        TOKEN_ERRORS.version
      ],
      ['a missing ver', () => signV1({ ver: undefined }), TOKEN_ERRORS.version],
      [
        'a v2 issuer claiming ver 1.0',
        () => sign({ ver: '1.0' }),
        TOKEN_ERRORS.version
      ],
      [
        'a v2 issuer carrying v1 claims',
        () => signV1({}, { issuer: ISSUER, audience: TEST_IDS.backendClient }),
        TOKEN_ERRORS.client
      ],
      [
        'a v2 issuer with the App ID URI audience',
        () => sign({}, { audience: V1_AUDIENCE }),
        TOKEN_ERRORS.audience
      ],
      [
        'a wrong audience',
        () => signV1({}, { audience: 'api://someone-else' }),
        TOKEN_ERRORS.audience
      ],
      [
        'the audience of another app',
        () => signV1({}, { audience: TEST_IDS.otherClient }),
        TOKEN_ERRORS.audience
      ],
      [
        'appid not in the allow-list',
        () => signV1({ appid: TEST_IDS.otherClient }),
        TOKEN_ERRORS.client
      ],
      [
        'a missing appid',
        () => signV1({ appid: undefined }),
        TOKEN_ERRORS.client
      ],
      [
        'the client only in azp',
        () =>
          signV1({
            appid: undefined,
            azp: TEST_IDS.dashboardClient,
            azpacr: '1'
          }),
        TOKEN_ERRORS.client
      ],
      [
        'appidacr 0 (public client)',
        () => signV1({ appidacr: '0' }),
        TOKEN_ERRORS.client
      ],
      [
        'a missing appidacr',
        () => signV1({ appidacr: undefined }),
        TOKEN_ERRORS.client
      ],
      ['a missing scp', () => signV1({ scp: undefined }), TOKEN_ERRORS.scope],
      [
        'a wrong scp',
        () => signV1({ scp: 'user_impersonation' }),
        TOKEN_ERRORS.scope
      ],
      [
        'an oid that is not a GUID',
        () => signV1({ oid: 'someone' }),
        TOKEN_ERRORS.subject
      ],
      [
        'group overage',
        () => signV1({ groups: undefined, hasgroups: true }),
        TOKEN_ERRORS.overage
      ],
      [
        'an expired token beyond tolerance',
        () => signV1({}, { expiresAt: now() - 120 }),
        TOKEN_ERRORS.expired
      ],
      [
        'a signature from another key',
        () => signV1({}, { key: otherKeys.privateKey }),
        TOKEN_ERRORS.signature
      ],
      [
        'alg none',
        async () =>
          unsignedToken({
            ...validV1Claims(),
            iss: V1_ISSUER,
            aud: V1_AUDIENCE
          }),
        TOKEN_ERRORS.signature
      ]
    ])('Should reject a v1 token with %s', async (_, makeToken, code) => {
      const error = await verifyV1(await makeToken()).catch((e) => e)

      expect(error).toBeInstanceOf(TokenError)
      expect(error.code).toBe(code)
    })
  })

  describe('dev tokens', () => {
    const dev = (claims) =>
      `dev-mock.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`

    test('Should be refused unless the bypass is enabled', async () => {
      await expect(verify(dev({ oid: 'x' }))).rejects.toMatchObject({
        code: TOKEN_ERRORS.malformed
      })
    })

    test('Should be accepted with the bypass and keep group names', async () => {
      const claims = await verify(dev({ oid: 'dev-1', groups: ['AG-Dev'] }), {
        devBypass: true
      })

      expect(claims).toMatchObject({ oid: 'dev-1', groups: ['AG-Dev'] })
    })

    test('Should still reject overage and malformed payloads with the bypass', async () => {
      await expect(
        verify(dev({ oid: 'dev-1', hasgroups: true }), { devBypass: true })
      ).rejects.toMatchObject({ code: TOKEN_ERRORS.overage })
      await expect(
        verify('dev-mock.%%%', { devBypass: true })
      ).rejects.toMatchObject({ code: TOKEN_ERRORS.malformed })
      await expect(
        verify(dev({ oid: '' }), { devBypass: true })
      ).rejects.toMatchObject({ code: TOKEN_ERRORS.subject })
    })
  })
})

describe('#createJwksResolver', () => {
  const timing = { timeoutMs: 1000, cacheMaxAgeMs: 1000, cooldownMs: 1000 }

  test('Should keep one resolver per tenant and token version', () => {
    const tenantId = '99999999-9999-4999-8999-999999999991'
    const v2 = createJwksResolver({ tenantId, ...timing })

    expect(createJwksResolver({ tenantId, ...timing })).toBe(v2)
    expect(
      createJwksResolver({ tenantId, ...timing, version: '1.0' })
    ).not.toBe(v2)
  })

  test('Should fetch v1 signing keys from the v1 discovery endpoint', async () => {
    const tenantId = '99999999-9999-4999-8999-999999999992'
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ keys: [] }), {
        headers: { 'content-type': 'application/json' }
      })
    )
    try {
      await createJwksResolver({ tenantId, ...timing, version: '1.0' })(
        { alg: 'RS256', kid: 'x' },
        { payload: '', signature: '' }
      ).catch(() => {})

      expect(String(fetchSpy.mock.calls[0][0])).toBe(
        `https://login.microsoftonline.com/${tenantId}/discovery/keys`
      )
    } finally {
      fetchSpy.mockRestore()
    }
  })

  test('Should refuse an unknown token version', () => {
    expect(() =>
      createJwksResolver({
        tenantId: '99999999-9999-4999-8999-999999999993',
        ...timing,
        version: '3.0'
      })
    ).toThrow('Unknown token version 3.0')
  })
})

describe('#verifyAccessToken signing key endpoints', () => {
  let fetchSpy
  let keys

  beforeAll(async () => {
    const { exportJWK, generateKeyPair } = await import('jose')
    const { publicKey, privateKey } = await generateKeyPair('RS256')
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }
    keys = { privateKey, kid: 'k1', jwk }
  })

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ keys: [keys.jwk] }), {
          headers: { 'content-type': 'application/json' }
        })
    )
  })

  afterEach(() => fetchSpy.mockRestore())

  test.each([
    [
      'v2.0',
      '99999999-9999-4999-8999-999999999994',
      false,
      'discovery/v2.0/keys'
    ],
    ['v1.0', '99999999-9999-4999-8999-999999999995', true, 'discovery/keys']
  ])(
    'Should verify a %s token with keys from its own discovery endpoint',
    async (_, tenantId, isV1, path) => {
      const settings = { ...TEST_SETTINGS, tenantId, acceptV1Tokens: true }
      const sign = isV1 ? signV1AccessToken : signAccessToken
      const token = await sign(
        keys,
        { tid: tenantId },
        {
          issuer: isV1
            ? `https://sts.windows.net/${tenantId}/`
            : `https://login.microsoftonline.com/${tenantId}/v2.0`
        }
      )

      await expect(
        verifyAccessToken(token, { settings })
      ).resolves.toMatchObject({ tid: tenantId })
      expect(String(fetchSpy.mock.calls[0][0])).toBe(
        `https://login.microsoftonline.com/${tenantId}/${path}`
      )
    }
  )
})
