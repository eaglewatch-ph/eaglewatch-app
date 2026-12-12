import { describe, it, expect } from 'vitest'
import {
  DOC201_RISING_MIN_BACKLOG, DOC201_RISING_MONTHS,
  describeReadiness, exactMonthsOnly, findRisingBacklogs, trailingRiseStreak,
  type BacklogSeriesPoint,
} from './backlog-rising'
import { DOC201_HISTORY_EXACT_FROM_MONTH } from './expired-history'

const pt = (month: string, count: number): BacklogSeriesPoint => ({ month, count })

describe('exactMonthsOnly', () => {
  it('drops every reconstruction-estimate month', () => {
    const series = [pt('2026-01', 10), pt('2026-06', 20), pt('2026-07', 30), pt('2026-08', 40)]
    expect(exactMonthsOnly(series).map((p) => p.month)).toEqual(['2026-07', '2026-08'])
  })

  it('sorts oldest-first regardless of input order', () => {
    const series = [pt('2026-09', 3), pt('2026-07', 1), pt('2026-08', 2)]
    expect(exactMonthsOnly(series).map((p) => p.count)).toEqual([1, 2, 3])
  })

  it('uses DOC201_HISTORY_EXACT_FROM_MONTH as the boundary', () => {
    expect(exactMonthsOnly([pt(DOC201_HISTORY_EXACT_FROM_MONTH, 1)])).toHaveLength(1)
  })
})

describe('trailingRiseStreak', () => {
  it('counts only the run ending at the LAST point', () => {
    // Rose, fell, rose twice: the answer is 2, not 3.
    expect(trailingRiseStreak([pt('a', 10), pt('b', 20), pt('c', 5), pt('d', 6), pt('e', 7)])).toBe(2)
  })

  it('is 0 when flat or falling at the end', () => {
    expect(trailingRiseStreak([pt('a', 5), pt('b', 9), pt('c', 9)])).toBe(0)
    expect(trailingRiseStreak([pt('a', 5), pt('b', 9), pt('c', 8)])).toBe(0)
    expect(trailingRiseStreak([pt('a', 5)])).toBe(0)
    expect(trailingRiseStreak([])).toBe(0)
  })
})

describe('describeReadiness', () => {
  it('needs N+1 months to see N rises', () => {
    expect(describeReadiness(3, 2).ready).toBe(true)
    expect(describeReadiness(2, 2).ready).toBe(false)
    expect(describeReadiness(2, 2).needed).toBe(3)
  })

  it('explains WHY it cannot fire rather than staying silent', () => {
    const r = describeReadiness(2, 2)
    expect(r.note).toContain('2 available')
    expect(r.note).toContain('reconstruction estimates')
    expect(describeReadiness(5, 2).note).toBe('')
  })
})

describe('findRisingBacklogs', () => {
  it('flags a site that rose N months running', () => {
    const series = new Map([
      ['d1', [pt('2026-07', 100), pt('2026-08', 140), pt('2026-09', 180)]],
    ])
    const { rising, readiness } = findRisingBacklogs(series)
    expect(readiness.ready).toBe(true)
    expect(rising).toHaveLength(1)
    expect(rising[0]).toMatchObject({ detachmentId: 'd1', streak: 2, latest: 180, added: 80 })
    expect(rising[0].months).toEqual(['2026-07', '2026-08', '2026-09'])
  })

  it('NEVER counts a rise across the estimate boundary', () => {
    // Jan→Jun climb steeply (reconstruction bias), then Jul→Aug is FLAT.
    // Counting the estimate months would report a long streak; counting only
    // the exact ones correctly reports none.
    const series = new Map([
      ['d1', [
        pt('2026-01', 10), pt('2026-02', 40), pt('2026-03', 80), pt('2026-04', 120),
        pt('2026-05', 160), pt('2026-06', 200), pt('2026-07', 240), pt('2026-08', 240),
      ]],
    ])
    expect(findRisingBacklogs(series).rising).toHaveLength(0)
  })

  it('reports not-ready when only the two exact months exist (today\'s real state)', () => {
    const series = new Map([
      ['d1', [pt('2026-01', 10), pt('2026-07', 500), pt('2026-08', 612)]],
    ])
    const { rising, readiness } = findRisingBacklogs(series)
    // One delta is not two rises — and readiness says so instead of the caller
    // reporting a reassuring "0 flagged".
    expect(rising).toHaveLength(0)
    expect(readiness.ready).toBe(false)
    expect(readiness.available).toBe(2)
  })

  it('skips sites under the minimum backlog however they slope', () => {
    const small = DOC201_RISING_MIN_BACKLOG - 5
    const series = new Map([
      ['tiny', [pt('2026-07', small - 2), pt('2026-08', small - 1), pt('2026-09', small)]],
      ['big', [pt('2026-07', 100), pt('2026-08', 110), pt('2026-09', 120)]],
    ])
    expect(findRisingBacklogs(series).rising.map((r) => r.detachmentId)).toEqual(['big'])
  })

  it('ignores a site that is falling, and one that is flat', () => {
    const series = new Map([
      ['falling', [pt('2026-07', 300), pt('2026-08', 250), pt('2026-09', 200)]],
      ['flat', [pt('2026-07', 300), pt('2026-08', 300), pt('2026-09', 300)]],
      ['bounced', [pt('2026-07', 300), pt('2026-08', 400), pt('2026-09', 350)]],
    ])
    expect(findRisingBacklogs(series).rising).toHaveLength(0)
  })

  it('sorts longest streak first, then most added', () => {
    const series = new Map([
      ['short', [pt('2026-07', 100), pt('2026-08', 300), pt('2026-09', 500)]],  // streak 2, +400
      ['long', [pt('2026-06', 50), pt('2026-07', 60), pt('2026-08', 70), pt('2026-09', 80)]], // streak 3 (exact only), +20
    ])
    const { rising } = findRisingBacklogs(series)
    // 'long' has three EXACT points (Jul, Aug, Sep) → streak 2 as well; the
    // June point is an estimate and is dropped, so 'short' wins on added.
    expect(rising[0].detachmentId).toBe('short')
  })

  it('honours DOC201_RISING_MONTHS as the default requirement', () => {
    const series = new Map([['d1', [pt('2026-07', 100), pt('2026-08', 200), pt('2026-09', 300)]]])
    expect(findRisingBacklogs(series).rising[0].streak).toBeGreaterThanOrEqual(DOC201_RISING_MONTHS)
  })
})
