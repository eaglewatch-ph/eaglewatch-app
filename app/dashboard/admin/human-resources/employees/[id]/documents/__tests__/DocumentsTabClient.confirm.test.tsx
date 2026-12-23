import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn, dialog } from '@/__tests__/helpers/confirm-dialog'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

vi.mock('@/components/cards/responsive-table', async () => (await import('@/__tests__/helpers/responsive-table-desktop')).desktopOnly())
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const deleteDocumentRecord = vi.fn()
const getDocumentSignedUrl = vi.fn()
vi.mock('@/lib/employees/documents', () => ({
  deleteDocumentRecord: (...a: unknown[]) => deleteDocumentRecord(...a),
  getDocumentSignedUrl: (...a: unknown[]) => getDocumentSignedUrl(...a),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
// The add/attach/edit dialogs are not under test: render only their trigger.
vi.mock('@/components/employees/DocumentRecordDialog', () => ({
  DocumentRecordDialog: ({ trigger }: { trigger: ReactNode }) => <>{trigger}</>,
}))
vi.mock('@/components/employees/BulkAttachDocumentsDialog', () => ({
  BulkAttachDocumentsDialog: ({ trigger }: { trigger: ReactNode }) => <>{trigger}</>,
}))

import DocumentsTabClient from '../DocumentsTabClient'

const types = [
  { id: 't1', key: 'passport', label: 'Passport', default_validity_months: null, requires_expiry: false, is_required: false, applies_to: 'all', reminder_days: [], sort_order: 1, is_active: true },
  { id: 't2', key: 'nbi', label: 'NBI Clearance', default_validity_months: null, requires_expiry: false, is_required: false, applies_to: 'all', reminder_days: [], sort_order: 2, is_active: true },
]
const rec = (id: string, typeId: string, num: string) => ({
  id, employee_id: 'e1', document_type_id: typeId, document_number: num, issue_date: null, expiry_date: null,
  file_path: null, file_name: null, file_size: null, mime_type: null, remarks: null,
})
const records = [rec('r1', 't1', 'P-111'), rec('r2', 't2', 'N-222')]

const rowOf = (num: string) => screen.getByText(num).closest('tr')!
const deleteBtnOf = (num: string) => () => within(rowOf(num)).getByRole('button', { name: 'Delete' })
function renderTab() {
  return render(
    <DocumentsTabClient employeeId="e1" today="2026-10-07" documentTypes={types as never} records={records} audit={[]} canEdit />,
  )
}
const openDeleteFor = (num: string) => { renderTab(); fireEvent.click(deleteBtnOf(num)()) }

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  deleteDocumentRecord.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('DocumentsTabClient delete confirmation', () => {
  // Catches: Delete offered on a record marked by a pending / approved renewal (the server refuses it), or hidden on a STALE marker (rejected / withdrawn)
  // where the record may be deleted.
  it('no Delete for a record marked by a pending or approved renewal, with the reason; a stale marker and an unmarked record keep it', () => {
    const marked = [
      { ...rec('r1', 't1', 'P-111'), pending_renewal_id: 's1', pending_renewal_status: 'pending' },
      { ...rec('r2', 't2', 'N-222'), pending_renewal_id: 's2', pending_renewal_status: 'rejected' },
      { ...rec('r3', 't2', 'N-333'), pending_renewal_id: 's3', pending_renewal_status: 'approved' },
      rec('r4', 't1', 'P-444'),
    ]
    render(<DocumentsTabClient employeeId="e1" today="2026-10-07" documentTypes={types as never} records={marked as never} audit={[]} canEdit />)
    const HINT = 'A renewal for this document is awaiting review — approve or reject it before deleting the document.'
    for (const num of ['P-111', 'N-333']) {
      expect(within(rowOf(num)).queryByRole('button', { name: 'Delete' })).toBeNull()
      expect(within(rowOf(num)).getByText(HINT)).toBeTruthy()
    }
    for (const num of ['N-222', 'P-444']) expect(within(rowOf(num)).getByRole('button', { name: 'Delete' })).toBeTruthy()
  })

  it('a Security License record says the licence expiry stays as is; other types do not', async () => {
    const withLesc = [...types, { ...types[0], id: 't3', key: 'security_license', label: 'Security License' }]
    const lescRecords = [rec('r1', 't1', 'P-111'), rec('r3', 't3', 'L-333')]
    render(<DocumentsTabClient employeeId="e1" today="2026-10-07" documentTypes={withLesc as never} records={lescRecords} audit={[]} canEdit />)
    fireEvent.click(deleteBtnOf('L-333')())
    expect(await dialog()).toHaveTextContent("This cannot be undone. The employee's licence expiry stays as is.")
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    fireEvent.click(deleteBtnOf('P-111')())
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('This cannot be undone.')
    expect(dlg).not.toHaveTextContent('licence expiry')
  })

  it('opens an in-app alertdialog naming the document type, never window.confirm, and does nothing yet', async () => {
    openDeleteFor('N-222')
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete this NBI Clearance record?')
    expect(dlg).toHaveTextContent('This cannot be undone.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteDocumentRecord).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    openDeleteFor('N-222')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteDocumentRecord).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(deleteBtnOf('N-222')()).toBeEnabled()
  })

  it('Confirm deletes the clicked row only, toasts and refreshes', async () => {
    openDeleteFor('N-222')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Document record deleted'))
    expect(deleteDocumentRecord).toHaveBeenCalledTimes(1)
    expect(deleteDocumentRecord).toHaveBeenCalledWith('r2')
    expect(refresh).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    deleteDocumentRecord.mockReturnValue(slow.promise)
    openDeleteFor('P-111')
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(within(await dialog()).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(pending)
    expect(deleteDocumentRecord).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    slow.resolve({ ok: true })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a returned { ok: false } toasts it, keeps the inline error, closes, does not refresh, and a retry works', async () => {
    deleteDocumentRecord.mockResolvedValueOnce({ ok: false, error: 'Read-only access' })
    openDeleteFor('P-111')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Read-only access'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByRole('alert')).toHaveTextContent('Read-only access')
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(deleteBtnOf('P-111'))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Document record deleted'))
    expect(deleteDocumentRecord).toHaveBeenLastCalledWith('r1')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a rejected call toasts fixed wording (never the exception text), re-reads the list once, closes, and a retry works', async () => {
    deleteDocumentRecord.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openDeleteFor('P-111')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be deleted.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action') // rule S: never the exception's own text
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // the delete may have landed before the connection dropped
    await clickWhenEnabled(deleteBtnOf('P-111'))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Document record deleted'))
  })

  it('a rejected delete with the server unreachable: no refresh, the connection toast shows, the fixed failure text stays', async () => {
    ping.setReachable(false)
    deleteDocumentRecord.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openDeleteFor('P-111')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('Delete failed — check your connection and try again. It may already be deleted.')
  })

  it('a returned { ok: false } after an unreachable rejection runs the refresh the rejection owed', async () => {
    ping.setReachable(false)
    deleteDocumentRecord.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openDeleteFor('P-111')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    deleteDocumentRecord.mockResolvedValueOnce({ ok: false, error: 'Read-only access' })
    await clickWhenEnabled(deleteBtnOf('P-111'))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Read-only access'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected View file shows fixed wording and re-reads once; with the server down it only shows the connection toast', async () => {
    getDocumentSignedUrl.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<DocumentsTabClient employeeId="e1" today="2026-10-07" documentTypes={types as never} records={[{ ...rec('r1', 't1', 'P-111'), file_path: 'e1/a.pdf' }]} audit={[]} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'View file' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open the file — check your connection and try again.')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    ping.setReachable(false)
    getDocumentSignedUrl.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'View file' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alert')).toHaveTextContent('Could not open the file')
  })

  it('a successful View file after an unreachable rejected delete runs the refresh the delete owed', async () => {
    const tab = { closed: false, close: vi.fn(), location: { href: '' } }
    const open = vi.spyOn(window, 'open').mockImplementation(() => tab as unknown as Window)
    ping.setReachable(false)
    deleteDocumentRecord.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<DocumentsTabClient employeeId="e1" today="2026-10-07" documentTypes={types as never} records={[{ ...rec('r1', 't1', 'P-111'), file_path: 'e1/a.pdf' }]} audit={[]} canEdit />)
    fireEvent.click(deleteBtnOf('P-111')())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    getDocumentSignedUrl.mockResolvedValueOnce({ ok: true, data: { url: 'https://example.test/a.pdf' } })
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'View file' }))
    await waitFor(() => expect(tab.location.href).toBe('https://example.test/a.pdf'))
    expect(open).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    open.mockRestore()
  })

  it('a rejection with no message gets the same fixed wording', async () => {
    deleteDocumentRecord.mockRejectedValueOnce('boom')
    openDeleteFor('P-111')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be deleted.'))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no refresh', async () => {
    deleteDocumentRecord.mockRejectedValueOnce(nextRedirect())
    openDeleteFor('P-111')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteDocumentRecord).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})

// A second Delete click on a record the refreshed list has not yet dropped would delete against stale rows: the clicked row stays locked
// ("Deleting…") until the refreshed list lands, which holds only when the refresh runs inside the delete transition.
describe('DocumentsTabClient delete keeps the row locked until the refreshed list lands', () => {
  const lockedThenReleased = async (gate: ReturnType<typeof holdNextRefresh>) => {
    await gate.started()
    expect(deleteDocumentRecord).toHaveBeenCalledTimes(1)
    expect(within(rowOf('N-222')).getByRole('button', { name: 'Deleting…' })).toBeDisabled()
    await gate.release()
    await waitFor(() => expect(deleteBtnOf('N-222')()).toBeEnabled())
  }
  const deleteN222 = async () => {
    render(<RefreshGate><DocumentsTabClient employeeId="e1" today="2026-10-07" documentTypes={types as never} records={records} audit={[]} canEdit /></RefreshGate>)
    fireEvent.click(deleteBtnOf('N-222')())
    fireEvent.click(await dialogBtn('Delete'))
  }

  it('an ok delete', async () => {
    const gate = holdNextRefresh(refresh)
    await deleteN222()
    await lockedThenReleased(gate)
  })

  it('a rejected delete', async () => {
    deleteDocumentRecord.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    const gate = holdNextRefresh(refresh)
    await deleteN222()
    await lockedThenReleased(gate)
  })
})

describe('DocumentsTabClient audit history', () => {
  const openAudit = () => fireEvent.click(screen.getByRole('button', { name: /Audit history/ }))

  // Catches: a failed change-log read painted as "No audit entries.", i.e. a trusted-looking empty log.
  it('a failed change-log read says so, never "No audit entries."', () => {
    render(<DocumentsTabClient employeeId="e1" today="2026-10-07" documentTypes={types as never} records={records} audit={null} canEdit />)
    openAudit()
    expect(screen.getByText(/Couldn.t load the change log/)).toBeInTheDocument()
    expect(screen.queryByText('No audit entries.')).toBeNull()
  })

  // Catches: a log cut at 50 that reads as the whole history.
  it('a log with more entries than shown says it is the latest 50', () => {
    const entries = Array.from({ length: 50 }, (_, i) => ({ id: `a${i}`, op: 'update', changed_at: '2026-10-01T00:00:00Z', changed_fields: null }))
    render(<DocumentsTabClient employeeId="e1" today="2026-10-07" documentTypes={types as never} records={records} audit={entries} auditMore canEdit />)
    openAudit()
    expect(screen.getByText('Showing the latest 50 changes.')).toBeInTheDocument()
  })
})
