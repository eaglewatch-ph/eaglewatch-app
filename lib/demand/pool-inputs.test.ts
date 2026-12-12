import { describe, it, expect } from 'vitest'
import { buildPoolAtom } from './pool-inputs'
import type { IdofEntry } from '@/types/master-lists'
import type { StaffRow } from '@/lib/staffing/on-duty'

const DS = ['sun_ds_count', 'mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count'] as const
const NS = ['sun_ns_count', 'mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count'] as const

function line(over: {
  post?: 'permanent' | 'temporary'; req?: 'increase' | 'decrease'
  ds?: number[]; ns?: number[]; start?: string | null; end?: string | null
}): IdofEntry {
  const row: Record<string, unknown> = {
    detachment_id: 'm', post_type: over.post ?? 'permanent', request_type: over.req ?? 'increase',
    start_date: over.start === undefined ? '2026-01-01' : over.start, end_date: over.end ?? null,
  }
  DS.forEach((k, i) => { row[k] = (over.ds ?? [0, 0, 0, 0, 0, 0, 0])[i] })
  NS.forEach((k, i) => { row[k] = (over.ns ?? [0, 0, 0, 0, 0, 0, 0])[i] })
  return row as unknown as IdofEntry
}

const guards = (n: number): StaffRow[] =>
  Array.from({ length: n }, (_, i) => ({ id: `g${i}`, detachment_id: 'm', employee_type: 'guard', status: 'on_duty' }))

const build = (idofRows: IdofEntry[], today: string, staff: StaffRow[] = guards(0)) =>
  buildPoolAtom({ mainId: 'm', memberIds: ['m'], relieverRatio: '4:1', idofRows, staff, overdueIds: new Set(), mainOfficeId: null, today })

describe('buildPoolAtom — "today" weekday comes from the PHT date string (noon-anchored)', () => {
  // Only the Sunday column differs (9 vs 1). 2026-10-11 is a Sunday, 2026-10-12 a Monday.
  const rows = [line({ ds: [9, 1, 1, 1, 1, 1, 1] })]
  it('a Sunday date string selects the Sunday column', () => {
    expect(build(rows, '2026-10-11').regDs).toBe(9)
  })
  it('the next date string (Monday) selects the Monday column', () => {
    expect(build(rows, '2026-10-12').regDs).toBe(1)
  })
  it('the weekly peak is weekday-independent', () => {
    expect(build(rows, '2026-10-11').weekPeakDs).toBe(9)
    expect(build(rows, '2026-10-12').weekPeakDs).toBe(9)
  })
  it('today’s reductions are the date string’s weekday only', () => {
    const dec = [line({ ds: [5, 5, 5, 5, 5, 5, 5] }), line({ req: 'decrease', ds: [2, 0, 0, 0, 0, 0, 0] })]
    expect(build(dec, '2026-10-11').todayRedDs).toBe(2)
    expect(build(dec, '2026-10-12').todayRedDs).toBe(0)
  })
})

describe('buildPoolAtom — shapes', () => {
  it('splits regular (permanent) from augmentation (temporary, signed)', () => {
    const a = build([line({ ds: [6, 6, 6, 6, 6, 6, 6] }), line({ post: 'temporary', req: 'decrease', ds: [2, 2, 2, 2, 2, 2, 2] })], '2026-10-14')
    expect(a.regDs).toBe(6)
    expect(a.augDs).toBe(-2)
  })
  it('clamps a shift whose decreases exceed its posts at 0 (regular and augmentation)', () => {
    const a = build([line({ ds: [2, 2, 2, 2, 2, 2, 2] }), line({ req: 'decrease', ds: [5, 5, 5, 5, 5, 5, 5] })], '2026-10-14')
    expect(a.regDs).toBe(0)
    expect(a.augDs).toBe(0)
  })
  it('ignores lines outside their validity window', () => {
    const a = build([line({ ds: [4, 4, 4, 4, 4, 4, 4], start: '2026-10-01', end: '2026-10-10' })], '2026-10-14')
    expect(a.regDs).toBe(0)
    expect(a.weekPeakDs).toBe(0)
  })
  it('carries the ratio, K, members and staff counts', () => {
    const a = build([], '2026-10-14', guards(3))
    expect(a).toMatchObject({ mainId: 'm', memberIds: ['m'], relieverRatio: '4:1', k: 4, onDuty: 3, incoming: 0 })
  })
  it('no ratio → K null', () => {
    const a = buildPoolAtom({ mainId: 'm', memberIds: ['m'], relieverRatio: null, idofRows: [], staff: [], overdueIds: new Set(), mainOfficeId: null, today: '2026-10-14' })
    expect(a.k).toBeNull()
  })
})
