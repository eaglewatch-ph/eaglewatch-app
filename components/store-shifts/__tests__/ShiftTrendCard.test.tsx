import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ShiftTrendCard, type TrendViewDef } from '../ShiftTrendCard'
import { TREND_METRICS, type TrendPoint } from '@/lib/store-shifts/trend-series'
import type { DashboardTrend } from '@/lib/store-shifts/load-dashboard-trend'

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/d',
  useRouter: () => ({ replace: () => {}, push: () => {} }),
}))
// recharts needs layout; the select under test is not part of the chart.
vi.mock('@/components/dashboard/charts/HealthLineChart', () => ({ HealthLineChart: () => null }))

const P = (date: string, region: string): TrendPoint => ({
  date, region,
  ...(Object.fromEntries(TREND_METRICS.map((m) => [m, 1])) as Record<string, number>),
}) as TrendPoint

const trend: DashboardTrend = {
  range: { from: '2026-10-01', to: '2026-10-02' }, today: '2026-10-06', earliest: '2026-10-01',
  adjusted: false, clampedToEarliest: false,
  points: [P('2026-10-01', 'Combined'), P('2026-10-01', 'NCR'), P('2026-10-02', 'Combined'), P('2026-10-02', 'NCR')],
  live: [],
}
const views: TrendViewDef[] = [{ key: 'v', label: 'V', integer: true, series: [{ metric: 'totalPosts', label: 'Posts', color: 'red' }] }]

describe('ShiftTrendCard region select', () => {
  it('McDo (default): the Combined option reads "All regions"', () => {
    render(<ShiftTrendCard trend={trend} views={views} regionOrder={['NCR']} />)
    const options = Array.from((screen.getByLabelText('Trend region') as HTMLSelectElement).options).map((o) => o.textContent)
    expect(options).toEqual(['All regions', 'NCR'])
  })
  it('PS: combinedLabel="All areas" relabels the Combined option', () => {
    render(<ShiftTrendCard trend={trend} views={views} regionOrder={['NCR']} combinedLabel="All areas" />)
    const options = Array.from((screen.getByLabelText('Trend region') as HTMLSelectElement).options).map((o) => o.textContent)
    expect(options).toEqual(['All areas', 'NCR'])
  })
})
