import { describe, it, expect } from 'vitest'
import {
  tallyCoverage, pickOnShift, needsSoundoffLookback, applyLastSoundoffs, coverageTone, POSTED_NAMES_CAP, ON_SHIFT_MAX_AGE_MS,
  UNAVAILABLE_COVERAGE, type GuardCoverage,
} from '../coverage'

const emp = (detachment_id: string | null, full_name: string | null = 'Guard') => ({ detachment_id, full_name })
const so = (guard_id: string, detachment_id: string, type: string, submitted_at: string) =>
  ({ guard_id, detachment_id, type, submitted_at })
const NOW = '2026-11-13T04:00:00Z'

describe('tallyCoverage', () => {
  it('counts posted guards per detachment and ignores rows for other detachments', () => {
    const m = tallyCoverage(['a', 'b'], [emp('a', 'Zed'), emp('a', 'Amy'), emp('zzz'), emp(null)], [], NOW)
    expect(m.get('a')).toMatchObject({ posted: 2, postedNames: ['Amy', 'Zed'], onShift: 0 })
    expect(m.get('b')).toMatchObject({ posted: 0, postedNames: [], onShift: 0 })
    expect(m.has('zzz')).toBe(false)
  })

  it('counts a guard on shift only when their last start/end is a start at that detachment', () => {
    const m = tallyCoverage(['a', 'b'], [], [
      so('g1', 'a', 'start', '2026-11-13T00:10:00Z'),
      so('g2', 'a', 'start', '2026-11-13T00:20:00Z'),
      so('g2', 'a', 'end', '2026-11-13T02:00:00Z'), // shift over
      so('g3', 'b', 'end', '2026-11-13T01:00:00Z'), // an orphan end is not on shift
    ], NOW)
    expect(m.get('a')!.onShift).toBe(1)
    expect(m.get('b')!.onShift).toBe(0)
  })

  it('does not trust input order', () => {
    const m = tallyCoverage(['a'], [], [
      so('g1', 'a', 'end', '2026-11-13T02:00:00Z'),
      so('g1', 'a', 'start', '2026-11-13T01:00:00Z'),
    ], NOW)
    expect(m.get('a')!.onShift).toBe(0)
  })

  it('counts a guard once, at the detachment of their last start', () => {
    const m = tallyCoverage(['a', 'b'], [], [
      so('g1', 'a', 'start', '2026-11-13T00:00:00Z'),
      so('g1', 'b', 'start', '2026-11-13T02:00:00Z'),
    ], NOW)
    expect(m.get('a')!.onShift + m.get('b')!.onShift).toBe(1)
    expect(m.get('b')!.onShift).toBe(1)
  })

  it('an end filed at another detachment after the start closes the shift', () => {
    const m = tallyCoverage(['a'], [], [
      so('g1', 'a', 'start', '2026-11-13T00:00:00Z'),
      so('g1', 'elsewhere', 'end', '2026-11-13T02:00:00Z'),
    ], NOW)
    expect(m.get('a')!.onShift).toBe(0)
  })

  it('on shift can exceed or fall below posted (borrowed / unposted guards are on shift too)', () => {
    const m = tallyCoverage(['a'], [emp('a')], [
      so('g1', 'a', 'start', '2026-11-13T00:00:00Z'),
      so('g2', 'a', 'start', '2026-11-13T00:05:00Z'),
    ], NOW)
    expect(m.get('a')).toMatchObject({ posted: 1, onShift: 2 })
  })

  it('caps the kept names but keeps the true posted count', () => {
    const many = Array.from({ length: POSTED_NAMES_CAP + 5 }, (_, i) => emp('a', `G${String(i).padStart(2, '0')}`))
    const c = tallyCoverage(['a'], many, [], NOW).get('a')!
    expect(c.posted).toBe(POSTED_NAMES_CAP + 5)
    expect(c.postedNames).toHaveLength(POSTED_NAMES_CAP)
  })
})

describe('pickOnShift (overnight carry-over, 24 h rule of lib/sa-payroll/on-duty-now.ts)', () => {
  const nowMs = Date.parse(NOW)
  const at = (msAgo: number) => new Date(nowMs - msAgo).toISOString()

  it('a start from yesterday evening still counts (overnight shift)', () => {
    expect([...pickOnShift([so('g1', 'a', 'start', '2026-11-12T11:00:00Z')], NOW).keys()]).toEqual(['g1'])
  })
  it('a start 24 h or older no longer counts; one just under does', () => {
    expect(pickOnShift([so('g1', 'a', 'start', at(ON_SHIFT_MAX_AGE_MS))], NOW).size).toBe(0)
    expect(pickOnShift([so('g1', 'a', 'start', at(ON_SHIFT_MAX_AGE_MS - 1000))], NOW).size).toBe(1)
  })
  it('ignores sound-offs filed after now and non start/end types', () => {
    expect(pickOnShift([so('g1', 'a', 'start', '2026-11-13T05:00:00Z')], NOW).size).toBe(0)
    expect(pickOnShift([so('g1', 'a', 'day_off', '2026-11-13T03:00:00Z')], NOW).size).toBe(0)
  })
  it('a stray day_off after a start does not end the shift', () => {
    const m = pickOnShift([so('g1', 'a', 'start', '2026-11-13T01:00:00Z'), so('g1', 'a', 'day_off', '2026-11-13T02:00:00Z')], NOW)
    expect(m.size).toBe(1)
  })
})

describe('last sound-off', () => {
  const cov = (over: Partial<GuardCoverage> = {}): GuardCoverage => ({ posted: 0, postedNames: [], onShift: 0, lastSoundoffDate: null, ...over })

  it('only looks back for detachments nobody is on shift at that are active or still have guards posted', () => {
    expect(needsSoundoffLookback('operational', cov())).toBe(true)
    expect(needsSoundoffLookback('single_post', cov({ posted: 1 }))).toBe(true)
    expect(needsSoundoffLookback('terminated', cov({ posted: 2 }))).toBe(true)
    expect(needsSoundoffLookback('terminated', cov())).toBe(false)
    expect(needsSoundoffLookback('operational', cov({ onShift: 1 }))).toBe(false)
    expect(needsSoundoffLookback('operational', UNAVAILABLE_COVERAGE)).toBe(false)
  })

  it('stores the PHT date of the latest sound-off (an evening-UTC instant lands on the next PHT day) and skips on-shift detachments', () => {
    const m = new Map([['a', cov()], ['b', cov({ onShift: 1 })]])
    applyLastSoundoffs(m, new Map([['a', '2026-11-10T17:00:00Z'], ['b', '2026-11-10T17:00:00Z'], ['zzz', '2026-11-10T00:00:00Z']]))
    expect(m.get('a')!.lastSoundoffDate).toBe('2026-11-11')
    expect(m.get('b')!.lastSoundoffDate).toBeNull()
  })
})

describe('coverageTone', () => {
  it('red when nobody is posted, green when somebody is on shift, amber when posted but nobody on shift, grey when unavailable', () => {
    expect(coverageTone({ posted: 0, postedNames: [], onShift: 0, lastSoundoffDate: null })).toBe('none')
    expect(coverageTone({ posted: 2, postedNames: [], onShift: 0, lastSoundoffDate: null })).toBe('posted_idle')
    expect(coverageTone({ posted: 2, postedNames: [], onShift: 1, lastSoundoffDate: null })).toBe('on_shift')
    expect(coverageTone({ posted: 0, postedNames: [], onShift: 1, lastSoundoffDate: null })).toBe('on_shift')
    expect(coverageTone(UNAVAILABLE_COVERAGE)).toBe('unknown')
  })
})

import { pickOnShift as pickOnShiftTie } from '../coverage'
describe('pickOnShift ties (#2259)', () => {
  it('a start and an end with the same submitted_at resolve by id, whatever order the database returned', () => {
    const at = '2026-11-12T01:00:00Z'
    const start = { id: 'b', guard_id: 'g1', detachment_id: 'd1', type: 'start', submitted_at: at }
    const end = { id: 'a', guard_id: 'g1', detachment_id: 'd1', type: 'end', submitted_at: at }
    const now = '2026-11-12T02:00:00Z'
    // ascending id: end (a) then start (b) -> the start is the last one -> on shift; the same either way round
    expect(pickOnShiftTie([start, end], now).has('g1')).toBe(true)
    expect(pickOnShiftTie([end, start], now).has('g1')).toBe(true)
  })
})
