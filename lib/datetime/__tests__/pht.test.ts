import { describe, it, expect } from 'vitest'
import {
  formatPhtRelative, phtDayBoundsUtc, isNoonPhtAnchor, diffDaysPHT, addDaysPHT, addYearsPHT, addMonthsPHT, monthBoundsPHT,
  phtLocalToIso, isoToPhtLocal, phtNowLocal, formatDatePHT, formatShortDatePHT, formatTimestampDatePHT, formatPhtTimeIso,
  dayOfWeekPHT, mondayOfWeekPHT, eachDayPHT, validPeriodParams, MAX_EACH_DAY_SPAN,
} from '../pht'

describe('phtLocalToIso — typed PHT wall-clock → UTC instant', () => {
  it('anchors a bare datetime-local as +08:00', () => {
    // The reference record from the incident_date bug: 8:40 PM PHT on May 6.
    expect(phtLocalToIso('2026-05-06T20:40')).toBe('2026-05-06T12:40:00.000Z')
    expect(phtLocalToIso('2026-06-01T06:00')).toBe('2026-05-31T22:00:00.000Z')
    expect(phtLocalToIso('2026-01-15T18:00')).toBe('2026-01-15T10:00:00.000Z')
  })
  it('ignores any seconds the input carries (minute precision)', () => {
    expect(phtLocalToIso('2026-05-06T20:40:59')).toBe('2026-05-06T12:40:00.000Z')
  })
  it('is idempotent — a value that already names its zone is not shifted again', () => {
    const once = phtLocalToIso('2026-05-06T20:40')!
    expect(phtLocalToIso(once)).toBe(once)
    expect(phtLocalToIso('2026-05-06T20:40:00+08:00')).toBe('2026-05-06T12:40:00.000Z')
    // PostgREST / Postgres text forms of a stored timestamptz.
    expect(phtLocalToIso('2026-05-06T12:40:00+00:00')).toBe('2026-05-06T12:40:00.000Z')
    expect(phtLocalToIso('2026-05-06 12:40:00+00')).toBe('2026-05-06T12:40:00.000Z')
  })
  it('returns null for empty / malformed / date-only input', () => {
    expect(phtLocalToIso('')).toBeNull()
    expect(phtLocalToIso(null)).toBeNull()
    expect(phtLocalToIso(undefined)).toBeNull()
    expect(phtLocalToIso('not-a-date')).toBeNull()
    // A date-only string ends in "-06", which must NOT read as a "-06:00" offset.
    expect(phtLocalToIso('2026-05-06')).toBeNull()
  })
})

describe('isoToPhtLocal — stored instant → datetime-local wall-clock', () => {
  it('renders the PHT wall-clock, not the UTC digits', () => {
    // Slicing the raw stored value would give "2026-05-06T12:40" — 8h off.
    expect(isoToPhtLocal('2026-05-06T12:40:00.000Z')).toBe('2026-05-06T20:40')
  })
  it('rolls the calendar day for instants in the PHT evening', () => {
    expect(isoToPhtLocal('2026-05-31T22:00:00.000Z')).toBe('2026-06-01T06:00')
  })
  it('round-trips with phtLocalToIso', () => {
    const local = '2026-05-06T20:40'
    expect(isoToPhtLocal(phtLocalToIso(local)!)).toBe(local)
  })
  it('passes a bare wall-clock through at minute precision', () => {
    expect(isoToPhtLocal('2026-05-06T20:40')).toBe('2026-05-06T20:40')
    expect(isoToPhtLocal('2026-05-06T20:40:31')).toBe('2026-05-06T20:40')
  })
  it('returns empty string for null / malformed input', () => {
    expect(isoToPhtLocal(null)).toBe('')
    expect(isoToPhtLocal(undefined)).toBe('')
    expect(isoToPhtLocal('')).toBe('')
    expect(isoToPhtLocal('not-a-date')).toBe('')
  })
})

describe('phtNowLocal', () => {
  it('seeds a datetime-local from an epoch, in PHT', () => {
    expect(phtNowLocal(Date.UTC(2026, 5, 1, 0, 0, 0))).toBe('2026-06-01T08:00')
  })
  it('round-trips back to the same instant', () => {
    const ms = Date.UTC(2026, 5, 1, 3, 45, 0)
    expect(phtLocalToIso(phtNowLocal(ms))).toBe('2026-06-01T03:45:00.000Z')
  })
})

describe('isNoonPhtAnchor', () => {
  it('is true for a noon-PHT date-anchor (SA-backfill shape)', () => {
    // `${workDate}T12:00:00+08:00` == 04:00:00Z
    expect(isNoonPhtAnchor('2026-07-02T04:00:00.000Z')).toBe(true)
    expect(isNoonPhtAnchor('2026-07-02T12:00:00+08:00')).toBe(true)
  })
  it('is false for a real filing time near noon (has sub-noon precision)', () => {
    expect(isNoonPhtAnchor('2026-07-02T04:06:12.482Z')).toBe(false) // 12:06 PHT
    expect(isNoonPhtAnchor('2026-07-02T04:00:00.137Z')).toBe(false) // 12:00:00.137 PHT
  })
  it('is false for an unparseable timestamp', () => {
    expect(isNoonPhtAnchor('not-a-date')).toBe(false)
  })
})

describe('phtDayBoundsUtc', () => {
  it('maps PHT midnight to UTC 16:00 of the previous day', () => {
    const { gteUtc, lteUtc } = phtDayBoundsUtc('2026-05-29')
    expect(gteUtc).toBe('2026-05-28T16:00:00.000Z')
    expect(lteUtc).toBe('2026-05-29T15:59:59.999Z')
  })

  it('round-trips a row reviewed at 02:34 PHT into the same PHT day bucket', () => {
    // 2026-05-28T18:34:38Z == 2026-05-29 02:34:38 PHT
    const reviewedAt = '2026-05-28T18:34:38.137Z'
    const { gteUtc, lteUtc } = phtDayBoundsUtc('2026-05-29')
    expect(reviewedAt >= gteUtc).toBe(true)
    expect(reviewedAt <= lteUtc).toBe(true)
  })

  it('excludes a row reviewed at 23:59 PHT of the previous day', () => {
    // 2026-05-28T15:59:00Z == 2026-05-28 23:59:00 PHT
    const reviewedAt = '2026-05-28T15:59:00.000Z'
    const { gteUtc } = phtDayBoundsUtc('2026-05-29')
    expect(reviewedAt < gteUtc).toBe(true)
  })

  it('excludes a row reviewed at 00:00 PHT of the next day', () => {
    // 2026-05-29T16:00:00Z == 2026-05-30 00:00:00 PHT
    const reviewedAt = '2026-05-29T16:00:00.000Z'
    const { lteUtc } = phtDayBoundsUtc('2026-05-29')
    expect(reviewedAt > lteUtc).toBe(true)
  })
})

describe('diffDaysPHT', () => {
  it('counts whole days from an earlier to a later date', () => {
    expect(diffDaysPHT('2026-07-01', '2026-07-31')).toBe(30)
    expect(diffDaysPHT('2026-07-20', '2026-07-21')).toBe(1)
    expect(diffDaysPHT('2026-07-20', '2026-07-20')).toBe(0)
  })

  it('is negative when `to` precedes `from`', () => {
    expect(diffDaysPHT('2026-07-31', '2026-07-01')).toBe(-30)
  })

  it('is stable across a month boundary', () => {
    expect(diffDaysPHT('2026-06-15', '2026-07-15')).toBe(30)
  })

  it('models the augmentation-lingering 30-day cutoff (report < today − 30 IS flagged)', () => {
    const today = '2026-07-21'
    const cutoff = addDaysPHT(today, -30) // 2026-06-21
    // Exactly 30 days old (report_date == cutoff) is NOT flagged — `< cutoff`.
    const exactly30 = addDaysPHT(today, -30) // 2026-06-21
    expect(exactly30 < cutoff).toBe(false)
    expect(diffDaysPHT(exactly30, today)).toBe(30)
    // 31 days old IS flagged.
    const days31 = addDaysPHT(today, -31) // 2026-06-20
    expect(days31 < cutoff).toBe(true)
    expect(diffDaysPHT(days31, today)).toBe(31)
    // 29 days old is NOT flagged.
    const days29 = addDaysPHT(today, -29)
    expect(days29 < cutoff).toBe(false)
  })
})

describe('formatPhtRelative', () => {
  const NOW_SEC = 1730000000

  it('returns "just now" within 60s', () => {
    expect(formatPhtRelative(NOW_SEC - 30, NOW_SEC)).toBe('just now')
    expect(formatPhtRelative(NOW_SEC, NOW_SEC)).toBe('just now')
  })

  it('returns "Nm ago" between 60s and 60m', () => {
    expect(formatPhtRelative(NOW_SEC - 120, NOW_SEC)).toBe('2m ago')
    expect(formatPhtRelative(NOW_SEC - 59 * 60, NOW_SEC)).toBe('59m ago')
  })

  it('returns "Nh ago" between 1h and 24h', () => {
    expect(formatPhtRelative(NOW_SEC - 3600, NOW_SEC)).toBe('1h ago')
    expect(formatPhtRelative(NOW_SEC - 5 * 3600, NOW_SEC)).toBe('5h ago')
    expect(formatPhtRelative(NOW_SEC - 23 * 3600, NOW_SEC)).toBe('23h ago')
  })

  it('returns "yesterday" between 24h and 48h', () => {
    expect(formatPhtRelative(NOW_SEC - 25 * 3600, NOW_SEC)).toBe('yesterday')
    expect(formatPhtRelative(NOW_SEC - 47 * 3600, NOW_SEC)).toBe('yesterday')
  })

  it('returns "Nd ago" for 2-6 days', () => {
    expect(formatPhtRelative(NOW_SEC - 2 * 86400, NOW_SEC)).toBe('2d ago')
    expect(formatPhtRelative(NOW_SEC - 6 * 86400, NOW_SEC)).toBe('6d ago')
  })

  it('returns "Nw ago" for ≥7 days', () => {
    expect(formatPhtRelative(NOW_SEC - 7 * 86400, NOW_SEC)).toBe('1w ago')
    expect(formatPhtRelative(NOW_SEC - 30 * 86400, NOW_SEC)).toBe('4w ago')
  })

  it('clamps future timestamps to "just now"', () => {
    expect(formatPhtRelative(NOW_SEC + 100, NOW_SEC)).toBe('just now')
  })
})

describe('monthBoundsPHT', () => {
  it('returns [first-of-month, first-of-next-month)', () => {
    expect(monthBoundsPHT('2026-10')).toEqual({ from: '2026-10-01', to: '2026-11-01' })
  })
  it('rolls December into January of the next year', () => {
    expect(monthBoundsPHT('2026-12')).toEqual({ from: '2026-12-01', to: '2027-01-01' })
  })
})

describe('addMonthsPHT — calendar-month shift', () => {
  it('shifts back and forward across year boundaries', () => {
    expect(addMonthsPHT('2026-10-01', -6)).toBe('2026-04-01')
    expect(addMonthsPHT('2026-02-15', -3)).toBe('2025-11-15')
    expect(addMonthsPHT('2026-11-20', 3)).toBe('2027-02-20')
  })
  it('overflows a missing day into the next month (Date#setUTCMonth semantics)', () => {
    expect(addMonthsPHT('2026-08-31', -6)).toBe('2026-03-03')
  })
  it('returns empty for an empty date', () => {
    expect(addMonthsPHT('', 1)).toBe('')
  })
})

describe('addYearsPHT — calendar-year shift', () => {
  it('keeps the month/day across a year', () => {
    expect(addYearsPHT('2026-09-30', -1)).toBe('2025-09-30')
  })
  it('rolls Feb 29 to Mar 1 in a non-leap year (matches setFullYear)', () => {
    expect(addYearsPHT('2028-02-29', -1)).toBe('2027-03-01')
  })
  it('spans a leap day as 366 days, not 365', () => {
    expect(diffDaysPHT(addYearsPHT('2028-03-01', -1), '2028-03-01')).toBe(366)
  })
  it('returns empty for empty input', () => {
    expect(addYearsPHT('', -1)).toBe('')
  })
})

describe('formatShortDatePHT — compact calendar date', () => {
  it('renders month + day, with the year on request', () => {
    expect(formatShortDatePHT('2026-10-09')).toBe('Oct 9')
    expect(formatShortDatePHT('2026-09-01', { year: true })).toBe('Sep 1, 2026')
  })
  it('does not shift the day at the year edges (noon anchor)', () => {
    expect(formatShortDatePHT('2026-01-01')).toBe('Jan 1')
    expect(formatShortDatePHT('2026-12-31', { year: true })).toBe('Dec 31, 2026')
  })
})

// Engine-stable overflow handling: V8 rolls 2026-02-30 over to March 2, JavaScriptCore returns Invalid Date.
describe('formatDatePHT / formatTimestampDatePHT / formatPhtTimeIso — non-existent calendar days', () => {
  const OVERFLOW = ['2026-02-30', '2026-02-29', '2025-02-29', '2026-04-31', '2026-06-31', '2026-04-31T10:00:00Z', '2026-02-29T10:00:00+08:00', '2026-13-01T00:00:00Z']
  it('print "Invalid Date" for every overflow string', () => {
    for (const s of OVERFLOW) {
      expect(formatDatePHT(s), 'formatDatePHT ' + s).toBe('Invalid Date')
      expect(formatTimestampDatePHT(s), 'formatTimestampDatePHT ' + s).toBe('Invalid Date')
      expect(formatTimestampDatePHT(s, { month: 'short' }), 'short ' + s).toBe('Invalid Date')
      expect(formatPhtTimeIso(s), 'formatPhtTimeIso ' + s).toBe('Invalid Date')
      expect(formatPhtTimeIso(s, false), 'formatPhtTimeIso 24h ' + s).toBe('Invalid Date')
    }
  })
  it('a leap day and every real shape stay byte-identical', () => {
    expect(formatDatePHT('2024-02-29')).toBe('February 29, 2024')
    expect(formatDatePHT('2026-06-06')).toBe('June 6, 2026')
    for (const s of ['2026-10-04T12:05:09.123456+00:00', '2026-10-04 12:05:09+00', '2026-10-04T20:05:09+08:00', '2026-10-04T12:05:09Z']) {
      expect(formatTimestampDatePHT(s), s).toBe('October 4, 2026')
      expect(formatTimestampDatePHT(s, { month: 'short' }), s).toBe('Oct 4, 2026')
      expect(formatPhtTimeIso(s), s).toBe('08:05 PM')
      expect(formatPhtTimeIso(s, false), s).toBe('20:05')
    }
  })
})

// A calendar day the month lacks (2026-02-30): V8 (Node = the server render, Chrome) rolls `new Date('…T12:00:00Z')` over
// to the next month; JavaScriptCore (every iPhone) returns Invalid Date and the helpers' toISOString() threw RangeError.
// The helpers now give V8's answer in every engine. Real WebKit is proven by `npm run test:webkit-datetime` (arith|… cases);
// here, (1) the new helpers equal the old V8 code over a whole grid, and (2) a JavaScriptCore-like Date no longer throws.
describe('date arithmetic on a non-existent calendar day — engine-stable', () => {
  // The pre-fix bodies, verbatim: under V8 they are the oracle (what the server has always computed).
  const legacy = {
    addDaysPHT: (date: string, n: number) => { if (!date) return ''; const dt = new Date(`${date}T12:00:00Z`); dt.setUTCDate(dt.getUTCDate() + n); return dt.toISOString().slice(0, 10) },
    addMonthsPHT: (date: string, n: number) => { if (!date) return ''; const dt = new Date(`${date}T12:00:00Z`); dt.setUTCMonth(dt.getUTCMonth() + n); return dt.toISOString().slice(0, 10) },
    addYearsPHT: (date: string, n: number) => { if (!date) return ''; const dt = new Date(`${date}T12:00:00Z`); dt.setUTCFullYear(dt.getUTCFullYear() + n); return dt.toISOString().slice(0, 10) },
    diffDaysPHT: (from: string, to: string) => Math.round((new Date(`${to}T12:00:00Z`).getTime() - new Date(`${from}T12:00:00Z`).getTime()) / 86400000),
    monthBoundsPHT: (month: string) => { const dt = new Date(`${month}-01T12:00:00Z`); const from = dt.toISOString().slice(0, 10); dt.setUTCMonth(dt.getUTCMonth() + 1); return { from, to: dt.toISOString().slice(0, 10) } },
    phtDayBoundsUtc: (date: string) => ({ gteUtc: new Date(`${date}T00:00:00.000+08:00`).toISOString(), lteUtc: new Date(`${date}T23:59:59.999+08:00`).toISOString() }),
  }
  const outcome = (f: () => unknown) => { try { return { v: f() } } catch (e) { return { threw: (e as Error).name } } }
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  const YEARS = [0, 1, 99, 100, 1970, 2024, 2025, 2026, 9999]
  const grid: string[] = []
  for (const y of YEARS) for (let m = 0; m <= 13; m++) for (let d = 0; d <= 32; d++) grid.push(`${pad(y, 4)}-${pad(m)}-${pad(d)}`)
  // Shapes outside the strict YYYY-MM-DD form keep the old parse whatever it was.
  grid.push('', '2026-2-3', '2026-02-3', ' 2026-02-03', '2026-02-03 ', '+002026-02-03', '2026/02/03', 'abc', '2026-02-30T00:00:00Z', '20260203')

  it('equals the pre-fix V8 code over the whole grid (value, or the same thrown error)', () => {
    let compared = 0
    for (const date of grid) {
      for (const n of [-400, -13, -1, 0, 1, 12, 31]) {
        expect(outcome(() => addDaysPHT(date, n)), `addDaysPHT ${date} ${n}`).toEqual(outcome(() => legacy.addDaysPHT(date, n)))
        expect(outcome(() => addMonthsPHT(date, n)), `addMonthsPHT ${date} ${n}`).toEqual(outcome(() => legacy.addMonthsPHT(date, n)))
        expect(outcome(() => addYearsPHT(date, n)), `addYearsPHT ${date} ${n}`).toEqual(outcome(() => legacy.addYearsPHT(date, n)))
        compared += 3
      }
      for (const other of ['2026-02-28', '2024-02-29', date]) {
        expect(outcome(() => diffDaysPHT(other, date)), `diffDaysPHT ${other} ${date}`).toEqual(outcome(() => legacy.diffDaysPHT(other, date)))
        expect(outcome(() => diffDaysPHT(date, other)), `diffDaysPHT ${date} ${other}`).toEqual(outcome(() => legacy.diffDaysPHT(date, other)))
        compared += 2
      }
      expect(outcome(() => phtDayBoundsUtc(date)), `phtDayBoundsUtc ${date}`).toEqual(outcome(() => legacy.phtDayBoundsUtc(date)))
      compared += 1
    }
    for (const y of YEARS) for (let m = 0; m <= 13; m++) {
      const month = `${pad(y, 4)}-${pad(m)}`
      expect(outcome(() => monthBoundsPHT(month)), `monthBoundsPHT ${month}`).toEqual(outcome(() => legacy.monthBoundsPHT(month)))
      compared += 1
    }
    // Not vacuous: the grid really holds roll-over days, throwing inputs and plain days.
    expect(compared).toBeGreaterThan(50_000)
    expect(outcome(() => legacy.addDaysPHT('2026-02-30', 0))).toEqual({ v: '2026-03-02' })
    expect(outcome(() => legacy.addDaysPHT('2026-13-01', 0))).toEqual({ threw: 'RangeError' })
  }, 30_000) // ~120k comparisons: ~4 s locally, headroom for a loaded CI runner

  describe('with a JavaScriptCore-like Date (an impossible day string parses to Invalid Date)', () => {
    const RealDate = Date
    const impossibleDay = (s: string) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s)
      if (!m) return false
      const t = new RealDate(0)
      t.setUTCFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
      return t.getUTCMonth() !== Number(m[2]) - 1 || t.getUTCDate() !== Number(m[3])
    }
    class JscLikeDate extends RealDate {
      constructor(...args: unknown[]) {
        if (args.length === 1 && typeof args[0] === 'string' && impossibleDay(args[0])) super(Number.NaN)
        else super(...(args as []))
      }
    }
    const asJsc = <T,>(f: () => T): T => {
      globalThis.Date = JscLikeDate as DateConstructor
      try { return f() } finally { globalThis.Date = RealDate }
    }
    it('the stand-in really behaves like JavaScriptCore (the pre-fix code throws under it)', () => {
      expect(() => asJsc(() => legacy.addDaysPHT('2026-02-30', 0))).toThrow(RangeError)
      expect(asJsc(() => legacy.diffDaysPHT('2026-02-28', '2026-02-30'))).toBeNaN()
      expect(asJsc(() => legacy.addDaysPHT('2026-02-28', 1))).toBe('2026-03-01')
    })
    it('every helper gives the V8 answer for a day the month lacks', () => {
      expect(asJsc(() => addDaysPHT('2026-02-30', 0))).toBe('2026-03-02')
      expect(asJsc(() => addDaysPHT('2026-04-31', 1))).toBe('2026-05-02')
      expect(asJsc(() => addDaysPHT('2025-02-29', -1))).toBe('2025-02-28')
      expect(asJsc(() => addMonthsPHT('2026-02-31', 1))).toBe('2026-04-03')
      expect(asJsc(() => addYearsPHT('2025-02-29', 1))).toBe('2026-03-01')
      expect(asJsc(() => diffDaysPHT('2026-02-28', '2026-02-30'))).toBe(2)
      expect(asJsc(() => phtDayBoundsUtc('2026-06-31'))).toEqual({ gteUtc: '2026-06-30T16:00:00.000Z', lteUtc: '2026-07-01T15:59:59.999Z' })
      for (const date of grid) {
        for (const n of [-1, 0, 1]) {
          expect(outcome(() => asJsc(() => addDaysPHT(date, n))), `jsc addDaysPHT ${date} ${n}`).toEqual(outcome(() => addDaysPHT(date, n)))
          expect(outcome(() => asJsc(() => addMonthsPHT(date, n))), `jsc addMonthsPHT ${date} ${n}`).toEqual(outcome(() => addMonthsPHT(date, n)))
          expect(outcome(() => asJsc(() => addYearsPHT(date, n))), `jsc addYearsPHT ${date} ${n}`).toEqual(outcome(() => addYearsPHT(date, n)))
        }
        expect(outcome(() => asJsc(() => diffDaysPHT('2026-02-28', date))), `jsc diffDaysPHT ${date}`).toEqual(outcome(() => diffDaysPHT('2026-02-28', date)))
        expect(outcome(() => asJsc(() => phtDayBoundsUtc(date))), `jsc phtDayBoundsUtc ${date}`).toEqual(outcome(() => phtDayBoundsUtc(date)))
      }
    })
  })
})

describe('dayOfWeekPHT / mondayOfWeekPHT / eachDayPHT', () => {
  it('dayOfWeekPHT: 0=Sun..6=Sat', () => {
    expect(dayOfWeekPHT('2026-10-04')).toBe(0) // Sunday
    expect(dayOfWeekPHT('2026-10-05')).toBe(1)
    expect(dayOfWeekPHT('2026-10-10')).toBe(6)
    expect(dayOfWeekPHT('2024-02-29')).toBe(4)
  })
  it('dayOfWeekPHT: an impossible day rolls over like V8 (2026-02-30 = 2026-03-02, a Monday)', () => {
    expect(dayOfWeekPHT('2026-02-30')).toBe(1)
    expect(dayOfWeekPHT('2025-02-29')).toBe(6) // = 2025-03-01, Saturday
  })
  it('mondayOfWeekPHT: Monday-anchored; Sunday belongs to the week starting 6 days earlier', () => {
    expect(mondayOfWeekPHT('2026-10-05')).toBe('2026-10-05') // Monday
    expect(mondayOfWeekPHT('2026-10-07')).toBe('2026-10-05')
    expect(mondayOfWeekPHT('2026-10-11')).toBe('2026-10-05') // Sunday
    expect(mondayOfWeekPHT('2026-10-12')).toBe('2026-10-12')
    expect(mondayOfWeekPHT('2026-01-01')).toBe('2025-12-29') // crosses a year
    expect(mondayOfWeekPHT('2024-03-01')).toBe('2024-02-26') // leap-year Feb
  })
  it('mondayOfWeekPHT: an impossible day rolls over first', () => {
    expect(mondayOfWeekPHT('2026-02-30')).toBe('2026-03-02') // 03-02 is a Monday
    expect(mondayOfWeekPHT('2025-02-29')).toBe('2025-02-24') // 03-01 is a Saturday
  })
  it('eachDayPHT: inclusive range, single day, and empty when from > to', () => {
    expect(eachDayPHT('2026-10-01', '2026-10-03')).toEqual(['2026-10-01', '2026-10-02', '2026-10-03'])
    expect(eachDayPHT('2026-10-01', '2026-10-01')).toEqual(['2026-10-01'])
    expect(eachDayPHT('2026-10-02', '2026-10-01')).toEqual([])
    expect(eachDayPHT('2026-02-27', '2026-03-02')).toEqual(['2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02'])
    expect(eachDayPHT('2024-02-28', '2024-03-01')).toEqual(['2024-02-28', '2024-02-29', '2024-03-01'])
  })
  it("eachDayPHT: an impossible end day behaves like V8's Date comparison (2026-02-30 = 03-02)", () => {
    expect(eachDayPHT('2026-02-27', '2026-02-30')).toEqual(['2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02'])
    expect(eachDayPHT('2025-02-28', '2025-02-29')).toEqual(['2025-02-28', '2025-03-01'])
  })
  it('eachDayPHT: an impossible start day is normalised too', () => {
    expect(eachDayPHT('2026-02-30', '2026-03-03')).toEqual(['2026-03-02', '2026-03-03'])
  })
  // Past 9999-12-31 addDaysPHT yields "+010000-01-…", which sorts BEFORE "9999-…" as a string, so a string-compared
  // loop never advanced (server hang for a URL param). The 2s timeout makes a regression fail instead of hanging.
  it('eachDayPHT: terminates for an end at 9999-12-31 (a huge span throws the cap error)', { timeout: 2000 }, () => {
    expect(() => eachDayPHT('2026-01-01', '9999-12-31')).toThrow(RangeError)
  })
  it('eachDayPHT: an end past year 9999 is not a strict date -> []', { timeout: 2000 }, () => {
    expect(eachDayPHT('9999-12-30', '9999-12-31')).toEqual(['9999-12-30', '9999-12-31'])
    expect(eachDayPHT('9999-12-31', '+010000-01-01')).toEqual([])
    expect(eachDayPHT('2026-01-01', '+010000-01-01')).toEqual([])
    expect(eachDayPHT('+010000-01-01', '2026-01-01')).toEqual([])
    expect(eachDayPHT('garbage', '2026-01-01')).toEqual([])
    expect(eachDayPHT('2026-01-01', '2026-13-01')).toEqual([])
  })
  it('eachDayPHT: caps the span (3660 days works, 3661 throws loudly)', () => {
    expect(MAX_EACH_DAY_SPAN).toBe(3660)
    expect(eachDayPHT('2020-01-01', addDaysPHT('2020-01-01', 3660))).toHaveLength(3661)
    expect(() => eachDayPHT('2020-01-01', addDaysPHT('2020-01-01', 3661))).toThrow(RangeError)
    expect(() => eachDayPHT('0001-01-01', '9999-12-31')).toThrow('eachDayPHT: range exceeds 3660 days')
  })
})

describe('validPeriodParams', () => {
  it('passes a valid half-month payroll period through', () => {
    expect(validPeriodParams('2026-10-01', '2026-10-15')).toEqual({ start: '2026-10-01', end: '2026-10-15' })
    expect(validPeriodParams('2026-10-16', '2026-10-31')).toEqual({ start: '2026-10-16', end: '2026-10-31' })
  })
  it('accepts a single day and a 366-day span, rejects a 367-day span', () => {
    expect(validPeriodParams('2026-10-01', '2026-10-01')).not.toBeNull()
    expect(validPeriodParams('2024-01-01', '2025-01-01')).not.toBeNull() // diff 366
    expect(validPeriodParams('2024-01-01', '2025-01-02')).toBeNull() // diff 367
    expect(validPeriodParams('2020-01-01', '2020-06-30', 100)).toBeNull()
    // The deployment report / unmanned tab pass the eachDayPHT cap: a span eachDayPHT accepts is accepted, one past it falls back.
    expect(validPeriodParams('2020-01-01', addDaysPHT('2020-01-01', MAX_EACH_DAY_SPAN), MAX_EACH_DAY_SPAN)).not.toBeNull()
    expect(validPeriodParams('2020-01-01', addDaysPHT('2020-01-01', MAX_EACH_DAY_SPAN + 1), MAX_EACH_DAY_SPAN)).toBeNull()
  })
  it('rejects garbage, missing values, impossible days, reversed and out-of-range ends', () => {
    expect(validPeriodParams(undefined, '2026-10-15')).toBeNull()
    expect(validPeriodParams('2026-10-01', undefined)).toBeNull()
    expect(validPeriodParams('', '')).toBeNull()
    expect(validPeriodParams('abc', '2026-10-15')).toBeNull()
    expect(validPeriodParams('2026-10-01', '2026-10-1')).toBeNull()
    expect(validPeriodParams('2026-02-30', '2026-03-05')).toBeNull()
    expect(validPeriodParams('2026-10-15', '2026-10-01')).toBeNull()
    expect(validPeriodParams('2026-01-01', '9999-12-31')).toBeNull()
    expect(validPeriodParams('9999-12-31', '+010000-01-01')).toBeNull()
  })
})
