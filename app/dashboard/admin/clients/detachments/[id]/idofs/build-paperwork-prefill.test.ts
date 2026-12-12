import { describe, expect, it } from 'vitest'
import type { IdofEntry } from '@/types/master-lists'
import { buildPaperworkPrefill } from './build-paperwork-prefill'

const FULL = {
  id: 'e1', detachment_id: 'd1', created_at: '2026-10-01T00:00:00Z', created_by: 'u1',
  post_assignment: 'Main Gate', request_type: 'increase', shift: 'night', post_type: 'temporary',
  request_date: '2026-09-28', start_date: '2026-10-01', end_date: '2026-10-31', hours_per_day: 12,
  idof_number: 'IDOF-2026-0042', idof_type: 'regular',
  mon_count: 2, tue_count: 2, wed_count: 2, thu_count: 2, fri_count: 2, sat_count: 2, sun_count: 2,
  mon_ds_count: 3, tue_ds_count: 3, wed_ds_count: 3, thu_ds_count: 3, fri_ds_count: 3, sat_ds_count: 3, sun_ds_count: 3,
  mon_ns_count: 4, tue_ns_count: 4, wed_ns_count: 4, thu_ns_count: 4, fri_ns_count: 4, sat_ns_count: 4, sun_ns_count: 4,
  remarks: 'Per client memo', attachment_url: 'https://example.test/legacy.pdf',
  photo_urls: ['https://example.test/a.jpg', 'https://example.test/b.jpg'],
  flag_missing_data_reason: 'x',
  reported_by: 'Juan Dela Cruz', reported_by_employee_id: 'emp-1', reported_date: '2026-09-29',
  received_by: 'Maria Santos', received_date: '2026-09-30',
  accounting_informed_at: '2026-10-02', accounting_confirmed_at: '2026-10-03', accounting_confirmed_by_name: 'Ana Reyes',
  import_source: 'csv', import_row_ref: 'r1', import_run_id: 'run1', synthetic_end_date: true,
  augmentation_report_id: 'rep-1',
} as unknown as IdofEntry

describe('buildPaperworkPrefill', () => {
  it('copies exactly the paperwork fields', () => {
    expect(buildPaperworkPrefill(FULL)).toEqual({
      request_date: '2026-09-28',
      idof_number: 'IDOF-2026-0042',
      idof_type: 'regular',
      reported_by: 'Juan Dela Cruz',
      reported_by_employee_id: 'emp-1',
      reported_date: '2026-09-29',
      received_by: 'Maria Santos',
      received_date: '2026-09-30',
      remarks: 'Per client memo',
      photo_urls: ['https://example.test/a.jpg', 'https://example.test/b.jpg'],
    })
  })

  it('leaves out post, shift, counts, dates, post type and row identity', () => {
    const out = buildPaperworkPrefill(FULL) as Record<string, unknown>
    const absent = [
      'id', 'detachment_id', 'post_assignment', 'shift', 'post_type', 'request_type', 'start_date', 'end_date',
      'hours_per_day', 'attachment_url', 'created_at', 'created_by', 'flag_missing_data_reason',
      'import_source', 'import_row_ref', 'import_run_id', 'synthetic_end_date', 'augmentation_report_id',
      // Every saved line gets its own accounting notice and Accounting confirms each line separately.
      'accounting_informed_at', 'accounting_confirmed_at', 'accounting_confirmed_by_name',
    ]
    for (const k of absent) expect(out, k).not.toHaveProperty(k)
    for (const k of Object.keys(out)) expect(k).not.toMatch(/_count$/)
  })

  it('maps missing values to null / an empty photo list and does not share the photo array', () => {
    const out = buildPaperworkPrefill({})
    expect(out.idof_number).toBeNull()
    expect(out.reported_by_employee_id).toBeNull()
    expect(out.photo_urls).toEqual([])
    expect(buildPaperworkPrefill(FULL).photo_urls).not.toBe(FULL.photo_urls)
  })
})
