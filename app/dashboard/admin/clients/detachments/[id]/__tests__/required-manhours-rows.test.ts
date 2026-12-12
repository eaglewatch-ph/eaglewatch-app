import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { IdofEntry } from '@/types/master-lists'
import { requiredManhoursRows } from '../required-manhours-rows'

// 2026-06-08 is a Monday (PHT calendar day).
function line(extra: Record<string, unknown>): IdofEntry {
  return {
    id: 'x', start_date: '2026-01-01', end_date: null, request_type: 'increase', hours_per_day: 12,
    sun_ds_count: 0, mon_ds_count: 0, tue_ds_count: 0, wed_ds_count: 0, thu_ds_count: 0, fri_ds_count: 0, sat_ds_count: 0,
    sun_ns_count: 0, mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0,
    ...extra,
  } as unknown as IdofEntry
}

describe('requiredManhoursRows', () => {
  const prevTz = process.env.TZ
  // A host west of UTC reads `new Date('2026-06-08')` (UTC midnight) as Sunday evening: local getDay() shifts the weekday.
  // Relies on vitest's default forks pool (a child process) honouring a runtime process.env.TZ assignment.
  beforeAll(() => { process.env.TZ = 'America/Los_Angeles' })
  afterAll(() => { if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz })

  it('walks the period by PHT calendar day with the right weekday, whatever the host zone', () => {
    const rows = requiredManhoursRows([line({ mon_ds_count: 3, tue_ns_count: 2 })], '2026-06-08', '2026-06-10')
    expect(rows.map((r) => [r.date, r.dow])).toEqual([['2026-06-08', 'mon'], ['2026-06-09', 'tue'], ['2026-06-10', 'wed']])
    expect(rows.map((r) => [r.dayGuards, r.nightGuards])).toEqual([[3, 0], [0, 2], [0, 0]])
  })

  it('honours a line starting/ending inside the period and signs decreases', () => {
    const rows = requiredManhoursRows(
      [
        line({ mon_ds_count: 4, tue_ds_count: 4, end_date: '2026-06-08' }),
        line({ request_type: 'decrease', tue_ds_count: 1, start_date: '2026-06-09', hours_per_day: 8 }),
      ],
      '2026-06-08', '2026-06-09',
    )
    expect(rows.map((r) => r.dayGuards)).toEqual([4, -1])
    expect(rows[1].hoursDay).toBe(8)
  })

  it('an empty or inverted period yields no rows', () => {
    expect(requiredManhoursRows([], '2026-06-10', '2026-06-08')).toEqual([])
  })
})
