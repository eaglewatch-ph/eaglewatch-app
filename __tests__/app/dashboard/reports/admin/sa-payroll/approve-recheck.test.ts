import { describe, it, expect, vi, beforeEach } from 'vitest'

// Every approve path (queue single, queue bulk, detail page) re-checks the Submit
// fingerprint at the decision point and approves only on a `match`.

const cache = vi.hoisted(() => ({ revalidatePath: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: cache.revalidatePath }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
const logAuditEvent = vi.fn(async (..._a: unknown[]) => {})
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => logAuditEvent(...a),
  AUDIT_ACTIONS: { sa_payroll: { bulk_reviewed: 'sa_payroll.bulk_reviewed', nudged: 'y', approve_blocked: 'sa_payroll.approve_blocked' } },
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn() }))

const requireAdminSectionEdit = vi.fn()
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: (...a: unknown[]) => requireAdminSectionEdit(...a),
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdmin: vi.fn(async () => ({ userId: 'user-1' })),
}))

type Own = { ok: true; ids: Set<string> } | { ok: false }
let own: Own = { ok: true, ids: new Set(['emp-1']) }
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: vi.fn(async () => own),
}))

let pendingRows: { id: string; queue_status: string }[] = []
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: vi.fn(async () => pendingRows) }))

let dmcRow: { sa_id: string; review_status: string; submitted_at: string | null } | null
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
    })),
  })),
}))

type Filter = [string, string, unknown]
const adminWrites: { patch: Record<string, unknown>; filters: Filter[]; ids: string[] }[] = []
let returned: string[] | null = null
let ownDmcRows: { id: string }[] = []
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: vi.fn(() => true),
  createAdminClient: vi.fn(() => ({
    from: vi.fn(() => ({
      select: vi.fn(() => ({ in: vi.fn(async () => ({ data: ownDmcRows, error: null })) })),
      update: vi.fn((patch: Record<string, unknown>) => {
        const filters: Filter[] = []
        const b: any = {}
        for (const op of ['eq', 'in', 'is', 'not']) b[op] = (c: string, v: unknown) => { filters.push([op, c, v]); return b }
        b.select = async () => {
          const idF = filters.find((f) => f[1] === 'id')
          const ids = idF ? (Array.isArray(idF[2]) ? (idF[2] as string[]) : [idF[2] as string]) : []
          adminWrites.push({ patch, filters, ids })
          return { data: (returned ?? ids).filter((x) => ids.includes(x)).map((id) => ({ id })), error: null }
        }
        return b
      }),
    })),
  })),
}))

type V = import('@/lib/sa-payroll/approval-check').ApproveVerdict
let verdicts = new Map<string, V>()
const verifyBeforeApprove = vi.fn(async (_a: unknown, ids: string[]) => new Map(ids.map((id) => [id, verdicts.get(id) ?? ({ kind: 'match', fingerprint: `fp-${id}` } as V)])))
vi.mock('@/lib/sa-payroll/approval-check', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/approval-check')>()),
  verifyBeforeApprove: (...a: unknown[]) => verifyBeforeApprove(...(a as [unknown, string[]])),
}))

vi.mock('@/lib/sa-payroll/day-review-gate', () => ({ gateDayReviews: vi.fn(async () => ({ ok: true, rev: 0 })) }))

import { transitionSaPayrollDmc, bulkReviewSaPayrollDmcs, resolveSaPayrollApproveIds } from '@/app/dashboard/reports/admin/sa-payroll/queue-actions'
import { reviewSAPayroll, sendBackSAPayroll } from '@/app/dashboard/reports/admin/sa-payroll/actions'
import { approveBlockedMessage } from '@/lib/sa-payroll/approval-check'

const SUBMITTED = '2026-05-16T00:00:00Z'
const CHANGED: V = { kind: 'changed', storedHours: 86.5, currentHours: 91 }
const CHANGED_MSG = 'Payroll inputs changed after submit (86.5h → 91.0h) — send it back so the SA can re-submit.'

describe('approve re-check on every approve path', () => {
  beforeEach(() => {
    adminWrites.length = 0
    returned = null
    ownDmcRows = []
    verdicts = new Map()
    verifyBeforeApprove.mockClear()
    logAuditEvent.mockClear()
    cache.revalidatePath.mockClear()
    dmcRow = { sa_id: 'emp-2', review_status: 'pending', submitted_at: SUBMITTED }
    own = { ok: true, ids: new Set(['emp-1']) }
    pendingRows = []
    requireAdminSectionEdit.mockReset().mockResolvedValue({ ok: true, access: { userId: 'user-1' } })
  })

  describe('queue single', () => {
    it('match → one write storing approved_fingerprint, guarded on the unchanged source_fingerprint (ABA)', async () => {
      expect(await transitionSaPayrollDmc('dmc-2', 'pending', 'approved')).toEqual({ ok: true })
      expect(adminWrites).toHaveLength(1)
      expect(adminWrites[0].patch.approved_fingerprint).toBe('fp-dmc-2')
      expect(adminWrites[0].filters).toContainEqual(['eq', 'source_fingerprint', 'fp-dmc-2'])
      expect(verifyBeforeApprove).toHaveBeenCalledTimes(1)
      expect(verifyBeforeApprove.mock.calls[0][1]).toEqual(['dmc-2'])
    })
    it('changed → refused with the hours message, no write, audited', async () => {
      verdicts.set('dmc-2', CHANGED)
      expect(await transitionSaPayrollDmc('dmc-2', 'pending', 'approved')).toEqual({ ok: false, error: CHANGED_MSG })
      expect(adminWrites).toHaveLength(0)
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        action: 'sa_payroll.approve_blocked',
        resourceId: 'dmc-2',
        metadata: expect.objectContaining({ verdict: 'changed' }),
      }))
    })
    it('unavailable → refused with the could-not-verify message, no write', async () => {
      verdicts.set('dmc-2', { kind: 'unavailable' })
      expect(await transitionSaPayrollDmc('dmc-2', 'pending', 'approved')).toEqual({ ok: false, error: "Couldn't verify this DMC's inputs — try again." })
      expect(adminWrites).toHaveLength(0)
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ verdict: 'unavailable' }) }))
    })
    it('legacy → refused with the send-back message, no write', async () => {
      verdicts.set('dmc-2', { kind: 'legacy' })
      const r = await transitionSaPayrollDmc('dmc-2', 'pending', 'approved')
      expect(r).toEqual({ ok: false, error: approveBlockedMessage({ kind: 'legacy' }) })
      expect(r).toMatchObject({ error: expect.stringMatching(/before change-checking existed/) })
      expect(adminWrites).toHaveLength(0)
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ verdict: 'legacy' }) }))
    })
    it('deny and send back never run the re-check and clear approved_fingerprint', async () => {
      expect(await transitionSaPayrollDmc('dmc-2', 'pending', 'denied', 'because')).toEqual({ ok: true })
      expect(await transitionSaPayrollDmc('dmc-2', 'pending', 'draft')).toEqual({ ok: true })
      expect(verifyBeforeApprove).not.toHaveBeenCalled()
      expect(adminWrites).toHaveLength(2)
      for (const w of adminWrites) {
        expect(w.patch.approved_fingerprint).toBeNull()
        expect(w.filters.some((f) => f[1] === 'source_fingerprint')).toBe(false)
      }
    })
  })

  describe('queue bulk', () => {
    const sel = { mode: 'ids', ids: ['d1', 'd2', 'd3'] } as never
    beforeEach(() => { pendingRows = ['d1', 'd2', 'd3'].map((id) => ({ id, queue_status: 'pending' })) })

    it('approves only the matching rows, one guarded write each; reports the changed one as skipped', async () => {
      verdicts.set('d2', CHANGED)
      const r = await bulkReviewSaPayrollDmcs(sel, 'approved')
      expect(r).toMatchObject({ ok: true, applied: 2 })
      expect((r as { skipped: unknown[] }).skipped).toContainEqual({ id: 'd2', reason: 'Inputs changed after submit — send it back' })
      expect(adminWrites.map((w) => w.ids).sort()).toEqual([['d1'], ['d3']])
      for (const w of adminWrites) {
        const id = w.ids[0]
        expect(w.patch.approved_fingerprint).toBe(`fp-${id}`)
        expect(w.filters).toContainEqual(['eq', 'source_fingerprint', `fp-${id}`])
        expect(w.filters).toContainEqual(['eq', 'review_status', 'pending'])
      }
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        action: 'sa_payroll.approve_blocked', resourceId: 'd2', metadata: expect.objectContaining({ verdict: 'changed', source: 'bulk' }),
      }))
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        action: 'sa_payroll.bulk_reviewed', metadata: expect.objectContaining({ applied: 2, blocked: 1, blockedChanged: 1 }),
      }))
    })
    it('audit metadata: blocked counts every refused row, blockedChanged only the changed ones', async () => {
      verdicts.set('d1', CHANGED)
      verdicts.set('d2', { kind: 'legacy' })
      verdicts.set('d3', { kind: 'unavailable' })
      await bulkReviewSaPayrollDmcs(sel, 'approved')
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        action: 'sa_payroll.bulk_reviewed', metadata: expect.objectContaining({ applied: 0, blocked: 3, blockedChanged: 1 }),
      }))
    })
    it('a row that goes stale between check and write is reported, not counted', async () => {
      returned = ['d1']
      const r = await bulkReviewSaPayrollDmcs(sel, 'approved')
      expect(r).toMatchObject({ ok: true, applied: 1 })
      expect((r as { skipped: { id: string }[] }).skipped.map((s) => s.id).sort()).toEqual(['d2', 'd3'])
    })
    it('every row blocked → nothing written, all reported', async () => {
      for (const id of ['d1', 'd2', 'd3']) verdicts.set(id, { kind: 'unavailable' })
      const r = await bulkReviewSaPayrollDmcs(sel, 'approved')
      expect(r).toMatchObject({ ok: true, applied: 0 })
      expect((r as { skipped: unknown[] }).skipped).toHaveLength(3)
      expect(adminWrites).toHaveLength(0)
    })
    it('bulk deny never runs the re-check; the chunked write clears approved_fingerprint', async () => {
      const r = await bulkReviewSaPayrollDmcs(sel, 'denied', 'no')
      expect(r).toMatchObject({ ok: true, applied: 3 })
      expect(verifyBeforeApprove).not.toHaveBeenCalled()
      expect(adminWrites).toHaveLength(1)
      expect(adminWrites[0].ids).toEqual(['d1', 'd2', 'd3'])
      expect(adminWrites[0].patch.approved_fingerprint).toBeNull()
    })
  })

  describe('chunked bulk approve (<= 60 per call)', () => {
    const idsOf = (n: number) => Array.from({ length: n }, (_, i) => `d${i + 1}`)
    const pend = (ids: string[]) => ids.map((id) => ({ id, queue_status: 'pending' }))
    const ROWS_ERR = (n: number) => `Too many rows (${n}). Refine the filter to ≤ 60.`

    it('resolve returns the pending ids minus the admin\'s own, writes nothing, spends no rate token', async () => {
      pendingRows = pend(['d1', 'd2', 'd3'])
      ownDmcRows = [{ id: 'd2' }]
      const r = await resolveSaPayrollApproveIds({ mode: 'ids', ids: ['d1', 'd2', 'd3', 'd4'] } as never)
      expect(r).toMatchObject({ ok: true, ids: ['d1', 'd3'] })
      const skipped = (r as { skipped: { id: string }[] }).skipped.map((s) => s.id).sort()
      expect(skipped).toEqual(['d2', 'd4'])
      expect(adminWrites).toHaveLength(0)
      expect(verifyBeforeApprove).not.toHaveBeenCalled()
      expect(logAuditEvent).not.toHaveBeenCalled()
    })
    it('resolve works for a filter selection and is not capped (the client batches it)', async () => {
      pendingRows = pend(idsOf(130))
      const r = await resolveSaPayrollApproveIds({ mode: 'filter', filter: {}, excludedIds: ['d1'] } as never)
      expect(r).toMatchObject({ ok: true })
      expect((r as { ids: string[] }).ids).toHaveLength(129)
    })
    it('resolve refuses a non-admin and a failed own-record lookup (fail closed)', async () => {
      requireAdminSectionEdit.mockResolvedValueOnce({ ok: false, error: 'Only admins can review SA payroll.' })
      expect(await resolveSaPayrollApproveIds({ mode: 'ids', ids: ['d1'] } as never)).toEqual({ ok: false, error: 'Only admins can review SA payroll.' })
      own = { ok: false }
      expect(await resolveSaPayrollApproveIds({ mode: 'ids', ids: ['d1'] } as never)).toMatchObject({ ok: false })
    })

    it('approve over 60 is refused BEFORE verifyBeforeApprove, nothing written or audited', async () => {
      pendingRows = pend(idsOf(61))
      const r = await bulkReviewSaPayrollDmcs({ mode: 'ids', ids: idsOf(61) } as never, 'approved')
      expect(r).toEqual({ ok: false, error: ROWS_ERR(61) })
      expect(verifyBeforeApprove).not.toHaveBeenCalled()
      expect(adminWrites).toHaveLength(0)
      expect(logAuditEvent).not.toHaveBeenCalled()
    })
    it("the cap also binds the resolved set of an 'all matching' (filter) selection — fail closed", async () => {
      pendingRows = pend(idsOf(61))
      const r = await bulkReviewSaPayrollDmcs({ mode: 'filter', filter: {}, excludedIds: [] } as never, 'approved')
      expect(r).toEqual({ ok: false, error: ROWS_ERR(61) })
      expect(verifyBeforeApprove).not.toHaveBeenCalled()
      expect(adminWrites).toHaveLength(0)
    })
    it('exactly 60 is approved', async () => {
      pendingRows = pend(idsOf(60))
      const r = await bulkReviewSaPayrollDmcs({ mode: 'ids', ids: idsOf(60) } as never, 'approved')
      expect(r).toMatchObject({ ok: true, applied: 60 })
      expect(adminWrites).toHaveLength(60)
    })
    it('deny is not capped: one call, chunked writes', async () => {
      pendingRows = pend(idsOf(61))
      const r = await bulkReviewSaPayrollDmcs({ mode: 'ids', ids: idsOf(61) } as never, 'denied', 'no')
      expect(r).toMatchObject({ ok: true, applied: 61 })
      expect(verifyBeforeApprove).not.toHaveBeenCalled()
    })

    it('each batch call writes ONE bulk_reviewed audit carrying { batchIndex, batchCount, runId }', async () => {
      pendingRows = pend(['d1', 'd2'])
      await bulkReviewSaPayrollDmcs({ mode: 'ids', ids: ['d1', 'd2'] } as never, 'approved', undefined, { batchIndex: 1, batchCount: 3, runId: 'run-abc' })
      const audits = logAuditEvent.mock.calls.filter((c) => (c[0] as { action: string }).action === 'sa_payroll.bulk_reviewed')
      expect(audits).toHaveLength(1)
      expect(audits[0][0]).toMatchObject({ metadata: { applied: 2, batchIndex: 1, batchCount: 3, runId: 'run-abc' } })
    })
    it('a filter-mode run\'s batch audits carry selectionMode (sanitised: anything else drops the whole run block)', async () => {
      pendingRows = pend(['d1'])
      await bulkReviewSaPayrollDmcs({ mode: 'ids', ids: ['d1'] } as never, 'approved', undefined, { batchIndex: 0, batchCount: 2, runId: 'r1', selectionMode: 'filter' })
      const audits = () => logAuditEvent.mock.calls.map((c) => c[0] as { action: string; metadata: Record<string, unknown> }).filter((a) => a.action === 'sa_payroll.bulk_reviewed')
      expect(audits()[0].metadata).toMatchObject({ mode: 'ids', selectionMode: 'filter', batchIndex: 0, batchCount: 2, runId: 'r1' })
      logAuditEvent.mockClear()
      await bulkReviewSaPayrollDmcs({ mode: 'ids', ids: ['d1'] } as never, 'approved', undefined, { batchIndex: 0, batchCount: 2, runId: 'r1', selectionMode: 'everything' } as never)
      expect(audits()[0].metadata).not.toHaveProperty('selectionMode')
      expect(audits()[0].metadata).not.toHaveProperty('runId')
    })
    it('malformed run metadata is dropped, never written to the audit log', async () => {
      pendingRows = pend(['d1'])
      await bulkReviewSaPayrollDmcs({ mode: 'ids', ids: ['d1'] } as never, 'approved', undefined, { batchIndex: -1, batchCount: 'x', runId: { a: 1 } } as never)
      const audit = logAuditEvent.mock.calls.map((c) => c[0] as { action: string; metadata: Record<string, unknown> }).find((a) => a.action === 'sa_payroll.bulk_reviewed')!
      expect(audit.metadata).not.toHaveProperty('batchIndex')
      expect(audit.metadata).not.toHaveProperty('batchCount')
      expect(audit.metadata).not.toHaveProperty('runId')
    })

    it('the approve gate loop is bounded (<= 10 concurrent gateApproval audit writes), not 60 at once', async () => {
      pendingRows = pend(idsOf(60))
      for (const id of idsOf(60)) verdicts.set(id, { kind: 'unavailable' })
      let inFlight = 0
      let peak = 0
      logAuditEvent.mockImplementation(async () => {
        inFlight++
        peak = Math.max(peak, inFlight)
        await new Promise((r) => setTimeout(r, 1))
        inFlight--
      })
      try {
        const r = await bulkReviewSaPayrollDmcs({ mode: 'ids', ids: idsOf(60) } as never, 'approved')
        expect(r).toMatchObject({ ok: true, applied: 0 })
      } finally {
        logAuditEvent.mockImplementation(async () => {})
      }
      expect(peak).toBeGreaterThan(1)
      expect(peak).toBeLessThanOrEqual(10)
    })
  })

  describe('detail page', () => {
    it('approve + changed → error with the hours message, no write, audited', async () => {
      verdicts.set('dmc-2', CHANGED)
      expect(await reviewSAPayroll('dmc-2', 'approved')).toEqual({ error: approveBlockedMessage(CHANGED as never) })
      expect(adminWrites).toHaveLength(0)
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        action: 'sa_payroll.approve_blocked', resourceId: 'dmc-2', metadata: expect.objectContaining({ verdict: 'changed', source: 'detail' }),
      }))
    })
    it('approve + match → write with approved_fingerprint and the source_fingerprint guard', async () => {
      expect(await reviewSAPayroll('dmc-2', 'approved')).toEqual({})
      expect(adminWrites).toHaveLength(1)
      expect(adminWrites[0].patch.approved_fingerprint).toBe('fp-dmc-2')
      expect(adminWrites[0].filters).toContainEqual(['eq', 'source_fingerprint', 'fp-dmc-2'])
    })
    it('deny never runs the re-check and clears approved_fingerprint', async () => {
      expect(await reviewSAPayroll('dmc-2', 'denied', 'no')).toEqual({})
      expect(verifyBeforeApprove).not.toHaveBeenCalled()
      expect(adminWrites[0].patch.approved_fingerprint).toBeNull()
      expect(adminWrites[0].filters.some((f) => f[1] === 'source_fingerprint')).toBe(false)
    })
    it('send back clears approved_fingerprint', async () => {
      expect(await sendBackSAPayroll('dmc-2', 'fix')).toEqual({})
      expect(adminWrites[0].patch.approved_fingerprint).toBeNull()
    })
  })
})
