import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

// "Sync licence from this record": visibility rules, the confirm wording (including the EARLIER-date warning), the
// frozen baseline sent to the action, and the failure paths (fixed text, one refresh).
vi.mock('@/components/cards/responsive-table', async () => (await import('@/__tests__/helpers/responsive-table-desktop')).desktopOnly())
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const syncLicenseFromRecord = vi.fn()
vi.mock('@/lib/employees/documents', () => ({
  deleteDocumentRecord: vi.fn(),
  getDocumentSignedUrl: vi.fn(),
  syncLicenseFromRecord: (...a: unknown[]) => syncLicenseFromRecord(...a),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/components/employees/DocumentRecordDialog', () => ({
  DocumentRecordDialog: ({ trigger }: { trigger: ReactNode }) => <>{trigger}</>,
}))
vi.mock('@/components/employees/BulkAttachDocumentsDialog', () => ({
  BulkAttachDocumentsDialog: ({ trigger }: { trigger: ReactNode }) => <>{trigger}</>,
}))

import DocumentsTabClient from '../DocumentsTabClient'

const types = [
  { id: 't1', key: 'passport', label: 'Passport', default_validity_months: null, requires_expiry: false, is_required: false, applies_to: 'all', reminder_days: [], sort_order: 1, is_active: true },
  { id: 't3', key: 'security_license', label: 'Security License', default_validity_months: null, requires_expiry: false, is_required: false, applies_to: 'all', reminder_days: [], sort_order: 2, is_active: true },
]
const rec = (id: string, typeId: string, num: string, expiry: string | null) => ({
  id, employee_id: 'e1', document_type_id: typeId, document_number: num, issue_date: null, expiry_date: expiry,
  file_path: null, file_name: null, file_size: null, mime_type: null, remarks: null,
})

const SYNC = 'Sync licence from this record'
function renderTab(o: { records?: any[]; licenseExpiry?: string | null; canEdit?: boolean } = {}) {
  const records = o.records ?? [rec('r3', 't3', 'L-333', '2029-03-01')]
  return render(
    <DocumentsTabClient
      employeeId="e1" today="2026-11-05" documentTypes={types as never} records={records} audit={[]}
      canEdit={o.canEdit ?? true}
      {...('licenseExpiry' in o ? { licenseExpiry: o.licenseExpiry } : { licenseExpiry: '2026-03-01' })}
    />,
  )
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing(); syncLicenseFromRecord.mockResolvedValue({ ok: true, data: { synced: true } }) })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('visibility', () => {
  it('shows the hint and the button when the Security License record differs from the known licence', () => {
    renderTab()
    expect(screen.getByText(/Licence on file:/)).toHaveTextContent('Licence on file: March 1, 2026')
    expect(screen.getByRole('button', { name: SYNC })).toBeInTheDocument()
  })

  it('a NULL licence on file reads "none" and still offers the sync', () => {
    renderTab({ licenseExpiry: null })
    expect(screen.getByText(/Licence on file: none/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: SYNC })).toBeInTheDocument()
  })

  it('hidden when the dates are equal', () => {
    renderTab({ licenseExpiry: '2029-03-01' })
    expect(screen.queryByText(/Licence on file/)).toBeNull()
    expect(screen.queryByRole('button', { name: SYNC })).toBeNull()
  })

  it('hidden when the licence is unknown (employee row unreadable)', () => {
    renderTab({ licenseExpiry: undefined })
    expect(screen.queryByText(/Licence on file/)).toBeNull()
    expect(screen.queryByRole('button', { name: SYNC })).toBeNull()
  })

  it('hidden when the record has no expiry', () => {
    renderTab({ records: [rec('r3', 't3', 'L-333', null)] })
    expect(screen.queryByRole('button', { name: SYNC })).toBeNull()
  })

  it('hidden for other document types', () => {
    renderTab({ records: [rec('r1', 't1', 'P-111', '2029-03-01')] })
    expect(screen.queryByText(/Licence on file/)).toBeNull()
    expect(screen.queryByRole('button', { name: SYNC })).toBeNull()
  })

  it('read-only viewers see the mismatch but not the button', () => {
    renderTab({ canEdit: false })
    expect(screen.getByText(/Licence on file:/)).toHaveTextContent('Licence on file: March 1, 2026')
    expect(screen.queryByRole('button', { name: SYNC })).toBeNull()
  })
})

describe('confirm and run', () => {
  it('opens an in-app dialog naming old and new, writes nothing until confirmed, then sends the frozen baseline and refreshes', async () => {
    renderTab()
    fireEvent.click(screen.getByRole('button', { name: SYNC }))
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Set the licence expiry on file from 2026-03-01 to 2029-03-01?')
    expect(dlg).not.toHaveTextContent('EARLIER')
    expect(syncLicenseFromRecord).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Sync licence'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Licence expiry updated'))
    expect(syncLicenseFromRecord).toHaveBeenCalledWith({
      employeeId: 'e1', recordId: 'r3', recordExpiry: '2029-03-01', expectedLicenseExpiry: '2026-03-01',
    })
    expect(refresh).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a NULL licence reads "from none" and sends a null baseline', async () => {
    renderTab({ licenseExpiry: null })
    fireEvent.click(screen.getByRole('button', { name: SYNC }))
    expect(await dialog()).toHaveTextContent('from none to 2029-03-01')
    fireEvent.click(await dialogBtn('Sync licence'))
    await waitFor(() => expect(syncLicenseFromRecord).toHaveBeenCalledWith(expect.objectContaining({ expectedLicenseExpiry: null })))
  })

  it('a record EARLIER than the licence gets the explicit warning', async () => {
    renderTab({ records: [rec('r3', 't3', 'L-333', '2025-01-01')] })
    fireEvent.click(screen.getByRole('button', { name: SYNC }))
    expect(await dialog()).toHaveTextContent('This date is EARLIER than the licence on file (2026-03-01) — the record may be older than the licence.')
  })

  it('Cancel runs nothing', async () => {
    renderTab()
    fireEvent.click(screen.getByRole('button', { name: SYNC }))
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(syncLicenseFromRecord).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a returned error is shown as is (it is fixed text), and the list is re-read once', async () => {
    syncLicenseFromRecord.mockResolvedValue({ ok: false, error: 'This record changed since you opened it. Refresh and try again.' })
    renderTab()
    fireEvent.click(screen.getByRole('button', { name: SYNC }))
    fireEvent.click(await dialogBtn('Sync licence'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This record changed since you opened it. Refresh and try again.'))
    expect(screen.getByRole('alert')).toHaveTextContent('This record changed since you opened it.')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('a rejected call shows fixed wording (never the exception text) and re-reads once', async () => {
    syncLicenseFromRecord.mockRejectedValue(new Error('Failed to find Server Action'))
    renderTab()
    fireEvent.click(screen.getByRole('button', { name: SYNC }))
    fireEvent.click(await dialogBtn('Sync licence'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Sync failed — check your connection and try again. It may already be synced.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected call with the server unreachable: no refresh, the connection toast shows, the fixed failure text stays', async () => {
    ping.setReachable(false)
    syncLicenseFromRecord.mockRejectedValue(new Error('Failed to find Server Action'))
    renderTab()
    fireEvent.click(screen.getByRole('button', { name: SYNC }))
    fireEvent.click(await dialogBtn('Sync licence'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('Sync failed — check your connection and try again. It may already be synced.')
  })
})

// A second sync click while the refreshed list is in flight would send the stale licence baseline again: the sync button stays locked until the
// refreshed list lands, which holds only when the refresh runs inside the sync transition (an ok, a stale-data refusal and a rejection all refresh).
describe('sync keeps the button locked until the refreshed list lands', () => {
  const run = async (gate: ReturnType<typeof holdNextRefresh>) => {
    render(<RefreshGate><DocumentsTabClient employeeId="e1" today="2026-11-05" documentTypes={types as never} records={[rec('r3', 't3', 'L-333', '2029-03-01')]} audit={[]} canEdit licenseExpiry="2026-03-01" /></RefreshGate>)
    fireEvent.click(screen.getByRole('button', { name: SYNC }))
    fireEvent.click(await dialogBtn('Sync licence'))
    await gate.started()
    expect(syncLicenseFromRecord).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: SYNC })).toBeDisabled()
    await gate.release()
    await waitFor(() => expect(screen.getByRole('button', { name: SYNC })).toBeEnabled())
  }

  it('an ok sync', async () => { await run(holdNextRefresh(refresh)) })

  it('a returned stale-data refusal', async () => {
    syncLicenseFromRecord.mockResolvedValue({ ok: false, error: 'This record changed since you opened it. Refresh and try again.' })
    await run(holdNextRefresh(refresh))
  })

  it('a rejected sync', async () => {
    syncLicenseFromRecord.mockRejectedValue(new Error('Failed to find Server Action'))
    await run(holdNextRefresh(refresh))
  })
})
