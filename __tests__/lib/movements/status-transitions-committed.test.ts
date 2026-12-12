// transitionMovement failure/follow-up flags (store-shifts follow-ups 3, Task 5;
// follow-ups 4, Task 1 moved every write into the all-or-nothing RPC
// gm_commit_transition).
//
//   committed        — no longer set: the transition commits in ONE transaction,
//                      so a failing employees flip / revert rolls the movement
//                      row back too and the caller gets a plain failure.
//   outcomeUnknown   — set when the RPC's own reply cannot PROVE the database
//                      rejected it (lost reply, gateway 5xx, 4xx with no database
//                      code). supabase-js resolves those, it never throws.
//   followUp         — set on an ok result when a required side effect was
//                      knowingly left undone.
//
// A scripted fake supabase: each `.from(table)` builder answers by table + op
// through `mocks.respond`, so a test says "the employees update fails".

import { beforeEach, describe, expect, it, vi } from 'vitest'

type Reply = { data?: unknown; error?: unknown; status?: number }

const mocks = vi.hoisted(() => ({
  // (table, op) → reply. op: 'single' (maybeSingle), 'update' (awaited update), 'other'.
  respond: ((_table: string, _op: string) => ({ data: null, error: null })) as (
    table: string,
    op: string,
  ) => Reply,
  writes: [] as Array<{ table: string; patch: unknown }>,
  // gm_commit_transition: every plan sent, and the scripted reply.
  rpcCalls: [] as Array<{ name: string; plan: Record<string, any> }>,
  rpcReply: (() => ({ data: { status: 'committed', linked: null }, error: null, status: 200 })) as (
    plan: Record<string, any>,
  ) => Reply,
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: { movement: { review: 'movement.review' } },
}))
vi.mock('@/lib/movements/notifications', () => ({
  fireFilerMovementNotification: vi.fn(async () => undefined),
  movementNotificationEventForEdge: vi.fn(() => null),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: vi.fn(async () => ({ data: false, error: null })) }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    rpc: vi.fn(async (name: string, args: { p: Record<string, any> }) => {
      mocks.rpcCalls.push({ name, plan: args.p })
      return { status: 200, ...mocks.rpcReply(args.p) }
    }),
    from: vi.fn((table: string) => {
      let isUpdate = false
      let isOpenSet = false
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is', 'not', 'or', 'order', 'limit', 'insert']) b[m] = vi.fn(() => b)
      // The AO cancel's "another open RBTD for this guard" look is the only awaited read filtered on review_status IN (...).
      b.in = vi.fn((col: string) => { if (col === 'review_status') isOpenSet = true; return b })
      b.update = vi.fn((patch: unknown) => {
        isUpdate = true
        mocks.writes.push({ table, patch })
        return b
      })
      b.maybeSingle = vi.fn(async () => ({ status: 200, ...mocks.respond(table, 'single') }))
      b.then = (resolve: (v: unknown) => unknown) =>
        resolve({ status: 200, ...mocks.respond(table, isUpdate ? 'update' : isOpenSet ? 'open_set' : 'other') })
      return b
    }),
  })),
}))

import {
  isDefiniteDbRejection,
  mapCommitResult,
  transitionMovement,
  FOLLOW_UP_PRIOR_STATE_MISSING,
  FOLLOW_UP_RBTD_NOT_REVERSED,
  OUTCOME_UNKNOWN_MESSAGE,
  GUARD_RECORD_NOT_UPDATED_MESSAGE,
  COMMIT_REFUSED_MESSAGE,
} from '@/lib/movements/status-transitions'

const baseRow = {
  guard_id: 'g-1',
  detachment_id: null,
  effective_date: '2026-06-01',
  applied_to_status: false,
  prior_status: null,
  prior_detachment_id: null,
  rbtd_leave_type: null,
  rbtd_is_discipline_case: false,
  borrowed_to_detachment_id: null,
}
const actor = { actorId: 'admin-uid', actorRole: 'admin' as const }

/** Script the world: the movement row load, plus per-(table, op) overrides. */
function world(opts: {
  row: Record<string, unknown>
  /** The reply of gm_commit_transition. Default: committed, no linked walk-back. */
  commit?: Reply | ((plan: Record<string, any>) => Reply)
  linkedRbtd?: Reply
  rowLoad?: Reply
}) {
  let singles = 0
  mocks.respond = (table, op) => {
    if (table === 'guard_movement_reports' && op === 'single') {
      singles += 1
      if (singles === 1) return opts.rowLoad ?? { data: opts.row, error: null }
      // 2nd single on this table = the linked-RBTD lookup (AO cancel).
      return opts.linkedRbtd ?? { data: null, error: null }
    }
    // No other open back-to-duty request for the guard: the AO cancel's walk-back is still built.
    if (table === 'guard_movement_reports' && op === 'open_set') return { data: [], error: null }
    if (table === 'employees' && op === 'single') return { data: { status: 'on_duty', detachment_id: null }, error: null }
    return { data: [{ id: 'x' }], error: null }
  }
  if (opts.commit) {
    const c = opts.commit
    mocks.rpcReply = typeof c === 'function' ? c : () => c
  }
}

/** The payload the single database call carried (gm_revert_movement unless a forward edge is under test). */
const sentPlan = (rpc = 'gm_revert_movement') => {
  expect(mocks.rpcCalls).toHaveLength(1)
  expect(mocks.rpcCalls[0].name).toBe(rpc)
  return mocks.rpcCalls[0].plan
}

const consoleError = vi.fn()

beforeEach(() => {
  consoleError.mockReset()
  mocks.rpcCalls.length = 0
  mocks.rpcReply = () => ({ data: { status: 'committed', linked: null }, error: null })
  mocks.writes.length = 0
  vi.spyOn(console, 'error').mockImplementation(consoleError)
})

describe('mapCommitResult — the auto-filed Resignation row guard (#2607)', () => {
  // The row guard raises `<key>: <text>` under shared SQLSTATEs: the key picks the fixed text, anything else stays the generic refusal.
  it.each([
    ['resignation_sweep_actor', 'Only Discipline or Deployment staff can act on an auto-filed Resignation.'],
    ['resignation_sweep_row_not_applied', "An auto-filed Resignation must change the guard's status in the same step — use Acknowledge on Guard Movement."],
  ])('%s → its fixed text', (key, text) => {
    expect(mapCommitResult({ data: null, error: { code: '42501', message: `${key}: raw` }, status: 403 })).toMatchObject({ kind: 'rejected', message: text })
  })
  it('an unrelated rejection keeps the generic refusal', () => {
    expect(mapCommitResult({ data: null, error: { code: '42501', message: 'permission denied' }, status: 403 })).toMatchObject({ kind: 'rejected', message: COMMIT_REFUSED_MESSAGE })
  })
})

describe('isDefiniteDbRejection', () => {
  it.each([
    [0, { code: '42501' }, false, 'lost reply: status 0'],
    [0, undefined, false, 'lost reply with no error body'],
    [502, { code: 'PGRST000' }, false, '502 gateway, even with a code'],
    [503, { code: '42501' }, false, '503'],
    [504, undefined, false, '504'],
    [500, { code: '23505' }, false, 'any 5xx'],
    [400, { code: '23514' }, true, '400 with a SQLSTATE'],
    [403, { code: '42501' }, true, '403 with a SQLSTATE'],
    [409, { code: '23505' }, true, '409 with a SQLSTATE'],
    [404, { code: 'PGRST116' }, true, '404 with a PGRST code'],
    [400, {}, false, '400 with no code'],
    [400, { code: '' }, false, '400 with an empty code'],
    [403, undefined, false, '403 with no error body'],
    [undefined, { code: '42501' }, false, 'no status at all'],
  ])('(%s, %j) → %s (%s)', (status, error, expected, _why) => {
    void _why
    expect(isDefiniteDbRejection(error as never, status as never)).toBe(expected)
  })
})

describe('transitionMovement — all-or-nothing (a failing employees write rolls the movement row back)', () => {
  const ack = { ...actor, movementId: 'ao-1', fromStatus: 'pending' as const, toStatus: 'acknowledged' as const }
  // what gm_commit_transition raises when the employees UPDATE hits 0 rows / errors: PostgREST answers 400 + SQLSTATE
  const employeeWriteRejected = {
    data: null,
    error: { code: 'P0002', message: 'gm_commit_transition: the guard record was not updated' },
    status: 400,
  }

  it('employees flip fails → a PLAIN failure (nothing committed): no committed flag, one review call, the flip is derived in SQL', async () => {
    world({ row: { ...baseRow, movement_type: 'assignment_order', detachment_id: 'd-new' }, commit: employeeWriteRejected })
    const r = await transitionMovement(ack)
    // user-facing copy, never the SQL text; the real code is logged
    expect(r).toEqual({ ok: false, error: GUARD_RECORD_NOT_UPDATED_MESSAGE })
    expect(GUARD_RECORD_NOT_UPDATED_MESSAGE).toBe("Could not update the guard's record — nothing was changed.")
    expect(JSON.stringify(r)).not.toMatch(/gm_commit_transition/)
    expect(consoleError).toHaveBeenCalledWith(
      '[movement-transition] commit rejected, nothing committed',
      { movementId: 'ao-1', status: 400, code: 'P0002' },
    )
    expect(r).not.toHaveProperty('committed')
    expect(r).not.toHaveProperty('outcomeUnknown')
    // the movement row and the flip travel in the SAME call (the database derives both); nothing was written any other way
    const plan = sentPlan('gm_review_movement')
    expect(plan).toMatchObject({ id: 'ao-1', from: 'pending', to_status: 'acknowledged' })
    expect(plan).not.toHaveProperty('update')
    expect(plan).not.toHaveProperty('employee')
    expect(mocks.writes).toEqual([])
  })

  it('a refused payload (22023) -> the generic "could not save" copy, code logged, nothing committed', async () => {
    world({
      row: { ...baseRow, movement_type: 'assignment_order' },
      commit: { data: null, error: { code: '22023', message: 'gm_apply_update: column "x" is not updatable' }, status: 400 },
    })
    const r = await transitionMovement(ack)
    expect(r).toEqual({ ok: false, error: COMMIT_REFUSED_MESSAGE })
    expect(COMMIT_REFUSED_MESSAGE).toBe('Could not save this change — nothing was changed.')
    expect(consoleError).toHaveBeenCalledWith(
      '[movement-transition] commit rejected, nothing committed',
      { movementId: 'ao-1', status: 400, code: '22023' },
    )
  })

  it('employees revert fails on a cancel of an applied row → plain failure, the revert was part of the same call', async () => {
    world({
      row: { ...baseRow, movement_type: 'assignment_order', applied_to_status: true, prior_status: 'on_duty' },
      commit: employeeWriteRejected,
    })
    const r = await transitionMovement({ ...actor, movementId: 'ao-1', fromStatus: 'acknowledged', toStatus: 'cancelled' })
    expect(r).toMatchObject({ ok: false })
    expect(r).not.toHaveProperty('committed')
    // a real revert goes through gm_revert_movement, which derives the guard patch itself (R1-B1)
    expect(sentPlan()).not.toHaveProperty('employee')
    expect(sentPlan().expected_movement).toMatchObject({ movement_type: 'assignment_order', guard_id: 'g-1' })
    expect(mocks.writes).toEqual([])
  })

  it('a failure BEFORE the commit (row not found) never calls the RPC', async () => {
    world({ row: baseRow, rowLoad: { data: null, error: null } })
    const r = await transitionMovement(ack)
    expect(r).toEqual({ ok: false, error: 'Movement not found' })
    expect(mocks.rpcCalls).toHaveLength(0)
  })

  it('a lost optimistic lock (RPC answers conflict) keeps today\'s concurrent-update error and is not committed', async () => {
    world({ row: { ...baseRow, movement_type: 'assignment_order' }, commit: { data: { status: 'conflict' }, error: null } })
    const r = await transitionMovement(ack)
    expect(r).toEqual({ ok: false, error: 'Movement ao-1 is not in pending state (concurrent update?)' })
    expect(r).not.toHaveProperty('committed')
    expect(r).not.toHaveProperty('outcomeUnknown')
  })

  it('an unrecognisable RPC body is treated as unknown, never as success', async () => {
    world({ row: { ...baseRow, movement_type: 'assignment_order' }, commit: { data: null, error: null } })
    expect(await transitionMovement(ack)).toEqual({ ok: false, error: OUTCOME_UNKNOWN_MESSAGE, outcomeUnknown: true })
  })
})

describe('transitionMovement — outcomeUnknown (the commit RPC itself errored)', () => {
  const cancel = { ...actor, movementId: 'm-1', fromStatus: 'pending' as const, toStatus: 'cancelled' as const }
  const row = { ...baseRow, movement_type: 'on_sick_leave' }

  it('lost network reply ({ error, status: 0 }) → outcomeUnknown', async () => {
    world({ row, commit: { data: null, error: { message: 'fetch failed' }, status: 0 } })
    const r = await transitionMovement(cancel)
    expect(r).toEqual({ ok: false, error: OUTCOME_UNKNOWN_MESSAGE, outcomeUnknown: true })
    expect(OUTCOME_UNKNOWN_MESSAGE).toBe('Outcome unknown — open the movement to check')
  })

  it('a gateway 504 that may have arrived after the commit → outcomeUnknown', async () => {
    world({ row, commit: { data: null, error: { message: '<html>504</html>' }, status: 504 } })
    const r = await transitionMovement(cancel)
    // a fixed message — the raw gateway HTML never reaches the caller
    expect(r).toEqual({ ok: false, error: OUTCOME_UNKNOWN_MESSAGE, outcomeUnknown: true })
    expect(JSON.stringify(r)).not.toContain('<html>')
  })

  it('a 4xx with no database code → outcomeUnknown', async () => {
    world({ row, commit: { data: null, error: { message: 'bad gateway thing' }, status: 400 } })
    expect(await transitionMovement(cancel)).toEqual({ ok: false, error: OUTCOME_UNKNOWN_MESSAGE, outcomeUnknown: true })
  })

  it.each([
    [{ code: '42501', message: 'permission denied' }, 403],
    [{ code: '23514', message: 'check violation' }, 400],
  ])('a genuine database rejection %j (HTTP %s) stays a plain failure with the generic copy (no raw SQL text)', async (error, status) => {
    world({ row, commit: { data: null, error, status } })
    const r = await transitionMovement(cancel)
    expect(r).toEqual({ ok: false, error: COMMIT_REFUSED_MESSAGE })
    expect(consoleError).toHaveBeenCalledWith(
      '[movement-transition] commit rejected, nothing committed',
      { movementId: 'm-1', status, code: error.code },
    )
    expect(r).not.toHaveProperty('outcomeUnknown')
    expect(r).not.toHaveProperty('committed')
  })
})

describe('transitionMovement — followUp (committed, but a side effect knowingly left undone)', () => {
  it('cancel of an applied movement with prior_status null → ok + followUp, and NO employees write', async () => {
    world({ row: { ...baseRow, movement_type: 'on_sick_leave', applied_to_status: true, prior_status: null } })
    const r = await transitionMovement({ ...actor, movementId: 'm-1', fromStatus: 'acknowledged', toStatus: 'cancelled' })
    expect(r).toMatchObject({ ok: true, revertedToPriorState: false, followUp: FOLLOW_UP_PRIOR_STATE_MISSING })
    expect(FOLLOW_UP_PRIOR_STATE_MISSING).toBe("Prior state not recorded — reconcile the guard's record manually")
    // the plan carries no employees patch at all
    expect(sentPlan()).not.toHaveProperty('employee')
  })

  it('withdraw of an applied (flagged) movement with prior_status null → followUp too', async () => {
    world({ row: { ...baseRow, movement_type: 'on_sick_leave', applied_to_status: true, prior_status: null } })
    const r = await transitionMovement({ ...actor, movementId: 'm-1', fromStatus: 'flagged', toStatus: 'withdrawn' })
    expect(r).toMatchObject({ ok: true, followUp: FOLLOW_UP_PRIOR_STATE_MISSING })
  })

  it('AO cancel whose linked RBTD is no longer back_to_duty (RPC: linked not_found) → ok + followUp, the AO still committed', async () => {
    world({
      row: { ...baseRow, movement_type: 'assignment_order', applied_to_status: true, prior_status: 'on_duty' },
      linkedRbtd: { data: { id: 'rbtd-1', guard_id: 'g-1', movement_type: 'request_back_to_duty', rbtd_leave_type: null }, error: null },
      commit: { data: { status: 'committed', linked: 'not_found' }, error: null },
    })
    const r = await transitionMovement({ ...actor, movementId: 'ao-1', fromStatus: 'acknowledged', toStatus: 'cancelled' })
    expect(sentPlan()).not.toHaveProperty('linked') // the walk-back is derived in the database
    expect(r).toMatchObject({ ok: true, followUp: FOLLOW_UP_RBTD_NOT_REVERSED })
    expect(FOLLOW_UP_RBTD_NOT_REVERSED).toBe('Linked back-to-duty request was not reversed — open it to reconcile')
  })

  it('AO cancel whose linked walk-back raises inside the transaction → NOTHING commits (plain failure, no followUp)', async () => {
    world({
      row: { ...baseRow, movement_type: 'assignment_order' },
      linkedRbtd: { data: { id: 'rbtd-1', guard_id: 'g-1', movement_type: 'request_back_to_duty', rbtd_leave_type: null }, error: null },
      commit: { data: null, error: { message: 'rbtd boom', code: '42501' }, status: 403 },
    })
    const r = await transitionMovement({ ...actor, movementId: 'ao-1', fromStatus: 'pending', toStatus: 'cancelled' })
    expect(r).toEqual({ ok: false, error: COMMIT_REFUSED_MESSAGE })
  })

  it('AO cancel whose linked row is an unexpected type → parent commits WITHOUT a walk-back, followUp set', async () => {
    world({
      row: { ...baseRow, movement_type: 'assignment_order' },
      linkedRbtd: { data: { id: 'x-1', guard_id: 'g-1', movement_type: 'on_sick_leave', rbtd_leave_type: null }, error: null },
    })
    const r = await transitionMovement({ ...actor, movementId: 'ao-1', fromStatus: 'pending', toStatus: 'cancelled' })
    expect(sentPlan('gm_review_movement')).not.toHaveProperty('linked') // no walk-back is sent (the unapplied cancel edge goes to the review entry)
    expect(r).toMatchObject({ ok: true, followUp: FOLLOW_UP_RBTD_NOT_REVERSED })
  })

  it('AO cancel whose linked-RBTD LOOKUP errors → followUp (cannot prove there is none)', async () => {
    world({
      row: { ...baseRow, movement_type: 'assignment_order' },
      linkedRbtd: { data: null, error: { message: 'timeout' } },
    })
    const r = await transitionMovement({ ...actor, movementId: 'ao-1', fromStatus: 'pending', toStatus: 'cancelled' })
    expect(sentPlan('gm_review_movement')).not.toHaveProperty('linked') // cannot tell: no walk-back is attempted
    expect(r).toMatchObject({ ok: true, followUp: FOLLOW_UP_RBTD_NOT_REVERSED })
  })

  it('a normal pending → cancelled (nothing applied, nothing to revert) has NO followUp', async () => {
    world({ row: { ...baseRow, movement_type: 'on_sick_leave' } })
    const r = await transitionMovement({ ...actor, movementId: 'm-1', fromStatus: 'pending', toStatus: 'cancelled' })
    expect(r.ok).toBe(true)
    expect(r).not.toHaveProperty('followUp')
  })

  it('an applied cancel WITH a recorded prior_status reverts cleanly and has NO followUp', async () => {
    world({ row: { ...baseRow, movement_type: 'on_sick_leave', applied_to_status: true, prior_status: 'on_duty' } })
    const r = await transitionMovement({ ...actor, movementId: 'm-1', fromStatus: 'acknowledged', toStatus: 'cancelled' })
    expect(r).toMatchObject({ ok: true, revertedToPriorState: true })
    expect(r).not.toHaveProperty('followUp')
  })

  it('an acknowledged row that never applied (applied_to_status false, no snapshot) cancels with NO followUp', async () => {
    world({ row: { ...baseRow, movement_type: 'on_sick_leave', applied_to_status: false, prior_status: null } })
    const r = await transitionMovement({ ...actor, movementId: 'm-1', fromStatus: 'acknowledged', toStatus: 'cancelled' })
    expect(r.ok).toBe(true)
    expect(r).not.toHaveProperty('followUp')
  })

  it('an AO cancel with no linked RBTD has NO followUp', async () => {
    world({ row: { ...baseRow, movement_type: 'assignment_order' } })
    const r = await transitionMovement({ ...actor, movementId: 'ao-1', fromStatus: 'pending', toStatus: 'cancelled' })
    expect(r.ok).toBe(true)
    expect(r).not.toHaveProperty('followUp')
  })
})
