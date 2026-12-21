import { createRemoteJWKSet, decodeJwt, errors, jwtVerify } from 'jose'

import { config } from '#/config.js'
import {
  GUID_PATTERN,
  parseGuidList
} from '#/common/helpers/convict/validate-guid.js'

export const TOKEN_ERRORS = {
  missing: 'missing',
  malformed: 'malformed',
  signature: 'signature',
  expired: 'expired',
  notYetValid: 'not-yet-valid',
  issuer: 'issuer',
  audience: 'audience',
  version: 'version',
  tenant: 'tenant',
  scope: 'scope',
  client: 'client',
  subject: 'subject',
  overage: 'overage',
  jwks: 'jwks'
}

export class TokenError extends Error {
  constructor(code, message = code) {
    super(message)
    this.name = 'TokenError'
    this.code = code
  }
}

const DEV_TOKEN_PREFIX = 'dev-mock'
const V2_REQUIRED_CLAIMS = [
  'exp',
  'iat',
  'nbf',
  'oid',
  'tid',
  'scp',
  'azp',
  'ver'
]
const V1_REQUIRED_CLAIMS = [
  'exp',
  'iat',
  'nbf',
  'oid',
  'tid',
  'scp',
  'appid',
  'ver'
]
// A missing claim is reported as the check that needed it.
const MISSING_CLAIM_ERRORS = {
  iss: TOKEN_ERRORS.issuer,
  aud: TOKEN_ERRORS.audience,
  ver: TOKEN_ERRORS.version,
  tid: TOKEN_ERRORS.tenant,
  scp: TOKEN_ERRORS.scope,
  azp: TOKEN_ERRORS.client,
  appid: TOKEN_ERRORS.client
}
const jwksByTenant = new Map()

/** Reads the validation settings at call time so tests can change config. */
export function readAuthSettings() {
  return {
    tenantId: config.get('auth.entraTenantId'),
    clientId: config.get('auth.entraBackendClientId'),
    scope: config.get('auth.entraBackendScope'),
    allowedClientIds: parseGuidList(config.get('auth.allowedClientIds')),
    acceptV1Tokens: config.get('auth.acceptV1Tokens'),
    clockToleranceSeconds: config.get('auth.clockToleranceSeconds'),
    jwksTimeoutMs: config.get('auth.jwksTimeoutMs'),
    jwksCacheMaxAgeMs: config.get('auth.jwksCacheMaxAgeMs'),
    jwksCooldownMs: config.get('auth.jwksCooldownMs'),
    devBypass: config.get('auth.devBypass')
  }
}

const JWKS_PATHS = { '1.0': 'discovery/keys', '2.0': 'discovery/v2.0/keys' }

export function createJwksResolver({
  tenantId,
  timeoutMs,
  cacheMaxAgeMs,
  cooldownMs,
  version = '2.0'
}) {
  if (!JWKS_PATHS[version]) {
    throw new Error(`Unknown token version ${version}`)
  }
  const cacheKey = version === '1.0' ? `${tenantId}/v1` : tenantId
  if (!jwksByTenant.has(cacheKey)) {
    jwksByTenant.set(
      cacheKey,
      createRemoteJWKSet(
        new URL(
          `https://login.microsoftonline.com/${tenantId}/${JWKS_PATHS[version]}`
        ),
        {
          timeoutDuration: timeoutMs,
          cacheMaxAge: cacheMaxAgeMs,
          cooldownDuration: cooldownMs
        }
      )
    )
  }
  return jwksByTenant.get(cacheKey)
}

// Group names are kept exactly as emitted; no normalisation or GUID check.
// email is for display only; a guest's unique_name may not be an address.
const toClaims = (payload) => ({
  oid: payload.oid,
  tid: payload.tid,
  name: payload.name,
  email:
    payload.email ??
    payload.preferred_username ??
    payload.upn ??
    payload.unique_name,
  groups: Array.isArray(payload.groups)
    ? payload.groups.filter((group) => typeof group === 'string')
    : []
})

function assertNoOverage(payload) {
  if (payload.hasgroups === true || payload._claim_names?.groups) {
    throw new TokenError(TOKEN_ERRORS.overage, 'Group overage')
  }
}

// Dev/test only: `dev-mock` or `dev-mock.<base64url JSON claims>`.
function parseDevToken(token) {
  const encoded = token.slice(DEV_TOKEN_PREFIX.length + 1)
  let claims = {}
  if (encoded) {
    try {
      claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    } catch {
      throw new TokenError(TOKEN_ERRORS.malformed, 'Malformed dev token')
    }
    if (claims === null || typeof claims !== 'object') {
      throw new TokenError(TOKEN_ERRORS.malformed, 'Malformed dev token')
    }
  }
  const payload = {
    oid: 'dev-user',
    tid: 'dev-tenant',
    name: 'Dev User',
    ...claims
  }
  if (typeof payload.oid !== 'string' || !payload.oid) {
    throw new TokenError(TOKEN_ERRORS.subject, 'Missing oid')
  }
  assertNoOverage(payload)
  return toClaims(payload)
}

const CLAIM_ERRORS = {
  nbf: [TOKEN_ERRORS.notYetValid, 'Token not yet valid'],
  iss: [TOKEN_ERRORS.issuer, 'Unexpected issuer'],
  aud: [TOKEN_ERRORS.audience, 'Unexpected audience']
}

const SIGNATURE_ERRORS = [
  errors.JWSSignatureVerificationFailed,
  errors.JWSInvalid,
  errors.JOSEAlgNotAllowed,
  errors.JWTInvalid
]

const SIGNING_KEY_ERRORS = [
  errors.JWKSTimeout,
  errors.JWKSNoMatchingKey,
  errors.JWKSMultipleMatchingKeys
]

const isOneOf = (error, types) => types.some((type) => error instanceof type)

function mapClaimError(error) {
  const [code, message] = CLAIM_ERRORS[error.claim] ?? [
    MISSING_CLAIM_ERRORS[error.claim] ?? TOKEN_ERRORS.subject,
    `Claim ${error.claim} is invalid`
  ]
  return new TokenError(code, message)
}

function mapJoseError(error) {
  if (error instanceof errors.JWTExpired) {
    return new TokenError(TOKEN_ERRORS.expired, 'Token expired')
  }
  if (error instanceof errors.JWTClaimValidationFailed) {
    return mapClaimError(error)
  }
  if (isOneOf(error, SIGNATURE_ERRORS)) {
    return new TokenError(TOKEN_ERRORS.signature, 'Invalid token signature')
  }
  if (isOneOf(error, SIGNING_KEY_ERRORS)) {
    return new TokenError(TOKEN_ERRORS.jwks, 'Signing key unavailable')
  }
  return new TokenError(TOKEN_ERRORS.malformed, 'Token could not be verified')
}

const isDevToken = (token) =>
  token === DEV_TOKEN_PREFIX || token.startsWith(`${DEV_TOKEN_PREFIX}.`)

const V1_ISSUER_PREFIX = 'https://sts.windows.net/'
const v1Issuer = (tenantId) => `${V1_ISSUER_PREFIX}${tenantId}/`

const v2Rules = ({ tenantId, clientId }) => ({
  version: '2.0',
  issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`,
  audience: clientId,
  requiredClaims: V2_REQUIRED_CLAIMS,
  clientClaim: 'azp',
  clientAuthClaim: 'azpacr'
})

const v1Rules = ({ tenantId, clientId }) => ({
  version: '1.0',
  issuer: v1Issuer(tenantId),
  audience: [`api://${clientId}`, clientId],
  requiredClaims: V1_REQUIRED_CLAIMS,
  clientClaim: 'appid',
  clientAuthClaim: 'appidacr'
})

const unverifiedIssuer = (token) => {
  try {
    return decodeJwt(token).iss
  } catch {
    return undefined
  }
}

// The unverified iss only selects which rule set applies; every check in
// that set is still enforced, so a token cannot opt out of any of them. A
// v1.0 token is refused up front when v1.0 is off so the logged reason says so.
function selectRules(token, settings) {
  const issuer = unverifiedIssuer(token)
  if (typeof issuer === 'string' && issuer.startsWith(V1_ISSUER_PREFIX)) {
    if (settings.acceptV1Tokens !== true) {
      throw new TokenError(TOKEN_ERRORS.version, 'v1.0 tokens are not accepted')
    }
    return v1Rules(settings)
  }
  return v2Rules(settings)
}

async function verifySignature(token, settings, rules, options) {
  const jwks =
    options.jwks ??
    createJwksResolver({
      tenantId: settings.tenantId,
      timeoutMs: settings.jwksTimeoutMs,
      cacheMaxAgeMs: settings.jwksCacheMaxAgeMs,
      cooldownMs: settings.jwksCooldownMs,
      version: rules.version
    })
  try {
    const { payload } = await jwtVerify(token, jwks, {
      algorithms: ['RS256'],
      issuer: rules.issuer,
      audience: rules.audience,
      clockTolerance: settings.clockToleranceSeconds,
      requiredClaims: rules.requiredClaims,
      ...(options.now ? { currentDate: options.now } : {})
    })
    return payload
  } catch (error) {
    throw mapJoseError(error)
  }
}

const ALLOWED_CLIENT_AUTH = new Set(['1', '2'])

function isAllowedClient(payload, settings, rules) {
  return (
    settings.allowedClientIds.includes(payload[rules.clientClaim]) &&
    ALLOWED_CLIENT_AUTH.has(String(payload[rules.clientAuthClaim]))
  )
}

function assertTokenClaims(payload, settings, rules) {
  if (payload.ver !== rules.version) {
    throw new TokenError(TOKEN_ERRORS.version, 'Unexpected token version')
  }
  if (payload.tid !== settings.tenantId) {
    throw new TokenError(TOKEN_ERRORS.tenant, 'Unexpected tenant')
  }
  const scopes = typeof payload.scp === 'string' ? payload.scp.split(' ') : []
  if (!scopes.includes(settings.scope)) {
    throw new TokenError(TOKEN_ERRORS.scope, 'Required scope missing')
  }
  if (!isAllowedClient(payload, settings, rules)) {
    throw new TokenError(TOKEN_ERRORS.client, 'Client is not allowed')
  }
  if (typeof payload.oid !== 'string' || !GUID_PATTERN.test(payload.oid)) {
    throw new TokenError(TOKEN_ERRORS.subject, 'Invalid oid')
  }
  assertNoOverage(payload)
}

/**
 * Verifies an Entra ID delegated access token (v2.0, or v1.0 when
 * acceptV1Tokens is on) issued for this API and
 * returns the caller's claims. Throws a TokenError with a stable `code` when
 * the token is invalid for any reason. Called on every request.
 * options: { jwks, settings, now }
 */
export async function verifyAccessToken(token, options = {}) {
  if (typeof token !== 'string' || !token) {
    throw new TokenError(TOKEN_ERRORS.missing, 'Token missing')
  }

  const settings = options.settings ?? readAuthSettings()

  if (isDevToken(token)) {
    if (!settings.devBypass) {
      throw new TokenError(TOKEN_ERRORS.malformed, 'Dev tokens are disabled')
    }
    return parseDevToken(token)
  }

  if (!settings.tenantId || !settings.clientId) {
    throw new TokenError(TOKEN_ERRORS.jwks, 'Entra is not configured')
  }

  const rules = selectRules(token, settings)
  const payload = await verifySignature(token, settings, rules, options)
  assertTokenClaims(payload, settings, rules)
  return toClaims(payload)
}
