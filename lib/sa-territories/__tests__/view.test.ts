import { describe, expect, it } from 'vitest'
import { buildPalette, NEEDS_REVIEW_COLOR, UNFILLED_LEGEND } from '../palette'
import { assigneeKey, buildTerritoryMapModel, filterClassified, framingPoints, storeKey } from '../view'
import type { ClassifiedStore, StoreAssignee, TerritorySa, TerritoryStore } from '../types'

let n = 0
const cs = (assignee: StoreAssignee, over: Partial<TerritoryStore> = {}): ClassifiedStore => {
  n += 1
  return {
    assignee,
    store: {
      detachmentId: `d${n}`,
      name: `Store ${n}`,
      storeCode: `C${n}`,
      status: 'operational',
      lat: 14 + n / 10,
      lng: 121 + n / 20,
      area: 'Luzon',
      city: null,
      storeRegion: null,
      saEmployeeIds: assignee.kind === 'sa' ? [assignee.employeeId] : [],
      needsReview: assignee.kind === 'needs_review',
      needsReviewReason: assignee.kind === 'needs_review' ? 'two SAs' : null,
      ...over,
    },
  }
}
const home = { lat: 14, lng: 121, approximate: false }
const sa = (employeeId: string, name: string, h: TerritorySa['home'] = home): TerritorySa => ({
  employeeId, name, employeeType: 'sa', home: h,
})
const A: StoreAssignee = { kind: 'sa', employeeId: 'a' }
const B: StoreAssignee = { kind: 'sa', employeeId: 'b' }
const palette = buildPalette(['a', 'b'])
const base = {
  palette, hidden: new Set<string>(), focusKey: null, shade: false, showLines: false, ownEmployeeId: null,
}

describe('buildTerritoryMapModel', () => {
  it('draws one pin per mapped store in its SA colour and skips unmapped stores', () => {
    const stores = [cs(A), cs(B), cs(A, { lat: null, lng: null })]
    const m = buildTerritoryMapModel({ ...base, stores, sas: [sa('a', 'Ana'), sa('b', 'Ben')] })
    expect(m.pins).toHaveLength(2)
    expect(m.pins[0].color).toBe(palette.get('a'))
    expect(m.pins[1].color).toBe(palette.get('b'))
  })

  it('hides every pin, home, polygon and line of a hidden SA', () => {
    const stores = [cs(A), cs(A), cs(A), cs(B)]
    const m = buildTerritoryMapModel({
      ...base, stores, sas: [sa('a', 'Ana'), sa('b', 'Ben')], hidden: new Set(['a']), shade: true, showLines: true,
    })
    expect(m.pins.map((p) => p.key)).toEqual(['b'])
    expect(m.homes.map((h) => h.key)).toEqual(['b'])
    expect(m.polygons).toEqual([])
    expect(m.lines.every((l) => l.key.startsWith('b:'))).toBe(true)
  })

  it('shades only SAs with at least 3 non-collinear mapped stores', () => {
    const stores = [cs(A, { lat: 14, lng: 121 }), cs(A, { lat: 15, lng: 121 }), cs(A, { lat: 14, lng: 122 }), cs(B), cs(B)]
    const m = buildTerritoryMapModel({ ...base, stores, sas: [sa('a', 'Ana'), sa('b', 'Ben')], shade: true })
    expect(m.polygons.map((p) => p.key)).toEqual(['a'])
    expect(m.polygons[0].points).toHaveLength(3)
    expect(buildTerritoryMapModel({ ...base, stores, sas: [sa('a', 'Ana')], shade: false }).polygons).toEqual([])
  })

  it('draws home->store lines only when asked and only for SAs whose home is present', () => {
    const stores = [cs(A), cs(B)]
    const sas = [sa('a', 'Ana'), sa('b', 'Ben', null)]
    expect(buildTerritoryMapModel({ ...base, stores, sas }).lines).toEqual([])
    const m = buildTerritoryMapModel({ ...base, stores, sas, showLines: true })
    expect(m.lines).toHaveLength(1)
    expect(m.lines[0].from).toEqual([14, 121])
  })

  it('gives km only when that SA home is in the data (privacy projection)', () => {
    const stores = [cs(A, { lat: 15, lng: 121 }), cs(B, { lat: 15, lng: 121 })]
    const m = buildTerritoryMapModel({ ...base, stores, sas: [sa('a', 'Ana'), sa('b', 'Ben', null)] })
    expect(m.pins[0].km).toBeGreaterThan(100)
    expect(m.pins[1].km).toBeNull()
    expect(m.homes.map((h) => h.key)).toEqual(['a'])
  })

  it('marks needs-review stores and files them under the needs_review bucket', () => {
    const flagged = cs(A, { needsReview: true, needsReviewReason: 'two SAs' })
    expect(storeKey(flagged)).toBe('needs_review')
    const m = buildTerritoryMapModel({ ...base, stores: [flagged], sas: [sa('a', 'Ana')] })
    expect(m.pins[0]).toMatchObject({ needsReview: true, key: 'needs_review', needsReviewReason: 'two SAs' })
    expect(m.pins[0].color).toBe(palette.get('a'))
    const unassignedReview = buildTerritoryMapModel({ ...base, stores: [cs({ kind: 'needs_review' })], sas: [] })
    expect(unassignedReview.pins[0].color).toBe(NEEDS_REVIEW_COLOR)
  })

  it('fades everything but the focused SA, and frames only that SA', () => {
    const stores = [cs(A), cs(B)]
    const m = buildTerritoryMapModel({ ...base, stores, sas: [sa('a', 'Ana'), sa('b', 'Ben')], focusKey: 'a' })
    expect(m.pins.map((p) => p.faded)).toEqual([false, true])
    expect(framingPoints(m, 'a')).toHaveLength(2) // a's pin + a's home
    expect(framingPoints(m, null)).toHaveLength(2) // both pins
  })

  it("shows the viewer's own home even when they cover nothing in the filter", () => {
    const m = buildTerritoryMapModel({ ...base, stores: [cs(B)], sas: [sa('a', 'Ana')], ownEmployeeId: 'a' })
    expect(m.homes.map((h) => h.key)).toEqual(['a'])
  })
})

describe('moved stores', () => {
  it('flags a moved pin and names who covered it before; others stay unflagged', () => {
    const moved = cs(B)
    const still = cs(A)
    const m = buildTerritoryMapModel({
      ...base,
      stores: [moved, still],
      sas: [sa('a', 'Ana'), sa('b', 'Ben')],
      moves: new Map([[moved.store.detachmentId, A]]),
    })
    expect(m.pins[0]).toMatchObject({ moved: true, movedFrom: 'Ana' })
    expect(m.pins[1]).toMatchObject({ moved: false, movedFrom: null })
  })
  it('names a label, an unknown SA and an unassigned store as the previous cover', () => {
    const stores = [cs(B), cs(B), cs(B)]
    const m = buildTerritoryMapModel({
      ...base,
      stores,
      sas: [sa('b', 'Ben')],
      moves: new Map<string, StoreAssignee>([
        [stores[0].store.detachmentId, { kind: 'label', label: 'TBD 1' }],
        [stores[1].store.detachmentId, { kind: 'sa', employeeId: 'ghost' }],
        [stores[2].store.detachmentId, { kind: 'unassigned' }],
      ]),
    })
    expect(m.pins.map((p) => p.movedFrom)).toEqual(['TBD 1', 'Unknown SA', 'No SA'])
  })
})

describe('keys and filtering', () => {
  it('keys buckets distinctly', () => {
    expect(assigneeKey({ kind: 'label', label: 'TBD 1' })).toBe('label:TBD 1')
    expect(assigneeKey({ kind: 'unassigned' })).toBe('unassigned')
  })
  it('filterClassified follows the region filter', () => {
    const stores = [cs(A, { area: 'Luzon' }), cs(A, { area: 'NCR' })]
    expect(filterClassified(stores, { kind: 'value', value: 'NCR' }, { kind: 'all' })).toHaveLength(1)
  })
})

// "Colour by unfilled posts": an unknown count drawn as green would read as "fully staffed", and recolouring homes, lines or
// territories would lose which SA they belong to.
it('colorBy unfilled recolours only the pins; a store with no count is "not available", never 0', () => {
  const stores = [cs(A), cs(A), cs(A), cs(A)]
  const unfilled = new Map([[stores[0].store.detachmentId, 0], [stores[1].store.detachmentId, 1], [stores[2].store.detachmentId, 3]])
  const input = { ...base, stores, sas: [sa('a', 'Ana')], shade: true, showLines: true }
  const m = buildTerritoryMapModel({ ...input, colorBy: 'unfilled', unfilled })
  expect(m.pins.map((p) => p.color)).toEqual(UNFILLED_LEGEND.map((e) => e.color))
  expect(m.pins.map((p) => p.unfilled)).toEqual([0, 1, 3, null])
  const bySa = buildTerritoryMapModel(input)
  expect([m.homes, m.lines, m.polygons]).toEqual([bySa.homes, bySa.lines, bySa.polygons])
})
