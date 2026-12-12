import { describe, it, expect, vi } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

// ledger-batch reads incidents through createAdminClient(): hand back the SAME fake world the test built (a bare vi.fn() returns undefined).
const adminClient = vi.hoisted(() => ({ current: undefined as unknown }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => true), createAdminClient: vi.fn(() => adminClient.current) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { sa_payroll: { approve_blocked: 'sa_payroll.approve_blocked' } } }))

import { verifyBeforeApprove, type VerifiedLedger } from '@/lib/sa-payroll/approval-check'
import { loadStrictLedgersForPairs, saLedgerPairKey } from '@/lib/sa-payroll/ledger-batch'
import { LEDGER_FINGERPRINT_VERSION } from '@/lib/sa-payroll/ledger-fingerprint'

const ok = (data: unknown[]) => ({ data, error: null })
const PAIR = { saId: 'sa-1', periodStart: '2026-05-01', periodEnd: '2026-05-15' }
const source = {
  sa_inspections_sp: { select: ok([]) }, sa_inspections_planet_sports_sp: { select: ok([]) },
  sa_inspections_det: { select: ok([]) }, sa_inspections_planet_sports_det: { select: ok([]) },
  sa_other_activities: { select: ok([]) }, sa_critical_incidents: { select: ok([]) },
  sa_soundoffs: { select: ok([]) }, dtr_entries: { select: ok([]) }, app_settings: { select: ok([]) },
}
const dmcRow = (over: Record<string, unknown> = {}) => ({
  id: 'dmc-1', sa_id: 'sa-1', source_fingerprint: null, fingerprint_version: LEDGER_FINGERPRINT_VERSION,
  total_mcdo_hours: 0, total_operation_hours: 0, total_admin_hours: 0,
  payroll_periods: { start_date: PAIR.periodStart, end_date: PAIR.periodEnd }, ...over,
})
const world = (dmc: Record<string, unknown>) => {
  const client = fakeSupabase({ tables: { ...source, sa_payroll_dmcs: { select: ok([dmc]) } } as never }).client as never
  adminClient.current = client
  return client
}

describe('verifyBeforeApprove(collect)', () => {
  it('fills `collect` with the STRICT ledger + fingerprint it just verified; the verdict is unchanged', async () => {
    const strict = (await loadStrictLedgersForPairs(world(dmcRow()), [PAIR])).get(saLedgerPairKey(PAIR))!
    const collect = new Map<string, VerifiedLedger>()
    const verdicts = await verifyBeforeApprove(world(dmcRow({ source_fingerprint: strict.fingerprint })), ['dmc-1'], collect)
    expect(verdicts.get('dmc-1')).toEqual({ kind: 'match', fingerprint: strict.fingerprint })
    expect(collect.get('dmc-1')).toEqual({ saId: 'sa-1', periodStart: '2026-05-01', periodEnd: '2026-05-15', summary: strict.summary, fingerprint: strict.fingerprint })
  })
  it('a changed DMC still exposes the ledger (the detail page needs it to explain what moved)', async () => {
    const collect = new Map<string, VerifiedLedger>()
    const verdicts = await verifyBeforeApprove(world(dmcRow({ source_fingerprint: 'f'.repeat(64) })), ['dmc-1'], collect)
    expect(verdicts.get('dmc-1')?.kind).toBe('changed')
    expect(collect.has('dmc-1')).toBe(true)
  })
  it('a legacy DMC (no current fingerprint) loads no ledger, so nothing is collected', async () => {
    const collect = new Map<string, VerifiedLedger>()
    await verifyBeforeApprove(world(dmcRow({ fingerprint_version: null })), ['dmc-1'], collect)
    expect(collect.size).toBe(0)
  })
  it('omitting `collect` keeps the old behaviour', async () => {
    const verdicts = await verifyBeforeApprove(world(dmcRow({ source_fingerprint: 'f'.repeat(64) })), ['dmc-1'])
    expect(verdicts.get('dmc-1')?.kind).toBe('changed')
  })
})
