import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { LedgerSummary } from '@/lib/sa-payroll/duty-ledger'

const logAuditEvent = vi.fn(async (..._a: unknown[]) => {})
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => logAuditEvent(...a),
  AUDIT_ACTIONS: { sa_payroll: { approve_blocked: 'sa_payroll.approve_blocked' } },
}))
let visits: { ok: true; byDay: Map<string, never[]> } | { ok: false } = { ok: true, byDay: new Map() }
vi.mock('@/lib/sa-payroll/day-data', () => ({ loadDayVisits: vi.fn(async () => visits) }))
let reviews: unknown[] | Error = []
let rev = 4
vi.mock('@/lib/sa-payroll/day-reviews-read', () => ({
  loadDayReviewSnapshot: vi.fn(async () => { if (reviews instanceof Error) throw reviews; return { rev, reviews } }),
}))

import { gateDayReviews } from '@/lib/sa-payroll/day-review-gate'
import { DAY_FINGERPRINT_VERSION, fingerprintDay } from '@/lib/sa-payroll/day-fingerprint'

const SUMMARY = { duties: [], openDuties: [], pairableOpenIdx: -1, dayOffs: [], coverUps: [], activities: [], totals: {} } as unknown as LedgerSummary
const LEDGER = { saId: 'sa-1', periodStart: '2026-05-01', periodEnd: '2026-05-03', summary: SUMMARY, fingerprint: 'fp' }
const tick = (day: string, by = 'me') => ({
  dmcId: 'dmc-1', workDate: day, reviewedBy: by, reviewedAt: 'x', dayFingerprint: fingerprintDay(SUMMARY, [], day), dayFingerprintVersion: DAY_FINGERPRINT_VERSION,
})
const gate = (ledger: typeof LEDGER = LEDGER, source: 'queue' | 'bulk' | 'detail' = 'detail') =>
  gateDayReviews({}, { dmcId: 'dmc-1', approverUserId: 'me', ledger, source })

describe('gateDayReviews', () => {
  beforeEach(() => {
    visits = { ok: true, byDay: new Map() }
    reviews = ['2026-05-01', '2026-05-02', '2026-05-03'].map((d) => tick(d))
    logAuditEvent.mockClear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('all days current -> ok WITH the rev the ticks were read at, nothing audited', async () => {
    rev = 9
    expect(await gate()).toEqual({ ok: true, rev: 9 })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('missing / stale days -> blocked with the message, the skip reason, the detail link; audited approve_blocked / days_not_reviewed', async () => {
    reviews = [tick('2026-05-01'), { ...tick('2026-05-02'), dayFingerprint: '0'.repeat(64) }]
    const r = await gate(LEDGER, 'bulk')
    expect(r).toEqual({
      ok: false, reason: 'days_not_reviewed',
      message: 'Review every day first: 1 not reviewed, 1 changed since you ticked. Not reviewed: May 3. Changed since you ticked: May 2.',
      skipReason: 'Review every day first — 1 not reviewed, 1 changed',
      href: '/dashboard/reports/admin/sa-payroll/dmc-1',
    })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'sa_payroll.approve_blocked', resourceType: 'sa_payroll_dmcs', resourceId: 'dmc-1',
      metadata: { reason: 'days_not_reviewed', missing: 1, stale: 1, source: 'bulk' },
    }))
  })
  it("another admin's ticks do not count", async () => {
    reviews = ['2026-05-01', '2026-05-02', '2026-05-03'].map((d) => tick(d, 'someone-else'))
    expect(await gate()).toMatchObject({ ok: false, reason: 'days_not_reviewed' })
  })
  it('a ledger whose period yields no days (end before start, or malformed) fails closed — never a vacuous ok', async () => {
    reviews = []
    for (const bad of [{ ...LEDGER, periodStart: '2026-05-03', periodEnd: '2026-05-01' }, { ...LEDGER, periodEnd: 'not-a-date' }]) {
      const r = await gate(bad)
      expect(r.ok).toBe(false)
      expect(r).not.toMatchObject({ reason: 'days_not_reviewed' })
    }
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ reason: 'days_unavailable' }) }))
  })
  it('no ledger (the strict check did not run) -> fails closed as unavailable, audited', async () => {
    // Call the gate DIRECTLY with an undefined ledger. The old `gate(undefined)` helper call could not express this: an explicit undefined argument
    // triggers the helper's default parameter (LEDGER), so that test silently ran WITH a ledger and the "fail closed" mutation survived (Codex plan review P2).
    const r = await gateDayReviews({}, { dmcId: 'dmc-1', approverUserId: 'me', ledger: undefined, source: 'detail' })
    expect(r).toMatchObject({ ok: false, reason: 'days_unavailable', message: "Couldn't verify the day reviews — try again." })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: { reason: 'days_unavailable', source: 'detail' } }))
    // control: the same call WITH a ledger is ok, so the refusal above is caused by the missing ledger alone
    expect(await gateDayReviews({}, { dmcId: 'dmc-1', approverUserId: 'me', ledger: LEDGER, source: 'detail' })).toMatchObject({ ok: true })
  })
  it('visit rows that cannot be loaded -> unavailable, never ok', async () => {
    visits = { ok: false }
    expect(await gate()).toMatchObject({ ok: false, reason: 'days_unavailable' })
  })
  it('exactly ONE audit row per blocked gate, whichever way it blocks (regression guard for the duplicate days_unavailable audit)', async () => {
    const auditCount = async (run: () => Promise<unknown>) => { logAuditEvent.mockClear(); await run(); return logAuditEvent.mock.calls.length }
    visits = { ok: false }
    expect(await auditCount(() => gate())).toBe(1)                                       // unreadable visit rows
    visits = { ok: true, byDay: new Map() }
    reviews = new Error('boom')
    expect(await auditCount(() => gate())).toBe(1)                                       // throwing reviews read
    reviews = []
    expect(await auditCount(() => gate({ ...LEDGER, periodEnd: 'not-a-date' }))).toBe(1) // period with no days
    expect(await auditCount(() => gateDayReviews({}, { dmcId: 'dmc-1', approverUserId: 'me', ledger: undefined, source: 'detail' }))).toBe(1)   // no ledger
    expect(await auditCount(() => gate())).toBe(1)                                       // days not reviewed
    reviews = ['2026-05-01', '2026-05-02', '2026-05-03'].map((d) => tick(d))
    expect(await auditCount(() => gate())).toBe(0)                                       // control: an ok gate audits nothing
  })
  it('a throwing reviews/rev read -> unavailable, never "no ticks" and never ok', async () => {
    reviews = new Error('boom')
    expect(await gate()).toMatchObject({ ok: false, reason: 'days_unavailable' })
  })
})
