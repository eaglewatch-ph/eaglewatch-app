import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

// RemediationClient seeds its local rows from props. router.refresh() delivers NEW prop arrays, so the
// table must adopt them (converge on server truth) — e.g. after an import whose response was lost
// once some rows had landed. Optimistic edits still show instantly in between.
const { parse, importRows, refresh } = vi.hoisted(() => ({ parse: vi.fn(), importRows: vi.fn(), refresh: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../actions', () => ({
  parseDetachmentImportAction: parse,
  importDetachmentFields: importRows,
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

const row = (id: string, over: Partial<RemediationRow> = {}): RemediationRow => ({
  id, name: `Site ${id}`, status: 'operational', client_id: null, client_email_recipients: [],
  contact_number: null, email: null, primary_contact: null, start_date: null, end_date: null,
  address_1: null, latitude: null, longitude: null, dtr_filing_start_date: null, dtr_filing_start_source: null,
  hasIdof: false, incidentCount: 0, ...over,
}) as RemediationRow

const R1 = row('d1'), R2 = row('d2'), R3 = row('d3')
const props = { clientNames: {}, initialTab: 'contact_number' as const, storeRows: [], terminatedRows: [] as RemediationRow[] }
const ui = (activeRows: RemediationRow[], terminatedRows = props.terminatedRows) => (
  <RemediationClient {...props} activeRows={activeRows} terminatedRows={terminatedRows} />
)

// the import dialog's rejection repaint probes /api/public/ping first: the server answers
beforeEach(() => { vi.resetAllMocks(); stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

// Rows of the remediation table only (an open import dialog lists the same names in its preview).
const inTable = (name: string) => within(screen.getByRole('table')).queryByText(name)

describe('RemediationClient — follows the server after a refresh', () => {
  it('rerender with new activeRows props: the visible rows follow the server', () => {
    const { rerender } = render(ui([R1, R2, R3]))
    expect(inTable('Site d1')).not.toBeNull()
    expect(inTable('Site d3')).not.toBeNull()
    // Server now has a contact number for d1 and d3 (another admin / a landed import).
    rerender(ui([{ ...R1, contact_number: '0917' }, R2, { ...R3, contact_number: '0918' }]))
    expect(inTable('Site d1')).toBeNull()
    expect(inTable('Site d3')).toBeNull()
    expect(inTable('Site d2')).not.toBeNull()
  })

  it('a new row appearing on the server shows up', () => {
    const { rerender } = render(ui([R1]))
    expect(inTable('Site d2')).toBeNull()
    rerender(ui([R1, R2]))
    expect(inTable('Site d2')).not.toBeNull()
  })

  it('new terminatedRows props are adopted too (terminated-scope tab)', () => {
    const T1 = row('t1', { status: 'terminated' }), T2 = row('t2', { status: 'terminated' })
    const noActive: RemediationRow[] = [] // stable identity: only terminatedRows changes
    const termProps = { ...props, initialTab: 'end_date' as const, activeRows: noActive }
    const { rerender } = render(<RemediationClient {...termProps} terminatedRows={[T1]} />)
    expect(inTable('Site t1')).not.toBeNull()
    expect(inTable('Site t2')).toBeNull()
    rerender(<RemediationClient {...termProps} terminatedRows={[{ ...T1, end_date: '2026-09-01' }, T2]} />)
    expect(inTable('Site t1')).toBeNull()
    expect(inTable('Site t2')).not.toBeNull()
  })

  it('re-rendering with the SAME prop arrays keeps an optimistic edit (no reset)', async () => {
    parse.mockResolvedValue({ ok: true, result: { matched: [{ id: 'd1', name: 'Site d1', patch: { contact_number: '0917' } }], unmatched: [], ambiguous: [], invalid: [] } })
    importRows.mockResolvedValue({ ok: true, applied: 1, failed: [] })
    const active = [R1, R2]
    const { rerender, container } = render(ui(active))
    fireEvent.click(screen.getByRole('button', { name: /Import/ }))
    const file = new File(['x'], 'r.csv', { type: 'text/csv' })
    Object.defineProperty(file, 'text', { value: async () => 'csv' })
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Apply 1 update' }))
    await screen.findByText('Applied 1 of 1 update successfully.')
    expect(inTable('Site d1')).toBeNull() // optimistic drop
    rerender(ui(active)) // same identity: nothing to adopt
    expect(inTable('Site d1')).toBeNull()
    void container
  })

  it('import rejected after rows landed: the refresh brings new props and the landed rows drop out', async () => {
    parse.mockResolvedValue({ ok: true, result: { matched: [
      { id: 'd1', name: 'Site d1', patch: { contact_number: '0917' } },
      { id: 'd2', name: 'Site d2', patch: { contact_number: '0918' } },
    ], unmatched: [], ambiguous: [], invalid: [] } })
    importRows.mockRejectedValue(new Error('socket hang up'))
    const { rerender } = render(ui([R1, R2, R3]))
    fireEvent.click(screen.getByRole('button', { name: /Import/ }))
    const file = new File(['x'], 'r.csv', { type: 'text/csv' })
    Object.defineProperty(file, 'text', { value: async () => 'csv' })
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Apply 2 updates' }))
    await screen.findByText(/Import failed — check your connection/)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    // No optimistic drop happened (unknown outcome): d1 and d2 are still listed...
    expect(inTable('Site d1')).not.toBeNull()
    // ...until the refresh delivers server truth: d1 had landed, d2 had not.
    rerender(ui([{ ...R1, contact_number: '0917' }, R2, R3]))
    expect(inTable('Site d1')).toBeNull()
    expect(inTable('Site d2')).not.toBeNull()
    expect(inTable('Site d3')).not.toBeNull()
  })
})
