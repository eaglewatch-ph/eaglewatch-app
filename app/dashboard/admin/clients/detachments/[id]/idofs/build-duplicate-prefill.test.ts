// Duplicate is an UNSAVED prefilled create form (replaces the old duplicateIdof insert-then-edit action and its tests).
import { describe, it, expect } from 'vitest'
import { buildDuplicatePrefill } from './build-duplicate-prefill'

const source = {
  id: 'i1', created_at: '2026-01-01T00:00:00Z', created_by: 'u1', updated_at: '2026-01-02T00:00:00Z', detachment_id: 'd1',
  augmentation_report_id: null, flag_missing_data_reason: 'missing x', post_assignment: 'Main Gate', request_type: 'increase', post_type: 'temporary',
  start_date: '2026-09-01', end_date: '2026-10-01', request_date: '2026-08-30', mon_ds_count: 2, idof_number: 'A-1', remarks: 'r',
  accounting_informed_at: '2026-09-02T00:00:00Z', accounting_informed_by: 'u2', accounting_confirmed_at: '2026-09-03', accounting_confirmed_by_name: 'Acct',
  auto_close_when_ended: false, auto_close_answered_by: 'u3', auto_close_answered_at: '2026-09-04T00:00:00Z', import_source: 'sheet', synthetic_end_date: true,
}

describe('buildDuplicatePrefill', () => {
  it('keeps the headcount, dates and paperwork and sets request_date to today', () => {
    const p = buildDuplicatePrefill(source, '2026-11-13') as Record<string, unknown>
    expect(p).toMatchObject({ post_assignment: 'Main Gate', post_type: 'temporary', start_date: '2026-09-01', end_date: '2026-10-01', mon_ds_count: 2, idof_number: 'A-1', remarks: 'r', request_date: '2026-11-13' })
  })

  it('drops identity, report ownership, the flag, the Accounting state and ALL answer / attribution columns even when the source was answered', () => {
    const p = buildDuplicatePrefill(source, '2026-11-13') as Record<string, unknown>
    for (const k of ['id', 'created_at', 'created_by', 'updated_at', 'detachment_id', 'augmentation_report_id', 'flag_missing_data_reason',
      'accounting_informed_at', 'accounting_informed_by', 'accounting_confirmed_at', 'accounting_confirmed_by_name',
      'auto_close_when_ended', 'auto_close_answered_by', 'auto_close_answered_at', 'import_source', 'synthetic_end_date']) {
      expect(p, k).not.toHaveProperty(k)
    }
  })

  it('refuses a report-owned source', () => {
    expect(buildDuplicatePrefill({ ...source, augmentation_report_id: 'r1' }, '2026-11-13')).toBeNull()
  })

  it('does not mutate the source row', () => {
    const copy = { ...source }
    buildDuplicatePrefill(copy, '2026-11-13')
    expect(copy).toEqual(source)
  })
})
