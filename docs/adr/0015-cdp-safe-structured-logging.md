# 0015. CDP-safe structured traceable logging

- **Status:** Accepted
- **Date:** 2026-12-21

## Context

On CDP, logs go through a Fluent Bit sidecar and an OpenSearch Ingestion pipeline before they are indexed in
`cdp-logs`. That pipeline changes logs in four ways that matter to us:

- It **masks** `message` with keyword regexes. For example, `user`, `name`, `address`, `postcode` and `pass` mask the
  word plus the text that follows. In tests, `Signed-in user has no role mapping` reached OpenSearch as
  `Signed-in ****** mapping`.
- It **strips** every field that is not in its `include_keys` allow-list. For example, `validation.paths`, `outcome`
  and `durationMs` are dropped. The ECS `event.*`, `error.*`, `trace.id`, `url.path` and `user.id` fields are kept.
- It **rejects** a whole line, sending it to the ephemeral `cdp-broken-logs` index, when a kept field has the wrong
  type for the index mapping. It **diverts** `log.level: audit` lines to the SOC audit bucket.
- It **never obfuscates** `error.message` or `error.stack_trace`.

Other MMO Catch Recording services adopted a shared spec for this:

- the bracketed `[JOURNEY][REFERENCE][ENTITY][JS_FUNCTION][MESSAGE][data]` message;
- app-side masking of the dynamic parts with `pii-mask.js`;
- `toSafeError` for errors.

When we analysed those services, we found that their missing Entra authentication logs were not dropped by CDP as
personal data. There were three causes:

- Successful logins were written at `debug`, but ext-test, perf-test and prod run at `info`.
- Their structured fields were stripped by `include_keys`.
- Some data values were masked.

We verified each of these claims by replaying real log lines through CDP's own simulator,
[`@defra/cdp-log-pipeline`](https://github.com/DEFRA/cdp-libraries/tree/main/packages/cdp-log-pipeline). On
2026-12-21 we checked that the simulator matches the live `cdp-opensearch-core` and `cdp-fluentbit` configuration.

This service also logged the Entra `oid` as `user.id` on rejected tokens and denied access. The DEFRA logging
standard forbids usernames and account identifiers in logs.

The CDP Node template ([CORE-2174](https://github.com/DEFRA/cdp-node-backend-template/pull/191)) and the
[CDP auditing guide](https://github.com/DEFRA/cdp-documentation/blob/main/how-to/auditing.md) require app, request and
audit loggers to share one pino destination. Separate writers can interleave large JSON lines, which the sidecar
cannot then parse.

## Decision

1. **One stdout destination.** In ECS format, the app logger, hapi-pino and `@defra/cdp-auditing` (0.7.0,
   `setAuditDestination`) share one `pino.destination`. `pino-pretty` keeps its own stream for local use.
2. **One logging API.** Every server log line goes through `src/common/helpers/logging/trace-log.js`:
   - `logInfo`, `logWarn`, `logDebug` and `logError` write `[JOURNEY][REFERENCE][ENTITY][JS_FUNCTION][MESSAGE][data]`.
     `pii-mask.js` and `safe-error.js` are ported unchanged from the reference services.
   - We extend the reference spec: an optional `event` writes the ECS `event.category`, `event.action`,
     `event.outcome`, `event.reason`, `event.type` and `event.kind` fields as strings. `reference` is also written to
     `event.reference`, and `durationMs` to `event.duration` in nanoseconds. These are the structured fields CDP
     keeps and can never reject.
3. **No personal data.** Nothing writes a `user` object, an Entra `oid`/`sub`/`tid`, a name, an email, a GitHub
   login, a token, a claim or a payload body. Trace a request by `trace.id`. "Who did what" belongs in the
   `cdp-auditing` stream, which goes to SOC.
4. **Errors are masked centrally.** The ECS log formatter passes every `err` through `toSafeError`, including the
   request errors hapi-pino logs itself.
5. **Request messages carry no path.** hapi-pino messages are written as
   `[HTTP][REQUEST][onResponse][COMPLETE][{"method","statusCode","durationMs"}]`. The path stays in the indexed
   `url.path` field, which CDP does not keyword-mask.
6. **Authentication outcomes are visible at the default level** (OWASP ASVS 5.0 16.3.1):
   - Rejected bearer tokens and authorize denials are logged at `warn`, with `event.reason` set to the failure code.
   - Successful bearer validation happens on every request, so it is logged at `debug`. The request log already
     records the 200.
7. **CDP contract test.** `log-structure.cdp.test.js` uses `@defra/cdp-log-pipeline` itself, not a hand-copied regex
   list. It checks two things:
   - every literal log token in `src` reaches OpenSearch unmasked;
   - real ECS lines are indexed with their message and `event.*` intact, and contain no `user` or personal data.

## Consequences

- Every log line is searchable in OpenSearch by its bracketed tokens, `event.*`, `trace.id` or `event.reference`.
- A new log token that CDP would mask fails the build instead of silently disappearing.
- Developers must choose tokens that avoid CDP's keywords. For example, write `ACCESS-GROUPS`, not `USER-GROUPS`.
- When CDP changes its pipeline, run `npm update @defra/cdp-log-pipeline` and the contract test picks up the change.
  There is no hand-maintained copy to keep in step.
- Without `user.id`, logs cannot answer "which person". For that, use the audit trail or correlate by `trace.id`.

## Alternatives considered

- **Keep `user.id` (Entra `oid`)**: CDP indexes this field, but it conflicts with the DEFRA logging standard. The
  product owner confirmed it is not required.
- **De-vowel keywords so CDP does not match them (reference ADR v1)**: the reference services have since removed this.
  It made searching harder and only hid the symptom.
- **Log authentication success at `info` on every request**: this floods the logs. The request log and `trace.id`
  already cover it.
- **Hand-copied CDP regex fixture (reference services)**: it drifts from production, so we replaced it with CDP's
  published simulator.

## References

- [CDP logging](https://github.com/DEFRA/cdp-documentation/blob/main/how-to/logging.md),
  [Check logs locally](https://github.com/DEFRA/cdp-documentation/blob/main/how-to/check-logs-locally.md),
  [Auditing](https://github.com/DEFRA/cdp-documentation/blob/main/how-to/auditing.md)
- [`@defra/cdp-log-pipeline`](https://github.com/DEFRA/cdp-libraries/tree/main/packages/cdp-log-pipeline)
- [DEFRA logging standards](https://defra.github.io/software-development-standards/standards/logging_standards/)
- [OWASP ASVS 5.0 V16](https://github.com/OWASP/ASVS/blob/master/5.0/en/0x25-V16-Security-Logging-and-Error-Handling.md),
  [OWASP Logging Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html)
- [ECS event fields](https://www.elastic.co/docs/reference/ecs/ecs-event)
- Reference spec: `mmo-cr-authentication-service` ADRs 0002 and 0003
