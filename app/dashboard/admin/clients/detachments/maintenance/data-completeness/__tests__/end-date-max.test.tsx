import { describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

// A termination date can't be after today (PHT): both editors cap the date picker at the
// server-provided today — and ONLY for the termination date, not for other date fields.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../actions', () => ({
  parseDetachmentImportAction: vi.fn(),
  importDetachmentFields: vi.fn(),
  patchDetachmentFields: vi.fn(),
  bulkPatchDetachmentFields: vi.fn(),
  sendTestIncidentEmail: vi.fn(),
  confirmDtrFilingStart: vi.fn(),
}))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-07' }))
vi.mock('../../geocode-actions', () => ({ setDetachmentCoordinates: vi.fn() }))
vi.mock('../../map/CoordinatePickerMini.dynamic', () => ({ CoordinatePickerMiniDynamic: () => null }))
vi.mock('../StoresRemediationClient', () => ({ default: () => null }))
vi.mock('../FieldHistoryPopover', () => ({ FieldHistoryPopover: () => null }))

import RemediationClient from '../RemediationClient'
import type { RemediationRow } from '@/lib/detachments/remediation'

const terminated = {
  id: 't1', name: 'Site t1', status: 'terminated', client_id: null, client_email_recipients: [],
  contact_number: null, email: null, primary_contact: null, start_date: '2026-01-01', end_date: null,
  address_1: null, latitude: null, longitude: null, dtr_filing_start_date: null, dtr_filing_start_source: null,
  hasIdof: false, incidentCount: 0,
} as RemediationRow
const active = { ...terminated, id: 'a1', name: 'Site a1', status: 'operational' } as RemediationRow

const ui = (initialTab: 'end_date' | 'dtr_filing_start_date') => (
  <RemediationClient
    clientNames={{}} initialTab={initialTab} storeRows={[]}
    activeRows={[active]} terminatedRows={[terminated]}
  />
)

const dateInputs = () => Array.from(document.querySelectorAll<HTMLInputElement>('input[type="date"]'))

describe('RemediationClient — termination date picker', () => {
  it('inline editor: end_date is capped at today', () => {
    render(ui('end_date'))
    const inputs = dateInputs()
    expect(inputs.length).toBeGreaterThan(0)
    for (const i of inputs) expect(i.max).toBe('2026-10-07')
  })

  it('bulk dialog: end_date is capped at today', () => {
    render(ui('end_date'))
    fireEvent.click(screen.getByLabelText('Select Site t1'))
    fireEvent.click(screen.getByRole('button', { name: /Set Termination date for 1 selected/ }))
    const dialogInput = screen.getByRole('dialog').querySelector<HTMLInputElement>('input[type="date"]')
    expect(dialogInput?.max).toBe('2026-10-07')
  })

  it('other date fields are not capped', () => {
    render(ui('dtr_filing_start_date'))
    const inputs = dateInputs()
    expect(inputs.length).toBeGreaterThan(0)
    for (const i of inputs) expect(i.max).toBe('')
  })
})
