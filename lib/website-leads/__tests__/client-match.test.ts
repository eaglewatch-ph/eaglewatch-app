import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { normalizeClientName, matchClientByName } from '@/lib/website-leads/client-match'

describe('normalizeClientName', () => {
  it('lowercases, strips punctuation and accents, collapses whitespace', () => {
    expect(normalizeClientName('  Açme   Corp. ')).toBe('acme')
    expect(normalizeClientName('ABC-123  Security')).toBe('abc 123 security')
  })
  it('drops common corporate suffixes so variants match', () => {
    expect(normalizeClientName('Globe Telecom, Inc.')).toBe(normalizeClientName('Globe Telecom'))
    expect(normalizeClientName('Ayala Land Corporation')).toBe(normalizeClientName('Ayala Land'))
    // descriptor words are NOT stripped (avoids false-merging distinct clients)
    expect(normalizeClientName('Allied Security Services')).not.toBe(normalizeClientName('Allied Security'))
  })
  it('returns empty string for null/blank', () => {
    expect(normalizeClientName(null)).toBe('')
    expect(normalizeClientName('   ')).toBe('')
  })
})

describe('matchClientByName', () => {
  const clients = [
    { id: 'c1', name: 'Globe Telecom, Inc.' },
    { id: 'c2', name: 'Ayala Land' },
  ]
  it('matches on normalized equality (suffix/case/punctuation insensitive)', () => {
    expect(matchClientByName(clients, 'globe telecom')?.id).toBe('c1')
    expect(matchClientByName(clients, 'AYALA LAND CORP')?.id).toBe('c2')
  })
  it('returns null on no match or blank (prefers create over mis-merge)', () => {
    expect(matchClientByName(clients, 'SM Prime')).toBeNull()
    expect(matchClientByName(clients, '')).toBeNull()
    expect(matchClientByName([], 'Globe')).toBeNull()
  })
})

// R6-B1/R6-B3: public.normalize_client_name() (migration 20270116100700) is the SQL twin of normalizeClientName. ONE fixture list feeds both sides:
// this test runs it through the TS function, and supabase/tests/rls_clients_edit_right.test.sql runs the same list through the SQL function (the block between
// the parity markers there is generated from the JSON by parityValuesBlock below and compared verbatim). A drift in either implementation, or a stale SQL list, fails here or in pgTAP.
describe('normalizeClientName SQL parity fixtures', () => {
  const fixtures = JSON.parse(
    readFileSync(path.join(process.cwd(), 'lib/website-leads/__fixtures__/client-name-parity.json'), 'utf8'),
  ) as { input: string; expected: string }[]

  // A PostgreSQL unicode-escape string literal (U&'...'): ASCII printable stays, everything else becomes \XXXX / \+XXXXXX, so the SQL file holds no invisible characters.
  const sqlLiteral = (s: string): string => {
    let out = ''
    for (const ch of s) {
      const cp = ch.codePointAt(0)!
      if (ch === "'") out += "''"
      else if (ch === '\\') out += '\\\\'
      else if (cp >= 32 && cp <= 126) out += ch
      else out += cp > 0xffff ? `\\+${cp.toString(16).padStart(6, '0')}` : `\\${cp.toString(16).padStart(4, '0')}`
    }
    return `U&'${out}'`
  }
  const parityValuesBlock = (): string =>
    fixtures.map((f) => `  (${sqlLiteral(f.input)}, ${sqlLiteral(f.expected)})`).join(',\n')

  it('the TypeScript function gives every fixture its expected output', () => {
    const bad = fixtures.filter((f) => normalizeClientName(f.input) !== f.expected).map((f) => f.input)
    expect(bad).toEqual([])
  })

  it('the pgTAP file runs exactly this list through the SQL function', () => {
    const sql = readFileSync(path.join(process.cwd(), 'supabase/tests/rls_clients_edit_right.test.sql'), 'utf8')
    const m = sql.match(/-- BEGIN client-name parity values\n([\s\S]*?)\n-- END client-name parity values/)
    expect(m, 'parity markers missing from rls_clients_edit_right.test.sql').not.toBeNull()
    expect(m![1]).toBe(parityValuesBlock())
  })
})
