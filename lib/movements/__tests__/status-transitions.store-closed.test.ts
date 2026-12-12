// Closed-store guard in the movement funnel (#1778 A4): gm_commit_transition answers {"status":"conflict","reason":"store_closed"}
// when a revert would put a working guard back on a terminated store. transitionMovement maps that to a `storeClosed` failure,
// sends the confirm flag (`unassign_if_store_closed`) only on a confirmed ADMIN revert, runs a friendly pre-check for a non-admin,
// and reports "restored without a store" as a followUp. The guard's name is in the returned message only, never in a log line.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  reportRows: [] as unknown[],
  emp: { status: 'on_duty', detachment_id: 'd-cur', full_name: 'Juan Synthetic' } as Record<string, unknown> | null,
  det: null as Record<string, unknown> | null,
  tableReads: [] as string[],
  plans: [] as Array<Record<string, any>>,
  rpcNames: [] as string[],
  reply: { status: 'committed', linked: null } as Record<string, unknown>,
  dupOf: null as string | null,
  logAudit: vi.fn(async (_e: unknown) => undefined),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (name: string, a: { p: Record<string, any> }) => {
      m.rpcNames.push(name)
      m.plans.push(a.p)
      return { data: m.reply, error: null, status: 200 }
    },
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      for (const k of ['select', 'eq', 'is', 'order', 'limit', 'in', 'not', 'neq', 'or']) b[k] = () => b
      // an awaited LIST read (the revert's audit-history and newer-movement checks, #1752): no rows
      b.then = (res: (v: unknown) => unknown) => res({ data: [], error: null })
      b.maybeSingle = async () => {
        m.tableReads.push(table)
        if (table === 'employees') return { data: m.emp, error: null }
        if (table === 'detachments') return { data: m.det, error: null }
        return { data: m.reportRows.shift() ?? null, error: null }
      }
      return b
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: false, error: null }) }) }))
vi.mock('@/lib/movements/duplicate', () => ({ findDuplicateMovement: async () => m.dupOf, DUP_AUTOFLAG_NOTES: 'dup' }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { movement: { review: 'movement.review' } }, logAuditEvent: m.logAudit }))
vi.mock('@/lib/movements/notifications', () => ({ fireFilerMovementNotification: async () => undefined, movementNotificationEventForEdge: () => null }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { FOLLOW_UP_RBTD_NOT_REVERSED, mapCommitResult, transitionMovement } from '../status-transitions'

const row = (over: Record<string, unknown> = {}) => ({
  guard_id: 'g-1', movement_type: 'assignment_order', detachment_id: 'd-new', effective_date: '2026-10-01',
  applied_to_status: true, prior_status: 'on_duty', prior_detachment_id: 'd-closed',
  rbtd_leave_type: null, rbtd_is_discipline_case: false, borrowed_to_detachment_id: null, ...over,
})
const CLOSED = { status: 'conflict', reason: 'store_closed', detachment_id: 'd-closed', detachment_name: 'Alpha Mall', end_date: '2026-10-31' }
const CANCEL = { movementId: 'mv-1', fromStatus: 'acknowledged', toStatus: 'cancelled', actorId: 'u-1', revalidate: false } as const
const spy = vi.spyOn(console, 'error')

beforeEach(() => {
  m.reportRows.length = 0
  m.plans.length = 0
  m.rpcNames.length = 0
  m.tableReads.length = 0
  m.emp = { status: 'on_duty', detachment_id: 'd-cur', full_name: 'Juan Synthetic' }
  m.det = null
  m.reply = { status: 'committed', linked: null }
  m.dupOf = null
  m.logAudit.mockClear()
  spy.mockReset()
  spy.mockImplementation(() => {})
})

describe('mapCommitResult: store_closed', () => {
  it('maps the refusal reply, tolerating nulls', () => {
    expect(mapCommitResult({ data: CLOSED, error: null, status: 200 })).toEqual({
      kind: 'store_closed', detachmentId: 'd-closed', detachmentName: 'Alpha Mall', endDate: '2026-10-31',
    })
    expect(mapCommitResult({ data: { status: 'conflict', reason: 'store_closed', detachment_id: 'd', detachment_name: null, end_date: null }, error: null, status: 200 }))
      .toEqual({ kind: 'store_closed', detachmentId: 'd', detachmentName: null, endDate: null })
    expect(mapCommitResult({ data: { status: 'conflict', reason: 'store_closed' }, error: null, status: 200 }))
      .toMatchObject({ kind: 'store_closed', detachmentId: null })
  })
  it('the other conflict replies keep their meaning', () => {
    expect(mapCommitResult({ data: { status: 'conflict', reason: 'guard_status' }, error: null, status: 200 })).toEqual({ kind: 'guard_conflict' })
    expect(mapCommitResult({ data: { status: 'conflict' }, error: null, status: 200 })).toEqual({ kind: 'conflict' })
  })
  it('a committed reply carries store_closed_unassigned', () => {
    expect(mapCommitResult({ data: { status: 'committed', linked: null, store_closed_unassigned: 'd-closed' }, error: null, status: 200 }))
      .toEqual({ kind: 'committed', linked: null, storeClosedUnassigned: 'd-closed' })
    expect(mapCommitResult({ data: { status: 'committed', linked: 'updated' }, error: null, status: 200 }))
      .toEqual({ kind: 'committed', linked: 'updated' })
  })
})

describe('transitionMovement: a revert onto a closed store', () => {
  it('R1-F3: the confirmable refusal names the status the undo would restore, so the prompt can hide "Reassign to an open store"', async () => {
    m.reportRows.push(row({ prior_status: 'suspended' }))
    m.reply = CLOSED
    const r = await transitionMovement({ ...CANCEL, actorRole: 'admin' })
    expect(r).toMatchObject({ ok: false, storeClosed: { kind: 'revert', canConfirm: true, restoredStatus: 'suspended' } })
  })

  it('#3291 R3-B5: the refusal and the confirmed commit name the status the database wrote (on_duty over a vacation nothing holds), not the snapshot the plan named', async () => {
    m.reportRows.push(row({ movement_type: 'on_sick_leave', prior_status: 'on_vacation_leave', prior_detachment_id: null }))
    m.reply = { ...CLOSED, restored_status: 'on_duty' }
    const refused = await transitionMovement({ ...CANCEL, actorRole: 'admin' })
    expect(m.rpcNames).toEqual(['gm_revert_movement'])   // #2900 PR 3: the database restores the stored snapshot itself; the app sends no status
    expect(m.plans[0]).not.toHaveProperty('employee')
    expect(refused).toMatchObject({ ok: false, storeClosed: { kind: 'revert', canConfirm: true, restoredStatus: 'on_duty' } })
    m.reportRows.push(row({ movement_type: 'on_sick_leave', prior_status: 'on_vacation_leave', prior_detachment_id: null }))
    m.reply = { status: 'committed', linked: null, store_closed_unassigned: 'd-closed', restored_status: 'on_duty' }
    const done = await transitionMovement({ ...CANCEL, actorRole: 'admin', confirmClosedStore: true })
    expect(done).toMatchObject({ ok: true, restoredWithoutStore: true, restoredStatus: 'on_duty' })
  })

  it('admin, not confirmed: nothing changes, storeClosed is confirmable and carries the guard name', async () => {
    m.reportRows.push(row())
    m.reply = CLOSED
    const r = await transitionMovement({ ...CANCEL, actorRole: 'admin' })
    expect(r).toMatchObject({
      ok: false,
      storeClosed: { kind: 'revert', canConfirm: true, detachmentId: 'd-closed', detachmentName: 'Alpha Mall', endDate: '2026-10-31', guardName: 'Juan Synthetic' },
    })
    expect((r as { error: string }).error).toContain('Juan Synthetic would go back to Alpha Mall, which closed on October 31, 2026.')
    expect(r).not.toHaveProperty('outcomeUnknown')
    expect(m.plans).toHaveLength(1)
    expect(m.plans[0]).not.toHaveProperty('unassign_if_store_closed')
  })

  it('admin, confirmed: the flag rides the revert payload; the committed reply gives the "without a store" followUp', async () => {
    m.reportRows.push(row())
    m.reply = { status: 'committed', linked: null, store_closed_unassigned: 'd-closed' }
    const r = await transitionMovement({ ...CANCEL, actorRole: 'admin', confirmClosedStore: true })
    expect(m.plans[0]).toMatchObject({ id: 'mv-1', unassign_if_store_closed: true })
    expect(m.plans[0]).not.toHaveProperty('employee')
    expect(r).toMatchObject({ ok: true, revertedToPriorState: true, followUp: 'Juan Synthetic was restored without a store — reassign them.', restoredWithoutStore: true })
    expect(r).not.toHaveProperty('otherFollowUp') // the no-store sentence is the only one
  })

  it('R2-F1: a confirmed no-store revert that also left the RBTD un-reversed carries BOTH in followUp and the RBTD one alone in otherFollowUp', async () => {
    m.reportRows.push(row(), { id: 'rbtd-1', guard_id: 'g-1', movement_type: 'request_back_to_duty', rbtd_leave_type: null })
    m.reply = { status: 'committed', linked: 'not_found', store_closed_unassigned: 'd-closed' }
    const r = await transitionMovement({ ...CANCEL, actorRole: 'admin', confirmClosedStore: true })
    expect(r).toMatchObject({ ok: true, restoredWithoutStore: true, otherFollowUp: FOLLOW_UP_RBTD_NOT_REVERSED })
    expect((r as { followUp: string }).followUp).toBe(`${FOLLOW_UP_RBTD_NOT_REVERSED}; Juan Synthetic was restored without a store — reassign them.`)
  })

  it('admin, confirmed, but nothing was unassigned (the store reopened): no flag effect, no followUp, no restoredWithoutStore (R1-F1)', async () => {
    m.reportRows.push(row())
    const r = await transitionMovement({ ...CANCEL, actorRole: 'admin', confirmClosedStore: true })
    expect(r).toMatchObject({ ok: true, revertedToPriorState: true })
    expect(r).not.toHaveProperty('followUp')
    expect(r).not.toHaveProperty('restoredWithoutStore')
  })

  it('an unconfirmed revert never sends the flag', async () => {
    m.reportRows.push(row())
    await transitionMovement({ ...CANCEL, actorRole: 'admin' })
    expect(m.plans[0]).not.toHaveProperty('unassign_if_store_closed')
  })

  it('the confirm flag is never sent on a revert plan with no employee patch', async () => {
    m.reportRows.push(row({ applied_to_status: false }))
    await transitionMovement({ ...CANCEL, actorRole: 'admin', confirmClosedStore: true })
    // a cancel of a row that never applied is an unapplied edge: it goes to the review entry, which has no employee object and no flag
    expect(m.rpcNames).toEqual(['gm_review_movement'])
    expect(m.plans[0]).not.toHaveProperty('unassign_if_store_closed')
    expect(m.plans[0]).not.toHaveProperty('employee')
  })
})

describe('transitionMovement: an APPLY onto a closed store', () => {
  it('is refused, never confirmable, and the flag is never sent even when asked for', async () => {
    m.reportRows.push(row({ applied_to_status: false, prior_status: null, prior_detachment_id: null }))
    m.reply = CLOSED
    const r = await transitionMovement({ movementId: 'mv-1', fromStatus: 'pending', toStatus: 'acknowledged', actorId: 'u-1', actorRole: 'admin', revalidate: false, confirmClosedStore: true })
    expect(m.rpcNames).toEqual(['gm_review_movement'])
    expect(m.plans[0]).not.toHaveProperty('unassign_if_store_closed')
    expect(r).toMatchObject({ ok: false, storeClosed: { kind: 'apply', canConfirm: false, detachmentName: 'Alpha Mall' } })
    expect((r as { error: string }).error).toBe("Alpha Mall, which closed on October 31, 2026, can't take this guard. Pick an open store or cancel this movement.")
  })
})

describe('transitionMovement: a non-admin actor (Design 8 pre-check)', () => {
  it('terminated resulting store: "ask an admin" with NO rpc call', async () => {
    m.reportRows.push(row())
    m.det = { name: 'Alpha Mall', status: 'terminated', end_date: '2026-10-31' }
    const r = await transitionMovement({ ...CANCEL, actorRole: 'supervisor', confirmClosedStore: true })
    expect(m.rpcNames).toEqual([])
    expect(r).toMatchObject({ ok: false, storeClosed: { kind: 'revert', canConfirm: false, detachmentName: 'Alpha Mall', detachmentId: 'd-closed' } })
    expect((r as { error: string }).error).toContain('Ask an admin to restore it.')
  })

  // #1752 A4: a supervisor whose guard is NOT in the movement's applied state is told so before the closed-store look, so these fixtures put the
  // guard (d-cur) where the AO applied them.
  it('open resulting store: proceeds to the rpc, never with the flag', async () => {
    m.reportRows.push(row({ detachment_id: 'd-cur' }))
    m.det = { name: 'Alpha Mall', status: 'active', end_date: null }
    const r = await transitionMovement({ ...CANCEL, actorRole: 'supervisor', confirmClosedStore: true })
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
    expect(m.plans[0]).not.toHaveProperty('unassign_if_store_closed')
    expect(r).toMatchObject({ ok: true })
  })

  it('a guard already on that closed store with an active status is not newly placed: no refusal', async () => {
    m.reportRows.push(row({ prior_detachment_id: 'd-cur', detachment_id: 'd-cur' }))
    m.det = { name: 'Alpha Mall', status: 'terminated', end_date: '2026-10-31' }
    const r = await transitionMovement({ ...CANCEL, actorRole: 'supervisor' })
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
    expect(r).toMatchObject({ ok: true })
  })

  it('an unreadable store fails open (SQL is the enforcement)', async () => {
    m.reportRows.push(row({ detachment_id: 'd-cur' }))
    m.det = null
    const r = await transitionMovement({ ...CANCEL, actorRole: 'supervisor' })
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
    expect(r).toMatchObject({ ok: true })
  })

  it('an admin never runs the pre-check', async () => {
    m.reportRows.push(row())
    m.det = { name: 'Alpha Mall', status: 'terminated', end_date: '2026-10-31' }
    await transitionMovement({ ...CANCEL, actorRole: 'admin' })
    expect(m.tableReads).not.toContain('detachments')
  })
})

describe('transitionMovement: an exit undo leaves no store (Fable P2-4)', () => {
  const exitRow = (type: string) => row({ movement_type: type, prior_status: 'on_duty', prior_detachment_id: null })

  it.each(['resigned', 'dismissed', 'backout', 'awol_permanent', 'deceased'])('undoing %s: followUp when the guard ends with no store', async (type) => {
    m.reportRows.push(exitRow(type))
    m.emp = { status: 'on_duty', detachment_id: null, full_name: 'Juan Synthetic' }
    const r = await transitionMovement({ ...CANCEL, actorRole: 'admin' })
    expect(r).toMatchObject({ ok: true, revertedToPriorState: true, followUp: 'Juan Synthetic was restored without a store — reassign them.', restoredWithoutStore: true })
  })

  it('no followUp when the guard ends on a store', async () => {
    m.reportRows.push(exitRow('resigned'))
    m.emp = { status: 'on_duty', detachment_id: 'd-1', full_name: 'Juan Synthetic' }
    expect(await transitionMovement({ ...CANCEL, actorRole: 'admin' })).not.toHaveProperty('followUp')
  })

  it('no followUp for a revert that restores a store (AO cancel with a prior store) and no extra read', async () => {
    m.reportRows.push(row({ prior_detachment_id: 'd-open' }))
    const r = await transitionMovement({ ...CANCEL, actorRole: 'admin' })
    expect(r).not.toHaveProperty('followUp')
    expect(m.tableReads).not.toContain('employees')
  })

  it('a confirmed unassign on an exit undo carries ONE followUp, not two', async () => {
    m.reportRows.push(exitRow('resigned'))
    m.emp = { status: 'on_duty', detachment_id: null, full_name: 'Juan Synthetic' }
    m.reply = { status: 'committed', linked: null, store_closed_unassigned: 'd-closed' }
    const r = await transitionMovement({ ...CANCEL, actorRole: 'admin', confirmClosedStore: true })
    expect((r as { followUp: string }).followUp).toBe('Juan Synthetic was restored without a store — reassign them.')
  })
})

describe('logging (h14)', () => {
  it('the guard name never reaches a log line', async () => {
    m.reportRows.push(row())
    m.reply = CLOSED
    await transitionMovement({ ...CANCEL, actorRole: 'admin' })
    m.reportRows.push(row())
    m.reply = { status: 'committed', linked: null, store_closed_unassigned: 'd-closed' }
    await transitionMovement({ ...CANCEL, actorRole: 'admin', confirmClosedStore: true })
    const logged = JSON.stringify(spy.mock.calls)
    expect(logged).not.toContain('Juan Synthetic')
    expect(logged).not.toContain('Alpha Mall')
    expect(spy.mock.calls.some((c) => c[0] === '[movement-transition] closed-store refusal, nothing committed')).toBe(true)
  })
})
