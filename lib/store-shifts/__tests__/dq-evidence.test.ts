// lib/store-shifts/__tests__/dq-evidence.test.ts
import { describe, expect, it } from 'vitest'
import { aggregateSoundoffEvidence, phtRoundedHour, hhmm, EMPTY_SHIFT_EVIDENCE } from '../dq-evidence'

// PHT = UTC+8. 2026-09-28T09:54:28Z is 17:54 PHT.
const row = (shift: string | null, type: string | null, submitted_at: string, detachment_id = 'd1') =>
  ({ detachment_id, shift, type, submitted_at })

describe('phtRoundedHour', () => {
  it('converts to PHT and rounds to the nearest hour', () => {
    expect(phtRoundedHour('2026-09-28T09:54:28Z')).toBe(18) // 17:54 PHT
    expect(phtRoundedHour('2026-09-28T22:16:10Z')).toBe(6)  // 06:16 PHT next day
    expect(phtRoundedHour('2026-09-28T21:56:00Z')).toBe(6)  // 05:56 PHT
    expect(phtRoundedHour('2026-09-28T15:30:00Z')).toBe(0)  // 23:30 PHT wraps to 0
  })
})

describe('hhmm', () => {
  it('pads', () => { expect(hhmm(6)).toBe('06:00'); expect(hhmm(18)).toBe('18:00') })
})

describe('aggregateSoundoffEvidence', () => {
  it('counts how many starts / ends sit at the modal hour', () => {
    const ev = aggregateSoundoffEvidence([
      row('DS', 'start', '2026-09-24T01:00:00Z'), // 09:00
      row('DS', 'start', '2026-09-25T01:05:00Z'), // 09:00
      row('DS', 'start', '2026-09-26T00:55:00Z'), // 09:00 (08:55)
      row('DS', 'start', '2026-09-27T02:00:00Z'), // 10:00
      row('DS', 'end', '2026-09-24T13:00:00Z'), // 21:00
      row('DS', 'end', '2026-09-25T13:10:00Z'), // 21:00
    ]).get('d1')!.day
    expect(ev).toMatchObject({ soundoffs45d: 4, modalStartHour: 9, modalStartCount: 3, ends: 2, modalEndHour: 21, modalEndCount: 2 })
  })

  it('counts start rows per shift, takes modal start/end hour and last date', () => {
    const m = aggregateSoundoffEvidence([
      row('NS', 'start', '2026-09-26T10:03:16Z'), // 18:03
      row('NS', 'start', '2026-09-27T09:57:08Z'), // 17:57 → 18
      row('NS', 'start', '2026-09-28T09:14:00Z'), // 17:14 → 17
      row('NS', 'end',   '2026-09-27T22:07:39Z'), // 06:07
      row('NS', 'end',   '2026-09-28T22:16:10Z'), // 06:16
      row('DS', 'start', '2026-09-23T22:05:00Z'), // 06:05
      row(null, 'day_off', '2026-09-24T02:00:00Z'),
    ])
    const ev = m.get('d1')!
    expect(ev.night).toEqual({ soundoffs45d: 3, modalStartHour: 18, modalStartCount: 2, ends: 2, modalEndCount: 2, modalEndHour: 6, lastSoundoffDate: '2026-09-29' })
    expect(ev.day.soundoffs45d).toBe(1)
    expect(ev.day.modalStartHour).toBe(6)
    expect(ev.day.modalEndHour).toBeNull()
  })

  it('breaks modal ties by the smaller hour and ignores unknown shifts', () => {
    const m = aggregateSoundoffEvidence([
      row('DS', 'start', '2026-09-23T22:00:00Z'), // 06
      row('DS', 'start', '2026-09-24T23:00:00Z'), // 07
      row('XX', 'start', '2026-09-24T23:00:00Z'),
    ])
    expect(m.get('d1')!.day.modalStartHour).toBe(6)
  })

  it('ignores inherited Object.prototype keys as shifts (constructor, toString, __proto__)', () => {
    for (const shift of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(aggregateSoundoffEvidence([row(shift, 'start', '2026-09-23T22:00:00Z')]).size, shift).toBe(0)
    }
  })

  it('skips a row with an unparseable submitted_at instead of throwing', () => {
    const m = aggregateSoundoffEvidence([
      row('DS', 'start', 'garbage'),
      row('DS', 'end', ''),
      row('DS', 'start', '2026-09-23T22:00:00Z'), // 06:00
    ])
    expect(m.get('d1')!.day).toEqual({ soundoffs45d: 1, modalStartHour: 6, modalStartCount: 1, ends: 0, modalEndCount: 0, modalEndHour: null, lastSoundoffDate: '2026-09-24' })
  })

  it('keeps two detachments in one batch separate', () => {
    const m = aggregateSoundoffEvidence([
      row('DS', 'start', '2026-09-23T22:00:00Z', 'a'), // 06:00
      row('DS', 'start', '2026-09-23T22:00:00Z', 'a'),
      row('NS', 'start', '2026-09-26T10:03:00Z', 'b'), // 18:03
    ])
    expect([...m.keys()].sort()).toEqual(['a', 'b'])
    expect(m.get('a')!.day.soundoffs45d).toBe(2)
    expect(m.get('a')!.night.soundoffs45d).toBe(0)
    expect(m.get('b')!.night.soundoffs45d).toBe(1)
    expect(m.get('b')!.day).toEqual(EMPTY_SHIFT_EVIDENCE)
  })

  it('a day_off row with a real shift moves only lastSoundoffDate (no hour, no count)', () => {
    const ev = aggregateSoundoffEvidence([row('DS', 'day_off', '2026-09-24T02:00:00Z')]).get('d1')!
    expect(ev.day).toEqual({ soundoffs45d: 0, modalStartHour: null, modalStartCount: 0, ends: 0, modalEndCount: 0, modalEndHour: null, lastSoundoffDate: '2026-09-24' })
    expect(ev.night).toEqual(EMPTY_SHIFT_EVIDENCE)
  })

  it('a day_off row with shift NULL (how production stores them) is ignored entirely', () => {
    expect(aggregateSoundoffEvidence([row(null, 'day_off', '2026-09-24T02:00:00Z')]).size).toBe(0)
  })

  it('a shift with only end rows: modalEndHour set, no start evidence', () => {
    const ev = aggregateSoundoffEvidence([
      row('NS', 'end', '2026-09-27T22:07:39Z'), // 06:07
      row('NS', 'end', '2026-09-28T22:16:10Z'), // 06:16
    ]).get('d1')!
    expect(ev.night).toEqual({ soundoffs45d: 0, modalStartHour: null, modalStartCount: 0, ends: 2, modalEndCount: 2, modalEndHour: 6, lastSoundoffDate: '2026-09-29' })
  })

  it('returns nothing for a store with no rows (callers use EMPTY_SHIFT_EVIDENCE)', () => {
    expect(aggregateSoundoffEvidence([]).size).toBe(0)
    expect(EMPTY_SHIFT_EVIDENCE).toEqual({ soundoffs45d: 0, modalStartHour: null, modalStartCount: 0, ends: 0, modalEndCount: 0, modalEndHour: null, lastSoundoffDate: null })
  })
})
