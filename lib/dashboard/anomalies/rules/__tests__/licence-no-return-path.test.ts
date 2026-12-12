import { describe, it, expect, vi, afterEach } from 'vitest'
import { licenceNoReturnPathRule } from '../licence-no-return-path'
import { ANOMALY_RULES } from '../../registry'

const ctx = (res: { data?: unknown; error?: unknown }) =>
  ({ supabase: { rpc: vi.fn().mockResolvedValue({ data: res.data ?? null, error: res.error ?? null }) }, today: '2026-11-20' }) as never
const row = (n: number, extra: Record<string, unknown> = {}) => ({
  employee_id: `e${n}`, full_name: `Guard ${n}`, guard_code: `G-${n}`, status: 'borrowed', stuck_day_off: false, ...extra,
})

describe('licenceNoReturnPathRule', () => {
  afterEach(() => vi.restoreAllMocks())

  it('is registered, operations, and drills to the roster', () => {
    expect(ANOMALY_RULES).toContain(licenceNoReturnPathRule)
    expect(licenceNoReturnPathRule.classification).toBe('operations')
  })
  it('licence_posting_gap rows become one item per person and a count line', async () => {
    const res = await licenceNoReturnPathRule.compute(ctx({ data: [row(1), row(2, { status: 'swap_day_off', stuck_day_off: true })] }))
    expect(res.count).toBe(2)
    expect(res.severity).toBe('warn')
    expect(res.subtitle).toBe('2 people with an expired or missing licence on a loan, leave or day-off cannot be returned automatically')
    expect(res.items[0]).toMatchObject({ id: 'e1', name: 'Guard 1 (G-1)', href: '/dashboard/supervisors-portal/roster' })
    expect(res.items[0].subText).toContain('Deployment editor')
    expect(res.items[1].subText).toContain('stuck on the licence')
  })
  it('an RPC error reads as zero items (a missing function never breaks the dashboard)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const missing = await licenceNoReturnPathRule.compute(ctx({ error: { code: 'PGRST202' } }))
    expect(missing).toMatchObject({ count: 0, severity: 'ok', items: [] })
    expect(warn).not.toHaveBeenCalled()
    const failed = await licenceNoReturnPathRule.compute(ctx({ error: { code: '57014' } }))
    expect(failed).toMatchObject({ count: 0, severity: 'ok', items: [] })
    expect(warn).toHaveBeenCalledWith('[licence-no-return-path] read failed', { code: '57014' })
  })
})
