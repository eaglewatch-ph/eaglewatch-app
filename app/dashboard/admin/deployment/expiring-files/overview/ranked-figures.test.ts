import { describe, expect, it } from 'vitest'
import { expiredIn, groupFigures, selectionFigures } from './ranked-figures'
import type { RankedDetachmentRow } from './queries'

const row = (
  perType: RankedDetachmentRow['perType'], guardsAffected = 9, worstDaysOverdue = 40,
  extra: Pick<RankedDetachmentRow, 'perTypeWorst' | 'guardSets' | 'expiringGuardSets'> = {},
): RankedDetachmentRow => ({
  detachmentId: 'd', detachmentName: 'D', expiredDocs: Object.values(perType).reduce((a, b) => a + (b ?? 0), 0),
  guardsAffected, worstDaysOverdue, perType, ...extra,
})

describe('selectionFigures', () => {
  it('no filter: the RPC figures', () => {
    expect(selectionFigures(row({ lesc: 2, drug_test: 3 }), null)).toEqual({ expired: 5, guards: 9, worst: 40, expiringGuards: null })
  })
  it('Expired docs is always the sum of the selected types', () => {
    const r = row({ lesc: 2, nbi_clearance: 4, drug_test: 3 })
    expect(expiredIn(r, ['nbi_clearance', 'drug_test'])).toBe(7)
    expect(selectionFigures(r, ['nbi_clearance', 'drug_test']).expired).toBe(7)
  })
  it('exact when the selection covers every document this site has expired', () => {
    expect(selectionFigures(row({ nbi_clearance: 4, drug_test: 3 }), ['nbi_clearance', 'drug_test', 'lesc']))
      .toEqual({ expired: 7, guards: 9, worst: 40, expiringGuards: null })
  })
  it('exact guards (one record per guard per document) but unknown worst when exactly one selected document has any', () => {
    expect(selectionFigures(row({ lesc: 2, nbi_clearance: 4, drug_test: 3 }), ['nbi_clearance', 'neuro_psych']))
      .toEqual({ expired: 4, guards: 4, worst: null, expiringGuards: null })
  })
  it('unknown when a partial selection holds several documents (a guard can be counted under each)', () => {
    expect(selectionFigures(row({ lesc: 2, nbi_clearance: 4, drug_test: 3 }), ['nbi_clearance', 'drug_test']))
      .toEqual({ expired: 7, guards: null, worst: null, expiringGuards: null })
  })

  it('without the selection columns (an RPC from before the migration) a mix stays unknown - the fallback is unchanged', () => {
    const old = row({ lesc: 2, nbi_clearance: 4, drug_test: 3 }, 9, 40, { perTypeWorst: undefined, guardSets: undefined })
    expect(selectionFigures(old, ['nbi_clearance', 'drug_test'])).toEqual({ expired: 7, guards: null, worst: null, expiringGuards: null })
    // Only one of the two columns is not enough to be exact either.
    const half = row({ lesc: 2, nbi_clearance: 4, drug_test: 3 }, 9, 40, { guardSets: { lesc: 2 } })
    expect(selectionFigures(half, ['nbi_clearance', 'drug_test'])).toEqual({ expired: 7, guards: null, worst: null, expiringGuards: null })
  })
})

// 4 guards: g1+g2 hold {drug_test, nbi_clearance}, g3 holds {drug_test}, g4 holds {lesc, nbi_clearance, neuro_psych}.
const exact = row(
  { drug_test: 3, nbi_clearance: 3, lesc: 1, neuro_psych: 1 }, 4, 90,
  {
    perTypeWorst: { drug_test: 90, nbi_clearance: 12, lesc: 5, neuro_psych: 40 },
    guardSets: { 'drug_test,nbi_clearance': 2, drug_test: 1, 'lesc,nbi_clearance,neuro_psych': 1 },
  },
)

describe('selectionFigures with the RPC selection columns (exact for any mix)', () => {
  it('a mixed selection counts a guard with several selected documents once, and takes the worst of the selected', () => {
    // Per-document counts would sum to 6; the distinct guards are g1, g2, g3, g4 = 4.
    expect(selectionFigures(exact, ['drug_test', 'nbi_clearance'])).toEqual({ expired: 6, guards: 4, worst: 90, expiringGuards: null })
    expect(selectionFigures(exact, ['nbi_clearance', 'lesc'])).toEqual({ expired: 4, guards: 3, worst: 12, expiringGuards: null })
    expect(selectionFigures(exact, ['lesc', 'neuro_psych'])).toEqual({ expired: 2, guards: 1, worst: 40, expiringGuards: null })
  })
  it('a single selected document: its own guards and worst', () => {
    expect(selectionFigures(exact, ['drug_test'])).toEqual({ expired: 3, guards: 3, worst: 90, expiringGuards: null })
    expect(selectionFigures(exact, ['neuro_psych'])).toEqual({ expired: 1, guards: 1, worst: 40, expiringGuards: null })
  })
  it('a selection this detachment has nothing in: no guards, no worst', () => {
    expect(selectionFigures(exact, ['police_clearance', 'medical_cert'])).toEqual({ expired: 0, guards: 0, worst: null, expiringGuards: null })
  })
  it('no filter: still the RPC all-documents figures', () => {
    expect(selectionFigures(exact, null)).toEqual({ expired: 8, guards: 4, worst: 90, expiringGuards: null })
  })
  it('the full selection equals the all-documents figures', () => {
    expect(selectionFigures(exact, ['drug_test', 'nbi_clearance', 'lesc', 'neuro_psych', 'police_clearance']))
      .toEqual({ expired: 8, guards: 4, worst: 90, expiringGuards: null })
  })
})

// Guards DUE within 30 days, by exact set: e1+e2 hold {chest_xray, drug_test} due, e3 holds {chest_xray}, e4 holds {lesc}.
const due = row({ drug_test: 3 }, 3, 20, { expiringGuardSets: { 'chest_xray,drug_test': 2, chest_xray: 1, lesc: 1 } })

describe('selectionFigures expiringGuards', () => {
  it('counts a guard with two selected documents due once (3 guards hold chest_xray / drug_test, not the 5 documents)', () => {
    expect(selectionFigures(due, ['chest_xray', 'drug_test']).expiringGuards).toBe(3)
    expect(selectionFigures(due, ['chest_xray']).expiringGuards).toBe(3)
    expect(selectionFigures(due, ['drug_test']).expiringGuards).toBe(2)
    expect(selectionFigures(due, ['police_clearance']).expiringGuards).toBe(0)
  })
  it('no filter: every guard with anything due', () => {
    expect(selectionFigures(due, null).expiringGuards).toBe(4)
  })
  it('an RPC without the column (not yet migrated) gives null, never 0: the table shows a dash', () => {
    expect(selectionFigures(row({ drug_test: 3 }), null).expiringGuards).toBeNull()
    expect(selectionFigures(row({ drug_test: 3 }), ['drug_test']).expiringGuards).toBeNull()
  })
  it('an SA group adds its stores, and one store without the column makes the group a dash', () => {
    expect(groupFigures([due, due], null).expiringGuards).toBe(8)
    expect(groupFigures([due, row({ drug_test: 3 })], null).expiringGuards).toBeNull()
  })
})
