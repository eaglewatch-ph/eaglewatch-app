import { beforeEach, describe, expect, it, vi } from 'vitest'

// The closed-store guard at the Guard Movement server actions (#1778 A5): cancel / resubmit / withdraw forward the admin's
// confirm and pass the funnel's followUp / storeClosed THROUGH; the manual "Return now" is one atomic RPC (gm_return_borrowed) behind
// the same gates as before and never writes the guard directly.

const mocks = vi.hoisted(() => ({
  transitionMovement: vi.fn(),
  editGate: vi.fn(),
  sectionGate: vi.fn(),
  roles: ['admin'] as string[],
  movementRow: null as Record<string, unknown> | null,
  guard: { full_name: 'Juan Synthetic' } as Record<string, unknown> | null,
  rpc: vi.fn(),
  rpcReply: { data: { status: 'returned' }, error: null, status: 200 } as Record<string, unknown>,
  directWrites: [] as string[],
  audit: vi.fn(async (_e: unknown) => undefined),
  consoleError: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
// The client-safe commit-messages module (the real copy and classifiers) is NOT mocked: a regression in isDefiniteDbRejection / isRolledBackDbError must fail these tests.
vi.mock('@/lib/movements/status-transitions', async () => {
  // Re-export the REAL copy and classifiers; only the funnel itself is a stub.
  const real = await vi.importActual<typeof import('@/lib/movements/commit-messages')>('@/lib/movements/commit-messages')
  return {
    ...real,
    transitionMovement: mocks.transitionMovement,
    statusForMovement: vi.fn(),
    OUTCOME_UNKNOWN_MESSAGE: 'Outcome unknown — open the movement to check',
    GUARD_STATUS_CHANGED_ON_REVIEW_MESSAGE: 'guard changed while reviewing',
  }
})
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: mocks.editGate,
  requireSectionEdit: mocks.sectionGate,
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(), canViewSection: vi.fn(), canEditSection: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: vi.fn() }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.audit,
  AUDIT_ACTIONS: { movement: { borrowed_return: 'guard_movement.borrowed_return' } },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u-1' } } }) },
    rpc: async (name: string, args: unknown) => {
      mocks.rpc(name, args)
      return mocks.rpcReply
    },
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      for (const k of ['select', 'eq', 'in']) q[k] = () => q
      for (const k of ['update', 'insert', 'delete', 'upsert']) q[k] = () => { mocks.directWrites.push(`${table}.${k}`); return q }
      q.maybeSingle = async () => {
        if (table === 'profiles') return { data: { status: 'active', roles: mocks.roles }, error: null }
        if (table === 'employees') return { data: mocks.guard, error: null }
        return { data: mocks.movementRow, error: null }
      }
      return q
    },
  }),
}))

import { cancelMovement, resubmitMovement, withdrawMovement, returnBorrowedMovement, confirmBorrowedMovement, flagMovement } from '../actions'
import { GUARD_RECORD_BUSY_MESSAGE, GUARD_RECORD_NOT_UPDATED_MESSAGE } from '@/lib/movements/commit-messages'
import { GUARD_STATUS_CHANGED_ON_REVIEW_MESSAGE } from '@/lib/movements/status-transitions'

const okFunnel = { ok: true, movementId: 'm', appliedToStatus: false, flaggedAsDuplicate: false, revertedToPriorState: true }
const closedInfo = {
  kind: 'revert' as const, canConfirm: true, detachmentId: 'd-closed', detachmentName: 'Alpha Mall', endDate: '2026-10-31', guardName: 'Juan Synthetic',
}
const form = (entries: Record<string, string>) => {
  const fd = new FormData()
  for (const [k, v] of Object.entries(entries)) fd.set(k, v)
  return fd
}
const loan = { id: 'mv-1', guard_id: 'g-1', review_status: 'borrowed', returned_at: null, prior_detachment_id: 'd-home' }

beforeEach(() => {
  mocks.transitionMovement.mockReset().mockResolvedValue(okFunnel)
  mocks.editGate.mockReset().mockResolvedValue({ ok: true })
  mocks.sectionGate.mockReset().mockResolvedValue({ ok: true })
  mocks.roles = ['admin']
  mocks.movementRow = loan
  mocks.guard = { full_name: 'Juan Synthetic' }
  mocks.rpc.mockReset()
  mocks.rpcReply = { data: { status: 'returned' }, error: null, status: 200 }
  mocks.directWrites = []
  mocks.audit.mockClear()
  mocks.consoleError.mockReset()
  vi.spyOn(console, 'error').mockImplementation(mocks.consoleError)
})

describe('confirmBorrowedMovement / flagMovement: the licence reason goes in and the licence refusal comes back (R1-B2 / R1-F1)', () => {
  const blocked = { unprovable: false, state: 'expired', date: '2026-01-01', canOverride: true }
  // Failure caught: a Deployment editor types the reason after a licence refusal on a supervisor-filed loan / a flag, the retry drops it, and they are refused forever.
  it.each([
    ['confirmBorrowedMovement', 'borrowed', () => confirmBorrowedMovement({ id: 'm', fromStatus: 'pending', licenceOverrideReason: '  approved by ops  ' })],
    ['flagMovement', 'flagged', () => flagMovement({ id: 'm', reason: 'why', fromStatus: 'pending', licenceOverrideReason: '  approved by ops  ' })],
  ] as const)('%s forwards the trimmed reason to the funnel', async (_n, to, call) => {
    expect(await call()).toEqual({ ok: true, flaggedAsDuplicate: false })
    expect(mocks.transitionMovement).toHaveBeenCalledWith(expect.objectContaining({ toStatus: to, licenceOverrideReason: 'approved by ops' }))
  })

  it.each([
    ['confirmBorrowedMovement', () => confirmBorrowedMovement({ id: 'm' })],
    ['flagMovement', () => flagMovement({ id: 'm', reason: 'why' })],
  ] as const)('%s hands the funnel\'s licenceBlocked back so the screen can ask for the reason', async (_n, call) => {
    mocks.transitionMovement.mockResolvedValue({ ok: false, error: 'blocked sentence', licenceBlocked: blocked })
    expect(await call()).toEqual({ ok: false, error: 'blocked sentence', licenceBlocked: blocked })
  })
})

describe('cancelMovement / resubmitMovement: the confirm and the funnel result pass through', () => {
  it('cancel forwards confirmClosedStore, and the followUp on success', async () => {
    mocks.transitionMovement.mockResolvedValue({ ...okFunnel, followUp: 'Juan Synthetic was restored without a store — reassign them.' })
    const r = await cancelMovement({ id: 'mv-1', fromStatus: 'acknowledged', confirmClosedStore: true })
    expect(mocks.transitionMovement).toHaveBeenCalledWith(expect.objectContaining({ confirmClosedStore: true, actorRole: 'admin', toStatus: 'cancelled' }))
    expect(r).toEqual({ ok: true, revertedToPriorState: true, followUp: 'Juan Synthetic was restored without a store — reassign them.' })
  })

  it('R1-F1: cancel / resubmit pass the funnel\'s restoredWithoutStore discriminator through and never invent it', async () => {
    mocks.transitionMovement.mockResolvedValue({ ...okFunnel, followUp: 'fu', restoredWithoutStore: true })
    expect(await cancelMovement({ id: 'mv-1', fromStatus: 'acknowledged', confirmClosedStore: true })).toEqual({ ok: true, revertedToPriorState: true, followUp: 'fu', restoredWithoutStore: true })
    expect(await resubmitMovement({ id: 'mv-1', fromStatus: 'acknowledged', confirmClosedStore: true })).toEqual({ ok: true, revertedToPriorState: true, followUp: 'fu', restoredWithoutStore: true })
    mocks.transitionMovement.mockResolvedValue({ ...okFunnel, followUp: 'fu' })
    expect(await cancelMovement({ id: 'mv-1', fromStatus: 'acknowledged', confirmClosedStore: true })).not.toHaveProperty('restoredWithoutStore')
  })

  it('cancel without the confirm sends none, and returns exactly the old success shape (no followUp key)', async () => {
    const r = await cancelMovement({ id: 'mv-1', fromStatus: 'acknowledged' })
    expect(mocks.transitionMovement.mock.calls[0][0].confirmClosedStore).toBeFalsy()
    expect(r).toEqual({ ok: true, revertedToPriorState: true })
  })

  it('cancel returns storeClosed on a refusal', async () => {
    mocks.transitionMovement.mockResolvedValue({ ok: false, error: 'msg', storeClosed: closedInfo })
    expect(await cancelMovement({ id: 'mv-1', fromStatus: 'acknowledged' })).toEqual({ ok: false, error: 'msg', storeClosed: closedInfo })
  })

  it('resubmit forwards the confirm and passes followUp through', async () => {
    mocks.transitionMovement.mockResolvedValue({ ...okFunnel, followUp: 'fu' })
    const r = await resubmitMovement({ id: 'mv-1', fromStatus: 'acknowledged', confirmClosedStore: true })
    expect(mocks.transitionMovement).toHaveBeenCalledWith(expect.objectContaining({ confirmClosedStore: true, toStatus: 'pending' }))
    expect(r).toEqual({ ok: true, revertedToPriorState: true, followUp: 'fu' })
  })

  it('resubmit returns storeClosed on a refusal', async () => {
    mocks.transitionMovement.mockResolvedValue({ ok: false, error: 'msg', storeClosed: closedInfo })
    expect(await resubmitMovement({ id: 'mv-1', fromStatus: 'acknowledged' })).toEqual({ ok: false, error: 'msg', storeClosed: closedInfo })
  })
})

describe('cancelMovement closeIfGuardOnDuty: the "already on duty" shortcut re-checks the guard on the server', () => {
  const approvedRbtd = { movement_type: 'request_back_to_duty', review_status: 'approved_back_to_duty', guard_id: 'g-1' }
  const close = () => cancelMovement({ id: 'mv-1', fromStatus: 'approved_back_to_duty', reason: 'Guard already back on duty', closeIfGuardOnDuty: true })

  // Failure caught: the guard went back on leave after the queue loaded, and the one-click shortcut still cancels the approved
  // return and records "Guard already back on duty" as the reason.
  it('a guard who is no longer on duty leaves the request open: fixed refusal, the funnel is never called', async () => {
    mocks.movementRow = { ...approvedRbtd, guard_status: 'on_leave' }
    const r = await close()
    expect(r).toEqual({ ok: false, error: expect.stringContaining('no longer back on duty') })
    expect(mocks.transitionMovement).not.toHaveBeenCalled()
  })

  it('a request that is no longer an approved return is refused the same way', async () => {
    mocks.movementRow = { movement_type: 'request_back_to_duty', review_status: 'cancelled', guard_status: 'on_duty' }
    expect(await close()).toMatchObject({ ok: false })
    expect(mocks.transitionMovement).not.toHaveBeenCalled()
  })

  it('a guard who is on duty (or borrowed) is closed through the same cancel, reason intact', async () => {
    for (const guard_status of ['on_duty', 'borrowed']) {
      mocks.transitionMovement.mockClear()
      mocks.movementRow = { ...approvedRbtd, guard_status }
      expect(await close()).toEqual({ ok: true, revertedToPriorState: true })
      expect(mocks.transitionMovement).toHaveBeenCalledWith(expect.objectContaining({ toStatus: 'cancelled', reason: 'Guard already back on duty' }))
    }
  })

  // Failure caught: the guard went on leave BETWEEN the re-read above and the commit; without the precondition the database never compared
  // the status and the request was closed with "Guard already back on duty".
  it('sends the status it just read as the database precondition, and a guard_status conflict from the commit is the shortcut\'s stale message', async () => {
    mocks.movementRow = { ...approvedRbtd, guard_status: 'on_duty' }
    mocks.transitionMovement.mockResolvedValue({ ok: false, error: GUARD_STATUS_CHANGED_ON_REVIEW_MESSAGE })
    expect(await close()).toEqual({ ok: false, error: expect.stringContaining('no longer back on duty') })
    expect(mocks.transitionMovement).toHaveBeenCalledWith(expect.objectContaining({ guardCheck: { guardId: 'g-1', status: 'on_duty' } }))
  })

  it('an ordinary cancel (no flag) reads nothing extra and is unchanged', async () => {
    mocks.movementRow = { ...approvedRbtd, guard_status: 'on_leave' }
    expect(await cancelMovement({ id: 'mv-1', fromStatus: 'approved_back_to_duty' })).toMatchObject({ ok: true })
    expect(mocks.transitionMovement.mock.calls[0][0]).not.toHaveProperty('guardCheck')
  })
})

describe('R5-F2: a lost commit reply (outcomeUnknown) passes through cancel / resubmit / withdraw', () => {
  const unknown = { ok: false, error: 'Outcome unknown — open the movement to check', outcomeUnknown: true }

  it('cancel and resubmit carry the flag, and never invent it on a plain refusal', async () => {
    mocks.transitionMovement.mockResolvedValue(unknown)
    expect(await cancelMovement({ id: 'mv-1', fromStatus: 'acknowledged', confirmClosedStore: true })).toEqual(unknown)
    expect(await resubmitMovement({ id: 'mv-1', fromStatus: 'acknowledged', confirmClosedStore: true })).toEqual(unknown)
    mocks.transitionMovement.mockResolvedValue({ ok: false, error: 'msg' })
    expect(await cancelMovement({ id: 'mv-1', fromStatus: 'acknowledged' })).not.toHaveProperty('outcomeUnknown')
    expect(await resubmitMovement({ id: 'mv-1', fromStatus: 'acknowledged' })).not.toHaveProperty('outcomeUnknown')
  })

  it('withdraw carries the flag', async () => {
    mocks.movementRow = { submitted_by: 'u-1', review_status: 'flagged' }
    mocks.transitionMovement.mockResolvedValue(unknown)
    expect(await withdrawMovement({ id: 'mv-1', reason: 'filed in error', confirmClosedStore: true })).toEqual(unknown)
  })
})

describe('withdrawMovement: admin-only (#2869)', () => {
  beforeEach(() => {
    mocks.movementRow = { submitted_by: 'u-1', review_status: 'flagged' }
  })

  it('an admin forwards it and gets followUp back', async () => {
    mocks.transitionMovement.mockResolvedValue({ ...okFunnel, followUp: 'fu' })
    const r = await withdrawMovement({ id: 'mv-1', reason: 'filed in error', confirmClosedStore: true })
    expect(mocks.transitionMovement).toHaveBeenCalledWith(expect.objectContaining({ actorRole: 'admin', confirmClosedStore: true }))
    expect(r).toEqual({ ok: true, followUp: 'fu' })
  })

  // Failure caught: the original filer (movementRow.submitted_by === the caller, a supervisor) is let through to the funnel, which the database
  // then refuses with raw text — a non-admin must get a plain refusal up front and nothing may be written.
  it('a non-admin filer is refused up front, before the funnel runs', async () => {
    mocks.editGate.mockResolvedValue({ ok: false, error: 'Only admins can withdraw a movement' })
    mocks.movementRow = { submitted_by: 'u-1', review_status: 'pending' }
    expect(await withdrawMovement({ id: 'mv-1', reason: 'filed in error' })).toEqual({ ok: false, error: 'Only admins can withdraw a movement' })
    expect(mocks.editGate).toHaveBeenCalledWith('deployment', 'withdraw a movement')
    expect(mocks.transitionMovement).not.toHaveBeenCalled()
    expect(mocks.directWrites).toEqual([])
  })

  it('an admin who is not the filer withdraws as admin', async () => {
    mocks.movementRow = { submitted_by: 'someone-else', review_status: 'pending' }
    expect(await withdrawMovement({ id: 'mv-1', reason: 'filed in error' })).toEqual({ ok: true })
    expect(mocks.transitionMovement).toHaveBeenCalledWith(expect.objectContaining({ actorRole: 'admin', toStatus: 'withdrawn' }))
  })

  it('returns storeClosed on a refusal', async () => {
    mocks.transitionMovement.mockResolvedValue({ ok: false, error: 'closed', storeClosed: { ...closedInfo, canConfirm: true } })
    expect(await withdrawMovement({ id: 'mv-1', reason: 'filed in error' })).toEqual({
      ok: false, error: 'closed', storeClosed: { ...closedInfo, canConfirm: true },
    })
  })
})

describe('returnBorrowedMovement: one atomic RPC behind the same gates', () => {
  it('a non-admin is refused before anything is read or called', async () => {
    mocks.roles = ['supervisor']
    expect(await returnBorrowedMovement(form({ movementId: 'mv-1' }))).toEqual({ ok: false, error: 'Only admins can return a borrowed guard.' })
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(mocks.directWrites).toEqual([])
  })

  it('a read-only deployment classification is refused by the section gate', async () => {
    mocks.sectionGate.mockResolvedValue({ ok: false, error: 'read-only' })
    expect(await returnBorrowedMovement(form({ movementId: 'mv-1' }))).toEqual({ ok: false, error: 'read-only' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a missing id is refused', async () => {
    expect(await returnBorrowedMovement(form({}))).toEqual({ ok: false, error: 'Missing movement id.' })
  })

  it('a loan that is not borrowed is "Not an active borrowed loan." and no RPC runs', async () => {
    mocks.movementRow = { ...loan, review_status: 'cancelled' }
    expect(await returnBorrowedMovement(form({ movementId: 'mv-1' }))).toEqual({ ok: false, error: 'Not an active borrowed loan.' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('an already-returned loan is an idempotent success, no RPC', async () => {
    mocks.movementRow = { ...loan, returned_at: '2026-11-01T00:00:00Z' }
    expect(await returnBorrowedMovement(form({ movementId: 'mv-1' }))).toEqual({ ok: true })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('returns through gm_return_borrowed with the flag OFF, writes nothing directly, audits the restored store', async () => {
    expect(await returnBorrowedMovement(form({ movementId: 'mv-1' }))).toEqual({ ok: true })
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
    expect(mocks.rpc).toHaveBeenCalledWith('gm_return_borrowed', { p_movement_id: 'mv-1', p_unassign_if_store_closed: false })
    expect(mocks.directWrites).toEqual([])
    const ev = mocks.audit.mock.calls[0][0] as { metadata: Record<string, unknown> }
    expect(ev.metadata).toEqual({ guard_id: 'g-1', restored_detachment_id: 'd-home', how: 'returned' })
  })

  it('the flag is forwarded ONLY for the confirmed retry; junk values do not count', async () => {
    await returnBorrowedMovement(form({ movementId: 'mv-1', confirmClosedStore: 'yes' }))
    expect(mocks.rpc).toHaveBeenLastCalledWith('gm_return_borrowed', { p_movement_id: 'mv-1', p_unassign_if_store_closed: false })
    await returnBorrowedMovement(form({ movementId: 'mv-1', confirmClosedStore: 'true' }))
    expect(mocks.rpc).toHaveBeenLastCalledWith('gm_return_borrowed', { p_movement_id: 'mv-1', p_unassign_if_store_closed: true })
  })

  it('a store_closed reply is a confirmable failure carrying the store and guard name; no audit, no write', async () => {
    mocks.rpcReply = {
      data: { status: 'conflict', reason: 'store_closed', detachment_id: 'd-home', detachment_name: 'Alpha Mall', end_date: '2026-10-31' },
      error: null, status: 200,
    }
    const r = await returnBorrowedMovement(form({ movementId: 'mv-1' }))
    expect(r).toMatchObject({
      ok: false,
      storeClosed: { kind: 'revert', canConfirm: true, detachmentId: 'd-home', detachmentName: 'Alpha Mall', endDate: '2026-10-31', guardName: 'Juan Synthetic' },
    })
    expect((r as { error: string }).error).toContain('Juan Synthetic would go back to Alpha Mall, which closed on October 31, 2026.')
    expect(mocks.audit).not.toHaveBeenCalled()
    expect(JSON.stringify(mocks.consoleError.mock.calls)).not.toContain('Juan Synthetic')
  })

  it('a confirmed unassign succeeds with a followUp and records store_closed_unassigned in the audit metadata', async () => {
    mocks.rpcReply = { data: { status: 'returned', store_closed_unassigned: 'd-home' }, error: null, status: 200 }
    const r = await returnBorrowedMovement(form({ movementId: 'mv-1', confirmClosedStore: 'true' }))
    expect(r).toEqual({ ok: true, followUp: 'Juan Synthetic was restored without a store — reassign them.', restoredWithoutStore: true })
    const ev = mocks.audit.mock.calls[0][0] as { metadata: Record<string, unknown> }
    expect(ev.metadata).toEqual({ guard_id: 'g-1', restored_detachment_id: null, how: 'returned', store_closed_unassigned: 'd-home' })
  })

  // PR 4b: a guard who is no longer 'borrowed' is no longer a "not_borrowed" answer (the loan is closed and answers `stamped`), so
  // not_borrowed now means "not an active borrowed loan" (an unknown or already-cancelled loan).
  it('already_returned (a race) is a success; not_borrowed says it is not an active borrowed loan', async () => {
    mocks.rpcReply = { data: { status: 'already_returned' }, error: null, status: 200 }
    expect(await returnBorrowedMovement(form({ movementId: 'mv-1' }))).toEqual({ ok: true })
    mocks.rpcReply = { data: { status: 'not_borrowed' }, error: null, status: 200 }
    expect(await returnBorrowedMovement(form({ movementId: 'mv-1' }))).toEqual({
      ok: false, error: 'Not an active borrowed loan.',
    })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('busy, refused and unknown replies get fixed text, and only an unknown one claims outcomeUnknown', async () => {
    mocks.rpcReply = { data: null, error: { code: '55P03', message: 'sql text' }, status: 500 }
    expect(await returnBorrowedMovement(form({ movementId: 'mv-1' }))).toEqual({ ok: false, error: GUARD_RECORD_BUSY_MESSAGE })
    mocks.rpcReply = { data: null, error: { code: 'P0002', message: 'sql text' }, status: 400 }
    expect(await returnBorrowedMovement(form({ movementId: 'mv-1' }))).toEqual({ ok: false, error: GUARD_RECORD_NOT_UPDATED_MESSAGE })
    mocks.rpcReply = { data: null, error: { code: undefined, message: '<html>' }, status: 502 }
    expect(await returnBorrowedMovement(form({ movementId: 'mv-1' }))).toEqual({
      ok: false, error: "Couldn't confirm the return. Refresh: if the loan is still listed, press Return again.", outcomeUnknown: true,
    })
    expect(mocks.audit).not.toHaveBeenCalled()
    expect(JSON.stringify(mocks.consoleError.mock.calls)).not.toContain('sql text')
  })
})
