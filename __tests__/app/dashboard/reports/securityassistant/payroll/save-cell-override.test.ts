import { describe, it, expect, vi, beforeEach } from 'vitest'

const revalidatePath = vi.fn()
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}), AUDIT_ACTIONS: { sa_payroll: {} } }))
vi.mock('@/lib/sa-payroll/ledger-loader', () => ({ loadSaPayrollLedger: vi.fn() }))
// The action loads the DMC and checks ownership + the edit lock before writing
// (own-DMC rule, #1254); this file only pins the insert-error message, so the
// caller owns an editable draft DMC.
vi.mock('@/lib/sa-payroll/dmc-write-authority', () => ({ authorizeDmcSubmit: vi.fn(async () => ({ ok: true, elevated: false })) }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => true), createAdminClient: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: vi.fn() }))

let replaceResult: { error: { message: string; code?: string } | null } = { error: null }
const rpc = vi.fn(async (..._a: unknown[]) => replaceResult)
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } } })) },
    from: vi.fn((table: string) => {
      if (table === 'sa_payroll_dmcs') {
        const read = async () => ({ data: { sa_id: 'emp-1', submitted_at: null, review_status: 'pending' }, error: null })
        return { select: () => ({ eq: () => ({ single: read, maybeSingle: read }) }) }
      }
      throw new Error(`unexpected table: ${table}`)
    }),
    rpc,
  })),
}))

import { saveCellOverride } from '@/app/dashboard/reports/securityassistant/payroll/actions'

const input = {
  payrollDmcId: 'dmc-1',
  cellDate: '2026-09-01',
  cellHourStart: '08:00',
  cellHourEnd: '10:00',
  originalValue: 'DAY',
  overrideValue: 'OT',
  reason: 'covered a shift',
}

describe('saveCellOverride', () => {
  beforeEach(() => {
    revalidatePath.mockClear()
    rpc.mockClear()
    replaceResult = { error: null }
  })

  it('saves and revalidates on success', async () => {
    expect(await saveCellOverride(input)).toEqual({})
    expect(revalidatePath).toHaveBeenCalledTimes(1)
  })

  it('returns a short message, never the raw database error, when the replace fails', async () => {
    replaceResult = { error: { message: 'new row violates row-level security policy for table "sa_payroll_cell_overrides"' } }
    const r = await saveCellOverride(input)
    expect(r.error).toBe('Could not save the change — try again.')
    expect(r.error).not.toMatch(/row-level security/)
    expect(r.error).not.toMatch(/sa_payroll_cell_overrides/)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  // Clear + insert is ONE database call (20261002090200), so a failure leaves
  // the old label in place (proven in scripts/sql-arms) rather than no label.
  it('replaces the whole range in a single call', async () => {
    expect(await saveCellOverride(input)).toEqual({})
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('sa_payroll_replace_cell_overrides', expect.objectContaining({
      p_payroll_dmc_id: 'dmc-1', p_start_hour: 8, p_end_hour: 10, p_original_value: 'DAY', p_override_value: 'OT',
    }))
  })

  it('explains a same-cell race (another save landed first) instead of a generic failure', async () => {
    replaceResult = { error: { message: 'duplicate key value violates unique constraint "sa_payroll_cell_overrides_cell_key"', code: '23505' } }
    const r = await saveCellOverride(input)
    expect(r.error).toBe('These hours were just changed in another tab — reload to see the latest, then try again.')
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})
