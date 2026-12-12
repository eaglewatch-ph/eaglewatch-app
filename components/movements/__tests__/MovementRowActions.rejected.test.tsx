import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { nextRedirect, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

// h34 for the row menu's non-optimistic path (no QueueOptimisticProvider): a REJECTED action (network drop / deploy / crash) may have landed, so
// it gets the fixed sentence (never the exception text), ONE action.rejected breadcrumb and ONE safe refresh. A returned error wrote nothing:
// its (already fixed) text, noteServerReached(), and a refresh only when an earlier rejected attempt still owes one.

const refresh = vi.fn()
const safeRefresh = vi.fn()
const noteServerReached = vi.fn()
const breadcrumb = vi.fn()
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
// `safeRefresh` stands for the hook's probe-then-refresh (the hook itself is tested in lib/ui).
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: () => noteServerReached() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

const acknowledgeMovement = vi.fn()
const deleteMovementReport = vi.fn()
const nudgeOverdueSupervisor = vi.fn()
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  acknowledgeMovement: (...a: unknown[]) => acknowledgeMovement(...a), approveBackToDutyMovement: vi.fn(), confirmBorrowedMovement: vi.fn(),
  flagMovement: vi.fn(), withdrawMovement: vi.fn(), cancelMovement: vi.fn(), resubmitMovement: vi.fn(), deleteMovementReport: (...a: unknown[]) => deleteMovementReport(...a),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/tracker/nudge-actions', () => ({ nudgeOverdueSupervisor: (...a: unknown[]) => nudgeOverdueSupervisor(...a) }))

import MovementRowActions from '../MovementRowActions'

const MAYBE = 'That change failed — check your connection and try again. It may already be saved.'

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.hasPointerCapture) (Element.prototype as any).hasPointerCapture = () => false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.scrollIntoView) (Element.prototype as any).scrollIntoView = () => {}
})
beforeEach(() => { noteServerReached.mockReturnValue(false) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

async function acknowledge() {
  render(<MovementRowActions movementId="m1" movementType="on_leave" reviewStatus="pending" tab="queue" canEdit isSuperAdmin guardName="Juan" />)
  const user = userEvent.setup()
  // The Queue's main button (Acknowledge is no longer a menu item).
  await user.click(screen.getByRole('button', { name: 'Acknowledge' }))
}

describe('MovementRowActions (no provider) — rejected and returned results', () => {
  it('REJECTS: the fixed sentence (never the exception text), ONE action.rejected breadcrumb, exactly one safe refresh, no bare router.refresh', async () => {
    acknowledgeMovement.mockRejectedValue(new Error('secret_sql_text: connection reset'))
    await acknowledge()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringMatching(/secret_sql_text|connection reset/))
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'movements:row-action')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('REJECTS with a NEXT_REDIRECT: quiet (no toast, no breadcrumb, no refresh)', async () => {
    acknowledgeMovement.mockRejectedValue(nextRedirect())
    await acknowledge()
    await waitFor(() => expect(acknowledgeMovement).toHaveBeenCalledTimes(1))
    expect(toast.error).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('returned error: its text, noteServerReached() called, no refresh when nothing is owed', async () => {
    acknowledgeMovement.mockResolvedValue({ ok: false, error: 'Only admins can acknowledge.' })
    await acknowledge()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Only admins can acknowledge.'))
    expect(noteServerReached).toHaveBeenCalledTimes(1)
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('returned error after an earlier rejected attempt (a refresh is owed): runs exactly one safe refresh', async () => {
    noteServerReached.mockReturnValue(true)
    acknowledgeMovement.mockResolvedValue({ ok: false, error: 'Only admins can acknowledge.' })
    await acknowledge()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Only admins can acknowledge.'))
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('ok: one safe refresh, never a bare router.refresh', async () => {
    acknowledgeMovement.mockResolvedValue({ ok: true })
    await acknowledge()
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })
})

// R2-B1: a delete answered "outcome unknown" (uncertain: true) may have committed, so the fallback path repaints once even when nothing was owed.
describe("MovementRowActions (no provider) — delete outcome unknown", () => {
  it("shows the action's text and runs exactly one safe refresh", async () => {
    deleteMovementReport.mockResolvedValue({ ok: false, uncertain: true, error: "We couldn't confirm it was deleted." })
    render(<MovementRowActions movementId="m1" movementType="on_leave" reviewStatus="pending" tab="queue" canEdit isSuperAdmin guardName="Juan" />)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "Juan — on leave actions" }))
    await user.click(await screen.findByRole("menuitem", { name: /delete/i }))
    fireEvent.click(await dialogBtn("Delete"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("We couldn't confirm it was deleted."))
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(refresh).not.toHaveBeenCalled()
  })
})

// R1-F1: the nudge and the fallback delete answer through the same contract as runWithOptimism — a returned error revalidated nothing, so when
// an earlier rejected attempt still owes a recovery refresh it runs exactly once (and noteServerReached() is called either way).
describe.each([
  ["nudge", async () => {
    nudgeOverdueSupervisor.mockResolvedValue({ error: "Nudged recently." })
    render(<MovementRowActions movementId="m2" movementType="on_leave" reviewStatus="pending" tab="out-guards" isOverdue canEdit isSuperAdmin guardName="Juan" />)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "Juan — on leave actions" }))
    await user.click(await screen.findByRole("menuitem", { name: /nudge supervisor/i }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Nudged recently."))
  }],
  ["fallback delete", async () => {
    deleteMovementReport.mockResolvedValue({ ok: false, error: "That report is already gone." })
    render(<MovementRowActions movementId="m1" movementType="on_leave" reviewStatus="pending" tab="queue" canEdit isSuperAdmin guardName="Juan" />)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "Juan — on leave actions" }))
    await user.click(await screen.findByRole("menuitem", { name: /delete/i }))
    fireEvent.click(await dialogBtn("Delete"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("That report is already gone."))
  }],
] as const)("MovementRowActions (no provider) — %s returned error", (_name, run) => {
  it("calls noteServerReached(); nothing is refreshed when nothing is owed", async () => {
    await run()
    expect(noteServerReached).toHaveBeenCalledTimes(1)
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it("after an earlier rejected attempt (a refresh is owed): exactly one safe refresh", async () => {
    noteServerReached.mockReturnValue(true)
    await run()
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    expect(refresh).not.toHaveBeenCalled()
  })
})
