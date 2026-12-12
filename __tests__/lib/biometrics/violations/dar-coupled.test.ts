// __tests__/lib/biometrics/violations/dar-coupled.test.ts
import { describe, it, expect } from 'vitest'
import type { DerivedEvent } from '@/lib/biometrics/types'
import {
  phtAt,
  prescribedHoursFor,
  detectTardiness,
  detectNoTimeIn,
  detectNoTimeOut,
  detectWrongIO,
  detectUndertime,
  detectReliefLateArrival,
  detectEquitableDayOffViolation,
} from '@/lib/biometrics/violations/dar-coupled'

describe('phtAt', () => {
  it('builds a UTC Date from a PHT date+time (UTC+8)', () => {
    // 07:00 PHT on 2026-02-05 == 2026-02-04T23:00:00Z
    expect(phtAt('2026-02-05', '07:00').toISOString()).toBe('2026-02-04T23:00:00.000Z')
  })
})

describe('prescribedHoursFor', () => {
  it('computes DS + NS hours from duty start/end (12h day shift)', () => {
    const h = prescribedHoursFor({
      duty_ds_start: '07:00', duty_ds_end: '19:00',
      duty_ns_start: '19:00', duty_ns_end: '07:00',
    })
    expect(h.DS).toBe(12)
    expect(h.NS).toBe(12) // 19:00 -> 07:00 crosses midnight => 12h
  })
  it('falls back to 12/12 when shift times are null', () => {
    const h = prescribedHoursFor({ duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null })
    expect(h).toEqual({ DS: 12, NS: 12 })
  })
})

// ---- shared test factories --------------------------------------------------

const PRESENT = new Set(['present', 'AUGMENT', 'BORROWED'])
const ev = (o: Partial<DerivedEvent> = {}): DerivedEvent => ({
  guardCode: 'G1', workDate: '2026-02-05', shift: 'DS' as const,
  eventType: 'paired' as const, inAt: null, outAt: null,
  clusterSizeIn: 1, clusterSizeOut: 1, sourceScanCsvRows: [1],
  ...o,
})
const dar = (o: Record<string, unknown> = {}) => ({
  id: 'd1', guard_id: 'emp-1', work_date: '2026-02-05', shift: 'DS' as const,
  time_in: null, time_out: null, status_code: 'present', ...o,
})

// ---- Task 3: detectTardiness ------------------------------------------------

describe('detectTardiness', () => {
  const base = {
    employeeIdByCode: new Map([['G1', 'emp-1']]),
    shiftTimes: { duty_ds_start: '07:00', duty_ds_end: '19:00', duty_ns_start: '19:00', duty_ns_end: '07:00' },
    mountingCutoffMinutes: 15,
    darPresentStatusCodes: PRESENT,
  }
  it('flags tardiness_mounting when arriving between cutoff and shift start', () => {
    const v = detectTardiness({ events: [ev({ inAt: phtAt('2026-02-05', '06:50') })], dar: [dar()], ...base })
    expect(v).toHaveLength(1)
    expect(v[0].violationType).toBe('tardiness_mounting')
    expect(v[0].violationData).toMatchObject({ minutesLate: 5 })
  })
  it('flags tardiness_duty when arriving at/after shift start', () => {
    const v = detectTardiness({ events: [ev({ inAt: phtAt('2026-02-05', '07:10') })], dar: [dar()], ...base })
    expect(v).toHaveLength(1)
    expect(v[0].violationType).toBe('tardiness_duty')
    expect(v[0].violationData).toMatchObject({ minutesLate: 10 })
  })
  it('no violation when arriving before the mounting cutoff', () => {
    expect(detectTardiness({ events: [ev({ inAt: phtAt('2026-02-05', '06:40') })], dar: [dar()], ...base })).toHaveLength(0)
  })
  it('no violation when the DAR status is not present (e.g. VL)', () => {
    expect(detectTardiness({ events: [ev({ inAt: phtAt('2026-02-05', '07:30') })], dar: [dar({ status_code: 'VL' })], ...base })).toHaveLength(0)
  })
  it('no violation when the guard code is not in employeeIdByCode', () => {
    // guardCode 'G1' is absent from the map — presentDarFor returns null → skip
    const noMap = { ...base, employeeIdByCode: new Map<string, string>() }
    expect(detectTardiness({ events: [ev({ inAt: phtAt('2026-02-05', '07:30') })], dar: [dar()], ...noMap })).toHaveLength(0)
  })
})

// ---- Task 4: detectNoTimeIn / NoTimeOut / WrongIO / Undertime ----------------

describe('detectNoTimeIn / NoTimeOut', () => {
  const base = { employeeIdByCode: new Map([['G1', 'emp-1']]), darPresentStatusCodes: PRESENT }
  it('flags no_time_in when present DAR but only an OUT scan', () => {
    const v = detectNoTimeIn({ events: [ev({ inAt: null, outAt: phtAt('2026-02-05', '19:00'), eventType: 'orphan_out' })], dar: [dar()], ...base })
    expect(v).toHaveLength(1); expect(v[0].violationType).toBe('no_time_in')
  })
  it('no_time_in suppressed when DAR not present', () => {
    expect(detectNoTimeIn({ events: [ev({ inAt: null, outAt: phtAt('2026-02-05', '19:00'), eventType: 'orphan_out' })], dar: [dar({ status_code: 'VL' })], ...base })).toHaveLength(0)
  })
  it('flags no_time_out when present DAR but only an IN scan', () => {
    const v = detectNoTimeOut({ events: [ev({ inAt: phtAt('2026-02-05', '07:00'), outAt: null, eventType: 'orphan_in' })], dar: [dar()], ...base })
    expect(v).toHaveLength(1); expect(v[0].violationType).toBe('no_time_out')
  })
  it('no_time_out suppressed when DAR status is VL (present-DAR symmetry)', () => {
    expect(detectNoTimeOut({ events: [ev({ inAt: phtAt('2026-02-05', '07:00'), outAt: null, eventType: 'orphan_in' })], dar: [dar({ status_code: 'VL' })], ...base })).toHaveLength(0)
  })
})

describe('detectWrongIO', () => {
  const base = { employeeIdByCode: new Map([['G1', 'emp-1']]), darPresentStatusCodes: PRESENT }
  it('flags wrong_io_setting when in_at >= out_at (flipped)', () => {
    const v = detectWrongIO({ events: [ev({ inAt: phtAt('2026-02-05', '19:00'), outAt: phtAt('2026-02-05', '07:00') })], dar: [dar()], ...base })
    expect(v).toHaveLength(1); expect(v[0].violationType).toBe('wrong_io_setting')
  })
  it('no violation when order is correct', () => {
    expect(detectWrongIO({ events: [ev({ inAt: phtAt('2026-02-05', '07:00'), outAt: phtAt('2026-02-05', '19:00') })], dar: [dar()], ...base })).toHaveLength(0)
  })
  it('flags wrong_io_setting when inAt === outAt (zero-duration)', () => {
    // The condition is `inAt < outAt` to pass — equal timestamps fail that check → flagged
    const ts = phtAt('2026-02-05', '07:00')
    expect(detectWrongIO({ events: [ev({ inAt: ts, outAt: ts })], dar: [dar()], ...base })).toHaveLength(1)
  })
})

describe('detectUndertime', () => {
  const base = { employeeIdByCode: new Map([['G1', 'emp-1']]), darPresentStatusCodes: PRESENT, prescribedHours: { DS: 12, NS: 12 } }
  it('flags undertime when rendered hours < prescribed', () => {
    const v = detectUndertime({ events: [ev({ inAt: phtAt('2026-02-05', '07:00'), outAt: phtAt('2026-02-05', '15:00') })], dar: [dar()], ...base })
    expect(v).toHaveLength(1)
    expect(v[0].violationData).toMatchObject({ hoursRendered: 8, prescribed: 12, shortfallHours: 4 })
  })
  it('no undertime at full hours', () => {
    expect(detectUndertime({ events: [ev({ inAt: phtAt('2026-02-05', '07:00'), outAt: phtAt('2026-02-05', '19:00') })], dar: [dar()], ...base })).toHaveLength(0)
  })
  it('no undertime when inAt > outAt (flipped IO → negative hours guard)', () => {
    // inAt 19:00, outAt 07:00 same day → negative hours → skip, no violation
    expect(detectUndertime({ events: [ev({ inAt: phtAt('2026-02-05', '19:00'), outAt: phtAt('2026-02-05', '07:00') })], dar: [dar()], ...base })).toHaveLength(0)
  })
})

// ---- Task 5: detectReliefLateArrival + detectEquitableDayOffViolation --------

describe('detectReliefLateArrival', () => {
  const darByEntryId = new Map([['d1', { ...dar({ id: 'd1' }), detachment_id: 'det-1' }]])
  it('flags relief_late_arrival above the threshold', () => {
    const v = detectReliefLateArrival({
      reliefCoverages: [{ dar_entry_id: 'd1', relief_guard_id: 'emp-9', relief_expected_at: phtAt('2026-02-05', '19:00').toISOString(), relief_arrived_at: phtAt('2026-02-05', '20:30').toISOString(), source_detachment_id: 'det-2' }],
      darByEntryId, severelyLateThresholdMinutes: 60,
    })
    expect(v).toHaveLength(1)
    expect(v[0].violationType).toBe('relief_late_arrival')
    expect(v[0].violationData).toMatchObject({ minutesLate: 90 })
  })
  it('no violation at/under threshold', () => {
    const v = detectReliefLateArrival({
      reliefCoverages: [{ dar_entry_id: 'd1', relief_guard_id: 'emp-9', relief_expected_at: phtAt('2026-02-05', '19:00').toISOString(), relief_arrived_at: phtAt('2026-02-05', '19:30').toISOString(), source_detachment_id: null }],
      darByEntryId, severelyLateThresholdMinutes: 60,
    })
    expect(v).toHaveLength(0)
  })
})

describe('detectEquitableDayOffViolation', () => {
  it('flags when day-offs taken < equitable_n', () => {
    // 7-day period, equitable_n=1, guard scanned all 7 days => 0 day-offs => violation
    const events = ['05','06','07','08','09','10','11'].map((d) => ev({ workDate: `2026-02-${d}`, inAt: phtAt(`2026-02-${d}`, '07:00'), outAt: phtAt(`2026-02-${d}`, '19:00') }))
    const v = detectEquitableDayOffViolation({
      events, rosterSnapshots: [{ snapshot_date: '2026-02-11', equitable_n: 1 }],
      employeeIdByCode: new Map([['G1', 'emp-1']]), periodStart: '2026-02-05', periodEnd: '2026-02-11',
    })
    expect(v).toHaveLength(1)
    expect(v[0].violationData).toMatchObject({ dayOffsTaken: 0, expectedMin: 1, periodDays: 7 })
  })
  it('no violation when roster snapshots are empty', () => {
    expect(detectEquitableDayOffViolation({ events: [ev()], rosterSnapshots: [], employeeIdByCode: new Map([['G1', 'emp-1']]), periodStart: '2026-02-05', periodEnd: '2026-02-11' })).toHaveLength(0)
  })
  it('ignores out-of-period scans — night-shift carry-over day does not count as an in-period scanned day', () => {
    // 7 in-period days (Feb 05–11) + 1 out-of-period day (Feb 04, prior night-shift)
    // The out-of-period scan must NOT be counted, so scannedDates.size === 7,
    // dayOffsTaken === 0, and a violation fires (periodDays=7, expectedMin=1).
    const inPeriod = ['05','06','07','08','09','10','11'].map((d) =>
      ev({ workDate: `2026-02-${d}`, inAt: phtAt(`2026-02-${d}`, '07:00'), outAt: phtAt(`2026-02-${d}`, '19:00') }),
    )
    const outOfPeriod = ev({ workDate: '2026-02-04', inAt: phtAt('2026-02-04', '19:00'), outAt: phtAt('2026-02-05', '07:00') })
    const v = detectEquitableDayOffViolation({
      events: [...inPeriod, outOfPeriod],
      rosterSnapshots: [{ snapshot_date: '2026-02-11', equitable_n: 1 }],
      employeeIdByCode: new Map([['G1', 'emp-1']]),
      periodStart: '2026-02-05',
      periodEnd: '2026-02-11',
    })
    expect(v).toHaveLength(1)
    expect(v[0].violationData).toMatchObject({ dayOffsTaken: 0, expectedMin: 1, periodDays: 7 })
  })
})
