// bulkMarkReturned no longer revalidatePath(), so the confirm dialog's router.refresh()
// is the ONLY repaint of the tracker worklist after a bulk "Mark returned". Pin it:
// exactly one refresh after every completed batch (a per-row error can follow a committed
// insert whose response was lost, so even all-rows-failed may have written), none when the
// action refuses before attempting any row, and one when the call itself rejects.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { SafeRefreshSettler } from '@/components/offline/SafeRefreshSettler'
import { renderHook } from '@testing-library/react'

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn(), dismiss: vi.fn() }))
vi.mock('sonner', () => ({ toast }))
const actions = vi.hoisted(() => ({ bulkMarkReturned: vi.fn() }))
vi.mock('../mark-returned-actions', () => actions)
// Advisory training warnings are not under test.
const getWarnings = vi.hoisted(() => vi.fn())
vi.mock('../../actions', () => ({ getTrainingWarningsForGuards: getWarnings }))

import { MarkReturnedConfirmDialog } from '../MarkReturnedBar'
import type { MarkReturnTarget } from '../mark-returned'

const targets: MarkReturnTarget[] = [
  { guardId: 'g1', guardName: 'Dela Cruz, Juan', guardCode: 'G-1', detachmentId: 'd1', detachmentName: 'Alpha' },
  { guardId: 'g2', guardName: 'Reyes, Ana', guardCode: 'G-2', detachmentId: 'd2', detachmentName: 'Beta' },
]

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
  refresh.mockReset()
  for (const f of Object.values(toast)) f.mockReset()
  actions.bulkMarkReturned.mockReset()
  getWarnings.mockReset()
  getWarnings.mockResolvedValue({ ok: true, warnings: {} })
})
afterEach(() => { cleanup(); resetSafeRefresh() })

async function confirm() {
  render(<MarkReturnedConfirmDialog targets={targets} onCancel={vi.fn()} onDone={vi.fn()} />)
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /File 2 Assignment Orders/ }))
  })
  await screen.findByText('Filing complete')
}

describe('MarkReturnedConfirmDialog — repaint after the bulk call', () => {
  it('all returned: calls the action with the targets and refreshes exactly once', async () => {
    actions.bulkMarkReturned.mockResolvedValue({
      ok: true,
      results: [{ guardId: 'g1', ok: true }, { guardId: 'g2', ok: true }],
    })
    await confirm()
    expect(actions.bulkMarkReturned).toHaveBeenCalledTimes(1)
    expect(actions.bulkMarkReturned).toHaveBeenCalledWith(targets)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('partly returned: still refreshes once (some guards changed)', async () => {
    actions.bulkMarkReturned.mockResolvedValue({
      ok: true,
      results: [{ guardId: 'g1', ok: true }, { guardId: 'g2', ok: false, error: 'No detachment' }],
    })
    await confirm()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('every row failed (succeeded 0, failed N): an insert may have committed with a lost response — still one refresh', async () => {
    actions.bulkMarkReturned.mockResolvedValue({
      ok: true,
      results: [{ guardId: 'g1', ok: false, error: 'x' }, { guardId: 'g2', ok: false, error: 'y' }],
    })
    await confirm()
    expect(refresh).toHaveBeenCalledTimes(1)
    // per-row returned errors keep their "First error:" label
    expect(screen.getByText('First error: x')).toBeTruthy()
  })

  it('top-level refusal { ok:false }: shows the error, no refresh (no row was attempted)', async () => {
    actions.bulkMarkReturned.mockResolvedValue({ ok: false, error: 'Not allowed' })
    await confirm()
    expect(screen.getByText('Not allowed')).toBeTruthy()
    expect(screen.queryByText(/First error/)).toBeNull() // a whole-call message, not a per-row "first error"
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('the call rejects: message shown and one refresh (some guards may have been returned)', async () => {
    actions.bulkMarkReturned.mockRejectedValue(new Error('network'))
    await confirm()
    expect(screen.getByText(/Mark returned failed — check your connection and try again\. Some guards may already be marked returned\./)).toBeTruthy()
    // the family message stands on its own — no "First error:" prefix
    expect(screen.queryByText(/First error/)).toBeNull()
    expect(screen.getByText(/^Mark returned failed — check your connection and try again\. Some guards may already be marked returned\.$/)).toBeTruthy() // anchored: nothing before it
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy())
  })

  it('the call rejects with the server unreachable: no router.refresh, the connection toast is shown, the fixed message stays', async () => {
    ping.setReachable(false)
    actions.bulkMarkReturned.mockRejectedValue(new Error('network'))
    await confirm()
    expect(screen.getByText(/^Mark returned failed — check your connection and try again\. Some guards may already be marked returned\.$/)).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('MarkReturnedConfirmDialog — advisory read answering after the dialog closed', () => {
  it('leaves an owed refresh to the settler: the closed dialog does not clear it, and the page still refreshes once the server is back', async () => {
    render(<SafeRefreshSettler />)
    // An earlier rejected save (another dialog) owed a refresh and unmounted with the server down: handed off to the settler.
    ping.setReachable(false)
    const earlier = renderHook(() => useSafeRefresh())
    await act(async () => { await earlier.result.current({ message: 'unsaved' }) })
    earlier.unmount()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    // This dialog opens, its advisory read is slow, and the dialog closes before it answers.
    toast.dismiss.mockClear()
    let answerRead!: (v: unknown) => void
    getWarnings.mockReturnValueOnce(new Promise((resolve) => { answerRead = resolve }))
    const view = render(<MarkReturnedConfirmDialog targets={targets} onCancel={vi.fn()} onDone={vi.fn()} />)
    view.unmount()
    await act(async () => { answerRead({ ok: true, warnings: {} }); await Promise.resolve() })
    await settleProbes()
    expect(toast.dismiss).not.toHaveBeenCalled() // the closed dialog's read did not run noteServerReached() (it would clear the shared owed state)
    // The server comes back: the settler still has the refresh the rejected save owed.
    ping.setReachable(true)
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})
