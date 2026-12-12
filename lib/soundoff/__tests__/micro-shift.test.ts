import { describe, it, expect } from 'vitest'
import { isMicroShiftEnd, minutesSinceStart, MICRO_SHIFT_CONFIRM_MINUTES } from '../micro-shift'

const START = '2026-07-02T08:00:00+08:00'

function nowAfterMinutes(minutes: number): number {
  return new Date(START).getTime() + minutes * 60000
}

describe('minutesSinceStart', () => {
  it('computes elapsed minutes, floored', () => {
    expect(minutesSinceStart(START, nowAfterMinutes(1))).toBe(1)
    expect(minutesSinceStart(START, nowAfterMinutes(14.9))).toBe(14)
  })
  it('returns NaN for an unparseable startIso', () => {
    expect(Number.isNaN(minutesSinceStart('not-a-date', Date.now()))).toBe(true)
  })
})

describe('isMicroShiftEnd', () => {
  it('1 minute after start → true', () => {
    expect(isMicroShiftEnd(START, nowAfterMinutes(1))).toBe(true)
  })
  it('14.9 minutes after start → true', () => {
    expect(isMicroShiftEnd(START, nowAfterMinutes(14.9))).toBe(true)
  })
  it('exactly 15 minutes after start → false', () => {
    expect(isMicroShiftEnd(START, nowAfterMinutes(15))).toBe(false)
  })
  it('16 minutes after start → false', () => {
    expect(isMicroShiftEnd(START, nowAfterMinutes(16))).toBe(false)
  })
  it('never blocks on unparseable startIso', () => {
    expect(isMicroShiftEnd('garbage', Date.now())).toBe(false)
    expect(isMicroShiftEnd('', Date.now())).toBe(false)
  })
  it('respects a custom threshold', () => {
    expect(isMicroShiftEnd(START, nowAfterMinutes(5), 10)).toBe(true)
    expect(isMicroShiftEnd(START, nowAfterMinutes(10), 10)).toBe(false)
  })
  it('exports the default threshold constant', () => {
    expect(MICRO_SHIFT_CONFIRM_MINUTES).toBe(15)
  })
})
