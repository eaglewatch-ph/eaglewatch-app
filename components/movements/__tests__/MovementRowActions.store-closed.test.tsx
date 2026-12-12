import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

const cancelMovement = vi.fn()
const acknowledgeMovement = vi.fn()
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  acknowledgeMovement: (...a: unknown[]) => acknowledgeMovement(...a), approveBackToDutyMovement: vi.fn(), confirmBorrowedMovement: vi.fn(),
  flagMovement: vi.fn(), withdrawMovement: vi.fn(), cancelMovement: (...a: unknown[]) => cancelMovement(...a), resubmitMovement: vi.fn(), deleteMovementReport: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/tracker/nudge-actions', () => ({ nudgeOverdueSupervisor: vi.fn() }))

import MovementRowActions from '../MovementRowActions'
import { QueueOptimisticProvider } from '@/components/admin/queue-page/QueueOptimisticContext'
import { StoreClosedPromptProvider, useStoreClosedPrompt } from '../StoreClosedRevertDialog'

const closed = { kind: 'revert' as const, canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store', endDate: '2026-10-01', guardName: 'Juan' }
const SENTENCE = 'Juan would go back to Old Store, which closed on Oct 1, 2026. Reopen the store first, or confirm to put the guard back without a store.'
const FOLLOW = 'Juan was restored without a store — reassign them.'

const Acked = ({ status = 'acknowledged' as const }) => (
  <MovementRowActions movementId="m3" movementType="on_leave" reviewStatus={status} tab="queue" canEdit isSuperAdmin guardName="Juan" />
)

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.hasPointerCapture) (Element.prototype as any).hasPointerCapture = () => false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.scrollIntoView) (Element.prototype as any).scrollIntoView = () => {}
})
beforeEach(() => { stubPing() }) // the fallback path refreshes through useSafeRefresh (probe, then refresh)
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

async function pick(name: RegExp) {
  const u = userEvent.setup()
  await u.click(screen.getByRole('button', { name: 'Juan — on leave actions' }))
  await u.click(await screen.findByRole('menuitem', { name }))
}
async function cancelThenConfirmReason() {
  await pick(/cancel/i)
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
}

describe.each([
  ['provider path', true],
  ['fallback path (no provider)', false],
] as const)('MovementRowActions cancel onto a closed store — %s', (_n, provided) => {
  const renderIt = (ui: ReactNode) => render(provided ? <QueueOptimisticProvider>{ui}</QueueOptimisticProvider> : <>{ui}</>)

  it('shows exactly ONE message (the prompt): no error toast, no refresh, original thunk ran once without the flag', async () => {
    cancelMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    renderIt(<Acked />)
    await cancelThenConfirmReason()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Put the guard back without a store?')
    expect(dlg).toHaveTextContent(SENTENCE)
    expect(toast.error).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(cancelMovement).toHaveBeenCalledTimes(1)
    expect(cancelMovement.mock.calls[0][0].confirmClosedStore).toBeUndefined()
  })

  it('Cancel on the prompt runs nothing more', async () => {
    cancelMovement.mockResolvedValue({ ok: false, error: SENTENCE, storeClosed: closed })
    renderIt(<Acked />)
    await cancelThenConfirmReason()
    await dialog()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(cancelMovement).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('confirm re-invokes with confirmClosedStore: true, then success toast + the followUp warning text, and repaints', async () => {
    cancelMovement
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
      .mockResolvedValueOnce({ ok: true, revertedToPriorState: true, followUp: FOLLOW, restoredWithoutStore: true })
    renderIt(<Acked />)
    await cancelThenConfirmReason()
    await dialog()
    fireEvent.click(await dialogBtn('Restore without a store'))
    await waitFor(() => expect(cancelMovement).toHaveBeenCalledTimes(2))
    expect(cancelMovement.mock.calls[1][0]).toEqual({ id: 'm3', fromStatus: 'acknowledged', reason: undefined, confirmClosedStore: true })
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(FOLLOW, expect.objectContaining({ action: expect.objectContaining({ label: 'Open the list' }) })))
    expect(toast.success).toHaveBeenCalledWith('Guard restored without a store.')
    await waitFor(() => expect(refresh).toHaveBeenCalled())
  })

  it('a non-confirmable refusal (supervisor / apply) is one long error toast and no dialog', async () => {
    const msg = 'Juan would go back to Old Store, which closed on Oct 1, 2026. Ask an admin to restore it.'
    cancelMovement.mockResolvedValue({ ok: false, error: msg, storeClosed: { ...closed, canConfirm: false } })
    renderIt(<Acked />)
    await cancelThenConfirmReason()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(msg, { duration: 10000 }))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('acknowledge refused by an apply check: one long toast only', async () => {
    const msg = "Old Store, which closed on Oct 1, 2026, can't take this guard. Pick an open store or cancel this movement."
    acknowledgeMovement.mockResolvedValue({ ok: false, error: msg, storeClosed: { ...closed, kind: 'apply', canConfirm: false } })
    renderIt(<Acked status={'pending' as never} />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Acknowledge' })) // the Queue's main button, not a menu item
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(msg, { duration: 10000 }))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
})

// R1-B2: an optimistic queue pulls the row out of its section (unmounting it) the moment the action starts, i.e. BEFORE the
// store-closed refusal arrives. The prompt must live in a surviving owner (the queue client), not in the row.
describe('MovementRowActions: the row is unmounted before the refusal arrives (R1-B2)', () => {
  function Queue({ showRow }: { showRow: boolean }) {
    const owner = useStoreClosedPrompt()
    return (
      <StoreClosedPromptProvider value={owner}>
        {showRow ? <Acked /> : null}
        {owner.dialog}
      </StoreClosedPromptProvider>
    )
  }

  it('the prompt still opens (and no toast fires) when the row is gone before the reply; Confirm re-runs with confirmClosedStore: true', async () => {
    let resolveFirst: (v: unknown) => void = () => {}
    cancelMovement
      .mockImplementationOnce(() => new Promise((res) => { resolveFirst = res }))
      .mockResolvedValueOnce({ ok: true, revertedToPriorState: true, followUp: FOLLOW, restoredWithoutStore: true })
    const { rerender } = render(<Queue showRow />)
    await cancelThenConfirmReason()
    await waitFor(() => expect(cancelMovement).toHaveBeenCalledTimes(1))
    rerender(<Queue showRow={false} />)                       // the optimistic move unmounts the row
    expect(screen.queryByRole('button', { name: 'Juan — on leave actions' })).toBeNull()
    resolveFirst({ ok: false, error: SENTENCE, storeClosed: closed })
    const dlg = await dialog()
    expect(dlg).toHaveTextContent(SENTENCE)
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1)
    fireEvent.click(await dialogBtn('Restore without a store'))
    await waitFor(() => expect(cancelMovement).toHaveBeenCalledTimes(2))
    expect(cancelMovement.mock.calls[1][0]).toMatchObject({ id: 'm3', confirmClosedStore: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Guard restored without a store.'))
  })
})
