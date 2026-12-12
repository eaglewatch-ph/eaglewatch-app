import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const deleteClient = vi.fn()
const addClient = vi.fn()
vi.mock('../actions', () => ({
  deleteClient: (...a: unknown[]) => deleteClient(...a),
  addClient: (...a: unknown[]) => addClient(...a),
  updateClient: vi.fn(),
}))
const routerRefresh = vi.fn()
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  usePathname: () => '/dashboard/admin/clients/companies',
  useRouter: () => ({ refresh: routerRefresh, push: vi.fn() }),
}))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const DELETE_REJECTED = 'Delete failed — check your connection and try again. It may already be deleted.'
vi.mock('../group-actions', () => ({ createClientGroup: vi.fn() }))
// Heavy children that are irrelevant to the delete prompt.
vi.mock('@/components/clients/ClientLogo', () => ({ default: () => null }))
vi.mock('@/components/clients/ClientLogoUpload', () => ({ default: () => null }))
vi.mock('@/components/screening/ScreeningCriteriaFields', () => ({ ScreeningCriteriaFields: () => null }))
vi.mock('../ClientCadenceRollup', () => ({ default: () => null }))
vi.mock('../ClientExperienceStockPanel', () => ({ default: () => null }))
vi.mock('../ClientExitTimingPanel', () => ({ default: () => null }))

import ClientsTable from '../ClientsTable'

const mk = (id: string, name: string) => ({
  id, name, created_at: '2026-01-01T00:00:00Z', is_dmc_enabled: false, signature_mode: 'paper', logo_url: null,
  logo_public: false, partner_since: null, sectors: [], client_email_recipients: null, client_email_cc: null,
  client_email_bcc: null, ddo_email_paused: false, ddo_auto_email_enabled: false, ddo_email_day: null,
  client_number: null, client_group_id: null,
})
const A = mk('a', 'Acme Corp')
const B = mk('b', 'Bravo Inc')

const renderTable = () => render(<ClientsTable initialData={[A, B] as never} groups={[]} />)
const rowFor = (name: string) =>
  Array.from(document.querySelectorAll('tbody tr')).find((r) => r.textContent?.includes(name)) as HTMLElement
// While the dialog is open the page behind it is aria-hidden, so look the trigger up with hidden:true.
const deleteTriggerFor = (name: string) => () =>
  within(rowFor(name)).getByRole('button', { name: 'Delete', hidden: true })
const openDeleteFor = (name: string) => { renderTable(); fireEvent.click(deleteTriggerFor(name)()) }

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
  deleteClient.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
  window.history.replaceState(null, '', '/')
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('ClientsTable delete confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    openDeleteFor('Bravo Inc')
    const dlg = await dialog()
    expect(within(dlg).getByRole('heading')).toHaveTextContent(/^Delete this client\?$/)
    expect(dlg).toHaveTextContent('This cannot be undone.')
    expect(await dialogBtn('Delete')).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteClient).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and keeps the row', async () => {
    openDeleteFor('Bravo Inc')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteClient).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(rowFor('Bravo Inc')).toBeTruthy()
  })

  it('Confirm deletes ONLY the clicked client, removes it locally and toasts', async () => {
    openDeleteFor('Bravo Inc')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Client deleted'))
    expect(deleteClient).toHaveBeenCalledTimes(1)
    expect(deleteClient).toHaveBeenCalledWith('b')
    expect(rowFor('Bravo Inc')).toBeUndefined()
    expect(rowFor('Acme Corp')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('deleting the client whose edit form is open closes the form and strips ?client= from the URL', async () => {
    window.history.replaceState(null, '', '/dashboard/admin/clients/companies?client=b&keep=1')
    renderTable()
    expect(screen.getByText('Editing: Bravo Inc')).toBeInTheDocument()
    fireEvent.click(deleteTriggerFor('Bravo Inc')())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Client deleted'))
    await waitFor(() => expect(screen.queryByText('Editing: Bravo Inc')).toBeNull())
    expect(window.location.search).toBe('?keep=1')
  })

  it("deleting a DIFFERENT client leaves the open edit form and its ?client= alone", async () => {
    window.history.replaceState(null, '', '/dashboard/admin/clients/companies?client=b')
    renderTable()
    fireEvent.click(deleteTriggerFor('Acme Corp')())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Client deleted'))
    expect(deleteClient).toHaveBeenCalledWith('a')
    expect(screen.getByText('Editing: Bravo Inc')).toBeInTheDocument()
    expect(window.location.search).toBe('?client=b')
  })

  it('stays pending on a slow server: buttons disabled, no second call; settles when released', async () => {
    const slow = deferred<{ ok: true }>()
    deleteClient.mockReturnValue(slow.promise)
    openDeleteFor('Bravo Inc')
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(deleteClient).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    slow.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Client deleted'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { error } toasts it, keeps the inline error, closes, keeps the row, and a retry works', async () => {
    deleteClient.mockResolvedValueOnce({ error: 'Client still has detachments' })
    openDeleteFor('Bravo Inc')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Client still has detachments'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('Client still has detachments', { selector: 'div' })).toBeInTheDocument()
    expect(rowFor('Bravo Inc')).toBeTruthy()
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(deleteTriggerFor('Bravo Inc'))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Client deleted'))
    expect(deleteClient).toHaveBeenCalledTimes(2)
    expect(rowFor('Bravo Inc')).toBeUndefined()
  })

  it('a rejected call toasts the message, keeps the inline error, closes, and a retry works', async () => {
    deleteClient.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openDeleteFor('Bravo Inc')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText(DELETE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    // the caught text never reaches the user; the rejection is recorded and the table re-read once
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'admin-clients:delete-client')
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    expect(rowFor('Bravo Inc')).toBeTruthy()
    await clickWhenEnabled(deleteTriggerFor('Bravo Inc'))
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Client deleted'))
  })

  it('a rejected delete with the server unreachable: no refresh, the connection toast is shown, the failure text and the row stay', async () => {
    ping.setReachable(false)
    deleteClient.mockRejectedValueOnce(new Error('network'))
    openDeleteFor('Bravo Inc')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
    expect(screen.getByText(DELETE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    expect(rowFor('Bravo Inc')).toBeTruthy()
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    deleteClient.mockRejectedValueOnce(new Error(''))
    openDeleteFor('Bravo Inc')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
  })

  // Recovery: the table keeps its own copy of the rows (state-from-props), and a REJECTED delete removes nothing
  // locally. Three outcomes, each asserting the DISPLAYED rows.
  async function rejectDeleteOfRow() {
    deleteClient.mockRejectedValueOnce(new Error('network'))
    const view = render(<ClientsTable initialData={[A, B] as never} groups={[]} />)
    fireEvent.click(deleteTriggerFor('Bravo Inc')())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    return view
  }

  it('recovery 1 — committed but rejected: the fresh rows lack the row, so it disappears', async () => {
    const view = await rejectDeleteOfRow()
    expect(rowFor('Bravo Inc')).toBeTruthy() // not removed optimistically
    view.rerender(<ClientsTable initialData={[A] as never} groups={[]} />) // router.refresh() lands: the delete had landed
    await waitFor(() => expect(rowFor('Bravo Inc')).toBeFalsy())
    expect(rowFor('Acme Corp')).toBeTruthy()
  })

  it('recovery 2 — NOT committed: the fresh rows still have the row, so it stays', async () => {
    const view = await rejectDeleteOfRow()
    view.rerender(<ClientsTable initialData={[A, B] as never} groups={[]} />) // the read lands unchanged
    expect(rowFor('Bravo Inc')).toBeTruthy()
    expect(screen.getByText(DELETE_REJECTED, { selector: 'div' })).toBeInTheDocument()
  })

  it('recovery 3 — the re-read never lands: both rows stay, with the "may already be deleted" sentence', async () => {
    await rejectDeleteOfRow()
    expect(rowFor('Bravo Inc')).toBeTruthy()
    expect(screen.getByText(DELETE_REJECTED, { selector: 'div' })).toBeInTheDocument()
  })

  it('a NEXT_REDIRECT rejection toasts nothing and closes the dialog', async () => {
    deleteClient.mockRejectedValueOnce(nextRedirect())
    openDeleteFor('Bravo Inc')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteClient).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(rowFor('Bravo Inc')).toBeTruthy()
  })

  it('the dialog has its own transition: a pending add-client save does not open it already "Deleting…"', async () => {
    const slowAdd = deferred<{ ok: true }>()
    addClient.mockReturnValue(slowAdd.promise)
    renderTable()
    fireEvent.click(screen.getByRole('button', { name: '+ Add Client' }))
    fireEvent.submit(screen.getByRole('button', { name: 'Add' }).closest('form')!)
    await waitFor(() => expect(addClient).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled())
    fireEvent.click(deleteTriggerFor('Bravo Inc')())
    expect(await dialogBtn('Delete')).toBeEnabled()
    expect(await dialogBtn('Cancel')).toBeEnabled()
    slowAdd.resolve({ ok: true })
  })
})

// R2 — `data` was seeded from initialData once; a router.refresh() re-sends the server's rows and they must win.
describe('ClientsTable — rows follow the server after a refresh', () => {
  it('a re-render with new initialData shows the server rows (a renamed client, a removed client)', () => {
    const { rerender } = render(<ClientsTable initialData={[A, B] as never} groups={[]} />)
    expect(rowFor('Bravo Inc')).toBeTruthy()
    rerender(<ClientsTable initialData={[A, { ...B, name: 'Bravo Renamed' }] as never} groups={[]} />)
    expect(rowFor('Bravo Inc')).toBeUndefined()
    expect(rowFor('Bravo Renamed')).toBeTruthy()
    rerender(<ClientsTable initialData={[A] as never} groups={[]} />)
    expect(rowFor('Bravo Renamed')).toBeUndefined()
    expect(rowFor('Acme Corp')).toBeTruthy()
  })
  it('a re-render with the SAME initialData reference keeps an optimistic local delete', async () => {
    const data = [A, B] as never
    const { rerender } = render(<ClientsTable initialData={data} groups={[]} />)
    fireEvent.click(deleteTriggerFor('Bravo Inc')())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Client deleted'))
    rerender(<ClientsTable initialData={data} groups={[]} />)
    expect(rowFor('Bravo Inc')).toBeUndefined()
  })
})
