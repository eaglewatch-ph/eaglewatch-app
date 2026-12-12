import { describe, test, expect } from 'vitest'
import {
  monthBoundaries,
  reconstructAllowanceAtTimestamp,
  buildMonthlyHistory,
  type AuditRow,
} from '@/lib/allowance/history'

describe('monthBoundaries', () => {
  test('returns 12 ISO dates, oldest first, ending with the "now" date itself', () => {
    const r = monthBoundaries(new Date('2026-05-21T00:00:00Z'), 12)
    expect(r).toHaveLength(12)
    expect(r[0]).toBe('2025-06-30')   // 11 months back, end of month
    expect(r[1]).toBe('2025-07-31')
    expect(r[2]).toBe('2025-08-31')
    expect(r[10]).toBe('2026-04-30')
    expect(r[11]).toBe('2026-05-21')  // current month uses asOf itself
  })

  test('handles fewer months', () => {
    const r = monthBoundaries(new Date('2026-05-21T00:00:00Z'), 3)
    expect(r).toEqual(['2026-03-31', '2026-04-30', '2026-05-21'])
  })
})

const ROW = (client: string | null, agency: string | null) => ({
  client_subsidized: client,
  agency_subsidized: agency,
})

describe('reconstructAllowanceAtTimestamp', () => {
  test('empty audit → null', () => {
    expect(reconstructAllowanceAtTimestamp([], '2026-05-21')).toBeNull()
  })

  test('audit only AFTER the timestamp → null (row didn\'t exist yet)', () => {
    const audit: AuditRow[] = [
      { changed_at: '2026-05-15T10:00:00Z', op: 'INSERT', new_row: ROW('1000', '500') },
    ]
    expect(reconstructAllowanceAtTimestamp(audit, '2026-04-30')).toBeNull()
  })

  test('latest applicable INSERT/UPDATE returned', () => {
    const audit: AuditRow[] = [
      { changed_at: '2026-03-10T08:00:00Z', op: 'INSERT', new_row: ROW('1000', '500') },
      { changed_at: '2026-04-20T08:00:00Z', op: 'UPDATE', new_row: ROW('1500', '500') },
    ]
    expect(reconstructAllowanceAtTimestamp(audit, '2026-04-30')).toEqual({
      client_subsidized: '1500', agency_subsidized: '500',
    })
  })

  test('most-recent DELETE → null', () => {
    const audit: AuditRow[] = [
      { changed_at: '2026-03-10T08:00:00Z', op: 'INSERT', new_row: ROW('1000', '500') },
      { changed_at: '2026-04-20T08:00:00Z', op: 'DELETE', new_row: null },
    ]
    expect(reconstructAllowanceAtTimestamp(audit, '2026-04-30')).toBeNull()
  })

  test('an event that is 07:00 AM PHT the NEXT calendar day is excluded from isoDate\'s snapshot', () => {
    // 2026-05-21T23:00:00Z is 2026-05-22T07:00 in PHT — already the next PHT
    // day. A naive `isoDate + 'T23:59:59.999Z'` cutoff (midnight UTC, i.e.
    // 8 AM PHT) would wrongly include it in the 2026-05-21 snapshot.
    const audit: AuditRow[] = [
      { changed_at: '2026-05-01T08:00:00Z', op: 'INSERT', new_row: ROW('1000', '500') },
      { changed_at: '2026-05-21T23:00:00Z', op: 'UPDATE', new_row: ROW('2000', '500') },
    ]
    expect(reconstructAllowanceAtTimestamp(audit, '2026-05-21')).toEqual({
      client_subsidized: '1000', agency_subsidized: '500',
    })
  })

  test('events on different days within the snapshot date are all included; latest wins', () => {
    const audit: AuditRow[] = [
      { changed_at: '2026-05-01T08:00:00Z', op: 'INSERT', new_row: ROW('1000', '500') },
      { changed_at: '2026-05-21T15:00:00Z', op: 'UPDATE', new_row: ROW('2000', '500') },
    ]
    expect(reconstructAllowanceAtTimestamp(audit, '2026-05-21')).toEqual({
      client_subsidized: '2000', agency_subsidized: '500',
    })
  })
})

describe('buildMonthlyHistory', () => {
  test('empty audit → 12 points all null total', () => {
    const points = buildMonthlyHistory([], new Date('2026-05-21T00:00:00Z'), 12)
    expect(points).toHaveLength(12)
    for (const p of points) expect(p.total).toBeNull()
  })

  test('insert mid-period → null before, value after', () => {
    const audit: AuditRow[] = [
      { changed_at: '2026-02-15T08:00:00Z', op: 'INSERT', new_row: ROW('1000', '500') },
    ]
    const points = buildMonthlyHistory(audit, new Date('2026-05-21T00:00:00Z'), 12)
    // Jan 2026 (index 7) is still null; Feb 2026 (index 8) reflects insert
    const byMonth = Object.fromEntries(points.map((p) => [p.month, p]))
    expect(byMonth['2026-01'].total).toBeNull()
    expect(byMonth['2026-02'].total).toBe(1500)
    expect(byMonth['2026-05'].total).toBe(1500)
  })

  test('step change reflects in subsequent months', () => {
    const audit: AuditRow[] = [
      { changed_at: '2026-01-10T08:00:00Z', op: 'INSERT', new_row: ROW('1000', '500') },
      { changed_at: '2026-04-15T08:00:00Z', op: 'UPDATE', new_row: ROW('2000', '500') },
    ]
    const points = buildMonthlyHistory(audit, new Date('2026-05-21T00:00:00Z'), 12)
    const byMonth = Object.fromEntries(points.map((p) => [p.month, p]))
    expect(byMonth['2026-03'].total).toBe(1500)
    expect(byMonth['2026-04'].total).toBe(2500)
    expect(byMonth['2026-05'].total).toBe(2500)
  })

  test('client + agency components are tracked separately', () => {
    const audit: AuditRow[] = [
      { changed_at: '2026-04-15T08:00:00Z', op: 'INSERT', new_row: ROW('1200', '800') },
    ]
    const points = buildMonthlyHistory(audit, new Date('2026-05-21T00:00:00Z'), 3)
    expect(points[2]).toEqual({ month: '2026-05', client: 1200, agency: 800, total: 2000 })
  })

  test('non-numeric strings parse to 0 rather than NaN', () => {
    const audit: AuditRow[] = [
      { changed_at: '2026-04-15T08:00:00Z', op: 'INSERT', new_row: ROW('abc', '500') },
    ]
    const points = buildMonthlyHistory(audit, new Date('2026-05-21T00:00:00Z'), 3)
    expect(points[2]).toEqual({ month: '2026-05', client: 0, agency: 500, total: 500 })
  })
})
