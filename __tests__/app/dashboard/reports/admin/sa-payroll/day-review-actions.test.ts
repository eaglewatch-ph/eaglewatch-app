import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { LedgerSummary } from '@/lib/sa-payroll/duty-ledger'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const logAuditEvent = vi.fn(async (..._a: unknown[]) => {})
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => logAuditEvent(...a),
  AUDIT_ACTIONS: { sa_payroll: { day_reviewed: 'sa_payroll.day_reviewed', day_unreviewed: 'sa_payroll.day_unreviewed' } },
}))
const rateGate = vi.fn(async (..._a: unknown[]) => ({ allowed: true }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: (...a: unknown[]) => rateGate(...a), rateLimitError: () => ({ message: 'slow down' }) }))
const requireAdminSectionEdit = vi.fn()
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: (...a: unknown[]) => requireAdminSectionEdit(...a) }))
let own: { ok: true; ids: Set<string> } | { ok: false } = { ok: true, ids: new Set(['emp-1']) }
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: vi.fn(async () => own),
}))
let dmcRow: { sa_id: string; review_status: string; submitted_at: string | null } | null
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: dmcRow, error: null }) }) }) }) })),
}))
// Every tick / untick is ONE rpc to sa_payroll_apply_day_reviews (the SQL function serialises with Approve; Task 1). The fake records the call and can
// answer with a SQLSTATE error, e.g. 'SP001' = the DMC stopped being pending between the action's gate and the function's row lock.
type RpcCall = { fn: string; args: { p_dmc_id: string; p_reviewer: string; p_upserts: Record<string, unknown>[]; p_delete_dates: string[] } }
const rpcCalls: RpcCall[] = []
let rpcError: { code?: string; message?: string } | null = null
let rpcRev = 1
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: vi.fn(() => true),
  createAdminClient: vi.fn(() => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { payroll_periods: { start_date: '2026-05-01', end_date: '2026-05-03' } }, error: null }) }) }) }),
    rpc: async (fn: string, args: RpcCall['args']) => { rpcCalls.push({ fn, args }); return rpcError ? { data: null, error: rpcError } : { data: rpcRev, error: null } },
  })),
}))
const SUMMARY = { duties: [], openDuties: [], pairableOpenIdx: -1, dayOffs: [], coverUps: [], activities: [], totals: {} } as unknown as LedgerSummary
let strictFingerprint = 'period-fp'
vi.mock('@/lib/sa-payroll/ledger-loader', () => ({
  loadSaPayrollLedgerStrict: vi.fn(async () => { if (strictFingerprint === 'THROW') throw new Error('x'); return { summary: SUMMARY, fingerprint: strictFingerprint } }),
}))
let visits: { ok: true; byDay: Map<string, unknown[]> } | { ok: false } = { ok: true, byDay: new Map() }
vi.mock('@/lib/sa-payroll/day-data', () => ({ loadDayVisits: vi.fn(async () => visits) }))
let reviews: unknown[] = []
vi.mock('@/lib/sa-payroll/day-reviews-read', () => ({ loadDayReviewsForDmc: vi.fn(async () => reviews) }))

import { tickSaPayrollDays, untickSaPayrollDay } from '@/app/dashboard/reports/admin/sa-payroll/[id]/day-review-actions'
import { DAY_FINGERPRINT_VERSION, fingerprintDay } from '@/lib/sa-payroll/day-fingerprint'

const SUBMITTED = '2026-05-04T00:00:00Z'
const fp = (d: string, v: never[] = []) => fingerprintDay(SUMMARY, v, d)
/** What the page rendered: the day fingerprint of each date the admin saw (no visits in the default fixtures). */
const E = (...ds: string[]): Record<string, string> => Object.fromEntries(ds.map((d) => [d, fp(d)]))
const CHANGED_ONE = 'This day changed while you were reading — reload and check again.'
const CHANGED_MANY = 'Some days changed while you were reading — reload and check again.'

describe('tickSaPayrollDays', () => {
  beforeEach(() => {
    rpcCalls.length = 0; rpcError = null; rpcRev = 1; logAuditEvent.mockClear(); rateGate.mockClear()
    dmcRow = { sa_id: 'emp-2', review_status: 'pending', submitted_at: SUBMITTED }
    own = { ok: true, ids: new Set(['emp-1']) }
    strictFingerprint = 'period-fp'
    visits = { ok: true, byDay: new Map() }
    reviews = []
    requireAdminSectionEdit.mockReset().mockResolvedValue({ ok: true, access: { userId: 'user-1' } })
  })

  it('ticks the given days in ONE sa_payroll_apply_day_reviews call with server-computed fingerprints, reviewer = the session user; audited', async () => {
    const r = await tickSaPayrollDays('dmc-1', ['2026-05-01', '2026-05-03'], 'period-fp', E('2026-05-01', '2026-05-03'))
    expect(r).toEqual({ ok: true, data: { ticked: 2, dates: ['2026-05-01', '2026-05-03'] } })
    expect(rpcCalls).toHaveLength(1)
    expect(rpcCalls[0].fn).toBe('sa_payroll_apply_day_reviews')
    expect(rpcCalls[0].args).toMatchObject({ p_dmc_id: 'dmc-1', p_reviewer: 'user-1', p_delete_dates: [] })
    expect(rpcCalls[0].args.p_upserts).toEqual([
      { work_date: '2026-05-01', day_fingerprint: fp('2026-05-01'), day_fingerprint_version: DAY_FINGERPRINT_VERSION },
      { work_date: '2026-05-03', day_fingerprint: fp('2026-05-03'), day_fingerprint_version: DAY_FINGERPRINT_VERSION },
    ])
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'sa_payroll.day_reviewed', resourceType: 'sa_payroll_dmcs', resourceId: 'dmc-1', metadata: { days: 2, mode: 'days' },
    }))
  })
  it('the stored day fingerprint comes from the SERVER-fresh visit rows (an edited finding changes it)', async () => {
    const visit = { source: 'sp_mcdo', id: 'v', workDate: '2026-05-02', storeId: 'det-x', storeName: 'X', guardName: null, arrivedAt: null, departedAt: null, travelMins: null, spentMins: null, checks: {}, ratings: {}, findings: 'edited', label: null }
    visits = { ok: true, byDay: new Map([['2026-05-02', [visit]]]) }
    await tickSaPayrollDays('dmc-1', ['2026-05-02'], 'period-fp', { '2026-05-02': fingerprintDay(SUMMARY, [visit] as never, '2026-05-02') })
    expect(rpcCalls[0].args.p_upserts[0].day_fingerprint).toBe(fingerprintDay(SUMMARY, [visit] as never, '2026-05-02'))
    expect(rpcCalls[0].args.p_upserts[0].day_fingerprint).not.toBe(fp('2026-05-02'))
  })
  it('a date outside the period (or malformed) refuses the WHOLE request', async () => {
    expect(await tickSaPayrollDays('dmc-1', ['2026-05-01', '2026-05-09'], 'period-fp', E('2026-05-01', '2026-05-09'))).toEqual({ error: 'That day is outside this payroll period.' })
    expect(await tickSaPayrollDays('dmc-1', ['not-a-date'], 'period-fp', E('not-a-date'))).toEqual({ error: 'That day is outside this payroll period.' })
    expect(await tickSaPayrollDays('dmc-1', [], 'period-fp', E())).toEqual({ error: 'Pick at least one day to mark reviewed.' })
    expect(rpcCalls).toHaveLength(0)
  })
  it('refuses when the payroll changed since the page loaded (period fingerprint differs): nothing saved', async () => {
    strictFingerprint = 'someone-edited-it'
    expect(await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', E('2026-05-01'))).toEqual({ error: 'Payroll changed while ticking — reload and check again.' })
    expect(rpcCalls).toHaveLength(0)
  })
  it("'all-remaining' is gone: a crafted string is refused, nothing saved", async () => {
    expect(await tickSaPayrollDays('dmc-1', 'all-remaining' as never, 'period-fp', E('2026-05-01'))).toEqual({ error: 'That day is outside this payroll period.' })
    expect(rpcCalls).toHaveLength(0)
  })
  describe('R1-B1: a tick certifies only the day content the admin saw', () => {
    const visit = { source: 'sp_mcdo', id: 'v', workDate: '2026-05-02', storeId: 'det-x', storeName: 'X', guardName: null, arrivedAt: null, departedAt: null, travelMins: null, spentMins: null, checks: {}, ratings: {}, findings: 'B (edited after render)', label: null }
    it('refuses a single day whose fresh fingerprint differs from the rendered one (the SA edited a finding after the page loaded): nothing written, not audited', async () => {
      visits = { ok: true, byDay: new Map([['2026-05-02', [visit]]]) }
      expect(await tickSaPayrollDays('dmc-1', ['2026-05-02'], 'period-fp', E('2026-05-02'))).toEqual({ error: CHANGED_ONE })
      expect(rpcCalls).toHaveLength(0)
      expect(logAuditEvent).not.toHaveBeenCalled()
    })
    it('refuses the WHOLE multi-day tick (all-or-nothing) when any one target changed, with the plural copy', async () => {
      visits = { ok: true, byDay: new Map([['2026-05-02', [visit]]]) }
      expect(await tickSaPayrollDays('dmc-1', ['2026-05-01', '2026-05-02', '2026-05-03'], 'period-fp', E('2026-05-01', '2026-05-02', '2026-05-03'))).toEqual({ error: CHANGED_MANY })
      expect(rpcCalls).toHaveLength(0)
    })
    it('refuses a target the client sent no expected fingerprint for (fail closed), even if other days are fine', async () => {
      expect(await tickSaPayrollDays('dmc-1', ['2026-05-01', '2026-05-02'], 'period-fp', E('2026-05-01'))).toEqual({ error: CHANGED_MANY })
      expect(await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', {})).toEqual({ error: CHANGED_ONE })
      expect(rpcCalls).toHaveLength(0)
    })
    it('an expected fingerprint for a day that is NOT in dates ticks nothing extra: only the listed dates are written', async () => {
      const r = await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', E('2026-05-01', '2026-05-02'))
      expect(r).toEqual({ ok: true, data: { ticked: 1, dates: ['2026-05-01'] } })
      expect(rpcCalls[0].args.p_upserts.map((u) => u.work_date)).toEqual(['2026-05-01'])
    })
    it('succeeds when every fresh fingerprint matches, and stores the SERVER hash (a client string never reaches the rpc)', async () => {
      visits = { ok: true, byDay: new Map([['2026-05-02', [visit]]]) }
      const seen = fingerprintDay(SUMMARY, [visit] as never, '2026-05-02')
      expect(await tickSaPayrollDays('dmc-1', ['2026-05-01', '2026-05-02'], 'period-fp', { '2026-05-01': fp('2026-05-01'), '2026-05-02': seen })).toEqual({ ok: true, data: { ticked: 2, dates: ['2026-05-01', '2026-05-02'] } })
      expect(rpcCalls[0].args.p_upserts.map((u) => u.day_fingerprint)).toEqual([fp('2026-05-01'), seen])
    })
    it('keeps the period-fingerprint check ahead of it (payroll changed -> the payroll copy, not the day copy)', async () => {
      strictFingerprint = 'someone-edited-it'
      expect(await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', E('2026-05-01'))).toEqual({ error: 'Payroll changed while ticking — reload and check again.' })
    })
    it('validates the expected map: not an object, a bad value, a key outside the period or too many keys -> clean refusal, never a TypeError, nothing saved', async () => {
      const bad: unknown[] = [undefined, null, 'x', 7, [], [fp('2026-05-01')], { '2026-05-01': 5 }, { '2026-05-01': 'ABC' }, { '2026-05-01': 'a'.repeat(63) }, { '2026-05-01': fp('2026-05-01').toUpperCase() },
        { '2026-05-01': fp('2026-05-01'), '2026-05-09': fp('2026-05-01') }, { '2026-05-01': fp('2026-05-01'), 'not-a-date': fp('2026-05-01') },
        Object.fromEntries(Array.from({ length: 63 }, (_, i) => [`2026-05-${String(i).padStart(2, '0')}`, fp('2026-05-01')]))]
      for (const b of bad) expect(await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', b as never)).toEqual({ error: 'Reload this page and try again.' })
      expect(rpcCalls).toHaveLength(0)
    })
    it('an inherited key (__proto__ / constructor) never counts as an expected fingerprint', async () => {
      expect(await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', JSON.parse('{"__proto__": "x"}'))).toEqual({ error: 'Reload this page and try again.' })
      expect(rpcCalls).toHaveLength(0)
    })
  })
  it('refuses a DMC that is no longer pending (approved, denied or sent back to draft)', async () => {
    for (const row of [{ review_status: 'approved', submitted_at: SUBMITTED }, { review_status: 'denied', submitted_at: SUBMITTED }, { review_status: 'pending', submitted_at: null }]) {
      dmcRow = { sa_id: 'emp-2', ...row }
      expect(await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', E('2026-05-01'))).toEqual({ error: 'This payroll is no longer pending.' })
    }
    expect(rpcCalls).toHaveLength(0)
  })
  it('INTERLEAVING (order A, the action side): the DMC looked pending at the gate but the approval committed before the row lock -> SP001 from the function -> "no longer pending", not audited', async () => {
    // The real lock + pending check is proven by the two-connection RACE A arm in Task 1; this proves the action maps that refusal and reports it honestly.
    rpcError = { code: 'SP001', message: 'payroll is no longer pending' }
    expect(await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', E('2026-05-01'))).toEqual({ error: 'This payroll is no longer pending.' })
    expect(rpcCalls).toHaveLength(1)                      // the call WAS made: the gate saw "pending", only the function under the lock knew better
    expect(logAuditEvent).not.toHaveBeenCalled()
    rpcError = { code: 'SP002', message: 'payroll dmc not found' }
    expect(await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', E('2026-05-01'))).toEqual({ error: 'Could not load this DMC — try again.' })
  })
  it('a crafted client call (non-array, non-string items, bad shape, absurd length) gets a clean refusal, never a TypeError', async () => {
    const bad: unknown[] = ['2026-05-01', 42, null, { length: 1 }, [42], [null], ['2026-05-01', 7], ['2026-5-1'], ['2026-05-01T00:00:00Z'], Array.from({ length: 63 }, () => '2026-05-01')]
    for (const b of bad) expect(await tickSaPayrollDays('dmc-1', b as never, 'period-fp', E('2026-05-01'))).toEqual({ error: 'That day is outside this payroll period.' })
    expect(rpcCalls).toHaveLength(0)
  })
  it('refuses without reports-admin edit access', async () => {
    requireAdminSectionEdit.mockResolvedValue({ ok: false, error: 'Only admins can review SA payroll.' })
    expect(await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', E('2026-05-01'))).toEqual({ error: 'Only admins can review SA payroll.' })
    expect(rpcCalls).toHaveLength(0)
  })
  it('refuses the approver\'s OWN DMC, and fails closed when the own-record lookup fails', async () => {
    dmcRow = { sa_id: 'emp-1', review_status: 'pending', submitted_at: SUBMITTED }
    expect(await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', E('2026-05-01'))).toEqual({ error: "You can't review your own payroll — another admin has to." })
    own = { ok: false }
    expect(await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', E('2026-05-01'))).toHaveProperty('error')
    expect(rpcCalls).toHaveLength(0)
  })
  it('unreadable visit rows or ledger -> refused, nothing saved (no ticking on incomplete data)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    visits = { ok: false }
    expect(await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', E('2026-05-01'))).toEqual({ error: "Couldn't load this day's visits — try again." })
    visits = { ok: true, byDay: new Map() }
    strictFingerprint = 'THROW'
    expect(await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', E('2026-05-01'))).toEqual({ error: "Couldn't check the payroll data — try again." })
    expect(rpcCalls).toHaveLength(0)
    errSpy.mockRestore()
  })
  it('a failed save gives a fixed message (never the database text) and is not audited', async () => {
    rpcError = { code: '58000', message: 'relation "x" exploded' }
    expect(await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', E('2026-05-01'))).toEqual({ error: 'Could not save the review — try again.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('is rate gated on its OWN day-tick bucket (never the Approve decision bucket)', async () => {
    await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', E('2026-05-01'))
    expect(rateGate).toHaveBeenCalledWith('sa_payroll_day_tick', 'user-1', expect.objectContaining({ resourceType: 'sa_payroll_dmcs', resourceId: 'dmc-1' }))
    expect(rateGate).not.toHaveBeenCalledWith('sa_payroll_decision', expect.anything(), expect.anything())
    rpcCalls.length = 0
    rateGate.mockResolvedValueOnce({ allowed: false })
    expect(await tickSaPayrollDays('dmc-1', ['2026-05-01'], 'period-fp', E('2026-05-01'))).toEqual({ error: 'slow down' })
    expect(rpcCalls).toHaveLength(0)
  })
})

describe('untickSaPayrollDay', () => {
  beforeEach(() => {
    rpcCalls.length = 0; rpcError = null; rpcRev = 1; logAuditEvent.mockClear(); rateGate.mockClear()
    dmcRow = { sa_id: 'emp-2', review_status: 'pending', submitted_at: SUBMITTED }
    own = { ok: true, ids: new Set(['emp-1']) }
    requireAdminSectionEdit.mockReset().mockResolvedValue({ ok: true, access: { userId: 'user-1' } })
  })
  it("deletes only the caller's own row for that day; audited", async () => {
    expect(await untickSaPayrollDay('dmc-1', '2026-05-02')).toEqual({ ok: true, data: { date: '2026-05-02' } })
    expect(rpcCalls).toHaveLength(1)
    expect(rpcCalls[0].args).toEqual({ p_dmc_id: 'dmc-1', p_reviewer: 'user-1', p_upserts: [], p_delete_dates: ['2026-05-02'] })   // the reviewer is the SESSION user: only their own row can go
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'sa_payroll.day_unreviewed', resourceId: 'dmc-1', metadata: { date: '2026-05-02' } }))
  })
  it('is rate gated on the day-tick limiter (NOT the Approve decision bucket), and a non-string date is refused cleanly', async () => {
    expect(await untickSaPayrollDay('dmc-1', '2026-05-02')).toHaveProperty('ok', true)
    expect(rateGate).toHaveBeenCalledWith('sa_payroll_day_tick', 'user-1', expect.objectContaining({ resourceType: 'sa_payroll_dmcs', resourceId: 'dmc-1' }))
    expect(rateGate).not.toHaveBeenCalledWith('sa_payroll_decision', expect.anything(), expect.anything())
    rpcCalls.length = 0
    rateGate.mockResolvedValueOnce({ allowed: false })
    expect(await untickSaPayrollDay('dmc-1', '2026-05-02')).toEqual({ error: 'slow down' })
    expect(await untickSaPayrollDay('dmc-1', 42 as never)).toEqual({ error: 'That day is outside this payroll period.' })
    expect(rpcCalls).toHaveLength(0)
  })
  it('fails closed when the own-record lookup fails (nothing saved)', async () => {
    own = { ok: false }
    expect(await untickSaPayrollDay('dmc-1', '2026-05-02')).toHaveProperty('error')
    expect(rpcCalls).toHaveLength(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('an approval that committed after the gate -> SP001 -> "no longer pending" (the untick is refused too, nothing audited)', async () => {
    rpcError = { code: 'SP001', message: 'payroll is no longer pending' }
    expect(await untickSaPayrollDay('dmc-1', '2026-05-02')).toEqual({ error: 'This payroll is no longer pending.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('refuses a non-pending DMC, a day outside the period, no edit access, and the own DMC', async () => {
    dmcRow = { sa_id: 'emp-2', review_status: 'approved', submitted_at: SUBMITTED }
    expect(await untickSaPayrollDay('dmc-1', '2026-05-02')).toEqual({ error: 'This payroll is no longer pending.' })
    dmcRow = { sa_id: 'emp-2', review_status: 'pending', submitted_at: SUBMITTED }
    expect(await untickSaPayrollDay('dmc-1', '2026-06-02')).toEqual({ error: 'That day is outside this payroll period.' })
    requireAdminSectionEdit.mockResolvedValue({ ok: false, error: 'Only admins can review SA payroll.' })
    expect(await untickSaPayrollDay('dmc-1', '2026-05-02')).toHaveProperty('error')
    requireAdminSectionEdit.mockResolvedValue({ ok: true, access: { userId: 'user-1' } })
    dmcRow = { sa_id: 'emp-1', review_status: 'pending', submitted_at: SUBMITTED }
    expect(await untickSaPayrollDay('dmc-1', '2026-05-02')).toHaveProperty('error')
    expect(rpcCalls).toHaveLength(0)
  })
})
