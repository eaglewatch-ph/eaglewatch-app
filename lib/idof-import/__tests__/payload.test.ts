import { describe, it, expect } from 'vitest'
import { buildEnrichUpdate, buildInsertPayload } from '../payload'
import type { BackfillItem, EnrichItem, LineItem } from '../types'

const item: LineItem = {
  rowRef: 'abc:1:night', line: 5, site: 'Site A', shift: 'night',
  requestType: 'decrease', postType: 'temporary', postAssignment: 'Gate 2',
  startDate: '2022-03-01', endDate: null, hoursPerDay: 10,
  counts: { mon: 1, tue: 1, wed: 1, thu: 1, fri: 1, sat: 0, sun: 0 },
  idofNumber: 'CN-9', idofType: 'form', remarks: 'r',
  reportedBy: 'SO X', reportedDate: '2022-02-25', receivedBy: 'AA', receivedDate: null,
  informed: true, flags: ['no Permanent/Temporary tick in sheet — defaulted to permanent'],
}
const backfill: BackfillItem = {
  item, detachmentId: 'd1', detachmentName: 'Site A',
  startDate: '2022-03-01', endDate: '2023-12-31', syntheticEndDate: true,
  flagReason: 'no Permanent/Temporary tick in sheet — defaulted to permanent',
}

describe('buildInsertPayload', () => {
  const p = buildInsertPayload(backfill, 'run-1', 'user-1')

  it('maps identity, provenance and paper trail', () => {
    expect(p).toMatchObject({
      detachment_id: 'd1', request_type: 'decrease', shift: 'night', post_type: 'temporary',
      post_assignment: 'Gate 2', start_date: '2022-03-01', end_date: '2023-12-31',
      synthetic_end_date: true, hours_per_day: 10,
      idof_number: 'CN-9', idof_type: 'form', remarks: 'r',
      request_date: '2022-02-25', reported_by: 'SO X', reported_date: '2022-02-25',
      received_by: 'AA', received_date: null,
      accounting_informed_at: '2022-02-25', // informed ✔, received null -> reported
      import_source: 'idof_sheet', import_row_ref: 'abc:1:night', import_run_id: 'run-1',
      flag_missing_data_reason: backfill.flagReason, created_by: 'user-1',
    })
  })

  it('fills night-side per-DOW counts, zeroes day side, mirrors legacy columns', () => {
    expect(p.mon_ns_count).toBe(1)
    expect(p.sat_ns_count).toBe(0)
    expect(p.mon_ds_count).toBe(0)
    expect(p.mon_count).toBe(1) // legacy mirrors the ACTIVE shift (IdofEntryForm behaviour)
    expect(p.sun_count).toBe(0)
  })
})

describe('buildEnrichUpdate', () => {
  it('is exactly the patch plus provenance stamps', () => {
    const e: EnrichItem = {
      item, entryId: 'e1', detachmentId: 'd1', detachmentName: 'Site A',
      patch: { reported_by: 'SO X', idof_number: 'CN-9' }, fields: ['reported_by', 'idof_number'],
    }
    expect(buildEnrichUpdate(e, 'run-1')).toEqual({
      reported_by: 'SO X', idof_number: 'CN-9',
      import_source: 'idof_sheet_enriched', import_row_ref: 'abc:1:night', import_run_id: 'run-1',
    })
  })
})
