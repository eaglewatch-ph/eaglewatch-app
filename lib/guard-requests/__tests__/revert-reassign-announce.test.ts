import { beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from '@/__tests__/helpers/sonner-mock'

// R4-F1: a lost step (a) reply (outcomeUnknown) must not be dropped like a refusal: one breadcrumb, fixed wording, and the caller
// repaints once (the announce helper answers true).

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
const action = vi.hoisted(() => ({ revertRequestAndReassign: vi.fn() }))
vi.mock('../revert-reassign-actions', () => action)

import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { announceRevertReassign, REVERT_REASSIGN_UNKNOWN_MESSAGE, runRevertReassign } from '../revert-reassign-announce'

beforeEach(() => { vi.clearAllMocks() })

describe('announceRevertReassign: a lost step (a) reply', () => {
  it('leaves ONE breadcrumb, shows the fixed wording (never the server text) and asks for the repaint', () => {
    expect(announceRevertReassign({ ok: false, error: 'raw server text', outcomeUnknown: true })).toBe(true)
    expect(addBreadcrumbLazy).toHaveBeenCalledTimes(1)
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'revert-reassign:outcome-unknown')
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith(REVERT_REASSIGN_UNKNOWN_MESSAGE, expect.anything())
    expect(REVERT_REASSIGN_UNKNOWN_MESSAGE).toMatch(/returned or reverted without a store/)
    expect(REVERT_REASSIGN_UNKNOWN_MESSAGE).toMatch(/reassignment was not made/)
    expect(REVERT_REASSIGN_UNKNOWN_MESSAGE).toMatch(/Refresh, then check/)
  })

  it('a plain refusal keeps its own text, no breadcrumb, no repaint', () => {
    expect(announceRevertReassign({ ok: false, error: 'That store is not open. Pick an open store.' })).toBe(false)
    expect(toast.error).toHaveBeenCalledWith('That store is not open. Pick an open store.', expect.anything())
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
  })

  it('runRevertReassign calls onDone exactly once for a lost reply', async () => {
    action.revertRequestAndReassign.mockResolvedValue({ ok: false, error: 'x', outcomeUnknown: true })
    const done = vi.fn()
    await runRevertReassign({ request_id: 'r1', kind: 'cancel', detachmentId: 'd1' }, done)
    expect(done).toHaveBeenCalledTimes(1)
    expect(addBreadcrumbLazy).toHaveBeenCalledTimes(1)
  })
})

// #2435. Failure caught: the licence flag of a refused Reassign was dropped into a plain error toast, so the editor never got the reason box.
describe('runRevertReassign: a licence refusal asks for the reason', () => {
  const lic = { unprovable: true, state: 'expired', date: '2026-01-01', canOverride: true }
  it('hands the refusal to the prompt (no error toast, no repaint) and its retry re-runs the Reassign with the reason', async () => {
    action.revertRequestAndReassign
      .mockResolvedValueOnce({ ok: false, error: 'The licence cannot be proven.', licenceBlocked: lic })
      .mockResolvedValueOnce({ ok: true, outcome: 'reassigned', message: 'done' })
    const intercept = vi.fn().mockReturnValue({ ok: false })
    const done = vi.fn()
    await runRevertReassign({ request_id: 'r1', kind: 'cancel', detachmentId: 'd1' }, done, intercept)
    expect(toast.error).not.toHaveBeenCalled()
    expect(done).not.toHaveBeenCalled()
    expect(intercept).toHaveBeenCalledWith({ error: 'The licence cannot be proven.', licenceBlocked: lic }, expect.any(Function), undefined, expect.any(Function), true)
    await intercept.mock.calls[0][3]('approved by ops')
    expect(action.revertRequestAndReassign).toHaveBeenLastCalledWith({ request_id: 'r1', kind: 'cancel', detachmentId: 'd1', licenceOverrideReason: 'approved by ops' })
    expect(done).toHaveBeenCalledTimes(1)
  })
})
