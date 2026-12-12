// #1752: the single cancel / withdraw / back-to-pending checks the guard first. A REVERT sends the state the movement applied
// (expected_status / expected_detachment_id); a conflict becomes "already where the revert would put them" (record-only retry) or the
// moved-on stop. Plan amendments A1 (edited record), A2 (precedence), A3 (leftAsIs is terminal), A4 (supervisor message), A5 (record-only is
// bound to what the dialog showed), A6 (a newer movement), A7 (the loan safe cancel is untouched). Mocked client, no database.
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Q = { table: string; calls: Array<[string, unknown[]]> }

const m = vi.hoisted(() => ({
  rows: [] as unknown[], // maybeSingle() answers on guard_movement_reports, in call order (the movement, then a linked RBTD lookup)
  emp: { full_name: 'Juan Synthetic', status: 'on_duty', detachment_id: 'd-cur' } as Record<string, unknown> | null,
  stores: { 'd-a': 'Alpha Mall', 'd-b': 'Beta Plaza', 'd-c': 'Gamma Center', 'd-prior': 'Prior Plaza' } as Record<string, string>,
  audit: { data: [] as unknown, error: null as unknown },
  newer: { data: [] as unknown, error: null as unknown },
  // The newer-movement check's apply-time reads (audit insert events / update events, R1-B3): [{ movement_id, changed_at }]
  applyIns: { data: [] as unknown, error: null as unknown },
  applyUpd: { data: [] as unknown, error: null as unknown },
  replies: [] as Array<Record<string, unknown>>,
  plans: [] as Array<Record<string, any>>,
  rpcNames: [] as string[],
  queries: [] as Array<{ table: string; calls: Array<[string, unknown[]]> }>,
  fireNotification: vi.fn(async () => undefined),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (name: string, a: { p: Record<string, any> }) => {
      m.rpcNames.push(name)
      m.plans.push(a.p)
      return { data: m.replies.shift() ?? { status: 'committed', linked: null }, error: null, status: 200 }
    },
    from: (table: string) => {
      const q: Q = { table, calls: [] }
      const b: Record<string, any> = {}
      for (const k of ['select', 'eq', 'is', 'order', 'limit', 'in', 'not', 'neq', 'or']) {
        b[k] = (...args: unknown[]) => { q.calls.push([k, args]); return b }
      }
      b.maybeSingle = async () => {
        m.queries.push(q)
        if (table === 'employees') return { data: m.emp, error: null }
        if (table === 'detachments') {
          const id = q.calls.find((c) => c[0] === 'eq' && c[1][0] === 'id')?.[1][1] as string
          return { data: m.stores[id] ? { name: m.stores[id], status: 'active', end_date: null } : null, error: null }
        }
        return { data: m.rows.shift() ?? null, error: null }
      }
      b.then = (res: (v: unknown) => unknown) => {
        m.queries.push(q)
        if (table === 'guard_movement_audit' && String(q.calls[0]?.[1][0]).startsWith('movement_id')) {
          return res(q.calls.some((c) => c[0] === 'eq' && c[1][0] === 'op' && c[1][1] === 'insert') ? m.applyIns : m.applyUpd)
        }
        return res(table === 'guard_movement_audit' ? m.audit : m.newer)
      }
      return b
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: false, error: null }) }) }))
vi.mock('@/lib/movements/duplicate', () => ({ findDuplicateMovement: async () => null, DUP_AUTOFLAG_NOTES: 'dup' }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { movement: { review: 'movement.review' } }, logAuditEvent: vi.fn(async () => undefined) }))
vi.mock('@/lib/movements/notifications', () => ({ fireFilerMovementNotification: m.fireNotification, movementNotificationEventForEdge: () => null }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import {
  GUARD_STATUS_CHANGED_ON_REVIEW_MESSAGE,
  appliedStateOf,
  classifyAppliedEvidence,
  restoreStateOf,
  sameGuardState,
  transitionMovement,
  type AuditEvidenceRow,
} from '../status-transitions'
import { HISTORY_CHECK_FAILED_MESSAGE, RECORD_ONLY_NOT_NEEDED_MESSAGE, RECORD_ONLY_REFUSED_MESSAGE } from '../commit-messages'

const leave = (o: Record<string, unknown> = {}) => ({
  guard_id: 'g-1', movement_type: 'on_sick_leave', detachment_id: 'd-a', effective_date: '2026-10-01',
  applied_to_status: true, prior_status: 'on_duty', prior_detachment_id: 'd-prior',
  rbtd_leave_type: null, rbtd_is_discipline_case: false, borrowed_to_detachment_id: null,
  reviewed_at: '2026-10-01T01:00:00+00:00', created_at: '2026-10-01T00:00:00+00:00', ...o,
})
const ao = (o: Record<string, unknown> = {}) => leave({ movement_type: 'assignment_order', prior_status: 'on_leave', ...o })
const CANCEL = { movementId: 'mv-1', fromStatus: 'acknowledged', toStatus: 'cancelled', actorId: 'u-1', actorRole: 'admin', revalidate: false } as const
const GUARD_NOT_THERE = { status: 'conflict', reason: 'guard_status' }
const spy = vi.spyOn(console, 'error')

const insertApplied = (over: Partial<AuditEvidenceRow> = {}): AuditEvidenceRow => ({
  op: 'insert', changed_at: '2026-10-01T00:00:00Z', changed_fields: null, old_applied: null, new_applied: 'true',
  new_type: 'assignment_order', new_det: 'd-a', new_borrowed: null, new_guard: 'g-1', ...over,
})
const update = (changed_at: string, over: Partial<AuditEvidenceRow> = {}): AuditEvidenceRow => ({
  op: 'update', changed_at, changed_fields: ['review_status'], old_applied: 'true', new_applied: 'true',
  new_type: 'assignment_order', new_det: 'd-a', new_borrowed: null, new_guard: 'g-1', ...over,
})

beforeEach(() => {
  m.rows.length = 0
  m.replies.length = 0
  m.plans.length = 0
  m.rpcNames.length = 0
  m.queries.length = 0
  m.emp = { full_name: 'Juan Synthetic', status: 'on_duty', detachment_id: 'd-cur' }
  m.audit = { data: [], error: null }
  m.newer = { data: [], error: null }
  m.applyIns = { data: [], error: null }
  m.applyUpd = { data: [], error: null }
  spy.mockReset()
  spy.mockImplementation(() => {})
})

describe('pure helpers', () => {
  it('appliedStateOf: AO = on_duty at its store; loan = borrowed at borrowed_to ?? prior; leave = status only; no-status type = null', () => {
    expect(appliedStateOf({ movement_type: 'assignment_order', detachment_id: 'd-a', borrowed_to_detachment_id: null, prior_detachment_id: 'd-p' })).toEqual({ status: 'on_duty', detachmentId: 'd-a' })
    expect(appliedStateOf({ movement_type: 'on_duty_borrowed', detachment_id: 'd-h', borrowed_to_detachment_id: 'd-b', prior_detachment_id: 'd-p' })).toEqual({ status: 'borrowed', detachmentId: 'd-b' })
    expect(appliedStateOf({ movement_type: 'on_duty_borrowed', detachment_id: 'd-h', borrowed_to_detachment_id: null, prior_detachment_id: 'd-p' })).toEqual({ status: 'borrowed', detachmentId: 'd-p' })
    expect(appliedStateOf({ movement_type: 'on_sick_leave', detachment_id: 'd-h', borrowed_to_detachment_id: null, prior_detachment_id: 'd-p' })).toEqual({ status: 'on_sick_leave' })
    expect(appliedStateOf({ movement_type: 'request_back_to_duty', detachment_id: 'd-h', borrowed_to_detachment_id: null, prior_detachment_id: 'd-p' })).toBeNull()
  })

  it('sameGuardState compares the store only when the left side carries one, and a null store is a value', () => {
    expect(sameGuardState({ status: 'on_duty' }, { status: 'on_duty', detachmentId: 'd-x' })).toBe(true)
    expect(sameGuardState({ status: 'on_duty', detachmentId: null }, { status: 'on_duty', detachmentId: 'd-x' })).toBe(false)
    expect(sameGuardState({ status: 'on_duty', detachmentId: null }, { status: 'on_duty', detachmentId: null })).toBe(true)
    expect(restoreStateOf({ status: 'on_duty' })).toEqual({ status: 'on_duty' })
    expect(restoreStateOf({ status: 'on_duty', detachment_id: null })).toEqual({ status: 'on_duty', detachmentId: null })
  })

  // A1: an assignment order filed applied, moved back to pending, re-stored while pending (a legitimate edit), re-acknowledged. Reading from the FIRST
  // apply would compare that first snapshot (store d-a) with the re-stored row (d-z) and wrongly call a clean record "edited". An assignment order, not a
  // leave: a leave's store edit is ignored by the store rule, which would let a classifier that reads the first apply event pass.
  it('A1: a pending -> re-acknowledge cycle with a pending-time edit is trusted (only the MOST RECENT apply counts)', () => {
    const rows: AuditEvidenceRow[] = [
      insertApplied({ new_type: 'assignment_order', new_det: 'd-a' }),
      update('2026-10-02T00:00:00Z', { changed_fields: ['applied_to_status', 'review_status'], new_applied: 'false', new_type: 'assignment_order', new_det: 'd-a' }),
      update('2026-10-03T00:00:00Z', { changed_fields: ['detachment_id'], old_applied: 'false', new_applied: 'false', new_type: 'assignment_order', new_det: 'd-z' }),
      update('2026-10-04T00:00:00Z', { changed_fields: ['applied_to_status', 'review_status'], old_applied: 'false', new_applied: 'true', new_type: 'assignment_order', new_det: 'd-z' }),
    ]
    expect(classifyAppliedEvidence(rows, { movement_type: 'assignment_order', detachment_id: 'd-z', borrowed_to_detachment_id: null, guard_id: 'g-1' })).toBe('trusted')
  })

  // A1 store-field rule: a store field proves nothing for a status-only type (apply never moved the store, the revert restores status only), so
  // only an assignment order / a loan counts a store edit as "edited"; movement_type and guard_id count for every type.
  const sickNow = { movement_type: 'on_sick_leave', borrowed_to_detachment_id: null, guard_id: 'g-1' }
  it('A1 store rule: a sick leave whose detachment was corrected after apply is trusted (a store edit on a status-only type must not block the revert)', () => {
    const rows: AuditEvidenceRow[] = [
      insertApplied({ new_type: 'on_sick_leave', new_det: 'd-a' }),
      update('2026-10-02T00:00:00Z', { changed_fields: ['detachment_id'], new_type: 'on_sick_leave', new_det: 'd-z' }),
    ]
    expect(classifyAppliedEvidence(rows, { ...sickNow, detachment_id: 'd-z' })).toBe('trusted')
  })
  it('A1 store rule: a suspension whose apply-time snapshot store differs from the row now is trusted (the snapshot compare ignores the store for a status-only type)', () => {
    const rows: AuditEvidenceRow[] = [insertApplied({ new_type: 'suspended', new_det: 'd-a', new_borrowed: 'd-b' })]
    expect(classifyAppliedEvidence(rows, { movement_type: 'suspended', detachment_id: 'd-z', borrowed_to_detachment_id: null, guard_id: 'g-1' })).toBe('trusted')
  })
  it('A1 store rule control: an assignment order whose detachment was edited after apply stays edited', () => {
    const rows: AuditEvidenceRow[] = [
      insertApplied({ new_type: 'assignment_order', new_det: 'd-a' }),
      update('2026-10-02T00:00:00Z', { changed_fields: ['detachment_id'], new_det: 'd-z' }),
    ]
    expect(classifyAppliedEvidence(rows, { movement_type: 'assignment_order', detachment_id: 'd-z', borrowed_to_detachment_id: null, guard_id: 'g-1' })).toBe('edited')
    expect(classifyAppliedEvidence([insertApplied({ new_det: 'd-a' })], { movement_type: 'assignment_order', detachment_id: 'd-z', borrowed_to_detachment_id: null, guard_id: 'g-1' })).toBe('edited')
    // A -> B -> A: the row equals the apply snapshot again, so only the post-apply update scan can see the edit
    const backToA: AuditEvidenceRow[] = [
      insertApplied({ new_type: 'assignment_order', new_det: 'd-a' }),
      update('2026-10-02T00:00:00Z', { changed_fields: ['detachment_id'], new_det: 'd-z' }),
      update('2026-10-03T00:00:00Z', { changed_fields: ['detachment_id'], new_det: 'd-a' }),
    ]
    expect(classifyAppliedEvidence(backToA, { movement_type: 'assignment_order', detachment_id: 'd-a', borrowed_to_detachment_id: null, guard_id: 'g-1' })).toBe('edited')
  })
  it('A1 store rule control: a loan whose borrowed_to_detachment_id was edited after apply stays edited', () => {
    const rows: AuditEvidenceRow[] = [
      insertApplied({ new_type: 'on_duty_borrowed', new_det: 'd-h', new_borrowed: 'd-b' }),
      update('2026-10-02T00:00:00Z', { changed_fields: ['borrowed_to_detachment_id'], new_type: 'on_duty_borrowed', new_det: 'd-h', new_borrowed: 'd-y' }),
    ]
    expect(classifyAppliedEvidence(rows, { movement_type: 'on_duty_borrowed', detachment_id: 'd-h', borrowed_to_detachment_id: 'd-y', guard_id: 'g-1' })).toBe('edited')
  })
  it('A1 store rule control: a leave retyped after apply stays edited (movement_type is edit-sensitive for every type)', () => {
    const rows: AuditEvidenceRow[] = [
      insertApplied({ new_type: 'on_sick_leave', new_det: 'd-a' }),
      update('2026-10-02T00:00:00Z', { changed_fields: ['movement_type'], new_type: 'on_vacation_leave', new_det: 'd-a' }),
    ]
    expect(classifyAppliedEvidence(rows, { ...sickNow, movement_type: 'on_vacation_leave', detachment_id: 'd-a' })).toBe('edited')
  })
})

describe('revert sends the applied state; loan safe cancel unchanged', () => {
  it('A7: with expectedEmployee / gm_cancel_loan_safely a guard conflict keeps today\'s message: no retry, no moved-on stop, no history reads', async () => {
    m.rows.push(leave({ movement_type: 'on_duty_borrowed', prior_status: 'borrowed', prior_detachment_id: 'd-a', borrowed_to_detachment_id: 'd-b' }))
    m.replies.push({ ...GUARD_NOT_THERE, current_status: 'borrowed', current_detachment_id: 'd-a' }) // = the loan's restore target
    const r = await transitionMovement({
      ...CANCEL, fromStatus: 'borrowed',
      expectedEmployee: { status: 'borrowed', detachmentId: 'd-b' }, commitRpc: 'gm_cancel_loan_safely',
    })
    expect(r).toEqual({ ok: false, error: GUARD_STATUS_CHANGED_ON_REVIEW_MESSAGE })
    expect(m.rpcNames).toEqual(['gm_cancel_loan_safely'])
    expect(m.plans[0].employee).toMatchObject({ expected_status: 'borrowed', expected_detachment_id: 'd-b' })
    expect(m.queries.map((q) => q.table)).not.toContain('guard_movement_audit')
  })

  it('A2: guard still where the AO put them (prior store = AO store) with a real linked RBTD: the NORMAL cancel, RBTD walked back, no record-only', async () => {
    m.rows.push(ao({ prior_detachment_id: 'd-a' }), { id: 'rbtd-1', guard_id: 'g-1', movement_type: 'request_back_to_duty', rbtd_leave_type: null })
    const r = await transitionMovement(CANCEL)
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
    // the walk-back and the guard patch are the database's (derived from the stored rows): the payload is the page's facts only
    for (const k of ['linked', 'employee', 'update', 'audit']) expect(m.plans[0]).not.toHaveProperty(k)
    expect(m.plans[0]).not.toHaveProperty('record_only')
    expect(r).toMatchObject({ ok: true, revertedToPriorState: true })
    expect(r).not.toHaveProperty('leftAsIs')
  })
})

describe('conflict: already there, or moved on', () => {
  it('conflict + guard already at the restore target: ONE more call, record-only (keys only, no status / store, no linked), result leftAsIs already_there', async () => {
    m.rows.push(leave()) // sick leave, restore target on_duty
    m.replies.push({ ...GUARD_NOT_THERE, current_status: 'on_duty', current_detachment_id: 'd-cur' })
    m.emp = { full_name: 'Juan Synthetic', status: 'on_duty', detachment_id: 'd-cur' }
    const r = await transitionMovement({ ...CANCEL, reason: 'filed twice' })
    expect(m.rpcNames).toEqual(['gm_revert_movement', 'gm_revert_movement']) // the real revert is the checked RPC; the record-only retry is not
    expect(m.plans[0]).not.toHaveProperty('employee')
    expect(m.plans[1]).toMatchObject({ record_only: true, expected_status: 'on_duty', expected_detachment_id: 'd-cur' })
    for (const k of ['linked', 'employee', 'update', 'audit']) expect(m.plans[1]).not.toHaveProperty(k)
    expect(m.plans[1].reason).toMatch(/^filed twice Record only: the guard was not moved \(was On Duty at .+\)\.$/)
    // A3: its own terminal result, never a restoration
    expect(r).toMatchObject({ ok: true, leftAsIs: { status: 'on_duty', reason: 'already_there' }, revertedToPriorState: false, followUp: 'Juan Synthetic was already On Duty, so nothing needed putting back.' })
    for (const k of ['restoredWithoutStore', 'restoredStatus', 'otherFollowUp']) expect(r).not.toHaveProperty(k)
  })

  // Review Focus 3: the guard had NO store before the AO (restore target = on_duty with no store). On duty at some store is NOT that state.
  it('prior_store_null_is_not_already_there: an AO whose prior store is null does not shortcut a guard on duty at another store', async () => {
    m.rows.push(ao({ prior_status: 'on_duty', prior_detachment_id: null }))
    m.replies.push({ ...GUARD_NOT_THERE, current_status: 'on_duty', current_detachment_id: 'd-b' })
    const r = await transitionMovement(CANCEL)
    expect(m.rpcNames).toEqual(['gm_revert_movement']) // the stop, never a silent record-only
    expect(r).toMatchObject({ ok: false, guardMovedOn: { reason: 'moved_on', currentStatus: 'on_duty', currentDetachmentId: 'd-b', currentDetachmentName: 'Beta Plaza', restoreStatus: 'on_duty', canCancelRecordOnly: true } })
  })

  it('conflict + a third state: the moved-on stop with the fixed copy, no second call', async () => {
    m.rows.push(leave())
    m.replies.push({ ...GUARD_NOT_THERE, current_status: 'suspended', current_detachment_id: 'd-b' })
    const r = await transitionMovement(CANCEL)
    expect(m.rpcNames).toHaveLength(1)
    expect(r).toMatchObject({
      ok: false,
      error: 'Juan Synthetic has moved on since this movement (now Suspended at Beta Plaza) — nothing was changed. Cancelling would have put them back to On Duty.',
      guardMovedOn: { guardName: 'Juan Synthetic', currentStatus: 'suspended', currentDetachmentId: 'd-b', restoreStatus: 'on_duty', canCancelRecordOnly: true },
    })
    expect(r).not.toHaveProperty('outcomeUnknown')
  })

  it.each([
    ['back to pending', { toStatus: 'pending' as const }],
    ['a batch', { fromBatch: true as const }],
    ['a supervisor actor', { actorRole: 'supervisor' as const }],
  ])('canCancelRecordOnly is false for %s (the stop is shown, no record-only offered)', async (_n, over) => {
    m.rows.push(leave())
    m.replies.push({ ...GUARD_NOT_THERE, current_status: 'suspended', current_detachment_id: null })
    m.emp = { full_name: 'Juan Synthetic', status: 'suspended', detachment_id: null } // a supervisor's pre-check reads the guard
    const r = await transitionMovement({ ...CANCEL, ...over })
    expect(r).toMatchObject({ ok: false, guardMovedOn: { canCancelRecordOnly: false } })
    expect(m.rpcNames.length).toBeLessThanOrEqual(1)
  })
})

describe('"cancel the record only" (cancelRecordOnly)', () => {
  const shown = { status: 'suspended', detachmentId: 'd-b' }

  it('sends ONLY the shown state as the expected keys, the normal cancel stamps, and the audit note; its result is leftAsIs record_only', async () => {
    m.rows.push(ao())
    const r = await transitionMovement({ ...CANCEL, reason: 'wrong guard', cancelRecordOnly: shown })
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
    expect(m.plans[0]).toMatchObject({ record_only: true, expected_status: 'suspended', expected_detachment_id: 'd-b', from: 'acknowledged', to_status: 'cancelled' })
    for (const k of ['linked', 'employee', 'update', 'audit']) expect(m.plans[0]).not.toHaveProperty(k) // no RBTD walk-back / patch: the database derives them and skips both for a record-only
    expect(m.plans[0].reason).toBe('wrong guard Record only: the guard was not moved (was Suspended at Beta Plaza).')
    expect(r).toMatchObject({ ok: true, revertedToPriorState: false, leftAsIs: { status: 'suspended', reason: 'record_only' }, followUp: 'Record cancelled; Juan Synthetic was left as they are (Suspended at Beta Plaza).' })
    for (const k of ['restoredWithoutStore', 'restoredStatus', 'otherFollowUp']) expect(r).not.toHaveProperty(k)
  })

  it('a guard with no store reads "no store" in the note', async () => {
    m.rows.push(leave())
    await transitionMovement({ ...CANCEL, cancelRecordOnly: { status: 'suspended', detachmentId: null } })
    expect(m.plans[0].reason).toBe('Record only: the guard was not moved (was Suspended at no store).')
  })

  it('refused before any rpc when the shown state equals the state the movement applied (a normal cancel is then right)', async () => {
    m.rows.push(ao())
    const r = await transitionMovement({ ...CANCEL, cancelRecordOnly: { status: 'on_duty', detachmentId: 'd-a' } })
    expect(r).toEqual({ ok: false, error: RECORD_ONLY_NOT_NEEDED_MESSAGE })
    expect(m.rpcNames).toEqual([])
  })

  it.each([
    ['a missing detachmentId key', { actorRole: 'admin' as const }, { status: 'suspended' } as never],
    ['an empty status', { actorRole: 'admin' as const }, { status: '', detachmentId: null }],
    ['a supervisor actor', { actorRole: 'supervisor' as const }, shown],
    ['a batch', { fromBatch: true as const }, shown],
    ['back to pending', { toStatus: 'pending' as const }, shown],
  ])('refused before any rpc for %s', async (_n, over, cro) => {
    m.rows.push(leave())
    const r = await transitionMovement({ ...CANCEL, ...over, cancelRecordOnly: cro })
    expect(r).toEqual({ ok: false, error: RECORD_ONLY_REFUSED_MESSAGE })
    expect(m.rpcNames).toEqual([])
  })

  // Review Focus 5: the second click finds the movement already cancelled: the existing "not in <state>" answer, nothing written twice.
  it('record_only_second_click_conflict: the RPC answers conflict (movement left `from`) -> the existing "not in acknowledged state" error', async () => {
    m.rows.push(leave())
    m.replies.push({ status: 'conflict' })
    const r = await transitionMovement({ ...CANCEL, cancelRecordOnly: shown })
    expect(r).toEqual({ ok: false, error: 'Movement mv-1 is not in acknowledged state (concurrent update?)' })
    expect(m.rpcNames).toHaveLength(1)
  })

  // A5: the guard moved AGAIN between the dialog and the confirm, and now sits on the restore target: still terminal, never the auto retry.
  it('A5: a guard conflict on the record-only call is terminal, even when the guard has since moved to the restore target', async () => {
    m.rows.push(leave())
    m.replies.push({ ...GUARD_NOT_THERE, current_status: 'on_duty', current_detachment_id: 'd-cur' }) // = restore target
    const r = await transitionMovement({ ...CANCEL, cancelRecordOnly: shown })
    expect(r).toEqual({ ok: false, error: GUARD_STATUS_CHANGED_ON_REVIEW_MESSAGE })
    expect(m.rpcNames).toHaveLength(1) // no "already there" retry
  })
})

describe('A1: an edited record never drives a real revert', () => {
  const editedAudit = [insertApplied({ new_det: 'd-b' }), update('2026-10-02T00:00:00Z', { changed_fields: ['detachment_id'], new_det: 'd-c' })]

  it.each([
    ['guard at the edited destination', { status: 'on_duty', detachment_id: 'd-c' }],
    ['guard still at the original destination', { status: 'on_duty', detachment_id: 'd-b' }],
  ])('applied AO at B, destination edited to C, %s: the record_edited stop, no rpc; CONFIRMING it commits record-only (no refusal)', async (_n, emp) => {
    m.audit = { data: editedAudit, error: null }
    m.emp = { full_name: 'Juan Synthetic', ...emp }
    m.rows.push(ao({ detachment_id: 'd-c' }), ao({ detachment_id: 'd-c' }))
    const r = await transitionMovement(CANCEL)
    expect(m.rpcNames).toEqual([])
    expect(r).toMatchObject({ ok: false, guardMovedOn: { reason: 'record_edited', canCancelRecordOnly: true } })
    expect((r as { error: string }).error).toContain('was edited after it was applied')
    // the confirm call: the shown state EQUALS appliedStateOf(the edited row), yet it is not refused (the server re-derives `edited`)
    const shown = { status: emp.status as string, detachmentId: emp.detachment_id as string }
    const r2 = await transitionMovement({ ...CANCEL, cancelRecordOnly: shown })
    expect(r2).toMatchObject({ ok: true, leftAsIs: { reason: 'record_only' } })
    expect(m.plans[0]).toMatchObject({ record_only: true, expected_status: shown.status, expected_detachment_id: shown.detachmentId })
  })

  it('an AO retyped as a leave, guard on duty (= the restore target): record_edited, NO automatic already-there shortcut, no rpc', async () => {
    m.audit = { data: [insertApplied()], error: null } // applied as an AO ...
    m.rows.push(leave({ movement_type: 'on_sick_leave' })) // ... and now reads as a leave
    m.emp = { full_name: 'Juan Synthetic', status: 'on_duty', detachment_id: 'd-c' }
    const r = await transitionMovement(CANCEL)
    expect(m.rpcNames).toEqual([])
    expect(r).toMatchObject({ ok: false, guardMovedOn: { reason: 'record_edited' } })
  })

  it('an audit read error: the retry text, no edit claimed, no record-only offered, no rpc', async () => {
    m.audit = { data: null, error: { code: '42501' } }
    m.rows.push(ao())
    const r = await transitionMovement(CANCEL)
    expect(r).toEqual({ ok: false, error: HISTORY_CHECK_FAILED_MESSAGE })
    expect(m.rpcNames).toEqual([])
  })

  it('a clean history (the apply snapshot equals the row) goes on to a real revert', async () => {
    m.audit = { data: [insertApplied()], error: null }
    m.rows.push(ao())
    expect((await transitionMovement(CANCEL)).ok).toBe(true)
    expect(m.plans[0]).not.toHaveProperty('employee') // the stored prior state and the applied state are read by the database
    expect(m.plans[0]).not.toHaveProperty('expected_status')
  })
})

describe('A6: a newer live movement of the same guard blocks the real revert', () => {
  const newerLeave = { data: [{ id: 'mv-2', movement_type: 'on_sick_leave', effective_date: '2026-10-20', reviewed_at: '2026-10-20T01:00:00+00:00', created_at: '2026-10-20T00:00:00+00:00' }], error: null }

  it('sick leave M1, guard returned, sick leave M2 applied: cancelling M1 matches on_sick_leave but is stopped (newer_movement), no rpc', async () => {
    m.rows.push(leave())
    m.newer = newerLeave
    m.emp = { full_name: 'Juan Synthetic', status: 'on_sick_leave', detachment_id: 'd-b' }
    const r = await transitionMovement(CANCEL)
    expect(m.rpcNames).toEqual([])
    expect(r).toMatchObject({ ok: false, guardMovedOn: { reason: 'newer_movement', canCancelRecordOnly: true } })
    // R1-S1: the sentence names where the guard is now (the record-only answer is bound to it)
    expect((r as { error: string }).error).toBe(
      'A newer movement (Sick Leave, October 20, 2026) has changed Juan Synthetic since (now On Sick Leave at Beta Plaza) — nothing was changed. Cancelling would have put them back to On Duty.',
    )
  })

  it('AO1 to A, leave, AO3 back to A: cancelling AO1 (guard on duty at A) is stopped, not restored to AO1\'s prior', async () => {
    m.rows.push(ao({ prior_status: 'on_leave' }))
    m.newer = { data: [{ id: 'mv-3', movement_type: 'assignment_order', effective_date: '2026-10-25', reviewed_at: '2026-10-25T01:00:00+00:00', created_at: '2026-10-25T00:00:00+00:00' }], error: null }
    m.emp = { full_name: 'Juan Synthetic', status: 'on_duty', detachment_id: 'd-a' }
    const r = await transitionMovement(CANCEL)
    expect(m.rpcNames).toEqual([])
    expect(r).toMatchObject({ ok: false, guardMovedOn: { reason: 'newer_movement' } })
  })

  it('a newer movement does not stop the "already there" record-only shortcut (it restores nothing)', async () => {
    m.rows.push(leave())
    m.newer = newerLeave
    m.emp = { full_name: 'Juan Synthetic', status: 'on_duty', detachment_id: 'd-cur' } // = the restore target
    const r = await transitionMovement(CANCEL)
    expect(m.rpcNames).toEqual(['gm_revert_movement']) // the early read found it: only the record-only call is sent
    expect(m.plans[0]).toMatchObject({ record_only: true, expected_status: 'on_duty', expected_detachment_id: 'd-cur' })
    expect(r).toMatchObject({ ok: true, leftAsIs: { reason: 'already_there' } })
  })

  // The deny side: a later movement that was cancelled / withdrawn, or one applied EARLIER, must not block. The mock cannot run SQL, so this
  // pins the filter the read sends (a later cancelled row is excluded by it) and that "no row" lets the real revert through.
  it('a later CANCELLED movement does not block: the read excludes cancelled / withdrawn rows and an empty answer reverts normally', async () => {
    m.rows.push(leave())
    const r = await transitionMovement(CANCEL)
    expect(r).toMatchObject({ ok: true, revertedToPriorState: true })
    const q = m.queries.find((x) => x.table === 'guard_movement_reports' && x.calls.some((c) => c[0] === 'neq'))!
    expect(q.calls).toContainEqual(['eq', ['guard_id', 'g-1']])
    expect(q.calls).toContainEqual(['eq', ['applied_to_status', true]])
    expect(q.calls).toContainEqual(['not', ['review_status', 'in', '(cancelled,withdrawn)']])
    expect(q.calls).toContainEqual(['neq', ['id', 'mv-1']])
    expect(q.calls.some((c) => c[0] === 'or')).toBe(false) // ordering is decided in code from the apply events, never by the mutable reviewed_at filter
  })

  it('a read error is the retry text, no rpc', async () => {
    m.rows.push(leave())
    m.newer = { data: null, error: { code: '57014' } }
    const r = await transitionMovement(CANCEL)
    expect(r).toEqual({ ok: false, error: HISTORY_CHECK_FAILED_MESSAGE })
    expect(m.rpcNames).toEqual([])
  })
})

describe('A4: a supervisor gets the message before the guard row lock kills the revert', () => {
  it('a readable guard that is not in the applied state: the moved-on message, canCancelRecordOnly false, no rpc', async () => {
    m.rows.push(ao())
    m.emp = { full_name: 'Juan Synthetic', status: 'on_duty', detachment_id: 'd-b' } // applied: on_duty at d-a
    const r = await transitionMovement({ ...CANCEL, actorRole: 'supervisor' })
    expect(m.rpcNames).toEqual([])
    expect(r).toMatchObject({ ok: false, guardMovedOn: { reason: 'moved_on', currentDetachmentName: 'Beta Plaza', canCancelRecordOnly: false } })
  })

  it('an unreadable guard (RLS): today\'s path, nothing disclosed', async () => {
    m.rows.push(ao())
    m.emp = null
    const r = await transitionMovement({ ...CANCEL, actorRole: 'supervisor' })
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
    expect(r).toMatchObject({ ok: true })
  })
})

describe('round 1 review fixes', () => {
  const cand = (o: Record<string, unknown> = {}) => ({ id: 'mv-2', movement_type: 'on_sick_leave', effective_date: '2026-10-20', reviewed_at: '2026-10-20T01:00:00+00:00', created_at: '2026-10-20T00:00:00+00:00', ...o })
  const stopped = { ok: false, guardMovedOn: { reason: 'newer_movement' } }

  // R1-B2: an approved Guard Request transfer is materialized as an acknowledged, applied row with created_at set and reviewed_at NULL.
  it('R1-B2: a later movement with no reviewed_at (a materialized Guard Request) still counts as newer', async () => {
    m.rows.push(leave())
    m.newer = { data: [cand({ reviewed_at: null, created_at: '2026-10-20T00:00:00+00:00' })], error: null }
    m.emp = { full_name: 'Juan Synthetic', status: 'on_sick_leave', detachment_id: 'd-b' }
    expect(await transitionMovement(CANCEL)).toMatchObject(stopped)
    expect(m.rpcNames).toEqual([])
  })

  // R1-B3: re-flagging an old movement re-stamps reviewed_at without re-applying it. M1 is the OLD one (applied 10-01, re-flagged 10-05);
  // M2 was applied 10-03. Judged by reviewed_at, M1 looked newest and M2 was missed.
  it('R1-B3: a re-flagged old movement is not the newest: the later APPLICATION (from the audit) decides', async () => {
    m.rows.push(leave({ reviewed_at: '2026-10-05T00:00:00+00:00' }))
    m.newer = { data: [cand({ reviewed_at: '2026-10-03T00:00:00+00:00', created_at: '2026-10-03T00:00:00+00:00' })], error: null }
    m.applyIns = { data: [{ movement_id: 'mv-1', changed_at: '2026-10-01T00:00:00+00:00' }, { movement_id: 'mv-2', changed_at: '2026-10-03T00:00:00+00:00' }], error: null }
    m.emp = { full_name: 'Juan Synthetic', status: 'on_sick_leave', detachment_id: 'd-b' }
    expect(await transitionMovement(CANCEL)).toMatchObject(stopped)
    expect(m.rpcNames).toEqual([])
  })

  it('R1-B3 (deny): a candidate re-flagged AFTER M1 but applied BEFORE it is not newer; the revert goes on', async () => {
    m.rows.push(leave())
    m.newer = { data: [cand({ reviewed_at: '2026-10-09T00:00:00+00:00', created_at: '2026-09-01T00:00:00+00:00' })], error: null }
    m.applyIns = { data: [{ movement_id: 'mv-2', changed_at: '2026-09-02T00:00:00+00:00' }], error: null }
    const r = await transitionMovement(CANCEL)
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
    expect(r).toMatchObject({ ok: true })
  })

  // R2-B2: changed_at is the START of the writing transaction, so two overlapping applications can carry audit stamps in the reverse of the order they
  // really applied in. applied_seq (taken at row-write time under the guard lock) decides when BOTH rows carry one.
  it('R2-B2: the higher applied_seq is newer even though its audit stamp is EARLIER: cancelling the really-older movement is stopped', async () => {
    m.rows.push(leave({ applied_seq: 5 }))
    m.newer = { data: [cand({ applied_seq: 9, reviewed_at: '2026-10-03T00:00:00+00:00', created_at: '2026-10-03T00:00:00+00:00' })], error: null }
    m.applyIns = { data: [{ movement_id: 'mv-1', changed_at: '2026-10-05T00:00:00+00:00' }, { movement_id: 'mv-2', changed_at: '2026-10-03T00:00:00+00:00' }], error: null }
    m.emp = { full_name: 'Juan Synthetic', status: 'on_sick_leave', detachment_id: 'd-b' }
    expect(await transitionMovement(CANCEL)).toMatchObject(stopped)
    expect(m.rpcNames).toEqual([])
  })

  it('R2-B2 (deny): a LOWER applied_seq is not newer even though its audit stamp is later; rows without a number keep the audit rule', async () => {
    m.rows.push(leave({ applied_seq: 9 }))
    m.newer = { data: [cand({ applied_seq: 5, reviewed_at: '2026-10-09T00:00:00+00:00', created_at: '2026-10-09T00:00:00+00:00' })], error: null }
    m.applyIns = { data: [{ movement_id: 'mv-1', changed_at: '2026-10-03T00:00:00+00:00' }, { movement_id: 'mv-2', changed_at: '2026-10-09T00:00:00+00:00' }], error: null }
    const r = await transitionMovement(CANCEL)
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
    expect(r).toMatchObject({ ok: true })
  })

  // #2703: a transaction that began before the apply-sequence migration but committed after it leaves an UNSTAMPED movement whose audit stamp (the start of its transaction)
  // is later than a stamped movement that really applied after it. With exactly one side stamped the stamped movement is the newer one, whatever the audit stamps say.
  it('#2703: a stamped movement is newer than an unstamped one although its audit stamp is EARLIER: cancelling the unstamped one is stopped', async () => {
    m.rows.push(leave())
    m.newer = { data: [cand({ applied_seq: 3, reviewed_at: '2026-10-03T00:00:00+00:00', created_at: '2026-10-03T00:00:00+00:00' })], error: null }
    m.applyIns = { data: [{ movement_id: 'mv-1', changed_at: '2026-10-05T00:00:00+00:00' }, { movement_id: 'mv-2', changed_at: '2026-10-03T00:00:00+00:00' }], error: null }
    m.emp = { full_name: 'Juan Synthetic', status: 'on_sick_leave', detachment_id: 'd-b' }
    expect(await transitionMovement(CANCEL)).toMatchObject(stopped)
    expect(m.rpcNames).toEqual([])
  })

  it('R1-B3: an apply-events read error is the retry text, no rpc', async () => {
    m.rows.push(leave())
    m.newer = { data: [cand()], error: null }
    m.applyUpd = { data: null, error: { code: '57014' } }
    expect(await transitionMovement(CANCEL)).toEqual({ ok: false, error: HISTORY_CHECK_FAILED_MESSAGE })
    expect(m.rpcNames).toEqual([])
  })

  // R1-B4
  it('R1-B4: an applied row retyped as a Request Back to Duty is stopped as an edited record: no rpc, no record-only offered', async () => {
    m.rows.push(leave({ movement_type: 'request_back_to_duty' }))
    const r = await transitionMovement(CANCEL)
    expect(m.rpcNames).toEqual([])
    expect(r).toMatchObject({ ok: false, guardMovedOn: { reason: 'record_edited', canCancelRecordOnly: false } })
  })

  // R1-B5
  it('R1-B5: a full audit page with no apply event in it is "unknown" (retry text), never trusted', async () => {
    m.audit = { data: Array.from({ length: 500 }, (_, i) => update(`2026-10-02T00:${String(i % 60).padStart(2, '0')}:00Z`, { changed_fields: ['notes'] })), error: null }
    m.rows.push(ao())
    expect(await transitionMovement(CANCEL)).toEqual({ ok: false, error: HISTORY_CHECK_FAILED_MESSAGE })
    expect(m.rpcNames).toEqual([])
  })

  // R1-B6
  it('R1-B6: guard_id corrected after the apply is an edited record (the revert would write the old guard\'s prior onto the new one)', () => {
    const cur = { movement_type: 'assignment_order', detachment_id: 'd-a', borrowed_to_detachment_id: null, guard_id: 'g-2' }
    expect(classifyAppliedEvidence([insertApplied()], cur)).toBe('edited') // snapshot named g-1, the row now names g-2
    expect(classifyAppliedEvidence([insertApplied(), update('2026-10-02T00:00:00Z', { changed_fields: ['guard_id'], new_guard: 'g-2' })], { ...cur, guard_id: 'g-2' })).toBe('edited')
    expect(classifyAppliedEvidence([insertApplied()], { ...cur, guard_id: 'g-1' })).toBe('trusted')
  })

  // R1-B7
  it('R1-B7: a stale record-only confirm on a report that is back to pending (no revert plan) is refused, nothing committed', async () => {
    m.rows.push(leave({ applied_to_status: false }))
    const r = await transitionMovement({ ...CANCEL, fromStatus: 'pending', toStatus: 'withdrawn', cancelRecordOnly: { status: 'suspended', detachmentId: null } })
    expect(r).toEqual({ ok: false, error: RECORD_ONLY_REFUSED_MESSAGE })
    expect(m.rpcNames).toEqual([])
  })

  // R1-B1: the commit's own transaction found a newer live movement that the early read missed
  it('R1-B1: gm_revert_movement answering newer_movement is the newer-movement stop (nothing written, no second rpc)', async () => {
    m.rows.push(leave())
    m.replies.push({ status: 'conflict', reason: 'newer_movement', newer_type: 'on_sick_leave', newer_date: '2026-10-20', current_status: 'on_sick_leave', current_detachment_id: 'd-b' })
    const r = await transitionMovement(CANCEL)
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
    expect(r).toMatchObject({ ok: false, guardMovedOn: { reason: 'newer_movement', currentStatus: 'on_sick_leave', canCancelRecordOnly: true } })
    expect((r as { error: string }).error).toContain('A newer movement (Sick Leave, October 20, 2026) has changed Juan Synthetic since (now On Sick Leave at Beta Plaza)')
  })

  // R2-B1: a report edit between the history check and the commit. Failure caught: the checked RPC is never told which record the plan was built from, or its
  // record_edited answer is read as an unknown reply (the revert would then be reported as a lost write instead of the fixed stop).
  it('R2-B1: the checked RPC gets the record the plan was built from, and its record_edited answer is the record-edited stop (nothing written, no second rpc)', async () => {
    m.rows.push(leave({ applied_seq: 41 }))
    m.replies.push({ status: 'conflict', reason: 'record_edited', current_status: 'on_sick_leave', current_detachment_id: 'd-b' })
    const r = await transitionMovement(CANCEL)
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
    // R3-B1: applied_seq rides along, so a re-application of the same report between the read and the commit is refused by the RPC
    expect(m.plans[0].expected_movement).toEqual({ movement_type: 'on_sick_leave', detachment_id: expect.anything(), borrowed_to_detachment_id: null, guard_id: expect.anything(), applied_seq: 41 })
    expect(r).toMatchObject({ ok: false, guardMovedOn: { reason: 'record_edited', canCancelRecordOnly: false } })
  })

  it('R1-B1: ... but the guard already at the restore target needs only the record-only call', async () => {
    m.rows.push(leave())
    m.replies.push({ status: 'conflict', reason: 'newer_movement', newer_type: 'on_sick_leave', newer_date: '2026-10-20', current_status: 'on_duty', current_detachment_id: 'd-b' })
    const r = await transitionMovement(CANCEL)
    expect(m.rpcNames).toEqual(['gm_revert_movement', 'gm_revert_movement'])
    expect(r).toMatchObject({ ok: true, leftAsIs: { reason: 'already_there' } })
  })

  it('R1-B1: the loan safe cancel and a supervisor keep their own RPCs (the checked one is the admin real revert only)', async () => {
    m.rows.push(ao())
    m.emp = { full_name: 'Juan Synthetic', status: 'on_duty', detachment_id: 'd-a' }
    await transitionMovement({ ...CANCEL, actorRole: 'supervisor' })
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
  })

  // R1-B11 + R1-S1
  it('R1-B11: a withdrawal is worded as a withdrawal in the stop sentence and the record-only receipt', async () => {
    m.rows.push(leave())
    m.replies.push({ ...GUARD_NOT_THERE, current_status: 'suspended', current_detachment_id: 'd-b' })
    const r = await transitionMovement({ ...CANCEL, fromStatus: 'flagged', toStatus: 'withdrawn' })
    expect(r).toMatchObject({ ok: false, guardMovedOn: { toStatus: 'withdrawn' } })
    expect((r as { error: string }).error).toContain('Withdrawing would have put them back to On Duty.')
    m.rows.push(leave())
    const r2 = await transitionMovement({ ...CANCEL, fromStatus: 'flagged', toStatus: 'withdrawn', cancelRecordOnly: { status: 'suspended', detachmentId: 'd-b' } })
    expect(r2).toMatchObject({ ok: true, followUp: 'Record withdrawn; Juan Synthetic was left as they are (Suspended at Beta Plaza).' })
  })
})
