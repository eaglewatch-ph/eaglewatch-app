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
const resubmitMovement = vi.fn()
const withdrawMovement = vi.fn()
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  acknowledgeMovement: vi.fn(), approveBackToDutyMovement: vi.fn(), confirmBorrowedMovement: vi.fn(),
  flagMovement: vi.fn(), withdrawMovement: (...a: unknown[]) => withdrawMovement(...a), cancelMovement: (...a: unknown[]) => cancelMovement(...a),
  resubmitMovement: (...a: unknown[]) => resubmitMovement(...a), deleteMovementReport: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/tracker/nudge-actions', () => ({ nudgeOverdueSupervisor: vi.fn() }))

import MovementRowActions from '../MovementRowActions'
import { QueueOptimisticProvider } from '@/components/admin/queue-page/QueueOptimisticContext'

const movedOn = { guardName: 'Juan', currentStatus: 'suspended', currentDetachmentId: 'd9', currentDetachmentName: 'Beta Plaza', restoreStatus: 'on_duty', canCancelRecordOnly: true, reason: 'moved_on' as const }
const SENTENCE = 'Juan has moved on since this movement (now Suspended at Beta Plaza) — nothing was changed. Cancelling would have put them back to On Duty.'
const LEFT = 'Record cancelled; Juan was left as they are (Suspended at Beta Plaza).'

const Acked = () => (
  <MovementRowActions movementId="m3" movementType="on_leave" reviewStatus="acknowledged" tab="queue" canEdit isSuperAdmin guardName="Juan" />
)

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.hasPointerCapture) (Element.prototype as any).hasPointerCapture = () => false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.scrollIntoView) (Element.prototype as any).scrollIntoView = () => {}
})
beforeEach(() => { stubPing() })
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

// Failure caught (#1752): the cancel is stopped because the guard moved on, but the row shows a bare error toast (or nothing) and the admin can
// never cancel the record without moving the guard; or the confirm re-sends the plain call and gets the same stop forever.
describe.each([
  ['provider path', true],
  ['fallback path (no provider)', false],
] as const)('MovementRowActions cancel of a guard who moved on — %s', (_n, provided) => {
  const renderIt = (ui: ReactNode) => render(provided ? <QueueOptimisticProvider>{ui}</QueueOptimisticProvider> : <>{ui}</>)

  it('opens the "Guard has moved on" dialog with the server sentence: one message, no error toast, no refresh, original call ran once', async () => {
    cancelMovement.mockResolvedValue({ ok: false, error: SENTENCE, guardMovedOn: movedOn })
    renderIt(<Acked />)
    await cancelThenConfirmReason()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Guard has moved on')
    expect(dlg).toHaveTextContent(SENTENCE)
    expect(toast.error).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(cancelMovement).toHaveBeenCalledTimes(1)
    expect(cancelMovement.mock.calls[0][0].cancelRecordOnly).toBeUndefined()
  })

  it('"Cancel the record only" re-sends the same cancel with cancelRecordOnly from the reply, announces the sentence and repaints', async () => {
    cancelMovement
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, guardMovedOn: movedOn })
      .mockResolvedValueOnce({ ok: true, revertedToPriorState: false, leftAsIs: { status: 'suspended', reason: 'record_only' }, followUp: LEFT })
    renderIt(<Acked />)
    await cancelThenConfirmReason()
    await dialog()
    fireEvent.click(await dialogBtn('Cancel the record only'))
    await waitFor(() => expect(cancelMovement).toHaveBeenCalledTimes(2))
    expect(cancelMovement.mock.calls[1][0]).toEqual({ id: 'm3', fromStatus: 'acknowledged', reason: undefined, cancelRecordOnly: { status: 'suspended', detachmentId: 'd9' } })
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(LEFT, expect.anything()))
    expect(toast.warning.mock.calls.some((c) => String(c[0]).includes('not on file'))).toBe(false)
    await waitFor(() => expect(refresh).toHaveBeenCalled())
  })

  it('"Keep it" runs nothing more and says nothing was changed', async () => {
    cancelMovement.mockResolvedValue({ ok: false, error: SENTENCE, guardMovedOn: movedOn })
    renderIt(<Acked />)
    await cancelThenConfirmReason()
    await dialog()
    fireEvent.click(await dialogBtn('Keep it'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(cancelMovement).toHaveBeenCalledTimes(1)
    expect(toast.info).toHaveBeenCalledWith('Nothing was changed.', expect.anything())
  })

  // Failure caught: a supervisor (the server does not offer the record-only cancel) gets a button that cannot work.
  it('a stop with no record-only offer is a dialog with OK only, and no second call', async () => {
    cancelMovement.mockResolvedValue({ ok: false, error: SENTENCE, guardMovedOn: { ...movedOn, canCancelRecordOnly: false } })
    renderIt(<Acked />)
    await cancelThenConfirmReason()
    await dialog()
    expect(screen.queryByRole('button', { name: 'Cancel the record only' })).toBeNull()
    fireEvent.click(await dialogBtn('OK'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(cancelMovement).toHaveBeenCalledTimes(1)
  })

  // Failure caught: the other two revert buttons keep the old behaviour (withdraw / reset-to-pending drop the answer).
  it('back to pending sends cancelRecordOnly on the record-only retry', async () => {
    resubmitMovement
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, guardMovedOn: movedOn })
      .mockResolvedValueOnce({ ok: true, revertedToPriorState: false, leftAsIs: { status: 'suspended', reason: 'record_only' }, followUp: LEFT })
    renderIt(<Acked />)
    await pick(/back to pending/i)
    await dialog()
    fireEvent.click(await dialogBtn('Cancel the record only'))
    await waitFor(() => expect(resubmitMovement).toHaveBeenCalledTimes(2))
    expect(resubmitMovement.mock.calls[1][0]).toMatchObject({ id: 'm3', fromStatus: 'acknowledged', cancelRecordOnly: { status: 'suspended', detachmentId: 'd9' } })
  })
})
