// Planted fixture for scripts/check-committed-pii.mjs. EVERY value in this folder is invented.
// The real scan skips this folder; the guard's self-test scans it on every run and demands the
// EXACT counts in FIXTURE_EXPECTED (scripts/lib/committed-pii-matchers.mjs). Change a line here
// and the expectation there in the same commit.

// Rule P hits: each spelling the matcher must see.
export const phones = {
  spaced: '0917 000 0142',
  international: '+63 917 000 0142',
  hyphenated: '63-917-000-0142',
  tel: 'tel:+639170000142',
  dotted: '0998.000.0142',
  // bracketed and mixed-separator spellings
  bracketed: '(0917) 000 0142',
  bracketedZero: '(0 917) 000 0142',
  internationalBracketed: '+63 (917) 000 0142',
  internationalParens: '(+63) 917 000 0142',
  mixed: '+63 917-000.0142',
}

// Rule P hits: one government ID number per kind (the TIN twice: plain and with a branch code).
export const ids = {
  sss: '34-0001422-5',
  philhealth: '12-000142233-7',
  tin: '901-000-142',
  tinBranch: '901-000-142-00000',
  pagibig: '1000-0142-2233',
}

// Rule P hits: personal free-mail and McDonald's domains.
export const emails = [
  'fixture.person@gmail.com',
  'fixture.person@yahoo.com.ph',
  'fixture.person@hotmail.com',
  'fixture.person@outlook.com',
  'fixture.store@ph.mcd.com',
  'fixture.store@mcd.com.ph',
]

// Obviously synthetic: NOT hits (900 prefix, repeated or 1234567 / 7654321 tails, repeated and
// ascending / descending runs, a TIN judged on its first nine digits, an e-mail whose local part
// ends in +synthetic).
export const synthetic = [
  '0900 123 4567',
  '+63 900 765 4321',
  '0917 111 1111',
  '0917 123 4567',
  '0917 765 4321',
  '(0900) 123 4567',
  '(0 900) 123 4567',
  '+63 (900) 765 4321',
  '(0917) 111 1111',
  '22-2222222-2',
  '12-3456789-0',
  '98-765432109-8',
  '123-456-789-000',
  '000-000-000',
  '1234-5678-9012',
  'fixture.store+synthetic@ph.mcd.com',
]

// Decoys: shapes that look like a hit but are not. Not one of these may be reported.
export const decoys = [
  '3f2b8c1e-0917-4000-8142-9ab0c1d2e3f4',
  '12345678-0917-4000-8142-123456789012',
  '2026-10-12T09:17:00Z',
  '1709170000142',
  '091700001421',
  '0.9170000142',
  '(0917) 000 014',
  '(1917) 000 0142',
  'a(0917) 000 0142',
  'v09.170.000',
  '0x09170000142a',
  '5-0917-000-0142',
  '1234-5678-9012-3456',
  'ISO-9001-2015',
  'noreply@eaglewatch.ph',
  'user@example.com',
  'someone@notgmail.com',
  'someone@gmail.community',
  'write to @gmail.com',
]

// The opt-out marker, honoured in a REAL comment on the hit's line or the line directly above.
export const sameLine = '0917 000 0142' // pii-ok: invented control value, same line
// pii-ok: invented control value, line above
export const above = '0917 000 0142'
export const block = '0917 000 0142' /* pii-ok: invented control value, block comment */
export const apostrophe = "don't" + '0917 000 0142' // pii-ok: a quote before a real comment must not hide it

// Marker REJECTED: no reason, and the comment line after it must not supply one.
export const bare = '0917 000 0142' // pii-ok:
// words on the next comment line are not a reason

// Marker NOT a marker: inside a string, a template literal, a regex literal, or a different token.
export const inString = 'pii-ok: not a comment 0917 000 0142'
export const inTemplate = `
// pii-ok: still a string, not a comment
0917 000 0142`
export const notThisToken = '0917 000 0142' // x-pii-ok: a different token
export const inRegex = /\/\/ pii-ok: reason/.test('0917 000 0142')

// pii-ok: this valid marker is two lines away and covers nothing below

export const tooFar = '0917 000 0142'
