/** @vitest-environment jsdom */
//
// Overview tiles that are honest about days no roster import has covered yet (stats-correctness plan,
// PR β): Exits this period = covered total + "+k so far in N awaiting days", Net movement = covered-only
// with a "Through D Mon" note, trends over matched covered days, sparkline gaps. Nothing awaiting =
// the tiles as they always were. Synthetic data only; charts and the sparkline are probes.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { ResolvedRange } from '@/lib/deployment-stats/range'
import type { ImportStateRow, StatRow } from '@/lib/deployment-stats/types'
import { OverviewTab } from '../tabs/OverviewTab'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '/x' }) }))
vi.mock('@/components/admin/deployment-stats/HandoverPanel', () => ({ HandoverPanel: () => null }))
vi.mock('@/components/admin/deployment-stats/DataCoveragePanel', () => ({ DataCoveragePanel: () => null }))
vi.mock('@/components/admin/deployment-stats/StatStackedChart', () => ({ StatStackedChart: () => null }))
vi.mock('@/components/admin/deployment-stats/StatEraLineChart', () => ({ StatEraLineChart: () => null }))
vi.mock('@/components/dashboard/TrendSparkline', () => ({
  TrendSparkline: ({ points, breakAtNulls }: { points: Array<number | null>; breakAtNulls?: boolean }) => (
    <div data-testid="spark" data-points={JSON.stringify(points)} data-break={String(!!breakAtNulls)} />
  ),
}))

afterEach(cleanup)

const RANGE: ResolvedRange = {
  preset: 'custom', from: '2026-10-20', to: '2026-10-29', granularity: 'day', defaultGranularity: 'day',
  prevFrom: '2026-10-10', prevTo: '2026-10-19', today: '2026-10-30', yesterday: '2026-10-29', todayClamped: false,
}
const DAYS = Array.from({ length: 10 }, (_, i) => `2026-10-${String(20 + i).padStart(2, '0')}`)
const PREV_DAYS = Array.from({ length: 10 }, (_, i) => `2026-10-${String(10 + i).padStart(2, '0')}`)

const app = (day: string, metric_key: string, dim: string, value: number, estimated = 0): StatRow =>
  ({ day, metric_key, dim, value, source: 'app', ...(estimated ? { estimated } : {}) })
const state = (day: string, awaiting: boolean): ImportStateRow => ({
  day, awaiting, run_day: awaiting ? null : '2026-10-27', window_start: null, batch_events: null, batch_returns: null,
})
const stateFor = (awaitingDays: string[]) => [...PREV_DAYS, ...DAYS].map((d) => state(d, awaitingDays.includes(d)))

const tile = (label: string) => screen.getByText(label).closest('div.relative') as HTMLElement
const spark = (label: string): Array<number | null> =>
  JSON.parse(tile(label).querySelector('[data-testid="spark"]')!.getAttribute('data-points')!)
const breaks = (label: string): boolean =>
  tile(label).querySelector('[data-testid="spark"]')!.getAttribute('data-break') === 'true'
const draw = (rows: StatRow[], awaitingDays: string[]) =>
  render(<OverviewTab rows={rows} range={RANGE} coverageSummary={[]} importState={stateFor(awaitingDays)} />)

// One resignation on every day of both periods, and 1 in / 0 out; the last two days also hold what has arrived so far.
const daily = (days: string[]): StatRow[] =>
  days.flatMap((d) => [app(d, 'resigned', 'total', 1), app(d, 'movement_in', 'total', 1), app(d, 'movement_out', 'total', 0)])
const ROWS = [...daily(PREV_DAYS), ...daily(DAYS)]
const AWAITING_TAIL = ['2026-10-28', '2026-10-29']

describe('OverviewTab — days awaiting an import', () => {
  it('Exits this period: covered total, "+k so far in N awaiting days", trend over matched covered days', () => {
    draw(ROWS, AWAITING_TAIL)
    const text = tile('Exits this period').textContent!
    expect(text).toContain('8') // 8 covered days x 1 resignation
    expect(text).toContain('+2 so far in 2 awaiting days')
    expect(text).toContain('No change from the previous period → (8 matched covered days of 10)')
  })

  it('Exits this period never prints a bare 0 when every day awaits', () => {
    draw(daily(DAYS).map((r) => ({ ...r, value: 0 })), DAYS)
    const text = tile('Exits this period').textContent!
    expect(text).toContain('—')
    expect(text).not.toMatch(/\b0\b/)
  })

  it('Net movement: covered-only, with the "Through D Mon · N days awaiting import" note', () => {
    draw(ROWS, AWAITING_TAIL)
    const text = tile('Net movement').textContent!
    expect(text).toContain('8') // 8 covered days x (1 in - 0 out)
    expect(text).toContain('Through 27 Oct · 2 days awaiting import')
    expect(text).toContain('(8 matched covered days of 10)')
  })

  it('the trend sums exactly the matched pairs: an uncovered spike does not move it', () => {
    const rows = [...ROWS, app('2026-10-29', 'dismissed', 'total', 9)] // 9 dismissals on an awaiting day
    draw(rows, AWAITING_TAIL)
    expect(tile('Exits this period').textContent).toContain('No change from the previous period →')
    expect(tile('Exits this period').textContent).toContain('+11 so far in 2 awaiting days')
  })

  it('an awaiting day in the PREVIOUS period also drops its twin from the trend', () => {
    draw(ROWS, ['2026-10-12'])
    expect(tile('Exits this period').textContent).toContain('(9 matched covered days of 10)')
  })

  it('the exits and net sparklines leave awaiting days as gaps; stock tiles are untouched', () => {
    draw([...ROWS, ...DAYS.map((d) => app(d, 'guard_balance', 'active_workforce', 1800))], AWAITING_TAIL)
    expect(spark('Exits this period')).toEqual([1, 1, 1, 1, 1, 1, 1, 1, null, null])
    expect(spark('Net movement')).toEqual([1, 1, 1, 1, 1, 1, 1, 1, null, null])
    expect(spark('Active workforce')).toEqual(Array(10).fill(1800))
  })

  it('only the two import-fed tiles break their sparkline at gaps; the four stock tiles keep one joined line', () => {
    draw(ROWS, AWAITING_TAIL)
    expect(breaks('Net movement')).toBe(true)
    expect(breaks('Exits this period')).toBe(true)
    for (const label of ['Active workforce', 'IDOF deployed / authorized', 'Temporary out', 'Lacking relievers (4:1 / 6:1)']) {
      expect(breaks(label)).toBe(false)
    }
  })

  it('a day with no stored row but nothing awaiting keeps the joined line on both import tiles', () => {
    // e.g. before the nightly import existed, or a missed run: a hole in the data, not a day awaiting an import
    draw(ROWS.filter((r) => r.day !== '2026-10-24'), [])
    expect(spark('Net movement')[4]).toBeNull()
    expect(spark('Exits this period')[4]).toBeNull()
    expect(breaks('Net movement')).toBe(false)
    expect(breaks('Exits this period')).toBe(false)
  })

  it('looks exactly as before when nothing awaits', () => {
    draw(ROWS, [])
    const exits = tile('Exits this period').textContent!
    expect(exits).toContain('10')
    expect(exits).toContain('No change from the previous period →')
    expect(exits).not.toContain('matched')
    expect(exits).not.toContain('so far')
    const net = tile('Net movement').textContent!
    expect(net).not.toContain('Through')
    expect(net).not.toContain('awaiting')
    expect(spark('Exits this period')).toEqual(Array(10).fill(1))
  })

  it('looks exactly as before when there is no import state at all (old schema)', () => {
    render(<OverviewTab rows={ROWS} range={RANGE} coverageSummary={[]} importState={[]} />)
    expect(tile('Exits this period').textContent).toContain('10')
    expect(tile('Exits this period').textContent).not.toContain('so far')
    expect(tile('Net movement').textContent).not.toContain('Through')
  })
})
