import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from '@/__tests__/helpers/sonner-mock'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

const mocks = vi.hoisted(() => ({
  acknowledgeMovement: vi.fn(), flagMovement: vi.fn(), cancelMovement: vi.fn(), resubmitMovement: vi.fn(),
  approveBackToDutyMovement: vi.fn(), confirmBorrowedMovement: vi.fn(), withdrawMovement: vi.fn(),
}))
vi.mock('../actions', () => mocks)

import { dispatchMovementTransition } from '../transition-dispatch'
import { GM_PARKED_NEEDS_REVIEW } from '@/lib/movements/bulk-runner'

const closed = { kind: 'revert' as const, canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store', endDate: '2026-10-01', guardName: 'Juan' }
const FOLLOW = 'Juan was restored without a store — reassign them.'

beforeEach(() => vi.clearAllMocks())
afterEach(() => vi.clearAllMocks())

describe('dispatchMovementTransition — closed store', () => {
  it.each([
    ['cancelled', 'acknowledged', 'cancelMovement'],
    ['pending', 'acknowledged', 'resubmitMovement'],
    ['withdrawn', 'flagged', 'withdrawMovement'],
  ] as const)('%s: a refusal comes back with storeClosed and nothing is toasted by the adapter', async (to, from, fn) => {
    mocks[fn].mockResolvedValue({ ok: false, error: 'sentence', storeClosed: closed })
    const r = await dispatchMovementTransition('m1', from, to, 'because')
    expect(r).toEqual({ ok: false, error: 'sentence', storeClosed: closed })
    expect(mocks[fn].mock.calls[0][0].confirmClosedStore).toBeUndefined()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('acknowledge / flag pass an apply refusal through', async () => {
    const apply = { ...closed, kind: 'apply' as const, canConfirm: false }
    mocks.acknowledgeMovement.mockResolvedValue({ ok: false, error: 's', storeClosed: apply })
    expect(await dispatchMovementTransition('m1', 'pending', 'acknowledged')).toEqual({ ok: false, error: 's', storeClosed: apply })
    mocks.flagMovement.mockResolvedValue({ ok: false, error: 's', storeClosed: apply })
    expect(await dispatchMovementTransition('m1', 'pending', 'flagged', 'why')).toEqual({ ok: false, error: 's', storeClosed: apply })
  })

  // Catches the silent park: the queue's pill / keyboard shortcut / dialog get a bare ok, and a report the funnel parked behind an older twin
  // (needs_review, nothing applied or flagged) looked like a plain success until the repaint moved it.
  it.each([
    ['acknowledged', 'acknowledgeMovement'],
    ['flagged', 'flagMovement'],
    ['borrowed', 'confirmBorrowedMovement'],
  ] as const)('%s parked as a duplicate: the parked warning is toasted, the shell still gets ok', async (to, fn) => {
    mocks[fn].mockResolvedValue({ ok: true, flaggedAsDuplicate: true })
    expect(await dispatchMovementTransition('m1', 'pending', to, 'why')).toEqual({ ok: true })
    expect(toast.warning).toHaveBeenCalledWith(GM_PARKED_NEEDS_REVIEW)
  })

  it('a plain acknowledge toasts nothing from the adapter', async () => {
    mocks.acknowledgeMovement.mockResolvedValue({ ok: true, flaggedAsDuplicate: false })
    await dispatchMovementTransition('m1', 'pending', 'acknowledged')
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it('the confirmed retry sends confirmClosedStore: true, then shows the success toast and the followUp warning text', async () => {
    mocks.cancelMovement.mockResolvedValue({ ok: true, revertedToPriorState: true, followUp: FOLLOW, restoredWithoutStore: true })
    const r = await dispatchMovementTransition('m1', 'acknowledged', 'cancelled', undefined, true)
    expect(r).toEqual({ ok: true })
    expect(mocks.cancelMovement).toHaveBeenCalledWith(expect.objectContaining({ id: 'm1', confirmClosedStore: true }))
    expect(toast.success).toHaveBeenCalledWith('Guard restored without a store.')
    expect(toast.warning).toHaveBeenCalledWith(FOLLOW, expect.objectContaining({ action: expect.objectContaining({ label: 'Open the list' }) }))
  })

  it('R1-F1: a confirmed retry the server did NOT leave store-less (the store reopened): plain success, no "without a store", no list link', async () => {
    mocks.cancelMovement.mockResolvedValue({ ok: true, revertedToPriorState: true })
    await dispatchMovementTransition('m1', 'acknowledged', 'cancelled', undefined, true)
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith('Movement updated.')
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it('R1-F1: a followUp that is not about a store-less guard (linked RBTD not reversed) carries no list link', async () => {
    mocks.resubmitMovement.mockResolvedValue({ ok: true, revertedToPriorState: true, followUp: 'Linked back-to-duty request was not reversed' })
    await dispatchMovementTransition('m1', 'flagged', 'pending')
    expect(toast.warning).toHaveBeenCalledTimes(1)
    expect(toast.warning.mock.calls[0][1]).not.toHaveProperty('action')
  })

  it('an unconfirmed success with a followUp still warns (no extra success toast)', async () => {
    mocks.resubmitMovement.mockResolvedValue({ ok: true, revertedToPriorState: true, followUp: FOLLOW, restoredWithoutStore: true })
    await dispatchMovementTransition('m1', 'flagged', 'pending')
    expect(toast.warning).toHaveBeenCalledWith(FOLLOW, expect.anything())
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('withdraw confirmed retry carries the flag and the followUp warning', async () => {
    mocks.withdrawMovement.mockResolvedValue({ ok: true, followUp: FOLLOW, restoredWithoutStore: true })
    await dispatchMovementTransition('m1', 'flagged', 'withdrawn', 'oops', true)
    expect(mocks.withdrawMovement).toHaveBeenCalledWith({ id: 'm1', reason: 'oops', confirmClosedStore: true })
    expect(toast.warning).toHaveBeenCalledWith(FOLLOW, expect.anything())
  })
})

// #1752 A3. Failure caught: after a record-only cancel or an already-there back-to-pending the queue shows "the guard's prior status was not on
// file (legacy row)", which is false: nothing was missing, the guard was deliberately not moved. leftAsIs is terminal.
describe('dispatchMovementTransition — leftAsIs (the guard was not moved)', () => {
  const LEFT = 'Record cancelled; Juan was left as they are (Suspended at Beta Plaza).'
  it.each([
    ['cancelled', 'cancelMovement', { status: 'suspended', reason: 'record_only' as const }],
    ['pending', 'resubmitMovement', { status: 'on_duty', reason: 'already_there' as const }],
  ] as const)('%s: no legacy-row warning, only the server sentence', async (to, fn, leftAsIs) => {
    mocks[fn].mockResolvedValue({ ok: true, revertedToPriorState: false, leftAsIs, followUp: LEFT })
    const r = await dispatchMovementTransition('m1', 'acknowledged', to, 'because')
    expect(r).toEqual({ ok: true })
    expect(toast.warning).toHaveBeenCalledTimes(1)
    expect(toast.warning).toHaveBeenCalledWith(LEFT, expect.anything())
    expect(toast.warning.mock.calls.some((c) => String(c[0]).includes('not on file'))).toBe(false)
  })

  it('a real legacy row (no leftAsIs, nothing restored) still gets the warning', async () => {
    mocks.cancelMovement.mockResolvedValue({ ok: true, revertedToPriorState: false })
    await dispatchMovementTransition('m1', 'acknowledged', 'cancelled')
    expect(toast.warning.mock.calls.some((c) => String(c[0]).includes('not on file'))).toBe(true)
  })
})

describe('dispatchMovementTransition — licence reason (R1-B2 / R1-F1)', () => {
  const blocked = { unprovable: false, state: 'expired', date: '2026-01-01', canOverride: true }
  // Failure caught: the queue drops licenceBlocked on a borrowed confirmation (no reason prompt) or drops the typed reason on the retry (refused again).
  it.each([
    ['borrowed', 'pending', 'confirmBorrowedMovement'],
    ['flagged', 'pending', 'flagMovement'],
  ] as const)('%s: a licence refusal reaches the shell and the retry carries the reason', async (to, from, fn) => {
    mocks[fn].mockResolvedValue({ ok: false, error: 'sentence', licenceBlocked: blocked })
    expect(await dispatchMovementTransition('m1', from, to, 'why')).toEqual({ ok: false, error: 'sentence', licenceBlocked: blocked })
    mocks[fn].mockResolvedValue({ ok: true })
    await dispatchMovementTransition('m1', from, to, 'why', undefined, 'approved by ops')
    expect(mocks[fn].mock.calls[1][0].licenceOverrideReason).toBe('approved by ops')
  })
})

// #1752 Task 6. Failure caught: the queue drops the "guard has moved on" stop (the admin sees a plain error and cannot cancel the record only),
// or the record-only retry loses its answer on the way to the server action (the same stop comes back forever), or a record-only success is
// silent / says the legacy "not on file" wording.
describe('dispatchMovementTransition — guard moved on (#1752)', () => {
  const movedOn = { guardName: 'Juan', currentStatus: 'suspended', currentDetachmentId: 'd9', currentDetachmentName: 'Beta Plaza', restoreStatus: 'on_duty', canCancelRecordOnly: true, reason: 'moved_on' as const }
  const answer = { status: 'suspended', detachmentId: 'd9' }
  const LEFT = 'Record cancelled; Juan was left as they are (Suspended at Beta Plaza).'

  it.each([
    ['cancelled', 'acknowledged', 'cancelMovement'],
    ['pending', 'acknowledged', 'resubmitMovement'],
    ['withdrawn', 'flagged', 'withdrawMovement'],
  ] as const)('%s: the stop reaches the shell with guardMovedOn, nothing is toasted by the adapter', async (to, from, fn) => {
    mocks[fn].mockResolvedValue({ ok: false, error: 'moved on', guardMovedOn: movedOn })
    const r = await dispatchMovementTransition('m1', from, to, 'because')
    expect(r).toEqual({ ok: false, error: 'moved on', guardMovedOn: movedOn })
    expect(mocks[fn].mock.calls[0][0]).not.toHaveProperty('cancelRecordOnly')
    expect(toast.error).not.toHaveBeenCalled()
  })

  it.each([
    ['cancelled', 'acknowledged', 'cancelMovement'],
    ['pending', 'acknowledged', 'resubmitMovement'],
    ['withdrawn', 'flagged', 'withdrawMovement'],
  ] as const)('%s: the record-only retry forwards cancelRecordOnly and announces the leftAsIs sentence (no legacy-row warning, no restore toast)', async (to, from, fn) => {
    mocks[fn].mockResolvedValue({ ok: true, revertedToPriorState: false, leftAsIs: { status: 'suspended', reason: 'record_only' }, followUp: LEFT })
    const r = await dispatchMovementTransition('m1', from, to, 'because', undefined, undefined, answer)
    expect(r).toEqual({ ok: true })
    expect(mocks[fn].mock.calls[0][0]).toMatchObject({ id: 'm1', cancelRecordOnly: answer })
    expect(mocks[fn].mock.calls[0][0].confirmClosedStore).toBeUndefined()
    expect(toast.warning).toHaveBeenCalledTimes(1)
    expect(toast.warning).toHaveBeenCalledWith(LEFT, expect.not.objectContaining({ action: expect.anything() }))
    expect(toast.success).not.toHaveBeenCalled()
  })
})
