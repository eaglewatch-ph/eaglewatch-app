// saveCellOverride used to rely on RLS alone, and the prod INSERT policy admits
// "own DMC OR any supervisor/admin" — so any field supervisor could write
// override labels into ANY SA's DMC. It now loads the DMC and runs the same
// authorizeDmcSubmit check as submitPayrollForApproval before it touches a row.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}), AUDIT_ACTIONS: { sa_payroll: {} } }))
vi.mock('@/lib/sa-payroll/ledger-loader', () => ({ loadSaPayrollLedger: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => true), createAdminClient: vi.fn(() => ({})) }))

const authorizeDmcSubmit = vi.fn()
vi.mock('@/lib/sa-payroll/dmc-write-authority', () => ({
  DMC_AUTHORITY_UNCONFIRMED: 'Could not confirm your access — try again.',
  authorizeDmcSubmit: (...a: unknown[]) => authorizeDmcSubmit(...a),
}))

let dmcResult: { data: Record<string, unknown> | null; error: { message: string } | null }
const dmcReads: string[] = []
// Writes go through ONE call (sa_payroll_replace_cell_overrides, 20261002090200).
const replaces: Array<{ fn: string; args: Record<string, unknown> }> = []
const session = {
  auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } } })) },
  from: vi.fn((table: string) => {
    if (table === 'sa_payroll_dmcs') {
      const read = async () => dmcResult
      return { select: vi.fn(() => ({ eq: vi.fn((_c: string, id: string) => { dmcReads.push(id); return { single: read, maybeSingle: read } }) })) }
    }
    throw new Error(`unexpected table read: ${table}`)
  }),
  rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => { replaces.push({ fn, args }); return { error: null } }),
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => session) }))

import { saveCellOverride } from '@/app/dashboard/reports/securityassistant/payroll/actions'

const input = {
  payrollDmcId: 'dmc-2', cellDate: '2026-05-04', cellHourStart: '08:00', cellHourEnd: '10:00',
  originalValue: 'Idle', overrideValue: 'Inspection', reason: 'forgot to log',
}

describe('saveCellOverride ownership', () => {
  beforeEach(() => {
    dmcReads.length = 0; replaces.length = 0
    dmcResult = { data: { sa_id: 'emp-2', submitted_at: null, review_status: 'pending' }, error: null }
    authorizeDmcSubmit.mockReset().mockResolvedValue({ ok: true, elevated: false })
  })

  it("allows the SA's own DMC: authority asked about THAT DMC's SA, rows written", async () => {
    expect(await saveCellOverride(input)).toEqual({})
    expect(authorizeDmcSubmit).toHaveBeenCalledWith(session, 'user-1', 'emp-2')
    expect(replaces).toEqual([{ fn: 'sa_payroll_replace_cell_overrides', args: {
      p_payroll_dmc_id: 'dmc-2', p_cell_date: '2026-05-04', p_start_hour: 8, p_end_hour: 10,
      p_original_value: 'Idle', p_override_value: 'Inspection', p_reason: 'forgot to log',
    } }])
  })

  // The authority's own `error` is the SUBMIT wording; a cell edit maps by `reason` to edit wording and never echoes it.
  it.each([
    ['unconfirmed', 'Could not confirm your access — try again.', 'Could not confirm your access — try again.'],
    ['not_authorised', 'Not authorised to submit SA payroll.', 'Not authorised to edit SA payroll.'],
    ['no_sa_record', 'No Security Assistant record is linked to your account.', 'No Security Assistant record is linked to your account.'],
    ['not_own', 'You can only submit your own payroll.', 'You can only edit your own payroll.'],
  ])('a %s refusal gets the cell-edit wording with NO write', async (reason, submitError, editError) => {
    authorizeDmcSubmit.mockResolvedValue({ ok: false, reason, error: submitError })
    expect(await saveCellOverride(input)).toEqual({ error: editError })
    expect(replaces).toHaveLength(0)
  })

  it('an elevated admin (authority ok, elevated) may write on behalf of an SA', async () => {
    authorizeDmcSubmit.mockResolvedValue({ ok: true, elevated: true })
    expect(await saveCellOverride(input)).toEqual({})
    expect(replaces).toHaveLength(1)
  })

  it('fails closed when the DMC cannot be read (error): no authority call, no writes', async () => {
    dmcResult = { data: null, error: { message: 'boom' } }
    const r = await saveCellOverride(input)
    expect(r.error).toBeTruthy()
    expect(authorizeDmcSubmit).not.toHaveBeenCalled()
    expect(replaces).toHaveLength(0)
  })

  it('fails closed when the DMC does not exist', async () => {
    dmcResult = { data: null, error: null }
    const r = await saveCellOverride(input)
    expect(r.error).toMatch(/not found/i)
    expect(replaces).toHaveLength(0)
  })

  describe('server-side edit lock (same rule as the UI)', () => {
    const refused = async (row: Record<string, unknown>, re: RegExp) => {
      dmcResult = { data: { sa_id: 'emp-2', ...row }, error: null }
      const r = await saveCellOverride(input)
      expect(r.error).toMatch(re)
      expect(replaces).toHaveLength(0)
    }
    it('refuses a submitted-pending DMC (even for an authorised caller), no write', () =>
      refused({ review_status: 'pending', submitted_at: '2026-05-16T00:00:00Z' }, /withdraw/i))
    it('refuses an approved DMC', () =>
      refused({ review_status: 'approved', submitted_at: '2026-05-16T00:00:00Z' }, /approved/i))
    it('an elevated admin is locked out too', async () => {
      authorizeDmcSubmit.mockResolvedValue({ ok: true, elevated: true })
      await refused({ review_status: 'pending', submitted_at: '2026-05-16T00:00:00Z' }, /withdraw/i)
    })
    it('allows a denied DMC (matches the UI)', async () => {
      dmcResult = { data: { sa_id: 'emp-2', review_status: 'denied', submitted_at: '2026-05-16T00:00:00Z' }, error: null }
      expect(await saveCellOverride(input)).toEqual({})
      expect(replaces).toHaveLength(1)
    })
    it('allows a draft', async () => {
      expect(await saveCellOverride(input)).toEqual({})
      expect(replaces).toHaveLength(1)
    })
    it('a foreign caller still gets the ownership refusal, not the lock state', async () => {
      authorizeDmcSubmit.mockResolvedValue({ ok: false, reason: 'not_own', error: 'x' })
      dmcResult = { data: { sa_id: 'emp-2', review_status: 'approved', submitted_at: '2026-05-16T00:00:00Z' }, error: null }
      expect((await saveCellOverride(input)).error).toMatch(/your own/i)
    })
  })

  it('still validates input before reading anything', async () => {
    expect((await saveCellOverride({ ...input, reason: '  ' })).error).toMatch(/reason/i)
    expect(dmcReads).toHaveLength(0)
  })
})
