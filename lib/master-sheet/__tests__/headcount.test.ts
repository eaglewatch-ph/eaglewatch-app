import { describe, expect, it } from 'vitest'
import { headcountSummary, headcountView, type HeadcountSite, type HeadcountView } from '../headcount'
import type { SheetRow } from '../types'

// No IDOF encoded for any site, so each site's figure is its saved ds_count / ns_count (the check's "stand-in"): the simplest way to pin the figure.
const site = (id: string, ds: number, ns: number, status = 'operational'): HeadcountSite => ({ id, name: id, status, ds_count: ds, ns_count: ns, start_date: '2020-01-01' })
const weekly = (ds: number, ns: number, over: Partial<Record<'ds' | 'ns', Record<number, number>>> = {}): NonNullable<SheetRow['weekly']> => ({
  ds: Array.from({ length: 7 }, (_, i) => over.ds?.[i] ?? ds),
  ns: Array.from({ length: 7 }, (_, i) => over.ns?.[i] ?? ns),
})
const TODAY = '2026-11-30'

// Failure caught: staff pair a main whose sheet row lists the sub separately, see only "Doesn't match" and cannot tell why.
describe('headcountView with pooled subs', () => {
  const main = site('main', 8, 0)
  const sub: HeadcountSite = { ...site('sub', 8, 0), name: 'Cyber Park ADHOC', parent_detachment_id: 'main' }
  const pool = { all: [main, sub], linkedIds: new Set<string>() }

  it('main alone matches but main + subs does not: both verdicts, and a hint naming the sub', () => {
    const v = headcountView(weekly(8, 0), [main], new Map(), TODAY, pool)
    expect(v?.verdict).toBe('mismatch')
    expect(v?.subNames).toEqual(['Cyber Park ADHOC'])
    expect(v?.alone?.verdict).toBe('match')
    expect(v?.hint).toBe('The sheet may list Cyber Park ADHOC on its own row — pair it there.')
  })

  it('main + subs matches the sheet total: no hint', () => {
    const v = headcountView(weekly(16, 0), [main], new Map(), TODAY, pool)
    expect(v?.verdict).toBe('match')
    expect(v?.alone?.verdict).toBe('mismatch')
    expect(v?.hint).toBeNull()
  })

  it('a sub linked to a sheet row is not counted with its main, and there is no alone verdict', () => {
    const v = headcountView(weekly(8, 0), [main], new Map(), TODAY, { ...pool, linkedIds: new Set(['sub']) })
    expect(v).toMatchObject({ verdict: 'match', subNames: [], alone: null, hint: null })
  })
})

describe('headcountView (the check\'s headcount comparison, shared with the Pairing section)', () => {
  // Failure caught: a pair whose sheet grid equals the app showing "Doesn't match" (staff distrust every verdict).
  it('a sheet grid equal to the site\'s figures is a match with nothing differing', () => {
    const v = headcountView(weekly(3, 2), [site('a', 3, 2)], new Map(), TODAY)
    expect(v?.verdict).toBe('match')
    expect(v?.differing).toEqual([])
    expect(v?.grid).toHaveLength(14)
    expect(v?.standIn).toBe(true)
  })

  // Failure caught: a wrong pair (e.g. Sat DS 4 on the sheet, 3 in the app) passing as a match, or the verdict not naming the cell.
  it('one differing cell is a mismatch that names that cell and both figures', () => {
    const v = headcountView(weekly(3, 2, { ds: { 5: 4 } }), [site('a', 3, 2)], new Map(), TODAY)
    expect(v?.verdict).toBe('mismatch')
    expect(v?.differing).toEqual([{ field: 'Sat DS', sheet: 4, app: 3 }])
  })

  // Failure caught (owner decision D1): a combined row compared with one site instead of the total of its sites.
  it('a combined row with sites of 2 and 1 against a sheet cell of 3 matches (the total)', () => {
    const v = headcountView(weekly(3, 3), [site('a', 2, 2), site('b', 1, 1)], new Map(), TODAY)
    expect(v?.verdict).toBe('match')
    expect(v?.siteCount).toBe(2)
  })

  // Failure caught: a terminated site counted in the total, or an empty sheet cell compared as 0 (the check skips both).
  it('a terminated site is left out of the total, and an empty sheet cell is not compared', () => {
    const w = weekly(3, 2)
    w.ds[0] = null as unknown as number
    const v = headcountView(w, [site('a', 3, 2), site('t', 9, 9, 'terminated')], new Map(), TODAY)
    expect(v?.verdict).toBe('match')
    expect(v?.siteCount).toBe(1)
    expect(v?.grid.find((g) => g.field === 'Mon DS')).toMatchObject({ sheet: null, match: null })
  })

  it('nothing to compare (no grid, or only terminated sites) gives no verdict', () => {
    expect(headcountView(null, [site('a', 3, 2)], new Map(), TODAY)).toBeNull()
    expect(headcountView(weekly(3, 2), [site('t', 3, 2, 'terminated')], new Map(), TODAY)).toBeNull()
  })
})

// Failure caught: the pair card's one-line caption saying "matches" for a mismatch, or listing all fourteen cells (staff stop reading it), or counting
// cells the sheet leaves empty as shifts that differ.
describe('headcountSummary (the one line under a candidate)', () => {
  const view = (w: NonNullable<SheetRow['weekly']>, ds: number, ns: number) => headcountView(w, [site('a', ds, ns)], new Map(), TODAY) as HeadcountView
  // The check runs from TODAY (Mon 2026-11-30), so cell order is Mon DS, Mon NS, Tue DS ...
  it('a match reads as the same every shift', () => {
    expect(headcountSummary(view(weekly(3, 3), 3, 3))).toBe('Same as the sheet every shift')
  })
  it('every shift differing by the same figures is one short sentence', () => {
    expect(headcountSummary(view(weekly(7, 7), 0, 0))).toBe('Sheet 7 every shift, app 0')
  })
  it('a few differing shifts name the first two and then an ellipsis', () => {
    const w = weekly(3, 3, { ds: { 2: 7, 5: 4 }, ns: { 3: 6, 6: 1 } })
    expect(headcountSummary(view(w, 3, 3))).toBe('4 of 14 shifts differ: Wed DS sheet 7, app 3 · Thu NS sheet 6, app 3 …')
  })
  it('exactly one differing shift is singular and has no ellipsis', () => {
    expect(headcountSummary(view(weekly(3, 3, { ds: { 5: 4 } }), 3, 3))).toBe('1 of 14 shifts differs: Sat DS sheet 4, app 3')
  })
  it('"of N" counts only the cells the sheet fills, and a partial grid is not "every shift"', () => {
    const w = weekly(5, 5)
    for (let i = 2; i < 7; i++) { w.ds[i] = null as unknown as number; w.ns[i] = null as unknown as number }
    expect(headcountSummary(view(w, 0, 0))).toBe('Sheet 5 on all 4 shifts it fills, app 0')
    expect(headcountSummary(view(w, 5, 5))).toBe('Same as the sheet on the 4 shifts it fills')
    const w2 = weekly(5, 5, { ds: { 0: 1 } })
    for (let i = 2; i < 7; i++) { w2.ds[i] = null as unknown as number; w2.ns[i] = null as unknown as number }
    expect(headcountSummary(view(w2, 5, 5))).toBe('1 of 4 shifts differs: Mon DS sheet 1, app 5')
  })
})
