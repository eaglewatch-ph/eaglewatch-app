import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import userEvent from '@testing-library/user-event'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'
import { idofLine } from '@/lib/post-proposals/test-fixtures'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const actions = vi.hoisted(() => ({
  updateIdof: vi.fn(), deleteIdof: vi.fn(), duplicateIdof: vi.fn(), flagIdof: vi.fn(), unflagIdof: vi.fn(),
}))
vi.mock('../actions', () => actions)
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const refresh = vi.hoisted(() => vi.fn())
const DELETE_REJECTED = 'Delete failed — check your connection and try again. It may already be deleted.'
const UNFLAG_REJECTED = 'Clearing the flag failed — check your connection and try again. It may already be cleared.'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/clients/detachments/site/idofs',
}))

import IdofRowActions from '../IdofRowActions'

const PATHNAME = '/dashboard/admin/clients/detachments/site/idofs'
const rowA = { ...idofLine({ ds: 1 }), id: 'idof-a' }
const rowB = { ...idofLine({ ds: 2 }), id: 'idof-b' }
const flagged = { ...idofLine({ ds: 1 }), id: 'idof-f', flag_missing_data_reason: 'Missing IDOF number' }

const row = (e: typeof rowA) => <IdofRowActions detachmentId="site" detachmentName="Site" entry={e} />

// Radix DropdownMenu opens on pointerdown — fireEvent.click never opens it in jsdom.
async function openMenu(index = 0) {
  const user = userEvent.setup()
  await user.click(screen.getAllByRole('button', { name: /^IDOF .+ from \d{4}-\d{2}-\d{2} actions$/, hidden: true })[index])
  return user
}
async function openDeleteFor(index = 0) {
  const user = await openMenu(index)
  await user.click(await screen.findByRole('menuitem', { name: 'Delete' }))
}
async function openUnflag() {
  const user = await openMenu()
  await user.click(await screen.findByRole('menuitem', { name: /View Flag Reason/ }))
  await user.click(await screen.findByRole('button', { name: 'Unflag (Admin)' }))
}

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.hasPointerCapture) (Element.prototype as any).hasPointerCapture = () => false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.scrollIntoView) (Element.prototype as any).scrollIntoView = () => {}
})
let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
  actions.deleteIdof.mockResolvedValue({ deleted: true })
  actions.unflagIdof.mockResolvedValue(undefined)
  window.history.pushState({}, '', PATHNAME)
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('IdofRowActions delete confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    render(row(rowA))
    await openDeleteFor()
    const dlg = await dialog()
    expect(within(dlg).getByRole('heading')).toHaveTextContent(/^Delete this IDOF entry\?$/)
    expect(dlg).toHaveTextContent('This cannot be undone.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(actions.deleteIdof).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and writes no URL param', async () => {
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    render(row(rowA))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(actions.deleteIdof).not.toHaveBeenCalled()
    expect(replaceSpy).not.toHaveBeenCalled()
  })

  it('Confirm deletes ONLY the clicked row, tags idofSaved via a shallow write, and closes', async () => {
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    render(<>{row(rowA)}{row(rowB)}</>)
    await openDeleteFor(1)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(replaceSpy).toHaveBeenCalled())
    expect(actions.deleteIdof).toHaveBeenCalledTimes(1)
    expect(actions.deleteIdof).toHaveBeenCalledWith('site', 'idof-b')
    const url = new URL(String(replaceSpy.mock.calls[0][2]), window.location.origin)
    expect(url.searchParams.get('idofSaved')).toBe('site')
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call; settles when released', async () => {
    const slow = deferred<{ deleted: boolean }>()
    actions.deleteIdof.mockReturnValue(slow.promise)
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    render(row(rowA))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(actions.deleteIdof).toHaveBeenCalledTimes(1)
    expect(replaceSpy).not.toHaveBeenCalled()
    slow.resolve({ deleted: true })
    await waitFor(() => expect(replaceSpy).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('{ deleted: false } is an INFO toast — not a success, no idofSaved param', async () => {
    actions.deleteIdof.mockResolvedValue({ deleted: false })
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    render(row(rowA))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledTimes(1))
    expect(toast.info.mock.calls[0][0]).toMatch(/^Nothing was deleted — this IDOF line is owned by an augmentation report or was already removed/)
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(replaceSpy).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a REJECTED delete with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays; "nothing deleted" after it still refreshes once', async () => {
    ping.setReachable(false)
    actions.deleteIdof.mockRejectedValueOnce(new Error('network'))
    render(row(rowA))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    // the server is back; the retry deletes nothing (nothing revalidated): the owed refresh still runs
    ping.setReachable(true)
    actions.deleteIdof.mockResolvedValueOnce({ deleted: false })
    await openDeleteFor()
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.info).toHaveBeenCalled())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a REJECTED call toasts the fixed sentence (never the caught text), records it, re-reads once, closes, writes no param, and a retry works', async () => {
    actions.deleteIdof.mockRejectedValueOnce(new Error('Read-only access for your classification'))
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    render(row(rowA))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Read-only access'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:delete-idof')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(replaceSpy).not.toHaveBeenCalled()
    await openDeleteFor()
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(replaceSpy).toHaveBeenCalled())
    expect(actions.deleteIdof).toHaveBeenCalledTimes(2)
  })

  it('a non-Error rejection shows the same fixed sentence', async () => {
    actions.deleteIdof.mockRejectedValueOnce('boom')
    render(row(rowA))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
  })

  it('a NEXT_REDIRECT rejection toasts nothing and closes the dialog', async () => {
    actions.deleteIdof.mockRejectedValueOnce(nextRedirect())
    render(row(rowA))
    await openDeleteFor()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(actions.deleteIdof).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
  })

})

describe('IdofRowActions unflag confirmation', () => {
  it('opens the confirm over the closed FlagDialog: alertdialog present, FlagDialog gone, nothing called, never window.confirm', async () => {
    render(row(flagged))
    await openUnflag()
    const dlg = await dialog()
    expect(within(dlg).getByRole('heading')).toHaveTextContent(/^Clear the missing-data flag on this IDOF\?$/)
    await waitFor(() => expect(screen.queryByRole('dialog', { hidden: true })).toBeNull())
    expect(screen.queryByText('Flagged: Missing Data')).toBeNull()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(actions.unflagIdof).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    render(row(flagged))
    await openUnflag()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(actions.unflagIdof).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('Confirm clears the flag on the right row and toasts success', async () => {
    render(row(flagged))
    await openUnflag()
    fireEvent.click(await dialogBtn('Clear flag'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Missing-data flag cleared'))
    expect(actions.unflagIdof).toHaveBeenCalledTimes(1)
    expect(actions.unflagIdof).toHaveBeenCalledWith('site', 'idof-f')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call; settles when released', async () => {
    const slow = deferred<undefined>()
    actions.unflagIdof.mockReturnValue(slow.promise)
    render(row(flagged))
    await openUnflag()
    fireEvent.click(await dialogBtn('Clear flag'))
    const pending = await dialogBtn('Clearing…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(actions.unflagIdof).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve(undefined)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Missing-data flag cleared'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a REJECTED unflag with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays', async () => {
    ping.setReachable(false)
    actions.unflagIdof.mockRejectedValueOnce(new Error('network'))
    render(row(flagged))
    await openUnflag()
    fireEvent.click(await dialogBtn('Clear flag'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNFLAG_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('a REJECTED call toasts the fixed sentence (never the caught text), records it, re-reads once, closes, no success, and a retry works', async () => {
    actions.unflagIdof.mockRejectedValueOnce(new Error('Could not clear the missing-data flag — reload and try again.'))
    render(row(flagged))
    await openUnflag()
    fireEvent.click(await dialogBtn('Clear flag'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNFLAG_REJECTED))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('missing-data flag'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:unflag-idof')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
    await openUnflag()
    await clickWhenEnabled(confirmBtn('Clear flag'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Missing-data flag cleared'))
    expect(actions.unflagIdof).toHaveBeenCalledTimes(2)
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    actions.unflagIdof.mockRejectedValueOnce(new Error(''))
    render(row(flagged))
    await openUnflag()
    fireEvent.click(await dialogBtn('Clear flag'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNFLAG_REJECTED))
  })

  it('a NEXT_REDIRECT rejection toasts nothing and closes the dialog', async () => {
    actions.unflagIdof.mockRejectedValueOnce(nextRedirect())
    render(row(flagged))
    await openUnflag()
    fireEvent.click(await dialogBtn('Clear flag'))
    await waitFor(() => expect(actions.unflagIdof).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })
})
