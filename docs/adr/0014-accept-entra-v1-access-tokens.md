# 0014. Accept Entra v1.0 access tokens

- **Status:** Accepted
- **Date:** 2026-12-21

## Context

[ADR 0008](0008-role-mappings-and-authorize-endpoint.md) accepts only Entra v2.0 access tokens. The
backend app registration in the DEFRA tenant has `requestedAccessTokenVersion` set to `null`, so Entra
issues v1.0 access tokens for this API even though the dashboard uses the v2.0 endpoints: the token
version is chosen by the resource's registration, not by the endpoint the client calls. Every token
the dashboard obtains is therefore rejected, `POST /api/auth/authorize` answers `401`, and sign-in
ends on "Sign-in did not complete".

Changing the registration is a DEFRA change request that takes weeks. The dashboard's own ID token is
unaffected: ID tokens from the v2.0 endpoint are always v2.0.

## Decision

The service accepts v1.0 access tokens in addition to v2.0 when `AUTH_ACCEPT_V1_TOKENS` is `true`. It
defaults to `false` and is allowed in every environment.

The unverified `iss` only selects a rule set; every check in that set is enforced, including the
exact issuer `https://sts.windows.net/{tenant}/`. While the flag is off, a v1.0 token is rejected
before verification with reason `version`:

| Check          | v2.0 (unchanged)                                                                                          | v1.0                                         |
| :------------- | :-------------------------------------------------------------------------------------------------------- | :------------------------------------------- |
| Selected when  | Any other token                                                                                           | `iss` starts with `https://sts.windows.net/` |
| Issuer         | `https://login.microsoftonline.com/{tenant}/v2.0`                                                         | `https://sts.windows.net/{tenant}/`          |
| `ver`          | `2.0`                                                                                                     | `1.0`                                        |
| Audience       | `{client ID}`                                                                                             | `api://{client ID}` or `{client ID}`         |
| Calling client | `azp` allow-listed, `azpacr` 1 or 2                                                                       | `appid` allow-listed, `appidacr` 1 or 2      |
| Signing keys   | `/{tenant}/discovery/v2.0/keys`                                                                           | `/{tenant}/discovery/keys`                   |
| Shared         | RS256 only, `tid`, `scp` contains `access_as_user`, `oid` GUID, group overage, `exp`/`nbf` with tolerance | same                                         |

Version, issuer and audience are bound together, so tokens cannot mix them: a v2.0 issuer claiming
`ver` 1.0, a v1.0 issuer claiming `ver` 2.0, a v2.0 issuer with an `api://` audience and a v1.0 issuer
for another tenant are all rejected. The user's email is taken from `email`, then
`preferred_username`, then `upn`, then `unique_name`; it is for display only. Start-up logs once that
v1.0 tokens are accepted.

## Consequences

- Sign-in works without changing the app registration or the dashboard.
- Accepted risk: a second issuer and audience form is trusted. It is limited to this tenant, to this
  API's identifiers and to the allow-listed confidential clients, and is off unless configured.
- One more signing-key set is fetched and cached, from the same host.
- Exit plan: when convenient, ask for `requestedAccessTokenVersion: 2` on the registration. Once v2.0
  tokens arrive, set `AUTH_ACCEPT_V1_TOKENS=false`, then remove the v1.0 path in a later ADR.
- A v1.0 `aud` mirrors the resource the client requested, so the dashboard must keep requesting
  `api://{ENTRA_BACKEND_CLIENT_ID}/access_as_user`. Overriding the dashboard's `ENTRA_BACKEND_SCOPE`
  with another identifier would fail every v1.0 token on `audience`; the registration's identifier
  URIs must include `api://{client ID}`.
- A v1.0 token is refused as `version` while the flag is off, so a missing setting is easy to spot
  in the logs.
- The groups claim must still be present in the access token and emit group display names (ADR 0008).

## Alternatives considered

- **Change the app registration now** — the right end state, but weeks of lead time.
- **Always accept v1.0 tokens** — rejected; widening what is trusted should be explicit and visible.
- **One `jwtVerify` call with both issuers and audiences** — rejected; it would accept mixed tokens
  such as a v2.0 issuer with an `api://` audience.
- **Verify v1.0 tokens against the v2.0 key set** — rejected; the keys usually match but Microsoft
  documents validating against the metadata of the token's own version.
- **Send the ID token to the backend, or trust the BFF** — rejected; ID tokens are not for calling APIs,
  and trusting the BFF removes per-request proof of the user.

## References

- [Access token claims reference](https://learn.microsoft.com/entra/identity-platform/access-token-claims-reference)
- [Access tokens in the Microsoft identity platform](https://learn.microsoft.com/entra/identity-platform/access-tokens)
- [jose `jwtVerify` options](https://github.com/panva/jose/blob/main/docs/jwt/verify/interfaces/JWTVerifyOptions.md)
