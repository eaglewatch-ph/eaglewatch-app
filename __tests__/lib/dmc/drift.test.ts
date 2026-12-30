import { describe, it, expect } from 'vitest'
import { computeDrift } from '@/lib/dmc/drift'
import type { DriftSnapshotRow, DriftResult } from '@/lib/dmc/drift'
import type { DmcAggregate, DmcGuardRow } from '@/lib/dmc/types'

// Helper to build a minimal DmcGuardRow
function makeGuardRow(overrides: Partial<DmcGuardRow> & { guardId: string }): DmcGuardRow {
  return {
    guardCode: 'EWI-001',
    last: 'Reyes',
    first: 'Juan',
    mi: 'D',
    shift: 'DS',
    byDate: {},
    reg: 0,
    ot: 0,
    total: 0,
    ...overrides,
  }
}

// Helper to build a minimal DmcAggregate
function makeAggregate(guards: DmcGuardRow[]): DmcAggregate {
  return { guards, beyond: [], dailyTotals: {}, recordedShifts: {} }
}

describe('computeDrift', () => {
  it('reports inSync=true when snapshot matches current exactly', () => {
    const snapshot: DriftSnapshotRow[] = [
      { guard_id: 'g1', by_date: { '2026-05-01': 8, '2026-05-02': null }, total: 8 },
    ]
    const current = makeAggregate([
      makeGuardRow({ guardId: 'g1', byDate: { '2026-05-01': 8, '2026-05-02': null }, total: 8 }),
    ])
    const result = computeDrift(snapshot, current)
    expect(result).toEqual<DriftResult>({
      inSync: true,
      changedGuardDays: 0,
      addedGuards: [],
      removedGuards: [],
    })
  })

  it('detects a changed cell (1 changedGuardDay)', () => {
    const snapshot: DriftSnapshotRow[] = [
      { guard_id: 'g1', by_date: { '2026-05-01': 8 }, total: 8 },
    ]
    const current = makeAggregate([
      makeGuardRow({ guardId: 'g1', byDate: { '2026-05-01': 10 }, total: 10 }),
    ])
    const result = computeDrift(snapshot, current)
    expect(result.inSync).toBe(false)
    expect(result.changedGuardDays).toBe(1)
    expect(result.addedGuards).toEqual([])
    expect(result.removedGuards).toEqual([])
  })

  it('detects multiple changed cells across the same guard', () => {
    const snapshot: DriftSnapshotRow[] = [
      { guard_id: 'g1', by_date: { '2026-05-01': 8, '2026-05-02': 8, '2026-05-03': 8 }, total: 24 },
    ]
    const current = makeAggregate([
      makeGuardRow({ guardId: 'g1', byDate: { '2026-05-01': 10, '2026-05-02': 8, '2026-05-03': 10 }, total: 28 }),
    ])
    const result = computeDrift(snapshot, current)
    expect(result.changedGuardDays).toBe(2)
  })

  it('detects null→value change (day-off → worked)', () => {
    const snapshot: DriftSnapshotRow[] = [
      { guard_id: 'g1', by_date: { '2026-05-01': null }, total: 0 },
    ]
    const current = makeAggregate([
      makeGuardRow({ guardId: 'g1', byDate: { '2026-05-01': 8 }, total: 8 }),
    ])
    const result = computeDrift(snapshot, current)
    expect(result.changedGuardDays).toBe(1)
    expect(result.inSync).toBe(false)
  })

  it('detects a date missing from current (snapshot has extra date)', () => {
    // Snapshot has '2026-05-02' but current does not → treated as null vs null? No — missing key → null
    const snapshot: DriftSnapshotRow[] = [
      { guard_id: 'g1', by_date: { '2026-05-01': 8, '2026-05-02': 8 }, total: 16 },
    ]
    const current = makeAggregate([
      makeGuardRow({ guardId: 'g1', byDate: { '2026-05-01': 8 }, total: 8 }),
    ])
    // '2026-05-02': snap=8, cur=null → changed
    const result = computeDrift(snapshot, current)
    expect(result.changedGuardDays).toBe(1)
  })

  it('detects an added guard (in current, not in snapshot)', () => {
    const snapshot: DriftSnapshotRow[] = [
      { guard_id: 'g1', by_date: { '2026-05-01': 8 }, total: 8 },
    ]
    const current = makeAggregate([
      makeGuardRow({ guardId: 'g1', byDate: { '2026-05-01': 8 }, total: 8 }),
      makeGuardRow({ guardId: 'g2', guardCode: 'EWI-002', byDate: { '2026-05-01': 8 }, total: 8 }),
    ])
    const result = computeDrift(snapshot, current)
    expect(result.inSync).toBe(false)
    expect(result.addedGuards).toEqual(['g2'])
    expect(result.removedGuards).toEqual([])
  })

  it('detects a removed guard (in snapshot, not in current)', () => {
    const snapshot: DriftSnapshotRow[] = [
      { guard_id: 'g1', by_date: { '2026-05-01': 8 }, total: 8 },
      { guard_id: 'g2', by_date: { '2026-05-01': 8 }, total: 8 },
    ]
    const current = makeAggregate([
      makeGuardRow({ guardId: 'g1', byDate: { '2026-05-01': 8 }, total: 8 }),
    ])
    const result = computeDrift(snapshot, current)
    expect(result.inSync).toBe(false)
    expect(result.removedGuards).toEqual(['g2'])
    expect(result.addedGuards).toEqual([])
  })

  it('handles both added and removed guards simultaneously', () => {
    const snapshot: DriftSnapshotRow[] = [
      { guard_id: 'g1', by_date: { '2026-05-01': 8 }, total: 8 },
    ]
    const current = makeAggregate([
      makeGuardRow({ guardId: 'g2', guardCode: 'EWI-002', byDate: { '2026-05-01': 8 }, total: 8 }),
    ])
    const result = computeDrift(snapshot, current)
    expect(result.inSync).toBe(false)
    expect(result.addedGuards).toEqual(['g2'])
    expect(result.removedGuards).toEqual(['g1'])
    // changedGuardDays only counts overlapping guards — none here
    expect(result.changedGuardDays).toBe(0)
  })

  it('returns fully in-sync for empty snapshot and empty current', () => {
    const result = computeDrift([], makeAggregate([]))
    expect(result).toEqual<DriftResult>({
      inSync: true,
      changedGuardDays: 0,
      addedGuards: [],
      removedGuards: [],
    })
  })
})
