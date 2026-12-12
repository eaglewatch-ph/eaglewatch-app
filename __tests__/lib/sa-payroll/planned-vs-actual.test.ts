import { describe, it, expect } from 'vitest'
import type { DayVisit } from '@/lib/sa-payroll/day-fingerprint'
import { isInspection, periodStoreVisits, plannedVsActual } from '@/lib/sa-payroll/planned-vs-actual'

const IDS: Record<string, string> = { 'McDo Alpha': 'd1', 'McDo Beta': 'd2' }
// storeId comes from the DETACHMENT ID, never from the name: tests pass { storeId } in `over` when a name and an id must disagree.
const visit = (id: string, store: string | null, arrivedAt: string | null, over: Partial<DayVisit> = {}): DayVisit => ({
  source: 'sp_mcdo', id, workDate: '2026-11-03', storeId: store === null ? null : (IDS[store] ?? `dx-${store}`), storeName: store, guardName: null, arrivedAt, departedAt: null,
  travelMins: null, spentMins: null, checks: {}, ratings: {}, findings: null, label: null, ...over,
})
const STORES = [{ detachmentId: 'd1', name: 'McDo Alpha' }, { detachmentId: 'd2', name: 'McDo Beta' }]

describe('isInspection', () => {
  it('only the four inspection sources count', () => {
    for (const s of ['sp_mcdo', 'sp_ps', 'det_mcdo', 'det_ps']) expect(isInspection({ source: s as never })).toBe(true)
    for (const s of ['other_activity', 'incident', 'soundoff']) expect(isInspection({ source: s as never })).toBe(false)
  })
})
describe('plannedVsActual', () => {
  it('marks visited stores with their arrival times (time order) and unvisited ones as not visited', () => {
    const r = plannedVsActual(STORES, [visit('v2', 'McDo Alpha (renamed)', '2026-11-03T03:00:00.000Z', { storeId: 'd1' }), visit('v1', 'McDo Alpha', '2026-11-03T01:00:00.000Z')])
    expect(r.planned).toEqual([
      { detachmentId: 'd1', name: 'McDo Alpha', visited: true, visitCount: 2, arrivals: ['2026-11-03T01:00:00.000Z', '2026-11-03T03:00:00.000Z'] },
      { detachmentId: 'd2', name: 'McDo Beta', visited: false, visitCount: 0, arrivals: [] },
    ])
    expect(r.outside).toEqual([])
  })
  it('a visit to a store outside the assignment is listed as outside (including a visit with no store name)', () => {
    const r = plannedVsActual(STORES, [visit('v1', 'Other Store', null), visit('v2', null, null)])
    expect(r.outside.map((v) => v.id)).toEqual(['v1', 'v2'])
    expect(r.planned.every((p) => !p.visited)).toBe(true)
  })
  it('NAME TWINS (Codex plan review P2): two assigned stores with the SAME name are credited by id - one inspection credits only its own store', () => {
    const twins = [{ detachmentId: 'd1', name: 'McDo Alpha' }, { detachmentId: 'd3', name: 'McDo Alpha' }]
    const r = plannedVsActual(twins, [visit('v1', 'McDo Alpha', '2026-11-03T01:00:00.000Z', { storeId: 'd1' })])
    expect(r.planned.map((p) => [p.detachmentId, p.visited, p.visitCount])).toEqual([['d1', true, 1], ['d3', false, 0]])
    expect(r.outside).toEqual([])
  })
  it('an UNASSIGNED namesake is outside even though its name equals an assigned store; a visit with no store id is outside too', () => {
    const r = plannedVsActual(STORES, [visit('v1', 'McDo Alpha', null, { storeId: 'dz' }), visit('v2', 'McDo Alpha', null, { storeId: null })])
    expect(r.outside.map((v) => v.id)).toEqual(['v1', 'v2'])
    expect(r.planned.every((p) => !p.visited)).toBe(true)
  })
  it('ignores activities, incidents and sound-offs', () => {
    const r = plannedVsActual(STORES, [visit('a', 'McDo Alpha', null, { source: 'other_activity' }), visit('s', 'McDo Alpha', null, { source: 'soundoff' })])
    expect(r.planned[0].visited).toBe(false)
    expect(r.outside).toEqual([])
  })
  it('orders by the instant, not the string: an earlier instant written with an offset sorts first, Z and +00:00 spellings of one moment tie (then id), null arrivals last', () => {
    const r = plannedVsActual(STORES, [
      visit('c', 'McDo Alpha', '2026-11-03T03:00:00.000Z'),
      visit('b', 'McDo Alpha', '2026-11-03T01:00:00+00:00'),
      visit('a', 'McDo Alpha', '2026-11-03T01:00:00.000Z'),
      visit('z', 'McDo Alpha', null),
      visit('e', 'McDo Alpha', '2026-11-03T08:30:00+08:00'),
    ])
    expect(r.planned[0].arrivals).toEqual(['2026-11-03T08:30:00+08:00', '2026-11-03T01:00:00.000Z', '2026-11-03T01:00:00+00:00', '2026-11-03T03:00:00.000Z'])
  })
  it('a visit with no arrival time still counts as visited', () => {
    expect(plannedVsActual(STORES, [visit('v1', 'McDo Alpha', null)]).planned[0]).toMatchObject({ visited: true, visitCount: 1, arrivals: [] })
  })
})
describe('periodStoreVisits', () => {
  it('counts visits, distinct visit days and the last visit per assigned store, plus outside visits', () => {
    const byDay = new Map<string, DayVisit[]>([
      ['2026-11-02', [visit('a', 'McDo Alpha', null, { workDate: '2026-11-02' })]],
      ['2026-11-03', [visit('b', 'McDo Alpha', null), visit('c', 'McDo Alpha', null), visit('d', 'Elsewhere', null)]],
      ['2026-11-04', [visit('e', 'McDo Beta', null, { workDate: '2026-11-04' }), visit('f', 'McDo Alpha', null, { source: 'incident', workDate: '2026-11-04' })]],
    ])
    expect(periodStoreVisits(STORES, byDay)).toEqual({
      rows: [
        { detachmentId: 'd1', name: 'McDo Alpha', visitDays: 2, visits: 3, lastVisitDate: '2026-11-03' },
        { detachmentId: 'd2', name: 'McDo Beta', visitDays: 1, visits: 1, lastVisitDate: '2026-11-04' },
      ],
      outsideVisits: 1,
    })
  })
  it('period counts are by id too: two same-name assigned stores are counted separately; an unassigned namesake counts as outside', () => {
    const twins = [{ detachmentId: 'd1', name: 'McDo Alpha' }, { detachmentId: 'd3', name: 'McDo Alpha' }]
    const byDay = new Map<string, DayVisit[]>([['2026-11-02', [visit('a', 'McDo Alpha', null, { workDate: '2026-11-02', storeId: 'd1' }), visit('b', 'McDo Alpha', null, { workDate: '2026-11-02', storeId: 'dz' })]]])
    const r = periodStoreVisits(twins, byDay)
    expect(r.rows.map((x) => [x.detachmentId, x.visits, x.visitDays])).toEqual([['d1', 1, 1], ['d3', 0, 0]])
    expect(r.outsideVisits).toBe(1)
  })
  it('a store never visited has zero counts and no last date', () => {
    expect(periodStoreVisits(STORES, new Map()).rows[0]).toEqual({ detachmentId: 'd1', name: 'McDo Alpha', visitDays: 0, visits: 0, lastVisitDate: null })
  })
})
