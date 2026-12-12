import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const order: string[] = []
const logAuditEvent = vi.fn(async (...a: unknown[]) => { order.push(`audit:${(a[0] as { action: string }).action}`) })
const captureMessage = vi.fn((..._a: unknown[]) => 'event-id')
vi.mock('@sentry/nextjs', () => ({ captureMessage: (...a: unknown[]) => captureMessage(...a) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => logAuditEvent(...a),
  AUDIT_ACTIONS: { sa_payroll: { submitted: 'sa_payroll.submitted', submit_refused: 'sa_payroll.submit_refused', submit_restamped: 'sa_payroll.submit_restamped', withdrawn: 'w', coverup_reviewed: 'c' } },
}))
let rateAllowed = true
const gate = vi.fn(async (..._a: unknown[]) => ({ allowed: rateAllowed }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => gate(...a),
  rateLimitError: () => ({ message: 'Too many submits — wait a moment.' }),
}))

const authorizeDmcSubmit = vi.fn()
vi.mock('@/lib/sa-payroll/dmc-write-authority', () => ({ authorizeDmcSubmit: (...a: unknown[]) => authorizeDmcSubmit(...a) }))

// vi.hoisted: the mock factory runs while the action's imports are evaluated, before a plain class declaration would be initialised.
const { LedgerUnavailableError } = vi.hoisted(() => ({
  LedgerUnavailableError: class LedgerUnavailableError extends Error {
    constructor(readonly source: string) { super(`source '${source}' could not be read`) }
  },
}))
const loadSaPayrollLedgerStrict = vi.fn()
vi.mock('@/lib/sa-payroll/ledger-loader', () => ({
  loadSaPayrollLedgerStrict: (...a: unknown[]) => loadSaPayrollLedgerStrict(...a),
  LedgerUnavailableError,
}))

let dmcRow: Record<string, unknown> | null
let dmcReadError: unknown = null
const sessionClient = {
  auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } } })) },
  from: vi.fn(() => ({
    select: vi.fn(() => ({ eq: vi.fn(() => ({ maybeSingle: vi.fn(async () => ({ data: dmcRow, error: dmcReadError })) })) })),
    update: vi.fn(() => { throw new Error('session UPDATE must not be used for Submit') }),
  })),
  rpc: vi.fn(() => { throw new Error('session RPC must not be used for Submit') }),
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => sessionClient) }))

// The tracked submit answers {status, submitted_at}; submitted_at is the submission-generation token the restamp must echo back verbatim.
const TOKEN = '2026-05-16T01:00:00.123456+00:00'
const trackedResult = (status: string | null, submittedAt: string | null = TOKEN) => ({ data: { status, submitted_at: submittedAt }, error: null })
let rpcResult: { data: unknown; error: unknown } = trackedResult('submitted')
let restampResult: { data: unknown; error: unknown } = { data: 'restamped', error: null }
const adminRpc = vi.fn(async (name: unknown, ..._a: unknown[]) => (name === 'restamp_sa_payroll_submit' ? restampResult : rpcResult))
// Only the restamp read-back reads a table; every other test must not touch one.
const adminFrom = vi.fn((_t: string): unknown => { throw new Error('Submit writes only through the RPC') })
const adminClient = { rpc: adminRpc, from: (t: string) => adminFrom(t) }
let adminAvailable = true
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => adminAvailable), createAdminClient: vi.fn(() => adminClient) }))

import { buildDutyLedger } from '@/lib/sa-payroll/duty-ledger'
import { submitPayrollForApproval } from '@/app/dashboard/reports/securityassistant/payroll/actions'
import { submitTooEarlyMessage } from '@/lib/sa-payroll/submit-outcome'

const clean = {
  summary: { openDuties: [], totals: { openDutyCount: 0, bucketMins: { mcdo: 630, operation: 1200, admin: 75 } } },
  fingerprint: 'f'.repeat(64), fingerprintVersion: 1,
}
const OPEN = [
  { id: 's9', kind: 'unpaired_start', at: '2026-05-06T00:10:00+00:00', workDate: '2026-05-06' },
  { kind: 'orphan_end', at: '2026-05-08T10:00:00+00:00', workDate: '2026-05-08' },
]
const blocked = { ...clean, summary: { openDuties: OPEN, totals: { ...clean.summary.totals, openDutyCount: 2 } } }
const actions = () => logAuditEvent.mock.calls.map((c) => (c[0] as { action: string }).action)

const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
const led = (mcdo: number, operation: number, admin: number, fingerprint: string, openDuties: unknown[] = []) => ({
  summary: { openDuties, totals: { openDutyCount: openDuties.length, bucketMins: { mcdo, operation, admin } } },
  fingerprint, fingerprintVersion: 1,
})
const FP_A = 'a'.repeat(64)
const FP_B = 'b'.repeat(64)
const restampMeta = () => (logAuditEvent.mock.calls[1][0] as { metadata: object }).metadata
const restampCalls = () => adminRpc.mock.calls.filter((c) => c[0] === 'restamp_sa_payroll_submit')

describe('submitPayrollForApproval', () => {
  beforeEach(() => {
    rateAllowed = true
    adminAvailable = true
    gate.mockClear(); logAuditEvent.mockClear(); order.length = 0; captureMessage.mockClear()
    adminRpc.mockReset().mockImplementation(async (name: unknown) => (name === 'restamp_sa_payroll_submit' ? restampResult : rpcResult))
    adminFrom.mockReset().mockImplementation(() => { throw new Error('Submit writes only through the RPC') })
    restampResult = { data: 'restamped', error: null }
    dmcRow = { id: 'dmc-1', sa_id: 'emp-1', payroll_period_id: 'per-1', submitted_at: null, payroll_periods: { start_date: '2026-05-01', end_date: '2026-05-15' } }
    dmcReadError = null
    rpcResult = trackedResult('submitted')
    consoleError.mockClear(); consoleWarn.mockClear()
    authorizeDmcSubmit.mockReset().mockResolvedValue({ ok: true, elevated: false })
    loadSaPayrollLedgerStrict.mockReset().mockResolvedValue(clean)
  })

  it('clean: calls the service-role RPC with server-computed totals + fingerprint, audits submitted', async () => {
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
    expect(adminRpc).toHaveBeenCalledWith('submit_sa_payroll_dmc_tracked', {
      p_dmc_id: 'dmc-1', p_actor: 'user-1',
      p_mcdo_hours: 10.5, p_operation_hours: 20, p_admin_hours: 1.25,
      p_fingerprint: 'f'.repeat(64), p_fingerprint_version: 1,
    })
    expect(actions()).toEqual(['sa_payroll.submitted'])
    expect(loadSaPayrollLedgerStrict).toHaveBeenCalledWith(adminClient, { saId: 'emp-1', periodStart: '2026-05-01', periodEnd: '2026-05-15' })
    // Second read equal: ONE privileged write, one verify read, no restamp (catches churn / a false "changed").
    expect(adminRpc).toHaveBeenCalledTimes(1)
    expect(loadSaPayrollLedgerStrict).toHaveBeenCalledTimes(2)
    expect(restampCalls()).toHaveLength(0)
  })

  it('second read differs -> restamp with the SECOND values (stale totals from a read/save race are repaired)', async () => {
    loadSaPayrollLedgerStrict.mockReset()
      .mockImplementationOnce(async () => { order.push('read:first'); return led(630, 1200, 75, FP_A) })
      .mockImplementationOnce(async () => { order.push('read:verify'); return led(570, 1200, 75, FP_B) })
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
    // The token is the tracked RPC's 6-digit-fraction string, passed through untouched (a ms-truncated token would make every restamp 'superseded').
    expect(adminRpc).toHaveBeenCalledWith('restamp_sa_payroll_submit', {
      p_dmc_id: 'dmc-1', p_expected_submitted_at: TOKEN, p_expected_fingerprint: FP_A,
      p_mcdo_hours: 9.5, p_operation_hours: 20, p_admin_hours: 1.25, p_fingerprint: FP_B, p_fingerprint_version: 1,
    })
    expect(adminRpc).toHaveBeenCalledWith('submit_sa_payroll_dmc_tracked', expect.objectContaining({
      p_mcdo_hours: 10.5, p_operation_hours: 20, p_admin_hours: 1.25, p_fingerprint: FP_A,
    }))
    // The submitted audit (FIRST totals) is written before the verify read, so the queue's latest-event ordering is never disturbed.
    expect(order).toEqual(['read:first', 'audit:sa_payroll.submitted', 'read:verify', 'audit:sa_payroll.submit_restamped'])
    expect(logAuditEvent.mock.calls[0][0]).toMatchObject({ metadata: { totalHours: 31.75 } })
    expect(logAuditEvent.mock.calls[1][0]).toMatchObject({
      action: 'sa_payroll.submit_restamped', resourceType: 'sa_payroll_dmcs', resourceId: 'dmc-1',
      metadata: {
        submittedAt: TOKEN, from: { mcdo: 10.5, operation: 20, admin: 1.25 }, to: { mcdo: 9.5, operation: 20, admin: 1.25 },
        fromTotalHours: 31.75, toTotalHours: 30.75, fromFingerprint: FP_A, toFingerprint: FP_B, fingerprintVersion: 1,
      },
    })
  })

  it('a bucket shift with an equal total is restamped and the audit carries both bucket sets', async () => {
    loadSaPayrollLedgerStrict.mockReset().mockResolvedValueOnce(led(570, 1200, 75, FP_A)).mockResolvedValueOnce(led(630, 1140, 75, FP_B))
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
    expect(restampCalls()).toHaveLength(1)
    expect(restampMeta()).toMatchObject({
      from: { mcdo: 9.5, operation: 20, admin: 1.25 }, to: { mcdo: 10.5, operation: 19, admin: 1.25 },
      fromTotalHours: 30.75, toTotalHours: 30.75, fromFingerprint: FP_A, toFingerprint: FP_B,
    })
  })

  it('same hours but a different fingerprint is still restamped (approval compares the fingerprint first)', async () => {
    loadSaPayrollLedgerStrict.mockReset().mockResolvedValueOnce(led(630, 1200, 75, FP_A)).mockResolvedValueOnce(led(630, 1200, 75, FP_B))
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
    expect(adminRpc).toHaveBeenCalledWith('restamp_sa_payroll_submit', expect.objectContaining({ p_expected_fingerprint: FP_A, p_fingerprint: FP_B, p_mcdo_hours: 10.5 }))
  })

  it('an open duty found at the verify read: NOT restamped (stale fingerprint stays so approval refuses), alerted, no restamp audit', async () => {
    loadSaPayrollLedgerStrict.mockReset().mockResolvedValueOnce(led(630, 1200, 75, FP_A)).mockResolvedValueOnce(led(570, 1200, 75, FP_B, OPEN))
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
    expect(restampCalls()).toHaveLength(0)
    expect(actions()).toEqual(['sa_payroll.submitted'])
    expect(captureMessage).toHaveBeenCalledTimes(1)
    expect(captureMessage).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ extra: { dmcId: 'dmc-1', stage: 'verify_open_duty', outcome: 'open_duty' } }))
  })

  it.each(['not_pending', 'superseded', 'changed'])('restamp outcome %s: still ok, logged, no restamp audit, no second attempt', async (outcome) => {
    loadSaPayrollLedgerStrict.mockReset().mockResolvedValueOnce(led(630, 1200, 75, FP_A)).mockResolvedValueOnce(led(570, 1200, 75, FP_B))
    restampResult = { data: outcome, error: null }
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
    expect(restampCalls()).toHaveLength(1)
    expect(actions()).toEqual(['sa_payroll.submitted'])
    expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('restamp not applied'), expect.objectContaining({ status: outcome }))
    expect(captureMessage).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['LedgerUnavailableError', () => new LedgerUnavailableError('sound-off')],
    ['a generic error', () => new TypeError('boom')],
  ])('the verify read throws (%s): still ok, logged, no restamp', async (_n, make) => {
    const cause = make()
    loadSaPayrollLedgerStrict.mockReset().mockResolvedValueOnce(led(630, 1200, 75, FP_A)).mockRejectedValueOnce(cause)
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
    expect(restampCalls()).toHaveLength(0)
    expect(actions()).toEqual(['sa_payroll.submitted'])
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('verify read failed'), cause)
  })

  describe('restamp RPC error', () => {
    const readBack = (row: unknown, error: unknown = null) => adminFrom.mockImplementation(() => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error }) }) }),
    }))
    beforeEach(() => {
      loadSaPayrollLedgerStrict.mockReset().mockResolvedValueOnce(led(630, 1200, 75, FP_A)).mockResolvedValueOnce(led(570, 1200, 75, FP_B))
      restampResult = { data: null, error: { message: 'connection reset' } }
    })

    it('read-back finds neither the new fingerprint nor a failure: ok, outcome unknown, NO restamp audit', async () => {
      readBack({ submitted_at: TOKEN, source_fingerprint: FP_A })
      expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
      expect(actions()).toEqual(['sa_payroll.submitted'])
      expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('restamp RPC failed'), { message: 'connection reset' })
      expect(captureMessage).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ extra: { dmcId: 'dmc-1', stage: 'restamp', outcome: 'unknown' } }))
    })

    it('the read-back itself fails: ok, outcome unknown, NO restamp audit', async () => {
      // adminFrom throws by default
      expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
      expect(actions()).toEqual(['sa_payroll.submitted'])
      expect(captureMessage).toHaveBeenCalledTimes(1)
    })

    it('read-back shows this generation with the SECOND fingerprint (the restamp committed, only the answer was lost): the restamp IS audited', async () => {
      readBack({ submitted_at: TOKEN, source_fingerprint: FP_B })
      expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
      expect(actions()).toEqual(['sa_payroll.submitted', 'sa_payroll.submit_restamped'])
    })

    it('read-back shows the SECOND fingerprint under ANOTHER generation: not ours, no audit', async () => {
      readBack({ submitted_at: '2026-05-17T01:00:00.000001+00:00', source_fingerprint: FP_B })
      expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
      expect(actions()).toEqual(['sa_payroll.submitted'])
    })
  })

  describe('tracked submit unavailable', () => {
    const plainOk = { data: 'submitted', error: null }
    it.each(['PGRST202', '42883'])('error %s: the plain RPC is called with the same 7 keys, ok, no verify, Sentry warning', async (code) => {
      adminRpc.mockImplementation(async (name: unknown) => (name === 'submit_sa_payroll_dmc_tracked' ? { data: null, error: { code, message: 'x' } } : plainOk))
      expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
      const names = adminRpc.mock.calls.map((c) => c[0])
      expect(names).toEqual(['submit_sa_payroll_dmc_tracked', 'submit_sa_payroll_dmc'])
      expect(adminRpc.mock.calls[1][1]).toEqual(adminRpc.mock.calls[0][1])
      expect(Object.keys(adminRpc.mock.calls[1][1] as object).sort()).toEqual(
        ['p_actor', 'p_admin_hours', 'p_dmc_id', 'p_fingerprint', 'p_fingerprint_version', 'p_mcdo_hours', 'p_operation_hours'])
      expect(loadSaPayrollLedgerStrict).toHaveBeenCalledTimes(1)
      expect(actions()).toEqual(['sa_payroll.submitted'])
      expect(captureMessage).toHaveBeenCalledWith(expect.stringContaining('tracked submit unavailable'), expect.objectContaining({ level: 'warning' }))
    })

    it('a fallback outcome is still judged like the plain RPC (already_submitted is an error, not a success)', async () => {
      adminRpc.mockImplementation(async (name: unknown) => (name === 'submit_sa_payroll_dmc_tracked' ? { data: null, error: { code: 'PGRST202' } } : { data: 'already_submitted', error: null }))
      expect((await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).error).toMatch(/already submitted/)
      expect(actions()).toEqual([])
    })

    it.each(['57014', '40001', 'PGRST301'])('any other tracked error (%s) takes today\'s error path and the plain RPC is NOT called (no double submit)', async (code) => {
      rpcResult = { data: null, error: { code, message: 'x' } }
      expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ error: 'Could not submit — try again.' })
      expect(adminRpc.mock.calls.map((c) => c[0])).toEqual(['submit_sa_payroll_dmc_tracked'])
      expect(actions()).toEqual([])
    })
  })

  it('submitted with a null submitted_at: ok, audited, no verify and no restamp (a CAS on a null token would never match)', async () => {
    rpcResult = trackedResult('submitted', null)
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
    expect(actions()).toEqual(['sa_payroll.submitted'])
    expect(loadSaPayrollLedgerStrict).toHaveBeenCalledTimes(1)
    expect(restampCalls()).toHaveLength(0)
    expect(captureMessage).toHaveBeenCalledTimes(1)
  })

  it('throttled ≠ refused: rate-limited returns the limit message, no ledger work, no refusal audit', async () => {
    rateAllowed = false
    const r = await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })
    expect(r.error).toMatch(/Too many submits/)
    expect(r.openDuties).toBeUndefined()
    expect(loadSaPayrollLedgerStrict).not.toHaveBeenCalled()
    expect(actions()).toEqual([])
  })

  it('rate gate runs before the ownership check and the ledger', async () => {
    rateAllowed = false
    await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })
    expect(authorizeDmcSubmit).not.toHaveBeenCalled()
  })

  it('open duties: refused, every duty returned, audit carries ≤20 duties + count, nothing written', async () => {
    loadSaPayrollLedgerStrict.mockResolvedValue(blocked)
    const r = await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })
    expect(r.error).toMatch(/2 incomplete duties/)
    expect(r.openDuties).toEqual([
      { id: 's9', kind: 'unpaired_start', at: '2026-05-06T00:10:00+00:00', workDate: '2026-05-06' },
      { id: null, kind: 'orphan_end', at: '2026-05-08T10:00:00+00:00', workDate: '2026-05-08' },
    ])
    expect(adminRpc).not.toHaveBeenCalled()
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(logAuditEvent.mock.calls[0][0]).toMatchObject({
      action: 'sa_payroll.submit_refused', resourceType: 'sa_payroll_dmcs', resourceId: 'dmc-1',
      metadata: { saId: 'emp-1', payrollPeriodId: 'per-1', periodStart: '2026-05-01', periodEnd: '2026-05-15', openDutyCount: 2 },
    })
  })

  it('refusal audit caps the duty list at 20 but keeps the true count', async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ id: `s${i}`, kind: 'unpaired_start', at: '2026-05-06T00:00:00Z', workDate: '2026-05-06' }))
    loadSaPayrollLedgerStrict.mockResolvedValue({ ...clean, summary: { openDuties: many, totals: { ...clean.summary.totals, openDutyCount: 25 } } })
    const r = await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })
    const meta = (logAuditEvent.mock.calls[0][0] as { metadata: { openDutyCount: number; openDuties: unknown[] } }).metadata
    expect(meta.openDutyCount).toBe(25)
    expect(meta.openDuties).toHaveLength(20)
    expect(r.openDuties).toHaveLength(25)
  })

  it('strict ledger failure: "couldn\'t check", nothing written, nothing audited, cause logged', async () => {
    const cause = new LedgerUnavailableError('sound-off')
    loadSaPayrollLedgerStrict.mockRejectedValue(cause)
    const r = await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })
    expect(r).toEqual({ error: "Couldn't check your duties right now — try again." })
    expect(adminRpc).not.toHaveBeenCalled()
    expect(actions()).toEqual([])
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('strict ledger unavailable'), cause)
  })

  it('a non-ledger error from the loader is NOT reported as "couldn\'t check": generic retry, logged, nothing written', async () => {
    const bug = new TypeError('Cannot read properties of undefined')
    loadSaPayrollLedgerStrict.mockRejectedValue(bug)
    const r = await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })
    expect(r).toEqual({ error: 'Could not submit — try again.' })
    expect(adminRpc).not.toHaveBeenCalled()
    expect(actions()).toEqual([])
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('unexpected'), bug)
  })

  it('rate gate is keyed by the signed-in user on the sa_payroll_submit bucket', async () => {
    await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })
    expect(gate).toHaveBeenCalledWith('sa_payroll_submit', 'user:user-1', expect.objectContaining({ userId: 'user-1', resourceId: 'dmc-1' }))
  })

  it.each(['submitted_maybe', 'constructor', null])('an unknown RPC outcome (%s) is a failure, never a success', async (outcome) => {
    rpcResult = trackedResult(outcome)
    const r = await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })
    expect(r).toEqual({ error: 'Could not submit — try again.' })
    expect(actions()).not.toContain('sa_payroll.submitted')
  })

  it.each([
    ['already_submitted', /already submitted/],
    ['twin_submitted', /Another copy of this period/],
    ['not_found', /not found/],
    ['no_period', /no payroll period/],
  ])('RPC outcome %s → friendly error, no submitted audit', async (outcome, msg) => {
    rpcResult = trackedResult(outcome)
    const r = await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })
    expect(r.error).toMatch(msg)
    expect(actions()).not.toContain('sa_payroll.submitted')
  })

  it("RPC outcome too_early (the DB backstop) → the same too-early message as the app gate, not the generic retry; not audited as submitted", async () => {
    rpcResult = trackedResult('too_early', null)
    const r = await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })
    expect(r).toEqual({ error: submitTooEarlyMessage('2026-05-15') })
    expect(r.error).not.toBe('Could not submit — try again.')
    expect(actions()).not.toContain('sa_payroll.submitted')
  })

  it('RPC error → generic retry message, error logged, never audited as submitted (even if data says submitted)', async () => {
    const rpcError = { message: 'boom' }
    rpcResult = { data: trackedResult('submitted').data, error: rpcError }
    expect((await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).error).toBe('Could not submit — try again.')
    expect(actions()).toEqual([])
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('submit_sa_payroll_dmc failed'), rpcError)
  })

  const nothingRecomputed = () => {
    expect(loadSaPayrollLedgerStrict).not.toHaveBeenCalled()
    expect(adminRpc).not.toHaveBeenCalled()
    expect(actions()).toEqual([])
  }

  it('refuses an already-submitted DMC without recomputing or writing', async () => {
    dmcRow = { ...dmcRow, submitted_at: '2026-05-16T01:00:00Z' }
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ error: 'This DMC is already submitted — it is waiting for review.' })
    nothingRecomputed()
  })

  it('a DMC that does not exist (RLS-hidden or deleted) → "DMC not found.", nothing called', async () => {
    dmcRow = null
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ error: 'DMC not found.' })
    expect(authorizeDmcSubmit).not.toHaveBeenCalled()
    nothingRecomputed()
  })

  it('a DMC with no payroll period → no_period message, no ledger read', async () => {
    dmcRow = { ...dmcRow, payroll_periods: null }
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ error: 'This DMC has no payroll period attached — ask an admin to check it.' })
    nothingRecomputed()
  })

  it('no service-role client configured → "unavailable" message, no ledger read', async () => {
    adminAvailable = false
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ error: 'Submitting is unavailable right now — try again later.' })
    nothingRecomputed()
  })

  it('refuses a foreign DMC before any ledger read or privileged call (the verify read must not leak ahead of authorisation)', async () => {
    authorizeDmcSubmit.mockResolvedValue({ ok: false, reason: 'not_own', error: 'You can only submit your own payroll.' })
    expect((await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).error).toBe('You can only submit your own payroll.')
    expect(loadSaPayrollLedgerStrict).not.toHaveBeenCalled()
    expect(adminRpc).not.toHaveBeenCalled()
  })

  it('a failed DMC read is reported, not treated as "not found"', async () => {
    dmcReadError = { message: 'x' }
    expect((await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).error).toMatch(/Could not load this DMC/)
  })

  describe("on duty now (real engine output, fixed clock)", () => {
    const realLedger = (soundoffs: Array<{ id: string; submittedAt: string; type: "start" | "end" }>) => ({
      summary: buildDutyLedger({
        periodStart: "2026-05-01", periodEnd: "2026-05-15", activities: [], coverups: [],
        settings: { regularDutyHours: 12, pointEventCreditMins: 60, idleMinGapMins: 0 },
        soundoffs: soundoffs.map((s) => ({ ...s, status: "on_duty" as const, shift: "DS" as const })),
      }),
      fingerprint: "f".repeat(64), fingerprintVersion: 1,
    })
    // The clock is 10 May: the SA's own Submit opens on the period's last day, so this DMC's period ends today.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-05-10T00:00:00Z")) // 8:00 AM PHT
      dmcRow = { ...dmcRow, payroll_periods: { start_date: "2026-05-01", end_date: "2026-05-10" } }
    })
    afterEach(() => { vi.useRealTimers() })

    it("still on duty: refused with on-duty wording, 0 incomplete duties, audit not mislabelled, nothing written", async () => {
      loadSaPayrollLedgerStrict.mockResolvedValue(realLedger([{ id: "s1", submittedAt: "2026-05-09T23:02:00Z", type: "start" }])) // 7:02 AM PHT
      const r = await submitPayrollForApproval({ payrollDmcId: "dmc-1" })
      expect(r.error).toBe("You're on duty now (since May 10, 7:02 AM). File End of Duty first, then submit.")
      expect(r.openDuties).toBeUndefined()
      expect(r.onDutyNow).toEqual({ id: "s1", at: "2026-05-09T23:02:00Z", workDate: "2026-05-10" })
      expect(adminRpc).not.toHaveBeenCalled()
      expect(logAuditEvent.mock.calls[0][0]).toMatchObject({
        action: "sa_payroll.submit_refused",
        metadata: { openDutyCount: 0, openDuties: [], onDutyNow: { id: "s1", at: "2026-05-09T23:02:00Z" } },
      })
    })
    it("a Start 24h+ old is a plain open duty again", async () => {
      loadSaPayrollLedgerStrict.mockResolvedValue(realLedger([{ id: "s1", submittedAt: "2026-05-08T23:02:00Z", type: "start" }]))
      const r = await submitPayrollForApproval({ payrollDmcId: "dmc-1" })
      expect(r.error).toMatch(/1 incomplete duty/)
      expect(r.onDutyNow).toBeUndefined()
      expect(r.openDuties).toHaveLength(1)
    })
    it("a stray second Start is still a problem; the first is reported as on duty", async () => {
      loadSaPayrollLedgerStrict.mockResolvedValue(realLedger([
        { id: "a", submittedAt: "2026-05-09T22:00:00Z", type: "start" },
        { id: "b", submittedAt: "2026-05-09T23:00:00Z", type: "start" },
      ]))
      const r = await submitPayrollForApproval({ payrollDmcId: "dmc-1" })
      expect(r.error).toMatch(/1 incomplete duty/)
      expect(r.openDuties?.map((d) => d.id)).toEqual(["b"])
      expect(r.onDutyNow?.id).toBe("a")
      expect(logAuditEvent.mock.calls[0][0]).toMatchObject({ metadata: { openDutyCount: 1 } })
    })
  })
})
