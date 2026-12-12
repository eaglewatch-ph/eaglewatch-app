import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}), AUDIT_ACTIONS: { sa_payroll: {} } }))
vi.mock('@/lib/sa-payroll/ledger-loader', () => ({ loadSaPayrollLedger: vi.fn() }))
vi.mock('@/lib/sa-payroll/dmc-write-authority', () => ({ authorizeDmcSubmit: vi.fn(), DMC_AUTHORITY_UNCONFIRMED: 'Could not confirm your access — try again.' }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => true), createAdminClient: vi.fn() }))

const requireAdminSectionEdit = vi.fn()
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: (...a: unknown[]) => requireAdminSectionEdit(...a),
}))

let roles: string[] = []
let ownsRecord = false
// What findEmployeeIdForUser resolves (null for an ambiguous alias) — the resolver
// saveCellOverride / submit use via authorizeDmcSubmit.
let resolvedId: string | null = null
let employeeLink: 'ok' | 'failed' | 'none' = 'ok'
vi.mock('@/lib/auth', () => ({ findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => (employeeLink === 'ok' ? { employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false } : { employeeId: null, readFailed: employeeLink === 'failed' }), findEmployeeIdForUser: vi.fn(async () => resolvedId) }))
const insert = vi.fn()
const loadWindowDmc = vi.fn()
vi.mock('@/lib/sa-payroll/window-dmc', () => ({ loadWindowDmc: (...a: unknown[]) => loadWindowDmc(...a) }))
let insertResult: { id: string } | null = { id: 'dmc-new' }
let insertError: { code: string; message: string } | null = null
let periodRead: { data: unknown; error: unknown } = { data: { start_date: '2026-05-01', end_date: '2026-05-15' }, error: null }
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } } })) },
    from: vi.fn((table: string) => {
      if (table === 'profiles') return { select: () => ({ eq: () => ({ single: async () => ({ data: { roles } }) }) }) }
      if (table === 'employees') return { select: () => ({ eq: () => ({ or: () => ({ maybeSingle: async () => ({ data: ownsRecord ? { id: 'emp-1' } : null }) }) }) }) }
      if (table === 'payroll_periods') return { select: () => ({ eq: () => ({ maybeSingle: async () => periodRead }) }) }
      return {
        select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }) }),
        insert: (...a: unknown[]) => { insert(...a); return { select: () => ({ single: async () => ({ data: insertResult, error: insertError }) }) } },
      }
    }),
  })),
}))

import { ensureSaPayrollDmc } from '@/app/dashboard/reports/securityassistant/payroll/actions'

describe('ensureSaPayrollDmc', () => {
  beforeEach(() => {
    insert.mockClear()
    insertResult = { id: 'dmc-new' }
    insertError = null
    loadWindowDmc.mockReset().mockResolvedValue({ ok: true, dmc: null })
    periodRead = { data: { start_date: '2026-05-01', end_date: '2026-05-15' }, error: null }
    roles = ['security_assistant', 'supervisor']
    ownsRecord = false
    resolvedId = null
    requireAdminSectionEdit.mockReset().mockResolvedValue({ ok: false, error: 'Only admins can x' })
  })

  it("an SA carrying the supervisor role cannot create a DMC for another SA's record", async () => {
    const r = await ensureSaPayrollDmc({ saId: 'emp-2', payrollPeriodId: 'p-1' })
    expect(r.error).toBeTruthy()
    expect(insert).not.toHaveBeenCalled()
  })
  it('an SA creates a draft for their own record', async () => {
    ownsRecord = true
    resolvedId = 'emp-1'
    expect(await ensureSaPayrollDmc({ saId: 'emp-1', payrollPeriodId: 'p-1' })).toEqual({ id: 'dmc-new' })
    expect(insert).toHaveBeenCalledTimes(1)
  })
  it("ambiguous alias: when the shared resolver cannot pin the account to this SA, ensure refuses too (no create-then-refused-write split)", async () => {
    ownsRecord = true // the old .or(aliasMatchOr) query would still match
    resolvedId = null
    const r = await ensureSaPayrollDmc({ saId: 'emp-1', payrollPeriodId: 'p-1' })
    expect(r.error).toBeTruthy()
    expect(insert).not.toHaveBeenCalled()
  })
  it("an admin with reports-admin edit may create one for another SA", async () => {
    roles = ['admin']
    requireAdminSectionEdit.mockResolvedValue({ ok: true, access: { userId: 'user-1' } })
    expect(await ensureSaPayrollDmc({ saId: 'emp-2', payrollPeriodId: 'p-1' })).toEqual({ id: 'dmc-new' })
  })
  describe('resolves by WINDOW, not by period id (twin payroll_periods rows)', () => {
    const TWIN = {
      id: 'twin-1', payroll_period_id: 'p-OTHER-TWIN', review_status: 'pending', submitted_at: null,
      reviewer_notes: null, reviewed_at: null, created_at: '2026-05-01T00:00:00Z',
    }
    beforeEach(() => { ownsRecord = true; resolvedId = 'emp-1' })

    it('a DMC exists under the OTHER twin period id → returns it, no INSERT', async () => {
      loadWindowDmc.mockResolvedValue({ ok: true, dmc: TWIN })
      expect(await ensureSaPayrollDmc({ saId: 'emp-1', payrollPeriodId: 'p-1' })).toEqual({ id: 'twin-1' })
      expect(insert).not.toHaveBeenCalled()
    })
    it("looks up with the SA and the requested period's start/end dates (not its id)", async () => {
      await ensureSaPayrollDmc({ saId: 'emp-1', payrollPeriodId: 'p-1' })
      expect(loadWindowDmc).toHaveBeenCalledTimes(1)
      expect(loadWindowDmc.mock.calls[0][1]).toEqual({ saId: 'emp-1', periodStart: '2026-05-01', periodEnd: '2026-05-15' })
    })
    it('the window read fails → generic error, and NO insert (a failed read is not "no DMC yet")', async () => {
      loadWindowDmc.mockResolvedValue({ ok: false })
      expect(await ensureSaPayrollDmc({ saId: 'emp-1', payrollPeriodId: 'p-1' })).toEqual({ error: 'Could not start this DMC — try again.' })
      expect(insert).not.toHaveBeenCalled()
    })
    it('the period cannot be read → generic error, no window lookup, no insert', async () => {
      periodRead = { data: null, error: { message: 'boom' } }
      expect(await ensureSaPayrollDmc({ saId: 'emp-1', payrollPeriodId: 'p-1' })).toEqual({ error: 'Could not start this DMC — try again.' })
      expect(loadWindowDmc).not.toHaveBeenCalled()
      expect(insert).not.toHaveBeenCalled()
    })
    it('an unknown period id (no row) → generic error, no insert', async () => {
      periodRead = { data: null, error: null }
      expect(await ensureSaPayrollDmc({ saId: 'emp-1', payrollPeriodId: 'p-gone' })).toEqual({ error: 'Could not start this DMC — try again.' })
      expect(insert).not.toHaveBeenCalled()
    })
    it('insert loses a race → re-reads BY WINDOW and returns the winner (possibly a twin row)', async () => {
      insertResult = null
      loadWindowDmc.mockResolvedValueOnce({ ok: true, dmc: null }).mockResolvedValueOnce({ ok: true, dmc: TWIN })
      expect(await ensureSaPayrollDmc({ saId: 'emp-1', payrollPeriodId: 'p-1' })).toEqual({ id: 'twin-1' })
      expect(insert).toHaveBeenCalledTimes(1)
      expect(loadWindowDmc).toHaveBeenCalledTimes(2)
    })
    it("REGRESSION PIN: the twin-window trigger refuses the insert (23505) → re-reads BY WINDOW and returns the WINNER's id, not an error", async () => {
      // Regression pin, not fail-first: this passes on the pre-trigger code too (ensure already
      // re-reads on ANY insert failure). The fail-first proof for the trigger itself is the SQL
      // arms (scripts/sql-arms/20261005150000-sa-payroll-dmc-window-unique.mjs).
      // The loser of a twin race (different period ids, same dates) is refused by
      // sa_payroll_dmc_window_guard with 23505. ensure must treat that exactly like
      // a lost unique-constraint race: the row the winner committed is THE DMC.
      insertResult = null
      insertError = { code: '23505', message: 'This Security Assistant already has a payroll DMC for the 2026-05-01 to 2026-05-15 window (under the twin payroll period); there is one DMC per SA per window.' }
      loadWindowDmc.mockResolvedValueOnce({ ok: true, dmc: null }).mockResolvedValueOnce({ ok: true, dmc: TWIN })
      expect(await ensureSaPayrollDmc({ saId: 'emp-1', payrollPeriodId: 'p-1' })).toEqual({ id: 'twin-1' })
      expect(insert).toHaveBeenCalledTimes(1)
      expect(loadWindowDmc).toHaveBeenCalledTimes(2)
      expect(loadWindowDmc.mock.calls[1][1]).toEqual({ saId: 'emp-1', periodStart: '2026-05-01', periodEnd: '2026-05-15' })
    })
    it('insert fails and the re-read finds nothing → generic error', async () => {
      insertResult = null
      expect(await ensureSaPayrollDmc({ saId: 'emp-1', payrollPeriodId: 'p-1' })).toEqual({ error: 'Could not start this DMC — try again.' })
    })
  })
})

// #2096: a failed employees read is "could not confirm" (retry), not "not your DMC", and never falls through to the admin gate.
describe('ensureSaPayrollDmc: employee-link read failure', () => {
  beforeEach(() => { insert.mockClear(); requireAdminSectionEdit.mockClear(); resolvedId = null })
  it('a failed read answers "try again", asks no admin gate and inserts nothing', async () => {
    employeeLink = 'failed'
    try {
      expect(await ensureSaPayrollDmc({ saId: 'emp-1', payrollPeriodId: 'p-1' })).toEqual({ error: 'Could not confirm your access — try again.' })
      expect(requireAdminSectionEdit).not.toHaveBeenCalled()
      expect(insert).not.toHaveBeenCalled()
    } finally { employeeLink = 'ok' }
  })
  it('a genuine no-link still falls to the admin gate and keeps its message', async () => {
    employeeLink = 'none'
    try {
      expect(await ensureSaPayrollDmc({ saId: 'emp-1', payrollPeriodId: 'p-1' })).toEqual({ error: 'You can only start your own DMC.' })
      expect(requireAdminSectionEdit).toHaveBeenCalled()
    } finally { employeeLink = 'ok' }
  })
})
