// reminderReach reuses the REAL selectLookbackPeriods + owedBySa — never a copy — so these tests pin the contract
// against the real functions: only the 12 most recent FINISHED periods, only elapsed + not pre-data + still owed.
import { describe, it, expect } from 'vitest'
import { reminderReach } from '@/lib/sa-payroll/reminder-reach'
import { computeObligations, type DmcEvidence } from '@/lib/sa-payroll/obligations'
import { saWindows, TODAY } from './helpers/sa-windows'

const periods = saWindows(30)          // k=0 current, k>=1 the k-th finished
const cellsFor = (opts: { dmcs?: DmcEvidence[]; firstActivity?: string | null } = {}) =>
  computeObligations({
    saIds: ['sa-1'], periods, dmcs: opts.dmcs ?? [], deadlines: {},
    firstActivityBySa: { 'sa-1': opts.firstActivity === undefined ? '2025-01-01' : opts.firstActivity }, today: TODAY,
  })

describe('reminderReach', () => {
  it('a blocking cell only in the CURRENT period is not reachable (owedBySa needs an elapsed period)', () => {
    const reach = reminderReach(cellsFor().filter((c) => c.period.start_date === periods[0].start_date), periods, TODAY)
    expect([...reach('sa-1')]).toEqual([])
  })
  it('the 12th finished period is reachable, the 13th is not', () => {
    const all = reminderReach(cellsFor(), periods, TODAY)('sa-1')
    expect(all.has(periods[12].start_date)).toBe(true)
    expect(all.has(periods[13].start_date)).toBe(false)
    expect(all.size).toBe(12)
    const only13 = reminderReach(cellsFor().filter((c) => c.period.start_date === periods[13].start_date), periods, TODAY)
    expect([...only13('sa-1')]).toEqual([])
  })
  it('a period whose window carries a SUBMITTED DMC (any twin) is excluded, exactly like owedBySa', () => {
    const dmc: DmcEvidence = { id: 'd1', sa_id: 'sa-1', period_start: periods[3].start_date, period_end: periods[3].end_date, review_status: 'pending', submitted_at: '2026-06-01T00:00:00Z' } as DmcEvidence
    const reach = reminderReach(cellsFor({ dmcs: [dmc] }), periods, TODAY)('sa-1')
    expect(reach.has(periods[3].start_date)).toBe(false)
    expect(reach.has(periods[4].start_date)).toBe(true)
  })
  it('a pre-data cell (ended before the SA\'s first sound-off) is excluded', () => {
    const reach = reminderReach(cellsFor({ firstActivity: periods[3].end_date }), periods, TODAY)('sa-1')   // k=4.. end before it
    expect(reach.has(periods[3].start_date)).toBe(true)
    expect(reach.has(periods[4].start_date)).toBe(false)
  })
  it('an SA with no cells has an empty reach; the lookup is per SA', () => {
    expect([...reminderReach(cellsFor(), periods, TODAY)('someone-else')]).toEqual([])
  })
})
