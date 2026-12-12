// lib/idof/__tests__/dq-prefill.test.ts
import { describe, expect, it } from 'vitest'
import { buildDqPrefill } from '../dq-prefill'
import { sanitizeNextPath } from '@/lib/safe-redirect'

describe('buildDqPrefill', () => {
  it('night increase: 1 guard every night, 0 days, permanent, hours + start', () => {
    const p = buildDqPrefill({ shift: 'night', req: 'increase', hours: '12', start: '2026-10-05' })!
    expect(p).toMatchObject({ shift: 'night', request_type: 'increase', post_type: 'permanent', hours_per_day: 12, start_date: '2026-10-05', post_assignment: 'General' })
    expect(p.mon_ns_count).toBe(1); expect(p.sun_ns_count).toBe(1)
    expect(p.mon_ds_count).toBe(0); expect(p.sun_ds_count).toBe(0)
    expect(p.remarks).toMatch(/store-shifts data-quality/)
  })
  // Catches (#2404 R2-F1): the saved-count prefill dropping DS/NS counts (1 guard on the shift), which lowers the required headcount once filed.
  it('ds/ns params carry the saved counts on every weekday; invalid or all-zero pairs fall back to 1 guard on the shift', () => {
    const p = buildDqPrefill({ shift: 'day', req: 'increase', ds: '2', ns: '2' })!
    for (const d of ['mon', 'wed', 'sun']) { expect(p[`${d}_ds_count` as 'mon_ds_count']).toBe(2); expect(p[`${d}_ns_count` as 'mon_ns_count']).toBe(2) }
    const n = buildDqPrefill({ shift: 'night', req: 'increase', ds: '0', ns: '3' })!
    expect(n.tue_ds_count).toBe(0); expect(n.tue_ns_count).toBe(3)
    for (const bad of [{ ds: '2' }, { ds: '-1', ns: '2' }, { ds: '2', ns: 'x' }, { ds: '0', ns: '0' }]) {
      const f = buildDqPrefill({ shift: 'day', req: 'increase', ...bad })!
      expect([f.mon_ds_count, f.mon_ns_count], JSON.stringify(bad)).toEqual([1, 0])
    }
  })
  // Catches (#2404 R3-B1): a saved count of 100+ (the form and the integer columns accept it) prefilling as 1 guard instead of the saved count.
  it('saved counts above 99 carry through', () => {
    const p = buildDqPrefill({ shift: 'day', req: 'increase', ds: '100', ns: '1' })!
    expect([p.mon_ds_count, p.mon_ns_count]).toEqual([100, 1])
  })
  it('day decrease', () => {
    const p = buildDqPrefill({ shift: 'day', req: 'decrease', start: '2026-10-05' })!
    expect(p.request_type).toBe('decrease'); expect(p.tue_ds_count).toBe(1); expect(p.hours_per_day).toBeUndefined()
  })
  it('omitted start → no start_date prefill (the form default applies); other fields still set', () => {
    const p = buildDqPrefill({ shift: 'night', req: 'increase', hours: '12' })!
    expect(p.start_date).toBeUndefined()
    expect('start_date' in p).toBe(false)
    expect(p).toMatchObject({ shift: 'night', request_type: 'increase', hours_per_day: 12 })
  })
  it('garbage → undefined or field dropped, never throws', () => {
    expect(buildDqPrefill({ shift: 'evening', req: 'increase' })).toBeUndefined()
    expect(buildDqPrefill({ shift: 'day', req: 'delete' })).toBeUndefined()
    expect(buildDqPrefill({ shift: 'day', req: 'increase', hours: '99' })!.hours_per_day).toBeUndefined()
    expect(buildDqPrefill({ shift: 'day', req: 'increase', hours: '1e3' })!.hours_per_day).toBeUndefined()
    expect(buildDqPrefill({ shift: 'day', req: 'increase', start: '2026-13-45x' })!.start_date).toBeUndefined()
  })
  it('regex-valid but impossible calendar dates are dropped', () => {
    for (const start of ['2026-02-31', '2026-04-31', '2026-02-29', '2026-06-31']) {
      expect(buildDqPrefill({ shift: 'day', req: 'increase', start })!.start_date, start).toBeUndefined()
    }
  })
  it('real edge dates are kept (leap day, month ends)', () => {
    for (const start of ['2028-02-29', '2026-02-28', '2026-12-31', '2026-01-01']) {
      expect(buildDqPrefill({ shift: 'day', req: 'increase', start })!.start_date, start).toBe(start)
    }
  })
  it('hours boundaries: 0 and 25 dropped, 1 and 24 kept', () => {
    expect(buildDqPrefill({ shift: 'day', req: 'increase', hours: '0' })!.hours_per_day).toBeUndefined()
    expect(buildDqPrefill({ shift: 'day', req: 'increase', hours: '25' })!.hours_per_day).toBeUndefined()
    expect(buildDqPrefill({ shift: 'day', req: 'increase', hours: '1' })!.hours_per_day).toBe(1)
    expect(buildDqPrefill({ shift: 'day', req: 'increase', hours: '24' })!.hours_per_day).toBe(24)
  })
  it('fractional hours: 10.5 kept; 0.5 and 24.5 dropped (outside 1–24); malformed decimals dropped', () => {
    const h = (hours: string) => buildDqPrefill({ shift: 'day', req: 'increase', hours })!.hours_per_day
    expect(h('10.5')).toBe(10.5)
    expect(h('1.25')).toBe(1.25)
    expect(h('24')).toBe(24)
    expect(h('0.5')).toBeUndefined()
    expect(h('24.5')).toBeUndefined()
    expect(h('10.')).toBeUndefined()
    expect(h('.5')).toBeUndefined()
    expect(h('10.123')).toBeUndefined()
  })
  it('hostile / missing params never throw', () => {
    expect(buildDqPrefill({})).toBeUndefined()
    expect(buildDqPrefill({ shift: '__proto__', req: 'constructor' })).toBeUndefined()
    expect(() => buildDqPrefill({ shift: 'day', req: 'increase', hours: '<script>', start: "'; drop table" })).not.toThrow()
  })
})

describe('store-shifts next path', () => {
  it('survives sanitizeNextPath (the new-IDOF page and createIdof both re-validate it)', () => {
    const p = '/dashboard/reports/securityassistant/mcdonalds/store-shifts'
    expect(sanitizeNextPath(p)).toBe(p)
  })
})
