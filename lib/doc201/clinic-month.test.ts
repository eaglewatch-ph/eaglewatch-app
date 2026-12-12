import { describe, it, expect } from 'vitest'
import {
  isLastRunOfMonth,
  clinicMonthClaimKey,
  buildClinicMonthMessage,
  planClinicNudge,
  CLINIC_CLAIM_DAYS,
  CLINIC_CATCHUP_MAX_DAY,
} from './clinic-month'

describe('isLastRunOfMonth', () => {
  it('is true when the next weekly run lands in the following month', () => {
    // 2026-08-31 + 7 = 2026-09-07 — next month.
    expect(isLastRunOfMonth('2026-08-31')).toBe(true)
    expect(isLastRunOfMonth('2026-08-26')).toBe(true) // + 7 = 09-02
  })

  it('is false mid-month', () => {
    expect(isLastRunOfMonth('2026-08-03')).toBe(false)
    expect(isLastRunOfMonth('2026-08-24')).toBe(false) // + 7 = 08-31, same month
  })

  it('handles a year boundary', () => {
    expect(isLastRunOfMonth('2026-12-28')).toBe(true) // + 7 = 2027-01-04
  })
})

describe('clinicMonthClaimKey', () => {
  it('keys per source and target month so a retry cannot double-send', () => {
    expect(clinicMonthClaimKey('supervisor', '2026-09')).toBe('clinic-month:supervisor:2026-09')
  })
})

describe('buildClinicMonthMessage', () => {
  it('names the month and counts the guards', () => {
    const m = buildClinicMonthMessage('2026-09', ['Dela Cruz, Juan', 'Santos, Maria'])!
    expect(m.title).toBe('2 of your guards are due for APE / Chest PA in September')
    expect(m.body).toContain('Dela Cruz, Juan, Santos, Maria')
    expect(m.body).toContain('/dashboard/supervisors-portal/expiring-files')
  })

  it('uses the singular for one guard', () => {
    expect(buildClinicMonthMessage('2026-09', ['Solo, Han'])!.title)
      .toBe('1 of your guards is due for APE / Chest PA in September')
  })

  it('caps the name list at ten and counts the remainder', () => {
    const names = Array.from({ length: 14 }, (_, i) => `Guard ${i + 1}`)
    const b = buildClinicMonthMessage('2026-09', names)!.body
    expect(b).toContain('Guard 10')
    expect(b).not.toContain('Guard 11')
    expect(b).toContain('…and 4 more')
  })

  it('returns null with no guards', () => {
    expect(buildClinicMonthMessage('2026-09', [])).toBeNull()
  })
})

// The nudge used to fire on exactly ONE run a month (isLastRunOfMonth). If that
// single run was missed — Vercel outage, a failed deploy window — the month was
// skipped in silence with no retry. planClinicNudge adds an early-next-month
// catch-up that the CAS claim de-duplicates against the scheduled send.
describe('planClinicNudge', () => {
  it('schedules next month on the last run of the month', () => {
    expect(planClinicNudge('2026-08-31')).toEqual({ targetMonth: '2026-09', mode: 'scheduled' })
    expect(planClinicNudge('2026-08-26')).toEqual({ targetMonth: '2026-09', mode: 'scheduled' })
  })

  it('crosses the year boundary on the scheduled path', () => {
    expect(planClinicNudge('2026-12-28')).toEqual({ targetMonth: '2027-01', mode: 'scheduled' })
  })

  it('offers a catch-up for THIS month early in the month', () => {
    // If 2026-08-31 was missed, the September cohort is still worth chasing on
    // 2026-09-07 — it is now "due this month" rather than "due next month".
    expect(planClinicNudge('2026-09-07')).toEqual({ targetMonth: '2026-09', mode: 'catch-up' })
    expect(planClinicNudge('2026-09-01')).toEqual({ targetMonth: '2026-09', mode: 'catch-up' })
  })

  it('stops offering a catch-up once the month is too far gone to act on', () => {
    expect(planClinicNudge(`2026-09-${String(CLINIC_CATCHUP_MAX_DAY).padStart(2, '0')}`)?.mode)
      .toBe('catch-up')
    expect(planClinicNudge(`2026-09-${String(CLINIC_CATCHUP_MAX_DAY + 1).padStart(2, '0')}`))
      .toBeNull()
    expect(planClinicNudge('2026-09-21')).toBeNull()
  })

  // The catch-up relies on the SCHEDULED send's claim still being held to know
  // it already happened. Once that claim expires the catch-up would re-send.
  // The scheduled claim is taken at most 6 days before month end, so the window
  // must close before CLINIC_CLAIM_DAYS - 7. This is a real coupling, not a
  // coincidence — widening the window without extending the TTL double-sends.
  it('closes the catch-up window before the scheduled claim can expire', () => {
    expect(CLINIC_CATCHUP_MAX_DAY).toBe(CLINIC_CLAIM_DAYS - 7)
    // Earliest possible scheduled claim: 6 days before a month end.
    const earliestClaimDayBeforeMonthEnd = 6
    expect(CLINIC_CATCHUP_MAX_DAY + earliestClaimDayBeforeMonthEnd).toBeLessThan(CLINIC_CLAIM_DAYS)
  })

  it('never returns both modes for one run date', () => {
    // A last-run-of-month date always sits in the final 7 days, and the
    // shortest month is 28 days — so the two windows cannot overlap.
    for (const d of ['2026-02-22', '2026-02-28', '2027-02-22']) {
      expect(planClinicNudge(d)?.mode).toBe('scheduled')
    }
  })
})
