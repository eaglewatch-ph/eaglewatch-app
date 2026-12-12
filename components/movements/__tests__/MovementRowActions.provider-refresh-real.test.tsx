import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { QueueOptimisticProvider } from '@/components/admin/queue-page/QueueOptimisticContext'

// #2152: the same one-refresh rule as MovementRowActions.provider-refresh.test.tsx, but through the REAL useSafeRefresh / noteServerReached (that file
// mocks them, so it cannot see a second probe). The recovery path: a save is rejected while the server is unreachable (toast up, retry armed, a
// refresh owed); the server comes back and the next click returns a refusal. The provider's runner settles the owed refresh: one probe and one
// router.refresh() for that click, not one from the row thunk plus one from the runner.

const refresh = vi.hoisted(() => vi.fn())
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

const acknowledgeMovement = vi.fn()
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  acknowledgeMovement: (...a: unknown[]) => acknowledgeMovement(...a), approveBackToDutyMovement: vi.fn(), confirmBorrowedMovement: vi.fn(),
  flagMovement: vi.fn(), withdrawMovement: vi.fn(), cancelMovement: vi.fn(), resubmitMovement: vi.fn(), deleteMovementReport: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/tracker/nudge-actions', () => ({ nudgeOverdueSupervisor: vi.fn() }))

import MovementRowActions from '../MovementRowActions'

let ping: ReturnType<typeof stubPing>
beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.hasPointerCapture) (Element.prototype as any).hasPointerCapture = () => false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.scrollIntoView) (Element.prototype as any).scrollIntoView = () => {}
})
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

async function clickAcknowledge(user: ReturnType<typeof userEvent.setup>) {
  // The Queue's main button (Acknowledge is no longer a menu item).
  await user.click(screen.getByRole('button', { name: 'Acknowledge' }))
}

describe('MovementRowActions under the optimistic provider — real safe refresh', () => {
  it('a refusal that settles a refresh owed by an earlier rejected save probes and refreshes ONCE', async () => {
    render(
      <QueueOptimisticProvider>
        <MovementRowActions movementId="m1" movementType="on_leave" reviewStatus="pending" tab="queue" canEdit isSuperAdmin guardName="Juan" />
      </QueueOptimisticProvider>,
    )
    const user = userEvent.setup()

    // 1. The save rejects while the server is unreachable: the runner's own refresh probes, finds nothing, and leaves the toast + armed retry (owed).
    ping.setReachable(false)
    acknowledgeMovement.mockRejectedValueOnce(new Error('network'))
    await clickAcknowledge(user)
    await act(async () => { await settleProbes() })
    await waitFor(() => expect(ping.pings()).toBe(1))
    expect(refresh).not.toHaveBeenCalled()

    // 2. The server is back and the next click is refused. The refusal revalidated nothing, so the owed refresh runs: once.
    ping.setReachable(true)
    acknowledgeMovement.mockResolvedValueOnce({ ok: false, error: 'Denied' })
    await clickAcknowledge(user)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Denied', { duration: 5000 }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await act(async () => { await settleProbes() })
    await new Promise((r) => setTimeout(r, 30))
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(ping.pings()).toBe(2) // one probe for the unreachable attempt, one for the recovery refresh: not three
  })
})
