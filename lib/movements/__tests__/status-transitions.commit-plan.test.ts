// transitionMovement commits through ONE all-or-nothing database call: gm_review_movement for a forward edge, gm_revert_movement for a reverting one (#2900 PR 2 / 3). Pure builders +
// result mapping, plus the funnel end to end against a scripted client. The AO-cancel walk-back and its prior_status fallback are derived in the database (pgTAP: gm_revert_movement.test.sql).
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  reportRows: [] as unknown[], // maybeSingle() answers on guard_movement_reports, in call order
  empStatus: 'on_leave' as string | null, // what a fresh read of employees.status returns
  empReads: 0,
  plans: [] as Array<Record<string, any>>,
  rpcNames: [] as string[],
  reply: { status: 'committed', linked: 'updated' } as Record<string, unknown>,
  rpcError: null as { code?: string; message: string } | null,
  rpcHttp: 200,
  linkedLookupFails: false, // the linked-RBTD lookup (the report read AFTER the movement's own row) answers an error
  openRbtdReadFails: false, // the "does the guard have another open back-to-duty request" list read answers an error
  dupOf: null as string | null,
  dupCalls: [] as unknown[][], // the arguments of every findDuplicateMovement call
  revalidatePath: vi.fn(),
  fireNotification: vi.fn(async () => undefined),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (n: string, a: { p: Record<string, any> }) => {
      m.rpcNames.push(n)
      m.plans.push(a.p)
      return { data: m.rpcError ? null : m.reply, error: m.rpcError, status: m.rpcHttp }
    },
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      let openRbtdRead = false
      for (const k of ['select', 'is', 'order', 'limit', 'in', 'not', 'neq', 'or']) b[k] = () => b
      b.eq = (col: string, val: unknown) => { if (col === 'movement_type' && val === 'request_back_to_duty') openRbtdRead = true; return b }
      // an awaited LIST read (the revert's audit-history and newer-movement checks, #1752): no rows
      b.then = (res: (v: unknown) => unknown) => res(openRbtdRead && m.openRbtdReadFails ? { data: null, error: { message: 'boom' } } : { data: [], error: null })
      b.maybeSingle = async () => {
        if (table === 'employees') {
          m.empReads += 1
          return { data: m.empStatus === null ? null : { status: m.empStatus, detachment_id: 'd-cur' }, error: null }
        }
        if (m.linkedLookupFails && m.reportRows.length === 0) return { data: null, error: { message: 'boom' } }
        return { data: m.reportRows.shift() ?? null, error: null }
      }
      return b
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: false, error: null }) }) }))
vi.mock('@/lib/movements/duplicate', () => ({ findDuplicateMovement: async (...a: unknown[]) => { m.dupCalls.push(a); return m.dupOf }, DUP_AUTOFLAG_NOTES: 'dup' }))
vi.mock('@/lib/audit-log', () => ({
  AUDIT_ACTIONS: { movement: { review: 'movement.review' } },
  logAuditEvent: vi.fn(async () => undefined),
}))
// the real edge rule for what these tests drive: landing on 'acknowledged' notifies the filer, nothing else does
vi.mock('@/lib/movements/notifications', () => ({
  fireFilerMovementNotification: m.fireNotification,
  movementNotificationEventForEdge: (from: string, to: string) => (to === 'acknowledged' && from !== 'acknowledged' ? 'acknowledged' : null),
}))
vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))

import {
  COMMIT_REFUSED_MESSAGE,
  GUARD_RECORD_BUSY_MESSAGE,
  GUARD_RECORD_NOT_UPDATED_MESSAGE,
  GUARD_STATUS_CHANGED_ON_REVIEW_MESSAGE,
  FOLLOW_UP_PRIOR_STATE_MISSING,
  FOLLOW_UP_RBTD_NOT_REVERSED,
  buildCommitPlan,
  buildLinkedReversal,
  mapCommitResult,
  planEmployeePatch,
  transitionMovement,
} from '../status-transitions'
import { REVIEW_ALREADY_APPLIED_MESSAGE, REVIEW_BAD_LINK_MESSAGE, REVIEW_BLOCKING_TAG_MESSAGE, REVIEW_DUPLICATE_EXISTS_MESSAGE, REVIEW_HAS_DUPLICATES_MESSAGE, REVIEW_TWIN_APPLIED_MESSAGE, REVIEW_USE_REVERT_MESSAGE } from '../commit-messages'
import { logAuditEvent } from '@/lib/audit-log'

const NOW = '2026-10-12T01:00:00.000Z'
type TestRow = {
  guard_id: string; movement_type: string; detachment_id: string | null; effective_date: string
  applied_to_status: boolean | null; prior_status: string | null; prior_detachment_id: string | null
  rbtd_leave_type: string | null; rbtd_is_discipline_case: boolean | null; borrowed_to_detachment_id: string | null
  created_at?: string
}
const aoRow: TestRow = {
  guard_id: 'g-1', movement_type: 'assignment_order', detachment_id: 'd-ao', effective_date: '2026-10-01',
  applied_to_status: true, prior_status: 'on_leave', prior_detachment_id: 'd-prior',
  rbtd_leave_type: null, rbtd_is_discipline_case: false, borrowed_to_detachment_id: null, created_at: '2026-10-01T00:00:00.000000+00:00',
}
const linkedRow = (over: Record<string, unknown> = {}) => ({
  id: 'rbtd-1', guard_id: 'g-1', movement_type: 'request_back_to_duty', rbtd_leave_type: null, ...over,
})
const cancelAo = {
  movementId: 'ao-1', fromStatus: 'acknowledged' as const, toStatus: 'cancelled' as const,
  actorId: 'u-1', actorRole: 'admin' as const, revalidate: false,
}

beforeEach(() => {
  m.reportRows.length = 0
  m.plans.length = 0
  m.empStatus = 'on_leave'
  m.empReads = 0
  m.reply = { status: 'committed', linked: 'updated' }
  m.rpcError = null
  m.rpcHttp = 200
  m.openRbtdReadFails = false
  m.linkedLookupFails = false
  m.dupOf = null
  m.dupCalls.length = 0
  m.rpcNames.length = 0
  m.revalidatePath.mockClear()
  m.fireNotification.mockClear()
  vi.mocked(logAuditEvent).mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('planEmployeePatch', () => {
  const row = (o: Partial<TestRow> = {}): TestRow => ({ ...aoRow, applied_to_status: false, prior_status: null, prior_detachment_id: null, ...o })
  it('apply: AO flips status + detachment', () => {
    expect(planEmployeePatch({ fromStatus: 'pending', toStatus: 'acknowledged', dupOf: null, row: row(), appliedToStatus: true }))
      .toEqual({ patch: { status: 'on_duty', detachment_id: 'd-ao' }, kind: 'apply' })
  })
  it('apply: borrowed move uses the borrowed-to detachment', () => {
    const r = row({ movement_type: 'on_duty_borrowed', borrowed_to_detachment_id: 'd-b' })
    expect(planEmployeePatch({ fromStatus: 'pending', toStatus: 'borrowed', dupOf: null, row: r, appliedToStatus: true }).patch)
      .toEqual({ status: 'borrowed', detachment_id: 'd-b' })
  })
  it('apply: no patch when the update did not snapshot or the row was dup-parked', () => {
    expect(planEmployeePatch({ fromStatus: 'pending', toStatus: 'acknowledged', dupOf: null, row: row(), appliedToStatus: false }).patch).toBeNull()
    expect(planEmployeePatch({ fromStatus: 'pending', toStatus: 'acknowledged', dupOf: 'other', row: row(), appliedToStatus: true }).patch).toBeNull()
  })
  it('revert: puts the snapshot back, detachment null when none was recorded', () => {
    expect(planEmployeePatch({ fromStatus: 'acknowledged', toStatus: 'cancelled', dupOf: null, row: aoRow, appliedToStatus: false }))
      .toEqual({ patch: { status: 'on_leave', detachment_id: 'd-prior' }, kind: 'revert' })
    expect(planEmployeePatch({ fromStatus: 'acknowledged', toStatus: 'cancelled', dupOf: null, row: { ...aoRow, prior_detachment_id: null }, appliedToStatus: false }).patch)
      .toEqual({ status: 'on_leave', detachment_id: null })
  })
  it('revert of an applied row with NO prior_status: no patch, follow-up says so', () => {
    expect(planEmployeePatch({ fromStatus: 'acknowledged', toStatus: 'cancelled', dupOf: null, row: { ...aoRow, prior_status: null }, appliedToStatus: false }))
      .toEqual({ patch: null, kind: null, followUp: FOLLOW_UP_PRIOR_STATE_MISSING })
  })
  it('revert of a row that never applied: nothing, no follow-up', () => {
    expect(planEmployeePatch({ fromStatus: 'acknowledged', toStatus: 'cancelled', dupOf: null, row: { ...aoRow, applied_to_status: false }, appliedToStatus: false }))
      .toEqual({ patch: null, kind: null })
  })
})

describe('buildLinkedReversal / buildCommitPlan', () => {
  it('walk-back update: re-stamp reviewer, clear the AO link, prior_status from leave type first', () => {
    const l = buildLinkedReversal({ linkedId: 'rbtd-1', rbtdLeaveType: 'on_sick_leave', employeeStatusAfter: 'on_leave', actorId: 'u-1', actorRole: 'admin', now: NOW })
    expect(l).toEqual({
      id: 'rbtd-1',
      update: { review_status: 'approved_back_to_duty', reviewer_id: 'u-1', reviewed_at: NOW, prior_status: 'on_sick_leave', resulting_movement_id: null },
      audit: { from_status: 'back_to_duty', to_status: 'approved_back_to_duty', actor_id: 'u-1', actor_role: 'admin', reason: null },
    })
  })
  it('null leave type falls back to the guard status AFTER the revert; nothing known => null', () => {
    expect(buildLinkedReversal({ linkedId: 'r', rbtdLeaveType: null, employeeStatusAfter: 'on_leave', actorId: null, actorRole: 'cron', now: NOW }).update.prior_status).toBe('on_leave')
    expect(buildLinkedReversal({ linkedId: 'r', rbtdLeaveType: null, employeeStatusAfter: null, actorId: null, actorRole: 'cron', now: NOW }).update.prior_status).toBeNull()
  })
  it('a blank or spaces-only leave type is a missing one (as the SQL reads it, NULLIF(btrim(..), \'\')): the guard status after the revert is used, not the spaces (#3291 R5-B2)', () => {
    expect(buildLinkedReversal({ linkedId: 'r', rbtdLeaveType: ' ', employeeStatusAfter: 'on_duty', actorId: null, actorRole: 'cron', now: NOW }).update.prior_status).toBe('on_duty')
    expect(buildLinkedReversal({ linkedId: 'r', rbtdLeaveType: '', employeeStatusAfter: 'on_duty', actorId: null, actorRole: 'cron', now: NOW }).update.prior_status).toBe('on_duty')
    // R6-B1: the app and SQL strip the same set (space, tab, CR, LF, FF, VT): a tab-only value is blank on both sides
    expect(buildLinkedReversal({ linkedId: 'r', rbtdLeaveType: '\t', employeeStatusAfter: 'on_duty', actorId: null, actorRole: 'cron', now: NOW }).update.prior_status).toBe('on_duty')
    // a vertical tab is blank, the letter 'v' is a real value (PostgreSQL E'' has no \v escape: the SQL set is written \x0B)
    expect(buildLinkedReversal({ linkedId: 'r', rbtdLeaveType: '\v', employeeStatusAfter: 'on_duty', actorId: null, actorRole: 'cron', now: NOW }).update.prior_status).toBe('on_duty')
    expect(buildLinkedReversal({ linkedId: 'r', rbtdLeaveType: 'v', employeeStatusAfter: 'on_duty', actorId: null, actorRole: 'cron', now: NOW }).update.prior_status).toBe('v')
    // a Unicode space (NBSP) is NOT blank: SQL strips only the six ASCII characters above, so the app keeps it as a value too (JS trim() would have called it blank)
    expect(buildLinkedReversal({ linkedId: 'r', rbtdLeaveType: '\u00a0', employeeStatusAfter: 'on_duty', actorId: null, actorRole: 'cron', now: NOW }).update.prior_status).toBe('\u00a0')
  })
  it('a long run of inner spaces between two letters is read in linear time and kept as the value (#3291 R7-B2: the strip-both-ends regex was quadratic and blocked the server)', () => {
    const value = 'a' + ' '.repeat(200000) + 'b'
    const started = performance.now()
    const priorStatus = buildLinkedReversal({ linkedId: 'r', rbtdLeaveType: value, employeeStatusAfter: 'on_duty', actorId: null, actorRole: 'cron', now: NOW }).update.prior_status
    expect(performance.now() - started).toBeLessThan(250)
    expect(priorStatus).toBe(value)
  })
  it('the plan carries the parent audit with the row\'s ACTUAL new state', () => {
    const p = buildCommitPlan({
      movementId: 'mv', fromStatus: 'pending', toStatus: 'needs_review', actorId: 'u', actorRole: 'admin', reason: 'why',
      update: { review_status: 'needs_review' }, employee: null, linked: null,
    })
    expect(p).toEqual({
      id: 'mv', from: 'pending', update: { review_status: 'needs_review' }, employee: null, linked: null,
      audit: { from_status: 'pending', to_status: 'needs_review', actor_id: 'u', actor_role: 'admin', reason: 'why' },
    })
  })
})

describe('buildCommitPlan: the employee compare keys', () => {
  it('passes the employee object through untouched, expected_status / expected_detachment_id included (null is a value, not absence)', () => {
    const employee = { id: 'g-1', status: 'on_leave', expected_status: 'on_duty', expected_detachment_id: null }
    const p = buildCommitPlan({
      movementId: 'mv', fromStatus: 'pending', toStatus: 'acknowledged', actorId: 'u', actorRole: 'admin', reason: null,
      update: {}, employee, linked: null,
    })
    expect(p.employee).toEqual(employee)
    expect(p.employee).toHaveProperty('expected_detachment_id', null)
  })
})

describe('mapCommitResult', () => {
  const ok = (data: unknown) => mapCommitResult({ data, error: null, status: 200 })
  it('committed (with and without a linked result) and conflict', () => {
    expect(ok({ status: 'committed', linked: null })).toEqual({ kind: 'committed', linked: null })
    expect(ok({ status: 'committed', linked: 'updated' })).toEqual({ kind: 'committed', linked: 'updated' })
    expect(ok({ status: 'committed', linked: 'not_found' })).toEqual({ kind: 'committed', linked: 'not_found' })
    expect(ok({ status: 'conflict' })).toEqual({ kind: 'conflict' })
  })
  it('a proven database rejection => rejected (nothing committed); unprovable errors and odd bodies => unknown', () => {
    // integrity / privilege / malformed-value refusals never leak the SQL text
    for (const code of ['23514', '23503', '23505', '42501', '22P02']) {
      expect(mapCommitResult({ data: null, error: { code, message: 'violates check constraint "x" on table y' }, status: 400 }))
        .toEqual({ kind: 'rejected', message: COMMIT_REFUSED_MESSAGE, code })
    }
    // an unrecognised code (PGRST116, an unknown 4xx code, a body with no message) gets the generic refusal too, never the database's text
    for (const [code, message] of [['PGRST116', 'no rows'], ['PGRST999', 'relation "secret_table" does not exist'], ['42P01', undefined]] as const) {
      expect(mapCommitResult({ data: null, error: { code, message }, status: 406 })).toEqual({ kind: 'rejected', message: COMMIT_REFUSED_MESSAGE, code })
    }
    // this RPC's own refusals get user-facing copy
    expect(mapCommitResult({ data: null, error: { code: 'P0002', message: 'sql text' }, status: 400 }))
      .toEqual({ kind: 'rejected', message: GUARD_RECORD_NOT_UPDATED_MESSAGE, code: 'P0002' })
    expect(mapCommitResult({ data: null, error: { code: '22023', message: 'sql text' }, status: 400 }))
      .toEqual({ kind: 'rejected', message: COMMIT_REFUSED_MESSAGE, code: '22023' })
    expect(mapCommitResult({ data: null, error: { code: '23514', message: 'x' }, status: 504 })).toEqual({ kind: 'unknown' })
    expect(mapCommitResult({ data: null, error: { message: 'fetch failed' }, status: 0 })).toEqual({ kind: 'unknown' })
    expect(ok(null)).toEqual({ kind: 'unknown' })
    expect(ok({ status: 'weird' })).toEqual({ kind: 'unknown' })
  })

  // Catches a gm_review_movement refusal (the movement is applied and needs the revert route, was applied meanwhile, the RBTD / AO link is wrong, or the guard has a blocking tag)
  // reading as the generic "could not save" sentence, or leaking the SQL text; and the existing replies breaking for the new RPC name.
  // Catches the duplicate rules' two refusals (an older twin exists at acknowledge; parking a row others already name) reading as the generic sentence
  // or leaking the SQL text; the not-the-oldest-twin refusal carries no token and stays the generic fixed sentence.
  it('gm_review_movement: its named 22023 refusals get their own fixed sentence; a refused key stays generic; the usual replies still map', () => {
    const review = { commitRpc: 'gm_review_movement' as const }
    const refuse = (message: string) => mapCommitResult({ data: null, error: { code: '22023', message }, status: 400 }, review)
    expect(refuse('use_revert')).toEqual({ kind: 'rejected', message: REVIEW_USE_REVERT_MESSAGE, code: '22023' })
    expect(refuse('already_applied: movement abc')).toEqual({ kind: 'rejected', message: REVIEW_ALREADY_APPLIED_MESSAGE, code: '22023' })
    expect(refuse('bad_link')).toEqual({ kind: 'rejected', message: REVIEW_BAD_LINK_MESSAGE, code: '22023' })
    expect(refuse('blocking_tag')).toEqual({ kind: 'rejected', message: REVIEW_BLOCKING_TAG_MESSAGE, code: '22023' })
    expect(refuse('duplicate_exists')).toEqual({ kind: 'rejected', message: REVIEW_DUPLICATE_EXISTS_MESSAGE, code: '22023' })
    expect(refuse('has_duplicates: movement abc')).toEqual({ kind: 'rejected', message: REVIEW_HAS_DUPLICATES_MESSAGE, code: '22023' })
    expect(refuse('twin_applied')).toEqual({ kind: 'rejected', message: REVIEW_TWIN_APPLIED_MESSAGE, code: '22023' })
    expect(refuse('duplicate_of is not the oldest identical report')).toEqual({ kind: 'rejected', message: COMMIT_REFUSED_MESSAGE, code: '22023' })
    expect(refuse('gm_review_movement: key "update" is not accepted')).toEqual({ kind: 'rejected', message: COMMIT_REFUSED_MESSAGE, code: '22023' })
    // the same text from another RPC is not reinterpreted
    expect(mapCommitResult({ data: null, error: { code: '22023', message: 'use_revert' }, status: 400 }))
      .toEqual({ kind: 'rejected', message: COMMIT_REFUSED_MESSAGE, code: '22023' })
    expect(mapCommitResult({ data: { status: 'conflict' }, error: null, status: 200 }, review)).toEqual({ kind: 'conflict' })
    expect(mapCommitResult({ data: { status: 'conflict', reason: 'guard_status' }, error: null, status: 200 }, review)).toEqual({ kind: 'guard_conflict' })
    expect(mapCommitResult({ data: { status: 'committed', linked: null }, error: null, status: 200 }, review)).toEqual({ kind: 'committed', linked: null })
    expect(mapCommitResult({ data: null, error: { code: '55P03', message: 'lock timeout' }, status: 500 }, review)).toEqual({ kind: 'busy', code: '55P03' })
  })

  it('a conflict WITH reason guard_status is the guard moving under the reviewer; a plain conflict (the movement left `from`) keeps today\'s meaning', () => {
    // the reply's current state is kept (#1752: a revert's "already where it would put them" decision reads it)
    expect(ok({ status: 'conflict', reason: 'guard_status', current_status: 'on_duty', current_detachment_id: 'd-1' })).toEqual({ kind: 'guard_conflict', current: { status: 'on_duty', detachmentId: 'd-1' } })
    expect(ok({ status: 'conflict', reason: 'guard_status', current_status: null, current_detachment_id: null })).toEqual({ kind: 'guard_conflict', current: { status: null, detachmentId: null } })
    expect(ok({ status: 'conflict', reason: 'guard_status' })).toEqual({ kind: 'guard_conflict' })
    expect(ok({ status: 'conflict' })).toEqual({ kind: 'conflict' })
  })

  // The code is read BEFORE the HTTP status (D15): PostgREST maps classes 40 / 55 / 57 to 5xx (or 4xx for some), and a code in the
  // body is only relayed after the transaction aborted, so every one of these is PROVEN rolled back whatever the status.
  it.each(
    ['55P03', '57014', '40001', '40P01'].flatMap((code) => [500, 503, 504, 400, 409].map((status) => [code, status] as const)),
  )('rolled-back SQLSTATE %s at HTTP %s => busy (nothing committed), carrying the code', (code, status) => {
    expect(mapCommitResult({ data: null, error: { code, message: 'canceling statement due to lock timeout' }, status })).toEqual({ kind: 'busy', code })
  })

  // The REAL replies (PR 4 T12): observed 2026-11-06 on a private local stack (PostgREST 16.5 behind Kong 2.8.1) calling
  // POST /rest/v1/rpc/gm_commit_transition (pending -> acknowledged, employee patch, so its first lock is the guard's employees row) as a
  // real admin session while another session held that row FOR UPDATE. 55P03: HTTP 500 after 5.05 s (the function's SET lock_timeout =
  // '5s'). 57014: HTTP 500 after 2.02 s (the `authenticated` statement_timeout lowered to 2 s on the private stack, then restored).
  // Content-Type application/json; charset=utf-8, Proxy-Status: PostgREST; error=<code>. Rolled back both times (the movement stayed
  // pending, the guard's status unchanged). Byte-identical to gm_file_movement's replies (file-movement.test.ts pins the same pair).
  it.each([
    ['55P03', '{"code":"55P03","details":null,"hint":null,"message":"canceling statement due to lock timeout"}'],
    ['57014', '{"code":"57014","details":null,"hint":null,"message":"canceling statement due to statement timeout"}'],
  ])('the real PostgREST reply for %s (HTTP 500, JSON body) => busy, carrying the code', (code, body) => {
    const error = JSON.parse(body) as { code: string; message: string }
    expect(Object.keys(error).sort()).toEqual(['code', 'details', 'hint', 'message'])
    expect(mapCommitResult({ data: null, error, status: 500 })).toEqual({ kind: 'busy', code })
    // the same body from a lost reply (status 0) proves nothing
    expect(mapCommitResult({ data: null, error, status: 0 })).toEqual({ kind: 'unknown' })
  })

  it('a lost reply (status 0) is unknown first, even with a rolled-back-looking code; a 5xx with any OTHER code stays unknown', () => {
    expect(mapCommitResult({ data: null, error: { code: '55P03', message: 'x' }, status: 0 })).toEqual({ kind: 'unknown' })
    expect(mapCommitResult({ data: null, error: { code: 'XX000', message: 'x' }, status: 500 })).toEqual({ kind: 'unknown' })
    expect(mapCommitResult({ data: null, error: { message: '<html>504</html>' }, status: 504 })).toEqual({ kind: 'unknown' })
  })
})

describe('transitionMovement → gm_commit_transition (end to end, scripted client)', () => {
  // Catches the AO-cancel walk-back being sent as a caller-built object again: the revert payload carries the page's facts only; the walk-back, the guard patch and the audit rows are the database's.
  it('an AO cancel with a linked RBTD sends the revert facts only (no employee patch, no linked object, no update) and reports the revert', async () => {
    m.empStatus = 'on_duty'
    m.reportRows.push(aoRow, linkedRow({ rbtd_leave_type: null }))
    const r = await transitionMovement(cancelAo)
    expect(r).toMatchObject({ ok: true, revertedToPriorState: true })
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
    expect(m.plans[0]).toEqual({
      id: 'ao-1', from: 'acknowledged', to_status: 'cancelled',
      expected_movement: { movement_type: 'assignment_order', detachment_id: 'd-ao', borrowed_to_detachment_id: null, guard_id: 'g-1', applied_seq: null },
    })
    expect(m.empReads).toBe(0)
  })

  it('parent with MISSING prior state: the revert still goes through, the follow-up says the guard was not moved', async () => {
    m.empStatus = 'on_duty'
    m.reportRows.push({ ...aoRow, prior_status: null }, linkedRow())
    const r = await transitionMovement(cancelAo)
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
    expect(m.plans[0]).not.toHaveProperty('employee')
    expect(r).toMatchObject({ ok: true, revertedToPriorState: false })
    expect((r as { followUp?: string }).followUp).toBe(FOLLOW_UP_PRIOR_STATE_MISSING)
  })

  // Catches a skipped walk-back (the database retried without it after the one-open-request race) being reported as a clean cancel: the follow-up must say it was not reversed.
  it('linked skipped (a request was filed meanwhile): the cancel committed, FOLLOW_UP_RBTD_NOT_REVERSED', async () => {
    m.reportRows.push(aoRow, linkedRow())
    m.reply = { status: 'committed', linked: 'skipped' }
    expect(await transitionMovement(cancelAo)).toMatchObject({ ok: true, followUp: FOLLOW_UP_RBTD_NOT_REVERSED })
  })

  it('linked not_found: parent effects only, no linked audit/log, FOLLOW_UP_RBTD_NOT_REVERSED', async () => {
    m.reportRows.push(aoRow, linkedRow())
    m.reply = { status: 'committed', linked: 'not_found' }
    const r = await transitionMovement(cancelAo)
    expect(r).toMatchObject({ ok: true, followUp: FOLLOW_UP_RBTD_NOT_REVERSED })
    expect(vi.mocked(logAuditEvent).mock.calls.map((c) => c[0].resourceId)).toEqual(['ao-1'])
  })

  // Catches the preflight overruling the database: the open-request read failing makes the app skip building the walk-back, but gm_revert_movement derives and performs it itself, so when it
  // answers 'updated' the guard IS back on its request: no "reconcile by hand" warning, and the request's own audit event still fires.
  it('AO cancel, open-request read fails, the database walked the request back (linked updated): no warning, the linked audit event fires', async () => {
    m.openRbtdReadFails = true
    m.reportRows.push(aoRow, linkedRow())
    const r = await transitionMovement(cancelAo)
    expect(r).toMatchObject({ ok: true })
    expect(r).not.toHaveProperty('followUp')
    expect(vi.mocked(logAuditEvent).mock.calls.map((c) => c[0].resourceId)).toEqual(['ao-1', 'rbtd-1'])
  })

  it('AO cancel, open-request read fails, the database answers linked skipped: the warning is returned exactly once', async () => {
    m.openRbtdReadFails = true
    m.reportRows.push(aoRow, linkedRow())
    m.reply = { status: 'committed', linked: 'skipped' }
    const r = await transitionMovement(cancelAo)
    expect((r as { followUp?: string }).followUp).toBe(FOLLOW_UP_RBTD_NOT_REVERSED)
    expect(vi.mocked(logAuditEvent).mock.calls.map((c) => c[0].resourceId)).toEqual(['ao-1'])
  })

  // Catches the failed preflight lookup overruling the database on the revert route: gm_revert_movement derives the linked request itself and answers null when none
  // exists, so a lookup error plus a committed null outcome must NOT send staff to reconcile a request that does not exist.
  it('AO cancel, linked lookup fails, the database answers linked null (no linked request): no warning', async () => {
    m.linkedLookupFails = true
    m.reportRows.push(aoRow)
    m.reply = { status: 'committed', linked: null }
    const r = await transitionMovement(cancelAo)
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
    expect(r).toMatchObject({ ok: true })
    expect(r).not.toHaveProperty('followUp')
  })

  // Catches the review route (an unapplied order's cancel) committing without walking the closed request back and the funnel still answering plain success: the link it found must be reported.
  it('a pending order cancelled through gm_review_movement with a completed request still pointing at it, and no walk-back in the reply: FOLLOW_UP_RBTD_NOT_REVERSED', async () => {
    m.reportRows.push({ ...aoRow, applied_to_status: false, prior_status: null, prior_detachment_id: null }, linkedRow())
    m.reply = { status: 'committed', linked: null }
    const r = await transitionMovement({ ...cancelAo, fromStatus: 'pending' })
    expect(m.rpcNames).toEqual(['gm_review_movement'])
    expect(r).toMatchObject({ ok: true, followUp: FOLLOW_UP_RBTD_NOT_REVERSED })
  })

  // Catches a stale preflight plan overruling the database on the revert route: the app saw a linked request and built a walk-back, but the revert RPC derives the link itself under
  // lock and answered null (none qualifies any more), so there is nothing to reconcile.
  it('AO cancel (revert route), preflight built a linked plan, the database answers linked null: no warning', async () => {
    m.reportRows.push(aoRow, linkedRow())
    m.reply = { status: 'committed', linked: null }
    const r = await transitionMovement(cancelAo)
    expect(m.rpcNames).toEqual(['gm_revert_movement'])
    expect(r).toMatchObject({ ok: true })
    expect(r).not.toHaveProperty('followUp')
  })

  it('linked updated: its audit-log event fires too', async () => {
    m.reportRows.push(aoRow, linkedRow())
    const r = await transitionMovement(cancelAo)
    expect(r).toMatchObject({ ok: true })
    expect(r).not.toHaveProperty('followUp')
    expect(vi.mocked(logAuditEvent).mock.calls.map((c) => c[0].resourceId)).toEqual(['ao-1', 'rbtd-1'])
  })

  // a plain pending -> acknowledged (notifies the filer, revalidates) with default revalidate: the effects must be absent on failure
  const ack = { movementId: 'mv-1', fromStatus: 'pending' as const, toStatus: 'acknowledged' as const, actorId: 'u-1', actorRole: 'admin' as const }
  const sickRow = { ...aoRow, movement_type: 'on_sick_leave', applied_to_status: false, prior_status: null, prior_detachment_id: null }

  it('control: a committed acknowledge DOES notify the filer, audit-log and revalidate', async () => {
    m.reportRows.push(sickRow)
    m.reply = { status: 'committed', linked: null }
    expect((await transitionMovement(ack)).ok).toBe(true)
    expect(m.fireNotification).toHaveBeenCalledTimes(1)
    expect(m.revalidatePath).toHaveBeenCalled()
    expect(vi.mocked(logAuditEvent)).toHaveBeenCalledTimes(1)
  })

  it('a conflict (nothing written) fires NO post-commit effects', async () => {
    m.reportRows.push(sickRow)
    m.reply = { status: 'conflict' }
    expect((await transitionMovement(ack)).ok).toBe(false)
    expect(vi.mocked(logAuditEvent)).not.toHaveBeenCalled()
    expect(m.fireNotification).not.toHaveBeenCalled()
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('a REAL rejection (P0002, HTTP 400: the transaction rolled back) fires NO post-commit effects', async () => {
    m.reportRows.push(sickRow)
    m.rpcError = { code: 'P0002', message: 'gm_commit_transition: the guard record was not updated' }
    m.rpcHttp = 400
    const r = await transitionMovement(ack)
    expect(r.ok).toBe(false)
    expect(r).not.toHaveProperty('outcomeUnknown')
    expect(vi.mocked(logAuditEvent)).not.toHaveBeenCalled()
    expect(m.fireNotification).not.toHaveBeenCalled()
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('an unknown outcome (status 0) fires no effects either', async () => {
    m.reportRows.push(sickRow)
    m.rpcError = { message: 'fetch failed' }
    m.rpcHttp = 0
    expect(await transitionMovement(ack)).toMatchObject({ ok: false, outcomeUnknown: true })
    expect(m.fireNotification).not.toHaveBeenCalled()
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('duplicate park (end to end): the row lands in needs_review, audit says so, no employee patch, no filer notification', async () => {
    m.reportRows.push({ ...sickRow, movement_type: 'assignment_order', detachment_id: 'd-ao' })
    m.dupOf = 'other-mv'
    m.reply = { status: 'committed', linked: null }
    const r = await transitionMovement(ack)
    expect(r).toMatchObject({ ok: true, flaggedAsDuplicate: true, appliedToStatus: false, revertedToPriorState: false })
    // the park is the review entry's pending -> needs_review edge: the page names the twin, the database derives the update, audit and actor
    expect(m.rpcNames).toEqual(['gm_review_movement'])
    expect(m.plans[0]).toMatchObject({ id: 'mv-1', from: 'pending', to_status: 'needs_review', duplicate_of: 'other-mv', reviewer_notes: 'dup' })
    expect(m.plans[0]).not.toHaveProperty('update')
    expect(m.fireNotification).not.toHaveBeenCalled() // needs_review is not a notify edge
  })

  // Catches a twin being applied: the park used to run only for pending -> acknowledged, so a report flagged or borrowed straight from pending
  // went out as the flag / borrow itself (and the database now refuses that with duplicate_exists).
  it.each(['flagged', 'borrowed'] as const)('pending -> %s of a report with an older twin sends the park (needs_review + duplicate_of), not the edge', async (to) => {
    m.reportRows.push({ ...sickRow, movement_type: to === 'borrowed' ? 'on_duty_borrowed' : 'on_sick_leave', borrowed_to_detachment_id: to === 'borrowed' ? 'd-b' : null })
    m.dupOf = 'older-twin'
    m.reply = { status: 'committed', linked: null }
    const r = await transitionMovement({ ...ack, toStatus: to, reason: 'looks wrong' })
    expect(r).toMatchObject({ ok: true, flaggedAsDuplicate: true, appliedToStatus: false })
    expect(m.rpcNames).toEqual(['gm_review_movement'])
    expect(m.plans[0]).toMatchObject({ id: 'mv-1', from: 'pending', to_status: 'needs_review', duplicate_of: 'older-twin', reviewer_notes: 'dup' })
    expect(m.plans[0]).not.toHaveProperty('expected_status') // a park compares no guard state
  })

  // Catches the dead end: the funnel asked for ANY canonical twin, so a row outside the canonical set got a NEWER twin as its original, sent
  // a park the database refuses (duplicate_exists), and failed the same way on every retry. The lookup must be limited to twins older than this row.
  it('the twin lookup carries this row\'s (created_at, id) as the older-than bound; no twin found -> the acknowledge goes through', async () => {
    m.reportRows.push({ ...sickRow, created_at: '2026-10-01T00:00:00.123456+00:00' })
    m.dupOf = null // the only canonical twin is newer: the bounded lookup finds nothing
    expect((await transitionMovement(ack)).ok).toBe(true)
    expect(m.dupCalls).toEqual([[expect.anything(), 'g-1', 'on_sick_leave', '2026-10-01', 'd-ao', { createdAt: '2026-10-01T00:00:00.123456+00:00', id: 'mv-1' }]])
    expect(m.plans[0]).toMatchObject({ id: 'mv-1', from: 'pending', to_status: 'acknowledged' })
  })

  // Catches the funnel handing the wrong RPC name to the reply mapper (a use_revert refusal would read as the generic sentence) end to end.
  it('a use_revert refusal from the review entry reaches the caller as the fixed sentence, nothing committed', async () => {
    m.reportRows.push(sickRow)
    m.rpcError = { code: '22023', message: 'use_revert' }
    m.rpcHttp = 400
    const r = await transitionMovement(ack)
    expect(r).toEqual({ ok: false, error: REVIEW_USE_REVERT_MESSAGE })
    expect(m.fireNotification).not.toHaveBeenCalled()
  })

  describe('the guard compare keys (expected_status / expected_detachment_id)', () => {
    it('an APPLYING review payload carries both keys, equal to the guard state the page read', async () => {
      m.empStatus = 'on_duty' // the one unlocked read: status on_duty at detachment d-cur
      m.reportRows.push(sickRow)
      expect((await transitionMovement(ack)).ok).toBe(true)
      // the page's read is the whole payload: no update / audit / employee object (the database derives prior_* and the patch itself)
      expect(m.plans[0]).toEqual({ id: 'mv-1', from: 'pending', to_status: 'acknowledged', expected_status: 'on_duty', expected_detachment_id: 'd-cur', expected_movement_type: 'on_sick_leave', expected_movement_guard_id: 'g-1', expected_movement_detachment_id: 'd-ao', expected_movement_borrowed_to_detachment_id: null, expected_movement_effective_date: '2026-10-01' })
    })

    it('an applying AO plan: the compare keys (the guard\'s OLD detachment) travel, the detachment patch does NOT (derived in SQL)', async () => {
      m.empStatus = 'on_duty'
      m.reportRows.push({ ...sickRow, movement_type: 'assignment_order', detachment_id: 'd-ao' })
      await transitionMovement(ack)
      expect(m.plans[0]).toEqual({ id: 'mv-1', from: 'pending', to_status: 'acknowledged', expected_status: 'on_duty', expected_detachment_id: 'd-cur', expected_movement_type: 'assignment_order', expected_movement_guard_id: 'g-1', expected_movement_detachment_id: 'd-ao', expected_movement_borrowed_to_detachment_id: null, expected_movement_effective_date: '2026-10-01' })
    })

    it('a guard the read found with NO record (null prior) still sends both keys, as null (null is a value to compare, not absence)', async () => {
      m.empStatus = null // maybeSingle -> data null, no error: priorEmp is null
      m.reportRows.push(sickRow)
      await transitionMovement(ack)
      expect(m.plans[0]).toHaveProperty('expected_status', null)
      expect(m.plans[0]).toHaveProperty('expected_detachment_id', null)
    })

    // Catches a revert still carrying the guard patch / compare keys from the page: the database reads the stored prior state and the applied state itself.
    it('a revert sends the expected movement facts, never a guard patch or compare keys', async () => {
      m.reportRows.push(aoRow)
      await transitionMovement(cancelAo)
      m.reportRows.push({ ...aoRow, movement_type: 'on_sick_leave', prior_status: 'on_duty', applied_seq: 7 })
      await transitionMovement(cancelAo)
      for (const p of m.plans) {
        for (const k of ['employee', 'update', 'audit', 'linked', 'expected_status', 'expected_detachment_id']) expect(p).not.toHaveProperty(k)
      }
      expect(m.plans[1].expected_movement).toEqual({ movement_type: 'on_sick_leave', detachment_id: 'd-ao', borrowed_to_detachment_id: null, guard_id: 'g-1', applied_seq: 7 })
    })

    // Failure caught: the close-on-duty cancel (no employee patch) reached the database with no employee object, so the guard was never locked
    // or compared and a guard put on leave after the page's re-read still had the request closed as "already back on duty".
    it('a patch-less cancel with a guardCheck sends the compare key; without one it still sends none', async () => {
      m.reportRows.push({ ...sickRow, movement_type: 'request_back_to_duty' })
      await transitionMovement({ ...cancelAo, fromStatus: 'approved_back_to_duty', guardCheck: { guardId: 'g-1', status: 'on_duty' } })
      expect(m.rpcNames[0]).toBe('gm_review_movement')
      expect(m.plans[0]).toMatchObject({ expected_status: 'on_duty' })
      expect(m.plans[0]).not.toHaveProperty('employee')
      expect(m.plans[0]).not.toHaveProperty('check_only')
      m.reportRows.push({ ...sickRow, movement_type: 'request_back_to_duty' })
      await transitionMovement({ ...cancelAo, fromStatus: 'approved_back_to_duty' })
      expect(m.plans[1]).not.toHaveProperty('employee') // the review entry's payload has no employee object at all
      expect(m.plans[1]).not.toHaveProperty('expected_status')
    })
  })

  describe('guard_conflict and busy: fixed texts, constant logs, no effects, never outcomeUnknown', () => {
    const expectNoEffects = () => {
      expect(vi.mocked(logAuditEvent)).not.toHaveBeenCalled()
      expect(m.fireNotification).not.toHaveBeenCalled()
      expect(m.revalidatePath).not.toHaveBeenCalled()
    }

    it('the guard moved since the read (reply conflict + reason guard_status) => the owner-confirmed review text, byte for byte', async () => {
      m.reportRows.push(sickRow)
      m.reply = { status: 'conflict', reason: 'guard_status', current_status: 'on_duty', current_detachment_id: 'd-other' }
      const r = await transitionMovement(ack)
      expect(r).toEqual({
        ok: false,
        error: "The guard's status changed while you were reviewing this movement — nothing was changed. Reload and review it again.",
      })
      expect(GUARD_STATUS_CHANGED_ON_REVIEW_MESSAGE).toBe(
        "The guard's status changed while you were reviewing this movement — nothing was changed. Reload and review it again.",
      )
      expect(r).not.toHaveProperty('outcomeUnknown')
      // a constant line + {movementId, code} only: never the guard's current status or detachment
      expect(console.error).toHaveBeenCalledWith(
        '[movement-transition] guard record changed since it was read, nothing committed',
        { movementId: 'mv-1', code: 'guard_status' },
      )
      expectNoEffects()
    })

    it('a plain movement-status conflict is NOT the guard text (today\'s concurrent-update error)', async () => {
      m.reportRows.push(sickRow)
      m.reply = { status: 'conflict' }
      expect(await transitionMovement(ack)).toEqual({ ok: false, error: 'Movement mv-1 is not in pending state (concurrent update?)' })
    })

    it.each([
      ['55P03', 500],
      ['57014', 500],
      ['40001', 503],
      ['40P01', 400],
    ])('rolled-back %s (HTTP %s) => the busy text, NOT "Outcome unknown"; nothing committed', async (code, status) => {
      m.reportRows.push(sickRow)
      m.rpcError = { code, message: 'canceling statement due to lock timeout' }
      m.rpcHttp = status
      const r = await transitionMovement(ack)
      expect(r).toEqual({
        ok: false,
        error: "This guard's record is being updated (for example by the roster import) — nothing was saved. Try again in a minute.",
      })
      expect(r.ok === false && r.error).toBe(GUARD_RECORD_BUSY_MESSAGE)
      expect(r).not.toHaveProperty('outcomeUnknown')
      expect(console.error).toHaveBeenCalledWith(
        '[movement-transition] commit rolled back (lock timeout or deadlock), nothing committed',
        { movementId: 'mv-1', code },
      )
      expectNoEffects()
    })

    it.each([
      ['55P03', '{"code":"55P03","details":null,"hint":null,"message":"canceling statement due to lock timeout"}'],
      ['57014', '{"code":"57014","details":null,"hint":null,"message":"canceling statement due to statement timeout"}'],
    ])('the real PostgREST body for %s at HTTP 500 (observed on a local stack, PR 4 T12) => the busy text, nothing committed', async (code, body) => {
      m.reportRows.push(sickRow)
      m.rpcError = JSON.parse(body)
      m.rpcHttp = 500
      const r = await transitionMovement(ack)
      expect(r).toEqual({ ok: false, error: GUARD_RECORD_BUSY_MESSAGE })
      expect(r).not.toHaveProperty('outcomeUnknown')
      expect(console.error).toHaveBeenCalledWith(
        '[movement-transition] commit rolled back (lock timeout or deadlock), nothing committed',
        { movementId: 'mv-1', code },
      )
      expectNoEffects()
    })

    it('control: a 5xx with NO rolled-back code is still outcome unknown (the commit may have happened)', async () => {
      m.reportRows.push(sickRow)
      m.rpcError = { message: '<html>502</html>' }
      m.rpcHttp = 502
      expect(await transitionMovement(ack)).toMatchObject({ ok: false, outcomeUnknown: true })
    })
  })
})
