import { describe, it, expect } from 'vitest'
import { addDaysPHT } from '@/lib/datetime/pht'
import { defaultGranularityForSpan, rangeSummaryLabel, resolveStatsRange } from './range'

const TODAY = '2026-08-17'
// D9: every range ends YESTERDAY (PHT) — today is still being counted.
const YESTERDAY = '2026-08-16'

/** Inclusive day count of [from, to]. */
function span(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000) + 1
}

describe('resolveStatsRange', () => {
  it('defaults to a 30-day window ending yesterday when params are empty', () => {
    const r = resolveStatsRange({}, TODAY)
    expect(r.preset).toBe('30d')
    expect(r.to).toBe(YESTERDAY)
    expect(r.from).toBe('2026-07-18')
    expect(span(r.from, r.to)).toBe(30)
    expect(r.granularity).toBe('day')
    expect(r.todayClamped).toBe(false)
  })

  it('reports the server-resolved today and yesterday for the client tabs', () => {
    const r = resolveStatsRange({}, TODAY)
    expect(r.today).toBe(TODAY)
    expect(r.yesterday).toBe(YESTERDAY)
  })

  it('month preset runs from the 1st of yesterday\'s month to yesterday', () => {
    const r = resolveStatsRange({ range: 'month' }, TODAY)
    expect(r.preset).toBe('month')
    expect(r.from).toBe('2026-08-01')
    expect(r.to).toBe(YESTERDAY)
    expect(r.todayClamped).toBe(false)
  })

  it('ytd preset runs from Jan 1 of yesterday\'s year to yesterday', () => {
    const r = resolveStatsRange({ range: 'ytd' }, TODAY)
    expect(r.preset).toBe('ytd')
    expect(r.from).toBe('2026-01-01')
    expect(r.to).toBe(YESTERDAY)
  })

  it('90d preset spans the 90 days ending yesterday', () => {
    const r = resolveStatsRange({ range: '90d' }, TODAY)
    expect(r.preset).toBe('90d')
    expect(r.to).toBe(YESTERDAY)
    // 90 days inclusive of yesterday = yesterday - 89
    expect(r.from).toBe('2026-05-19')
    expect(span(r.from, r.to)).toBe(90)
  })

  it('on the 1st of a month, "this month" is the whole previous month (never from > to)', () => {
    const r = resolveStatsRange({ range: 'month' }, '2026-09-01')
    expect(r.from).toBe('2026-08-01')
    expect(r.to).toBe('2026-08-31')
    expect(r.from <= r.to).toBe(true)
  })

  it('on the 1st of a month, ytd and the 30d/90d presets still end on the last day of the previous month', () => {
    expect(resolveStatsRange({ range: 'ytd' }, '2026-09-01')).toMatchObject({ from: '2026-01-01', to: '2026-08-31' })
    expect(resolveStatsRange({}, '2026-09-01')).toMatchObject({ from: '2026-08-02', to: '2026-08-31' })
    expect(resolveStatsRange({ range: '90d' }, '2026-09-01')).toMatchObject({ from: '2026-06-03', to: '2026-08-31' })
  })

  it('on 1 January, ytd is the whole previous year and "this month" is December', () => {
    const ytd = resolveStatsRange({ range: 'ytd' }, '2027-01-01')
    expect(ytd.from).toBe('2026-01-01')
    expect(ytd.to).toBe('2026-12-31')
    expect(ytd.granularity).toBe('month') // 365 days
    const month = resolveStatsRange({ range: 'month' }, '2027-01-01')
    expect(month.from).toBe('2026-12-01')
    expect(month.to).toBe('2026-12-31')
  })

  it('on 2 January, ytd is just 1 January (a one-day range, not an empty one)', () => {
    const r = resolveStatsRange({ range: 'ytd' }, '2027-01-02')
    expect(r.from).toBe('2027-01-01')
    expect(r.to).toBe('2027-01-01')
  })

  it('custom happy path uses the given from/to verbatim', () => {
    const r = resolveStatsRange({ range: 'custom', from: '2026-06-01', to: '2026-06-15' }, TODAY)
    expect(r.preset).toBe('custom')
    expect(r.from).toBe('2026-06-01')
    expect(r.to).toBe('2026-06-15')
  })

  it('custom with from > to falls back to 30d', () => {
    const r = resolveStatsRange({ range: 'custom', from: '2026-06-15', to: '2026-06-01' }, TODAY)
    expect(r.preset).toBe('30d')
    expect(r.from).toBe('2026-07-18')
    expect(r.to).toBe(YESTERDAY)
    expect(r.todayClamped).toBe(false)
  })

  it('custom with a to of today is clamped to yesterday and says so', () => {
    const r = resolveStatsRange({ range: 'custom', from: '2026-08-01', to: TODAY }, TODAY)
    expect(r.preset).toBe('custom')
    expect(r.from).toBe('2026-08-01')
    expect(r.to).toBe(YESTERDAY)
    expect(r.todayClamped).toBe(true)
  })

  it('custom with a to beyond today clamps to yesterday and says so', () => {
    const r = resolveStatsRange({ range: 'custom', from: '2026-08-01', to: '2026-12-31' }, TODAY)
    expect(r.preset).toBe('custom')
    expect(r.from).toBe('2026-08-01')
    expect(r.to).toBe(YESTERDAY)
    expect(r.todayClamped).toBe(true)
  })

  it('custom with a to of yesterday is not clamped', () => {
    const r = resolveStatsRange({ range: 'custom', from: '2026-08-01', to: YESTERDAY }, TODAY)
    expect(r.to).toBe(YESTERDAY)
    expect(r.todayClamped).toBe(false)
  })

  it('custom with from = to = today clamps BOTH ends to yesterday (never from > to)', () => {
    const r = resolveStatsRange({ range: 'custom', from: TODAY, to: TODAY }, TODAY)
    expect(r.preset).toBe('custom')
    expect(r.from).toBe(YESTERDAY)
    expect(r.to).toBe(YESTERDAY)
    expect(r.todayClamped).toBe(true)
  })

  it('custom with a from of today and a later to clamps from back to yesterday too', () => {
    const r = resolveStatsRange({ range: 'custom', from: TODAY, to: '2026-09-30' }, TODAY)
    expect(r.from).toBe(YESTERDAY)
    expect(r.to).toBe(YESTERDAY)
    expect(r.todayClamped).toBe(true)
  })

  it('a custom range entirely in the future collapses to yesterday and says so', () => {
    const r = resolveStatsRange({ range: 'custom', from: '2026-10-01', to: '2026-10-05' }, TODAY)
    expect(r.from).toBe(YESTERDAY)
    expect(r.to).toBe(YESTERDAY)
    expect(r.todayClamped).toBe(true)
  })

  it('custom with missing/invalid from or to falls back to 30d', () => {
    const r = resolveStatsRange({ range: 'custom', from: 'not-a-date', to: '2026-06-15' }, TODAY)
    expect(r.preset).toBe('30d')
    expect(r.from).toBe('2026-07-18')
  })

  it('custom with a non-calendar date (regex-shaped but invalid, e.g. month 13) falls back to 30d', () => {
    const r = resolveStatsRange({ range: 'custom', from: '2026-13-45', to: '2026-06-15' }, TODAY)
    expect(r.preset).toBe('30d')
    expect(r.from).toBe('2026-07-18')
  })

  it('junk granularity falls back to the span default (day for 30d)', () => {
    const r = resolveStatsRange({ g: 'century' }, TODAY)
    expect(r.granularity).toBe('day')
  })

  it('accepts week and month granularity', () => {
    expect(resolveStatsRange({ g: 'week' }, TODAY).granularity).toBe('week')
    expect(resolveStatsRange({ g: 'month' }, TODAY).granularity).toBe('month')
  })

  it('junk range preset falls back to 30d', () => {
    const r = resolveStatsRange({ range: 'decade' }, TODAY)
    expect(r.preset).toBe('30d')
  })

  it('prevFrom/prevTo are the adjacent same-length window', () => {
    const r = resolveStatsRange({ range: 'custom', from: '2026-08-01', to: '2026-08-10' }, TODAY)
    expect(r.from).toBe('2026-08-01')
    expect(r.to).toBe('2026-08-10')
    expect(r.prevTo).toBe('2026-07-31')
    expect(r.prevFrom).toBe('2026-07-22')
  })

  it('the previous window keeps the same length for every preset, on a normal day, the 1st and 1 Jan', () => {
    for (const today of [TODAY, '2026-09-01', '2027-01-01', '2027-01-02', '2026-03-01']) {
      for (const range of ['month', '30d', '90d', 'ytd']) {
        const r = resolveStatsRange({ range }, today)
        expect(r.prevTo, `${range} @ ${today}`).toBe(addDaysPHT(r.from, -1))
        expect(span(r.prevFrom, r.prevTo), `${range} @ ${today}`).toBe(span(r.from, r.to))
      }
    }
  })

  it('the previous window is measured after the clamp (equal length, not the requested length)', () => {
    // Requested 2026-08-01..2026-12-31 (153 days) clamps to 2026-08-01..2026-08-16 (16 days).
    const r = resolveStatsRange({ range: 'custom', from: '2026-08-01', to: '2026-12-31' }, TODAY)
    expect(r.prevTo).toBe('2026-07-31')
    expect(r.prevFrom).toBe('2026-07-16')
    expect(span(r.prevFrom, r.prevTo)).toBe(span(r.from, r.to))
    // A fully clamped one-day range compares against the single day before it.
    const one = resolveStatsRange({ range: 'custom', from: TODAY, to: TODAY }, TODAY)
    expect(one.prevFrom).toBe('2026-08-15')
    expect(one.prevTo).toBe('2026-08-15')
  })

  it('wide ranges default the granularity from the span when g is absent', () => {
    // YTD to mid-August = 228 days -> month; every quick preset (30d, 90d,
    // this-month) stays on the daily default it always had.
    expect(resolveStatsRange({ range: 'ytd' }, TODAY).granularity).toBe('month')
    expect(resolveStatsRange({ range: '90d' }, TODAY).granularity).toBe('day')
    expect(resolveStatsRange({}, TODAY).granularity).toBe('day')
    expect(resolveStatsRange({ range: 'month' }, TODAY).granularity).toBe('day')
  })

  it('a YTD early in the year stays at day granularity (span under the tier)', () => {
    expect(resolveStatsRange({ range: 'ytd' }, '2026-02-15').granularity).toBe('day')
  })

  it('an explicit g always beats the span default, and defaultGranularity still reports it', () => {
    const r = resolveStatsRange({ range: 'ytd', g: 'day' }, TODAY)
    expect(r.granularity).toBe('day')
    expect(r.defaultGranularity).toBe('month')
  })

  it('custom spans pick up the same tiers', () => {
    const r = resolveStatsRange({ range: 'custom', from: '2026-04-01', to: '2026-07-31' }, TODAY)
    expect(r.granularity).toBe('week') // 122 days
    expect(r.defaultGranularity).toBe('week')
  })
})

describe('defaultGranularityForSpan', () => {
  it('tiers at 100 and 180 days — 90d stays daily, it never trips the clamp', () => {
    expect(defaultGranularityForSpan(1)).toBe('day')
    expect(defaultGranularityForSpan(90)).toBe('day')
    expect(defaultGranularityForSpan(100)).toBe('day')
    expect(defaultGranularityForSpan(101)).toBe('week')
    expect(defaultGranularityForSpan(180)).toBe('week')
    expect(defaultGranularityForSpan(181)).toBe('month')
    expect(defaultGranularityForSpan(365)).toBe('month')
  })
})

// U10: the one-line summary the phone filter bar shows while its controls are collapsed.
describe('rangeSummaryLabel', () => {
  it('names each preset in words, then the granularity', () => {
    expect(rangeSummaryLabel(resolveStatsRange({}, TODAY))).toBe('Last 30 days · Day')
    expect(rangeSummaryLabel(resolveStatsRange({ range: '90d' }, TODAY))).toBe('Last 90 days · Day')
    expect(rangeSummaryLabel(resolveStatsRange({ range: 'month' }, TODAY))).toBe('This month · Day')
    expect(rangeSummaryLabel(resolveStatsRange({ range: 'ytd' }, TODAY))).toBe('Year to date · Month')
  })

  it('follows an explicit g, not only the span default', () => {
    expect(rangeSummaryLabel(resolveStatsRange({ range: 'ytd', g: 'week' }, TODAY))).toBe('Year to date · Week')
    expect(rangeSummaryLabel(resolveStatsRange({ g: 'month' }, TODAY))).toBe('Last 30 days · Month')
  })

  it('shows a custom range as day-first dates', () => {
    const r = resolveStatsRange({ range: 'custom', from: '2026-08-01', to: '2026-08-10', g: 'week' }, TODAY)
    expect(rangeSummaryLabel(r)).toBe('1 Aug – 10 Aug · Week')
  })

  it('collapses a one-day custom range to a single date', () => {
    const r = resolveStatsRange({ range: 'custom', from: '2026-08-05', to: '2026-08-05' }, TODAY)
    expect(rangeSummaryLabel(r)).toBe('5 Aug · Day')
  })

  it('adds the year only when the range is not wholly in the current year', () => {
    const lastYear = resolveStatsRange({ range: 'custom', from: '2025-10-01', to: '2025-11-03' }, TODAY)
    expect(rangeSummaryLabel(lastYear)).toBe('1 Oct – 3 Nov 2025 · Day')
    const across = resolveStatsRange({ range: 'custom', from: '2025-12-28', to: '2026-01-03' }, TODAY)
    expect(rangeSummaryLabel(across)).toBe('28 Dec 2025 – 3 Jan 2026 · Day')
  })

  it('shows the clamped end, not the typed one', () => {
    const r = resolveStatsRange({ range: 'custom', from: '2026-08-01', to: TODAY }, TODAY)
    expect(rangeSummaryLabel(r)).toBe('1 Aug – 16 Aug · Day')
  })
})
