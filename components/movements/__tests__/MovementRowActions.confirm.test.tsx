import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { clickWhenEnabled, confirmBtn, deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const refresh = vi.fn()
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const PROVIDER_MAYBE = 'That change failed — check your connection and try again. It may already be saved.'
const DELETE_MAYBE = 'Delete failed — check your connection and try again. It may already be deleted.'
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

const deleteMovementReport = vi.fn()
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  acknowledgeMovement: vi.fn(), approveBackToDutyMovement: vi.fn(), confirmBorrowedMovement: vi.fn(),
  flagMovement: vi.fn(), withdrawMovement: vi.fn(), cancelMovement: vi.fn(), resubmitMovement: vi.fn(),
  deleteMovementReport: (...a: unknown[]) => deleteMovementReport(...a),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/tracker/nudge-actions', () => ({ nudgeOverdueSupervisor: vi.fn() }))

// The REAL optimistic provider drives the provider path; this only records what the
// component hands to runOptimistic (the optimistic move + the thunk).
const runSpy = vi.fn()
vi.mock('@/components/admin/queue-page/QueueOptimisticContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/admin/queue-page/QueueOptimisticContext')>()
  return {
    ...actual,
    useQueueOptimistic: () => {
      const api = actual.useQueueOptimistic()
      return api && { ...api, runOptimistic: (...a: Parameters<typeof api.runOptimistic>) => { runSpy(...a); return api.runOptimistic(...a) } }
    },
  }
})

import MovementRowActions from '../MovementRowActions'
import { QueueOptimisticProvider } from '@/components/admin/queue-page/QueueOptimisticContext'

const Row = () => (
  <MovementRowActions
    movementId="m1" movementType="on_leave" reviewStatus="pending" tab="records"
    canEdit isSuperAdmin guardName="Juan Dela Cruz"
  />
)
const withProvider = (ui: ReactNode) => <QueueOptimisticProvider>{ui}</QueueOptimisticProvider>

const user = () => userEvent.setup()
const menuTrigger = () => screen.getByRole('button', { name: /^Juan Dela Cruz — .+ actions$/ })
const menuDelete = async () => screen.findByRole('menuitem', { name: /Delete/ })
// Open the menu, pick Delete → the confirm dialog (the menu closes on select).
async function openConfirm(u: ReturnType<typeof user>) {
  await u.click(menuTrigger())
  await u.click(await menuDelete())
  return dialog()
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
  deleteMovementReport.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
  window.alert = vi.fn()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe.each([
  ['provider path', true],
  ['fallback path (no provider)', false],
] as const)('MovementRowActions delete confirmation — %s', (_name, provided) => {
  const renderIt = () => render(provided ? withProvider(<Row />) : <Row />)

  it('opens an in-app alertdialog (outside the menu), never window.confirm, and does nothing yet', async () => {
    renderIt()
    const dlg = await openConfirm(user())
    expect(dlg).toHaveTextContent('Delete this movement report?')
    expect(dlg).toHaveTextContent('This cannot be undone.')
    // the menu has closed on select; the dialog survives because it is not inside it
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteMovementReport).not.toHaveBeenCalled()
    expect(runSpy).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    renderIt()
    await openConfirm(user())
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteMovementReport).not.toHaveBeenCalled()
    expect(runSpy).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('Escape closes the confirm and runs nothing', async () => {
    renderIt()
    await openConfirm(user())
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteMovementReport).not.toHaveBeenCalled()
  })
})

describe('MovementRowActions delete confirmation — provider path (optimistic hand-off)', () => {
  const renderIt = () => render(withProvider(<Row />))

  it('Confirm CLOSES the dialog at once and hands the delete to runOptimistic with { rowId, to: null }', async () => {
    const slow = deferred<{ ok: true }>()
    deleteMovementReport.mockReturnValueOnce(slow.promise)
    renderIt()
    await openConfirm(user())
    fireEvent.click(await dialogBtn('Delete'))
    // the optimistic removal is the pending state: no dialog left waiting on the server
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(runSpy).toHaveBeenCalledTimes(1)
    expect(runSpy.mock.calls[0][0]).toEqual({ rowId: 'm1', to: null })
    await waitFor(() => expect(deleteMovementReport).toHaveBeenCalledTimes(1))
    expect(deleteMovementReport).toHaveBeenCalledWith('m1')
    expect(toast.error).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    await act(async () => { slow.resolve({ ok: true }) })
    // the provider repaints on success
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('a returned error gets exactly ONE toast — the provider\'s — and a retry works', async () => {
    const slow = deferred<{ ok: false; error: string }>()
    deleteMovementReport.mockReturnValueOnce(slow.promise)
    renderIt()
    const u = user()
    await openConfirm(u)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await act(async () => { slow.resolve({ ok: false, error: 'Denied' }) })
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error.mock.calls[0][0]).toBe('Denied')
    expect(window.alert).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()

    await openConfirm(u)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(deleteMovementReport).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('a rejected call gets exactly ONE toast — the provider\'s — with the fixed sentence, ONE refresh, and a retry works', async () => {
    deleteMovementReport.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderIt()
    const u = user()
    await openConfirm(u)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error.mock.calls[0][0]).toBe(PROVIDER_MAYBE)
    expect(window.alert).not.toHaveBeenCalled()
    // the write may have landed: the provider repaints once (a returned refusal above does not)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'queue:optimistic')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())

    await openConfirm(u)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(deleteMovementReport).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
    expect(toast.error).toHaveBeenCalledTimes(1)
  })
})

describe('MovementRowActions delete confirmation — fallback path (no provider)', () => {
  const renderIt = () => render(<Row />)
  const runningDialog = () => screen.getByRole('alertdialog')

  it('stays pending on a slow server: pending label, buttons disabled, Escape ignored, no second call; then toasts and refreshes', async () => {
    const slow = deferred<{ ok: true }>()
    deleteMovementReport.mockReturnValueOnce(slow.promise)
    renderIt()
    await openConfirm(user())
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(runningDialog()).toBeInTheDocument()
    expect(deleteMovementReport).toHaveBeenCalledTimes(1)
    expect(deleteMovementReport).toHaveBeenCalledWith('m1')
    expect(runSpy).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    await act(async () => { slow.resolve({ ok: true }) })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Movement report deleted'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('a returned error toasts it (no alert), closes, does not refresh, and a retry works', async () => {
    deleteMovementReport.mockResolvedValueOnce({ ok: false, error: 'Denied' })
    renderIt()
    const u = user()
    await openConfirm(u)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Denied'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(window.alert).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()

    await openConfirm(u)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Movement report deleted'))
    expect(deleteMovementReport).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a returned error with no message falls back to "Action failed."', async () => {
    deleteMovementReport.mockResolvedValueOnce({ ok: false })
    renderIt()
    await openConfirm(user())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Action failed.'))
  })

  it('a rejected call shows the fixed sentence, records the breadcrumb, refreshes once, closes, and a retry works', async () => {
    deleteMovementReport.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderIt()
    const u = user()
    await openConfirm(u)
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_MAYBE))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'movements:delete')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()

    await openConfirm(u)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Movement report deleted'))
    expect(deleteMovementReport).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
  })

  it('a rejected call with the server unreachable: no router.refresh, the connection toast is shown, the fixed sentence stays', async () => {
    ping.setReachable(false)
    deleteMovementReport.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderIt()
    await openConfirm(user())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_MAYBE))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    deleteMovementReport.mockRejectedValueOnce('boom')
    renderIt()
    await openConfirm(user())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_MAYBE))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no refresh, dialog closes', async () => {
    deleteMovementReport.mockRejectedValueOnce(nextRedirect())
    renderIt()
    await openConfirm(user())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteMovementReport).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})
