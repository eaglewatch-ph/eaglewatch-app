import { describe, expect, it } from 'vitest'
import { computeTerritoryStats } from '../stats'
import { overlayProposal, statsDelta, type ProposalRow } from '../proposals'
import type { ClassifiedStore, StoreAssignee, TerritorySa, TerritoryStore } from '../types'

const mkStore = (id: string, assignee: StoreAssignee, over: Partial<TerritoryStore> = {}): ClassifiedStore => ({
  assignee,
  store: {
    detachmentId: id,
    name: `Store ${id}`,
    storeCode: null,
    status: 'operational',
    lat: 14.5,
    lng: 121 + Number(id.replace(/\D/g, '') || 0) / 100,
    area: 'Luzon',
    city: null,
    storeRegion: null,
    saEmployeeIds: assignee.kind === 'sa' ? [assignee.employeeId] : [],
    needsReview: assignee.kind === 'needs_review',
    needsReviewReason: assignee.kind === 'needs_review' ? 'two SAs' : null,
    ...over,
  },
})
const A: StoreAssignee = { kind: 'sa', employeeId: 'a' }
const B: StoreAssignee = { kind: 'sa', employeeId: 'b' }
const NONE: StoreAssignee = { kind: 'unassigned' }
const sa = (employeeId: string, name: string, home: TerritorySa['home'] = { lat: 14, lng: 121, approximate: false }): TerritorySa => ({
  employeeId,
  name,
  employeeType: 'sa',
  home,
})
const row = (detachmentId: string, over: Partial<ProposalRow> = {}): ProposalRow => ({
  detachmentId,
  proposedEmployeeId: null,
  proposedSaLabel: null,
  baseEmployeeIds: [],
  ...over,
})

const current = (): ClassifiedStore[] => [
  mkStore('d1', A),
  mkStore('d2', A),
  mkStore('d3', B),
  mkStore('d4', NONE),
  mkStore('d5', { kind: 'needs_review' }),
]

describe('overlayProposal', () => {
  it('returns the current stores untouched when there are no rows', () => {
    const cur = current()
    const out = overlayProposal(cur, [])
    expect(out.stores).toEqual(cur)
    expect(out.movedStoreIds).toEqual([])
    expect(out.moves).toEqual([])
    expect(out.staleRows).toEqual([])
    expect(out.unresolvedRows).toEqual([])
    expect(out.noChangeRows).toEqual([])
    expect(out.reviewRows).toEqual([])
    expect(out.ineligibleRows).toEqual([])
  })

  it('moves a store to the proposed SA and reports the move', () => {
    const cur = current()
    const out = overlayProposal(cur, [row('d1', { proposedEmployeeId: 'b', baseEmployeeIds: ['a'] })])
    const d1 = out.stores.find((c) => c.store.detachmentId === 'd1')!
    expect(d1.assignee).toEqual(B)
    expect(d1.store.saEmployeeIds).toEqual(['b'])
    expect(out.movedStoreIds).toEqual(['d1'])
    expect(out.moves).toEqual([{ detachmentId: 'd1', from: A, to: B }])
    // other stores keep their order and identity
    expect(out.stores.map((c) => c.store.detachmentId)).toEqual(['d1', 'd2', 'd3', 'd4', 'd5'])
    expect(out.stores[1]).toBe(cur[1])
    // input not mutated
    expect(cur[0].assignee).toEqual(A)
  })

  it('assigns an unassigned store (base is empty)', () => {
    const out = overlayProposal(current(), [row('d4', { proposedEmployeeId: 'a', baseEmployeeIds: [] })])
    expect(out.stores.find((c) => c.store.detachmentId === 'd4')!.assignee).toEqual(A)
    expect(out.movedStoreIds).toEqual(['d4'])
    expect(out.staleRows).toEqual([])
  })

  it('draws a label-only row as a TBD label, counts it as moved and lists it as unresolved', () => {
    const r = row('d1', { proposedSaLabel: 'New SA - Reyes', baseEmployeeIds: ['a'] })
    const out = overlayProposal(current(), [r])
    const d1 = out.stores.find((c) => c.store.detachmentId === 'd1')!
    expect(d1.assignee).toEqual({ kind: 'label', label: 'New SA - Reyes' })
    expect(d1.store.saEmployeeIds).toEqual([])
    expect(out.movedStoreIds).toEqual(['d1'])
    expect(out.unresolvedRows).toEqual([r])
  })

  it('prefers the employee when a row carries both an employee and a label', () => {
    const out = overlayProposal(current(), [
      row('d4', { proposedEmployeeId: 'b', proposedSaLabel: 'stale label' }),
    ])
    expect(out.stores.find((c) => c.store.detachmentId === 'd4')!.assignee).toEqual(B)
    expect(out.unresolvedRows).toEqual([])
  })

  it('lists no-change rows (proposed equals current) and does not count them as moves', () => {
    const r = row('d1', { proposedEmployeeId: 'a', baseEmployeeIds: ['a'] })
    const out = overlayProposal(current(), [r])
    expect(out.noChangeRows).toEqual([r])
    expect(out.movedStoreIds).toEqual([])
    expect(out.moves).toEqual([])
  })

  it('R1 follow-up: lists a move whose target SA is no longer in the pickable set (still overlaid)', () => {
    const gone = row('d1', { proposedEmployeeId: 'ghost', baseEmployeeIds: ['a'] })
    const fine = row('d4', { proposedEmployeeId: 'b', baseEmployeeIds: [] })
    const label = row('d2', { proposedSaLabel: 'New SA - X', baseEmployeeIds: ['a'] })
    const out = overlayProposal(current(), [gone, fine, label], new Set(['a', 'b']))
    expect(out.unavailableTargetRows).toEqual([gone])
    expect(out.movedStoreIds.sort()).toEqual(['d1', 'd2', 'd4'])
  })

  it('R1 follow-up: without a pickable set nothing is flagged unavailable', () => {
    const out = overlayProposal(current(), [row('d1', { proposedEmployeeId: 'ghost', baseEmployeeIds: ['a'] })])
    expect(out.unavailableTargetRows).toEqual([])
  })

  it('marks a row stale when the store current clean state differs from its base, but still overlays it', () => {
    const wrongBase = row('d1', { proposedEmployeeId: 'b', baseEmployeeIds: ['zzz'] })
    const wasEmpty = row('d3', { proposedEmployeeId: 'a', baseEmployeeIds: [] })
    const out = overlayProposal(current(), [wrongBase, wasEmpty])
    expect(out.staleRows).toEqual([wrongBase, wasEmpty])
    expect(out.movedStoreIds.sort()).toEqual(['d1', 'd3'])
  })

  it('is not stale for an empty base on an unassigned store', () => {
    const out = overlayProposal(current(), [row('d4', { proposedEmployeeId: 'a', baseEmployeeIds: [] })])
    expect(out.staleRows).toEqual([])
  })

  it('flags a row on a needs-review store and leaves that store as it is', () => {
    const r = row('d5', { proposedEmployeeId: 'a' })
    const out = overlayProposal(current(), [r])
    expect(out.reviewRows).toEqual([r])
    expect(out.stores.find((c) => c.store.detachmentId === 'd5')!.assignee).toEqual({ kind: 'needs_review' })
    expect(out.movedStoreIds).toEqual([])
    expect(out.staleRows).toEqual([])
  })

  it('treats a store flagged needsReview but classified otherwise as needs review too', () => {
    const cur = [mkStore('d9', A, { needsReview: true, needsReviewReason: 'x' })]
    const r = row('d9', { proposedEmployeeId: 'b', baseEmployeeIds: ['a'] })
    const out = overlayProposal(cur, [r])
    expect(out.reviewRows).toEqual([r])
    expect(out.movedStoreIds).toEqual([])
  })

  it('flags a row whose store is not in the current set as ineligible', () => {
    const r = row('gone', { proposedEmployeeId: 'a' })
    const out = overlayProposal(current(), [r])
    expect(out.ineligibleRows).toEqual([r])
    expect(out.stores).toHaveLength(5)
    expect(out.movedStoreIds).toEqual([])
  })

  it('keeps the last row when a store appears twice', () => {
    const out = overlayProposal(current(), [
      row('d4', { proposedEmployeeId: 'a' }),
      row('d4', { proposedEmployeeId: 'b' }),
    ])
    expect(out.stores.find((c) => c.store.detachmentId === 'd4')!.assignee).toEqual(B)
    expect(out.movedStoreIds).toEqual(['d4'])
  })

  it('feeds the existing stats functions unchanged', () => {
    const sas = [sa('a', 'Alma'), sa('b', 'Ben')]
    const cur = current()
    const overlay = overlayProposal(cur, [
      row('d1', { proposedEmployeeId: 'b', baseEmployeeIds: ['a'] }),
      row('d4', { proposedSaLabel: 'New SA - Reyes' }),
    ])
    const before = computeTerritoryStats({ stores: cur, sas })
    const after = computeTerritoryStats({ stores: overlay.stores, sas })
    const count = (s: typeof before, key: string) => s.rows.find((r) => r.key === key)?.storeCount
    expect(count(before, 'a')).toBe(2)
    expect(count(after, 'a')).toBe(1)
    expect(count(after, 'b')).toBe(2)
    expect(count(after, 'label:New SA - Reyes')).toBe(1)
    expect(after.unassigned.storeCount).toBe(0)
    expect(after.needsReview.count).toBe(1)
    expect(after.total.storeCount).toBe(before.total.storeCount)
  })
})

describe('statsDelta', () => {
  const sas = [
    sa('a', 'Alma', { lat: 14, lng: 121, approximate: false }),
    sa('b', 'Ben', { lat: 14, lng: 121, approximate: false }),
    sa('c', 'Cleo', null),
  ]

  it('reports per-SA store count and km deltas', () => {
    const cur = current()
    const overlay = overlayProposal(cur, [row('d1', { proposedEmployeeId: 'b', baseEmployeeIds: ['a'] })])
    const before = computeTerritoryStats({ stores: cur, sas })
    const after = computeTerritoryStats({ stores: overlay.stores, sas })
    const delta = statsDelta(before, after)
    const a = delta.rows.find((r) => r.key === 'a')!
    const b = delta.rows.find((r) => r.key === 'b')!
    expect(a.storeCount).toEqual({ current: 2, proposed: 1, delta: -1 })
    expect(b.storeCount).toEqual({ current: 1, proposed: 2, delta: 1 })
    expect(a.changed).toBe(true)
    const bRow = before.rows.find((r) => r.key === 'b')!
    const bAfter = after.rows.find((r) => r.key === 'b')!
    expect(b.avgKm.delta).toBeCloseTo(bAfter.avgKm! - bRow.avgKm!, 9)
    expect(b.maxKm.proposed).toBe(bAfter.maxKm)
    const c = delta.rows.find((r) => r.key === 'c')!
    expect(c.changed).toBe(false)
    expect(c.avgKm).toEqual({ current: null, proposed: null, delta: null })
  })

  it('adds rows that exist only in the proposal (TBD labels) with a null current', () => {
    const cur = current()
    const overlay = overlayProposal(cur, [row('d4', { proposedSaLabel: 'New SA - Reyes' })])
    const delta = statsDelta(
      computeTerritoryStats({ stores: cur, sas }),
      computeTerritoryStats({ stores: overlay.stores, sas }),
    )
    const t = delta.rows.find((r) => r.key === 'label:New SA - Reyes')!
    expect(t.storeCount).toEqual({ current: 0, proposed: 1, delta: 1 })
    expect(t.avgKm).toEqual({ current: null, proposed: null, delta: null })
    expect(t.name).toBe('New SA - Reyes')
    expect(delta.unassigned).toEqual({ current: 1, proposed: 0, delta: -1 })
  })

  it('has a null km delta when only one side is known, and no change for identical stats', () => {
    const cur = current()
    const noHome = computeTerritoryStats({ stores: cur, sas: [sa('a', 'Alma', null), sa('b', 'Ben')] })
    const withHome = computeTerritoryStats({ stores: cur, sas: [sa('a', 'Alma'), sa('b', 'Ben')] })
    const a = statsDelta(noHome, withHome).rows.find((r) => r.key === 'a')!
    expect(a.avgKm.current).toBeNull()
    expect(a.avgKm.proposed).not.toBeNull()
    expect(a.avgKm.delta).toBeNull()
    const same = statsDelta(withHome, withHome)
    expect(same.rows.every((r) => !r.changed)).toBe(true)
  })

  it('sorts rows by name', () => {
    const cur = current()
    const stats = computeTerritoryStats({ stores: cur, sas })
    expect(statsDelta(stats, stats).rows.map((r) => r.name)).toEqual(['Alma', 'Ben', 'Cleo'])
  })
})
