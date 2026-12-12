// __tests__/lib/awol/dmc-gate.test.ts
import { describe, it, expect } from 'vitest'
import { resolveDmcGate, type PeriodRow, type DmcRow } from '@/lib/awol/dmc-gate'

const periods: PeriodRow[] = [
  { period_code: 'P1', start_date: '2026-05-01', end_date: '2026-05-15' },
  { period_code: 'P2', start_date: '2026-05-16', end_date: '2026-05-31' },
]
const signed = (code: string): DmcRow => ({ period_code: code, signed_at: '2026-06-01T00:00:00Z', voided_at: null })

describe('resolveDmcGate', () => {
  it('eligible when every covering period is signed', () => {
    const r = resolveDmcGate({ lastDuty: '2026-05-10', today: '2026-05-20', batchId: 'b', periods, dmcs: [signed('P1'), signed('P2')] })
    expect(r.state).toBe('eligible')
  })
  it('dmc_hold when any covering period is unsigned/missing', () => {
    const r = resolveDmcGate({ lastDuty: '2026-05-10', today: '2026-05-20', batchId: 'b', periods, dmcs: [signed('P1')] })
    expect(r.state).toBe('dmc_hold')
    expect(r.missingPeriods).toContain('P2')
  })
  it('voided DMC counts as unsigned', () => {
    const r = resolveDmcGate({ lastDuty: '2026-05-10', today: '2026-05-20', batchId: 'b', periods,
      dmcs: [signed('P1'), { period_code: 'P2', signed_at: '2026-06-01T00:00:00Z', voided_at: '2026-06-02T00:00:00Z' }] })
    expect(r.state).toBe('dmc_hold')
  })
  it('no_attendance when lastDuty is null', () => {
    expect(resolveDmcGate({ lastDuty: null, today: '2026-05-20', batchId: 'b', periods, dmcs: [] }).state).toBe('no_attendance')
  })
  it('needs_attention when no covering period resolvable (e.g. null batch / period gap)', () => {
    expect(resolveDmcGate({ lastDuty: '2026-05-10', today: '2026-05-20', batchId: null, periods: [], dmcs: [] }).state).toBe('needs_attention')
  })
})
