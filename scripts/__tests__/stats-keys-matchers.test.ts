import { describe, it, expect } from 'vitest'
import {
  sqlKnownKeys, tsStringList, tsRecordOfLists, importMap, tieredSectionBlocks, jsxTags,
  componentKeyReads, identKeyReads, namedKeyReads, scrubComments, missing,
} from '../lib/stats-keys-matchers.mjs'

const KNOWN = ['meta', 'kpis', 'guard_days', 'sites', 'by_sa', 'daily', 'series_type']

describe('sqlKnownKeys', () => {
  it('reads the v_known array a stats RPC declares', () => {
    const sql = `declare\n  v_known constant text[] := array[\n    'meta','kpis',\n    'sites'];\n  v_result jsonb;`
    expect(sqlKnownKeys(sql)).toEqual(['meta', 'kpis', 'sites'])
  })
  it('returns null — not an empty list — when there is no declaration to read', () => {
    // The distinction is the whole point: [] would compare "equal" to a key set that had
    // gone missing, and the guard would report a clean run over a file it could not read.
    expect(sqlKnownKeys('create function f() returns int as $$ select 1 $$;')).toBeNull()
  })
})

describe('tsStringList', () => {
  const src = `export const A_KEYS = ['meta', 'kpis'] as const satisfies readonly K[]\nconst B_KEYS = ['sites'] as const satisfies readonly K[]\n`
  it('reads an exported list', () => expect(tsStringList(src, 'A_KEYS')).toEqual(['meta', 'kpis']))
  it('reads a module-local list too', () => expect(tsStringList(src, 'B_KEYS')).toEqual(['sites']))
  it('returns null for a name that is not there', () => expect(tsStringList(src, 'C_KEYS')).toBeNull())
})

describe('tsRecordOfLists', () => {
  it('reads one entry per section and ignores keys named in comments', () => {
    const src = [
      'export const M: Record<S, readonly K[]> = {',
      "  // DailyTrendCard also reads daily -- this comment must NOT count as an entry",
      "  volume: ['kpis', 'guard_days'],",
      "  'report-quality': ['sites'],",
      '  report: [],',
      '}',
    ].join('\n')
    expect(tsRecordOfLists(src, 'M')).toEqual({ volume: ['kpis', 'guard_days'], 'report-quality': ['sites'], report: [] })
  })
})

describe('scrubComments', () => {
  it('blanks comments, keeps strings, and preserves every offset', () => {
    const src = `const a = 'http://x' // result: UirStatsResult\n/* r.sites */ const b = 1\n`
    const out = scrubComments(src)
    expect(out.length).toBe(src.length)
    expect(out).toContain("'http://x'")
    expect(out).not.toContain('UirStatsResult')
    expect(out).not.toContain('r.sites')
  })
  it('CONTROL: the ordinary spelling IS seen', () => {
    // Without this, "not.toContain" above would pass for a scrubber that blanked the
    // whole file — the classic way a matcher reads clean because it reads nothing.
    expect(scrubComments('const x: UirStatsResult = y')).toContain('UirStatsResult')
  })
})

describe('componentKeyReads', () => {
  it('trusts a Pick<> prop over anything the caller passes', () => {
    const src = `type P = { result: Pick<UirStatsResult, 'series_type'> }\nexport function C({ result }: P) { return result.series_type }`
    expect(componentKeyReads(src, KNOWN, 'UirStatsResult')).toEqual(['series_type'])
  })
  it('reads every top-level key off a whole-result prop', () => {
    const src = `export function C({ result }: { result: UirStatsResult }) { return result.daily.length + result.kpis.total }`
    expect(componentKeyReads(src, KNOWN, 'UirStatsResult').sort()).toEqual(['daily', 'kpis'])
  })
  it('does NOT count a row field that happens to share a key name', () => {
    // SaRow carries `sites` and `guard_days` columns and SaTable maps by_sa with the
    // parameter named `r`. Counting those produced a false RED on the guard's first run,
    // which is the worse half of a blind matcher: it makes an author rewrite working code.
    const src = `export function C({ result }: { result: UirStatsResult }) {\n  return result.by_sa.map((r) => r.sites + r.guard_days)\n}`
    expect(componentKeyReads(src, KNOWN, 'UirStatsResult')).toEqual(['by_sa'])
  })
  it('ignores a key named only in a comment', () => {
    const src = `// result.sites is deliberately not read here\nexport function C({ result }: { result: UirStatsResult }) { return result.kpis }`
    expect(componentKeyReads(src, KNOWN, 'UirStatsResult')).toEqual(['kpis'])
  })
  it('is empty for a component that never mentions the result type', () => {
    expect(componentKeyReads('export const C = () => null', KNOWN, 'UirStatsResult')).toEqual([])
  })
})

describe('tieredSectionBlocks + jsxTags', () => {
  const dash = [
    '<TieredSection id="volume" headline="x">',
    '  {(r) => <><KpiTile value={r.kpis.total} /><DailyTrendCard result={r} previous={previous} /></>}',
    '</TieredSection>',
    '<TieredSection id="dq">',
    '  {(r) => <DataQualityList result={r} />}',
    '</TieredSection>',
  ].join('\n')
  it('splits the dashboard by section id', () => {
    expect(Object.keys(tieredSectionBlocks(dash))).toEqual(['volume', 'dq'])
  })
  const volume = (): string => (tieredSectionBlocks(dash) as Record<string, string>).volume
  it('does not let one section swallow the next', () => {
    expect(volume()).not.toContain('DataQualityList')
  })
  it('lists the components rendered inside a section', () => {
    expect(jsxTags(volume())).toEqual(['TieredSection', 'KpiTile', 'DailyTrendCard'])
  })
  it('reads the render-prop keys the section itself dereferences', () => {
    expect(identKeyReads(volume(), KNOWN, ['r'])).toEqual(['kpis'])
  })
})

describe('importMap + namedKeyReads', () => {
  it('maps default, named and type imports to their module', () => {
    const src = `import Default from '@/a/b'\nimport { X, type Y, Z as W } from '@/c/d'\n`
    expect(importMap(src)).toEqual({ Default: '@/a/b', X: '@/c/d', Y: '@/c/d', W: '@/c/d' })
  })
  it('reads one named identifier only', () => {
    const chunk = 'previous.kpis + shellResult.daily + previous.sites'
    expect(namedKeyReads(chunk, KNOWN, 'previous').sort()).toEqual(['kpis', 'sites'])
  })
})

describe('missing', () => {
  it('names what a list does not cover', () => expect(missing(['a', 'b'], ['b'])).toEqual(['a']))
})
