import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { LedgerSummary } from '@/lib/sa-payroll/duty-ledger'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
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
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: vi.fn(async () => ({ userId: 'user-1' })) }))
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: vi.fn(async () => ({ ok: true, ids: new Set(['emp-1']) })),
}))
let pendingRows: { id: string; queue_status: string }[] = []
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: vi.fn(async () => pendingRows) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({ maybeSingle: vi.fn(async () => ({ data: { sa_id: 'emp-2', review_status: 'pending', submitted_at: '2026-05-04T00:00:00Z' } })) })),
        in: vi.fn(() => ({})),
      })),
      update: vi.fn(() => { throw new Error('decisions must not write with the session client') }),
    })),
  })),
}))
type Filter = [string, string, unknown]
const adminWrites: { patch: Record<string, unknown>; filters: Filter[]; ids: string[] }[] = []
// Stateful rev per DMC: the CAS UPDATE below only "matches" when its day_review_rev filter equals the CURRENT rev (so a rev that moved after the gate read gives 0 rows).
let revs: Record<string, number> = {}
const revOf = (id: string) => revs[id] ?? 0
// Runs inside loadDayReviewSnapshot right AFTER it captured { rev, reviews } - i.e. between the day check and the UPDATE (the interleaving point).
let afterSnapshot: ((dmcId: string) => void) | null = null
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: vi.fn(() => true),
  createAdminClient: vi.fn(() => ({
    from: vi.fn(() => ({
      select: vi.fn(() => ({ in: vi.fn(async () => ({ data: [], error: null })) })),
      update: vi.fn((patch: Record<string, unknown>) => {
        const filters: Filter[] = []
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const b: any = {}
        for (const op of ['eq', 'in', 'is', 'not']) b[op] = (c: string, v: unknown) => { filters.push([op, c, v]); return b }
        b.select = async () => {
          const idF = filters.find((f) => f[1] === 'id')
          const ids = idF ? (Array.isArray(idF[2]) ? (idF[2] as string[]) : [idF[2] as string]) : []
          adminWrites.push({ patch, filters, ids })
          const revF = filters.find((f) => f[0] === 'eq' && f[1] === 'day_review_rev')
          const matches = ids.length === 1 && revF ? revOf(ids[0]) === revF[2] : true     // the row only matches while the rev is still the one the gate read
          return { data: matches ? ids.map((id) => ({ id })) : [], error: null }
        }
        return b
      }),
    })),
  })),
}))

const SUMMARY = { duties: [], openDuties: [], pairableOpenIdx: -1, dayOffs: [], coverUps: [], activities: [], totals: {} } as unknown as LedgerSummary
const DAYS = ['2026-05-01', '2026-05-02', '2026-05-03']
// 'changed' = the strict input re-check refused (the ledger is still collected, as the real verifier collects every verified ledger).
let verdictKind: 'match' | 'changed' = 'match'
const verifyBeforeApprove = vi.fn(async (_a: unknown, ids: string[], collect?: Map<string, unknown>) => {
  for (const id of ids) collect?.set(id, { saId: 'emp-2', periodStart: '2026-05-01', periodEnd: '2026-05-03', summary: SUMMARY, fingerprint: `fp-${id}` })
  return new Map(ids.map((id) => [id, verdictKind === 'match'
    ? { kind: 'match', fingerprint: `fp-${id}` }
    : { kind: 'changed', storedHours: 8, currentHours: 9 }]))
})
vi.mock('@/lib/sa-payroll/approval-check', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/approval-check')>()),
  verifyBeforeApprove: (...a: unknown[]) => verifyBeforeApprove(...(a as [unknown, string[], Map<string, unknown>])),
}))
let visits: { ok: true; byDay: Map<string, never[]> } | { ok: false } = { ok: true, byDay: new Map() }
const loadDayVisits = vi.fn(async () => visits)
vi.mock('@/lib/sa-payroll/day-data', () => ({ loadDayVisits: () => loadDayVisits() }))
let reviewsByDmc: Record<string, unknown[]> = {}
vi.mock('@/lib/sa-payroll/day-reviews-read', () => ({
  loadDayReviewSnapshot: vi.fn(async (_a: unknown, dmcId: string) => {
    const snap = { rev: revOf(dmcId), reviews: reviewsByDmc[dmcId] ?? [] }
    afterSnapshot?.(dmcId)
    return snap
  }),
}))

import { reviewSAPayroll, sendBackSAPayroll } from '@/app/dashboard/reports/admin/sa-payroll/actions'
import { transitionSaPayrollDmc, bulkReviewSaPayrollDmcs } from '@/app/dashboard/reports/admin/sa-payroll/queue-actions'
import { DAY_FINGERPRINT_VERSION, fingerprintDay } from '@/lib/sa-payroll/day-fingerprint'
import { APPROVE_RACE_ERROR } from '@/lib/sa-payroll/review-authority'

const tick = (dmcId: string, day: string, by = 'user-1', fp = fingerprintDay(SUMMARY, [], day)) => ({
  dmcId, workDate: day, reviewedBy: by, reviewedAt: '2026-05-04T00:00:00Z', dayFingerprint: fp, dayFingerprintVersion: DAY_FINGERPRINT_VERSION,
})
const allTicked = (id: string) => DAYS.map((d) => tick(id, d))

describe('approve needs every day ticked by the APPROVER (all three paths)', () => {
  beforeEach(() => {
    adminWrites.length = 0
    logAuditEvent.mockClear()
    loadDayVisits.mockClear()
    verifyBeforeApprove.mockClear()
    verdictKind = 'match'
    visits = { ok: true, byDay: new Map() }
    reviewsByDmc = {}
    revs = {}
    afterSnapshot = null
    pendingRows = []
    requireAdminSectionEdit.mockReset().mockResolvedValue({ ok: true, access: { userId: 'user-1' } })
  })

  describe('single (detail page)', () => {
    it('every day ticked and current -> approves, one guarded write', async () => {
      reviewsByDmc = { 'dmc-1': allTicked('dmc-1') }
      expect(await reviewSAPayroll('dmc-1', 'approved')).toEqual({})
      expect(adminWrites).toHaveLength(1)
      expect(adminWrites[0].filters).toContainEqual(['eq', 'source_fingerprint', 'fp-dmc-1'])
    })
    it('the approving UPDATE carries the rev the gate read (CAS on day_review_rev)', async () => {
      revs = { 'dmc-1': 5 }
      reviewsByDmc = { 'dmc-1': allTicked('dmc-1') }
      expect(await reviewSAPayroll('dmc-1', 'approved')).toEqual({})
      expect(adminWrites[0].filters).toContainEqual(['eq', 'day_review_rev', 5])
    })
    it('INTERLEAVING: check passes, then an untick lands BEFORE the UPDATE (rev moves) -> 0 rows, refused with the race copy', async () => {
      revs = { 'dmc-1': 5 }
      reviewsByDmc = { 'dmc-1': allTicked('dmc-1') }
      afterSnapshot = (id) => { revs[id] = revOf(id) + 1; reviewsByDmc[id] = reviewsByDmc[id].slice(1) }   // the other tab's untick: row gone, rev bumped
      const r = await reviewSAPayroll('dmc-1', 'approved')
      expect(r).toEqual({ error: APPROVE_RACE_ERROR })
      expect(APPROVE_RACE_ERROR).toBe('Payroll changed while you were approving — reload and check again')
      expect(adminWrites).toHaveLength(1)                                   // the UPDATE was attempted ...
      expect(adminWrites[0].filters).toContainEqual(['eq', 'day_review_rev', 5])   // ... with the OLD rev, and the fake matched nothing
      // control: with no interleaved untick the very same call approves, so the refusal above is caused by the rev moving alone
      adminWrites.length = 0; afterSnapshot = null; revs = { 'dmc-1': 5 }; reviewsByDmc = { 'dmc-1': allTicked('dmc-1') }
      expect(await reviewSAPayroll('dmc-1', 'approved')).toEqual({})
    })
    it('a missing day -> refused with the counts and day names, no write, audited days_not_reviewed', async () => {
      reviewsByDmc = { 'dmc-1': [tick('dmc-1', '2026-05-01'), tick('dmc-1', '2026-05-02')] }
      const r = await reviewSAPayroll('dmc-1', 'approved')
      expect(r.error).toBe('Review every day first: 1 not reviewed, 0 changed since you ticked. Not reviewed: May 3.')
      expect(adminWrites).toHaveLength(0)
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        action: 'sa_payroll.approve_blocked', resourceId: 'dmc-1', metadata: expect.objectContaining({ reason: 'days_not_reviewed', source: 'detail' }),
      }))
    })
    it('a stale tick (day data changed after it) -> refused as "changed since you ticked"', async () => {
      reviewsByDmc = { 'dmc-1': [tick('dmc-1', '2026-05-01'), tick('dmc-1', '2026-05-02', 'user-1', '0'.repeat(64)), tick('dmc-1', '2026-05-03')] }
      expect((await reviewSAPayroll('dmc-1', 'approved')).error).toMatch(/0 not reviewed, 1 changed since you ticked\. Changed since you ticked: May 2\./)
      expect(adminWrites).toHaveLength(0)
    })
    it("another admin's ticks never unlock Approve", async () => {
      reviewsByDmc = { 'dmc-1': DAYS.map((d) => tick('dmc-1', d, 'user-2')) }
      expect((await reviewSAPayroll('dmc-1', 'approved')).error).toMatch(/^Review every day first: 3 not reviewed/)
      expect(adminWrites).toHaveLength(0)
    })
    it('visit rows that cannot be loaded -> refused (fail closed), no write', async () => {
      reviewsByDmc = { 'dmc-1': allTicked('dmc-1') }
      visits = { ok: false }
      vi.spyOn(console, 'error').mockImplementation(() => {})
      expect((await reviewSAPayroll('dmc-1', 'approved')).error).toBe("Couldn't verify the day reviews — try again.")
      expect(adminWrites).toHaveLength(0)
    })
    it('ORDER: a changed-inputs verdict stops at the input gate - the day gate never runs, nothing is written, even with every day ticked', async () => {
      verdictKind = 'changed'
      reviewsByDmc = { 'dmc-1': allTicked('dmc-1') }
      const r = await reviewSAPayroll('dmc-1', 'approved')
      expect(r.error).toBeTruthy()
      expect(r.error).not.toMatch(/^Review every day first/)
      expect(loadDayVisits).not.toHaveBeenCalled()
      expect(adminWrites).toHaveLength(0)
    })
    it('deny and send back need no ticks and never load the day data', async () => {
      expect(await reviewSAPayroll('dmc-1', 'denied', 'no')).toEqual({})
      expect(await sendBackSAPayroll('dmc-1')).toEqual({})
      expect(loadDayVisits).not.toHaveBeenCalled()
      expect(adminWrites.every((w) => !w.filters.some((f) => f[1] === 'day_review_rev'))).toBe(true)   // and they carry no rev
    })
  })

  describe('queue row (transitionSaPayrollDmc)', () => {
    it('refused without ticks, approved with them', async () => {
      const r = await transitionSaPayrollDmc('dmc-2', 'pending', 'approved')
      expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/^Review every day first: 3 not reviewed/) })
      expect(adminWrites).toHaveLength(0)
      reviewsByDmc = { 'dmc-2': allTicked('dmc-2') }
      revs = { 'dmc-2': 2 }
      expect(await transitionSaPayrollDmc('dmc-2', 'pending', 'approved')).toEqual({ ok: true })
      expect(adminWrites).toHaveLength(1)
      expect(adminWrites[0].filters).toContainEqual(['eq', 'day_review_rev', 2])
    })
    it('INTERLEAVING: an untick between the check and the UPDATE -> { ok: false } with the race copy', async () => {
      reviewsByDmc = { 'dmc-2': allTicked('dmc-2') }
      revs = { 'dmc-2': 2 }
      afterSnapshot = (id) => { revs[id] = revOf(id) + 1 }
      expect(await transitionSaPayrollDmc('dmc-2', 'pending', 'approved')).toEqual({ ok: false, error: APPROVE_RACE_ERROR })
    })
    it('ORDER: a changed-inputs verdict never reaches the day gate and never approves', async () => {
      verdictKind = 'changed'
      reviewsByDmc = { 'dmc-2': allTicked('dmc-2') }
      const r = await transitionSaPayrollDmc('dmc-2', 'pending', 'approved')
      expect(r).toMatchObject({ ok: false })
      expect((r as { error: string }).error).not.toMatch(/^Review every day first/)
      expect(loadDayVisits).not.toHaveBeenCalled()
      expect(adminWrites).toHaveLength(0)
    })
    it('deny and send back from the queue skip the check', async () => {
      expect(await transitionSaPayrollDmc('dmc-2', 'pending', 'denied', 'because')).toEqual({ ok: true })
      expect(await transitionSaPayrollDmc('dmc-2', 'pending', 'draft')).toEqual({ ok: true })
      expect(loadDayVisits).not.toHaveBeenCalled()
    })
  })

  describe('bulk', () => {
    const sel = { mode: 'ids', ids: ['d1', 'd2', 'd3'] } as never
    beforeEach(() => { pendingRows = ['d1', 'd2', 'd3'].map((id) => ({ id, queue_status: 'pending' })) })

    it('skips the un-ticked DMC with its detail link, approves the rest, records blockedDays', async () => {
      reviewsByDmc = { d1: allTicked('d1'), d2: [tick('d2', '2026-05-01')], d3: allTicked('d3') }
      const r = await bulkReviewSaPayrollDmcs(sel, 'approved')
      expect(r).toMatchObject({ ok: true, applied: 2 })
      expect((r as { skipped: unknown[] }).skipped).toContainEqual({
        id: 'd2', reason: 'Review every day first — 2 not reviewed, 0 changed', href: '/dashboard/reports/admin/sa-payroll/d2',
      })
      expect(adminWrites.map((w) => w.ids[0]).sort()).toEqual(['d1', 'd3'])
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        action: 'sa_payroll.approve_blocked', resourceId: 'd2', metadata: expect.objectContaining({ reason: 'days_not_reviewed', source: 'bulk' }),
      }))
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        action: 'sa_payroll.bulk_reviewed', metadata: expect.objectContaining({ applied: 2, blocked: 0, blockedDays: 1 }),
      }))
    })
    it('INTERLEAVING: one DMC is unticked mid-flight -> only that DMC fails (race copy), the others approve; each UPDATE carries its own rev', async () => {
      reviewsByDmc = { d1: allTicked('d1'), d2: allTicked('d2'), d3: allTicked('d3') }
      revs = { d1: 1, d2: 2, d3: 3 }
      afterSnapshot = (id) => { if (id === 'd2') revs.d2 += 1 }
      const r = await bulkReviewSaPayrollDmcs(sel, 'approved')
      expect(r).toMatchObject({ ok: true, applied: 2 })
      expect((r as { skipped: { id: string; reason: string }[] }).skipped).toContainEqual({ id: 'd2', reason: APPROVE_RACE_ERROR })   // approve-time failures are reported in skipped[], like the stale-write ones
      expect(adminWrites.find((w) => w.ids[0] === 'd1')!.filters).toContainEqual(['eq', 'day_review_rev', 1])
      expect(adminWrites.find((w) => w.ids[0] === 'd3')!.filters).toContainEqual(['eq', 'day_review_rev', 3])
    })
    it('ORDER: changed-inputs DMCs never reach the day gate and are never written (counted as blocked, not blockedDays)', async () => {
      verdictKind = 'changed'
      reviewsByDmc = { d1: allTicked('d1'), d2: allTicked('d2'), d3: allTicked('d3') }
      const r = await bulkReviewSaPayrollDmcs(sel, 'approved')
      expect(r).toMatchObject({ ok: true, applied: 0 })
      expect(loadDayVisits).not.toHaveBeenCalled()
      expect(adminWrites).toHaveLength(0)
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        action: 'sa_payroll.bulk_reviewed', metadata: expect.objectContaining({ applied: 0, blocked: 3, blockedChanged: 3, blockedDays: 0 }),
      }))
    })
    it('nobody ticked -> nothing written, every DMC reported', async () => {
      const r = await bulkReviewSaPayrollDmcs(sel, 'approved')
      expect(r).toMatchObject({ ok: true, applied: 0 })
      expect((r as { skipped: unknown[] }).skipped).toHaveLength(3)
      expect(adminWrites).toHaveLength(0)
    })
    it('bulk deny never runs the day check', async () => {
      expect(await bulkReviewSaPayrollDmcs(sel, 'denied', 'no')).toMatchObject({ ok: true, applied: 3 })
      expect(loadDayVisits).not.toHaveBeenCalled()
    })
  })
})
