import { describe, it, expect, afterEach, beforeEach, beforeAll, vi } from 'vitest'
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))

const withdrawMovement = vi.fn()
const cancelMovement = vi.fn()
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  acknowledgeMovement: vi.fn(), approveBackToDutyMovement: vi.fn(), confirmBorrowedMovement: vi.fn(),
  flagMovement: vi.fn(), cancelMovement: (...a: unknown[]) => cancelMovement(...a), resubmitMovement: vi.fn(), deleteMovementReport: vi.fn(),
  withdrawMovement: (...a: unknown[]) => withdrawMovement(...a),
}))
const nudgeOverdueSupervisor = vi.fn()
vi.mock('@/app/dashboard/admin/deployment/guard-movement/tracker/nudge-actions', () => ({
  nudgeOverdueSupervisor: (...a: unknown[]) => nudgeOverdueSupervisor(...a),
}))

import MovementRowActions from '../MovementRowActions'

const Queue = () => (
  <MovementRowActions movementId="m1" movementType="on_leave" reviewStatus="pending" tab="queue" canEdit isSuperAdmin guardName="Juan" />
)
// Cancel and Withdraw are mutually exclusive in the status machine: an acknowledged row cancels.
const Acked = () => (
  <MovementRowActions movementId="m3" movementType="on_leave" reviewStatus="acknowledged" tab="queue" canEdit isSuperAdmin guardName="Juan" />
)
const Overdue = () => (
  <MovementRowActions movementId="m2" movementType="on_leave" reviewStatus="pending" tab="out-guards" isOverdue canEdit isSuperAdmin guardName="Juan" />
)

async function pick(name: RegExp, afterSetup?: () => void) {
  const user = userEvent.setup()
  afterSetup?.() // user-event installs its own navigator.clipboard stub in setup()
  await user.click(screen.getByRole('button', { name: 'Juan — on leave actions' }))
  await user.click(await screen.findByRole('menuitem', { name }))
}

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.hasPointerCapture) (Element.prototype as any).hasPointerCapture = () => false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.scrollIntoView) (Element.prototype as any).scrollIntoView = () => {}
})
let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the server answers; nudge / delete / recovery refreshes probe /api/public/ping first
  window.alert = vi.fn()
  window.prompt = vi.fn()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('MovementRowActions — toasts, never alert()', () => {
  it('withdraw opens an in-app reason dialog, never window.prompt, and runs nothing yet', async () => {
    render(<Queue />)
    await pick(/withdraw/i)
    expect(await screen.findByRole('dialog')).toHaveTextContent('Withdrawn')
    // The withdrawer IS the submitter, so the reviewer-facing default placeholder would read wrong.
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', 'Required — why you are withdrawing this report')
    expect(window.prompt).not.toHaveBeenCalled()
    expect(withdrawMovement).not.toHaveBeenCalled()
  })

  it('withdraw blocks an empty or too-short reason inside the dialog (Confirm disabled, nothing runs)', async () => {
    render(<Queue />)
    await pick(/withdraw/i)
    const confirm = await screen.findByRole('button', { name: 'Confirm' })
    expect(confirm).toBeDisabled()
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: '   ' } })
    expect(confirm).toBeDisabled()
    fireEvent.change(box, { target: { value: 'ab' } })
    expect(confirm).toBeDisabled()
    fireEvent.click(confirm)
    expect(withdrawMovement).not.toHaveBeenCalled()
    fireEvent.change(box, { target: { value: ' abc ' } })
    expect(confirm).toBeEnabled()
  })

  it('withdraw Cancel and Escape run nothing and close the dialog', async () => {
    render(<Queue />)
    await pick(/withdraw/i)
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await pick(/withdraw/i)
    await screen.findByRole('dialog')
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(withdrawMovement).not.toHaveBeenCalled()
  })

  it('a long-enough withdraw reason is sent trimmed (no toast)', async () => {
    withdrawMovement.mockResolvedValue({ ok: true })
    render(<Queue />)
    await pick(/withdraw/i)
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: '  Guard resigned ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(withdrawMovement).toHaveBeenCalledWith({ id: 'm1', reason: 'Guard resigned' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('cancel opens the same in-app dialog (reason optional), never window.prompt', async () => {
    cancelMovement.mockResolvedValue({ ok: true })
    render(<Acked />)
    await pick(/cancel/i)
    const confirm = await screen.findByRole('button', { name: 'Confirm' })
    expect(confirm).toBeEnabled()
    expect(window.prompt).not.toHaveBeenCalled()
    fireEvent.click(confirm)
    await waitFor(() => expect(cancelMovement).toHaveBeenCalledWith({ id: 'm3', fromStatus: 'acknowledged', reason: undefined }))
  })

  // Failure caught: the shortcut cancelling an approved return on the page's stale 'guard is on duty' reading (the server must re-check).
  it('Close request (already on duty) asks the server to re-check the guard, and shows its refusal', async () => {
    cancelMovement.mockResolvedValue({ ok: false, error: 'This guard is no longer back on duty, so the request was left open.' })
    render(<MovementRowActions movementId="m4" movementType="request_back_to_duty" reviewStatus="approved_back_to_duty" tab="queue" canEdit isSuperAdmin guardName="Juan" guardAlreadyOnDuty />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /^Close request/ })) // the Queue's main button for this row, not a menu item
    await waitFor(() => expect(cancelMovement).toHaveBeenCalledWith(expect.objectContaining({
      id: 'm4', fromStatus: 'approved_back_to_duty', reason: 'Guard already back on duty', closeIfGuardOnDuty: true,
    })))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This guard is no longer back on duty, so the request was left open.'))
  })

  it('cancel Escape runs nothing', async () => {
    render(<Acked />)
    await pick(/cancel/i)
    await screen.findByRole('dialog')
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(cancelMovement).not.toHaveBeenCalled()
  })

  it('a nudge that returns an error toasts it, does not refresh, never alerts', async () => {
    nudgeOverdueSupervisor.mockResolvedValue({ error: 'No detachment on record to notify.' })
    render(<Overdue />)
    await pick(/nudge supervisor/i)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No detachment on record to notify.'))
    expect(window.alert).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a nudge that throws gets neutral copy + a breadcrumb + a repaint (never the raw message); a redirect stays silent', async () => {
    const NEUTRAL = 'Nudge failed — check your connection and try again. The supervisor may already have been notified.'
    nudgeOverdueSupervisor.mockRejectedValueOnce(new Error('relation "overdue_supervisor_nudges" does not exist'))
    const { unmount } = render(<Overdue />)
    await pick(/nudge supervisor/i)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(NEUTRAL))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'movements:nudge')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    unmount()

    vi.clearAllMocks()
    nudgeOverdueSupervisor.mockRejectedValueOnce(Object.assign(new Error('An error occurred in the Server Components render.'), { digest: '123' }))
    const second = render(<Overdue />)
    await pick(/nudge supervisor/i)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(NEUTRAL))
    second.unmount()

    vi.clearAllMocks()
    nudgeOverdueSupervisor.mockRejectedValueOnce(nextRedirect())
    render(<Overdue />)
    await pick(/nudge supervisor/i)
    await waitFor(() => expect(nudgeOverdueSupervisor).toHaveBeenCalledTimes(1))
    expect(toast.error).not.toHaveBeenCalled()
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('a nudge that throws with the server unreachable: no router.refresh, the connection toast is shown, the fixed failure text stays', async () => {
    const NEUTRAL = 'Nudge failed — check your connection and try again. The supervisor may already have been notified.'
    ping.setReachable(false)
    nudgeOverdueSupervisor.mockRejectedValueOnce(new Error('Failed to fetch'))
    render(<Overdue />)
    await pick(/nudge supervisor/i)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(NEUTRAL))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a failed clipboard write toasts the failure, never alerts, and does not flash "Copied!"', async () => {
    render(<Queue />)
    await pick(/copy details/i, () => {
      vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'))
    })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Copy failed — your browser may not allow clipboard access'))
    expect(window.alert).not.toHaveBeenCalled()
    expect(screen.queryByText('Copied!')).toBeNull()
  })
})
