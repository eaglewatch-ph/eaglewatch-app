import { describe, it, expect } from 'vitest'
import {
  phtMinuteOfDay, defaultShiftForMinute, inspectionDateForShift,
  inferRound, roundStatus,
} from './rounds'
import type { InspectionRoundWindow } from './types'

const win = (over: Partial<InspectionRoundWindow>): InspectionRoundWindow => ({
  id: 'w1', detachment_id: 'd1', shift: 'DS', round_no: 1,
  start_time: '06:00:00', end_time: '09:00:00', ...over,
})

describe('phtMinuteOfDay', () => {
  it('converts a UTC instant to PHT minute-of-day', () => {
    // 2026-07-06T00:00:00Z = 08:00 PHT
    expect(phtMinuteOfDay(Date.UTC(2026, 6, 6, 0, 0))).toBe(8 * 60)
    // 2026-07-06T20:30:00Z = 04:30 PHT next day
    expect(phtMinuteOfDay(Date.UTC(2026, 6, 6, 20, 30))).toBe(4 * 60 + 30)
  })
})

describe('defaultShiftForMinute', () => {
  it('06:00–17:59 is DS, otherwise NS', () => {
    expect(defaultShiftForMinute(6 * 60)).toBe('DS')
    expect(defaultShiftForMinute(17 * 60 + 59)).toBe('DS')
    expect(defaultShiftForMinute(18 * 60)).toBe('NS')
    expect(defaultShiftForMinute(3 * 60)).toBe('NS')
  })
})

describe('inspectionDateForShift', () => {
  // 2026-07-06T02:00:00+08:00 (i.e. 2026-07-05T18:00Z) — early morning PHT.
  const earlyMorning = Date.UTC(2026, 6, 5, 18, 0)
  // 2026-07-06T14:00:00+08:00 — afternoon PHT.
  const afternoon = Date.UTC(2026, 6, 6, 6, 0)

  it('NS filings before noon PHT attribute to the PREVIOUS date', () => {
    expect(inspectionDateForShift('NS', earlyMorning)).toBe('2026-07-05')
  })
  it('NS filings after noon PHT attribute to the current date', () => {
    expect(inspectionDateForShift('NS', Date.UTC(2026, 6, 6, 11, 0))).toBe('2026-07-06') // 19:00 PHT
  })
  it('NS filings at exactly noon PHT attribute to the current date', () => {
    expect(inspectionDateForShift('NS', Date.UTC(2026, 6, 6, 4, 0))).toBe('2026-07-06') // 12:00 PHT
  })
  it('DS filings always attribute to the current PHT date', () => {
    expect(inspectionDateForShift('DS', afternoon)).toBe('2026-07-06')
    expect(inspectionDateForShift('DS', earlyMorning)).toBe('2026-07-06')
  })
})

describe('inferRound', () => {
  const windows = [
    win({ round_no: 1, start_time: '06:00:00', end_time: '09:00:00' }),
    win({ round_no: 2, start_time: '09:00:00', end_time: '12:00:00' }),
    win({ id: 'w3', shift: 'NS', round_no: 1, start_time: '22:00:00', end_time: '02:00:00' }),
  ]
  it('returns the window whose range contains the minute', () => {
    expect(inferRound(windows, 'DS', 7 * 60)).toBe(1)
    expect(inferRound(windows, 'DS', 10 * 60)).toBe(2)
  })
  it('handles midnight-crossing NS windows on both sides', () => {
    expect(inferRound(windows, 'NS', 23 * 60)).toBe(1)
    expect(inferRound(windows, 'NS', 1 * 60)).toBe(1)
  })
  it('returns null outside every window and for the other shift', () => {
    expect(inferRound(windows, 'DS', 14 * 60)).toBeNull()
    expect(inferRound(windows, 'NS', 10 * 60)).toBeNull()
  })
})

describe('roundStatus', () => {
  const windows = [
    win({ round_no: 1, start_time: '06:00:00', end_time: '09:00:00' }),
    win({ round_no: 2, start_time: '10:00:00', end_time: '12:00:00' }),
  ]
  it('inside a window: current round + minutes until it closes', () => {
    expect(roundStatus(windows, 'DS', 8 * 60)).toEqual({
      total: 2, current: { roundNo: 1, closesInMin: 60 }, next: { roundNo: 2, opensInMin: 120 },
    })
  })
  it('between windows: no current, next round + minutes until it opens', () => {
    expect(roundStatus(windows, 'DS', 9 * 60 + 30)).toEqual({
      total: 2, current: null, next: { roundNo: 2, opensInMin: 30 },
    })
  })
  it('after the last window: no current, no next', () => {
    expect(roundStatus(windows, 'DS', 13 * 60)).toEqual({ total: 2, current: null, next: null })
  })
  it('no windows configured: zero total', () => {
    expect(roundStatus([], 'DS', 8 * 60)).toEqual({ total: 0, current: null, next: null })
  })
  it('NS midnight-crossing: next round after midnight is still offered in the evening', () => {
    const ns = [
      win({ id: 'n1', shift: 'NS', round_no: 1, start_time: '22:00:00', end_time: '02:00:00' }),
      win({ id: 'n2', shift: 'NS', round_no: 2, start_time: '02:00:00', end_time: '06:00:00' }),
    ]
    expect(roundStatus(ns, 'NS', 23 * 60)).toEqual({
      total: 2, current: { roundNo: 1, closesInMin: 180 }, next: { roundNo: 2, opensInMin: 180 },
    })
  })
  it('NS midnight-crossing: closesInMin counts past midnight, not to it', () => {
    const ns = [win({ id: 'n1', shift: 'NS', round_no: 1, start_time: '22:00:00', end_time: '02:00:00' })]
    expect(roundStatus(ns, 'NS', 23 * 60 + 59)).toEqual({
      total: 1, current: { roundNo: 1, closesInMin: 121 }, next: null,
    })
  })
  it('NS after midnight: earlier-evening rounds are not offered as next', () => {
    const ns = [
      win({ id: 'n1', shift: 'NS', round_no: 1, start_time: '22:00:00', end_time: '23:00:00' }),
      win({ id: 'n2', shift: 'NS', round_no: 2, start_time: '03:00:00', end_time: '05:00:00' }),
    ]
    expect(roundStatus(ns, 'NS', 1 * 60)).toEqual({
      total: 2, current: null, next: { roundNo: 2, opensInMin: 120 },
    })
  })
})
