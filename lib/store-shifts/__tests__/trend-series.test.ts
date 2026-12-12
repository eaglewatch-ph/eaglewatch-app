import { describe, it, expect } from 'vitest'
import {
  buildTrendDays, trendRegions, summarizeSeries, fitDomain, sparkSeries, deltaNote, tileTrend,
  pointFromDbRow, pointFromSnapshotRow, changeTone, authHistoryNote, firstAuthSnapshotDay, vacancyHistoryNote, VACANCY_COUNT_FROM, TREND_METRICS, type TrendPoint,
} from '../trend-series'

const P = (date: string, region: string, over: Partial<TrendPoint> = {}): TrendPoint => ({
  date, region,
  ...(Object.fromEntries(TREND_METRICS.map((m) => [m, 0])) as Record<string, number>),
  authPosts: null, authDayPosts: null, authNightPosts: null,
  ...over,
} as TrendPoint)

describe('buildTrendDays', () => {
  const range = { from: '2026-10-01', to: '2026-10-05' }
  it('fills every date; a missing snapshot day is a gap (null), never 0', () => {
    const days = buildTrendDays([P('2026-10-01', 'Combined', { totalPosts: 10 }), P('2026-10-03', 'Combined', { totalPosts: 12 })], [], range, 'Combined')
    expect(days.map((d) => d.date)).toEqual(['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05'])
    expect(days.map((d) => d.values.totalPosts)).toEqual([10, null, 12, null, null])
  })
  it('only the selected region is used', () => {
    const days = buildTrendDays([P('2026-10-01', 'NCR', { totalPosts: 4 }), P('2026-10-01', 'Combined', { totalPosts: 10 })], [], range, 'NCR')
    expect(days[0].values.totalPosts).toBe(4)
  })
  it('the live point replaces a snapshot already stamped today (no duplicate date)', () => {
    const days = buildTrendDays([P('2026-10-05', 'Combined', { totalPosts: 10 })], [P('2026-10-05', 'Combined', { totalPosts: 11 })], range, 'Combined')
    expect(days).toHaveLength(5)
    expect(days[4]).toMatchObject({ date: '2026-10-05', live: true })
    expect(days[4].values.totalPosts).toBe(11)
  })
  it('a live point outside the range is ignored', () => {
    const days = buildTrendDays([], [P('2026-10-06', 'Combined', { totalPosts: 11 })], range, 'Combined')
    expect(days.some((d) => d.live)).toBe(false)
  })
})

describe('trendRegions', () => {
  it('Combined first, then preferred order, then extras A→Z', () => {
    const pts = [P('2026-10-01', 'Other'), P('2026-10-01', 'NCR'), P('2026-10-01', 'Combined')]
    expect(trendRegions(pts, [P('2026-10-05', 'Luzon')], ['NCR', 'Luzon', 'Visayas'])).toEqual(['Combined', 'NCR', 'Luzon', 'Other'])
  })
})

describe('summarizeSeries', () => {
  it('first→last, change, avg over days WITH a value, min, max; live flagged', () => {
    const days = buildTrendDays(
      [P('2026-10-01', 'Combined', { totalPosts: 10 }), P('2026-10-03', 'Combined', { totalPosts: 14 })],
      [P('2026-10-05', 'Combined', { totalPosts: 12 })],
      { from: '2026-10-01', to: '2026-10-05' }, 'Combined')
    expect(summarizeSeries(days, 'totalPosts')).toEqual({
      first: { date: '2026-10-01', value: 10 },
      last: { date: '2026-10-05', value: 12, live: true },
      change: 2, avg: 12, days: 3, min: 10, max: 14,
    })
  })
  it('all-null series (authorized guards before Oct 5) → empty summary, not zeros', () => {
    const days = buildTrendDays([P('2026-10-01', 'Combined')], [], { from: '2026-10-01', to: '2026-10-02' }, 'Combined')
    expect(summarizeSeries(days, 'authPosts')).toEqual({ first: null, last: null, change: null, avg: null, days: 0, min: null, max: null })
  })
  it('single point: change 0', () => {
    const days = buildTrendDays([P('2026-10-01', 'Combined', { totalPosts: 7 })], [], { from: '2026-10-01', to: '2026-10-01' }, 'Combined')
    expect(summarizeSeries(days, 'totalPosts')).toMatchObject({ change: 0, avg: 7, days: 1 })
  })
})

describe('fitDomain / sparkSeries / deltaNote', () => {
  it('fits close values with padding, floored at 0', () => {
    const [lo, hi] = fitDomain([1774, 1840])!
    expect(lo).toBeGreaterThan(1700)
    expect(lo).toBeLessThan(1774)
    expect(hi).toBeGreaterThan(1840)
    expect(fitDomain([0, 3])![0]).toBe(0)
  })
  it('constant and single → ±1, never inverted; empty → null', () => {
    expect(fitDomain([160, 160])).toEqual([159, 161])
    expect(fitDomain([0])).toEqual([0, 1])
    expect(fitDomain([null, null])).toBeNull()
  })
  const days = buildTrendDays([P('2026-09-05', 'Combined', { totalPosts: 10 }), P('2026-09-07', 'Combined', { totalPosts: 15 })], [], { from: '2026-09-05', to: '2026-09-07' }, 'Combined')
  const flat = buildTrendDays([P('2026-09-05', 'Combined', { totalPosts: 10 }), P('2026-09-06', 'Combined', { totalPosts: 10 })], [], { from: '2026-09-05', to: '2026-09-06' }, 'Combined')
  it('spark keeps gaps; delta note names the start date', () => {
    expect(sparkSeries(days, 'totalPosts')).toEqual([10, null, 15])
    expect(deltaNote(summarizeSeries(days, 'totalPosts'))).toBe('+5 since Sep 5')
    expect(deltaNote(summarizeSeries(flat, 'totalPosts'))).toBe('no change since Sep 5')
    const one = buildTrendDays([P('2026-09-05', 'Combined', { totalPosts: 10 })], [], { from: '2026-09-05', to: '2026-09-05' }, 'Combined')
    expect(deltaNote(summarizeSeries(one, 'totalPosts'))).toBeNull()
  })
  it('names both endpoints when asked (literal end label)', () => {
    expect(deltaNote(summarizeSeries(days, 'totalPosts'), undefined, { endpoints: true })).toBe('+5 Sep 5 → Sep 7')
    expect(deltaNote(summarizeSeries(flat, 'totalPosts'), undefined, { endpoints: true })).toBe('no change Sep 5 → Sep 6')
  })
  describe('tileTrend', () => {
    it('names both endpoints when the range ends before today', () => {
      expect(tileTrend(days, 'totalPosts', { to: '2026-09-07' }, '2026-09-10').note).toBe('+5 Sep 5 → Sep 7')
    })
    it('uses the plain "since" note when the range ends today', () => {
      expect(tileTrend(days, 'totalPosts', { to: '2026-09-07' }, '2026-09-07').note).toBe('+5 since Sep 5')
    })
    it('has no note under two values (undefined, not null)', () => {
      const one = buildTrendDays([P('2026-09-05', 'Combined', { totalPosts: 10 })], [], { from: '2026-09-05', to: '2026-09-05' }, 'Combined')
      expect(tileTrend(one, 'totalPosts', { to: '2026-09-05' }, '2026-09-05').note).toBeUndefined()
    })
    it('returns the spark series for the metric', () => {
      expect(tileTrend(days, 'totalPosts', { to: '2026-09-07' }, '2026-09-07').spark).toEqual([10, null, 15])
    })
  })
})

describe('row mappers', () => {
  it('DB row: numeric strings become numbers; NULL auth columns stay null', () => {
    const p = pointFromDbRow({ snapshot_date: '2026-10-01', region: 'Combined', total_posts: 5, day_posts: 3, night_posts: 2, man_hours: 50, auth_man_hours: 48, net_relievers: '1.25', vacancies: 0, dq_count: 1, distinct_stores: 4, auth_posts: null, auth_day_posts: null, auth_night_posts: null })
    expect(p.netRelievers).toBe(1.25)
    expect(p.authPosts).toBeNull()
    expect(p.distinctStores).toBe(4)
  })
  it('snapshot row → point carries every metric', () => {
    const p = pointFromSnapshotRow({ snapshot_date: '2026-10-05', client_name: 'X', region: 'NCR', total_posts: 3, day_posts: 2, night_posts: 1, man_hours: 34, auth_man_hours: 35, net_relievers: 0.86, distinct_stores: 2, vacancies: 1, dq_count: 1, auth_day_posts: 3, auth_night_posts: 1, auth_posts: 4 })
    expect(p).toMatchObject({ date: '2026-10-05', region: 'NCR', totalPosts: 3, authPosts: 4, netRelievers: 0.86 })
  })
})

describe('changeTone', () => {
  it('higher-is-better metrics: up good, down bad', () => {
    expect(changeTone('totalPosts', 3)).toBe('good')
    expect(changeTone('manHours', -1)).toBe('bad')
  })
  it('lower-is-better metrics (vacancies, DQ): up bad, down good', () => {
    expect(changeTone('vacancies', 2)).toBe('bad')
    expect(changeTone('dqCount', -4)).toBe('good')
  })
  it('relievers are a requirement: neutral either way', () => {
    expect(changeTone('netRelievers', 3)).toBe('neutral')
    expect(changeTone('netRelievers', -3)).toBe('neutral')
  })
  it('no change or no data is neutral', () => {
    expect(changeTone('vacancies', 0)).toBe('neutral')
    expect(changeTone('totalPosts', null)).toBe('neutral')
  })
})

describe('firstAuthSnapshotDay', () => {
  const range = { from: '2026-10-01', to: '2026-10-07' }
  it('returns the earliest stamped day with any auth value, in date order', () => {
    const days = buildTrendDays([
      P('2026-10-06', 'Combined', { authDayPosts: 3 }),
      P('2026-10-04', 'Combined', { totalPosts: 9 }),
      P('2026-10-05', 'Combined', { authPosts: 4 }),
    ], [], range, 'Combined')
    expect(firstAuthSnapshotDay(days)).toBe('2026-10-05')
  })
  it('ignores the live point — it always carries auth values', () => {
    const days = buildTrendDays([P('2026-10-03', 'Combined', { totalPosts: 9 })], [P('2026-10-07', 'Combined', { authPosts: 5 })], range, 'Combined')
    expect(firstAuthSnapshotDay(days)).toBeNull()
  })
  it('is null when no day carries auth values', () => {
    expect(firstAuthSnapshotDay(buildTrendDays([], [], range, 'Combined'))).toBeNull()
  })
})

describe('authHistoryNote', () => {
  const range = { from: '2026-10-01', to: '2026-10-07' }
  it('null when the range opens on stamped data', () => {
    const days = buildTrendDays([P('2026-10-01', 'Combined', { authPosts: 4 })], [], range, 'Combined')
    expect(authHistoryNote(days, range.from)).toBeNull()
  })
  it('names the first stamped day inside the range', () => {
    const days = buildTrendDays([P('2026-10-03', 'Combined', { authPosts: 4 })], [], range, 'Combined')
    expect(authHistoryNote(days, range.from)).toMatch(/starts Oct 3/)
  })
  it('a today-only range never claims history has not started', () => {
    const today = { from: '2026-10-07', to: '2026-10-07' }
    const days = buildTrendDays([], [P('2026-10-07', 'Combined', { authPosts: 5 })], today, 'Combined')
    const note = authHistoryNote(days, today.from)
    expect(note).toMatch(/Only today's live value/)
    expect(note).not.toMatch(/hasn't started/)
  })
  it('a range with snapshot days but no auth values says so for THIS range', () => {
    const days = buildTrendDays([P('2026-10-02', 'Combined', { totalPosts: 9 })], [P('2026-10-07', 'Combined', { authPosts: 5 })], range, 'Combined')
    expect(authHistoryNote(days, range.from)).toMatch(/No authorized-guard history recorded in this range/)
  })
})

// Failure caught: snapshots before PR #3067 hold vacancies = 0 (old count), so without the cutover the trend, the
// period summary and the tile note show a fake 0 -> N jump on the first corrected day.
describe('vacancy count cutover', () => {
  const range = { from: '2026-12-03', to: '2026-12-06' }
  const snaps = [
    P('2026-12-03', 'Combined', { vacancies: 0, totalPosts: 40 }),
    P('2026-12-04', 'Combined', { vacancies: 0, totalPosts: 41 }),
    P('2026-12-05', 'Combined', { vacancies: 7, totalPosts: 42 }),
  ]
  it('snapshots before the cutover carry no vacancy value; other metrics keep theirs', () => {
    const days = buildTrendDays(snaps, [], range, 'Combined')
    expect(days.map((d) => d.values.vacancies)).toEqual([null, null, 7, null])
    expect(days.map((d) => d.values.totalPosts)).toEqual([40, 41, 42, null])
  })
  it('a snapshot on the cutover date keeps its value (including a real 0)', () => {
    const days = buildTrendDays([P(VACANCY_COUNT_FROM, 'Combined', { vacancies: 0 })], [], range, 'Combined')
    expect(days[2].values.vacancies).toBe(0)
  })
  it('the live point is never nulled', () => {
    const days = buildTrendDays(snaps.slice(0, 2), [P('2026-12-06', 'Combined', { vacancies: 9 })], range, 'Combined')
    expect(days[3]).toMatchObject({ live: true })
    expect(days[3].values.vacancies).toBe(9)
  })
  it('a live point dated before the cutover still wins over its same-day snapshot', () => {
    const early = { from: '2026-12-03', to: '2026-12-04' }
    const days = buildTrendDays(snaps.slice(0, 2), [P('2026-12-04', 'Combined', { vacancies: 5 })], early, 'Combined')
    expect(days[1]).toMatchObject({ date: '2026-12-04', live: true })
    expect(days[1].values.vacancies).toBe(5)
    expect(days[0].values.vacancies).toBeNull()
  })
  it('the summary and the tile note do not report a jump from the old zeros', () => {
    const days = buildTrendDays(snaps, [P('2026-12-06', 'Combined', { vacancies: 9 })], range, 'Combined')
    expect(summarizeSeries(days, 'vacancies')).toMatchObject({ first: { date: '2026-12-05', value: 7 }, change: 2, days: 2 })
    expect(tileTrend(days, 'vacancies', range, '2026-12-06').note).toBe('+2 since Dec 5')
  })
  it('the footnote shows only when the range starts before the cutover', () => {
    expect(vacancyHistoryNote('2026-12-04')).toBe('Vacant posts are counted against required posts from Dec 5, 2026 — earlier days show no data.')
    expect(vacancyHistoryNote('2026-12-05')).toBeNull()
    expect(vacancyHistoryNote('2027-01-01')).toBeNull()
  })
})
