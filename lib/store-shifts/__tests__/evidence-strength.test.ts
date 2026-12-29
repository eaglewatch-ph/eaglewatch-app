import { describe, expect, it } from 'vitest'
import { shiftConfidence, weakestTier, isPreticked } from '../evidence-strength'
import { EMPTY_SHIFT_EVIDENCE, type ShiftEvidence } from '../dq-evidence'

// Every start carries a sign-in time unless a case says otherwise.
const ev = (o: Partial<ShiftEvidence>): ShiftEvidence => ({ ...EMPTY_SHIFT_EVIDENCE, timedStarts: o.soundoffs45d ?? 0, ...o })
const rate = { start: '09:00', end: '21:00', endBasis: 'rate' as const }

describe('shiftConfidence tiers (start)', () => {
  it.each([
    [15, 9, 'strong'], [14, 9, 'some'], [5, 3, 'some'], [4, 4, 'few'], [1, 1, 'few'], [0, 0, 'none'],
    [15, 8, 'mixed'],  // 8/15 = 0.533 < 0.6
    [20, 12, 'strong'], // 0.6 exactly
    [5, 2, 'mixed'],   // 0.4 < 0.6 at the 5-start boundary
    [10, 5, 'mixed'],  // 0.5
  ])('%i starts, %i at modal → %s', (starts, modal, tier) => {
    expect(shiftConfidence(ev({ soundoffs45d: starts, modalStartCount: modal, modalStartHour: starts ? 9 : null }), rate).tier).toBe(tier)
  })
  it('reports the raw numbers the dialog shows', () => {
    const c = shiftConfidence(ev({ soundoffs45d: 10, modalStartCount: 8, ends: 4, modalEndCount: 2, lastSoundoffDate: '2026-10-01' }), rate)
    expect(c).toMatchObject({ starts: 10, startShare: 0.8, ends: 4, endShare: 0.5, lastDate: '2026-10-01', endBasis: 'rate' })
    expect(shiftConfidence(ev({}), rate)).toMatchObject({ startShare: null, endShare: null, lastDate: null })
  })
})

describe('end caps', () => {
  const strongStart = ev({ soundoffs45d: 30, modalStartCount: 25, modalStartHour: 9 })
  const clockOut = { start: '09:00', end: '17:00', endBasis: 'clock_out' as const }
  it('clock_out with sparse ends caps at mixed', () => {
    expect(shiftConfidence({ ...strongStart, ends: 4, modalEndCount: 4 }, clockOut).tier).toBe('mixed')
  })
  it('clock_out with conflicting ends caps at mixed', () => {
    expect(shiftConfidence({ ...strongStart, ends: 10, modalEndCount: 5 }, clockOut).tier).toBe('mixed')
    expect(shiftConfidence({ ...strongStart, ends: 5, modalEndCount: 2 }, clockOut).tier).toBe('mixed')
  })
  it('clock_out with good ends stays strong', () => {
    expect(shiftConfidence({ ...strongStart, ends: 10, modalEndCount: 6 }, clockOut).tier).toBe('strong')
    expect(shiftConfidence({ ...strongStart, ends: 5, modalEndCount: 3 }, clockOut).tier).toBe('strong')
  })
  it('min_rate and fallback cap at mixed', () => {
    expect(shiftConfidence(strongStart, { ...rate, endBasis: 'min_rate' }).tier).toBe('mixed')
    expect(shiftConfidence(strongStart, { ...rate, endBasis: 'fallback' }).tier).toBe('mixed')
  })
  it('a rate end is not capped', () => {
    expect(shiftConfidence(strongStart, rate).tier).toBe('strong')
  })
  it('start === end caps at few; overnight is fine', () => {
    expect(shiftConfidence(strongStart, { start: '09:00', end: '09:00', endBasis: 'rate' }).tier).toBe('few')
    expect(shiftConfidence(strongStart, { start: '21:00', end: '09:00', endBasis: 'rate' }).tier).toBe('strong')
  })
  it('a cap never raises a weaker start tier', () => {
    expect(shiftConfidence(ev({ soundoffs45d: 3, modalStartCount: 3, modalStartHour: 9 }), { ...rate, endBasis: 'min_rate' }).tier).toBe('few')
    expect(shiftConfidence(ev({}), { start: '09:00', end: '09:00', endBasis: 'rate' }).tier).toBe('none')
  })
})

describe('start and length caps', () => {
  const strongStart = ev({ soundoffs45d: 30, modalStartCount: 25, modalStartHour: 9, lateShare: 0 })

  it('a start that would mark more than 20% of sign-ins late is not Ready', () => {
    expect(shiftConfidence({ ...strongStart, lateShare: 0.21 }, rate).tier).toBe('mixed')
    expect(shiftConfidence({ ...strongStart, lateShare: 0.2 }, rate).tier).toBe('strong')
  })
  it('a start moved an hour later goes to Check when the clock-outs argue for the earlier hour', () => {
    const moved = { ...strongStart, startMoved: true, ends: 20, modalEndCount: 18 }
    expect(shiftConfidence({ ...moved, modalEndHour: 20 }, rate).tier).toBe('mixed')
    expect(shiftConfidence({ ...moved, modalEndHour: 21 }, rate).tier).toBe('strong')
  })
  it('a suggestion over 12 hours is not Ready, however strong (#528: the save would be refused)', () => {
    expect(shiftConfidence(strongStart, { start: '06:00', end: '19:00', endBasis: 'rate' }).tier).toBe('mixed')
  })
})

describe('helpers', () => {
  it('weakestTier / isPreticked', () => {
    expect(weakestTier(['strong', 'few'])).toBe('few')
    expect(weakestTier(['some', 'strong', 'mixed'])).toBe('mixed')
    expect(weakestTier([])).toBe('none')
    expect(isPreticked('strong')).toBe(true)
    expect(isPreticked('some')).toBe(true)
    expect(isPreticked('mixed')).toBe(false)
    expect(isPreticked('few')).toBe(false)
    expect(isPreticked('none')).toBe(false)
  })
})
