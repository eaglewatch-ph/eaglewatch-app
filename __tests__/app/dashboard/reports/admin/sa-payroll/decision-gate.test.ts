import { describe, it, expect, vi, beforeEach } from 'vitest'

const cache = vi.hoisted(() => ({ revalidatePath: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: cache.revalidatePath }))
const redirect = vi.fn()
vi.mock('next/navigation', () => ({ redirect: (...a: unknown[]) => redirect(...a) }))
const logAuditEvent = vi.fn(async (..._a: unknown[]) => {})
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: (...a: unknown[]) => logAuditEvent(...a), AUDIT_ACTIONS: { sa_payroll: { bulk_reviewed: 'x', nudged: 'y', approve_blocked: 'z' } } }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn() }))

const requireAdminSectionEdit = vi.fn()
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: (...a: unknown[]) => requireAdminSectionEdit(...a),
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdmin: vi.fn(async () => ({ userId: 'user-1' })),
}))

// The caller's own employee records (primary + aliases), read with the service role.
type Own = { ok: true; ids: Set<string> } | { ok: false }
let own: Own = { ok: true, ids: new Set(['emp-1']) }
const loadOwnEmployeeIds = vi.fn(async (..._a: unknown[]) => own)
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: (...a: unknown[]) => loadOwnEmployeeIds(...a),
}))

// Bulk resolution reads the queue view through fetchAllRows.
let pendingRows: { id: string; queue_status: string }[] = []
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: vi.fn(async () => pendingRows) }))

// The approve re-check is covered by approve-recheck.test.ts; here it always matches
// so these tests keep testing the decision gates. A FULL module mock so the
// file's global fetchAllRows mock never reaches a real selectAllInChunks.
vi.mock('@/lib/sa-payroll/approval-check', () => ({
  verifyBeforeApprove: vi.fn(async (_admin: unknown, ids: string[]) =>
    new Map(ids.map((id) => [id, { kind: 'match', fingerprint: `fp-${id}` }]))),
  gateApproval: vi.fn(async (verdicts: Map<string, { kind: string; fingerprint?: string }>, id: string) => {
    const v = verdicts.get(id)
    return v?.kind === 'match' ? { ok: true, fingerprint: v.fingerprint } : { ok: false, message: 'blocked', skipReason: 'blocked' }
  }),
}))

// Session client: reads only. Any session UPDATE is a test failure.
let dmcRow: { sa_id: string; review_status: string; submitted_at: string | null } | null
let deleteCalls = 0
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: vi.fn((table: string) => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          maybeSingle: vi.fn(async () => ({ data: dmcRow })),
          single: vi.fn(async () => ({ data: table === 'profiles' ? { roles: ['admin'] } : dmcRow })),
        })),
        in: vi.fn(() => ({})),
      })),
      update: vi.fn(() => { throw new Error('decisions must not write with the session client') }),
      delete: vi.fn(() => ({ eq: vi.fn(async () => { deleteCalls++; return { error: null } }) })),
    })),
  })),
}))

// Service-role client: records writes (every filter) and answers the own-DMC read.
type Filter = [string, string, unknown]
const adminWrites: { patch: Record<string, unknown>; filters: Filter[]; ids: string[] }[] = []
let returned: string[] | null = null
let writeError: { message: string } | null = null
let ownDmcResult: { data: { id: string }[] | null; error: { message: string } | null } = { data: [], error: null }
const ownDmcIn = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: vi.fn(() => true),
  createAdminClient: vi.fn(() => ({
    from: vi.fn(() => ({
      select: vi.fn(() => ({ in: vi.fn(async (col: string, ids: string[]) => { ownDmcIn(col, ids); return ownDmcResult }) })),
      update: vi.fn((patch: Record<string, unknown>) => {
        const filters: Filter[] = []
        const b: any = {}
        for (const op of ['eq', 'in', 'is', 'not']) b[op] = (c: string, v: unknown) => { filters.push([op, c, v]); return b }
        b.select = async () => {
          const idF = filters.find((f) => f[1] === 'id')
          const ids = idF ? (Array.isArray(idF[2]) ? (idF[2] as string[]) : [idF[2] as string]) : []
          adminWrites.push({ patch, filters, ids })
          if (writeError) return { data: null, error: writeError }
          return { data: (returned ?? ids).filter((x) => ids.includes(x)).map((id) => ({ id })), error: null }
        }
        return b
      }),
    })),
  })),
}))

vi.mock('@/lib/sa-payroll/day-review-gate', () => ({ gateDayReviews: vi.fn(async () => ({ ok: true, rev: 0 })) }))

import { transitionSaPayrollDmc, bulkReviewSaPayrollDmcs, resolveSaPayrollApproveIds } from '@/app/dashboard/reports/admin/sa-payroll/queue-actions'
import { reviewSAPayroll, sendBackSAPayroll, deleteSAPayroll } from '@/app/dashboard/reports/admin/sa-payroll/actions'
import { analyzeFile } from '@/__tests__/helpers/action-calls'

const NOT_ADMIN = { ok: false, error: 'Only admins can review SA payroll.' }
const SUBMITTED = '2026-05-16T00:00:00Z'
const LOOKUP_ERR = /Could not confirm/

describe('SA payroll decisions', () => {
  beforeEach(() => {
    adminWrites.length = 0
    returned = null
    writeError = null
    deleteCalls = 0
    ownDmcIn.mockClear()
    logAuditEvent.mockClear()
    loadOwnEmployeeIds.mockClear()
    redirect.mockClear()
    cache.revalidatePath.mockClear()
    dmcRow = { sa_id: 'emp-2', review_status: 'pending', submitted_at: SUBMITTED }
    own = { ok: true, ids: new Set(['emp-1']) }
    ownDmcResult = { data: [], error: null }
    pendingRows = []
    requireAdminSectionEdit.mockReset().mockResolvedValue({ ok: true, access: { userId: 'user-1' } })
  })

  describe('queue single transition', () => {
    it('refuses a non-admin (an SA carrying the supervisor role)', async () => {
      requireAdminSectionEdit.mockResolvedValue(NOT_ADMIN)
      expect(await transitionSaPayrollDmc('dmc-2', 'pending', 'approved')).toEqual(NOT_ADMIN)
      expect(adminWrites).toHaveLength(0)
    })
    it("refuses an admin's own DMC", async () => {
      dmcRow = { sa_id: 'emp-1', review_status: 'pending', submitted_at: SUBMITTED }
      const r = await transitionSaPayrollDmc('dmc-1', 'pending', 'approved')
      expect(r.ok).toBe(false)
      expect(adminWrites).toHaveLength(0)
    })
    it('refuses BOTH DMCs of an admin with a primary and an alias employee record', async () => {
      own = { ok: true, ids: new Set(['emp-1', 'emp-9']) }
      for (const sa of ['emp-1', 'emp-9']) {
        dmcRow = { sa_id: sa, review_status: 'pending', submitted_at: SUBMITTED }
        expect((await transitionSaPayrollDmc('dmc-x', 'pending', 'approved')).ok).toBe(false)
      }
      expect(adminWrites).toHaveLength(0)
    })
    it('fails closed when the own-record lookup errors', async () => {
      own = { ok: false }
      for (const to of ['approved', 'denied', 'draft'] as const) {
        const r = await transitionSaPayrollDmc('dmc-2', 'pending', to, 'because')
        expect(r).toMatchObject({ ok: false, error: expect.stringMatching(LOOKUP_ERR) })
      }
      expect(adminWrites).toHaveLength(0)
    })
    it("writes someone else's decision with the service role, compare-and-set on the read state", async () => {
      expect(await transitionSaPayrollDmc('dmc-2', 'pending', 'approved')).toEqual({ ok: true })
      expect(adminWrites).toHaveLength(1)
      expect(adminWrites[0].patch).toEqual({
        review_status: 'approved', reviewer_id: 'user-1', reviewed_at: expect.any(String), reviewer_notes: null, approved_fingerprint: 'fp-dmc-2',
      })
      expect(adminWrites[0].filters).toContainEqual(['eq', 'id', 'dmc-2'])
      expect(adminWrites[0].filters).toContainEqual(['eq', 'review_status', 'pending'])
      expect(adminWrites[0].filters.some((f) => f[0] === 'not' && f[1] === 'submitted_at')).toBe(true)
    })
    it('a stale client-supplied `from` is refused with no write', async () => {
      // The row was already approved; the client still thinks it is pending.
      dmcRow = { sa_id: 'emp-2', review_status: 'approved', submitted_at: SUBMITTED }
      const r = await transitionSaPayrollDmc('dmc-2', 'pending', 'denied', 'x')
      expect(r).toEqual({ ok: false, error: 'Changed before it could be decided — reload.' })
      expect(adminWrites).toHaveLength(0)
    })
    it("a 'draft' from that is really a submitted pending row is refused", async () => {
      const r = await transitionSaPayrollDmc('dmc-2', 'draft', 'approved')
      expect(r.ok).toBe(false)
      expect(adminWrites).toHaveLength(0)
    })
    it('a never-submitted draft cannot be approved, but can be sent back', async () => {
      dmcRow = { sa_id: 'emp-2', review_status: 'pending', submitted_at: null }
      expect((await transitionSaPayrollDmc('dmc-2', 'draft', 'approved')).ok).toBe(false)
      expect(adminWrites).toHaveLength(0)
    })
    it('a write over a never-submitted row asserts submitted_at IS NULL', async () => {
      dmcRow = { sa_id: 'emp-2', review_status: 'denied', submitted_at: null }
      expect((await transitionSaPayrollDmc('dmc-2', 'denied', 'draft')).ok).toBe(true)
      expect(adminWrites[0].patch).toEqual(expect.objectContaining({ submitted_at: null, total_mcdo_hours: 0, total_operation_hours: 0, total_admin_hours: 0 }))
      expect(adminWrites[0].filters).toContainEqual(['is', 'submitted_at', null])
    })
    it('reports a 0-row approve write as the approve-race copy', async () => {
      returned = []
      const r = await transitionSaPayrollDmc('dmc-2', 'pending', 'approved')
      expect(r).toEqual({ ok: false, error: 'Payroll changed while you were approving — reload and check again' })
    })
    it('never leaks the raw database error', async () => {
      writeError = { message: 'permission denied for table sa_payroll_dmcs' }
      const r = await transitionSaPayrollDmc('dmc-2', 'pending', 'approved')
      expect(r.ok).toBe(false)
      expect(JSON.stringify(r)).not.toMatch(/permission denied/)
    })
  })

  describe('queue bulk', () => {
    const sel = { mode: 'ids', ids: ['dmc-1', 'dmc-2', 'dmc-3'] } as never

    it('refuses a non-admin', async () => {
      requireAdminSectionEdit.mockResolvedValue(NOT_ADMIN)
      const r = await bulkReviewSaPayrollDmcs(sel, 'approved')
      expect(r).toEqual({ ok: false, error: 'Only admins can review SA payroll.' })
      expect(adminWrites).toHaveLength(0)
    })
    it("skips the admin's own row and decides the rest", async () => {
      pendingRows = ['dmc-1', 'dmc-2', 'dmc-3'].map((id) => ({ id, queue_status: 'pending' }))
      ownDmcResult = { data: [{ id: 'dmc-1' }], error: null }
      const r = await bulkReviewSaPayrollDmcs(sel, 'approved')
      // Approve writes one guarded UPDATE per DMC; the own row is never written.
      expect(adminWrites.map((w) => w.ids)).toEqual([['dmc-2'], ['dmc-3']])
      expect(ownDmcIn).toHaveBeenCalledWith('sa_id', ['emp-1'])
      expect(r).toMatchObject({ ok: true, applied: 2 })
      expect((r as { skipped: { id: string }[] }).skipped.map((s) => s.id)).toContain('dmc-1')
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ skippedOwn: 1 }) }))
    })
    it('skips the DMCs of EVERY own record (primary + alias)', async () => {
      own = { ok: true, ids: new Set(['emp-1', 'emp-9']) }
      pendingRows = ['dmc-1', 'dmc-2', 'dmc-3'].map((id) => ({ id, queue_status: 'pending' }))
      ownDmcResult = { data: [{ id: 'dmc-1' }, { id: 'dmc-3' }], error: null }
      await bulkReviewSaPayrollDmcs(sel, 'approved')
      expect(ownDmcIn).toHaveBeenCalledWith('sa_id', ['emp-1', 'emp-9'])
      expect(adminWrites.map((w) => w.ids)).toEqual([['dmc-2']])
    })
    it('refuses the whole bulk when the own-DMC lookup fails', async () => {
      pendingRows = ['dmc-1', 'dmc-2'].map((id) => ({ id, queue_status: 'pending' }))
      ownDmcResult = { data: null, error: { message: 'timeout' } }
      const r = await bulkReviewSaPayrollDmcs(sel, 'approved')
      expect(r.ok).toBe(false)
      expect(adminWrites).toHaveLength(0)
    })
    it('refuses the whole bulk when the own-record lookup fails', async () => {
      own = { ok: false }
      pendingRows = ['dmc-1', 'dmc-2'].map((id) => ({ id, queue_status: 'pending' }))
      const r = await bulkReviewSaPayrollDmcs(sel, 'approved')
      expect(r).toMatchObject({ ok: false, error: expect.stringMatching(LOOKUP_ERR) })
      expect(adminWrites).toHaveLength(0)
    })
    it('counts only rows actually updated', async () => {
      pendingRows = ['dmc-2', 'dmc-3'].map((id) => ({ id, queue_status: 'pending' }))
      returned = ['dmc-2'] // dmc-3 changed state before the write
      const r = await bulkReviewSaPayrollDmcs(sel, 'approved')
      expect(r).toMatchObject({ ok: true, applied: 1 })
      expect((r as { skipped: { id: string; reason: string }[] }).skipped).toContainEqual({ id: 'dmc-3', reason: 'Payroll changed while you were approving — reload and check again' })
    })
    it('never leaks the raw database error per row', async () => {
      pendingRows = ['dmc-2'].map((id) => ({ id, queue_status: 'pending' }))
      writeError = { message: 'permission denied for table sa_payroll_dmcs' }
      const r = await bulkReviewSaPayrollDmcs(sel, 'approved')
      expect(JSON.stringify(r)).not.toMatch(/permission denied/)
    })
  })

  describe('resolveSaPayrollApproveIds (read-only, same gate as the decision)', () => {
    it('refuses a non-admin and never reads or writes', async () => {
      requireAdminSectionEdit.mockResolvedValue(NOT_ADMIN)
      pendingRows = [{ id: 'dmc-1', queue_status: 'pending' }]
      expect(await resolveSaPayrollApproveIds({ mode: 'ids', ids: ['dmc-1'] } as never)).toEqual(NOT_ADMIN)
      expect(ownDmcIn).not.toHaveBeenCalled()
      expect(adminWrites).toHaveLength(0)
    })
    it('refuses when the own-record lookup fails (fail closed)', async () => {
      own = { ok: false }
      const r = await resolveSaPayrollApproveIds({ mode: 'ids', ids: ['dmc-1'] } as never)
      expect(r).toMatchObject({ ok: false, error: expect.stringMatching(LOOKUP_ERR) })
    })
    it('refuses when the own-DMC lookup fails — an unknown own set never reaches the client as approvable', async () => {
      pendingRows = [{ id: 'dmc-1', queue_status: 'pending' }]
      ownDmcResult = { data: null, error: { message: 'timeout' } }
      expect((await resolveSaPayrollApproveIds({ mode: 'ids', ids: ['dmc-1'] } as never)).ok).toBe(false)
    })
    it("excludes the admin's own row and writes nothing", async () => {
      pendingRows = ['dmc-1', 'dmc-2'].map((id) => ({ id, queue_status: 'pending' }))
      ownDmcResult = { data: [{ id: 'dmc-1' }], error: null }
      const r = await resolveSaPayrollApproveIds({ mode: 'ids', ids: ['dmc-1', 'dmc-2'] } as never)
      expect(r).toMatchObject({ ok: true, ids: ['dmc-2'] })
      expect(adminWrites).toHaveLength(0)
    })
  })

  describe('single render per click (SaPayrollClient router.refresh()es on ok)', () => {
    it('a successful single transition does not revalidatePath', async () => {
      for (const to of ['approved', 'denied', 'draft'] as const) {
        dmcRow = { sa_id: 'emp-2', review_status: 'pending', submitted_at: SUBMITTED }
        expect(await transitionSaPayrollDmc('dmc-2', 'pending', to, 'because')).toEqual({ ok: true })
      }
      expect(cache.revalidatePath).not.toHaveBeenCalled()
    })
    it('a successful bulk review does not revalidatePath', async () => {
      pendingRows = ['dmc-2', 'dmc-3'].map((id) => ({ id, queue_status: 'pending' }))
      const r = await bulkReviewSaPayrollDmcs({ mode: 'ids', ids: ['dmc-2', 'dmc-3'] } as never, 'approved')
      expect(r).toMatchObject({ ok: true, applied: 2 })
      expect(cache.revalidatePath).not.toHaveBeenCalled()
    })
    it('structural: neither decision action can reach revalidatePath (any branch)', () => {
      const file = analyzeFile('app/dashboard/reports/admin/sa-payroll/queue-actions.ts')
      for (const a of ['transitionSaPayrollDmc', 'bulkReviewSaPayrollDmcs', 'resolveSaPayrollApproveIds']) {
        expect(file.reaches(a, 'revalidatePath'), a).toBe(false)
      }
    })
  })

  describe('detail page', () => {
    it('approve: refuses a non-admin', async () => {
      requireAdminSectionEdit.mockResolvedValue(NOT_ADMIN)
      expect((await reviewSAPayroll('dmc-2', 'approved')).error).toBe('Only admins can review SA payroll.')
      expect(adminWrites).toHaveLength(0)
    })
    it("approve: refuses the admin's own DMC", async () => {
      dmcRow = { sa_id: 'emp-1', review_status: 'pending', submitted_at: SUBMITTED }
      expect((await reviewSAPayroll('dmc-1', 'approved')).error).toMatch(/own payroll/)
      expect(adminWrites).toHaveLength(0)
    })
    it('approve + send back: refuse the alias-record DMC too', async () => {
      own = { ok: true, ids: new Set(['emp-1', 'emp-9']) }
      dmcRow = { sa_id: 'emp-9', review_status: 'pending', submitted_at: SUBMITTED }
      expect((await reviewSAPayroll('dmc-9', 'approved')).error).toMatch(/own payroll/)
      expect((await sendBackSAPayroll('dmc-9', 'fix')).error).toMatch(/own payroll/)
      expect(adminWrites).toHaveLength(0)
    })
    it('approve + send back: fail closed when the own-record lookup errors', async () => {
      own = { ok: false }
      expect((await reviewSAPayroll('dmc-2', 'approved')).error).toMatch(LOOKUP_ERR)
      expect((await sendBackSAPayroll('dmc-2', 'fix')).error).toMatch(LOOKUP_ERR)
      expect(adminWrites).toHaveLength(0)
    })
    it("approve: writes someone else's with the service role, compare-and-set", async () => {
      expect(await reviewSAPayroll('dmc-2', 'approved')).toEqual({})
      expect(adminWrites[0].patch).toEqual({
        review_status: 'approved', reviewer_id: 'user-1', reviewed_at: expect.any(String), reviewer_notes: null, approved_fingerprint: 'fp-dmc-2',
      })
      expect(adminWrites[0].ids).toEqual(['dmc-2'])
      expect(adminWrites[0].filters).toContainEqual(['eq', 'review_status', 'pending'])
    })
    it('approve/deny: refuses a never-submitted draft', async () => {
      dmcRow = { sa_id: 'emp-2', review_status: 'pending', submitted_at: null }
      expect((await reviewSAPayroll('dmc-2', 'approved')).error).toMatch(/not submitted/)
      expect((await reviewSAPayroll('dmc-2', 'denied', 'no')).error).toMatch(/not submitted/)
      expect(adminWrites).toHaveLength(0)
    })
    it('send back: a never-submitted draft is still allowed', async () => {
      dmcRow = { sa_id: 'emp-2', review_status: 'pending', submitted_at: null }
      expect(await sendBackSAPayroll('dmc-2', 'fix')).toEqual({})
      expect(adminWrites[0].filters).toContainEqual(['is', 'submitted_at', null])
    })
    it('a 0-row write: approve reports the approve-race copy, send back keeps changed-before-decided', async () => {
      returned = []
      expect(await reviewSAPayroll('dmc-2', 'approved')).toEqual({ error: 'Payroll changed while you were approving — reload and check again' })
      expect(await sendBackSAPayroll('dmc-2', 'fix')).toEqual({ error: 'Changed before it could be decided — reload.' })
    })
    it('never leaks the raw database error', async () => {
      writeError = { message: 'permission denied for table sa_payroll_dmcs' }
      expect(JSON.stringify(await reviewSAPayroll('dmc-2', 'approved'))).not.toMatch(/permission denied/)
      expect(JSON.stringify(await sendBackSAPayroll('dmc-2', 'fix'))).not.toMatch(/permission denied/)
    })
    it('send back: refuses a non-admin', async () => {
      requireAdminSectionEdit.mockResolvedValue(NOT_ADMIN)
      expect((await sendBackSAPayroll('dmc-2', 'fix')).error).toBe('Only admins can review SA payroll.')
      expect(adminWrites).toHaveLength(0)
    })
    it("send back: refuses the admin's own DMC", async () => {
      dmcRow = { sa_id: 'emp-1', review_status: 'pending', submitted_at: SUBMITTED }
      expect((await sendBackSAPayroll('dmc-1', 'fix')).error).toMatch(/own payroll/)
      expect(adminWrites).toHaveLength(0)
    })
    it("send back: writes someone else's with the service role", async () => {
      expect(await sendBackSAPayroll('dmc-2', 'fix')).toEqual({})
      expect(adminWrites[0].patch).toEqual(expect.objectContaining({ review_status: 'pending', submitted_at: null }))
      // Back to draft: the stored submit-computed totals are reset too (columns are NOT NULL DEFAULT 0).
      expect(adminWrites[0].patch).toEqual(expect.objectContaining({ total_mcdo_hours: 0, total_operation_hours: 0, total_admin_hours: 0 }))
      expect(adminWrites[0].ids).toEqual(['dmc-2'])
    })
  })

  describe('delete', () => {
    it("refuses deleting the admin's own DMC", async () => {
      dmcRow = { sa_id: 'emp-1', review_status: 'pending', submitted_at: SUBMITTED }
      expect((await deleteSAPayroll('dmc-1')).error).toMatch(/own payroll/)
      expect(deleteCalls).toBe(0)
    })
    it('fails closed when the own-record lookup errors', async () => {
      own = { ok: false }
      expect((await deleteSAPayroll('dmc-2')).error).toMatch(LOOKUP_ERR)
      expect(deleteCalls).toBe(0)
    })
    it("deletes someone else's", async () => {
      await deleteSAPayroll('dmc-2')
      expect(deleteCalls).toBe(1)
      expect(redirect).toHaveBeenCalled()
    })
  })
})
