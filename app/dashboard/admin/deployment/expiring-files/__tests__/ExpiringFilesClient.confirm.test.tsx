import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { deferred, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn, dialog } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const deleteDocumentRecord = vi.fn()
const getDocumentSignedUrl = vi.fn()
vi.mock('@/lib/employees/documents', () => ({
  deleteDocumentRecord: (...a: unknown[]) => deleteDocumentRecord(...a),
  getDocumentSignedUrl: (...a: unknown[]) => getDocumentSignedUrl(...a),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams('tab=records'),
}))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const DELETE_REJECTED = 'Delete failed — check your connection and try again. It may already be deleted.'
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '/x' }),
}))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({
  useDisplayPrefs: () => ({ tableDensity: 'comfortable' }),
}))
// Heavy / unrelated children — the delete flow lives in ExpiringFilesClient itself.
vi.mock('../ExpiringFilesFilterBar', () => ({ default: () => null }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/admin/queue-page/PaginationFooter', () => ({ default: () => null }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))
vi.mock('@/components/SearchableSelect', () => ({ default: () => null }))
vi.mock('../AttachScansButton', () => ({ AttachScansButton: () => null }))
vi.mock('@/components/employees/DocumentRecordDialog', () => ({
  DocumentRecordDialog: ({ trigger }: { trigger?: React.ReactNode }) => <>{trigger ?? null}</>,
}))

import ExpiringFilesClient from '../ExpiringFilesClient'

const FILTERS = { type: '', detachment: '', detachmentLabel: '', includeInactive: false, q: '', age: '', guard: '', guardLabel: '' }

const row = (id: string, employeeName: string) => ({
  id, employeeId: `e-${id}`, employeeName, guardCode: null, status: null, photoUrl: null,
  detachment: 'Det X', awol_notice_sequence: null, typeLabel: 'NBI Clearance', documentTypeId: 't1',
  number: null, issueDate: null, expiryDate: '2026-12-01', filePath: null, fileName: null, remarks: null,
  pendingRenewalId: null, licenseExpiryDate: null,
})
const A = row('a', 'Alice Alpha')
const B = row('b', 'Bruno Bravo')

function renderTable() {
  return render(
    <ExpiringFilesClient
      today="2026-10-07" rows={[A, B]} total={2} page={1} perPage={25} perPageOptions={[25]}
      window="expiring" documentTypes={[]} sort={null}
      filters={{ type: '', detachment: '', detachmentLabel: '', includeInactive: false, q: '', age: '', guard: '', guardLabel: '' }}
      exportProps={{ filename: 'x', columns: [], params: {} }} exportAction={async () => []}
      canEditDocuments
    />,
  )
}
// Delete lives in the row's "Action ···" menu. Every row renders a phone card (first menu) and a table row (second).
const chooseDelete = async (name: string, where: 'card' | 'table') => {
  await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none')) // a closing Radix modal leaves the body inert for a tick
  const trigger = screen.getAllByRole('button', { name: new RegExp(`^Action ··· for ${name},`) })[where === 'card' ? 0 : 1]
  const user = userEvent.setup()
  await user.click(trigger)
  await user.click(await screen.findByRole('menuitem', { name: 'Delete' }))
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
  deleteDocumentRecord.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
  window.alert = vi.fn()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks() })

describe('ExpiringFilesClient delete confirmation', () => {
  // Catches: Delete offered on a record that carries a pending / approved renewal's marker (the database refuses it, so the click would only fail).
  it('a row whose marker belongs to a live renewal offers no Delete, only the reason; an unmarked row still does', async () => {
    const HINT = 'A renewal for this document is awaiting review — approve or reject it before deleting the document.'
    render(
      <ExpiringFilesClient
        today="2026-10-07" rows={[A, { ...B, pendingRenewalId: 's1', deleteBlockedByRenewal: true }]} total={2} page={1} perPage={25} perPageOptions={[25]}
        window="expiring" documentTypes={[]} sort={null} filters={FILTERS}
        exportProps={{ filename: 'x', columns: [], params: {} }} exportAction={async () => []}
        canEditDocuments
      />,
    )
    const user = userEvent.setup()
    await user.click(screen.getAllByRole('button', { name: /^Action ··· for Bruno Bravo,/ })[1])
    expect(await screen.findByText(HINT)).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none'))
    await user.click(screen.getAllByRole('button', { name: /^Action ··· for Alice Alpha,/ })[1])
    expect(await screen.findByRole('menuitem', { name: 'Delete' })).toBeTruthy()
  })

  it('a Security License record says the licence expiry stays as is; other types do not', async () => {
    const types = [
      { id: 't1', key: 'nbi_clearance', label: 'NBI Clearance' },
      { id: 't3', key: 'security_license', label: 'Security License' },
    ]
    const lesc = { ...B, documentTypeId: 't3', typeLabel: 'Security License' }
    render(
      <ExpiringFilesClient
        today="2026-10-07" rows={[A, lesc]} total={2} page={1} perPage={25} perPageOptions={[25]}
        window="expiring" documentTypes={types as never} sort={null}
        filters={{ type: '', detachment: '', detachmentLabel: '', includeInactive: false, q: '', age: '', guard: '', guardLabel: '' }}
        exportProps={{ filename: 'x', columns: [], params: {} }} exportAction={async () => []}
        canEditDocuments
      />,
    )
    await chooseDelete('Bruno Bravo', 'table')
    expect(await dialog()).toHaveTextContent("This cannot be undone. The employee's licence expiry stays as is.")
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await chooseDelete('Alice Alpha', 'table')
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('This also removes the stored file. This cannot be undone.')
    expect(dlg).not.toHaveTextContent('licence expiry')
  })

  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    renderTable()
    await chooseDelete('Bruno Bravo', 'table')
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete this document record?')
    expect(dlg).toHaveTextContent('This also removes the stored file. This cannot be undone.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteDocumentRecord).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    renderTable()
    await chooseDelete('Bruno Bravo', 'table')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteDocumentRecord).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('Confirm on the desktop row B deletes only B, toasts and refreshes', async () => {
    renderTable()
    await chooseDelete('Bruno Bravo', 'table')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Document record deleted'))
    expect(deleteDocumentRecord).toHaveBeenCalledTimes(1)
    expect(deleteDocumentRecord).toHaveBeenCalledWith('b')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('the mobile card Delete button opens the same dialog and acts on that row', async () => {
    renderTable()
    await chooseDelete('Alice Alpha', 'card')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteDocumentRecord).toHaveBeenCalledWith('a'))
    expect(deleteDocumentRecord).toHaveBeenCalledTimes(1)
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<{ ok: true }>()
    deleteDocumentRecord.mockReturnValue(slow.promise)
    renderTable()
    await chooseDelete('Bruno Bravo', 'table')
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(pending)
    expect(deleteDocumentRecord).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    slow.resolve({ ok: true })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a returned { ok: false } toasts the error (no alert), closes, does not refresh, and a retry works', async () => {
    deleteDocumentRecord.mockResolvedValueOnce({ ok: false, error: 'You do not have permission.' })
    renderTable()
    await chooseDelete('Bruno Bravo', 'table')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('You do not have permission.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(window.alert).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    await chooseDelete('Bruno Bravo', 'table')
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Document record deleted'))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a rejected call toasts the fixed sentence (never the caught text), records it, re-reads once, closes, and a retry works', async () => {
    deleteDocumentRecord.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderTable()
    await chooseDelete('Bruno Bravo', 'table')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Failed to find Server Action'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'expiring-files:delete-document')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // the rejection's one re-read
    await chooseDelete('Bruno Bravo', 'table')
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2)) // + the retry's success refresh
  })

  it('a rejected call with the server unreachable: no refresh, the connection toast is shown, the fixed failure text was shown', async () => {
    ping.setReachable(false)
    deleteDocumentRecord.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderTable()
    await chooseDelete('Bruno Bravo', 'table')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    deleteDocumentRecord.mockRejectedValueOnce('boom')
    renderTable()
    await chooseDelete('Bruno Bravo', 'table')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no refresh', async () => {
    deleteDocumentRecord.mockRejectedValueOnce(nextRedirect())
    renderTable()
    await chooseDelete('Bruno Bravo', 'table')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteDocumentRecord).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('ExpiringFilesClient open file', () => {
  const withFile = { ...row('f', 'Fiona Foxtrot'), filePath: 'e-f/nbi.pdf', fileName: 'nbi.pdf' }
  const tab = { closed: false, close: vi.fn(), location: { href: '' } }
  const open = vi.fn()
  const viewFile = () => screen.getAllByRole('button', { name: /^View file$/ })[0]

  beforeEach(() => { tab.close.mockReset(); tab.location.href = ''; open.mockReset(); open.mockReturnValue(tab); vi.stubGlobal('open', open) })
  afterEach(() => { vi.unstubAllGlobals() })

  function renderFile() {
    return render(
      <ExpiringFilesClient
        today="2026-10-07" rows={[withFile]} total={1} page={1} perPage={25} perPageOptions={[25]}
        window="expiring" documentTypes={[]} sort={null}
        filters={{ type: '', detachment: '', detachmentLabel: '', includeInactive: false, q: '', age: '', guard: '', guardLabel: '' }}
        exportProps={{ filename: 'x', columns: [], params: {} }} exportAction={async () => []}
      />,
    )
  }

  it('opens the signed URL in a new tab and shows nothing', async () => {
    getDocumentSignedUrl.mockResolvedValueOnce({ ok: true, data: { url: 'https://signed.example/x' } })
    renderFile()
    fireEvent.click(viewFile())
    await waitFor(() => expect(tab.location.href).toBe('https://signed.example/x')) // the tab opens in the click, before the signing call
    expect(tab.close).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('a returned { error } toasts it, never alert()s, and does not open a tab', async () => {
    getDocumentSignedUrl.mockResolvedValueOnce({ error: 'Not allowed to open this file' })
    renderFile()
    fireEvent.click(viewFile())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not allowed to open this file'))
    expect(window.alert).not.toHaveBeenCalled()
    await waitFor(() => expect(tab.close).toHaveBeenCalledTimes(1)) // the tab opened in the click is closed, never pointed anywhere
    expect(tab.location.href).toBe('')
  })

  it('an ok result without a URL toasts the generic copy', async () => {
    getDocumentSignedUrl.mockResolvedValueOnce({ ok: true })
    renderFile()
    fireEvent.click(viewFile())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not open the file.'))
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('a rejected call toasts the retry copy and re-enables the button', async () => {
    getDocumentSignedUrl.mockRejectedValueOnce(new Error('network'))
    renderFile()
    fireEvent.click(viewFile())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not open the file. Please try again.'))
    expect(window.alert).not.toHaveBeenCalled()
    await waitFor(() => expect(viewFile()).toBeEnabled())
  })

  it('a NEXT_REDIRECT-digest rejection is quiet', async () => {
    getDocumentSignedUrl.mockRejectedValueOnce(nextRedirect())
    renderFile()
    fireEvent.click(viewFile())
    await waitFor(() => expect(getDocumentSignedUrl).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(viewFile()).toBeEnabled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(window.alert).not.toHaveBeenCalled()
  })
})

describe('ExpiringFilesClient row actions by permission', () => {
  const renderWith = (canEditDocuments: boolean, canEditDeployment = false) => render(
    <ExpiringFilesClient
      today="2026-10-07" rows={[A]} total={1} page={1} perPage={25} perPageOptions={[25]}
      window="expiring" documentTypes={[]} sort={null} filters={FILTERS}
      exportProps={{ filename: 'x', columns: [], params: {} }} exportAction={async () => []}
      canEditDeployment={canEditDeployment}
      canEditDocuments={canEditDocuments}
    />,
  )

  // Production failure: Edit, Delete and "+ Add document" showed for every viewer, including view-only ones whose every click the server refuses.
  it('a viewer with no document-edit right sees no Action menu, no Edit / Delete / Attach and no Add document', () => {
    renderWith(false)
    expect(screen.queryByRole('button', { name: /^Action/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /^(Edit|Delete|Attach scan)$/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Add document/ })).toBeNull()
    expect(screen.getAllByText('Alice Alpha').length).toBeGreaterThan(0)
  })

  // Production failure: the page gated on Deployment edit alone, so an admin with Human Resources edit (allowed by requireDocumentEdit)
  // lost the menu and Add document. Deployment edit stays false here: it only governs "Import 201 list".
  it('an HR editor with Deployment view-only gets the Action menu with Edit and Delete, and Add document, but no Import', async () => {
    renderWith(true, false)
    // Checked before the menu opens: an open menu hides the rest of the page from getByRole.
    expect(screen.getByRole('button', { name: /Add document/ })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Import 201 list' })).toBeNull()
    await userEvent.setup().click(screen.getAllByRole('button', { name: /^Action ··· for Alice Alpha,/ })[0])
    expect(await screen.findByRole('menuitem', { name: 'Edit' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument()
  })
})
