import { describe, it, expect } from 'vitest'
import { daysLapsed, isOverdue, diffAuditRow } from '@/lib/non-conforming-tags'

describe('daysLapsed', () => {
  it('returns 0 for today', () => {
    expect(daysLapsed('2026-05-04', new Date('2026-05-04T10:00:00Z'))).toBe(0)
  })
  it('returns positive count for past dates', () => {
    expect(daysLapsed('2026-05-01', new Date('2026-05-04T10:00:00Z'))).toBe(3)
  })
  it('clamps future dates to 0', () => {
    expect(daysLapsed('2026-05-10', new Date('2026-05-04T10:00:00Z'))).toBe(0)
  })
  // `now` is a required param (no Date.now() default) so the SSR pass and
  // hydration compute the same value — this fails if that default returns.
  it('uses the passed `now`, not the device clock', () => {
    const a = daysLapsed('2026-05-01', new Date('2026-05-04T10:00:00Z'))
    const b = daysLapsed('2026-05-01', new Date('2026-05-11T10:00:00Z'))
    expect(a).not.toBe(b)
    expect(b - a).toBe(7)
  })
  // The UTC day of `now` is yesterday's PHT date from 00:00 to 08:00 PHT, so "Days Lapsed" read one short.
  it('counts from the PHT day, not the UTC day (04:00 PHT on 10-10 = 20:00Z on 10-09)', () => {
    expect(daysLapsed('2026-10-09', new Date('2026-10-09T20:00:00Z'))).toBe(1)
  })
  it('flips at PHT midnight (15:59Z vs 16:00Z)', () => {
    expect(daysLapsed('2026-10-09', new Date('2026-10-09T15:59:59Z'))).toBe(0)
    expect(daysLapsed('2026-10-09', new Date('2026-10-09T16:00:00Z'))).toBe(1)
  })
  it('a Date tag is anchored on its PHT day too', () => {
    // 2026-10-09T17:00Z is 01:00 PHT on 10-10; now is 10-12 noon PHT -> 2 days
    expect(daysLapsed(new Date('2026-10-09T17:00:00Z'), new Date('2026-10-12T04:00:00Z'))).toBe(2)
  })
})

describe('isOverdue', () => {
  const now = new Date('2026-05-04T10:00:00Z')
  it('open tag with past target_date is overdue', () => {
    expect(isOverdue({ target_date: '2026-05-01', resolved_at: null }, now)).toBe(true)
  })
  it('open tag with future target_date is not overdue', () => {
    expect(isOverdue({ target_date: '2026-05-10', resolved_at: null }, now)).toBe(false)
  })
  it('resolved tag is never overdue', () => {
    expect(isOverdue({ target_date: '2026-05-01', resolved_at: '2026-05-02T00:00:00Z' }, now)).toBe(false)
  })
  it('open tag with no target_date is not overdue', () => {
    expect(isOverdue({ target_date: null, resolved_at: null }, now)).toBe(false)
  })
  // `now` is a required param (no Date.now() default) — this fails if that
  // default returns and isOverdue starts reading the device clock again.
  it('uses the passed `now`, not the device clock', () => {
    const tag = { target_date: '2026-05-05', resolved_at: null }
    expect(isOverdue(tag, new Date('2026-05-04T10:00:00Z'))).toBe(false)
    expect(isOverdue(tag, new Date('2026-05-06T10:00:00Z'))).toBe(true)
  })
  it('a "now" of 07:00 AM PHT the day AFTER target_date is overdue (naive UTC end-of-day would say not yet)', () => {
    // 2026-05-01T23:00:00Z is 2026-05-02T07:00 in PHT — already the day after
    // target_date. A naive `target_date + 'T23:59:59Z'` cutoff (midnight UTC,
    // i.e. 8 AM PHT) would still be in the future relative to this instant,
    // wrongly reporting "not overdue yet".
    const nextDay0700Pht = new Date('2026-05-01T23:00:00Z')
    expect(isOverdue({ target_date: '2026-05-01', resolved_at: null }, nextDay0700Pht)).toBe(true)
  })
})

describe('diffAuditRow', () => {
  it('returns empty array when nothing changed', () => {
    const row = { label_id: 'a', target_date: '2026-05-04', remarks: 'x' }
    expect(diffAuditRow(row, row)).toEqual([])
  })
  it('returns changed fields', () => {
    const before = { label_id: 'a', target_date: '2026-05-04', remarks: 'x', blocks_assignment_orders: false }
    const after  = { label_id: 'a', target_date: '2026-05-10', remarks: 'y', blocks_assignment_orders: true }
    const diffs = diffAuditRow(before, after)
    expect(diffs).toHaveLength(3)
    expect(diffs.find((d) => d.field === 'target_date')).toEqual({ field: 'target_date', before: '2026-05-04', after: '2026-05-10' })
    expect(diffs.find((d) => d.field === 'blocks_assignment_orders')).toEqual({ field: 'blocks_assignment_orders', before: false, after: true })
  })
  it('returns empty for missing snapshots', () => {
    expect(diffAuditRow(null, { label_id: 'a' })).toEqual([])
    expect(diffAuditRow({ label_id: 'a' }, null)).toEqual([])
  })
})

describe('daysLapsed / isOverdue — no hidden clock default', () => {
  it('requires an explicit now (type-level: restoring a Date.now() default fails tsc here)', () => {
    // @ts-expect-error — `now` is required
    void (() => daysLapsed('2026-01-01'))
    // @ts-expect-error — `now` is required
    void (() => isOverdue({ target_date: '2026-01-01', resolved_at: null }))
    expect(true).toBe(true)
  })
})
