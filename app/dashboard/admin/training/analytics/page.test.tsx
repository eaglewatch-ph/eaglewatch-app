import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import TrainingAnalyticsPage from './page'
import { buildRecertAnalytics } from '@/lib/training/recert-analytics'
import { loadRecertAnalytics } from '@/lib/training/recert-admin'
import { loadComplianceTrend, loadRecertThroughput } from '@/lib/training/recert-snapshot'
import RecertAnalyticsClient from './RecertAnalyticsClient'
import { getAllClients, getAllCurricula } from '../loader'
import { TodayProvider } from '@/lib/datetime/today-context'

vi.mock('@/lib/training/recert-admin', () => ({ loadRecertAnalytics: vi.fn() }))
vi.mock('@/lib/training/recert-snapshot', () => ({ loadComplianceTrend: vi.fn(), loadRecertThroughput: vi.fn() }))
vi.mock('../loader', () => ({ getAllClients: vi.fn(), getAllCurricula: vi.fn() }))
vi.mock('./RecertAnalyticsClient', () => ({ default: vi.fn(() => null) }))
vi.mock('@/lib/training/settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/training/settings')>()),
  getRefresherDueSoonDaysStrict: async () => 14,
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard/admin/training/analytics',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('./recert-analytics-export-actions', () => ({ exportRecertAnalyticsRows: vi.fn() }))

/** The page with the real view under it, not the stub. */
async function renderWithView(searchParams: Record<string, string>) {
  const { default: Real } = await vi.importActual<typeof import('./RecertAnalyticsClient')>('./RecertAnalyticsClient')
  vi.mocked(RecertAnalyticsClient).mockImplementation(Real)
  return render(
    <TodayProvider today="2026-10-01" nowMs={Date.parse('2026-10-01T00:00:00Z')}>
      {await TrainingAnalyticsPage({ searchParams: Promise.resolve(searchParams) })}
    </TodayProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  // The stub shows only what the page hands it to put under the heading.
  vi.mocked(RecertAnalyticsClient).mockImplementation((p) => <>{p.introSlot}</>)
  vi.mocked(loadRecertAnalytics).mockResolvedValue(buildRecertAnalytics([], 0))
  vi.mocked(loadComplianceTrend).mockResolvedValue([])
  vi.mocked(loadRecertThroughput).mockResolvedValue([])
  vi.mocked(getAllClients).mockResolvedValue([])
  vi.mocked(getAllCurricula).mockResolvedValue([])
})

describe('Analytics audience search param', () => {
  it.each([undefined, 'guards', 'invalid', 'Office', ''])('defaults %s to guards and retains history', async (audience) => {
    render(await TrainingAnalyticsPage({ searchParams: Promise.resolve({ audience }) }))
    expect(loadRecertAnalytics).toHaveBeenCalledWith({ audience: 'guards', clientId: null, curriculumId: null })
    expect(loadComplianceTrend).toHaveBeenCalledWith(expect.objectContaining({ audience: 'guards' }))
    expect(loadRecertThroughput).toHaveBeenCalledTimes(1)
  })

  it('loads office live figures and both office trend scopes, including an empty first-day series', async () => {
    const { getByRole } = render(await TrainingAnalyticsPage({ searchParams: Promise.resolve({
      audience: 'office', curriculum: 'cur1', scope: 'position', scopeId: 'Administrator',
    }) }))
    expect(loadRecertAnalytics).toHaveBeenCalledWith({ audience: 'office', clientId: null, curriculumId: 'cur1' })
    expect(loadComplianceTrend).toHaveBeenCalledTimes(2)
    expect(loadComplianceTrend).toHaveBeenCalledWith(expect.objectContaining({ audience: 'office', scope: 'curriculum', scopeId: 'cur1' }))
    expect(loadComplianceTrend).toHaveBeenCalledWith(expect.objectContaining({ audience: 'office', scope: 'position', scopeId: 'Administrator' }))
    expect(loadRecertThroughput).toHaveBeenCalledTimes(1)
    expect(vi.mocked(RecertAnalyticsClient).mock.calls[0][0]).toMatchObject({
      audience: 'office', kpiDeltas: null, trendPoints: [], throughputRows: [],
    })
    expect(getByRole('link', { name: 'Back to guard analytics' })).toHaveAttribute('href', '/dashboard/admin/training/analytics')
  })
})

it('opens office by position and discards stale guard-only scopes', async () => {
  render(await TrainingAnalyticsPage({ searchParams: Promise.resolve({ audience: 'office', client: 'old-client', cohort: 'detachment', scope: 'client', scopeId: 'old-client' }) }))
  expect(loadRecertAnalytics).toHaveBeenCalledWith({ audience: 'office', clientId: null, curriculumId: null })
  expect(loadComplianceTrend).toHaveBeenCalledTimes(1)
  expect(loadComplianceTrend).toHaveBeenCalledWith(expect.objectContaining({ audience: 'office', scope: 'global', scopeId: null }))
  expect(vi.mocked(RecertAnalyticsClient).mock.calls[0][0]).toMatchObject({ initialCohort: 'position', clientOptions: [] })
})

describe('Analytics reads that do not load', () => {
  // Catches a failed main read taking the whole page down.
  it('says so under the heading and shows no figures', async () => {
    vi.mocked(loadRecertAnalytics).mockRejectedValue(new Error('down'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { getByRole } = render(await TrainingAnalyticsPage({ searchParams: Promise.resolve({}) }))
    expect(getByRole('heading', { level: 1, name: 'Training analytics' })).toBeInTheDocument()
    expect(getByRole('alert')).toHaveTextContent('Couldn\'t load the training analytics')
    expect(RecertAnalyticsClient).not.toHaveBeenCalled()
    log.mockRestore()
  })

  // Catches a lost filter list taking the whole page down.
  it('a failed client list is said under the heading and the figures still show', async () => {
    vi.mocked(getAllClients).mockRejectedValue(new Error('down'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { getByRole } = render(await TrainingAnalyticsPage({ searchParams: Promise.resolve({}) }))
    expect(getByRole('alert')).toHaveTextContent('Couldn\'t load the client and curriculum filters')
    expect(RecertAnalyticsClient).toHaveBeenCalled()
    log.mockRestore()
  })

  // Catches a failed history read being drawn as "no history yet".
  it('a failed trend read is said in its panel, not drawn as an empty history', async () => {
    vi.mocked(loadComplianceTrend).mockResolvedValue(null as never)
    const { getByRole, queryByText } = await renderWithView({})
    expect(getByRole('alert')).toHaveTextContent('Couldn\'t load the compliance history')
    expect(queryByText(/No snapshots yet/)).toBeNull()
  })
})

// Catches "vs 4 wks ago" comparing one client's figures with the curriculum across every client.
it('shows no comparison when both a client and a curriculum are picked', async () => {
  const point = (day: string, compliant: number) => ({ day, rate: compliant * 10, compliant, dueSoon: 0, overdue: 10 - compliant, total: 10 })
  vi.mocked(loadComplianceTrend).mockResolvedValue([point('2026-08-01', 4), point('2026-10-01', 9)])
  const { queryByText } = await renderWithView({ client: 'cl1', curriculum: 'cur1' })
  expect(queryByText('vs 4 wks ago')).toBeNull()
})
