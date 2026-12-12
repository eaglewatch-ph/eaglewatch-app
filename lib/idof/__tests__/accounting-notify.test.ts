import { describe, it, expect } from 'vitest'
import { idofCountsChanged } from '../accounting-notify'
import type { IdofEntryLike } from '../history-row'

function entry(over: Partial<IdofEntryLike>): IdofEntryLike {
  const zeros = {
    mon_ds_count: 0, tue_ds_count: 0, wed_ds_count: 0, thu_ds_count: 0, fri_ds_count: 0, sat_ds_count: 0, sun_ds_count: 0,
    mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0, sun_ns_count: 0,
  }
  return {
    id: 'i1', detachment_id: 'd1', request_type: 'increase', post_type: 'permanent',
    start_date: '2026-01-01', end_date: null, hours_per_day: 12, idof_number: null, idof_type: null,
    remarks: null, flag_missing_data_reason: null, reported_by: null, reported_by_employee_id: null,
    reported_date: null, received_by: null, received_date: null, accounting_informed_at: null,
    accounting_confirmed_at: null, import_source: null, import_row_ref: null, synthetic_end_date: false,
    ...zeros, ...over,
  }
}

describe('idofCountsChanged', () => {
  it('true when a DOW count differs', () => {
    expect(idofCountsChanged(entry({ mon_ds_count: 2 }), entry({ mon_ds_count: 3 }))).toBe(true)
  })
  it('true when hours_per_day differs', () => {
    expect(idofCountsChanged(entry({ hours_per_day: 12 }), entry({ hours_per_day: 8 }))).toBe(true)
  })
  it('false when counts + hours are identical (paper-trail-only edit)', () => {
    expect(idofCountsChanged(entry({ received_by: 'A' }), entry({ received_by: 'B' }))).toBe(false)
  })
})
