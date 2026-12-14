import { describe, it, expect } from 'vitest'
import { buildScanHistoryRows, type ScanRecord } from '../scan-history-rows'

const scan = (over: Partial<ScanRecord>): ScanRecord => ({
  id: 's1', document_id: 'doc-old', path: 'a/old.pdf', signed_by_name: 'Sample Signer', signed_at: '2027-01-05T00:00:00Z',
  sign_method: 'paper', source: 'admin', uploaded_at: '2027-01-06T01:00:00Z', ...over,
})

describe('buildScanHistoryRows', () => {
  // Failure caught: the signed copy of a sheet that was redone appears on no screen.
  it('flags a copy whose sheet was redone, with the date the sheet was redone, and never calls it current', () => {
    const rows = buildScanHistoryRows({
      scans: [scan({})],
      liveSheets: [{ id: 'doc-new', period_type: 'payroll', signed_pdf_path: null }],
      voidedSheets: [{ id: 'doc-old', period_type: 'payroll', voided_at: '2027-01-10T02:00:00Z' }],
      urlByPath: new Map([['a/old.pdf', 'https://example.test/old']]),
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ fromVoidedSheet: true, sheetVoidedAt: '2027-01-10T02:00:00Z', current: false, url: 'https://example.test/old' })
  })

  it('keeps live-sheet copies as before (current / replaced), newest upload first', () => {
    const rows = buildScanHistoryRows({
      scans: [
        scan({ id: 'a', document_id: 'doc-new', path: 'n/1.pdf', uploaded_at: '2027-01-11T00:00:00Z' }),
        scan({ id: 'b', document_id: 'doc-new', path: 'n/2.pdf', uploaded_at: '2027-01-12T00:00:00Z' }),
      ],
      liveSheets: [{ id: 'doc-new', period_type: 'beyond_12h', signed_pdf_path: 'n/2.pdf' }],
      voidedSheets: [],
      urlByPath: new Map(),
    })
    expect(rows.map((r) => [r.id, r.current, r.type, r.url, r.fromVoidedSheet])).toEqual([
      ['b', true, 'beyond_12h', null, undefined],
      ['a', false, 'beyond_12h', null, undefined],
    ])
  })
})
