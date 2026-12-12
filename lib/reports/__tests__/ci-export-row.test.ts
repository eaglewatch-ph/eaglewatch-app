import { describe, it, expect } from 'vitest'
import { CI_EXPORT_HEADERS, toCiExportRow } from '@/lib/reports/ci-export-row'

const sample = {
  id: '1', incident_ref: 'CI-2026-001', incident_date: '2026-06-22T10:00:00Z',
  status: 'email_sent', risk_category: 'High', incident_type: 'Theft', time_spent_mins: 45,
  who_text: 'A', what_text: 'B', when_text: 'C', where_text: 'D', why_text: 'E', how_text: 'F',
  detachments: { name: 'Ayala North' }, security_assistants: { full_name: 'Juan Cruz' },
}

describe('toCiExportRow', () => {
  it('maps in header order with PHT date formatting', () => {
    const row = toCiExportRow(sample as never, (v) => `PHT(${v})`)
    expect(row[0]).toBe('CI-2026-001')
    expect(row[CI_EXPORT_HEADERS.indexOf('Detachment')]).toBe('Ayala North')
    expect(row[CI_EXPORT_HEADERS.indexOf('Security Assistant')]).toBe('Juan Cruz')
    expect(row[CI_EXPORT_HEADERS.indexOf('Status')]).toBe('email_sent')
    expect(row[CI_EXPORT_HEADERS.indexOf('Date of Incident')]).toBe('PHT(2026-06-22T10:00:00Z)')
    expect(row[CI_EXPORT_HEADERS.indexOf('Time Spent (mins)')]).toBe('45')
  })

  it('renders nulls as empty strings', () => {
    const row = toCiExportRow({ ...sample, detachments: null, who_text: null, time_spent_mins: null } as never, (v) => v ?? '')
    expect(row[CI_EXPORT_HEADERS.indexOf('Detachment')]).toBe('')
    expect(row[CI_EXPORT_HEADERS.indexOf('Time Spent (mins)')]).toBe('')
  })

  it('renders a missing time_spent_mins field as an empty string', () => {
    const { time_spent_mins: _omit, ...rest } = sample
    const row = toCiExportRow(rest as never, (v) => v ?? '')
    expect(row[CI_EXPORT_HEADERS.indexOf('Time Spent (mins)')]).toBe('')
  })
})
