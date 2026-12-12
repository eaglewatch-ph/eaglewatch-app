import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { normalizeStoreName } from '@/lib/mcdo-stores/match'

// ONE fixture list (fixtures/norm-name-parity.json) pins the name normalisation the pairing uses (normalizeStoreName) AND its SQL twin
// master_sheet_norm_name, which master_sheet_auto_pair uses to re-check an exact match at write time. The pgTAP file carries the same rows.
const fixture = JSON.parse(readFileSync('lib/master-sheet/__tests__/fixtures/norm-name-parity.json', 'utf8')) as { input: string; expected: string }[]

describe('master sheet name normalisation parity', () => {
  // Failure caught: normalizeStoreName changes (or the SQL twin drifts) and the database re-check disagrees with the app about which names are the same.
  it('normalizeStoreName gives the fixture\'s expected output for every tricky name', () => {
    expect(fixture.map((f) => [f.input, normalizeStoreName(f.input)])).toEqual(fixture.map((f) => [f.input, f.expected]))
  })

  it('the pgTAP file asserts master_sheet_norm_name on exactly these rows', () => {
    const sql = readFileSync('supabase/tests/rls_master_sheet.test.sql', 'utf8')
    // A name holding a whitespace character JS trims is written as an E'' string with \uXXXX escapes (the pgTAP file must carry the exact characters).
    const ws = /[\t\n\v\f\r\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/
    const q = (s: string) => {
      const body = s.replace(/'/g, "''")
      return ws.test(s) ? `E'${body.replace(new RegExp(ws.source, 'g'), (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))}'` : `'${body}'`
    }
    for (const f of fixture) expect(sql).toContain(`(${q(f.input)}, ${q(f.expected)})`)
  })
})
