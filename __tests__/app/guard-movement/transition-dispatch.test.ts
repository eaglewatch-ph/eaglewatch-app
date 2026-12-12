// __tests__/app/guard-movement/transition-dispatch.test.ts
//
// The Guard Movement queue's (from, to) → server-action dispatch — the one
// function the keyboard 'a' shortcut, the inline status pill, and the shell
// dialogs all flow through. The Batch A hotfix added the 'borrowed' branch
// (keyboard 'a' on a pending On Duty – Borrowed row previously fell through
// to "Unsupported transition") and threads the dialog note into RBTD
// approvals + back-to-pending. Batch C added the 'withdrawn' branch (the
// same class of bug: pending/flagged rows offered Withdrawn in the pill but
// the dispatch fell through to "Unsupported transition").

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('sonner', () => ({
  toast: { warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}))

const actions = vi.hoisted(() => ({
  acknowledgeMovement: vi.fn(),
  flagMovement: vi.fn(),
  cancelMovement: vi.fn(),
  resubmitMovement: vi.fn(),
  approveBackToDutyMovement: vi.fn(),
  confirmBorrowedMovement: vi.fn(),
  withdrawMovement: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => actions)

import {
  dispatchMovementTransition,
  movementPrimaryActionTarget,
} from '@/app/dashboard/admin/deployment/guard-movement/transition-dispatch'

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset().mockResolvedValue({ ok: true })
})

describe('movementPrimaryActionTarget (keyboard "a" target)', () => {
  it('resolves an RBTD to approved_back_to_duty regardless of status', () => {
    expect(movementPrimaryActionTarget({ movement_type: 'request_back_to_duty', review_status: 'pending' })).toBe('approved_back_to_duty')
    expect(movementPrimaryActionTarget({ movement_type: 'request_back_to_duty', review_status: 'flagged' })).toBe('approved_back_to_duty')
  })
  it('resolves a PENDING On Duty – Borrowed to borrowed', () => {
    expect(movementPrimaryActionTarget({ movement_type: 'on_duty_borrowed', review_status: 'pending' })).toBe('borrowed')
  })
  it('resolves a non-pending On Duty – Borrowed to acknowledged', () => {
    expect(movementPrimaryActionTarget({ movement_type: 'on_duty_borrowed', review_status: 'flagged' })).toBe('acknowledged')
  })
  it('resolves everything else to acknowledged', () => {
    expect(movementPrimaryActionTarget({ movement_type: 'on_sick_leave', review_status: 'pending' })).toBe('acknowledged')
  })
  it('needs_review on_duty_borrowed resolves to borrowed (Batch B carve-in)', () => {
    expect(
      movementPrimaryActionTarget({ movement_type: 'on_duty_borrowed', review_status: 'needs_review' }),
    ).toBe('borrowed')
  })
})

describe('dispatchMovementTransition', () => {
  it('dispatches to=borrowed to confirmBorrowedMovement (keyboard "a" on a pending borrow)', async () => {
    const r = await dispatchMovementTransition('mv-1', 'pending', 'borrowed')
    expect(r.ok).toBe(true)
    expect(actions.confirmBorrowedMovement).toHaveBeenCalledWith({ id: 'mv-1', fromStatus: 'pending' })
  })

  it('surfaces a confirmBorrowedMovement failure', async () => {
    actions.confirmBorrowedMovement.mockResolvedValue({ ok: false, error: 'Only an On Duty – Borrowed movement can be confirmed as borrowed.' })
    const r = await dispatchMovementTransition('mv-1', 'pending', 'borrowed')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/Borrowed/)
  })

  it('threads the dialog note into approveBackToDutyMovement (discipline-case RBTD)', async () => {
    await dispatchMovementTransition('mv-2', 'pending', 'approved_back_to_duty', 'Reviewed with supervisor.')
    expect(actions.approveBackToDutyMovement).toHaveBeenCalledWith({
      id: 'mv-2', fromStatus: 'pending', note: 'Reviewed with supervisor.',
    })
  })

  it('passes note: null when approving without a note (non-discipline RBTD)', async () => {
    await dispatchMovementTransition('mv-2', 'flagged', 'approved_back_to_duty')
    expect(actions.approveBackToDutyMovement).toHaveBeenCalledWith({
      id: 'mv-2', fromStatus: 'flagged', note: null,
    })
  })

  it('threads the optional note into resubmitMovement for acknowledged → pending', async () => {
    actions.resubmitMovement.mockResolvedValue({ ok: true, revertedToPriorState: true })
    await dispatchMovementTransition('mv-3', 'acknowledged', 'pending', 'Acked by mistake.')
    expect(actions.resubmitMovement).toHaveBeenCalledWith({
      id: 'mv-3', fromStatus: 'acknowledged', reason: 'Acked by mistake.',
    })
  })

  it('still rejects a genuinely unsupported transition', async () => {
    const r = await dispatchMovementTransition('mv-4', 'cancelled', 'borrowed-nonsense')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/Unsupported transition/)
  })

  it('dispatches to=withdrawn to withdrawMovement with the collected reason', async () => {
    const r = await dispatchMovementTransition('mv-9', 'pending', 'withdrawn', 'filed in error')
    expect(r.ok).toBe(true)
    expect(actions.withdrawMovement).toHaveBeenCalledWith({ id: 'mv-9', reason: 'filed in error' })
  })

  it('rejects to=withdrawn without a reason (server requires one; fail fast client-side)', async () => {
    const r = await dispatchMovementTransition('mv-9', 'pending', 'withdrawn')
    expect(r.ok).toBe(false)
    expect(actions.withdrawMovement).not.toHaveBeenCalled()
  })

  it('surfaces withdrawMovement errors', async () => {
    actions.withdrawMovement.mockResolvedValue({ ok: false, error: 'Already cancelled.' })
    const r = await dispatchMovementTransition('mv-9', 'flagged', 'withdrawn', 'reason')
    expect(r).toEqual({ ok: false, error: 'Already cancelled.' })
  })
})
