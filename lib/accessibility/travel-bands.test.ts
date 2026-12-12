import { describe, it, expect } from 'vitest'
import {
  TRAVEL_GRADES, TRAVEL_BANDS, EFFECTIVE_SPEED_KMH,
  gradeForMinutes, bandIndex, computedMinutes, parseTravelMinutes,
  formatMinutes, GRADE_RAMP, routedMinutes, TRAVEL_CONGESTION_FACTOR,
} from './travel-bands'

describe('band table', () => {
  it('tiles the line with no gaps or overlaps', () => {
    expect(TRAVEL_BANDS.map((b) => b.grade)).toEqual(['A', 'B', 'C', 'D', 'E', 'F'])
    expect(TRAVEL_BANDS.map((b) => b.maxMinutes)).toEqual([30, 60, 90, 120, 240, Infinity])
  })

  it('exposes one ramp colour per grade', () => {
    expect(Object.keys(GRADE_RAMP).sort()).toEqual([...TRAVEL_GRADES].sort())
  })
})

describe('gradeForMinutes — exact boundaries', () => {
  const cases: Array<[number, string]> = [
    [0, 'A'], [1, 'A'], [30, 'A'],
    [30.5, 'B'], [31, 'B'], [60, 'B'],
    [61, 'C'], [90, 'C'],
    [91, 'D'], [120, 'D'],
    [121, 'E'], [240, 'E'],
    [241, 'F'], [600, 'F'],
  ]
  for (const [min, grade] of cases) {
    it(`${min} min -> ${grade}`, () => expect(gradeForMinutes(min)).toBe(grade))
  }

  it('returns null for null / negative / non-finite', () => {
    expect(gradeForMinutes(null)).toBeNull()
    expect(gradeForMinutes(-1)).toBeNull()
    expect(gradeForMinutes(Number.NaN)).toBeNull()
  })
})

describe('bandIndex', () => {
  it('is 0-based in band order', () => {
    expect(bandIndex('A')).toBe(0)
    expect(bandIndex('F')).toBe(5)
    expect(bandIndex('D') - bandIndex('B')).toBe(2)
  })
})

describe('computedMinutes', () => {
  it('divides km by the effective straight-line speed', () => {
    expect(EFFECTIVE_SPEED_KMH).toBe(15)
    expect(computedMinutes(15)).toBe(60)
    expect(computedMinutes(0)).toBe(0)
    expect(computedMinutes(40)).toBe(160)   // 40 km -> 2h40m -> band E
    expect(gradeForMinutes(computedMinutes(40))).toBe('E')
  })

  it('rounds to whole minutes and rejects bad input', () => {
    expect(computedMinutes(7.3)).toBe(29)
    expect(computedMinutes(null)).toBeNull()
    expect(computedMinutes(-5)).toBeNull()
  })
})

describe('parseTravelMinutes — real prod formats', () => {
  // Every string below is a real distinct value observed in production on
  // employees.travel_time_to_detachment / employees.travel_time (2026-08-17).
  const cases: Array<[string, number | null]> = [
    ['30 mins', 30], ['30mins', 30], ['30 minutes', 30], ['30minutes', 30],
    ['15 mins', 15], ['20mins', 20], ['40 minutes', 40], ['45mins', 45],
    ['1 hour', 60], ['1hour', 60], ['1hr', 60], ['1 hours', 60], ['2 hrs', 120],
    ['1 hour 30 mins', 90], ['1hr30m', 90], ['2 hours 15 minutes', 135],
    // bare integers > 5 are minutes
    ['30', 30], ['20', 20], ['45', 45], ['60', 60],
    // decimal strings from the legacy travel_time column
    ['30.0', 30], ['60.0', 60], ['90.0', 90], ['120.0', 120], ['180.0', 180],
    ['10.0', 10], ['22.0', 22],
    // bare decimals <= 5 are HOURS (spec rule)
    ['0.6', 36], ['0.3', 18], ['0.15', 9], ['0.45', 27], ['0.2', 12],
    ['2.0', 120], ['3.0', 180], ['5.0', 300],
    // junk
    ['', null], ['   ', null], ['n/a', null], ['walking distance', null],
    ['-30', null], ['0', null], ['9999', null],
  ]
  for (const [raw, expected] of cases) {
    it(`${JSON.stringify(raw)} -> ${expected}`, () => {
      expect(parseTravelMinutes(raw)).toBe(expected)
    })
  }

  it('handles null and undefined', () => {
    expect(parseTravelMinutes(null)).toBeNull()
    expect(parseTravelMinutes(undefined)).toBeNull()
  })
})

// PR2 widened the parser after auditing all 11,235 employees: 231 stored
// values were unreadable, and 146 distinct shapes showed a handful of fixable
// families. Every string below is a REAL distinct production value.
describe('parseTravelMinutes — PR2 legacy-recovery families', () => {
  const cases: Array<[string, number | null]> = [
    // trailing punctuation
    ['30 mins.', 30], ['30mins.', 30], ['45mins.', 45], ['2min.', 2],
    ['1hr.', 60], ['1 hrs.', 60], ['2HRS.', 120], ['30 min.', 30],
    // punctuation used as a separator
    ['30.minutes', 30], ['35.minutes', 35], ["1,hour's", 60], ['1hr.15mins.', 75],
    // hyphenated unit — NOT a range
    ['1-hrs', 60],
    // misspelled minute units
    ['45mns', 45], ['30 mns', 30], ['30mnts', 30], ['40mis', 40], ['30mi', 30],
    ['5 minates', 5], ['10minates', 10], ['30 minites', 30], ['1hr 30minits', 90],
    ['1hr 10mims', 70], ['50mnts', 50],
    // unpadded H:MM is a duration
    ['1:30', 90], ['1:00', 60], ['1:40', 100], ['2:00', 120],
    ['1:30mins', 90], ['1: 30mins', 90], ['1;30mins', 90],
    ['1:30 hr', 90], ['1:30hrs', 90], ['1:30 hours', 90], ['1:10 hrs', 70],
    ['1:30minz', 90],
    // ...but a zero-padded / >12 clock time is NOT. Reading these as durations
    // would manufacture a claim, so they stay unparseable on purpose.
    ['05:30', null], ['08:05 Pm', null], ['16:30', null],
    ['0930H', null], ['1745H', null], ['2130', null], ['0645hrs', null],
    // "and" between the hour and minute parts
    ['1 hour and 10 minutes', 70], ['1hour and 10 mins', 70],
    ['1hr and 30mns', 90], ['1hr and 5 minutes', 65], ['1 hour and 20 minutes', 80],
    // hedged ranges -> upper bound
    ['20 to 30 minutes', 30], ['15 to 20 mins', 20], ['30-40', 40], ['30-50', 50],
    ['15-20mins.', 20], ['20-30 min', 30], ['30 to 40 mins.', 40],
    ['10 to 25 mins', 25], ['3 to 5 minutes', 5], ['25 to 30 mins', 30],
    ['30 -45 mins', 45], ['20-30minutes', 30],
    // upper bound is the LARGER value, not just the second one
    ['1 hour or 45 minutes', 60], ['1hr or 50 mins', 60], ['40 minutes to 1hr', 60],
    // still genuinely not a duration
    ['Stay in detachment', null], ['Sleep', null], ['Walking', null],
    ['Brgy labayug sison pangasinan', null], ["McDonald's", null],
    ['0.0', null], ['same', null], ['0ne hour more', null],
  ]
  for (const [raw, expected] of cases) {
    it(`${JSON.stringify(raw)} -> ${expected}`, () => {
      expect(parseTravelMinutes(raw)).toBe(expected)
    })
  }

  // Reviewer-flagged: inheriting a unit unconditionally read "45 to 1hr." as
  // 45 HOURS (2700 min, discarded by the 24h cap -> null) and "10 or 1 hour"
  // as 10 hours. A wrong number is worse than null, so an inherited unit that
  // inverts the range is rejected.
  describe('range unit inheritance never inverts the range', () => {
    const cases: Array<[string, number | null]> = [
      ['45 to 1hr.', 60],          // 45 [minutes] to 1 hr — real production value
      ['45 to 1hr', 60],
      ['10 or 1 hour', 60],
      ['40 minutes to 1hr', 60],
      // ...while a genuinely distributive range still inherits
      ['3 to 5 minutes', 5],
      ['20 to 30 minutes', 30],
      ['2 to 4 hours', 240],
    ]
    for (const [raw, expected] of cases) {
      it(`${JSON.stringify(raw)} -> ${expected}`, () => {
        expect(parseTravelMinutes(raw)).toBe(expected)
      })
    }

    it('never returns more than the largest defensible reading of either side', () => {
      // "10 or 1 hour": the only sane readings are 10 min and 60 min.
      expect(parseTravelMinutes('10 or 1 hour')).toBeLessThanOrEqual(60)
    })
  })

  it('a range never reads lower than either endpoint alone', () => {
    for (const [range, a, b] of [['20 to 30 minutes', '20 mins', '30 mins'],
                                 ['1 hour or 45 minutes', '1 hour', '45 minutes']] as const) {
      const got = parseTravelMinutes(range)!
      expect(got).toBeGreaterThanOrEqual(parseTravelMinutes(a)!)
      expect(got).toBeGreaterThanOrEqual(parseTravelMinutes(b)!)
    }
  })
})

describe('routedMinutes', () => {
  it('applies the congestion factor to free-flow minutes and rounds', () => {
    expect(routedMinutes(60)).toBe(Math.round(60 * TRAVEL_CONGESTION_FACTOR))
  })
  it('floors at 1 minute and passes null through', () => {
    expect(routedMinutes(1)).toBeGreaterThanOrEqual(1)
    expect(routedMinutes(null)).toBeNull()
    expect(routedMinutes(-5)).toBeNull()
  })
  it('factor is calibrated within the sane band', () => {
    expect(TRAVEL_CONGESTION_FACTOR).toBeGreaterThanOrEqual(1)
    expect(TRAVEL_CONGESTION_FACTOR).toBeLessThanOrEqual(3)
  })
})

describe('formatMinutes', () => {
  it('renders compact PH-friendly durations', () => {
    expect(formatMinutes(0)).toBe('0m')
    expect(formatMinutes(45)).toBe('45m')
    expect(formatMinutes(60)).toBe('1h')
    expect(formatMinutes(90)).toBe('1h 30m')
    expect(formatMinutes(240)).toBe('4h')
    expect(formatMinutes(null)).toBe('—')
  })
})
