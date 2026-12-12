import { describe, it, expect, vi, afterEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => false, createAdminClient: () => { throw new Error('unused') } }))

import { loadSaPayrollLedger, loadSaPayrollLedgerStrict } from '@/lib/sa-payroll/ledger-loader'
import { loadSaPayrollLedgersForPairs, loadSaPayrollLedgersForPeriodChecked, loadStrictLedgersForPairs, saLedgerPairKey } from '@/lib/sa-payroll/ledger-batch'

const ok = (data: unknown) => ({ data, error: null })
const PAIR = { saId: 'sa-1', periodStart: '2026-05-01', periodEnd: '2026-05-15' }
const START = '2026-05-09T23:02:00+00:00' // May 10, 7:02 AM PHT
const START_MS = Date.parse(START)
const HOUR = 3_600_000

function world() {
  return fakeSupabase({
    tables: {
      sa_inspections_sp: { select: ok([]) },
      sa_inspections_planet_sports_sp: { select: ok([]) },
      sa_inspections_det: { select: ok([]) },
      sa_inspections_planet_sports_det: { select: ok([]) },
      sa_other_activities: { select: ok([]) },
      sa_critical_incidents: { select: ok([]) },
      sa_soundoffs: { select: ok([{ id: 's1', sa_id: 'sa-1', submitted_at: START, type: 'start', status: 'on_duty', shift: 'DS' }]) },
      dtr_entries: { select: ok([]) },
      app_settings: { select: ok([]) },
    } as never,
  }).client as never
}

afterEach(() => vi.useRealTimers())

describe('display loaders split the on-duty-now Start', () => {
  it('loadSaPayrollLedger: 1h in → on duty, 0 open duties; 25h in → a real open duty', async () => {
    const early = (await loadSaPayrollLedger(world(), { ...PAIR, nowMs: START_MS + HOUR })).summary
    expect(early.onDutyNow?.id).toBe('s1')
    expect(early.openDuties).toEqual([])
    expect(early.totals.openDutyCount).toBe(0)
    const late = (await loadSaPayrollLedger(world(), { ...PAIR, nowMs: START_MS + 25 * HOUR })).summary
    expect(late.onDutyNow).toBeNull()
    expect(late.totals.openDutyCount).toBe(1)
  })
  it('loadSaPayrollLedgersForPairs', async () => {
    const key = saLedgerPairKey(PAIR)
    const early = (await loadSaPayrollLedgersForPairs(world(), { pairs: [PAIR], nowMs: START_MS + HOUR })).ledgers.get(key)!
    expect(early.onDutyNow?.at).toBe(START)
    expect(early.totals.openDutyCount).toBe(0)
    const late = (await loadSaPayrollLedgersForPairs(world(), { pairs: [PAIR], nowMs: START_MS + 25 * HOUR })).ledgers.get(key)!
    expect(late.onDutyNow).toBeNull()
    expect(late.totals.openDutyCount).toBe(1)
  })
  it('loadSaPayrollLedgersForPeriodChecked', async () => {
    const p = { saIds: ['sa-1'], periodStart: PAIR.periodStart, periodEnd: PAIR.periodEnd }
    expect((await loadSaPayrollLedgersForPeriodChecked(world(), { ...p, nowMs: START_MS + HOUR })).ledgers.get('sa-1')!.totals.openDutyCount).toBe(0)
    expect((await loadSaPayrollLedgersForPeriodChecked(world(), { ...p, nowMs: START_MS + 25 * HOUR })).ledgers.get('sa-1')!.totals.openDutyCount).toBe(1)
  })
})

describe('the Submit / approval path is untouched and clock-free', () => {
  it('strict loaders keep the Start in openDuties, never set onDutyNow, and fingerprint the same at any time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(START_MS + HOUR)
    const a = await loadSaPayrollLedgerStrict(world(), PAIR)
    const pairA = (await loadStrictLedgersForPairs(world(), [PAIR])).get(saLedgerPairKey(PAIR))!
    vi.setSystemTime(START_MS + 30 * HOUR)
    const b = await loadSaPayrollLedgerStrict(world(), PAIR)
    const pairB = (await loadStrictLedgersForPairs(world(), [PAIR])).get(saLedgerPairKey(PAIR))!
    expect(a.summary.openDuties).toHaveLength(1)
    expect(a.summary.onDutyNow).toBeUndefined()
    expect(a.fingerprint).toBe(b.fingerprint)
    expect(pairA.fingerprint).toBe(pairB.fingerprint)
    expect(pairA.fingerprint).toBe(a.fingerprint)
  })
})
