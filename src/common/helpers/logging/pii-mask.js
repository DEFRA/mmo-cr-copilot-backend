/**
 * Masks personal data and secrets in dynamic log content (the MESSAGE and data tokens, error messages and
 * stacks) before it is written. The log structure tokens (`[JOURNEY][REFERENCE][ENTITY][JS_FUNCTION]`) are never
 * passed through here; they are kept free of CDP trigger words instead (see log-structure.cdp.test.js).
 *
 * Every pattern uses bounded quantifiers so matching stays linear (no super-linear backtracking).
 */
export const REDACTED_EMAIL = 'REDACTED-EMAIL'
export const REDACTED_PHONE = 'REDACTED-PHONE'
export const REDACTED_POSTCODE = 'REDACTED-POSTCODE'
export const REDACTED_NINO = 'REDACTED-NINO'
export const REDACTED_TOKEN = 'REDACTED-TOKEN'
export const REDACTED = 'REDACTED'

const URI_CREDENTIALS =
  /\b([a-z][a-z\d+.-]{1,20}:\/\/)[^\s/@:]{1,256}:[^\s/@]{1,256}@/gi
const BEARER_TOKEN = /\bBearer\s{1,10}[\w\-.~+/]{1,4096}={0,2}/g
const JWT = /\beyJ[\w-]{1,4096}\.[\w-]{1,4096}\.[\w-]{0,4096}/g
const MONGO_DUPLICATE_KEY_VALUE = /dup key: \{[^}]{0,2048}\}/g
const EMAIL = /[\w+.'-]{1,64}@[\w-]{1,63}\.[\w.-]{1,253}/g
const NINO =
  /\b[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z] ?\d{2} ?\d{2} ?\d{2} ?[A-D]\b/g
const UK_POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}\b/g
const UK_PHONES = [
  /\+44 ?\(?0?\)? ?\d{2,4}[ -]?\d{3,4}[ -]?\d{3,4}\b/g,
  /\b0\d{9,10}\b/g,
  /\b0\d{2}[ -]\d{4}[ -]\d{4}\b/g,
  /\b0\d{3}[ -]\d{3}[ -]\d{4}\b/g,
  /\b0\d{4}[ -]\d{6}\b/g,
  /\b0\d{4}[ -]\d{3}[ -]\d{3}\b/g
]

// An email match can swallow a sentence's closing full stop; keep it outside the redaction. A URI whose
// credentials were already masked (`scheme://REDACTED@host`) is left as it is.
function redactEmail(match) {
  if (match.startsWith(`${REDACTED}@`)) {
    return match
  }
  let end = match.length
  while (end > 0 && '.-'.includes(match[end - 1])) {
    end--
  }
  return `${REDACTED_EMAIL}${match.slice(end)}`
}

/**
 * @param {string} text
 * @returns {string} the text with personal data and secrets replaced by `REDACTED-*` markers
 */
export function maskPii(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return text
  }
  const masked = text
    .replace(URI_CREDENTIALS, `$1${REDACTED}@`)
    .replace(BEARER_TOKEN, `Bearer ${REDACTED_TOKEN}`)
    .replace(JWT, REDACTED_TOKEN)
    .replace(MONGO_DUPLICATE_KEY_VALUE, `dup key: { ${REDACTED} }`)
    .replace(EMAIL, redactEmail)
    .replace(NINO, REDACTED_NINO)
    .replace(UK_POSTCODE, REDACTED_POSTCODE)
  return UK_PHONES.reduce(
    (current, phone) => current.replace(phone, REDACTED_PHONE),
    masked
  )
}
