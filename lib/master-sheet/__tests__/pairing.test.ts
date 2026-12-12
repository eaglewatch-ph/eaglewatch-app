import { describe, expect, it } from 'vitest'
import { loadAllLinks } from '../links'
import { importErrorText, linkErrorText, rowIdProblems, suggestPairs, type PairDetachment } from '../pairing'
import type { SheetRow } from '../types'

const row = (o: Partial<SheetRow> & { name: string }): SheetRow => ({
  rowNumber: 5, rowId: 'R-' + o.name, status: 'operational', isLive: true, batch: null, relieverRatio: null, dsCount: null, nsCount: null,
  dsIn: null, nsOut: null, supervisorDayOff: null, weekly: null, reductions: null, errors: [],
  specs: { experienceYears: null, heightSg: null, heightLg: null, ladyGuardRequired: null, education: null, uniform: null, ppeExposed: null, ojtAllowance: null, additionalInterview: null, finalInterviewBy: null, ojtDays: null },
  ...o,
})
const det = (id: string, name: string, o: Partial<PairDetachment> = {}): PairDetachment => ({ id, name, status: 'operational', parent_detachment_id: null, is_main_office: false, ...o })

describe('suggestPairs', () => {
  it("suggests the exact detachment for 'Lakeshore Depot'", () => {
    const s = suggestPairs([row({ name: 'Lakeshore Depot' })], [det('d1', 'Lakeshore Depot'), det('d2', 'Other Site')], [])
    expect(s).toEqual([{ sheetRowId: 'R-Lakeshore Depot', sheetName: 'Lakeshore Depot', confidence: 'exact', candidates: [{ id: 'd1', name: 'Lakeshore Depot' }] }])
  })

  it('never suggests a detachment already linked to another row, and skips linked rows', () => {
    const s = suggestPairs([row({ name: 'Lakeshore Depot' }), row({ name: 'Other Site', rowId: 'R-2' })], [det('d1', 'Lakeshore Depot'), det('d2', 'Other Site')], [{ sheet_row_id: 'R-2', detachment_id: 'd1', skip_reason: null }])
    expect(s).toHaveLength(1)
    expect(s[0]).toMatchObject({ sheetRowId: 'R-Lakeshore Depot', confidence: 'maybe' })
    expect(s[0].candidates.map((c) => c.id)).not.toContain('d1')
  })

  it('skips rows without a Row ID, terminated rows, and rows whose Row ID is repeated (both)', () => {
    const rows = [row({ name: 'No Id', rowId: null }), row({ name: 'Closed', isLive: false }), row({ name: 'Twin A', rowId: 'X' }), row({ name: 'Twin B', rowId: 'X' })]
    expect(suggestPairs(rows, [det('d1', 'No Id'), det('d2', 'Closed'), det('d3', 'Twin A'), det('d4', 'Twin B')], [])).toEqual([])
  })

  // Failure caught: the daily check auto-pairs every exact match with no person confirming, so two unrelated names that both normalise to nothing ("(North)", "(South)") would be paired.
  it('a name that normalises to an empty string is never exact', () => {
    const s = suggestPairs([row({ name: '(North)' })], [det('d1', '(South)')], [])
    expect(s).toHaveLength(1)
    expect(s[0].confidence).toBe('maybe')
  })

  it('two app sites with the same normalised name is maybe, not exact', () => {
    const s = suggestPairs([row({ name: 'Twin Site' })], [det('d1', 'Twin Site'), det('d2', 'twin  site')], [])
    expect(s[0].confidence).toBe('maybe')
  })

  it('two sheet rows with the same name are maybe, not exact', () => {
    const s = suggestPairs([row({ name: 'Same Name', rowId: 'A' }), row({ name: 'Same Name', rowId: 'B' })], [det('d1', 'Same Name')], [])
    expect(s.map((x) => x.confidence)).toEqual(['maybe', 'maybe'])
  })

  // Failure caught: "Confirm all exact matches" bulk-pairing a combined row to an app record that merely shares its slash name (a grouping record),
  // leaving the row's real sites unlinked; a combined row must be chosen by hand, whole-name match first, then its parts.
  it('a combined "A / B" row is never exact: the unique whole-name match comes first, then each part, so it never reaches the bulk list', () => {
    const rows = [row({ name: 'Alpha / Beta' })]
    const main = det('m', 'Alpha / Beta', { is_main_office: true })
    const s1 = suggestPairs(rows, [main, det('a', 'Alpha'), det('b', 'Beta')], [])
    expect(s1).toHaveLength(1)
    expect(s1[0].confidence).toBe('maybe')
    expect(s1[0].candidates.map((c) => c.id)).toEqual(['m', 'a', 'b'])
    expect(suggestPairs(rows, [det('p', 'Alpha / Beta')], [])[0].confidence).toBe('maybe')
    expect(suggestPairs(rows, [det('a', 'Alpha'), det('b', 'Beta')], [])[0]).toMatchObject({ confidence: 'maybe', candidates: [{ id: 'a' }, { id: 'b' }] })
  })

  it('a row that already has a link (a site or a skip) is not suggested again: more sites are added from the paired list', () => {
    const rows = [row({ name: 'Alpha / Beta' })]
    expect(suggestPairs(rows, [det('a', 'Alpha'), det('b', 'Beta')], [{ sheet_row_id: 'R-Alpha / Beta', detachment_id: 'a', skip_reason: null }])).toEqual([])
  })

  it('terminated app detachments are never suggested', () => {
    expect(suggestPairs([row({ name: 'Gone Site' })], [det('d1', 'Gone Site', { status: 'terminated' })], [])[0]).toMatchObject({ confidence: 'maybe', candidates: [] })
  })
})

describe('rowIdProblems and error texts', () => {
  it('lists blank and repeated Row IDs of live rows', () => {
    const p = rowIdProblems([row({ name: 'A', rowId: null }), row({ name: 'B', rowId: 'X' }), row({ name: 'C', rowId: 'X' }), row({ name: 'D', rowId: 'Y' })])
    expect(p.blank.map((r) => r.name)).toEqual(['A'])
    expect(p.duplicated.map((r) => r.name)).toEqual(['B', 'C'])
  })

  it('a live row sharing its Row ID with a terminated row is listed (it vanishes from suggestions otherwise); a row with an unknown status is listed apart', () => {
    const rows = [row({ name: 'Live', rowId: 'Z' }), row({ name: 'Closed', rowId: 'Z', isLive: false, status: 'terminated' }), row({ name: 'Typo', rowId: 'T', isLive: false })]
    const p = rowIdProblems(rows)
    expect(p.duplicated.map((r) => r.name)).toEqual(['Live'])
    expect(p.unreadableStatus.map((r) => r.name)).toEqual(['Typo'])
    expect(suggestPairs(rows, [det('d1', 'Live')], [])).toEqual([])
  })

  it('maps the RPC codes to plain text', () => {
    expect(linkErrorText({ code: '23505' })).toMatch(/already paired/)
    expect(linkErrorText({ message: 'master_sheet_link_exists' })).toMatch(/already has a pairing or a skip/)
    expect(linkErrorText({ message: 'master_sheet_link_missing' })).toMatch(/no paired site/)
    expect(importErrorText({ message: 'master_sheet_import_stale' })).toEqual({ error: 'Sheet or app changed — preview again', stale: true })
    expect(importErrorText({ message: 'master_sheet_import_used' }).stale).toBe(true)
    expect(importErrorText({ message: 'master_sheet_import_partial_group' }).error).toMatch(/go together/)
  })
})

// Failure caught: paging the links by sheet_row_id (no longer unique) returned a two-site row's links in a different order per page, so a site
// straddling the page boundary came back twice and its sibling never. The reader must page with the link id as the final tiebreak.
describe('loadAllLinks paging', () => {
  it('a two-site row straddling the page boundary returns each site once', async () => {
    const all: { id: string; sheet_row_id: string; detachment_id: string; skip_reason: null }[] = []
    for (let i = 0; i < 999; i++) all.push({ id: `l${String(i).padStart(5, '0')}`, sheet_row_id: `R${String(i).padStart(4, '0')}`, detachment_id: `d${i}`, skip_reason: null })
    all.push({ id: 'l00999', sheet_row_id: 'R0999', detachment_id: 'dA', skip_reason: null }, { id: 'l01000', sheet_row_id: 'R0999', detachment_id: 'dB', skip_reason: null })
    const orders: string[][] = []
    let call = 0
    const sb = {
      from: () => {
        const cols: string[] = []
        const q = {
          select: () => q,
          order: (c: string) => { cols.push(c); return q },
          range: async (a: number, b: number) => {
            orders.push([...cols])
            call++
            // rows equal on every order column come back in a different order on each page (what Postgres is free to do)
            const rows = [...all].sort((x, y) => {
              for (const c of cols) { const xv = (x as unknown as Record<string, string>)[c]; const yv = (y as unknown as Record<string, string>)[c]; if (xv < yv) return -1; if (xv > yv) return 1 }
              return call % 2 ? -1 : 1
            })
            return { data: rows.slice(a, b + 1), error: null, status: 200 }
          },
        }
        return q
      },
    }
    const got = await loadAllLinks(sb)
    expect(orders.every((o) => o[o.length - 1] === 'id')).toBe(true)
    expect(got).toHaveLength(1001)
    expect(new Set(got.map((l) => l.detachment_id)).size).toBe(1001)
    expect(got.filter((l) => l.sheet_row_id === 'R0999').map((l) => l.detachment_id).sort()).toEqual(['dA', 'dB'])
  })
})
