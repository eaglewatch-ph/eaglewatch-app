import { describe, it, expect } from 'vitest'
import {
  buildDdoDashboardRows, filterDdoRows, sortDdoRows, summarizeDdoCounts,
  type DdoDetInput, type DdoRecInput,
} from '@/lib/ddo/dashboard'

const dets: DdoDetInput[] = [
  { id: 'd1', name: 'Alpha', client: 'ACME', area: 'NCR', email: 'a@x.ph', emailPaused: false, detachmentPaused: null, autoEmailEnabled: false, emailDay: 1 },
  { id: 'd2', name: 'Bravo', client: 'ACME', area: 'Luzon', email: null, emailPaused: false, detachmentPaused: null, autoEmailEnabled: false, emailDay: 1 },
  { id: 'd3', name: 'Charlie', client: 'Globex', area: 'NCR', email: null, emailPaused: false, detachmentPaused: null, autoEmailEnabled: false, emailDay: 1 },
]
// d1 has a current DDO; d2 has only an old (non-covering) DDO; d3 never filed.
const recs: DdoRecInput[] = [
  { id: 'r1', detachment_id: 'd1', ddo_no: '2026-06-01-1', period_start: '2026-06-01', period_end: '2026-06-30', period_label: 'June', issued_date: '2026-06-01', voided_at: null, last_emailed_at: null, last_emailed_to: null, last_email_status: null },
  { id: 'r2', detachment_id: 'd2', ddo_no: '2026-05-01-1', period_start: '2026-05-01', period_end: '2026-05-31', period_label: 'May', issued_date: '2026-05-01', voided_at: null, last_emailed_at: null, last_emailed_to: null, last_email_status: null },
  { id: 'r3', detachment_id: 'd1', ddo_no: '2026-05-01-2', period_start: '2026-05-01', period_end: '2026-05-31', period_label: 'May', issued_date: '2026-05-01', voided_at: null, last_emailed_at: null, last_emailed_to: null, last_email_status: null },
]

describe('buildDdoDashboardRows', () => {
  const rows = buildDdoDashboardRows(dets, recs, '2026-06-25', 7)
  it('d1 is current with the covering DDO id + latest-by-issued lastDdo', () => {
    const r = rows.find((x) => x.detachmentId === 'd1')!
    expect(r.status).toBe('current')
    expect(r.hasCurrentDdo).toBe(true)
    expect(r.currentDdoId).toBe('r1')
    expect(r.currentDdoNo).toBe('2026-06-01-1')
    expect(r.lastDdo?.ddoNo).toBe('2026-06-01-1') // 06-01 newer than 05-01
  })
  it('d2 has no current DDO past grace → overdue, lastDdo = its old May DDO', () => {
    const r = rows.find((x) => x.detachmentId === 'd2')!
    expect(r.status).toBe('overdue')
    expect(r.currentDdoId).toBeNull()
    expect(r.lastDdo?.periodLabel).toBe('May')
  })
  it('d3 never filed → overdue, lastDdo null', () => {
    const r = rows.find((x) => x.detachmentId === 'd3')!
    expect(r.status).toBe('overdue')
    expect(r.lastDdo).toBeNull()
  })
  it('ignores voided DDOs', () => {
    const voided: DdoRecInput[] = [{ ...recs[0], voided_at: '2026-06-02T00:00:00Z' }]
    const r = buildDdoDashboardRows([dets[0]], voided, '2026-06-25', 7)[0]
    expect(r.hasCurrentDdo).toBe(false)
    expect(r.lastDdo).toBeNull()
  })
  it('early-month missing site is due, not overdue', () => {
    const r = buildDdoDashboardRows([dets[2]], [], '2026-06-03', 7)[0]
    expect(r.status).toBe('due')
  })

  it('carries the CURRENT DDO email stamp onto the row (not the latest)', () => {
    const dets2: DdoDetInput[] = [
      { id: 'e1', name: 'Echo', client: 'ACME', area: 'NCR', email: 'e@x.ph', emailPaused: false, detachmentPaused: null, autoEmailEnabled: false, emailDay: 1 },
    ]
    // current (June, covers 06-25) emailed & failed; an older May DDO was 'sent'.
    const recs2: DdoRecInput[] = [
      { id: 'cur', detachment_id: 'e1', ddo_no: '2026-06-01-1', period_start: '2026-06-01', period_end: '2026-06-30', period_label: 'June', issued_date: '2026-06-01', voided_at: null, last_emailed_at: '2026-06-02T01:00:00Z', last_emailed_to: ['e@x.ph'], last_email_status: 'failed' },
      { id: 'old', detachment_id: 'e1', ddo_no: '2026-05-01-1', period_start: '2026-05-01', period_end: '2026-05-31', period_label: 'May', issued_date: '2026-05-01', voided_at: null, last_emailed_at: '2026-05-02T01:00:00Z', last_emailed_to: ['e@x.ph'], last_email_status: 'sent' },
    ]
    const r = buildDdoDashboardRows(dets2, recs2, '2026-06-25', 7)[0]
    expect(r.currentDdoId).toBe('cur')
    expect(r.lastEmailStatus).toBe('failed')      // from the CURRENT DDO
    expect(r.lastEmailedTo).toEqual(['e@x.ph'])
    expect(r.lastEmailedAt).toBe('2026-06-02T01:00:00Z')
  })

  it('current DDO never emailed → null email stamp', () => {
    const dets2: DdoDetInput[] = [{ id: 'f1', name: 'Fox', client: 'ACME', area: null, email: 'f@x.ph', emailPaused: false, detachmentPaused: null, autoEmailEnabled: false, emailDay: 1 }]
    const recs2: DdoRecInput[] = [
      { id: 'c2', detachment_id: 'f1', ddo_no: '2026-06-01-1', period_start: '2026-06-01', period_end: '2026-06-30', period_label: 'June', issued_date: '2026-06-01', voided_at: null, last_emailed_at: null, last_emailed_to: null, last_email_status: null },
    ]
    const r = buildDdoDashboardRows(dets2, recs2, '2026-06-25', 7)[0]
    expect(r.lastEmailStatus).toBeNull()
    expect(r.lastEmailedAt).toBeNull()
  })
})

describe('filterDdoRows / sortDdoRows / summarizeDdoCounts', () => {
  const rows = buildDdoDashboardRows(dets, recs, '2026-06-25', 7)
  it('filters by status', () => {
    expect(filterDdoRows(rows, { status: 'current' }).map((r) => r.detachmentId)).toEqual(['d1'])
  })
  it('filters by client and free-text q', () => {
    expect(filterDdoRows(rows, { client: 'Globex' }).map((r) => r.detachmentId)).toEqual(['d3'])
    expect(filterDdoRows(rows, { q: 'brav' }).map((r) => r.detachmentId)).toEqual(['d2'])
  })
  it('sorts overdue→due→current then name', () => {
    expect(sortDdoRows(rows).map((r) => r.status)).toEqual(['overdue', 'overdue', 'current'])
  })
  it('summary counts', () => {
    expect(summarizeDdoCounts(rows)).toEqual({ current: 1, due: 0, overdue: 2, total: 3 })
  })
})

describe('buildDdoDashboardRows — regenRequested flag', () => {
  it('defaults to false when no set is passed', () => {
    const rows = buildDdoDashboardRows(dets, recs, '2026-06-25', 7)
    expect(rows.every((r) => r.regenRequested === false)).toBe(true)
  })
  it('marks only detachments present in the regen set', () => {
    const rows = buildDdoDashboardRows(dets, recs, '2026-06-25', 7, new Set(['d2']))
    expect(rows.find((r) => r.detachmentId === 'd2')!.regenRequested).toBe(true)
    expect(rows.find((r) => r.detachmentId === 'd1')!.regenRequested).toBe(false)
  })
})
