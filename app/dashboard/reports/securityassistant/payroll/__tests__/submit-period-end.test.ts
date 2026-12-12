// The SA themself cannot submit before the period's LAST day (PHT): a submitted period is settled, so the DB guards then refuse
// every sound-off and inspection dated in it. An admin submitting on behalf (elevated) is never gated. The refusal is plain
// fixed copy: no audit row (the queue pill reads submit_refused rows as open duties), no ledger read, no RPC.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const captureMessage = vi.fn((..._a: unknown[]) => 'event-id')
vi.mock('@sentry/nextjs', () => ({ captureMessage: (...a: unknown[]) => captureMessage(...a) }))
const logAuditEvent = vi.fn(async (..._a: unknown[]) => {})
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => logAuditEvent(...a),
  AUDIT_ACTIONS: { sa_payroll: { submitted: 'sa_payroll.submitted', submit_refused: 'sa_payroll.submit_refused', submit_restamped: 'sa_payroll.submit_restamped', withdrawn: 'w', coverup_reviewed: 'c' } },
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'rate limited' }),
}))

const authorizeDmcSubmit = vi.fn()
vi.mock('@/lib/sa-payroll/dmc-write-authority', () => ({ authorizeDmcSubmit: (...a: unknown[]) => authorizeDmcSubmit(...a) }))

const loadSaPayrollLedgerStrict = vi.fn()
vi.mock('@/lib/sa-payroll/ledger-loader', () => ({
  loadSaPayrollLedgerStrict: (...a: unknown[]) => loadSaPayrollLedgerStrict(...a),
  LedgerUnavailableError: class LedgerUnavailableError extends Error {},
}))

const sessionClient = {
  auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } } })) },
  from: vi.fn(() => ({
    select: vi.fn(() => ({
      eq: vi.fn(() => ({
        maybeSingle: vi.fn(async () => ({
          data: { id: 'dmc-1', sa_id: 'emp-1', payroll_period_id: 'per-1', submitted_at: null, payroll_periods: { start_date: '2026-11-01', end_date: '2026-11-15' } },
          error: null,
        })),
      })),
    })),
  })),
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => sessionClient) }))

// The tracked submit answers {status, submitted_at}.
const tracked = (status: string | null) => ({ data: { status, submitted_at: '2026-11-15T01:00:00.123456+00:00' }, error: null })
const adminRpc = vi.fn(async (..._a: unknown[]): Promise<{ data: unknown; error: { message: string } | null }> => tracked('submitted'))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => ({ rpc: adminRpc }) }))

// Control "today" without touching the rest of the PHT helpers.
let today = '2026-11-04'
vi.mock('@/lib/datetime/pht', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/datetime/pht')>()),
  todayPHT: () => today,
}))

import { submitPayrollForApproval } from '../actions'
import { submitTooEarlyMessage } from '@/lib/sa-payroll/submit-outcome'

const clean = {
  summary: { openDuties: [], totals: { openDutyCount: 0, bucketMins: { mcdo: 630, operation: 1200, admin: 75 } } },
  fingerprint: 'f'.repeat(64), fingerprintVersion: 1,
}

beforeEach(() => {
  today = '2026-11-04'
  logAuditEvent.mockClear(); adminRpc.mockClear()
  captureMessage.mockReset().mockReturnValue('event-id')
  adminRpc.mockResolvedValue(tracked('submitted'))
  authorizeDmcSubmit.mockReset().mockResolvedValue({ ok: true, elevated: false })
  loadSaPayrollLedgerStrict.mockReset().mockResolvedValue(clean)
})

describe('submitPayrollForApproval — not before the period\'s last day', () => {
  it('the SA themself on Nov 4 for Nov 1-15: refused with the too-early copy; no ledger read, no RPC, no audit row', async () => {
    const r = await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })
    expect(r).toEqual({ error: submitTooEarlyMessage('2026-11-15') })
    expect(r.error).toContain('Nov 15')
    expect(loadSaPayrollLedgerStrict).not.toHaveBeenCalled()
    expect(adminRpc).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('the day before the last day is still refused', async () => {
    today = '2026-11-14'
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ error: submitTooEarlyMessage('2026-11-15') })
    expect(adminRpc).not.toHaveBeenCalled()
  })

  it('the SA on the last day: proceeds to the RPC', async () => {
    today = '2026-11-15'
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
    expect(adminRpc).toHaveBeenCalledWith('submit_sa_payroll_dmc_tracked', expect.objectContaining({ p_dmc_id: 'dmc-1' }))
  })

  it('the SA after the last day: proceeds to the RPC', async () => {
    today = '2026-11-20'
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
    expect(adminRpc).toHaveBeenCalledTimes(1)
  })

  it('an elevated admin submitting on behalf before the last day is never gated; the audit says onBehalf', async () => {
    authorizeDmcSubmit.mockResolvedValue({ ok: true, elevated: true })
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
    expect(adminRpc).toHaveBeenCalledTimes(1)
    expect(logAuditEvent.mock.calls[0][0]).toMatchObject({
      action: 'sa_payroll.submitted',
      metadata: { onBehalf: true, periodEnd: '2026-11-15' },
    })
  })

  it('an admin submitting their OWN SA record (elevated false) is gated like any SA', async () => {
    authorizeDmcSubmit.mockResolvedValue({ ok: true, elevated: false })
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ error: submitTooEarlyMessage('2026-11-15') })
  })
})

describe('submitPayrollForApproval — the DB backstop refusing too_early alerts Sentry', () => {
  // The app gate passes (today is the last day) and the RPC still says too_early: a gate bug or the admin-on-a-second-SA-row case.
  beforeEach(() => { today = '2026-11-15'; adminRpc.mockResolvedValue(tracked('too_early')) })

  it('captures exactly one warning message with only the allowlisted ids and returns the same error as the app gate', async () => {
    const r = await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })
    expect(r).toEqual({ error: submitTooEarlyMessage('2026-11-15') })
    expect(captureMessage).toHaveBeenCalledTimes(1)
    expect(captureMessage).toHaveBeenCalledWith('[sa-payroll] submit: database refused too_early after the app gate passed', {
      level: 'warning',
      fingerprint: ['sa-payroll-submit-too-early-backstop'],
      tags: { area: 'sa_payroll_submit' },
      extra: { dmcId: 'dmc-1', payrollPeriodId: 'per-1', periodEnd: '2026-11-15', onBehalf: false },
    })
  })

  it('an elevated admin submitting on behalf reports onBehalf true', async () => {
    authorizeDmcSubmit.mockResolvedValue({ ok: true, elevated: true })
    await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })
    expect(captureMessage.mock.calls[0][1]).toMatchObject({ extra: { onBehalf: true } })
  })

  it('a Sentry failure never changes what the user gets', async () => {
    captureMessage.mockImplementation(() => { throw new Error('sentry down') })
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ error: submitTooEarlyMessage('2026-11-15') })
  })

  it('other outcomes capture nothing: submitted, already_submitted, an unknown outcome, an RPC error, and the app gate\'s own refusal', async () => {
    adminRpc.mockResolvedValue(tracked('submitted'))
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ ok: true })
    adminRpc.mockResolvedValue(tracked('already_submitted'))
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toHaveProperty('error')
    adminRpc.mockResolvedValue(tracked('something_new'))
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toHaveProperty('error')
    adminRpc.mockResolvedValue({ data: null, error: { message: 'x' } })
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toHaveProperty('error')
    today = '2026-11-04' // the app gate refuses before the RPC
    expect(await submitPayrollForApproval({ payrollDmcId: 'dmc-1' })).toEqual({ error: submitTooEarlyMessage('2026-11-15') })
    expect(captureMessage).not.toHaveBeenCalled()
  })
})
