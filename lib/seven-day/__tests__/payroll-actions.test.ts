import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ assertSectionView: vi.fn(), roles: ['admin'] as string[], rpcRows: [] as unknown[], audit: vi.fn(), rpcArgs: [] as unknown[] }))
vi.mock('@/lib/admin-rbac/require', () => ({ assertSectionView: m.assertSectionView }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'u1' }) }))
vi.mock('@/lib/settings/get-display-prefs', () => ({ getCurrentUserRoles: async () => m.roles }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { seven_day: { payroll_export: 'seven_day.payroll_export' } }, logAuditEvent: m.audit }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'slow down' }) }))
vi.mock('@/lib/pdf/error-response', () => ({ isNextControlFlowError: () => false }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: (_fn: string, args: unknown) => {
      m.rpcArgs.push(args)
      return Promise.resolve({ data: m.rpcRows, error: null })
    },
    from: (t: string) => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: t === 'payroll_periods' ? { start_date: '2027-01-01', end_date: '2027-01-15', batch_id: 'b' } : { batch_number: 3 } }) }) }) }),
  }),
}))

import { exportSevenDayPayroll } from '../payroll-actions'

const ID = '11111111-1111-4111-8111-111111111111'
const row = (i: number) => ({ duty_id: `d${i}`, guard_name: `Sample, Guard ${i}`, guard_code: null, detachment_name: 'Store', work_date: '2027-01-10', shift: 'DS', day_number: 7, reason_preset: 'emergency', reason_text: 'a valid justification', approved_by: 'Sample, Approver', approved_at: '2027-01-11T01:00:00Z' })

beforeEach(() => { m.roles = ['admin']; m.rpcRows = []; m.audit.mockReset(); m.assertSectionView.mockReset(); m.rpcArgs = [] })

describe('exportSevenDayPayroll', () => {
  // failure caught: a payroll list read in pages that mixes rows from before and after a decision (and one cut at PostgREST's 1,000-row ceiling): the whole list is ONE rpc value
  it('returns every row of a list longer than 1,000 and names the client, batch and period dates in the file', async () => {
    m.rpcRows = Array.from({ length: 1250 }, (_, i) => row(i))
    const r = await exportSevenDayPayroll('mcdonalds', ID, ID)
    if (!('ok' in r)) throw new Error('expected ok')
    expect(r.data.rows).toHaveLength(1250)
    expect(m.rpcArgs).toHaveLength(1)
    expect(r.data.filename).toBe('7th-day-duty-payroll-mcdonalds-batch-3-2027-01-01-to-2027-01-15.xlsx')
    expect(r.data.rows[0][6]).toBe('Emergency: a valid justification')
    expect(m.audit).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(m.audit.mock.calls[0][0])).not.toContain('a valid justification')
  })
  // failure caught: a reason picked with nothing typed is stored as its label, and the payroll sheet would print the label twice
  it('prints a picked reason with nothing typed once', async () => {
    m.rpcRows = [{ ...row(0), reason_preset: 'client_request', reason_text: 'Client request' }]
    const r = await exportSevenDayPayroll('mcdonalds', ID, ID)
    if (!('ok' in r)) throw new Error('expected ok')
    expect(r.data.rows[0][6]).toBe('Client request')
  })
  // failure caught: a viewer without a role of the tab reaching the export (the denial must throw, not return)
  it('throws for a viewer who is not an admin, SA or supervisor', async () => {
    m.roles = ['guard']
    await expect(exportSevenDayPayroll('mcdonalds', ID, ID)).rejects.toThrow(/Forbidden/)
  })
  it('refuses a bad client or id without reading', async () => {
    expect(await exportSevenDayPayroll('other', ID, ID)).toEqual({ error: expect.any(String) })
    expect(await exportSevenDayPayroll('mcdonalds', 'x', ID)).toEqual({ error: expect.any(String) })
    expect(m.rpcArgs).toHaveLength(0)
  })
})
