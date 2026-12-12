import { describe, it, expect } from 'vitest'
import { hasAuthorizedPost } from './inspection-authorized'
import type { IdofEntry } from '@/types/master-lists'

function idof(partial: Partial<IdofEntry>): IdofEntry {
  return {
    id: 'x', detachment_id: 'd', start_date: '2026-01-01', end_date: null,
    request_type: 'increase', post_type: 'permanent',
    sun_ds_count: 0, mon_ds_count: 0, tue_ds_count: 0, wed_ds_count: 0, thu_ds_count: 0, fri_ds_count: 0, sat_ds_count: 0,
    sun_ns_count: 0, mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0,
    ...partial,
  } as unknown as IdofEntry
}
const everyDayNs = (n: number) => ({
  sun_ns_count: n, mon_ns_count: n, tue_ns_count: n, wed_ns_count: n, thu_ns_count: n, fri_ns_count: n, sat_ns_count: n,
})
const everyDayDs = (n: number) => ({
  sun_ds_count: n, mon_ds_count: n, tue_ds_count: n, wed_ds_count: n, thu_ds_count: n, fri_ds_count: n, sat_ds_count: n,
})
const today = '2026-06-01'
const store = (ds: number, ns: number, aug = 0) => ({ id: 'd', ds_count: ds, ns_count: ns, start_date: null, augment_count: aug })

describe('hasAuthorizedPost', () => {
  it('no IDOF: falls back to the static counts', () => {
    expect(hasAuthorizedPost(store(1, 0), [], today)).toBe(true)
    expect(hasAuthorizedPost(store(0, 0, 1), [], today)).toBe(true)
    expect(hasAuthorizedPost(store(0, 0, 0), [], today)).toBe(false)
  })
  it('IDOF live today: authorized even when the static counts are 0', () => {
    expect(hasAuthorizedPost(store(0, 0), [idof(everyDayNs(1))], today)).toBe(true)
  })
  it('IDOF that nets to 0 (decrease cancels the post): unguarded despite stale static counts', () => {
    const rows = [idof(everyDayNs(1)), idof({ request_type: 'decrease', ...everyDayNs(1) })]
    expect(hasAuthorizedPost(store(1, 1), rows, today)).toBe(false)
  })
  it('IDOF with no post on today\'s weekday (no Sunday post) is still authorized', () => {
    const sunday = '2026-06-07'
    const rows = [idof({ mon_ns_count: 1, tue_ns_count: 1, wed_ns_count: 1, thu_ns_count: 1, fri_ns_count: 1, sat_ns_count: 1 })]
    expect(hasAuthorizedPost(store(0, 0), rows, sunday)).toBe(true)
  })
  it('permanent +1 netted to 0 by a week-long temporary -1: unguarded (joint netting, not per post type)', () => {
    // 2026-06-01 is a Monday; the temporary reduction covers the whole Sun 05-31 .. Sat 06-06 week.
    const rows = [
      idof(everyDayNs(1)),
      idof({ post_type: 'temporary', request_type: 'decrease', start_date: '2026-05-31', end_date: '2026-06-06', ...everyDayNs(1) }),
    ]
    expect(hasAuthorizedPost(store(1, 1), rows, today)).toBe(false)
  })
  it('permanent +1 with a temporary -1 on only some days of the week stays authorized', () => {
    const rows = [
      idof(everyDayNs(1)),
      idof({ post_type: 'temporary', request_type: 'decrease', start_date: '2026-06-01', end_date: '2026-06-02', ...everyDayNs(1) }),
    ]
    expect(hasAuthorizedPost(store(0, 0), rows, today)).toBe(true)
  })
  it('static store with only a PAST approved augmentation: still authorized (temporary rows do not make it IDOF-sourced)', () => {
    const past = idof({ post_type: 'temporary', start_date: '2026-01-01', end_date: '2026-01-05', ...everyDayNs(1) })
    expect(hasAuthorizedPost(store(1, 0), [past], today)).toBe(true)
  })
  it('static store 1 with a week-long temporary -1: unguarded (saved count + live delta, clamped at 0)', () => {
    const red = idof({ post_type: 'temporary', request_type: 'decrease', start_date: '2026-05-31', end_date: '2026-06-06', ...everyDayDs(1) })
    expect(hasAuthorizedPost(store(1, 0), [red], today)).toBe(false)
  })
  it('IDOF that has ended: unguarded despite stale static counts (no resurrection)', () => {
    const rows = [idof({ end_date: '2026-03-01', ...everyDayNs(1) })]
    expect(hasAuthorizedPost(store(1, 1), rows, today)).toBe(false)
  })
})
