import { describe, it, expect } from 'vitest'
import {
  MAX_TRAVEL_HOURS, TRAVEL_HOUR_OPTIONS, TRAVEL_MINUTE_STEP, TRAVEL_MINUTE_OPTIONS,
  TRAVEL_QUICK_PICKS, splitMinutes, joinMinutes,
  formatCanonicalTravelTime, canonicalizeTravelTime, describeTravelMinutes,
  formatTravelClaim,
} from './travel-capture'
import { parseTravelMinutes, gradeForMinutes } from './travel-bands'

describe('option tables', () => {
  it('offers 0..MAX_TRAVEL_HOURS hours', () => {
    expect(TRAVEL_HOUR_OPTIONS[0]).toBe(0)
    expect(TRAVEL_HOUR_OPTIONS.at(-1)).toBe(MAX_TRAVEL_HOURS)
    expect(TRAVEL_HOUR_OPTIONS).toHaveLength(MAX_TRAVEL_HOURS + 1)
  })

  it('stays under the parser 24h ceiling at full scale', () => {
    const max = joinMinutes(MAX_TRAVEL_HOURS, TRAVEL_MINUTE_OPTIONS.at(-1)!)
    expect(parseTravelMinutes(formatCanonicalTravelTime(max))).toBe(max)
  })

  it('steps minutes by 5 and never reaches 60', () => {
    expect(TRAVEL_MINUTE_OPTIONS[0]).toBe(0)
    expect(TRAVEL_MINUTE_OPTIONS.at(-1)).toBe(60 - TRAVEL_MINUTE_STEP)
    for (const m of TRAVEL_MINUTE_OPTIONS) expect(m % TRAVEL_MINUTE_STEP).toBe(0)
  })

  it('quick picks are ascending, positive and land on real bands', () => {
    for (let i = 1; i < TRAVEL_QUICK_PICKS.length; i++) {
      expect(TRAVEL_QUICK_PICKS[i]).toBeGreaterThan(TRAVEL_QUICK_PICKS[i - 1])
    }
    for (const m of TRAVEL_QUICK_PICKS) expect(gradeForMinutes(m)).not.toBeNull()
  })
})

describe('splitMinutes / joinMinutes', () => {
  const cases: Array<[number, number, number]> = [
    [0, 0, 0],
    [5, 0, 5],
    [36, 0, 36],
    [60, 1, 0],
    [90, 1, 30],
    [125, 2, 5],
    [720, 12, 0],
  ]
  for (const [total, hours, minutes] of cases) {
    it(`${total} -> ${hours}h ${minutes}m`, () => {
      expect(splitMinutes(total)).toEqual({ hours, minutes })
      expect(joinMinutes(hours, minutes)).toBe(total)
    })
  }

  it('treats null / negative / non-finite as no answer', () => {
    expect(splitMinutes(null)).toEqual({ hours: 0, minutes: 0 })
    expect(splitMinutes(-30)).toEqual({ hours: 0, minutes: 0 })
    expect(splitMinutes(Number.NaN)).toEqual({ hours: 0, minutes: 0 })
    expect(joinMinutes(-1, -1)).toBe(0)
    expect(joinMinutes(Number.NaN, 30)).toBe(30)
  })

  it('round-trips every quick pick', () => {
    for (const m of TRAVEL_QUICK_PICKS) {
      const { hours, minutes } = splitMinutes(m)
      expect(joinMinutes(hours, minutes)).toBe(m)
    }
  })
})

describe('formatCanonicalTravelTime', () => {
  it('emits the spec-mandated "NN mins" form', () => {
    expect(formatCanonicalTravelTime(30)).toBe('30 mins')
    expect(formatCanonicalTravelTime(90)).toBe('90 mins')
    expect(formatCanonicalTravelTime(36.4)).toBe('36 mins')
  })

  it('emits empty string for no answer, so `required` blocks the submit', () => {
    expect(formatCanonicalTravelTime(null)).toBe('')
    expect(formatCanonicalTravelTime(undefined)).toBe('')
    expect(formatCanonicalTravelTime(0)).toBe('')
    expect(formatCanonicalTravelTime(-5)).toBe('')
    expect(formatCanonicalTravelTime(Number.NaN)).toBe('')
  })

  it('is readable back by the legacy parser', () => {
    for (const m of [1, 15, 30, 45, 60, 90, 120, 240, 720]) {
      expect(parseTravelMinutes(formatCanonicalTravelTime(m))).toBe(m)
    }
  })
})

describe('canonicalizeTravelTime — real production formats', () => {
  const cases: Array<[string, string | null]> = [
    ['30.0',          '30 mins'],   // legacy travel_time decimal string
    ['30 mins',       '30 mins'],
    ['30',            '30 mins'],
    ['1hr',           '60 mins'],
    ['1 hour',        '60 mins'],
    ['2 hours',       '120 mins'],
    ['1 hour 30 mins','90 mins'],
    ['1hr30m',        '90 mins'],
    ['0.6',           '36 mins'],   // bare decimal <= 5 reads as hours
    ['0.3',           '18 mins'],
    ['  45 minutes ', '45 mins'],
    ['45MINUTES',     '45 mins'],
    ['', null],
    ['   ', null],
    ['near lang',     null],
    ['n/a',           null],
    ['0',             null],
    ['-30',           null],
    ['48 hours',      null],        // past the 24h ceiling
  ]
  for (const [raw, expected] of cases) {
    it(`${JSON.stringify(raw)} -> ${JSON.stringify(expected)}`, () => {
      expect(canonicalizeTravelTime(raw)).toBe(expected)
    })
  }

  it('handles null / undefined', () => {
    expect(canonicalizeTravelTime(null)).toBeNull()
    expect(canonicalizeTravelTime(undefined)).toBeNull()
  })

  it('is idempotent — re-saving an already-canonical row is a no-op', () => {
    for (const raw of ['30.0', '1hr', '0.6', '1 hour 30 mins', '45 minutes']) {
      const once = canonicalizeTravelTime(raw)
      expect(canonicalizeTravelTime(once)).toBe(once)
    }
  })

  it('preserves the graded band it was parsed into', () => {
    for (const raw of ['30.0', '0.6', '1hr', '2 hours', '5 hours']) {
      const before = parseTravelMinutes(raw)
      const after = parseTravelMinutes(canonicalizeTravelTime(raw))
      expect(gradeForMinutes(after)).toBe(gradeForMinutes(before))
    }
  })
})

describe('formatTravelClaim — display surfaces', () => {
  it('leads with the duration, no footnote when the stored text already says it', () => {
    expect(formatTravelClaim('90 mins')).toEqual({ display: '1h 30m', original: null })
    expect(formatTravelClaim('45 mins')).toEqual({ display: '45m', original: null })
    expect(formatTravelClaim('120 mins')).toEqual({ display: '2h', original: null })
  })

  it('keeps the legacy text visible as evidence when it reads differently', () => {
    expect(formatTravelClaim('0.6')).toEqual({ display: '36m', original: '0.6' })
    expect(formatTravelClaim('1hr')).toEqual({ display: '1h', original: '1hr' })
    expect(formatTravelClaim('1:30')).toEqual({ display: '1h 30m', original: '1:30' })
    expect(formatTravelClaim('30 mins.')).toEqual({ display: '30m', original: '30 mins.' })
  })

  it('shows unreadable text verbatim rather than an em dash', () => {
    expect(formatTravelClaim('malapit lang')).toEqual({ display: 'malapit lang', original: null })
    expect(formatTravelClaim('Stay in detachment'))
      .toEqual({ display: 'Stay in detachment', original: null })
  })

  it('reports empty for empty', () => {
    expect(formatTravelClaim('')).toEqual({ display: '', original: null })
    expect(formatTravelClaim('   ')).toEqual({ display: '', original: null })
    expect(formatTravelClaim(null)).toEqual({ display: '', original: null })
    expect(formatTravelClaim(undefined)).toEqual({ display: '', original: null })
  })

  it('never footnotes a value the picker itself wrote', () => {
    for (const m of TRAVEL_QUICK_PICKS) {
      expect(formatTravelClaim(formatCanonicalTravelTime(m)).original).toBeNull()
    }
  })
})

describe('describeTravelMinutes', () => {
  it('is the human echo, not the stored form', () => {
    expect(describeTravelMinutes(90)).toBe('1h 30m')
    expect(describeTravelMinutes(45)).toBe('45m')
    expect(describeTravelMinutes(120)).toBe('2h')
    expect(describeTravelMinutes(null)).toBe('—')
  })
})
