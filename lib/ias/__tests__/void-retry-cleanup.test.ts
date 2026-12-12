// #3273: a void whose source cleanup failed left the case voided with its source still pointing at it, and a second void returned alreadyVoided without
// retrying — so a site merge ("each has its own IAS case") stayed refused forever. A second void and "Re-open source flag" now re-run the cleanup, as ONE database
// function (retry_ias_void_source_cleanup: voided-check under a row lock + audit row in the same transaction; its rows are proved in supabase/tests/ias_void_source_retry.test.sql).
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Op = { table: string; op: string; patch?: unknown; filters: [string, unknown][]; neqs: [string, unknown][] }
type Viol = { id: string; ias_id: string | null; status: string }
const s: { rec: Record<string, unknown> | null; recError: string | null; cleanupError: string | null; resetFails: boolean; violations: Viol[]; otherChanged: number; rpcResult: { data: unknown; error: unknown } } =
  { rec: null, recError: null, cleanupError: null, resetFails: false, violations: [], otherChanged: 1, rpcResult: { data: 1, error: null } }
const rpcCalls: { fn: string; args: Record<string, unknown> }[] = []
let sessionActor: { id?: string; email?: string | null; role?: string } = { id: 'u1', email: 'u1@pgtap.invalid', role: 'admin' }
const ops: Op[] = []

vi.mock('@/lib/admin-rbac/access', () => ({
  requireDisciplineEditor: vi.fn(async () => ({ ok: true, access: { userId: 'u1' } })),
}))
vi.mock('@/lib/reports/filing-gates', () => ({ gateIasIncidentEdit: vi.fn() }))
const logAuditEvent = vi.fn()
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => logAuditEvent(...a),
  resolveAuditContext: async () => ({ actor: sessionActor, ip: '203.0.113.9', userAgent: 'vitest-agent' }),
  AUDIT_ACTIONS: { ias: { edit: 'e', void: 'ias.void', unvoid: 'u' } },
}))
vi.mock('@/lib/ai-grammar/record-filing', () => ({ recordFilingBestEffort: vi.fn(), iasRef: (id: string) => id }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (fn: string, args: Record<string, unknown>) => { rpcCalls.push({ fn, args }); return s.rpcResult },
    from: (table: string) => {
      const op: Op = { table, op: 'select', filters: [], neqs: [] }
      const q: any = {
        select: () => q,
        update: (patch: unknown) => { op.op = 'update'; op.patch = patch; return q },
        delete: () => { op.op = 'delete'; return q },
        eq: (col: string, val: unknown) => { op.filters.push([col, val]); return q },
        neq: (col: string, val: unknown) => { op.neqs.push([col, val]); return q },
        maybeSingle: async () => ({ data: s.recError ? null : s.rec, error: s.recError ? { message: s.recError } : null }),
        then: (res: (v: unknown) => unknown) => {
          ops.push(op)
          let data: { id: string }[] = Array.from({ length: s.otherChanged }, (_, i) => ({ id: `r${i}` }))
          // The violations table is real enough to apply a filter: a write changes exactly the rows its filters match.
          if (table === 'biometric_violations' && op.op === 'update') {
            // Only the reset (the write that sets status back to pending) fails, and it never commits.
            if (s.resetFails && (op.patch as { status?: string }).status === 'pending') {
              return Promise.resolve({ data: null, error: { message: 'canceling statement due to statement timeout' } }).then(res)
            }
            const hit = s.violations.filter((v) => op.filters.every(([c, val]) => (v as Record<string, unknown>)[c] === val)
              && op.neqs.every(([c, val]) => (v as Record<string, unknown>)[c] !== val))
            for (const v of hit) Object.assign(v, op.patch)
            data = hit.map((v) => ({ id: v.id }))
          }
          return Promise.resolve({ data, error: s.cleanupError ? { message: s.cleanupError } : null }).then(res)
        },
      }
      return q
    },
  }),
}))

import { voidIas, reopenVoidedSource } from '../correction-actions'

const VOIDED = '2026-12-01T00:00:00Z'
const bio = (voided_at: string | null) => ({ id: 'ias-1', source_type: 'biometric_violation', parent_movement_id: null, voided_at })
const writes = () => ops.filter((o) => o.op !== 'select')

beforeEach(() => {
  s.rec = bio(VOIDED); s.recError = null; s.cleanupError = null; s.resetFails = false; s.otherChanged = 1; s.rpcResult = { data: 1, error: null }; rpcCalls.length = 0
  sessionActor = { id: 'u1', email: 'u1@pgtap.invalid', role: 'admin' }; ops.length = 0; logAuditEvent.mockClear()
  s.violations = [{ id: 'v1', ias_id: 'ias-1', status: 'escalated' }]
})
const NOTHING = 'Nothing to re-open: no source flag is still linked to this case.'

const RETRY_ARGS = (reason: string | null) => ({
  p_ias_id: 'ias-1', p_actor: 'u1', p_reason: reason,
  p_audit: { actor_email: 'u1@pgtap.invalid', actor_role: 'admin', ip: '203.0.113.9', user_agent: 'vitest-agent' },
})

describe('voidIas on an already-voided case', () => {
  it('re-runs the source cleanup through the one database function, with the editor, audit context and reason, and writes nothing app-side', async () => {
    const r = await voidIas({ iasId: 'ias-1', reason: 'duplicate' })
    expect(r).toEqual({ ok: true, alreadyVoided: true, warning: undefined })
    expect(rpcCalls).toEqual([{ fn: 'retry_ias_void_source_cleanup', args: RETRY_ARGS('duplicate') }])
    expect(writes()).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled() // R1-B4: the audit row is the function's, in its own transaction
  })

  it('a retry that changed no row says so (nothing to re-open)', async () => {
    s.rpcResult = { data: 0, error: null }
    expect(await voidIas({ iasId: 'ias-1', reason: 'duplicate' })).toEqual({ ok: true, alreadyVoided: true, warning: NOTHING })
  })

  // Failure caught: the database refused or the call failed; the editor must not be told the flag re-opened, and must not see the raw database text.
  // Failure caught (R2-B2): an Un-void committed between the app's read and the function's lock; the function answers -1 (not voided). That is not "nothing linked":
  // the editor must be told the case is live again, not that there was nothing to re-open.
  it('a case restored meanwhile (the function answers -1) is refused with its own message, not "nothing to re-open"', async () => {
    s.rpcResult = { data: -1, error: null }
    expect(await voidIas({ iasId: 'ias-1', reason: 'duplicate' })).toEqual({ ok: false, error: 'This IAS was restored meanwhile — nothing was changed.' })
  })

  // Failure caught (R2-B3): the editor's Discipline right was removed after the app's gate; the database refuses (42501) and the editor is told so, not "try again".
  it('a database refusal for a revoked editor answers the Discipline gate text', async () => {
    s.rpcResult = { data: null, error: { message: 'ias_void_retry_not_discipline_editor', code: '42501' } }
    expect(await voidIas({ iasId: 'ias-1', reason: 'duplicate' })).toEqual({ ok: false, error: 'Only Discipline staff can void or edit IAS records.' })
    expect(await reopenVoidedSource({ iasId: 'ias-1' })).toEqual({ ok: false, error: 'Only Discipline staff can void or edit IAS records.' })
  })

  it('a failing function answers a fixed retryable error, never the raw message', async () => {
    s.rpcResult = { data: null, error: { message: 'relation "x" does not exist', code: '42P01' } }
    expect(await voidIas({ iasId: 'ias-1', reason: 'duplicate' })).toEqual({ ok: false, error: 'Could not re-open the source flag. Please try again.' })
  })

  it('a session read that does not name the signed-in editor is refused before any call (the function refuses an anonymous actor)', async () => {
    sessionActor = { role: 'anonymous' }
    expect(await voidIas({ iasId: 'ias-1', reason: 'duplicate' })).toEqual({ ok: false, error: 'Could not re-open the source flag. Please try again.' })
    expect(rpcCalls).toEqual([])
  })

  it('a failed read of the case answers a fixed retryable message, not "not found"', async () => {
    s.recError = 'connection reset by peer'
    expect(await voidIas({ iasId: 'ias-1', reason: 'duplicate' })).toEqual({ ok: false, error: 'Could not read the IAS record. Please try again.' })
  })
})

// The FIRST void of a live case stays app-side (its writes are unchanged); the biometric rule of R1-B2 applies to it too.
describe('voidIas on a live case', () => {
  it('re-opens the source app-side: an escalated violation goes back to pending, a decided one keeps its decision and loses only the link', async () => {
    s.rec = bio(null)
    s.violations = [{ id: 'v1', ias_id: 'ias-1', status: 'escalated' }, { id: 'v2', ias_id: 'ias-1', status: 'exempt' }]
    expect(await voidIas({ iasId: 'ias-1', reason: 'duplicate' })).toEqual({ ok: true, warning: undefined })
    expect(s.violations).toEqual([{ id: 'v1', ias_id: null, status: 'pending' }, { id: 'v2', ias_id: null, status: 'exempt' }])
    expect(rpcCalls).toEqual([])
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'ias.void', metadata: expect.objectContaining({ reason: 'duplicate', cleanup_error: null }) }))
  })
})

// Failure caught (R2-B1): the reset times out before committing but the link-only write goes through: the violation stays 'escalated' with no link, the retry
// finds rows by ias_id (so finds nothing) and the escalate action refuses a non-pending row: a dead end nothing can repair.
describe('voidIas on a live case whose reset fails', () => {
  it('an escalated violation keeps its link (the unlink never touches an escalated row), so the retry can still find it', async () => {
    s.rec = bio(null)
    s.resetFails = true
    s.violations = [{ id: 'v1', ias_id: 'ias-1', status: 'escalated' }, { id: 'v2', ias_id: 'ias-1', status: 'exempt' }]
    const r = await voidIas({ iasId: 'ias-1', reason: 'duplicate' })
    expect(r).toMatchObject({ ok: true, warning: expect.stringContaining('could not be reopened') })
    expect(s.violations).toEqual([{ id: 'v1', ias_id: 'ias-1', status: 'escalated' }, { id: 'v2', ias_id: null, status: 'exempt' }])
  })
})

describe('reopenVoidedSource', () => {
  it('re-opens the source of a voided case through the function, without touching the case itself', async () => {
    const r = await reopenVoidedSource({ iasId: 'ias-1' })
    expect(r).toEqual({ ok: true, alreadyVoided: true, warning: undefined })
    expect(rpcCalls).toEqual([{ fn: 'retry_ias_void_source_cleanup', args: RETRY_ARGS(null) }])
    expect(writes()).toEqual([])
  })

  // Failure caught: the menu is offered on every voided case; a case with nothing still linked must not toast "Source flag re-opened."
  it('a retry that changed no row answers nothing to re-open (no source, or the flag now belongs to a replacement case)', async () => {
    s.rpcResult = { data: 0, error: null }
    expect(await reopenVoidedSource({ iasId: 'ias-1' })).toEqual({ ok: true, alreadyVoided: true, warning: NOTHING })
  })

  it('a case restored meanwhile (the function answers -1) is refused as not voided', async () => {
    s.rpcResult = { data: -1, error: null }
    expect(await reopenVoidedSource({ iasId: 'ias-1' })).toEqual({ ok: false, error: 'This IAS is not voided.' })
  })

  it('an RBTD case that was re-opened still carries the movement warning', async () => {
    s.rec = { id: 'ias-1', source_type: null, parent_movement_id: 'm1', voided_at: VOIDED }
    const r = await reopenVoidedSource({ iasId: 'ias-1' })
    expect(r).toMatchObject({ ok: true, alreadyVoided: true, warning: expect.stringContaining('guard movement (RBTD)') })
  })

  it('a failed read of the case answers a fixed retryable message, not "not found"', async () => {
    s.recError = 'connection reset by peer'
    expect(await reopenVoidedSource({ iasId: 'ias-1' })).toEqual({ ok: false, error: 'Could not read the IAS record. Please try again.' })
  })

  it('refuses a case that is not voided, with no call at all (an active case keeps its source link)', async () => {
    s.rec = bio(null)
    expect(await reopenVoidedSource({ iasId: 'ias-1' })).toEqual({ ok: false, error: 'This IAS is not voided.' })
    expect(writes()).toEqual([])
    expect(rpcCalls).toEqual([])
  })

  it('answers not found for a missing case', async () => {
    s.rec = null
    expect(await reopenVoidedSource({ iasId: 'nope' })).toEqual({ ok: false, error: 'IAS record not found.' })
    expect(rpcCalls).toEqual([])
  })
})
