import { describe, expect, it, vi } from 'vitest'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const revert = vi.hoisted(() => vi.fn())
vi.mock('../revert-reassign-actions', () => ({ revertMovementAndReassign: revert }))

import { movementReassigner, movementRevertKind } from '../revert-reassign-announce'

describe('movementRevertKind: which queue transitions are reverts X2 can reassign after', () => {
  it('maps cancel / withdraw / back-to-pending, and nothing else', () => {
    expect(movementRevertKind('acknowledged', 'cancelled')).toBe('cancel')
    expect(movementRevertKind('pending', 'withdrawn')).toBe('withdraw')
    for (const from of ['flagged', 'acknowledged', 'approved_back_to_duty', 'needs_review']) expect(movementRevertKind(from, 'pending')).toBe('resubmit')
    expect(movementRevertKind('pending', 'acknowledged')).toBeNull()
    expect(movementRevertKind('pending', 'flagged')).toBeNull()
    expect(movementRevertKind('approved_back_to_duty', 'borrowed')).toBeNull()
  })

  it('movementReassigner is undefined for a non-revert (no third button) and runs the action once for a revert', async () => {
    expect(movementReassigner('m1', 'pending', 'acknowledged', null, vi.fn())).toBeUndefined()
    revert.mockResolvedValue({ ok: true, outcome: 'reassigned', message: 'ok' })
    const done = vi.fn()
    await movementReassigner('m1', 'flagged', 'pending', 'why', done)!('d1')
    expect(revert).toHaveBeenCalledWith({ movementId: 'm1', kind: 'resubmit', fromStatus: 'flagged', reason: 'why', detachmentId: 'd1' })
    expect(done).toHaveBeenCalledTimes(1)
    revert.mockResolvedValue({ ok: false, error: 'nope' })
    done.mockClear()
    await movementReassigner('m1', 'acknowledged', 'cancelled', null, done)!('d1')
    expect(done).not.toHaveBeenCalled() // nothing committed: no refresh
    revert.mockResolvedValue({ ok: false, error: 'We could not confirm the return.', outcomeUnknown: true })
    await movementReassigner('m1', 'acknowledged', 'cancelled', null, done)!('d1')
    expect(done).toHaveBeenCalledTimes(1) // R4-F1: a lost reply may have landed: ONE repaint
  })
})

// #2435. Failure caught: the movement Reassign dropped a held licence reason and the licence refusal, so the editor hit a toast dead end.
describe('movementReassigner: licence reason and refusal', () => {
  it('sends the reason the surface holds, and hands a licence refusal to the prompt whose retry re-runs with the reason', async () => {
    const lic = { unprovable: false, state: 'expired', date: '2026-01-01', canOverride: true }
    revert.mockReset()
    revert
      .mockResolvedValueOnce({ ok: false, error: 'The licence cannot be proven.', licenceBlocked: lic })
      .mockResolvedValueOnce({ ok: true, outcome: 'reassigned', message: 'ok' })
    const intercept = vi.fn().mockReturnValue({ ok: false })
    const done = vi.fn()
    await movementReassigner('m1', 'flagged', 'pending', 'why', done, { intercept, reason: 'held reason' })!('d1')
    expect(revert).toHaveBeenNthCalledWith(1, { movementId: 'm1', kind: 'resubmit', fromStatus: 'flagged', reason: 'why', detachmentId: 'd1', licenceOverrideReason: 'held reason' })
    expect(done).not.toHaveBeenCalled()
    await intercept.mock.calls[0][3]('typed now')
    expect(revert).toHaveBeenNthCalledWith(2, expect.objectContaining({ movementId: 'm1', licenceOverrideReason: 'typed now' }))
    expect(done).toHaveBeenCalledTimes(1)
  })
})
