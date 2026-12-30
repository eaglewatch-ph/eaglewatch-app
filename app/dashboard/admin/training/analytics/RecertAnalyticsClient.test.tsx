import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import RecertAnalyticsClient from './RecertAnalyticsClient'
import { buildRecertAnalytics } from '@/lib/training/recert-analytics'
import { exportRecertAnalyticsRows } from './recert-analytics-export-actions'
import { TodayProvider } from '@/lib/datetime/today-context'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/dashboard/admin/training/analytics',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('./recert-analytics-export-actions', () => ({ exportRecertAnalyticsRows: vi.fn() }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({
  ListExportMenu: ({ csv }: { csv: { fetchRows: () => void; filename: string } }) => (
    <button data-filename={csv.filename} onClick={() => csv.fetchRows()}>Export CSV</button>
  ),
}))
vi.mock('./recert-analytics-ui', () => ({
  WorkforceCompositionBar: () => null,
  OverdueAgingBar: () => null,
  CadenceSourceCallout: () => null,
  RateBulletCell: () => null,
  ComplianceTrendCard: () => <div>Historical compliance chart</div>,
  ThroughputCard: () => <div>Historical throughput chart</div>,
}))

const props = {
  analytics: buildRecertAnalytics([], 0), clientOptions: [], curriculaOptions: [],
  clientId: null, curriculumId: null, curriculumLabel: null,
  initialCohort: 'client' as const, initialPage: 1, kpiDeltas: null,
  trendPoints: [], throughputRows: [], lineScope: { scope: 'global' as const, scopeId: null },
  lineScopeLabel: 'Global', launchNote: 'history begins at launch', dueSoonDays: 14,
}

// Every /dashboard route mounts <TodayProvider> (app/dashboard/layout.tsx).
const withToday = { wrapper: ({ children }: { children: React.ReactNode }) => (
  <TodayProvider today="2026-10-01" nowMs={Date.parse('2026-09-30T20:30:00Z')}>{children}</TodayProvider>
) }

describe('Analytics historical chart visibility', () => {
  afterEach(() => vi.useRealTimers())

  it('renders charts for office and exports the office audience', () => {
    render(<RecertAnalyticsClient {...props} audience="office" />, withToday)
    expect(screen.getByText('Historical compliance chart')).toBeInTheDocument()
    expect(screen.getByText('Historical throughput chart')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }))
    expect(exportRecertAnalyticsRows).toHaveBeenCalledWith({ audience: 'office', clientId: null, curriculumId: null, cohort: 'client' })
  })

  it('retains both charts for guards', () => {
    render(<RecertAnalyticsClient {...props} audience="guards" />, withToday)
    expect(screen.getByText('Historical compliance chart')).toBeInTheDocument()
    expect(screen.getByText('Historical throughput chart')).toBeInTheDocument()
    expect(screen.queryByText(/Office refresher history/)).not.toBeInTheDocument()
  })

  it('stamps the export filename with the server PHT day, not the device UTC day', () => {
    // 2026-10-01 04:30 PHT: the UTC calendar date is still 2026-09-30.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-09-30T20:30:00Z'))
    render(<RecertAnalyticsClient {...props} audience="guards" />, withToday)
    expect(screen.getByRole('button', { name: 'Export CSV' })).toHaveAttribute(
      'data-filename', 'recert-analytics-client-2026-10-01.csv',
    )
  })
})
