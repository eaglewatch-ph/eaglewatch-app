import { describe, it, expect } from 'vitest'
import { readSnapshotAtom, SNAPSHOT_POOL_SELECT, type SnapshotLegacyColumns, type SnapshotPoolColumns } from './snapshot-read'
import { computePoolFigures } from './relievers'
import { NO_POOL } from './__tests__/snapshot-row-factory'

const LEGACY_COLS: SnapshotLegacyColumns = {
  on_duty_count: 0, regular_ds_count: 0, regular_ns_count: 0, augment_ds_count: 0, augment_ns_count: 0, gd_dow_reductions: 0,
}
type Row = { detachment_id: string } & SnapshotPoolColumns & SnapshotLegacyColumns
const row = (detachment_id: string, over: Partial<Row> = {}): Row => ({ detachment_id, ...NO_POOL, ...LEGACY_COLS, ...over })

// A stamped MAIN row: pool_detachment_id = its own id, figures in the pool columns.
const stamped = (over: Partial<Row> = {}): Row => row('m', {
  pool_detachment_id: 'm', pool_on_duty: 14, pool_incoming: 2, pool_reg_ds: 9, pool_reg_ns: 3, pool_aug_ds: 1, pool_aug_ns: -1,
  pool_week_peak_ds: 10, pool_week_peak_ns: 4, pool_week_red: 3, pool_today_red: 1, pool_k: 4, pool_reliever_demand_frac: 2.75, pool_member_count: 3,
  // legacy columns deliberately different, to prove they are NOT read on the stamped path
  on_duty_count: 99, regular_ds_count: 99, regular_ns_count: 99, augment_ds_count: 99, augment_ns_count: 99, gd_dow_reductions: 99,
  ...over,
})

describe('readSnapshotAtom — stamped main row', () => {
  it('builds the atom from the pool columns (legacy columns ignored)', () => {
    const r = readSnapshotAtom(stamped(), '6:1')
    expect(r.kind).toBe('atom')
    if (r.kind !== 'atom') return
    expect(r.stamped).toBe(true)
    expect(r.atom).toEqual({
      mainId: 'm', memberIds: ['m'], relieverRatio: '4:1', k: 4,
      regDs: 9, regNs: 3, augDs: 1, augNs: -1,
      weekPeakDs: 10, weekPeakNs: 4, weekRedDs: 3, weekRedNs: 0, weekRed: 3,
      todayRedDs: 1, todayRedNs: 0, onDuty: 14, incoming: 2,
    })
  })
  it('stamped main row with pool_k as a numeric string ("4") parses K', () => {
    const r = readSnapshotAtom(stamped({ pool_k: '4' }), '6:1')
    expect(r.kind === 'atom' && r.atom.k).toBe(4)
    expect(r.kind === 'atom' && r.atom.relieverRatio).toBe('4:1')
  })
  it('pool_k NULL (unparseable ratio) -> k null, no reliever demand, MDDBDO null — never NaN or a divide by zero', () => {
    const r = readSnapshotAtom(stamped({ pool_k: null }), '4:1')
    expect(r.kind === 'atom' && r.atom.k).toBeNull()
    expect(r.kind === 'atom' && r.atom.relieverRatio).toBeNull()
    if (r.kind !== 'atom') return
    const f = computePoolFigures(r.atom)
    expect(f.relieversNeeded).toBe(0)
    expect(f.regRelieverFrac).toBe(0)
    expect(f.mddbdo).toBeNull()
    expect(f.mddbdoState).toBe('undefined')
    for (const v of [f.onDuty, f.cushion, f.regularGap, f.relieverDemandFrac, f.lackingRelievers]) expect(Number.isFinite(v)).toBe(true)
  })
  it('NULL pool figures on a stamped main read as 0, never NaN', () => {
    const r = readSnapshotAtom(row('m', { pool_detachment_id: 'm', pool_k: 6 }), null)
    expect(r.kind).toBe('atom')
    if (r.kind !== 'atom') return
    for (const v of [r.atom.regDs, r.atom.regNs, r.atom.augDs, r.atom.augNs, r.atom.weekPeakDs, r.atom.weekPeakNs, r.atom.weekRed, r.atom.todayRedDs, r.atom.onDuty, r.atom.incoming]) expect(v).toBe(0)
  })
})

describe('readSnapshotAtom — stamped sub row', () => {
  it('is a pooled marker pointing at the main', () => {
    const r = readSnapshotAtom(row('s', { pool_detachment_id: 'm', on_duty_count: 5 }), '4:1')
    expect(r).toEqual({ kind: 'pooled', mainId: 'm' })
  })
})

describe('readSnapshotAtom — legacy row (pool_detachment_id NULL)', () => {
  const LEGACY = row('d', {
    on_duty_count: 11, regular_ds_count: 6, regular_ns_count: 2, augment_ds_count: 1, augment_ns_count: 0, gd_dow_reductions: 2,
  })
  it('builds the atom from the legacy columns, unstamped, incoming 0', () => {
    const r = readSnapshotAtom(LEGACY, '4:1')
    expect(r.kind).toBe('atom')
    if (r.kind !== 'atom') return
    expect(r.stamped).toBe(false)
    expect(r.atom).toEqual({
      mainId: 'd', memberIds: ['d'], relieverRatio: '4:1', k: 4,
      regDs: 6, regNs: 2, augDs: 1, augNs: 0,
      weekPeakDs: 6, weekPeakNs: 2, weekRedDs: 2, weekRedNs: 0, weekRed: 2,
      todayRedDs: 2, todayRedNs: 0, onDuty: 11, incoming: 0,
    })
  })
  it('legacy row: atom reproduces the legacy reliever demand (req_reg/K − reductions/K)', () => {
    const r = readSnapshotAtom(row('d', { regular_ds_count: 8, regular_ns_count: 0, gd_dow_reductions: 2 }), '4:1')
    expect(r.kind === 'atom' && computePoolFigures(r.atom).relieverDemandFrac).toBeCloseTo(1.5, 9)
  })
  it('legacy row with no ratio: k null, no NaN', () => {
    const r = readSnapshotAtom(LEGACY, null)
    expect(r.kind === 'atom' && r.atom.k).toBeNull()
    if (r.kind !== 'atom') return
    const f = computePoolFigures(r.atom)
    expect(f.relieversNeeded).toBe(0)
    expect(f.mddbdo).toBeNull()
  })
})

describe('SNAPSHOT_POOL_SELECT', () => {
  it('lists exactly the 14 pool columns', () => {
    expect(SNAPSHOT_POOL_SELECT.split(',').map((s) => s.trim())).toEqual(Object.keys(NO_POOL))
  })
})
