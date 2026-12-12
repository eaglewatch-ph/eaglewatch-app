import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { QueueOptimisticProvider } from '@/components/admin/queue-page/QueueOptimisticContext'

// #2109: under the optimistic provider a row-menu click refreshes ONCE. The provider owns noteServerReached() and every refresh after a returned
// result; the row menu used to run its own owed refresh too, so a returned `uncertain` error with a refresh owed repainted twice.

const safeRefresh = vi.fn(async () => 'refreshed')
const noteServerReached = vi.fn()
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
// `safeRefresh` stands for the hook's probe-then-refresh (the hook itself is tested in lib/ui).
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: () => noteServerReached() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

const acknowledgeMovement = vi.fn()
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  acknowledgeMovement: (...a: unknown[]) => acknowledgeMovement(...a), approveBackToDutyMovement: vi.fn(), confirmBorrowedMovement: vi.fn(),
  flagMovement: vi.fn(), withdrawMovement: vi.fn(), cancelMovement: vi.fn(), resubmitMovement: vi.fn(), deleteMovementReport: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/tracker/nudge-actions', () => ({ nudgeOverdueSupervisor: vi.fn() }))

import MovementRowActions from '../MovementRowActions'

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.hasPointerCapture) (Element.prototype as any).hasPointerCapture = () => false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.scrollIntoView) (Element.prototype as any).scrollIntoView = () => {}
})
beforeEach(() => { noteServerReached.mockReturnValue(false) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

async function acknowledge() {
  render(
    <QueueOptimisticProvider>
      <MovementRowActions movementId="m1" movementType="on_leave" reviewStatus="pending" tab="queue" canEdit isSuperAdmin guardName="Juan" />
    </QueueOptimisticProvider>,
  )
  const user = userEvent.setup()
  // The Queue's main button (Acknowledge is no longer a menu item).
  await user.click(screen.getByRole('button', { name: 'Acknowledge' }))
}

describe('MovementRowActions (optimistic provider) — one refresh per click', () => {
  it('ok: exactly one safe refresh', async () => {
    acknowledgeMovement.mockResolvedValue({ ok: true })
    await acknowledge()
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 20))
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('returned uncertain error with a refresh owed: ONE refresh, not two', async () => {
    noteServerReached.mockReturnValue(true) // every call says "owed": a second owner would refresh again
    acknowledgeMovement.mockResolvedValue({ ok: false, error: 'Could not confirm it saved.', uncertain: true })
    await acknowledge()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not confirm it saved.', { duration: 5000 }))
    await new Promise((r) => setTimeout(r, 20))
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('returned definite error with a refresh owed: ONE refresh', async () => {
    noteServerReached.mockReturnValue(true)
    acknowledgeMovement.mockResolvedValue({ ok: false, error: 'Denied' })
    await acknowledge()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Denied', { duration: 5000 }))
    await new Promise((r) => setTimeout(r, 20))
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  it('returned definite error with nothing owed: no refresh', async () => {
    acknowledgeMovement.mockResolvedValue({ ok: false, error: 'Denied' })
    await acknowledge()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Denied', { duration: 5000 }))
    await new Promise((r) => setTimeout(r, 20))
    expect(safeRefresh).not.toHaveBeenCalled()
  })
})
