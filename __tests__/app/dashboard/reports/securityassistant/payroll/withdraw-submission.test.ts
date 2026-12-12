// withdrawPayrollSubmission: the SA un-submits their OWN pending submission to
// edit and resubmit. Owner-only (alias-aware, admins use send back), pending +
// submitted only, service-role write (PR S's trigger blocks session UPDATEs)
// with a compare-and-set on the read state.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const logAuditEvent = vi.fn(async (..._a: unknown[]) => {})
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => logAuditEvent(...a),
  AUDIT_ACTIONS: { sa_payroll: { withdrawn: 'sa_payroll.withdrawn', coverup_reviewed: 'c' } },
}))
vi.mock('@/lib/sa-payroll/ledger-loader', () => ({ loadSaPayrollLedger: vi.fn() }))
vi.mock('@/lib/sa-payroll/dmc-write-authority', () => ({ authorizeDmcSubmit: vi.fn(), DMC_AUTHORITY_UNCONFIRMED: 'Could not confirm your access — try again.' }))

let ownEmployeeId: string | null
let employeeLink: 'ok' | 'failed' | 'none' = 'ok'
vi.mock('@/lib/auth', () => ({ findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => (employeeLink === 'ok' ? { employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false } : { employeeId: null, readFailed: employeeLink === 'failed' }), findEmployeeIdForUser: vi.fn(async () => ownEmployeeId) }))

const SUBMITTED = '2026-05-16T00:00:00Z'
let dmcResult: { data: Record<string, unknown> | null; error: { message: string } | null }
const sessionWrites: string[] = []
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } } })) },
    from: vi.fn(() => ({
      select: () => ({ eq: () => ({ single: async () => dmcResult, maybeSingle: async () => dmcResult }) }),
      update: () => { sessionWrites.push('update'); throw new Error('session UPDATE must not be used') },
    })),
  })),
}))

type Filter = [string, string, unknown]
const adminWrites: { patch: Record<string, unknown>; filters: Filter[] }[] = []
let returned: { id: string }[] = [{ id: 'dmc-1' }]
let hasAdmin = true
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: vi.fn(() => hasAdmin),
  createAdminClient: vi.fn(() => ({
    from: vi.fn(() => ({
      update: vi.fn((patch: Record<string, unknown>) => {
        const filters: Filter[] = []
        const b: any = {}
        for (const op of ['eq', 'is', 'not']) b[op] = (c: string, v: unknown) => { filters.push([op, c, v]); return b }
        b.select = async () => { adminWrites.push({ patch, filters }); return { data: returned, error: null } }
        return b
      }),
    })),
  })),
}))

import { withdrawPayrollSubmission } from '@/app/dashboard/reports/securityassistant/payroll/actions'

describe('withdrawPayrollSubmission', () => {
  beforeEach(() => {
    adminWrites.length = 0; sessionWrites.length = 0; logAuditEvent.mockClear()
    dmcResult = { data: { id: 'dmc-1', sa_id: 'emp-1', review_status: 'pending', submitted_at: SUBMITTED }, error: null }
    ownEmployeeId = 'emp-1'
    returned = [{ id: 'dmc-1' }]
    hasAdmin = true
  })

  it('the owner withdraws a pending submitted DMC: submitted_at -> null via service role, CAS on read state, audited', async () => {
    expect(await withdrawPayrollSubmission({ payrollDmcId: 'dmc-1' })).toEqual({})
    expect(adminWrites).toHaveLength(1)
    // back to draft: submitted_at cleared and the stale submit-computed totals reset
    // (NOT NULL DEFAULT 0 columns); reviewer fields untouched
    expect(adminWrites[0].patch).toEqual({ submitted_at: null, total_mcdo_hours: 0, total_operation_hours: 0, total_admin_hours: 0 })
    expect(adminWrites[0].filters).toContainEqual(['eq', 'id', 'dmc-1'])
    expect(adminWrites[0].filters).toContainEqual(['eq', 'review_status', 'pending'])
    expect(adminWrites[0].filters.some((f) => f[0] === 'not' && f[1] === 'submitted_at')).toBe(true)
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'sa_payroll.withdrawn', resourceId: 'dmc-1' }))
    expect(sessionWrites).toHaveLength(0)
  })

  it('a linked-login owner (resolver says this account IS the DMC\'s SA) may withdraw', async () => {
    ownEmployeeId = 'emp-1' // user_id belongs to someone else; alias resolution found emp-1
    expect(await withdrawPayrollSubmission({ payrollDmcId: 'dmc-1' })).toEqual({})
  })

  it('refuses a foreign SA, with NO write', async () => {
    ownEmployeeId = 'emp-9'
    expect((await withdrawPayrollSubmission({ payrollDmcId: 'dmc-1' })).error).toMatch(/your own/i)
    expect(adminWrites).toHaveLength(0)
  })

  it('refuses an admin who is not the owner (admins use send back)', async () => {
    ownEmployeeId = null
    expect((await withdrawPayrollSubmission({ payrollDmcId: 'dmc-1' })).error).toMatch(/your own/i)
    expect(adminWrites).toHaveLength(0)
  })

  it('refuses an approved DMC', async () => {
    dmcResult = { data: { id: 'dmc-1', sa_id: 'emp-1', review_status: 'approved', submitted_at: SUBMITTED }, error: null }
    expect((await withdrawPayrollSubmission({ payrollDmcId: 'dmc-1' })).error).toMatch(/approved/i)
    expect(adminWrites).toHaveLength(0)
  })

  it('refuses a denied DMC', async () => {
    dmcResult = { data: { id: 'dmc-1', sa_id: 'emp-1', review_status: 'denied', submitted_at: SUBMITTED }, error: null }
    expect((await withdrawPayrollSubmission({ payrollDmcId: 'dmc-1' })).error).toBeTruthy()
    expect(adminWrites).toHaveLength(0)
  })

  it('refuses a DMC that was never submitted', async () => {
    dmcResult = { data: { id: 'dmc-1', sa_id: 'emp-1', review_status: 'pending', submitted_at: null }, error: null }
    expect((await withdrawPayrollSubmission({ payrollDmcId: 'dmc-1' })).error).toMatch(/not submitted/i)
    expect(adminWrites).toHaveLength(0)
  })

  it('a 0-row CAS (admin approved first) gives the stale message, not success', async () => {
    returned = []
    expect((await withdrawPayrollSubmission({ payrollDmcId: 'dmc-1' })).error).toMatch(/changed|refresh/i)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('fails closed when the DMC is unreadable / missing / no service role', async () => {
    dmcResult = { data: null, error: { message: 'x' } }
    expect((await withdrawPayrollSubmission({ payrollDmcId: 'dmc-1' })).error).toBeTruthy()
    dmcResult = { data: null, error: null }
    expect((await withdrawPayrollSubmission({ payrollDmcId: 'dmc-1' })).error).toMatch(/not found/i)
    dmcResult = { data: { id: 'dmc-1', sa_id: 'emp-1', review_status: 'pending', submitted_at: SUBMITTED }, error: null }
    hasAdmin = false
    expect((await withdrawPayrollSubmission({ payrollDmcId: 'dmc-1' })).error).toBeTruthy()
    expect(adminWrites).toHaveLength(0)
  })
})

// #2096: a failed employees read is "could not confirm" (retry), never "you can only withdraw your own payroll".
describe('withdrawPayrollSubmission: employee-link read failure', () => {
  const pending = { data: { id: 'dmc-1', sa_id: 'sa-1', review_status: 'pending', submitted_at: SUBMITTED }, error: null }
  it('a failed read answers "try again" and writes nothing', async () => {
    employeeLink = 'failed'; dmcResult = pending; adminWrites.length = 0
    try {
      expect(await withdrawPayrollSubmission({ payrollDmcId: 'dmc-1' })).toEqual({ error: 'Could not confirm your access — try again.' })
      expect(adminWrites).toHaveLength(0)
    } finally { employeeLink = 'ok' }
  })
  it('a genuine no-link keeps its message', async () => {
    employeeLink = 'none'; dmcResult = pending; adminWrites.length = 0
    try {
      expect(await withdrawPayrollSubmission({ payrollDmcId: 'dmc-1' })).toEqual({ error: 'You can only withdraw your own payroll.' })
      expect(adminWrites).toHaveLength(0)
    } finally { employeeLink = 'ok' }
  })
})
