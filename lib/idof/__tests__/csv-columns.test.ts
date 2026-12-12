// lib/idof/__tests__/csv-columns.test.ts
import { describe, it, expect } from 'vitest'
import { HISTORY_CSV_COLUMNS, YEARLY_CSV_COLUMNS } from '../csv-columns'
import { toCsv } from '@/lib/csv'
import type { IdofHistoryRow } from '../history-row'

describe('csv columns', () => {
  it('history columns render a row through the canonical toCsv', () => {
    const row = {
      entryId: 'e1', detachmentId: 'd1', editHref: '/x', site: 'Ayala', client: 'McDo',
      requestType: 'increase', postType: 'permanent', heads: 3, hoursPerDay: 12,
      startDate: '2024-03-04', displayEndDate: null, year: 2024, idofNumber: 'CN1',
      idofType: 'viber', remarks: 'ok', reportedBy: 'SO', receivedBy: 'Adm',
      accountingInformedAt: '2024-03-03', accountingInformedBy: 'Maria Santos', accountingConfirmedAt: '2024-03-05', accountingConfirmedByName: 'Ana Reyes',
      source: 'App' as const, isHistorical: false, flagged: false, flagReason: null, missingPaperTrail: false,
      fromAugmentationReport: false,
    } satisfies IdofHistoryRow
    const csv = toCsv(HISTORY_CSV_COLUMNS, [row])
    expect(csv.split('\n')[0]).toContain('Site')
    expect(csv).toContain('Ayala')
    expect(csv).toContain('McDo')
  })
  it('history columns name the two accounting steps distinctly', () => {
    const headers = HISTORY_CSV_COLUMNS.map((c) => c.header)
    expect(headers).toEqual(expect.arrayContaining(['Sent to Accounting', 'Accounting acknowledged']))
  })
  it('"Sent to Accounting by" sits right after "Sent to Accounting" and maps the stamped name (blank when unknown)', () => {
    const headers = HISTORY_CSV_COLUMNS.map((c) => c.header)
    expect(headers[headers.indexOf('Sent to Accounting') + 1]).toBe('Sent to Accounting by')
    const col = HISTORY_CSV_COLUMNS.find((c) => c.header === 'Sent to Accounting by')!
    const base = { accountingInformedAt: '2024-03-03' } as IdofHistoryRow
    expect(col.accessor({ ...base, accountingInformedBy: 'Maria Santos' })).toBe('Maria Santos')
    expect(col.accessor({ ...base, accountingInformedBy: null })).toBe('')
  })
  it('"Acknowledged by" sits right after "Accounting acknowledged" and maps the typed name (blank when not recorded)', () => {
    const headers = HISTORY_CSV_COLUMNS.map((c) => c.header)
    expect(headers[headers.indexOf('Accounting acknowledged') + 1]).toBe('Acknowledged by')
    const col = HISTORY_CSV_COLUMNS.find((c) => c.header === 'Acknowledged by')!
    const base = { accountingConfirmedAt: '2024-03-05' } as IdofHistoryRow
    expect(col.accessor({ ...base, accountingConfirmedByName: 'Ana Reyes' })).toBe('Ana Reyes')
    expect(col.accessor({ ...base, accountingConfirmedByName: null })).toBe('')
  })
  it('yearly columns expose site/heads/date/direction headers', () => {
    const headers = YEARLY_CSV_COLUMNS.map((c) => c.header)
    expect(headers).toEqual(expect.arrayContaining(['Direction', 'Site', 'Client', 'Guard heads', 'Date']))
  })
})
