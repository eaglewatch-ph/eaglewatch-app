// The one-click safe cancel in the movement funnel (PR 4b, Task 12): transitionMovement with `commitRpc: 'gm_cancel_loan_safely'` and
// `expectedEmployee` sends the same revert plan plus the guard's expected state to the safe RPC; a `not_safe` reply is a fixed refusal
// (never an unknown outcome). Every caller that passes neither option keeps its payload and RPC name byte for byte.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  reportRows: [] as unknown[],
  emp: { status: 'borrowed', detachment_id: 'd-b', full_name: 'Juan Synthetic' } as Record<string, unknown> | null,
  rpcNames: [] as string[],
  plans: [] as Array<Record<string, any>>,
  rpcReply: { data: { status: 'committed', linked: null } as unknown, error: null as unknown, status: 200 as number },
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (name: string, a: { p: Record<string, any> }) => {
      m.rpcNames.push(name)
      m.plans.push(a.p)
      return m.rpcReply
    },
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      for (const k of ['select', 'eq', 'is', 'order', 'limit', 'in', 'not', 'neq', 'or']) b[k] = () => b
      // an awaited LIST read (the revert's audit-history and newer-movement checks, #1752): no rows
      b.then = (res: (v: unknown) => unknown) => res({ data: [], error: null })
      b.maybeSingle = async () => {
        if (table === 'employees') return { data: m.emp, error: null }
        if (table === 'detachments') return { data: null, error: null }
        return { data: m.reportRows.shift() ?? null, error: null }
      }
      return b
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: false, error: null }) }) }))
vi.mock('@/lib/movements/duplicate', () => ({ findDuplicateMovement: async () => null, DUP_AUTOFLAG_NOTES: 'dup' }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { movement: { review: 'movement.review' } }, logAuditEvent: vi.fn(async () => undefined) }))
vi.mock('@/lib/movements/notifications', () => ({ fireFilerMovementNotification: async () => undefined, movementNotificationEventForEdge: () => null }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import {
  OUTCOME_UNKNOWN_MESSAGE,
  mapCommitResult,
  transitionMovement,
  type MovementTransitionArgs,
} from '../status-transitions'
import { SAFE_CANCEL_STALE_MESSAGE } from '../safe-cancel-messages'

// The NEWER loan of a chain Home -> A, A -> B: filed while borrowed (prior borrowed at A), destination B.
const NEWER_ROW = {
  guard_id: 'g-1', movement_type: 'on_duty_borrowed', detachment_id: 'd-b', effective_date: '2026-10-01',
  applied_to_status: true, prior_status: 'borrowed', prior_detachment_id: 'd-a',
  rbtd_leave_type: null, rbtd_is_discipline_case: false, borrowed_to_detachment_id: 'd-b',
}
const CANCEL: MovementTransitionArgs = {
  movementId: 'mv-2', fromStatus: 'borrowed', toStatus: 'cancelled', actorId: 'u-1', actorRole: 'admin', reason: 'Cancelled from the two-loans notice', revalidate: false,
}
const SAFE_OPTS = { expectedEmployee: { status: 'borrowed', detachmentId: 'd-b' }, commitRpc: 'gm_cancel_loan_safely' } as const
const spy = vi.spyOn(console, 'error')

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-11-12T08:00:00Z"))
  m.reportRows.length = 0
  m.rpcNames.length = 0
  m.plans.length = 0
  m.emp = { status: 'borrowed', detachment_id: 'd-b', full_name: 'Juan Synthetic' }
  m.rpcReply = { data: { status: 'committed', linked: null }, error: null, status: 200 }
  spy.mockReset()
  spy.mockImplementation(() => {})
})

describe('buildCommitPlan via transitionMovement: callers without the new options are byte-identical', () => {
  it('a plain revert (cancel of an applied borrowed loan) goes to gm_revert_movement (the admin real revert, R1-B1), comparing the state the loan applied (#1752)', async () => {
    m.reportRows.push(NEWER_ROW)
    const r = await transitionMovement(CANCEL)
    expect(r).toMatchObject({ ok: true, revertedToPriorState: true })
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
    // the guard patch and the applied-state compare are the database's (stored prior state): the payload is the page's facts only
    expect(m.plans[0]).not.toHaveProperty('employee')
    expect(m.plans[0].expected_movement).toMatchObject({ movement_type: 'on_duty_borrowed', guard_id: 'g-1' })
  })

  it('the same plan is produced with the options explicitly undefined', async () => {
    m.reportRows.push(NEWER_ROW)
    await transitionMovement(CANCEL)
    m.reportRows.push(NEWER_ROW)
    await transitionMovement({ ...CANCEL, expectedEmployee: undefined, commitRpc: undefined })
    expect(m.rpcNames).toEqual(['gm_revert_movement', 'gm_revert_movement'])
    expect(JSON.stringify(m.plans[1])).toBe(JSON.stringify(m.plans[0]))
  })

  it('an applying transition still sends its own expected_* (the prior state it stores)', async () => {
    m.reportRows.push({ ...NEWER_ROW, applied_to_status: false, prior_status: null, prior_detachment_id: null })
    m.emp = { status: 'on_duty', detachment_id: 'd-home', full_name: 'Juan Synthetic' }
    await transitionMovement({ ...CANCEL, fromStatus: 'pending', toStatus: 'borrowed' })
    expect(m.plans[0]).toMatchObject({ expected_status: 'on_duty', expected_detachment_id: 'd-home' })
    expect(m.rpcNames).toEqual(['gm_review_movement'])
  })
})

describe('transitionMovement: the safe cancel', () => {
  it('calls gm_cancel_loan_safely ONCE with the revert patch and the expected state (status borrowed, destination B)', async () => {
    m.reportRows.push(NEWER_ROW)
    const r = await transitionMovement({ ...CANCEL, ...SAFE_OPTS })
    expect(r).toMatchObject({ ok: true, revertedToPriorState: true })
    expect(m.rpcNames).toEqual(['gm_cancel_loan_safely'])
    expect(m.plans[0].employee).toEqual({
      id: 'g-1', status: 'borrowed', detachment_id: 'd-a', expected_status: 'borrowed', expected_detachment_id: 'd-b',
    })
    expect(m.plans[0]).toMatchObject({ id: 'mv-2', from: 'borrowed', audit: { to_status: 'cancelled', reason: 'Cancelled from the two-loans notice' } })
    expect(m.plans[0].update.review_status).toBe('cancelled')
  })

  it('a not_safe reply is the fixed stale text: not an unknown outcome, no database text', async () => {
    m.reportRows.push(NEWER_ROW)
    m.rpcReply = { data: { status: 'not_safe' }, error: null, status: 200 }
    const r = await transitionMovement({ ...CANCEL, ...SAFE_OPTS })
    expect(r).toEqual({ ok: false, error: SAFE_CANCEL_STALE_MESSAGE })
    expect(r).not.toHaveProperty('outcomeUnknown')
  })

  it('a not_safe reply from the ordinary RPC is NOT special: it stays an unknown outcome', async () => {
    m.reportRows.push(NEWER_ROW)
    m.rpcReply = { data: { status: 'not_safe' }, error: null, status: 200 }
    const r = await transitionMovement(CANCEL)
    expect(r).toMatchObject({ ok: false, error: OUTCOME_UNKNOWN_MESSAGE, outcomeUnknown: true })
  })

  it('a lost reply is the unknown outcome', async () => {
    m.reportRows.push(NEWER_ROW)
    m.rpcReply = { data: null, error: { message: 'fetch failed' }, status: 0 }
    const r = await transitionMovement({ ...CANCEL, ...SAFE_OPTS })
    expect(r).toMatchObject({ ok: false, error: OUTCOME_UNKNOWN_MESSAGE, outcomeUnknown: true })
  })

  it('a conflict reply keeps the transition layer message; 3a store_closed maps like a revert (confirmable for an admin)', async () => {
    m.reportRows.push(NEWER_ROW)
    m.rpcReply = { data: { status: 'conflict' }, error: null, status: 200 }
    expect(await transitionMovement({ ...CANCEL, ...SAFE_OPTS })).toEqual({
      ok: false, error: 'Movement mv-2 is not in borrowed state (concurrent update?)',
    })
    m.reportRows.push(NEWER_ROW)
    m.rpcReply = { data: { status: 'conflict', reason: 'store_closed', detachment_id: 'd-a', detachment_name: 'Alpha Mall', end_date: '2026-10-31' }, error: null, status: 200 }
    const r = await transitionMovement({ ...CANCEL, ...SAFE_OPTS })
    expect(r).toMatchObject({ ok: false, storeClosed: { kind: 'revert', canConfirm: true, detachmentId: 'd-a' } })
  })

  it('logs only constant text and ids for the refusal (no guard name)', async () => {
    m.reportRows.push(NEWER_ROW)
    m.rpcReply = { data: { status: 'not_safe' }, error: null, status: 200 }
    await transitionMovement({ ...CANCEL, ...SAFE_OPTS })
    const logged = JSON.stringify(spy.mock.calls)
    expect(logged).toContain('mv-2')
    expect(logged).not.toContain('Juan Synthetic')
  })
})

describe('mapCommitResult: not_safe', () => {
  const reply = { data: { status: 'not_safe' }, error: null, status: 200 }
  it('maps to not_safe only when told the RPC is the safe one', () => {
    expect(mapCommitResult(reply, { commitRpc: 'gm_cancel_loan_safely' })).toEqual({ kind: 'not_safe' })
    expect(mapCommitResult(reply, { commitRpc: 'gm_revert_movement' })).toEqual({ kind: 'unknown' })
    expect(mapCommitResult(reply)).toEqual({ kind: 'unknown' })
  })
  it('every other reply is read the same with or without the option', () => {
    const committed = { data: { status: 'committed', linked: null }, error: null, status: 200 }
    expect(mapCommitResult(committed, { commitRpc: 'gm_cancel_loan_safely' })).toEqual(mapCommitResult(committed))
  })
})
