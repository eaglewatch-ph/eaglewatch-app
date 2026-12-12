import { describe, it, expect } from 'vitest'
import type { IdofEntry } from '@/types/master-lists'
import { authorizedHoursForDate } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
function line(p: {
  type?: 'increase' | 'decrease'; post?: 'permanent' | 'temporary'
  ds?: number; ns?: number; hrs: number; start: string; end?: string | null
  dsByDay?: Partial<Record<(typeof DAYS)[number], number>>
}): IdofEntry {
  const row: Record<string, unknown> = {
    request_type: p.type ?? 'increase', post_type: p.post ?? 'permanent',
    start_date: p.start, end_date: p.end ?? null, hours_per_day: p.hrs,
  }
  for (const d of DAYS) {
    row[`${d}_ds_count`] = p.dsByDay?.[d] ?? p.ds ?? 0
    row[`${d}_ns_count`] = p.ns ?? 0
  }
  return row as unknown as IdofEntry
}
// 2026-09-01 is a Tuesday; 2026-09-06 a Sunday.
describe('authorizedHoursForDate', () => {
  it('uses each line’s own hours (historical 10h, not a current 12h window)', () => {
    expect(authorizedHoursForDate([line({ ds: 1, hrs: 10, start: '2026-01-01' })], '2026-09-01', 'day')).toBe(10)
  })
  it('sums mixed rates (8h + 12h → 20, not 2 × min rate)', () => {
    const l = [line({ ds: 1, hrs: 8, start: '2026-01-01' }), line({ ds: 1, hrs: 12, start: '2026-01-01' })]
    expect(authorizedHoursForDate(l, '2026-09-01', 'day')).toBe(20)
  })
  it('a decrease subtracts its own hours and the shift clamps at 0', () => {
    const l = [line({ ds: 1, hrs: 10, start: '2026-01-01' }), line({ type: 'decrease', ds: 1, hrs: 12, start: '2026-09-01' })]
    expect(authorizedHoursForDate(l, '2026-09-01', 'day')).toBe(0)
    expect(authorizedHoursForDate(l, '2026-08-31', 'day')).toBe(10)
  })
  it('a smaller decrease leaves the remainder (12h − 8h = 4)', () => {
    const l = [line({ ds: 1, hrs: 12, start: '2026-01-01' }), line({ type: 'decrease', ds: 1, hrs: 8, start: '2026-01-01' })]
    expect(authorizedHoursForDate(l, '2026-09-01', 'day')).toBe(4)
  })
  it('clamps DS and NS independently', () => {
    const l = [line({ ns: 1, hrs: 12, start: '2026-01-01' }), line({ type: 'decrease', ds: 1, hrs: 12, start: '2026-01-01' })]
    expect(authorizedHoursForDate(l, '2026-09-01', 'day')).toBe(0)
    expect(authorizedHoursForDate(l, '2026-09-01', 'night')).toBe(12)
  })
  it('start and end dates are inclusive', () => {
    const l = [line({ ds: 1, hrs: 12, start: '2026-09-01', end: '2026-09-03' })]
    expect(authorizedHoursForDate(l, '2026-08-31', 'day')).toBe(0)
    expect(authorizedHoursForDate(l, '2026-09-01', 'day')).toBe(12)
    expect(authorizedHoursForDate(l, '2026-09-03', 'day')).toBe(12)
    expect(authorizedHoursForDate(l, '2026-09-04', 'day')).toBe(0)
  })
  it('reads the selected date’s weekday count', () => {
    const l = [line({ hrs: 12, start: '2026-01-01', dsByDay: { tue: 2, sun: 0 } })]
    expect(authorizedHoursForDate(l, '2026-09-01', 'day')).toBe(24)
    expect(authorizedHoursForDate(l, '2026-09-06', 'day')).toBe(0)
  })
  it('ignores temporary lines', () => {
    const l = [line({ ds: 1, hrs: 12, start: '2026-01-01' }), line({ post: 'temporary', ds: 3, hrs: 12, start: '2026-01-01' })]
    expect(authorizedHoursForDate(l, '2026-09-01', 'day')).toBe(12)
  })
})
