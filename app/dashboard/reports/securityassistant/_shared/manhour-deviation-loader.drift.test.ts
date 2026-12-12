// Pure equivalence test: verifies that driftSummary called with permanent-increase
// IDOF rows (the same population the in-loader idofByDet map would hold after
// idofRowsForShift re-filters) produces the expected drift verdict.
//
// Why this proves in-loader computation is correct (Path 3a):
//   idofRowsForShift() in duty-utils.ts internally re-filters to
//   `request_type='increase' && post_type='permanent'` (lines 245-246), plus
//   date-effective filtering when `dateStr` is supplied. The loader's idofByDet
//   map is built from `.eq('post_type', 'permanent')` rows — wider (includes
//   decreases) but driftSummary({ date }) eliminates them via the same
//   idofRowsForShift re-filter, converging to the same result as
//   loadDetachmentDrift's narrower query.

import { describe, it, expect } from 'vitest'
import { driftSummary } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import type { IdofEntry } from '@/types/master-lists'

/** Minimal IdofEntry fixture — only the fields idofRowsForShift cares about. */
function idofRow(over: Partial<IdofEntry>): IdofEntry {
  return {
    id: 'i1',
    detachment_id: 'd1',
    post_assignment: 'Security Guard',
    request_type: 'increase',
    shift: 'day',
    post_type: 'permanent',
    request_date: null,
    start_date: '2020-01-01',
    end_date: null,
    hours_per_day: 12,
    idof_number: null,
    idof_type: null,
    mon_count: 1, tue_count: 1, wed_count: 1,
    thu_count: 1, fri_count: 1, sat_count: 1, sun_count: 1,
    // per-shift counts — contribute to DS
    mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1,
    thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1, sun_ds_count: 1,
    mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0,
    thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0, sun_ns_count: 0,
    remarks: null,
    attachment_url: null,
    photo_urls: [],
    created_at: '2020-01-01T00:00:00Z',
    created_by: null,
    flag_missing_data_reason: null,
    ...over,
  }
}

const DET_10H: Parameters<typeof driftSummary>[0] = {
  duty_ds_start: '06:00',
  duty_ds_end: '16:00',
  duty_ns_start: null,
  duty_ns_end: null,
  shift_cutoff_time: null,
}

const DET_12H: Parameters<typeof driftSummary>[0] = {
  duty_ds_start: '06:00',
  duty_ds_end: '18:00',
  duty_ns_start: null,
  duty_ns_end: null,
  shift_cutoff_time: null,
}

/** A permanent+increase IDOF row authorizing 12h/day on DS. */
const IDOF_12H = idofRow({ hours_per_day: 12 })

describe('driftSummary — in-loader equivalence (Path 3a)', () => {
  it('anyDrift=true when explicit 10h window disagrees with 12h IDOF', () => {
    // DET_10H has a 10h explicit DS window (06:00-16:00);
    // the IDOF authorizes 12h/day. They disagree → drift.
    const result = driftSummary(DET_10H, [IDOF_12H], { date: '2026-06-01' })
    expect(result.comparable).toBe(true)
    expect(result.anyDrift).toBe(true)
    expect(result.inSync).toBe(false)
  })

  it('anyDrift=false when explicit 12h window matches 12h IDOF', () => {
    // DET_12H has a 12h explicit DS window (06:00-18:00);
    // the IDOF authorizes 12h/day. They agree → in sync.
    const result = driftSummary(DET_12H, [IDOF_12H], { date: '2026-06-01' })
    expect(result.comparable).toBe(true)
    expect(result.anyDrift).toBe(false)
    expect(result.inSync).toBe(true)
  })

  it('decrease rows in the wider loader map are filtered out by idofRowsForShift', () => {
    // The loader's idofByDet includes decrease rows; driftSummary calls
    // idofRowsForShift which excludes request_type!='increase'.
    // Result: decrease-only IDOF → no contributing rates → not comparable.
    const decreaseOnly = idofRow({ request_type: 'decrease', hours_per_day: 12 })
    const result = driftSummary(DET_10H, [decreaseOnly], { date: '2026-06-01' })
    expect(result.comparable).toBe(false)
    expect(result.anyDrift).toBe(false)
  })

  it('date-expired IDOF rows are filtered out even when in the wider map', () => {
    // An IDOF with end_date before today is in the loader map (no date filter
    // on the loader query) but idofRowsForShift drops it with dateStr check.
    const expiredIdof = idofRow({ hours_per_day: 12, end_date: '2020-12-31' })
    const result = driftSummary(DET_10H, [expiredIdof], { date: '2026-06-01' })
    expect(result.comparable).toBe(false)
    expect(result.anyDrift).toBe(false)
  })
})
