import { maskPii } from './pii-mask.js'

describe('#maskPii', () => {
  test.each([
    ['No account for jane.doe@example.co.uk', 'No account for REDACTED-EMAIL'],
    ['{ email: "jane@example.com" }', '{ email: "REDACTED-EMAIL" }'],
    ['Contact jane@example.com.', 'Contact REDACTED-EMAIL.'],
    ['call 07700900123', 'call REDACTED-PHONE'],
    ['call 07700 900123', 'call REDACTED-PHONE'],
    ['call 07700 900 123', 'call REDACTED-PHONE'],
    ['call 020 7946 0123', 'call REDACTED-PHONE'],
    ['call 0121 496 0000', 'call REDACTED-PHONE'],
    ['call +44 7700 900123', 'call REDACTED-PHONE'],
    ['lives at SW1A 1AA', 'lives at REDACTED-POSTCODE'],
    ['NI AB123456C', 'NI REDACTED-NINO'],
    [
      'Authorization: Bearer abc.def-123',
      'Authorization: Bearer REDACTED-TOKEN'
    ],
    ['token eyJhbGciOi.eyJzdWIiOi.sig-nature', 'token REDACTED-TOKEN'],
    [
      'mongodb://admin:s3cret@db.example.com:27017/app failed',
      'mongodb://REDACTED@db.example.com:27017/app failed'
    ],
    [
      'E11000 duplicate key error dup key: { email: "a@b.com", phone: "07700900123" }',
      'E11000 duplicate key error dup key: { REDACTED }'
    ]
  ])('masks %j', (input, expected) => {
    expect(maskPii(input)).toBe(expected)
  })

  test.each([
    'GBR-ABC123-161226-101500',
    '5f1c9a7e-0d3b-4c1e-9a2f-012345678901',
    '{"submissionNumber":2,"durationMs":184,"statusCode":503}',
    'VERSION_CONFLICT',
    '2026-12-17T14:08:57.849Z',
    'user=jsmith name Jane'
  ])('leaves %j unchanged', (input) => {
    expect(maskPii(input)).toBe(input)
  })

  test.each([undefined, null, '', 42])('returns %j as it is', (value) => {
    expect(maskPii(value)).toBe(value)
  })
})
