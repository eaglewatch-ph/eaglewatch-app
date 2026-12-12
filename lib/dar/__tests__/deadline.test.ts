import { describe, it, expect } from 'vitest'
import {
  lastShiftEndTs, computeDeadlineTs, isLate, minutesToDeadline, formatCountdown,
  type DarDutyWindows,
} from '../deadline'

// The two enrolled sites that have duty windows (Inoza Tower, Store 126)
// both carry exactly this shape on prod.
const TWELVES: DarDutyWindows = {
  duty_ds_start: '07:00:00', duty_ds_end: '19:00:00',
  duty_ns_start: '19:00:00', duty_ns_end: '07:00:00',
}
// The other four enrolled sites (Ayala North Exchange and Ayala East Gallery,
// Abiva, Hiyas) have no windows configured at all.
const NONE: DarDutyWindows = {
  duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null,
}

const D = '2026-09-14'

describe('lastShiftEndTs', () => {
  it('rolls a 19:00 -> 07:00 night shift to the NEXT morning', () => {
    // 07:00 PHT on 2026-09-15 == 23:00Z on 2026-09-14.
    expect(lastShiftEndTs(D, TWELVES).toISOString()).toBe('2026-09-14T23:00:00.000Z')
  })

  it('falls back to the end of the PHT work date when no window is configured', () => {
    // PHT midnight starting 2026-09-15 == 16:00Z on 2026-09-14.
    expect(lastShiftEndTs(D, NONE).toISOString()).toBe('2026-09-14T16:00:00.000Z')
    expect(lastShiftEndTs(D, null).toISOString()).toBe('2026-09-14T16:00:00.000Z')
  })

  it('uses the day shift end at a DS-only site', () => {
    const dsOnly: DarDutyWindows = { ...TWELVES, duty_ns_start: null, duty_ns_end: null }
    // 19:00 PHT == 11:00Z, same day.
    expect(lastShiftEndTs(D, dsOnly).toISOString()).toBe('2026-09-14T11:00:00.000Z')
  })

  it('does NOT roll a night window that ends after it starts', () => {
    const evening: DarDutyWindows = {
      duty_ds_start: null, duty_ds_end: null,
      duty_ns_start: '18:00:00', duty_ns_end: '23:00:00',
    }
    expect(lastShiftEndTs(D, evening).toISOString()).toBe('2026-09-14T15:00:00.000Z')
  })

  it('ignores a night end with no night start — mirrors duty_end_for_shift', () => {
    // duty_end_for_shift returns NULL for NS unless BOTH ends are set, because
    // it cannot decide the rollover without the start. If this helper answered
    // anyway, the TS deadline and the pg_cron sweeper would disagree.
    const halfNight: DarDutyWindows = {
      duty_ds_start: '07:00:00', duty_ds_end: '19:00:00',
      duty_ns_start: null, duty_ns_end: '07:00:00',
    }
    expect(lastShiftEndTs(D, halfNight).toISOString()).toBe('2026-09-14T11:00:00.000Z')
  })

  it('takes the LATER of the two shift ends, whichever is configured', () => {
    const nightFirst: DarDutyWindows = {
      duty_ds_start: '07:00:00', duty_ds_end: '19:00:00',
      duty_ns_start: '19:00:00', duty_ns_end: '22:00:00', // no rollover, ends before DS? no: 22:00 > 19:00
    }
    expect(lastShiftEndTs(D, nightFirst).toISOString()).toBe('2026-09-14T14:00:00.000Z')
  })

  it('accepts a bare HH:MM as well as the HH:MM:SS Postgres serializes', () => {
    const short: DarDutyWindows = {
      duty_ds_start: '07:00', duty_ds_end: '19:00',
      duty_ns_start: null, duty_ns_end: null,
    }
    expect(lastShiftEndTs(D, short).toISOString()).toBe('2026-09-14T11:00:00.000Z')
  })
})

describe('computeDeadlineTs', () => {
  it('is 09:00 PHT the next morning at a 12h/12h site on the default 120', () => {
    // 09:00 PHT 2026-09-15 == 01:00Z 2026-09-15.
    expect(computeDeadlineTs(D, 120, TWELVES).toISOString()).toBe('2026-09-15T01:00:00.000Z')
  })

  it('is 02:00 PHT the next morning at a site with no windows on the default 120', () => {
    expect(computeDeadlineTs(D, 120, NONE).toISOString()).toBe('2026-09-14T18:00:00.000Z')
  })
})

describe('isLate — the regression that motivated the semantic change', () => {
  // Before 2026-09-14 the deadline was minutes past PHT midnight OF THE WORK
  // DATE, i.e. 02:00 on the work date itself. Every one of these cases was
  // "late" under that reading, including filing before the shift had started.
  const at = (iso: string) => new Date(iso)

  it('a supervisor filing at 08:00 PHT the morning after the night shift is ON TIME', () => {
    // 08:00 PHT 2026-09-15 == 00:00Z 2026-09-15. NS ended 07:00, deadline 09:00.
    expect(isLate(at('2026-09-15T00:00:00Z'), D, 120, TWELVES)).toBe(false)
  })

  it('the same filing an hour later IS late', () => {
    // 10:00 PHT 2026-09-15 == 02:00Z. Past the 09:00 deadline.
    expect(isLate(at('2026-09-15T02:00:00Z'), D, 120, TWELVES)).toBe(true)
  })

  it('filing at 06:00 PHT ON the work date — before the day shift even starts — is not late', () => {
    // 06:00 PHT 2026-09-14 == 22:00Z 2026-09-13. The OLD formula called this
    // late (its deadline was 02:00 PHT the same morning), which is how every
    // DAR at every site came to be flagged.
    expect(isLate(at('2026-09-13T22:00:00Z'), D, 120, TWELVES)).toBe(false)
  })

  it('a windowless site is late from 02:00 PHT the NEXT morning, not the same one', () => {
    // 01:00 PHT 2026-09-15 == 17:00Z 2026-09-14 → still inside.
    expect(isLate(at('2026-09-14T17:00:00Z'), D, 120, NONE)).toBe(false)
    // 03:00 PHT 2026-09-15 == 19:00Z 2026-09-14 → past.
    expect(isLate(at('2026-09-14T19:00:00Z'), D, 120, NONE)).toBe(true)
  })

  it('is timezone-independent — the same instant answers the same in any host TZ', () => {
    // Every input above is an explicit instant and every window is read as
    // PHT, so there is no host-TZ leg to get wrong. Pin it anyway: this is the
    // helper the UTC Vercel server and the PHT browser both call.
    const instant = at('2026-09-15T00:59:00Z') // 08:59 PHT — one minute inside
    expect(isLate(instant, D, 120, TWELVES)).toBe(false)
    expect(isLate(new Date(instant.getTime() + 2 * 60_000), D, 120, TWELVES)).toBe(true)
  })
})

describe('minutesToDeadline', () => {
  it('is positive before the deadline and negative after', () => {
    expect(minutesToDeadline(new Date('2026-09-15T00:00:00Z'), D, 120, TWELVES)).toBe(60)
    expect(minutesToDeadline(new Date('2026-09-15T02:00:00Z'), D, 120, TWELVES)).toBe(-60)
  })
})

describe('formatCountdown', () => {
  it('reads as remaining or overdue', () => {
    expect(formatCountdown(90)).toEqual({ text: 'Deadline in 1h 30m', tone: 'green' })
    expect(formatCountdown(30)).toEqual({ text: 'Deadline in 30 min', tone: 'amber' })
    expect(formatCountdown(-45)).toEqual({ text: 'Past deadline by 45 min', tone: 'red' })
  })
})
