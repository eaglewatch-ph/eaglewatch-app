// lib/deployment-stats/manual-staleness.test.ts
import { describe, expect, it } from 'vitest'
import {
  MANUAL_STALE_DAYS,
  freshnessText,
  manualFreshness,
  staleManualMetrics,
  staleSectionSummary,
  type ManualCoverageRow,
} from './manual-staleness'

const TODAY = '2026-08-24'

const rows: ManualCoverageRow[] = [
  // HR applied: sheet era only — maintained once, quiet since April.
  { metric_key: 'hr_applied', source: 'sheet', max_day: '2026-04-30' },
  // Warning splits: sheet era + a recent manual entry.
  { metric_key: 'warning', source: 'sheet', max_day: '2026-04-30' },
  { metric_key: 'warning', source: 'manual', max_day: '2026-08-22' },
  // Barracks: manual only, 10 days quiet.
  { metric_key: 'barracks_occupancy', source: 'manual', max_day: '2026-08-14' },
  // hr_backout / accessibility_category: NO rows anywhere (never filled).
]

describe('manualFreshness', () => {
  it('covers every Manual Entry metric, even ones with no rows', () => {
    const facts = manualFreshness(rows)
    expect(facts.map((f) => f.metricKey)).toContain('accessibility_category')
    expect(facts.map((f) => f.metricKey)).toContain('hr_backout')
    expect(facts).toHaveLength(12)
  })
  it('reads latest manual day and the ever-filled fact from the data', () => {
    const facts = Object.fromEntries(manualFreshness(rows).map((f) => [f.metricKey, f]))
    expect(facts.hr_applied).toMatchObject({ latestManualDay: null, everFilled: true })
    expect(facts.warning).toMatchObject({ latestManualDay: '2026-08-22', everFilled: true })
    expect(facts.barracks_occupancy).toMatchObject({ latestManualDay: '2026-08-14', everFilled: true })
    expect(facts.hr_backout).toMatchObject({ latestManualDay: null, everFilled: false })
  })
})

describe('staleManualMetrics', () => {
  const facts = manualFreshness(rows)
  const stale = staleManualMetrics(facts, TODAY)
  const staleKeys = stale.map((f) => f.metricKey)

  it('never-filled metrics never nag', () => {
    expect(staleKeys).not.toContain('hr_backout')
    expect(staleKeys).not.toContain('accessibility_category')
  })
  it('sheet-era-maintained metrics with no manual entries DO nag', () => {
    expect(staleKeys).toContain('hr_applied')
  })
  it('a metric quiet longer than the threshold nags; a fresh one does not', () => {
    expect(staleKeys).toContain('barracks_occupancy') // 10 days > 7
    expect(staleKeys).not.toContain('warning') // 2 days ago
  })
  it('the boundary: exactly MANUAL_STALE_DAYS ago is NOT yet stale', () => {
    const boundary: ManualCoverageRow[] = [
      { metric_key: 'barracks_occupancy', source: 'manual', max_day: '2026-08-17' }, // exactly 7 days
    ]
    const s = staleManualMetrics(manualFreshness(boundary), TODAY, MANUAL_STALE_DAYS)
    expect(s.map((f) => f.metricKey)).not.toContain('barracks_occupancy')
  })
})

describe('manualFreshness: latest entry of either source (A2)', () => {
  const facts = Object.fromEntries(manualFreshness(rows).map((f) => [f.metricKey, f]))

  it('sheet-only: latestDay is the sheet day, latestSource sheet, manual day stays null', () => {
    expect(facts.hr_applied).toMatchObject({
      latestDay: '2026-04-30', latestSource: 'sheet', latestManualDay: null, everFilled: true,
    })
  })
  it('manual after the sheet era: the manual day wins', () => {
    expect(facts.warning).toMatchObject({ latestDay: '2026-08-22', latestSource: 'manual', latestManualDay: '2026-08-22' })
  })
  it('manual only: manual', () => {
    expect(facts.barracks_occupancy).toMatchObject({ latestDay: '2026-08-14', latestSource: 'manual' })
  })
  it('no rows anywhere: null day and null source', () => {
    expect(facts.hr_backout).toMatchObject({ latestDay: null, latestSource: null })
  })
  it('a tie on the same day reads as manual', () => {
    const tie: ManualCoverageRow[] = [
      { metric_key: 'hr_passed', source: 'sheet', max_day: '2026-04-30' },
      { metric_key: 'hr_passed', source: 'manual', max_day: '2026-04-30' },
    ]
    const f = manualFreshness(tie).find((x) => x.metricKey === 'hr_passed')
    expect(f).toMatchObject({ latestDay: '2026-04-30', latestSource: 'manual' })
  })
  it('app rows never count as an entry', () => {
    const app: ManualCoverageRow[] = [{ metric_key: 'warning', source: 'app', max_day: '2026-08-23' }]
    const f = manualFreshness(app).find((x) => x.metricKey === 'warning')
    expect(f).toMatchObject({ latestDay: null, latestSource: null, everFilled: false })
  })
  it('staleness stays manual-date-only: a recent sheet row does not make a metric fresh', () => {
    const odd: ManualCoverageRow[] = [
      { metric_key: 'hr_passed', source: 'sheet', max_day: '2026-08-23' },
      { metric_key: 'hr_passed', source: 'manual', max_day: '2026-08-01' },
    ]
    const stale = staleManualMetrics(manualFreshness(odd), TODAY).map((f) => f.metricKey)
    expect(stale).toContain('hr_passed')
  })
})

describe('freshnessText', () => {
  const f = (over: Partial<Parameters<typeof freshnessText>[0]>) => ({
    latestManualDay: null, latestDay: null, latestSource: null, ...over,
  }) as Parameters<typeof freshnessText>[0]

  it('manual entry: day-first short date and the whole-day gap', () => {
    expect(freshnessText(f({ latestManualDay: '2026-09-01', latestDay: '2026-09-01', latestSource: 'manual' }), '2026-11-04'))
      .toBe('Last entry 1 Sep (64 days ago)')
  })
  it('1 day ago is singular', () => {
    expect(freshnessText(f({ latestManualDay: '2026-11-03', latestDay: '2026-11-03', latestSource: 'manual' }), '2026-11-04'))
      .toBe('Last entry 3 Nov (1 day ago)')
  })
  it('0 days reads "today"', () => {
    expect(freshnessText(f({ latestManualDay: '2026-11-04', latestDay: '2026-11-04', latestSource: 'manual' }), '2026-11-04'))
      .toBe('Last entry 4 Nov (today)')
  })
  it('a day in the future never reads as a negative gap', () => {
    expect(freshnessText(f({ latestManualDay: '2026-11-05', latestDay: '2026-11-05', latestSource: 'manual' }), '2026-11-04'))
      .toBe('Last entry 5 Nov (today)')
  })
  it('sheet only: says there is no Manual Entry yet and names the sheet day', () => {
    expect(freshnessText(f({ latestDay: '2026-04-30', latestSource: 'sheet' }), '2026-11-04'))
      .toBe('No Manual Entry yet — last sheet value 30 Apr')
  })
  it('neither: Never filled', () => {
    expect(freshnessText(f({}), '2026-11-04')).toBe('Never filled')
  })
  it('works on a real manualFreshness row', () => {
    const facts = Object.fromEntries(manualFreshness(rows).map((x) => [x.metricKey, x]))
    expect(freshnessText(facts.barracks_occupancy, TODAY)).toBe('Last entry 14 Aug (10 days ago)')
    expect(freshnessText(facts.hr_applied, TODAY)).toBe('No Manual Entry yet — last sheet value 30 Apr')
    expect(freshnessText(facts.hr_backout, TODAY)).toBe('Never filled')
  })
})

describe('staleSectionSummary', () => {
  it('names the stale count against the section size, with MANUAL_STALE_DAYS', () => {
    expect(staleSectionSummary(2, 4)).toBe(`2 of 4 metrics have no entry in ${MANUAL_STALE_DAYS}+ days`)
    expect(staleSectionSummary(4, 4)).toBe(`4 of 4 metrics have no entry in ${MANUAL_STALE_DAYS}+ days`)
  })
  it('one stale metric uses the singular verb', () => {
    expect(staleSectionSummary(1, 8)).toBe(`1 of 8 metrics has no entry in ${MANUAL_STALE_DAYS}+ days`)
  })
  it('a one-metric section reads without a fraction', () => {
    expect(staleSectionSummary(1, 1)).toBe(`No entry in ${MANUAL_STALE_DAYS}+ days`)
  })
  it('nothing stale: no summary', () => {
    expect(staleSectionSummary(0, 4)).toBeNull()
  })
})
