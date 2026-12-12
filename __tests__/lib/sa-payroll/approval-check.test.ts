import { describe, it, expect, vi, beforeEach } from 'vitest'
import { UNAVAILABLE_VERDICT } from '@/lib/sa-payroll/queue-signals'

const loadStrictLedgersForPairs = vi.fn()
vi.mock('@/lib/sa-payroll/ledger-batch', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/ledger-batch')>()),
  loadStrictLedgersForPairs: (...a: unknown[]) => loadStrictLedgersForPairs(...a),
}))

let adminAvailable = true
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: vi.fn(() => adminAvailable),
  createAdminClient: vi.fn(),
}))

const logAuditEvent = vi.fn(async (..._a: unknown[]) => {})
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => logAuditEvent(...a),
  AUDIT_ACTIONS: { sa_payroll: { approve_blocked: 'sa_payroll.approve_blocked' } },
}))

import {
  judgeApproval, verifyBeforeApprove, approveBlockedMessage, approveSkipReason, gateApproval,
  type DmcForCheck, type ApproveVerdict,
} from '@/lib/sa-payroll/approval-check'

const FP = 'a'.repeat(64)
const dmc = (over: Partial<DmcForCheck> = {}): DmcForCheck => ({
  id: 'd1', sa_id: 'sa-1', source_fingerprint: FP, fingerprint_version: 1,
  total_mcdo_hours: '40.00', total_operation_hours: '40.00', total_admin_hours: '6.50',
  period_start: '2026-05-01', period_end: '2026-05-15', ...over,
})
const ledger = (fp: string, mins = { mcdo: 2400, operation: 2400, admin: 390 }) => ({
  fingerprint: fp, fingerprintVersion: 1,
  summary: { totals: { bucketMins: mins } },
})

describe('judgeApproval', () => {
  it('match → approve with that fingerprint', () => {
    expect(judgeApproval(dmc(), ledger(FP) as never)).toEqual({ kind: 'match', fingerprint: FP })
  })
  it('changed → stored vs current hours', () => {
    expect(judgeApproval(dmc(), ledger('b'.repeat(64), { mcdo: 2400, operation: 2670, admin: 390 }) as never))
      .toEqual({ kind: 'changed', storedHours: 86.5, currentHours: 91 })
  })
  it('same fingerprint but stored hours disagree with a recompute → changed (no silent approve)', () => {
    expect(judgeApproval(dmc({ total_admin_hours: '7.00' }), ledger(FP) as never))
      .toEqual({ kind: 'changed', storedHours: 87, currentHours: 86.5 })
  })
  it('legacy: no stored fingerprint', () => {
    expect(judgeApproval(dmc({ source_fingerprint: null }), ledger(FP) as never)).toEqual({ kind: 'legacy' })
  })
  it('legacy: an older fingerprint_version', () => {
    expect(judgeApproval(dmc({ fingerprint_version: 0 }), ledger(FP) as never)).toEqual({ kind: 'legacy' })
  })
  it('unavailable: no recomputed ledger', () => {
    expect(judgeApproval(dmc(), undefined)).toEqual({ kind: 'unavailable' })
    // …and it is the ONE shared default object (identity, not just an equal literal), so `=== UNAVAILABLE_VERDICT` stays true.
    expect(judgeApproval(dmc(), undefined)).toBe(UNAVAILABLE_VERDICT)
  })
  it('messages', () => {
    expect(approveBlockedMessage({ kind: 'changed', storedHours: 86.5, currentHours: 91 }))
      .toBe('Payroll inputs changed after submit (86.5h → 91.0h) — send it back so the SA can re-submit.')
    expect(approveBlockedMessage({ kind: 'changed', storedHours: 86.5, currentHours: 86.5 }))
      .toBe('Payroll inputs changed after submit (total still 86.5h) — send it back so the SA can re-submit.')
    expect(approveBlockedMessage({ kind: 'legacy' })).toMatch(/before change-checking existed/)
    expect(approveBlockedMessage({ kind: 'unavailable' })).toBe("Couldn't verify this DMC's inputs — try again.")
  })
  it('skip reasons', () => {
    expect(approveSkipReason({ kind: 'changed', storedHours: 1, currentHours: 2 })).toBe('Inputs changed after submit — send it back')
    expect(approveSkipReason({ kind: 'legacy' })).toBe('Submitted before change-checking — send it back')
    expect(approveSkipReason({ kind: 'unavailable' })).toBe("Couldn't verify — try again")
  })
})

describe('verifyBeforeApprove', () => {
  const rows = [
    { id: 'd1', sa_id: 'sa-1', source_fingerprint: FP, fingerprint_version: 1, total_mcdo_hours: '40', total_operation_hours: '40', total_admin_hours: '6.5', payroll_periods: { start_date: '2026-05-01', end_date: '2026-05-15' } },
    { id: 'd2', sa_id: 'sa-2', source_fingerprint: null, fingerprint_version: null, total_mcdo_hours: '1', total_operation_hours: '0', total_admin_hours: '0', payroll_periods: { start_date: '2026-05-01', end_date: '2026-05-15' } },
  ]
  let readError: unknown = null
  const adminFrom = vi.fn()
  // selectAllInChunks → fetchAllRows: buildQuery() = from().select().in(), then ONE .order('id') tiebreak, then .range()
  const admin = { from: (...a: unknown[]) => { adminFrom(...a); return { select: () => ({ in: () => ({ order: () => ({ range: async () => ({ data: readError ? null : rows, error: readError }) }) }) }) } } }
  beforeEach(() => { readError = null; adminAvailable = true; adminFrom.mockClear(); loadStrictLedgersForPairs.mockReset() })

  it('every id gets a verdict; legacy rows are not recomputed', async () => {
    loadStrictLedgersForPairs.mockResolvedValue(new Map([['sa-1|2026-05-01', ledger(FP)]]))
    const v = await verifyBeforeApprove(admin, ['d1', 'd2', 'd3'])
    expect(v.get('d1')).toEqual({ kind: 'match', fingerprint: FP })
    expect(v.get('d2')).toEqual({ kind: 'legacy' })
    expect(v.get('d3')).toEqual({ kind: 'unavailable' })   // not found → never approvable
    expect(loadStrictLedgersForPairs.mock.calls[0][1]).toEqual([{ saId: 'sa-1', periodStart: '2026-05-01', periodEnd: '2026-05-15' }])
  })
  it('seeds EXACTLY the unique requested ids on every path (callers rely on map.get(id) never being undefined)', async () => {
    const ids = ['d1', 'd2', 'd3', 'd1']
    const unique = ['d1', 'd2', 'd3']
    loadStrictLedgersForPairs.mockResolvedValue(new Map([['sa-1|2026-05-01', ledger(FP)]]))
    expect([...(await verifyBeforeApprove(admin, ids)).keys()].sort()).toEqual(unique)     // happy path
    loadStrictLedgersForPairs.mockRejectedValue(new Error('timeout'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect([...(await verifyBeforeApprove(admin, ids)).keys()].sort()).toEqual(unique)   // strict failure
      readError = { message: 'x' }
      expect([...(await verifyBeforeApprove(admin, ids)).keys()].sort()).toEqual(unique)   // DMC read failure
    } finally { spy.mockRestore() }
    adminAvailable = false
    expect([...(await verifyBeforeApprove(admin, ids)).keys()].sort()).toEqual(unique)     // no admin client
    expect([...(await verifyBeforeApprove(admin, [])).keys()]).toEqual([])
  })
  it('strict recompute failure → unavailable, never match', async () => {
    loadStrictLedgersForPairs.mockRejectedValue(new Error('timeout'))
    expect((await verifyBeforeApprove(admin, ['d1'])).get('d1')).toEqual({ kind: 'unavailable' })
  })
  it('DMC read failure → all unavailable, and the cause is logged', async () => {
    readError = { message: 'x' }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await verifyBeforeApprove(admin, ['d1', 'd2'])).get('d2')).toBe(UNAVAILABLE_VERDICT)
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('DMC read failed'), expect.anything())
    } finally { spy.mockRestore() }
  })
  it('no admin client → every id unavailable, nothing read or recomputed, never throws', async () => {
    // Without the service role the strict incidents read falls back to the
    // caller's RLS client and could drop rows: a "match" over partial data.
    adminAvailable = false
    const v = await verifyBeforeApprove(admin, ['d1', 'd2'])
    expect([...v.entries()]).toEqual([['d1', { kind: 'unavailable' }], ['d2', { kind: 'unavailable' }]])
    // …and it is the shared default, not a second literal that could drift from the queue's.
    expect(v.get('d1')).toBe(UNAVAILABLE_VERDICT)
    expect(adminFrom).not.toHaveBeenCalled()
    expect(loadStrictLedgersForPairs).not.toHaveBeenCalled()
  })
})

describe('gateApproval (shared by the queue single, queue bulk and detail approve paths)', () => {
  beforeEach(() => logAuditEvent.mockClear())
  const verdicts = (entries: [string, ApproveVerdict][]) => new Map(entries)

  it('match → ok with the fingerprint, no audit', async () => {
    expect(await gateApproval(verdicts([['d1', { kind: 'match', fingerprint: FP }]]), 'd1', 'queue')).toEqual({ ok: true, fingerprint: FP })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('changed → refusal carrying both strings, audited with the verdict, hours and source', async () => {
    const g = await gateApproval(verdicts([['d1', { kind: 'changed', storedHours: 86.5, currentHours: 91 }]]), 'd1', 'bulk')
    expect(g).toMatchObject({
      ok: false,
      message: 'Payroll inputs changed after submit (86.5h → 91.0h) — send it back so the SA can re-submit.',
      skipReason: 'Inputs changed after submit — send it back',
    })
    expect(logAuditEvent).toHaveBeenCalledWith({
      action: 'sa_payroll.approve_blocked', resourceType: 'sa_payroll_dmcs', resourceId: 'd1',
      metadata: { verdict: 'changed', storedHours: 86.5, currentHours: 91, source: 'bulk' },
    })
  })
  it('legacy → refusal audited without hours', async () => {
    const g = await gateApproval(verdicts([['d1', { kind: 'legacy' }]]), 'd1', 'detail')
    expect(g.ok).toBe(false)
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'd1', metadata: { verdict: 'legacy', source: 'detail' } }))
  })
  it('a missing verdict is unavailable — never approvable', async () => {
    const g = await gateApproval(new Map(), 'd9', 'queue')
    expect(g).toMatchObject({ ok: false, message: "Couldn't verify this DMC's inputs — try again." })
    expect(!g.ok && g.verdict).toBe(UNAVAILABLE_VERDICT)   // the shared default, not a fresh literal
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: { verdict: 'unavailable', source: 'queue' } }))
  })
})
