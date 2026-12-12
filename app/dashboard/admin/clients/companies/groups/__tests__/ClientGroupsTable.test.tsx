import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import userEvent from '@testing-library/user-event'
import { deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const createClientGroup = vi.fn()
const renameClientGroup = vi.fn()
const deleteClientGroup = vi.fn()
vi.mock('../../group-actions', () => ({
  createClientGroup: (...a: unknown[]) => createClientGroup(...a),
  renameClientGroup: (...a: unknown[]) => renameClientGroup(...a),
  deleteClientGroup: (...a: unknown[]) => deleteClientGroup(...a),
}))
const routerRefresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: routerRefresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

import ClientGroupsTable from '../ClientGroupsTable'

const GROUPS = [
  { id: 'g1', name: 'Ayala Properties', companies: 2 },
  { id: 'g2', name: 'Metro Retail', companies: 1 },
]
const renderTable = (canEdit = true) => render(<ClientGroupsTable groups={GROUPS} canEdit={canEdit} />)
const rowFor = (name: string) =>
  Array.from(document.querySelectorAll('tbody tr')).find((r) => r.textContent?.includes(name)) as HTMLElement
// While the dialog is open the page behind it is aria-hidden, so look triggers up with hidden:true.
const inRow = (name: string, verb: 'Rename' | 'Delete') => within(rowFor(name)).getByRole('button', { name: `${verb} ${name}`, hidden: true })

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
  createClientGroup.mockResolvedValue({ ok: true, id: 'g3', name: 'North', existed: false })
  renameClientGroup.mockResolvedValue({ ok: true, name: 'New' })
  deleteClientGroup.mockResolvedValue({ ok: true, members: 2 })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('ClientGroupsTable', () => {
  it('lists groups with counts that link to the filtered companies list', () => {
    renderTable()
    const link2 = within(rowFor('Ayala Properties')).getByRole('link', { name: '2' })
    expect(link2).toHaveAttribute('href', '/dashboard/admin/clients/companies?group=g1')
    const link1 = within(rowFor('Metro Retail')).getByRole('link', { name: '1' })
    expect(link1).toHaveAttribute('href', '/dashboard/admin/clients/companies?group=g2')
  })

  it('each row links its Sites to the detachments list filtered to that group', () => {
    renderTable()
    expect(within(rowFor('Ayala Properties')).getByRole('link', { name: 'Sites in Ayala Properties' })).toHaveAttribute('href', '/dashboard/admin/clients/detachments?client_group=g1')
    expect(within(rowFor('Metro Retail')).getByRole('link', { name: 'Sites in Metro Retail' })).toHaveAttribute('href', '/dashboard/admin/clients/detachments?client_group=g2')
  })

  it('Add calls createClientGroup with the typed name and shows the new row', async () => {
    renderTable()
    fireEvent.change(screen.getByLabelText('New group name'), { target: { value: 'North' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(createClientGroup).toHaveBeenCalledWith('North'))
    await waitFor(() => expect(rowFor('North')).toBeTruthy())
    expect(toast.success).toHaveBeenCalledWith('Group added')
    expect(screen.getByLabelText('New group name')).toHaveValue('')
  })

  it('row Rename / Delete are disabled while another action is in flight (B2-9)', async () => {
    let finish: (v: unknown) => void = () => {}
    createClientGroup.mockImplementationOnce(() => new Promise((r) => { finish = r }))
    renderTable()
    const name = GROUPS[0].name
    fireEvent.change(screen.getByLabelText('New group name'), { target: { value: 'North' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(inRow(name, 'Delete')).toBeDisabled())
    expect(inRow(name, 'Rename')).toBeDisabled()
    finish({ ok: true, id: 'g3', name: 'North', existed: false })
    await waitFor(() => expect(inRow(name, 'Delete')).toBeEnabled())
    expect(inRow(name, 'Rename')).toBeEnabled()
  })

  it('Add of an existing name toasts "already exists" and does not duplicate the row', async () => {
    createClientGroup.mockResolvedValueOnce({ ok: true, id: 'g1', name: 'Ayala Properties', existed: true })
    renderTable()
    fireEvent.change(screen.getByLabelText('New group name'), { target: { value: 'ayala properties' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Ayala Properties already exists'))
    expect(document.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('Add returning an existing group that is not in our rows refreshes instead of inserting it with 0', async () => {
    createClientGroup.mockResolvedValueOnce({ ok: true, id: 'g9', name: 'Zeta', existed: true })
    renderTable()
    fireEvent.change(screen.getByLabelText('New group name'), { target: { value: 'zeta' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Zeta already exists'))
    expect(routerRefresh).toHaveBeenCalledTimes(1)
    expect(rowFor('Zeta')).toBeUndefined()
  })

  it('Add shows the action error text, and the rate-limit message when present', async () => {
    createClientGroup.mockResolvedValueOnce({ error: 'Group name must be 120 characters or fewer' })
    renderTable()
    fireEvent.change(screen.getByLabelText('New group name'), { target: { value: 'x'.repeat(121) } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Group name must be 120 characters or fewer'))
    createClientGroup.mockResolvedValueOnce({ error: 'rate_limit_exceeded', message: 'Too many requests — wait 30 seconds.', retryAfter: 30 })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Too many requests — wait 30 seconds.'))
  })

  it('Rename swaps in an input, calls renameClientGroup(id, name) and updates the row', async () => {
    renderTable()
    fireEvent.click(inRow('Metro Retail', 'Rename'))
    const input = screen.getByLabelText('New name for Metro Retail')
    fireEvent.change(input, { target: { value: 'New' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(renameClientGroup).toHaveBeenCalledWith('g2', 'New'))
    await waitFor(() => expect(rowFor('New')).toBeTruthy())
    expect(screen.queryByLabelText('New name for Metro Retail')).toBeNull()
    expect(toast.success).toHaveBeenCalledWith('Group renamed')
  })

  it('opening the rename editor focuses its input; Enter saves', async () => {
    const user = userEvent.setup()
    renderTable()
    fireEvent.click(inRow('Metro Retail', 'Rename'))
    const input = screen.getByLabelText('New name for Metro Retail')
    expect(input).toHaveFocus()
    await user.clear(input)
    await user.type(input, 'New{Enter}')
    await waitFor(() => expect(renameClientGroup).toHaveBeenCalledWith('g2', 'New'))
    await waitFor(() => expect(rowFor('New')).toBeTruthy())
  })

  it('Escape cancels the rename editor without calling the action', async () => {
    const user = userEvent.setup()
    renderTable()
    fireEvent.click(inRow('Metro Retail', 'Rename'))
    await user.keyboard('{Escape}')
    expect(screen.queryByLabelText('New name for Metro Retail')).toBeNull()
    expect(renameClientGroup).not.toHaveBeenCalled()
  })

  it('mid-save, Escape and Cancel are inert and Cancel is disabled', async () => {
    const user = userEvent.setup()
    const slow = deferred<{ ok: true; name: string }>()
    renameClientGroup.mockReturnValueOnce(slow.promise)
    renderTable()
    fireEvent.click(inRow('Metro Retail', 'Rename'))
    await user.type(screen.getByLabelText('New name for Metro Retail'), '2{Enter}')
    await waitFor(() => expect(renameClientGroup).toHaveBeenCalledTimes(1))
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel).toBeDisabled()
    await user.keyboard('{Escape}')
    fireEvent.click(cancel)
    expect(screen.getByLabelText('New name for Metro Retail')).toBeInTheDocument()
    slow.resolve({ ok: true, name: 'Metro Retail2' })
    await waitFor(() => expect(screen.queryByLabelText('New name for Metro Retail')).toBeNull())
    expect(rowFor('Metro Retail2')).toBeTruthy()
  })

  it('Rename shows the returned error and keeps the editor open', async () => {
    renameClientGroup.mockResolvedValueOnce({ error: 'Another group already has that name.' })
    renderTable()
    fireEvent.click(inRow('Metro Retail', 'Rename'))
    fireEvent.change(screen.getByLabelText('New name for Metro Retail'), { target: { value: 'Ayala Properties' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Another group already has that name.'))
    expect(screen.getByText('Another group already has that name.', { selector: 'div' })).toBeInTheDocument()
    expect(screen.getByLabelText('New name for Metro Retail')).toBeInTheDocument()
  })

  it('Cancel leaves the rename editor without calling the action', () => {
    renderTable()
    fireEvent.click(inRow('Metro Retail', 'Rename'))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('New name for Metro Retail')).toBeNull()
    expect(renameClientGroup).not.toHaveBeenCalled()
  })

  it('Delete opens a confirm dialog with the group copy and only deletes on confirm', async () => {
    renderTable()
    fireEvent.click(inRow('Ayala Properties', 'Delete'))
    const dlg = await dialog()
    expect(within(dlg).getByRole('heading')).toHaveTextContent('Delete group Ayala Properties?')
    expect(dlg).toHaveTextContent('Its 2 companies stay, they just lose the group.')
    expect(deleteClientGroup).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteClientGroup).toHaveBeenCalledWith('g1'))
    await waitFor(() => expect(rowFor('Ayala Properties')).toBeUndefined())
    expect(toast.success).toHaveBeenCalledWith('Group deleted')
    expect(rowFor('Metro Retail')).toBeTruthy()
  })

  it('Delete of a vanished group shows the returned sentence and keeps the dialog flow closed', async () => {
    deleteClientGroup.mockResolvedValueOnce({ error: 'That group no longer exists. Reload.' })
    renderTable()
    fireEvent.click(inRow('Metro Retail', 'Delete'))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('That group no longer exists. Reload.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(rowFor('Metro Retail')).toBeTruthy()
  })

  it('a delete or rename of a vanished group refreshes once so the stale row self-heals', async () => {
    deleteClientGroup.mockResolvedValueOnce({ error: 'That group no longer exists. Reload.' })
    renderTable()
    fireEvent.click(inRow('Metro Retail', 'Delete'))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    renameClientGroup.mockResolvedValueOnce({ error: 'That group no longer exists. Reload.' })
    fireEvent.click(inRow('Ayala Properties', 'Rename'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(2))
  })

  it('the delete dialog keeps its title while closing (no empty name flash)', async () => {
    renderTable()
    fireEvent.click(inRow('Ayala Properties', 'Delete'))
    const dlg = await dialog()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteClientGroup).toHaveBeenCalled())
    expect(dlg).not.toHaveTextContent('Delete group ?')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('canEdit=false: no Add row, no Rename/Delete, no Action column', () => {
    renderTable(false)
    expect(screen.queryByLabelText('New group name')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^(Rename|Delete) / })).toBeNull()
    expect(screen.queryByText('Action')).toBeNull()
    expect(rowFor('Ayala Properties')).toBeTruthy()
  })

  it('a rejected action shows fixed retry text, one breadcrumb and one refresh', async () => {
    createClientGroup.mockRejectedValueOnce(new Error('boom: secret detail'))
    renderTable()
    fireEvent.change(screen.getByLabelText('New group name'), { target: { value: 'North' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const msg = 'Add failed — check your connection and try again. It may already be added.'
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(msg))
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'client-groups:add')
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/secret detail/)).toBeNull()
  })

  it('a rejected rename and delete use their own steps; a redirect rejection stays silent', async () => {
    renameClientGroup.mockRejectedValueOnce(new Error('x'))
    renderTable()
    fireEvent.click(inRow('Metro Retail', 'Rename'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'client-groups:rename'))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    deleteClientGroup.mockRejectedValueOnce(nextRedirect())
    fireEvent.click(inRow('Ayala Properties', 'Delete'))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteClientGroup).toHaveBeenCalled())
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected add with the server unreachable: no refresh, the connection toast is shown, the failure text and the typed name stay', async () => {
    ping.setReachable(false)
    createClientGroup.mockRejectedValueOnce(new Error('network'))
    renderTable()
    fireEvent.change(screen.getByLabelText('New group name'), { target: { value: 'North' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const msg = 'Add failed — check your connection and try again. It may already be added.'
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(msg))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(msg)
    expect(screen.getByLabelText('New group name')).toHaveValue('North')
  })

  it('a returned error after an unreachable rejection still re-reads (the earlier add may have landed)', async () => {
    ping.setReachable(false)
    createClientGroup.mockRejectedValueOnce(new Error('network'))
    renderTable()
    fireEvent.change(screen.getByLabelText('New group name'), { target: { value: 'North' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled())
    ping.setReachable(true)
    createClientGroup.mockResolvedValueOnce({ error: 'Group name is required' })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Group name is required'))
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
  })
})
