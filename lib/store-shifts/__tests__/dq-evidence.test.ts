// lib/store-shifts/__tests__/dq-evidence.test.ts
import { describe, expect, it } from 'vitest'
import { aggregateSoundoffEvidence, phtRoundedHour, hhmm, EMPTY_SHIFT_EVIDENCE } from '../dq-evidence'
import { shiftConfidence } from '../evidence-strength'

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
  it('counts how many starts fit the suggested hour and how many ends sit at the modal hour', () => {
    const ev = aggregateSoundoffEvidence([
      row('DS', 'start', '2026-09-24T01:00:00Z'), // 09:00
      row('DS', 'start', '2026-09-25T01:05:00Z'), // 09:00
      row('DS', 'start', '2026-09-26T00:55:00Z'), // 09:00 (08:55)
      row('DS', 'start', '2026-09-27T02:00:00Z'), // 10:00
      row('DS', 'end', '2026-09-24T13:00:00Z'), // 21:00
      row('DS', 'end', '2026-09-25T13:10:00Z'), // 21:00
    ]).get('d1')!.day
    expect(ev).toMatchObject({ soundoffs45d: 4, modalStartHour: 10, modalStartCount: 2, ends: 2, modalEndHour: 21, modalEndCount: 2 })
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
    expect(ev.night).toEqual({ soundoffs45d: 3, timedStarts: 3, modalStartHour: 18, modalStartCount: 3, lateShare: 0, startMoved: false, mostOnTimeEarlier: false, weekendStartHour: null, ends: 2, modalEndCount: 2, modalEndHour: 6, lastSoundoffDate: '2026-09-29' })
    expect(ev.day.soundoffs45d).toBe(1)
    expect(ev.day.modalStartHour).toBe(6)
    expect(ev.day.modalEndHour).toBeNull()
  })

  // An SA-entered start is stamped 12:00:00 as a date only: counted as a shift, never as a late sign-in.
  it('leaves SA-entered noon placeholders out of the late share', () => {
    const ev = aggregateSoundoffEvidence([
      row('DS', 'start', '2026-09-24T01:00:00Z'), // 09:00
      row('DS', 'start', '2026-09-25T01:05:00Z'), // 09:05
      row('DS', 'start', '2026-09-26T04:00:00Z'), // 12:00:00 placeholder
    ]).get('d1')!.day
    expect(ev).toMatchObject({ soundoffs45d: 3, modalStartHour: 9, lateShare: 0 })
  })

  // With no clock-in time at all there is nothing to suggest: noon is only the date stamp, not a 12:00 shift.
  it('suggests no hour when every start is a noon placeholder, but still counts the shifts', () => {
    const ev = aggregateSoundoffEvidence(
      Array.from({ length: 15 }, (_, i) => row('DS', 'start', `2026-09-${String(i + 1).padStart(2, '0')}T04:00:00Z`)),
    ).get('d1')!.day
    expect(ev).toMatchObject({ soundoffs45d: 15, modalStartHour: null, modalStartCount: 0, lateShare: null })
  })

  // An SA backfill stamps an End at noon too: a date, not a 12:00 clock-out.
  it('leaves SA-entered noon placeholders out of the clock-out evidence, but keeps their date', () => {
    const ev = aggregateSoundoffEvidence([
      row('DS', 'start', '2026-09-24T01:00:00Z'), // 09:00
      row('DS', 'end', '2026-09-26T04:00:00Z'), // 12:00:00 placeholder
    ]).get('d1')!.day
    expect(ev).toMatchObject({ ends: 0, modalEndCount: 0, modalEndHour: null, lastSoundoffDate: '2026-09-26' })
  })

  // A staff-filed End's time is derived (Start + hours), not recorded: it must not feed the usual clock-out.
  it('leaves a staff-filed End out of the clock-out evidence at any time of day, but keeps its date', () => {
    const ev = aggregateSoundoffEvidence([
      { ...row('NS', 'end', '2026-09-27T11:00:00Z'), filed_on_behalf: true }, // 19:00
    ]).get('d1')!.night
    expect(ev).toMatchObject({ ends: 0, modalEndCount: 0, modalEndHour: null, lastSoundoffDate: '2026-09-27' })
  })

  it('breaks modal ties by the smaller hour and ignores unknown shifts', () => {
    const m = aggregateSoundoffEvidence([
      row('DS', 'start', '2026-09-25T01:00:00Z'), // 09
      row('DS', 'start', '2026-09-23T22:00:00Z'), // 06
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
    expect(m.get('d1')!.day).toEqual({ soundoffs45d: 1, timedStarts: 1, modalStartHour: 6, modalStartCount: 1, lateShare: 0, startMoved: false, mostOnTimeEarlier: false, weekendStartHour: null, ends: 0, modalEndCount: 0, modalEndHour: null, lastSoundoffDate: '2026-09-24' })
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
    expect(ev.day).toEqual({ soundoffs45d: 0, timedStarts: 0, modalStartHour: null, modalStartCount: 0, lateShare: null, startMoved: false, mostOnTimeEarlier: false, weekendStartHour: null, ends: 0, modalEndCount: 0, modalEndHour: null, lastSoundoffDate: '2026-09-24' })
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
    expect(ev.night).toEqual({ soundoffs45d: 0, timedStarts: 0, modalStartHour: null, modalStartCount: 0, lateShare: null, startMoved: false, mostOnTimeEarlier: false, weekendStartHour: null, ends: 2, modalEndCount: 2, modalEndHour: 6, lastSoundoffDate: '2026-09-29' })
  })

  it('returns nothing for a store with no rows (callers use EMPTY_SHIFT_EVIDENCE)', () => {
    expect(aggregateSoundoffEvidence([]).size).toBe(0)
    expect(EMPTY_SHIFT_EVIDENCE).toEqual({ soundoffs45d: 0, timedStarts: 0, modalStartHour: null, modalStartCount: 0, lateShare: null, startMoved: false, mostOnTimeEarlier: false, weekendStartHour: null, ends: 0, modalEndCount: 0, modalEndHour: null, lastSoundoffDate: null })
  })
})

// #543: guards sign in up to ~45 minutes early, so the rounded usual clock-in can sit an hour before the real start.
describe('suggested start hour', () => {
  // Synthetic PHT sign-ins. 2026-09-28 is a Monday, 10-03 a Saturday.
  const at = (date: string, pht: string) => row('DS', 'start', new Date(`${date}T${pht}:00+08:00`).toISOString())
  const WEEK = ['2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02']
  const WEEKEND = ['2026-10-03', '2026-10-04', '2026-10-10', '2026-10-11', '2026-10-17']
  const day = (rows: ReturnType<typeof at>[]) => aggregateSoundoffEvidence(rows).get('d1')!.day
  const onDays = (times: string[], dates = WEEK) => day(times.map((t, i) => at(dates[i], t)))

  it('suggests 10:00, not 09:00, for sign-ins at 09:15-09:29 (they would mark later arrivals late)', () => {
    expect(onDays(['09:15', '09:18', '09:22', '09:25', '09:29']))
      .toMatchObject({ modalStartHour: 10, modalStartCount: 5, lateShare: 0, startMoved: true })
  })

  it('still suggests 09:00 for on-time sign-ins at 08:45-09:10 (not everyone gets pushed an hour later)', () => {
    expect(onDays(['08:45', '08:50', '08:58', '09:05', '09:10']))
      .toMatchObject({ modalStartHour: 9, modalStartCount: 5, lateShare: 0, startMoved: false, weekendStartHour: null })
  })

  it('suggests the weekday 11:00 and records the weekend 10:00 (a mixed count would hide the second pattern)', () => {
    const ev = day([...WEEK.map((d) => at(d, '10:50')), ...WEEKEND.map((d) => at(d, '09:50'))])
    expect(ev).toMatchObject({ modalStartHour: 11, weekendStartHour: 10, modalStartCount: 5, lateShare: 0 })
  })

  // Non-Compliance wraps into (-720, 720]: 21:00 against a 09:00 start is 12 h late there, not 12 h early.
  it('counts a sign-in exactly 12 h after the suggested start as late, as Non-Compliance does', () => {
    expect(onDays(['09:00', '09:00', '09:00', '09:00', '21:00', '21:00'], [...WEEK, '2026-10-05']))
      .toMatchObject({ modalStartHour: 9, lateShare: 1 / 3 })
  })

  it('suggests 00:00 for night sign-ins just before midnight (the hour and the lateness must wrap the day)', () => {
    expect(onDays(['23:20', '23:22', '23:25', '23:28', '00:05']))
      .toMatchObject({ modalStartHour: 0, modalStartCount: 5, lateShare: 0, startMoved: true })
  })

  const tenHours = { start: '10:00', end: '20:00', endBasis: 'rate' as const }
  // Twenty weekdays, 2026-09-07 (a Monday) to 10-02.
  const WEEKS = [7, 8, 9, 10, 11, 14, 15, 16, 17, 18, 21, 22, 23, 24, 25]
    .map((d) => `2026-09-${String(d).padStart(2, '0')}`).concat(WEEK)

  // #543's Ready case. LATE_GRACE_MINUTES (15) makes 09:15 on time for 09:00, but it is one of five, not most.
  it('keeps a start moved for sign-ins at 09:15-09:29 Ready to fill', () => {
    const ev = onDays(['09:15', '09:18', '09:22', '09:25', '09:29'])
    expect(shiftConfidence(ev, tenHours).tier).toBe('some')
  })

  // Moving to 10:00 would stop flagging the 09:40 arrivals, so a person has to look before it is filled.
  it('does not pre-tick a moved start when most sign-ins were on time for the earlier hour', () => {
    const ev = day(WEEKS.map((d, i) => at(d, i < 15 ? '09:05' : '09:40')))
    expect(ev).toMatchObject({ modalStartHour: 10, startMoved: true })
    expect(shiftConfidence(ev, tenHours).tier).toBe('mixed')
  })

  // A placeholder has no time, so it cannot make up the five sign-ins a suggestion needs.
  it('does not count noon placeholders toward the five starts that make a suggestion Ready', () => {
    const ev = day([at(WEEK[0], '09:20'), at(WEEK[1], '09:20'), at(WEEK[2], '09:40'), at(WEEK[3], '12:00'), at(WEEK[4], '12:00')])
    expect(ev).toMatchObject({ soundoffs45d: 5, modalStartHour: 10, modalStartCount: 3 })
    expect(shiftConfidence(ev, tenHours).tier).toBe('few')
  })
})
