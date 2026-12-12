import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const routerRefresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: routerRefresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const DEACTIVATE_REJECTED = 'Deactivate failed — check your connection and try again. It may already be deactivated.'

const SAVE_REJECTED = 'Save failed — check your connection and try again. It may already be saved.'
const MOVE_REJECTED = 'Move failed — check your connection and try again. It may already be moved.'

const deactivateDetachmentPost = vi.fn()
const updateDetachmentPost = vi.fn()
const moveDetachmentPost = vi.fn()
vi.mock('../actions', () => ({
  updateDetachmentPost: (...a: unknown[]) => updateDetachmentPost(...a),
  moveDetachmentPost: (...a: unknown[]) => moveDetachmentPost(...a),
  deactivateDetachmentPost: (...a: unknown[]) => deactivateDetachmentPost(...a),
}))
vi.mock('@/components/ui/DaysActivePopover', () => ({ DaysActivePopover: () => null }))

import { PostRowEditor } from '../PostRowEditor'

const post = (id: string, name: string) => ({
  id, post_code: `C-${id}`, post_name: name, display_order: 1, shift_filter: 'DS' as const, command_role: null,
  days_active: ['monday'], post_type: 'permanent' as const, is_active: true, updated_at: `ts-${id}`,
  area_id: null, ds_start: null, ds_end: null, ns_start: null, ns_end: null,
})
const P1 = post('p1', 'Main Gate')
const P2 = post('p2', 'Back Lot')
const renderRows = () => render(
  <table><tbody>
    <PostRowEditor post={P1} isFirst isLast={false} />
    <PostRowEditor post={P2} isFirst={false} isLast />
  </tbody></table>,
)
// While the dialog is open the page behind it is aria-hidden, so look the trigger up with hidden:true.
const deactivateTriggerFor = (i: number) => () => screen.getAllByRole('button', { name: 'Deactivate', hidden: true })[i]
const openDeactivateFor = (i: number) => { renderRows(); fireEvent.click(deactivateTriggerFor(i)()) }

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
  deactivateDetachmentPost.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('PostRowEditor deactivate confirmation', () => {
  it('opens an in-app alertdialog naming the post, never window.confirm, and does nothing yet', async () => {
    openDeactivateFor(1)
    const dlg = await dialog()
    expect(within(dlg).getByRole('heading')).toHaveTextContent('Deactivate post "Back Lot"?')
    expect(dlg).toHaveTextContent('Historical DARs keep their reference.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deactivateDetachmentPost).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    openDeactivateFor(0)
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deactivateDetachmentPost).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('Confirm deactivates ONLY the clicked row (with its own optimistic-lock stamp) and toasts', async () => {
    openDeactivateFor(1)
    fireEvent.click(await dialogBtn('Deactivate'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Post deactivated'))
    expect(deactivateDetachmentPost).toHaveBeenCalledTimes(1)
    expect(deactivateDetachmentPost).toHaveBeenCalledWith('p2', 'ts-p2')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call; settles when released', async () => {
    const slow = deferred<{ ok: true }>()
    deactivateDetachmentPost.mockReturnValue(slow.promise)
    openDeactivateFor(0)
    fireEvent.click(await dialogBtn('Deactivate'))
    const pending = await dialogBtn('Deactivating…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(deactivateDetachmentPost).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Post deactivated'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned optimistic-lock error stays inline in the row, toasts, closes, and a retry works', async () => {
    deactivateDetachmentPost.mockResolvedValueOnce({ error: 'Another admin edited this post. Refresh and try again.' })
    openDeactivateFor(0)
    fireEvent.click(await dialogBtn('Deactivate'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Another admin edited this post. Refresh and try again.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('Another admin edited this post. Refresh and try again.', { selector: 'div' })).toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(deactivateTriggerFor(0))
    await clickWhenEnabled(confirmBtn('Deactivate'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Post deactivated'))
    expect(deactivateDetachmentPost).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('Another admin edited this post. Refresh and try again.')).toBeNull()
  })

  it('a REJECTED call toasts the fixed sentence (not the caught text), shows it inline, closes, and a retry works', async () => {
    deactivateDetachmentPost.mockRejectedValueOnce(new Error('Failed to fetch'))
    openDeactivateFor(0)
    fireEvent.click(await dialogBtn('Deactivate'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DEACTIVATE_REJECTED))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText(DEACTIVATE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    expect(screen.queryByText(/Failed to fetch/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:deactivate-post')
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    await clickWhenEnabled(deactivateTriggerFor(0))
    await clickWhenEnabled(confirmBtn('Deactivate'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Post deactivated'))
  })

  it('a REJECTED call with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays; a returned error after it still refreshes once', async () => {
    ping.setReachable(false)
    deactivateDetachmentPost.mockRejectedValueOnce(new Error('network'))
    openDeactivateFor(0)
    fireEvent.click(await dialogBtn('Deactivate'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DEACTIVATE_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
    expect(screen.getByText(DEACTIVATE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    // the server is back; the retry comes back with a returned error (nothing revalidated): the owed refresh still runs
    ping.setReachable(true)
    deactivateDetachmentPost.mockResolvedValueOnce({ error: 'Another admin edited this post. Refresh and try again.' })
    await clickWhenEnabled(deactivateTriggerFor(0))
    await clickWhenEnabled(confirmBtn('Deactivate'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Another admin edited this post. Refresh and try again.'))
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    deactivateDetachmentPost.mockRejectedValueOnce(new Error(''))
    openDeactivateFor(0)
    fireEvent.click(await dialogBtn('Deactivate'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DEACTIVATE_REJECTED))
  })

  it('a NEXT_REDIRECT rejection toasts nothing, shows no inline error, and closes the dialog', async () => {
    deactivateDetachmentPost.mockRejectedValueOnce(nextRedirect())
    openDeactivateFor(0)
    fireEvent.click(await dialogBtn('Deactivate'))
    await waitFor(() => expect(deactivateDetachmentPost).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByText(/NEXT_REDIRECT/)).toBeNull()
  })

  it('the Deactivate trigger stays disabled while the deactivate runs, and re-enables once it settles', async () => {
    const slow = deferred<{ ok: true }>()
    deactivateDetachmentPost.mockReturnValue(slow.promise)
    openDeactivateFor(0)
    fireEvent.click(await dialogBtn('Deactivate'))
    await dialogBtn('Deactivating…')
    expect(deactivateTriggerFor(0)()).toBeDisabled()
    slow.resolve({ ok: true })
    await waitFor(() => expect(deactivateTriggerFor(0)()).toBeEnabled())
  })
})

describe('PostRowEditor Save / Move rejections (a dropped connection must not reach the error boundary)', () => {
  // Row 0 has two text inputs (code, name); typing in the name makes the row dirty so Save enables.
  const editName = () => fireEvent.change(screen.getAllByRole('textbox')[1], { target: { value: 'Edited Gate' } })
  const nameInput = () => screen.getAllByRole('textbox')[1] as HTMLInputElement
  const saveBtn = () => screen.getAllByRole('button', { name: 'Save' })[0]

  it('a REJECTED Save keeps the typed edits, shows the fixed sentence (not the caught text), leaves a breadcrumb, refreshes once and unlocks', async () => {
    updateDetachmentPost.mockRejectedValueOnce(new Error('Failed to fetch'))
    renderRows()
    editName()
    fireEvent.click(saveBtn())
    expect(await screen.findByText(SAVE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    expect(screen.queryByText(/Failed to fetch/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:update-post')
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    expect(nameInput().value).toBe('Edited Gate')
    await waitFor(() => expect(saveBtn()).toBeEnabled())
  })

  it('a REJECTED Save with the server unreachable: no refresh, the unsaved-edits toast is shown, the sentence and the edits stay', async () => {
    ping.setReachable(false)
    updateDetachmentPost.mockRejectedValueOnce(new Error('network'))
    renderRows()
    editName()
    fireEvent.click(saveBtn())
    expect(await screen.findByText(SAVE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
    expect(nameInput().value).toBe('Edited Gate')
    expect(screen.getByText(SAVE_REJECTED, { selector: 'div' })).toBeInTheDocument()
  })

  it('a NEXT_REDIRECT rejection on Save shows nothing and refreshes nothing', async () => {
    updateDetachmentPost.mockRejectedValueOnce(nextRedirect())
    renderRows()
    editName()
    fireEvent.click(saveBtn())
    await waitFor(() => expect(updateDetachmentPost).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(screen.queryByText(SAVE_REJECTED)).toBeNull()
    expect(screen.queryByText(/NEXT_REDIRECT/)).toBeNull()
    expect(routerRefresh).not.toHaveBeenCalled()
  })

  it('a REJECTED Move shows the fixed sentence, leaves a breadcrumb, refreshes once and unlocks', async () => {
    moveDetachmentPost.mockRejectedValueOnce(new Error('Failed to fetch'))
    renderRows()
    fireEvent.click(screen.getAllByRole('button', { name: 'Move down' })[0])
    expect(await screen.findByText(MOVE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    expect(screen.queryByText(/Failed to fetch/)).toBeNull()
    expect(moveDetachmentPost).toHaveBeenCalledWith('p1', 'down')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:move-post')
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Move down' })[0]).toBeEnabled())
    // the retry the sentence asks for: once it succeeds the sentence must go (the row survives the revalidation, keyed by post id)
    moveDetachmentPost.mockResolvedValueOnce({ ok: true })
    fireEvent.click(screen.getAllByRole('button', { name: 'Move down' })[0])
    await waitFor(() => expect(moveDetachmentPost).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByText(MOVE_REJECTED)).toBeNull())
  })

  it('a REJECTED Move with the server unreachable: no refresh, the connection toast is shown, the sentence stays', async () => {
    ping.setReachable(false)
    moveDetachmentPost.mockRejectedValueOnce(new Error('network'))
    renderRows()
    fireEvent.click(screen.getAllByRole('button', { name: 'Move down' })[0])
    expect(await screen.findByText(MOVE_REJECTED, { selector: 'div' })).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(routerRefresh).not.toHaveBeenCalled()
    expect(screen.getByText(MOVE_REJECTED, { selector: 'div' })).toBeInTheDocument()
  })
})
