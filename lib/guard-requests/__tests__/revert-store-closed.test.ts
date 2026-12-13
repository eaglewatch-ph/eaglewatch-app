import { beforeEach, describe, expect, it, vi } from 'vitest'

// Closed-store guard on Guard Request cancel / undo-approval (#1778 Design 13). For an ADMIN on a request that already materialized a
// movement: (1) probe the restore target with gm_closed_store_conflict(p_lock := false) and, on a hit without the admin's confirm,
// return storeClosed with NOTHING changed; (2) transitionStatus with `restoreGuard`, which runs the status change, its audit row AND the
// guard restore, the movement delete and the link clear in ONE transaction (gm_revert_request_bound: locked re-check; X1).
// A hit at step 2 (the store closed after the unlocked probe) changes NOTHING either: the request keeps its status and the admin
// gets the same storeClosed prompt (R1-B1). A non-admin owner keeps today's direct writes.

const m = vi.hoisted(() => ({
  isAdmin: true,
  userId: 'admin-1',
  req: null as Record<string, unknown> | null,
  guard: { status: 'on_leave', detachment_id: 'd-target', full_name: 'Juan Synthetic' } as Record<string, unknown> | null,
  probe: { data: null, error: null } as { data: unknown; error: unknown },
  movement: null as Record<string, unknown> | null, // the guard_movement_reports row the probe reads (R2-B2); null = unreadable, the probe asks nothing (R3-B1)
  keeps: { data: false, error: null } as { data: unknown; error: unknown }, // gm_transfer_undo_keeps_store (#3116)
  target: { data: null, error: null } as { data: unknown; error: unknown }, // gm_dayoff_restore_target (#3116 R1-B2): null = no holder, the undo goes on duty
  transition: { ok: true, requestId: 'req-1', restore: { kind: 'done', unassigned: null } } as Record<string, unknown>,
  transitionArgs: [] as Array<Record<string, unknown>>,
  calls: [] as string[],
  rpcArgs: [] as Array<{ name: string; args: Record<string, unknown> }>,
  writes: [] as Array<{ table: string; op: string; payload?: unknown }>,
  audit: vi.fn(async (_e: unknown) => undefined),
  consoleError: vi.fn(),
  consoleWarn: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
// The Deployment edit gate (cancel / undo-approval, admin path) is covered in actions.atomic-writes.test.ts; here the admin is an editor.
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdmin: vi.fn(async () => ({ isAdmin: m.isAdmin })),
  assertDetachmentAccess: vi.fn(async () => true),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(), rateLimitError: vi.fn() }))
vi.mock('../status-transitions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../status-transitions')>()),
  transitionStatus: vi.fn(async (args: Record<string, unknown>) => {
    m.calls.push('transitionStatus')
    m.transitionArgs.push(args)
    return m.transition
  }),
}))
vi.mock('../notifications', () => ({ fanOutNotifications: vi.fn(async () => undefined), COGUARD_EXCLUDED_STATUS_IN_LIST: '(x)' }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: m.audit, AUDIT_ACTIONS: { movement: { update: 'guard_movement.update' } } }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: m.userId } } }) },
    rpc: async (name: string, args: Record<string, unknown>) => {
      m.calls.push(`rpc:${name}`)
      m.rpcArgs.push({ name, args })
      return name === 'gm_transfer_undo_keeps_store' ? m.keeps : name === 'gm_dayoff_restore_target' ? m.target : m.probe // the only rpcs the action itself calls are the probes; the restore rides transitionStatus
    },
    from: (table: string) => {
      let op = 'select'
      let payload: unknown
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        update: (p: unknown) => { op = 'update'; payload = p; return q },
        delete: () => { op = 'delete'; return q },
        single: async () => ({ data: m.req, error: null }),
        maybeSingle: async () => ({ data: table === 'employees' ? m.guard : table === 'guard_movement_reports' ? m.movement : null, error: null }),
        then: (res: (v: unknown) => unknown) => {
          if (op !== 'select') {
            m.calls.push(`${table}.${op}`)
            m.writes.push({ table, op, payload })
          }
          return Promise.resolve({ data: null, error: null }).then(res)
        },
      }
      return q
    },
  }),
}))

import { cancelRequest, unapproveRequest } from '../actions'
import { ALREADY_MOVED_MESSAGE, REQUEST_CHANGED_MESSAGE } from '../status-transitions'

const MV_9 = '99999999-9999-4999-8999-999999999999' // the movement a default request links (a confirmation retry carries it, R5-B1)
const D_HOME = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' // the home store a default transfer restores to (a confirmation retry carries it, R1-B3)
const request = (over: Record<string, unknown> = {}) => ({
  id: 'req-1', status: 'approved', materialized_movement_id: MV_9, subject_guard_id: 'g-1', request_type: 'transfer',
  filing_supervisor_id: 'sup-1', detachment_id: D_HOME, start_date: '2000-01-01', end_date: null, ...over,
})
const STORE = { detachment_id: D_HOME, detachment_name: 'Alpha Mall', end_date: '2026-10-31' }
const CLOSED_REPLY = { status: 'conflict', reason: 'store_closed', ...STORE }

beforeEach(() => {
  m.isAdmin = true
  m.userId = 'admin-1'
  m.req = request()
  m.guard = { status: 'on_leave', detachment_id: 'd-target', full_name: 'Juan Synthetic' }
  m.movement = { applied_to_status: true, review_status: 'acknowledged' }
  m.probe = { data: null, error: null }
  m.keeps = { data: false, error: null }
  m.target = { data: null, error: null }
  m.transition = { ok: true, requestId: 'req-1', restore: { kind: 'done', unassigned: null } }
  m.transitionArgs = []
  m.calls = []
  m.rpcArgs = []
  m.writes = []
  m.audit.mockClear()
  m.consoleError.mockReset()
  m.consoleWarn.mockReset()
  vi.spyOn(console, 'error').mockImplementation(m.consoleError)
  vi.spyOn(console, 'warn').mockImplementation(m.consoleWarn)
})

describe.each([
  ['cancelRequest', (extra: object = {}) => cancelRequest({ request_id: 'req-1', ...extra }), 'cancel'],
  ['unapproveRequest', (extra: object = {}) => unapproveRequest({ request_id: 'req-1', ...extra }), 'unapprove'],
] as const)('%s, admin, materialized movement', (_name, run, kind) => {
  it('a probe hit without the confirm changes NOTHING and returns a confirmable storeClosed', async () => {
    m.probe = { data: CLOSED_REPLY, error: null }
    const r = await run()
    expect(r).toMatchObject({
      ok: false,
      storeClosed: { kind: 'revert', canConfirm: true, detachmentId: D_HOME, detachmentName: 'Alpha Mall', endDate: '2026-10-31', guardName: 'Juan Synthetic' },
    })
    expect((r as { error: string }).error).toContain('Juan Synthetic would go back to Alpha Mall, which closed on October 31, 2026.')
    expect(m.calls).toEqual(['rpc:gm_transfer_undo_keeps_store', 'rpc:gm_dayoff_restore_target', 'rpc:gm_closed_store_conflict']) // no status change, no restore, no delete, no link clear
    expect(m.writes).toEqual([])
  })

  // R4-B1: the confirm dialog spans two calls. The refusal names the movement the admin was shown; the retry sends it back, so a request
  // re-linked to a NEW movement meanwhile is refused by the locked comparison instead of having that new movement deleted.
  const MV_A = '11111111-1111-4111-8111-111111111111'
  const MV_B = '22222222-2222-4222-8222-222222222222'

  it('R4-B1: a refusal names the movement it asked about, and the retry carrying it sends that movement as the expected one', async () => {
    m.req = request({ materialized_movement_id: MV_A })
    m.probe = { data: CLOSED_REPLY, error: null }
    const first = await run()
    expect(first).toMatchObject({ ok: false, movementId: MV_A })

    m.probe = { data: null, error: null }
    await run({ confirmClosedStore: true, expectedMovementId: MV_A, expectedRestoreDetachmentId: D_HOME })
    expect(m.transitionArgs[m.transitionArgs.length - 1]).toMatchObject({ materializedMovementId: MV_A })
  })

  // R1-B3: the confirmation is for the store the admin was shown. A transfer's home store changed to another one between the prompt and the retry
  // (the movement link did not): the retry is refused as changed before the probe, with no transition, instead of restoring the guard to the new store.
  const D_OTHER = 'd-other'

  it('R1-B3: a refusal names the restore store, the retry carrying it sends the read store through to the restore', async () => {
    m.probe = { data: CLOSED_REPLY, error: null }
    expect(await run()).toMatchObject({ ok: false, movementId: MV_9, restoreDetachmentId: D_HOME })

    m.probe = { data: null, error: null }
    await run({ confirmClosedStore: true, expectedMovementId: MV_9, expectedRestoreDetachmentId: D_HOME })
    expect(m.transitionArgs[m.transitionArgs.length - 1]).toMatchObject({ restoreGuard: { restoreDet: D_HOME } })
  })

  it.each([
    ['a store confirm', { confirmClosedStore: true }],
    ['a licence reason', { licenceOverrideReason: 'Renewal filed, synthetic' }],
  ])('R1-B3: %s for store A while the request now restores to B is refused as changed, with no probe, no transition and no write', async (_l, extra) => {
    m.req = request({ detachment_id: D_OTHER })
    m.probe = { data: CLOSED_REPLY, error: null }
    expect(await run({ ...extra, expectedMovementId: MV_9, expectedRestoreDetachmentId: D_HOME })).toEqual({ ok: false, error: REQUEST_CHANGED_MESSAGE })
    expect(m.calls).toEqual([])
    expect(m.transitionArgs).toEqual([])
    expect(m.writes).toEqual([])
  })

  it('R1-B3: a confirmation that carries no store for a request that restores one is refused as changed (fail closed)', async () => {
    expect(await run({ confirmClosedStore: true, expectedMovementId: MV_9 })).toEqual({ ok: false, error: REQUEST_CHANGED_MESSAGE })
    expect(m.transitionArgs).toEqual([])
  })

  // R5-S1: the request now links B (another admin undid A, re-approved, and the cron posted B): a retry carrying A is refused BEFORE the
  // closed-store probe, so the admin is never shown a fresh prompt about B that the locked comparison would refuse anyway.
  it.each([
    ['a store confirm', { confirmClosedStore: true }],
    ['a licence reason', { licenceOverrideReason: 'Renewal filed, synthetic' }],
  ])('R5-S1: %s carrying A while the request links B is refused as changed, with no probe, no transition and no write', async (_l, extra) => {
    m.req = request({ materialized_movement_id: MV_B })
    m.probe = { data: CLOSED_REPLY, error: null } // would raise a NEW closed-store prompt for B if the probe ran
    expect(await run({ ...extra, expectedMovementId: MV_A })).toEqual({ ok: false, error: REQUEST_CHANGED_MESSAGE })
    expect(m.calls).toEqual([])
    expect(m.writes).toEqual([])
  })

  // R5-B1: a confirmation answers a refusal that named a movement, so it must carry that movement. Left out (or null), the server would read the
  // request's CURRENT movement (B) itself and a confirmation meant for A would delete B.
  it.each([
    ['a store confirm, movement omitted', { confirmClosedStore: true }],
    ['a store confirm, movement null', { confirmClosedStore: true, expectedMovementId: null }],
    ['a licence reason, movement omitted', { licenceOverrideReason: 'Renewal filed, synthetic' }],
    ['a licence reason, movement null', { licenceOverrideReason: 'Renewal filed, synthetic', expectedMovementId: null }],
  ])('R5-B1: %s is refused as changed before anything is read or written', async (_l, extra) => {
    m.req = request({ materialized_movement_id: MV_B })
    expect(await run(extra)).toEqual({ ok: false, error: REQUEST_CHANGED_MESSAGE })
    expect(m.calls).toEqual([])
    expect(m.transitionArgs).toEqual([])
    expect(m.writes).toEqual([])
  })

  it('R4-B1: without a carried movement the one read server-side is used; a non-uuid carried id is refused before anything is read or written', async () => {
    m.req = request({ materialized_movement_id: MV_B })
    await run()
    expect(m.transitionArgs[0]).toMatchObject({ materializedMovementId: MV_B })

    m.calls = []
    const r = await run({ confirmClosedStore: true, expectedMovementId: 'not-a-uuid' })
    expect(r).toMatchObject({ ok: false })
    expect(m.calls).toEqual([])
  })

  it('the probe is a no-lock dry read of (guard status, guard store) -> (on_duty, the request\'s home store for a transfer)', async () => {
    await run()
    expect(m.rpcArgs[2]).toEqual({
      name: 'gm_closed_store_conflict',
      args: { p_cur_status: 'on_leave', p_cur_det: 'd-target', p_new_status: 'on_duty', p_new_det: D_HOME, p_lock: false },
    })
  })

  it('a non-transfer request probes the guard\'s own store (status-only restore)', async () => {
    m.req = request({ request_type: 'vacation_leave' })
    await run()
    expect(m.rpcArgs[0].args).toMatchObject({ p_new_det: 'd-target', p_lock: false })
  })

  it('X1: open home store: ONE transitionStatus call carries the restore, the movement delete and the link clear; the action makes NO separate cleanup write; flag off', async () => {
    const r = await run()
    expect(r).toMatchObject({ ok: true })
    expect(r).not.toHaveProperty('followUp')
    expect(r).not.toHaveProperty('restoredWithoutStore')
    const order = m.calls.filter((c) => c === 'transitionStatus' || c.startsWith('rpc:gm_restore') || c === 'guard_movement_reports.delete')
    expect(order).toEqual(['transitionStatus']) // no separate restore call and no separate delete: both are inside the transition
    expect(m.transitionArgs[0]).toMatchObject({
      requestId: 'req-1',
      restoreGuard: { guardId: 'g-1', restoreDet: D_HOME, restoreDetGiven: true, unassignIfStoreClosed: false },
    })
    // the guard itself is written ONLY by the RPC
    expect(m.writes).toEqual([]) // not the movement delete, not the link clear (undo-approval), not the guard
  })

  it('R1-F1: the RPC kept the movement (an AWOL case still references it): the revert stands, the warning names the leftover movement, no write from the action', async () => {
    m.transition = { ok: true, requestId: 'req-1', restore: { kind: 'done', unassigned: null, movementKept: true } }
    const r = await run()
    expect(r).toMatchObject({ ok: true })
    expect((r as { followUp?: string }).followUp).toBe(`${kind === 'cancel' ? 'The request was cancelled' : 'The request was moved back to pending'}, and Juan Synthetic's record was restored, but the guard movement is still on the list and has to be deleted by hand.`)
    expect(r).not.toHaveProperty('restoredWithoutStore')
    expect(m.writes).toEqual([])
    expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('Juan Synthetic')
  })

  it('R1-F1: kept movement AND a confirmed restore without a store: both sentences, the no-store flag stays', async () => {
    m.probe = { data: CLOSED_REPLY, error: null }
    m.transition = { ok: true, requestId: 'req-1', restore: { kind: 'done', unassigned: D_HOME, movementKept: true } }
    const r = await run({ confirmClosedStore: true, expectedMovementId: MV_9, expectedRestoreDetachmentId: D_HOME })
    expect((r as { followUp?: string }).followUp).toBe(`${kind === 'cancel' ? 'The request was cancelled' : 'The request was moved back to pending'}, and Juan Synthetic's record was restored, but the guard movement is still on the list and has to be deleted by hand. Juan Synthetic was restored without a store — reassign them.`)
    expect(r).toMatchObject({ restoredWithoutStore: true })
    // R2-B1: the kept-movement warning also rides on its own, without the no-store sentence, so "Reassign to an open store" can show it.
    expect((r as { otherFollowUp?: string }).otherFollowUp).toBe(`${kind === 'cancel' ? 'The request was cancelled' : 'The request was moved back to pending'}, and Juan Synthetic's record was restored, but the guard movement is still on the list and has to be deleted by hand.`)
  })

  // R2-B2: the database only RELEASES a dead linked movement (reply movement_released, no restore): the app must not ask the closed-store question for it nor say the guard was put back.
  it.each([
    ['cancelled', { applied_to_status: true, review_status: 'cancelled' }],
    ['withdrawn', { applied_to_status: true, review_status: 'withdrawn' }],
    ['never applied', { applied_to_status: false, review_status: 'pending' }],
    ['unreadable (R3-B1: fails open like the other probe reads)', null],
  ])('R2-B2: a %s linked movement skips the closed-store question (catches asking an editor to pick a store for a restore that never happens)', async (_l, mv) => {
    m.movement = mv
    m.probe = { data: CLOSED_REPLY, error: null }
    const r = await run()
    expect(r).not.toHaveProperty('storeClosed')
    expect(m.calls).not.toContain('rpc:gm_closed_store_conflict')
    expect(m.transitionArgs).toHaveLength(1)
  })

  it('R2-B2: a live linked movement still gets the closed-store question', async () => {
    m.movement = { applied_to_status: true, review_status: 'acknowledged' }
    m.probe = { data: CLOSED_REPLY, error: null }
    expect(await run()).toMatchObject({ ok: false, storeClosed: { kind: 'revert' } })
  })

  it('R2-B2: a released reply is no restore: a "left as it is" follow-up, no restoredWithoutStore, no "restored" / "went back" wording', async () => {
    m.transition = { ok: true, requestId: 'req-1', restore: { kind: 'done', unassigned: null, released: true } }
    const r = await run({ confirmClosedStore: true, expectedMovementId: MV_9, expectedRestoreDetachmentId: D_HOME })
    expect(r).toMatchObject({ ok: true })
    expect(r).not.toHaveProperty('restoredWithoutStore')
    const f = (r as { followUp?: string }).followUp ?? ''
    expect(f).toContain('left as it is')
    expect(f).toContain('only the request')
    expect(f).not.toContain('already been cancelled')   // R3-B2: a never-applied (pending) movement was not cancelled
    expect(f).not.toMatch(/restored|went back/i)
  })

  // R2-B3: server-action arguments arrive at runtime; a non-string store id must be refused, not reach toLowerCase().
  it.each([['a number', 5], ['an object', { id: 1 }], ['a malformed string', 'not-a-uuid']])('R2-B3: %s as expectedRestoreDetachmentId is refused without a throw and without any read or write', async (_l, bad) => {
    const r = await run({ confirmClosedStore: true, expectedMovementId: MV_9, expectedRestoreDetachmentId: bad })
    expect(r).toMatchObject({ ok: false })
    expect(m.calls).toEqual([])
    expect(m.transitionArgs).toEqual([])
  })

  it('a non-transfer restore sends no store (p_restore_det_given = false)', async () => {
    m.req = request({ request_type: 'vacation_leave' })
    await run()
    expect(m.transitionArgs[0].restoreGuard).toMatchObject({ restoreDet: null, restoreDetGiven: false })
  })

  it('confirmed: the flag rides the restore; the request changes, followUp + audit say so, and still no separate delete', async () => {
    m.probe = { data: CLOSED_REPLY, error: null }
    m.transition = { ok: true, requestId: 'req-1', restore: { kind: 'done', unassigned: D_HOME, restoredStatus: 'on_vacation_leave' } }
    const r = await run({ confirmClosedStore: true, expectedMovementId: MV_9, expectedRestoreDetachmentId: D_HOME })
    expect(r).toMatchObject({ ok: true, followUp: 'Juan Synthetic was restored without a store — reassign them.', restoredWithoutStore: true, restoredStatus: 'on_vacation_leave' })
    expect(r).not.toHaveProperty('otherFollowUp') // the no-store sentence is the only one: nothing else for the reassign to show
    expect(m.transitionArgs[0].restoreGuard).toMatchObject({ unassignIfStoreClosed: true })
    expect(m.writes).toEqual([])
    const ev = m.audit.mock.calls[0][0] as { metadata: Record<string, unknown> }
    expect(ev.metadata).toMatchObject({ guard_id: 'g-1', store_closed_unassigned: D_HOME })
    expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('Juan Synthetic')
  })

  it('R1-B1, order 1: the store closes AFTER the probe. The locked restore refuses, the request is NOT changed, the admin gets the prompt', async () => {
    m.transition = { ok: false, error: 'x', restore: { kind: 'store_closed', ...{ detachmentId: D_HOME, detachmentName: 'Alpha Mall', endDate: '2026-10-31' } } }
    const r = await run()
    expect(r).toMatchObject({
      ok: false,
      storeClosed: { kind: 'revert', canConfirm: true, detachmentId: D_HOME, detachmentName: 'Alpha Mall', endDate: '2026-10-31', guardName: 'Juan Synthetic' },
    })
    expect((r as { error: string }).error).toContain('Juan Synthetic would go back to Alpha Mall')
    expect(m.calls).toEqual(['rpc:gm_transfer_undo_keeps_store', 'rpc:gm_dayoff_restore_target', 'rpc:gm_closed_store_conflict', 'transitionStatus']) // nothing after the refused transition
    expect(m.writes).toEqual([])                                                  // no delete, no link clear
  })

  it('R1-B1, order 2: the same refusal, then the admin confirms: the retry goes through (the request was never cancelled / un-approved)', async () => {
    m.transition = { ok: false, error: 'x', restore: { kind: 'store_closed', detachmentId: D_HOME, detachmentName: 'Alpha Mall', endDate: null } }
    expect(await run()).toMatchObject({ ok: false, storeClosed: { canConfirm: true } })
    m.calls = []
    m.transition = { ok: true, requestId: 'req-1', restore: { kind: 'done', unassigned: D_HOME } }
    const r = await run({ confirmClosedStore: true, expectedMovementId: MV_9, expectedRestoreDetachmentId: D_HOME })
    expect(r).toMatchObject({ ok: true, restoredWithoutStore: true })
    expect(m.transitionArgs[1].fromStatus).toBe('approved') // the request is still in its original status (retried from it)
    expect(m.writes).toEqual([])
  })

  it('a restore that did not commit (busy / refused / unknown) returns the transition error and deletes nothing', async () => {
    m.transition = { ok: false, error: 'Try again in a minute.', restore: { kind: 'busy', code: '55P03' } }
    expect(await run()).toEqual({ ok: false, error: 'Try again in a minute.' })
    expect(m.writes).toEqual([])
  })

  it('R4-F1 / R5-B1: a lost restore reply (unknown) carries outcomeUnknown so "Reassign to an open store" can tell it from a refusal, and the movement and restore store it asked about so that reassign (a confirmation) can carry it', async () => {
    m.transition = { ok: false, error: 'The request may or may not have changed.', restore: { kind: 'unknown' } }
    expect(await run()).toEqual({ ok: false, error: 'The request may or may not have changed.', outcomeUnknown: true, movementId: MV_9, restoreDetachmentId: D_HOME })
    expect(m.writes).toEqual([])
  })

  it('R1-F2 / R3-F2: the guard is permanently out. The request changed, the guard was left alone: ok + a "no longer active, movement kept" warning (not "could not be restored"), logged below error level, no delete', async () => {
    m.transition = { ok: true, requestId: 'req-1', restore: { kind: 'guard_out' } }
    const r = await run()
    expect(r).toMatchObject({ ok: true })
    const followUp = (r as { followUp?: string }).followUp
    expect(followUp).toMatch(/Juan Synthetic is no longer active, so their record was left as it is; the guard movement was kept\./)
    expect(followUp).not.toMatch(/could not be restored/)
    expect(r).not.toHaveProperty('restoredWithoutStore')
    expect(m.calls).not.toContain('guard_movement_reports.delete')
    expect(m.consoleError).not.toHaveBeenCalled()
    expect(m.consoleWarn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(m.consoleWarn.mock.calls)).not.toContain('Juan Synthetic')
  })

  it('R3-F2: a missing restore reply keeps the "could not be restored" warning and the error-level log, and deletes nothing', async () => {
    m.transition = { ok: true, requestId: 'req-1' }
    const r = await run()
    expect(r).toMatchObject({ ok: true })
    expect((r as { followUp?: string }).followUp).toMatch(/Juan Synthetic's record could not be restored/)
    expect(m.calls).not.toContain('guard_movement_reports.delete')
    expect(m.consoleError).toHaveBeenCalledTimes(1)
    expect(m.consoleError.mock.calls[0][1]).toMatchObject({ kind: 'missing' })
    expect(m.consoleWarn).not.toHaveBeenCalled()
  })

  it('R2-F3: a permanently-out guard skips the closed-store probe: no prompt is ever asked, the locked restore answers guard_out', async () => {
    m.guard = { status: 'resigned', detachment_id: null, full_name: 'Juan Synthetic' }
    m.probe = { data: CLOSED_REPLY, error: null }   // would refuse, were the probe asked
    m.transition = { ok: true, requestId: 'req-1', restore: { kind: 'guard_out' } }
    const r = await run()
    expect(m.rpcArgs).toEqual([])                       // the probe rpc is never called
    expect(r).toMatchObject({ ok: true })
    expect(r).not.toHaveProperty('storeClosed')
    expect((r as { followUp?: string }).followUp).toMatch(/Juan Synthetic is no longer active, so their record was left as it is; the guard movement was kept\./)
    expect(m.calls).toContain('transitionStatus')
  })

  it('X1: a lost reply retried: the request is already past that status, so the retry gets the transition error and writes nothing (no second restore, no delete)', async () => {
    m.transition = { ok: false, error: 'Request req-1 is not in approved state (concurrent update?)' }
    expect(await run()).toEqual({ ok: false, error: 'Request req-1 is not in approved state (concurrent update?)' })
    expect(m.writes).toEqual([])
    expect(m.audit).not.toHaveBeenCalled()
  })

  it('X1: the confirmed no-store restore keeps the audit event and the reassign warning with no cleanup log line', async () => {
    m.probe = { data: CLOSED_REPLY, error: null }
    m.transition = { ok: true, requestId: 'req-1', restore: { kind: 'done', unassigned: D_HOME } }
    const r = await run({ confirmClosedStore: true, expectedMovementId: MV_9, expectedRestoreDetachmentId: D_HOME })
    expect(r).toMatchObject({ ok: true, restoredWithoutStore: true, followUp: 'Juan Synthetic was restored without a store — reassign them.' })
    expect(m.consoleError).not.toHaveBeenCalled()
    const ev = m.audit.mock.calls[0][0] as { metadata: Record<string, unknown> }
    expect(ev.metadata).toMatchObject({ guard_id: 'g-1', store_closed_unassigned: D_HOME })
  })

  it('no materialized movement: no probe, no restore, same result as before', async () => {
    m.req = request({ materialized_movement_id: null })
    const r = await run()
    expect(r).toMatchObject({ ok: true })
    expect(m.rpcArgs).toEqual([])
    expect(m.writes).toEqual([])
  })

  // #3116. Failure caught: a transfer undone after a NEWER transfer (the guard now works at the newer store) probing the OLD home store: with that home store closed the admin got a
  // "would go back to <closed store>" prompt for a move the locked restore never makes (it keeps the newer store), and a confirm would wrongly unassign the guard.
  it('#3116 keep-store true: the guard\'s CURRENT store is probed, never the home store, so a closed home store asks nothing', async () => {
    m.keeps = { data: true, error: null }
    await run()
    expect(m.rpcArgs[0]).toEqual({ name: 'gm_transfer_undo_keeps_store', args: { p_guard_id: 'g-1', p_request_id: 'req-1' } })
    expect(m.rpcArgs[1].args).toMatchObject({ p_cur_det: 'd-target', p_new_det: 'd-target', p_lock: false })
  })

  it('#3116 keep-store false: the home store is probed as before (a closed home store still asks)', async () => {
    m.keeps = { data: false, error: null }
    m.probe = { data: CLOSED_REPLY, error: null }
    const r = await run()
    expect(m.rpcArgs[2].args).toMatchObject({ p_new_det: D_HOME })
    expect(r).toMatchObject({ ok: false, storeClosed: { detachmentId: D_HOME } })
  })

  // #3116 R1-B2. Failure caught: a transfer undone while a still-covering leave holds the guard (store closed): the prompt carried no status, so "Reassign to an open store" was offered
  // for a guard who goes back on LEAVE and cannot take an Assignment Order; the probe also asked the closed-store question for on_duty instead of the leave.
  it('#3116 R1-B2: the status helper answers a leave: the hit carries restoredStatus (so the reassign choice is hidden) and the probe asks for that status', async () => {
    m.keeps = { data: false, error: null }
    m.target = { data: 'on_vacation_leave', error: null }
    m.probe = { data: CLOSED_REPLY, error: null }
    const r = await run()
    expect(r).toMatchObject({ ok: false, storeClosed: { restoredStatus: 'on_vacation_leave', detachmentId: D_HOME } })
    expect(m.rpcArgs[1]).toEqual({ name: 'gm_dayoff_restore_target', args: { p_guard_id: 'g-1', p_request_id: 'req-1', p_restore_det: D_HOME, p_restore_det_given: true } })
    expect(m.rpcArgs[2].args).toMatchObject({ p_new_status: 'on_vacation_leave', p_new_det: D_HOME })
  })

  it('#3116 R1-B2: no holder (null) leaves restoredStatus absent; a status rpc error does too, with a constant log line, and the probe still runs for on_duty', async () => {
    m.probe = { data: CLOSED_REPLY, error: null }
    expect((await run() as { storeClosed: object }).storeClosed).not.toHaveProperty('restoredStatus')
    m.target = { data: null, error: { code: 'XX000', message: 'boom' } }
    const r = await run()
    expect((r as { storeClosed: object }).storeClosed).not.toHaveProperty('restoredStatus')
    expect(m.rpcArgs.at(-1)!.args).toMatchObject({ p_new_status: 'on_duty' })
    expect(m.consoleError).toHaveBeenCalledWith('[guard-request-revert] restore-status probe failed, continuing without it', { guardId: 'g-1', code: 'XX000' })
  })

  // Failure caught: treating a failed keep-store read as "false" (probing the home store) would ask a closed-store question that may be wrong; as "true" it would hide a real one.
  // Neither: no probe, the transition is attempted, and the locked restore's two outcomes map as before.
  it('#3116 keep-store rpc error: no closed-store probe, the transition is attempted, restored => ok', async () => {
    m.keeps = { data: null, error: { code: 'XX000', message: 'boom' } }
    m.probe = { data: CLOSED_REPLY, error: null } // would raise a prompt, were the probe asked
    expect(await run()).toMatchObject({ ok: true })
    expect(m.calls).toEqual(['rpc:gm_transfer_undo_keeps_store', 'transitionStatus'])
  })

  it('#3116 keep-store rpc error: the locked restore answers store_closed => the prompt, nothing changed', async () => {
    m.keeps = { data: null, error: { code: 'XX000', message: 'boom' } }
    m.transition = { ok: false, error: 'x', restore: { kind: 'store_closed', detachmentId: D_HOME, detachmentName: 'Alpha Mall', endDate: '2026-10-31' } }
    expect(await run()).toMatchObject({ ok: false, storeClosed: { kind: 'revert', canConfirm: true, detachmentId: D_HOME } })
    expect(m.writes).toEqual([])
  })

  it('a probe error does not block the revert (the locked RPC re-checks)', async () => {
    m.probe = { data: null, error: { code: 'XX000', message: 'boom' } }
    expect(await run()).toMatchObject({ ok: true })
    expect(m.calls).toContain('transitionStatus') // the locked restore inside it is the real check
  })
})

describe('cancelRequest, a non-admin owner (D1)', () => {
  it('a request whose guard was already moved is refused up front: the admin message, no probe, no transition, nothing written', async () => {
    m.isAdmin = false
    m.userId = 'sup-1'
    for (const status of ['approved', 'pending']) {   // a guard_out undo-approval leaves a linked PENDING row
      m.calls.length = 0
      m.writes.length = 0
      m.req = request({ status })
      const r = await cancelRequest({ request_id: 'req-1' })
      expect(r).toEqual({ ok: false, error: ALREADY_MOVED_MESSAGE })
      expect(m.calls).not.toContain('transitionStatus')
      expect(m.rpcArgs).toEqual([])
      expect(m.writes).toEqual([])
    }
  })

  it('no materialized movement: the cancel goes through transitionStatus as before, with no restore rpc and no direct write', async () => {
    m.isAdmin = false
    m.userId = 'sup-1'
    m.req = request({ status: 'pending', materialized_movement_id: null })
    const r = await cancelRequest({ request_id: 'req-1' })
    expect(r).toEqual({ ok: true, data: { id: 'req-1' } })
    expect(m.calls).toContain('transitionStatus')
    expect(m.rpcArgs).toEqual([])
    expect(m.writes).toEqual([])
  })
})

describe('transitionStatus refusing', () => {
  it('stops before the restore and returns its error', async () => {
    m.transition = { ok: false, error: 'not allowed' }
    expect(await cancelRequest({ request_id: 'req-1' })).toEqual({ ok: false, error: 'not allowed' })
    expect(m.writes).toEqual([])
  })
})
