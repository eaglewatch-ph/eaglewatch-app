// lib/idof/__tests__/history-row.test.ts
import { describe, it, expect } from 'vitest'
import {
  toCountGrid, entryHeadcount, toneForRequestType, sourceLabel,
  isMissingPaperTrail, mapEntryToHistoryRow, type IdofEntryLike,
} from '../history-row'

const base: IdofEntryLike = {
  id: 'e1', detachment_id: 'd1', request_type: 'increase', post_type: 'permanent',
  start_date: '2024-03-04', end_date: null, hours_per_day: 12,
  idof_number: 'CN-1', idof_type: 'viber', remarks: null,
  flag_missing_data_reason: null,
  reported_by: 'SO Tumanek', reported_by_employee_id: null, reported_date: '2024-03-01',
  received_by: 'Admin', received_date: '2024-03-02',
  accounting_informed_at: '2024-03-03', accounting_confirmed_at: '2024-03-05',
  import_source: null, import_row_ref: null, synthetic_end_date: false,
  mon_ds_count: 2, tue_ds_count: 2, wed_ds_count: 2, thu_ds_count: 2, fri_ds_count: 2, sat_ds_count: 2, sun_ds_count: 2,
  mon_ns_count: 1, tue_ns_count: 1, wed_ns_count: 1, thu_ns_count: 1, fri_ns_count: 1, sat_ns_count: 1, sun_ns_count: 1,
  detachment: { id: 'd1', name: 'McDo Ayala', client_id: 'c1', clients: { id: 'c1', name: 'McDonald’s' } },
}

describe('entryHeadcount', () => {
  it('is the max over DOW of ds+ns', () => {
    expect(entryHeadcount(toCountGrid(base))).toBe(3) // 2 ds + 1 ns
  })
  it('handles a single-day night decrease', () => {
    const grid = toCountGrid({ ...base,
      mon_ds_count: 0, tue_ds_count: 0, wed_ds_count: 0, thu_ds_count: 0, fri_ds_count: 0, sat_ds_count: 0, sun_ds_count: 0,
      mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0, sun_ns_count: 4 })
    expect(entryHeadcount(grid)).toBe(4)
  })
})

describe('toneForRequestType', () => {
  it('increase → green, decrease → red', () => {
    expect(toneForRequestType('increase')).toContain('green')
    expect(toneForRequestType('decrease')).toContain('red')
  })
})

describe('sourceLabel', () => {
  it('null → App', () => expect(sourceLabel(null)).toBe('App'))
  it('idof_sheet → Sheet backfill', () => expect(sourceLabel('idof_sheet')).toBe('Sheet backfill'))
  it('idof_sheet_enriched → Sheet enriched', () => expect(sourceLabel('idof_sheet_enriched')).toBe('Sheet enriched'))
})

describe('isMissingPaperTrail', () => {
  it('false when reported_by, received_by, accounting_confirmed_at all present', () => {
    expect(isMissingPaperTrail(base)).toBe(false)
  })
  it('true when accounting not confirmed', () => {
    expect(isMissingPaperTrail({ ...base, accounting_confirmed_at: null })).toBe(true)
  })
  it('true when reported_by missing', () => {
    expect(isMissingPaperTrail({ ...base, reported_by: null })).toBe(true)
  })
})

describe('mapEntryToHistoryRow', () => {
  it('builds a plain row with the canonical deep link and derived flags', () => {
    const r = mapEntryToHistoryRow(base)
    expect(r.entryId).toBe('e1')
    expect(r.editHref).toBe('/dashboard/admin/clients/detachments/d1/idofs/e1')
    expect(r.site).toBe('McDo Ayala')
    expect(r.client).toBe('McDonald’s')
    expect(r.heads).toBe(3)
    expect(r.year).toBe(2024)
    expect(r.isHistorical).toBe(false)
    expect(r.flagged).toBe(false)
    expect(r.missingPaperTrail).toBe(false)
    expect(typeof r.editHref).toBe('string')
  })
  it('marks historical + hides synthetic end date', () => {
    const r = mapEntryToHistoryRow({ ...base, import_source: 'idof_sheet', synthetic_end_date: true, end_date: '2023-12-31' })
    expect(r.isHistorical).toBe(true)
    expect(r.displayEndDate).toBeNull()
  })
  it('shows a real sheet end date', () => {
    const r = mapEntryToHistoryRow({ ...base, import_source: 'idof_sheet', synthetic_end_date: false, end_date: '2023-06-30' })
    expect(r.displayEndDate).toBe('2023-06-30')
  })
})

describe('mapEntryToHistoryRow - who at Accounting acknowledged it', () => {
  it('maps the typed name, trimmed', () => {
    expect(mapEntryToHistoryRow({ ...base, accounting_confirmed_by_name: '  Ana Reyes ' }).accountingConfirmedByName).toBe('Ana Reyes')
  })
  it('is null when not recorded (null, blank or absent)', () => {
    expect(mapEntryToHistoryRow({ ...base, accounting_confirmed_by_name: null }).accountingConfirmedByName).toBeNull()
    expect(mapEntryToHistoryRow({ ...base, accounting_confirmed_by_name: '  ' }).accountingConfirmedByName).toBeNull()
    expect(mapEntryToHistoryRow(base).accountingConfirmedByName).toBeNull()
  })
})

describe('mapEntryToHistoryRow - who sent it to Accounting', () => {
  it('maps the embedded profile name', () => {
    const row = mapEntryToHistoryRow({ ...base, accounting_informed_by: 'u1', informed_by_profile: { full_name: 'Maria Santos' } })
    expect(row.accountingInformedBy).toBe('Maria Santos')
  })
  it('is null when the row has no actor (older rows, system stamps) or no embed', () => {
    expect(mapEntryToHistoryRow({ ...base, informed_by_profile: null }).accountingInformedBy).toBeNull()
    expect(mapEntryToHistoryRow(base).accountingInformedBy).toBeNull()
  })
})
