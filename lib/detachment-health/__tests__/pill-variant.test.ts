// lib/detachment-health/__tests__/pill-variant.test.ts
import { describe, it, expect } from 'vitest'
import { healthPillVariant } from '../pill-variant'

const base = { presentOverAuthorizedPct: 100, manhourDeltaHrs: 0, openGuardRequests: 0 }

describe('healthPillVariant', () => {
  it('green + all ok when healthy', () => {
    expect(healthPillVariant(base)).toEqual({
      variant: 'green', issueCount: 0,
      statuses: { present: 'ok', manhour: 'ok', openGRs: 'ok' },
    })
  })

  it('red present <80 marks the present cell red', () => {
    const r = healthPillVariant({ ...base, presentOverAuthorizedPct: 75 })
    expect(r.variant).toBe('red'); expect(r.issueCount).toBe(1)
    expect(r.statuses.present).toBe('red')
  })

  it('amber present 80-90', () => {
    expect(healthPillVariant({ ...base, presentOverAuthorizedPct: 85 }).statuses.present).toBe('amber')
  })

  it('flags LARGE NEGATIVE manhour delta (abs) as red', () => {
    const r = healthPillVariant({ ...base, manhourDeltaHrs: -17400 })
    expect(r.variant).toBe('red'); expect(r.statuses.manhour).toBe('red'); expect(r.issueCount).toBe(1)
  })

  it('flags large positive manhour delta as red too', () => {
    expect(healthPillVariant({ ...base, manhourDeltaHrs: 12 }).statuses.manhour).toBe('red')
  })

  it('amber manhour 5-10 abs', () => {
    expect(healthPillVariant({ ...base, manhourDeltaHrs: -7 }).statuses.manhour).toBe('amber')
  })

  it('open GRs >5 red, 3-5 amber', () => {
    expect(healthPillVariant({ ...base, openGuardRequests: 6 }).statuses.openGRs).toBe('red')
    expect(healthPillVariant({ ...base, openGuardRequests: 4 }).statuses.openGRs).toBe('amber')
  })

  it('null KPIs are no-data: not counted, not colored', () => {
    const r = healthPillVariant({ presentOverAuthorizedPct: null, manhourDeltaHrs: null, openGuardRequests: 0 })
    expect(r.variant).toBe('green'); expect(r.issueCount).toBe(0)
    expect(r.statuses.present).toBe('nodata'); expect(r.statuses.manhour).toBe('nodata'); expect(r.statuses.openGRs).toBe('ok')
  })

  it('counts only real issues, ignores no-data KPIs', () => {
    const r = healthPillVariant({ presentOverAuthorizedPct: null, manhourDeltaHrs: null, openGuardRequests: 6 })
    expect(r.issueCount).toBe(1); expect(r.variant).toBe('red')
  })
})
