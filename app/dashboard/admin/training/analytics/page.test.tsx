import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import TrainingAnalyticsPage from './page'
import { buildRecertAnalytics } from '@/lib/training/recert-analytics'
import { loadRecertAnalytics } from '@/lib/training/recert-admin'
import { loadComplianceTrend, loadRecertThroughput } from '@/lib/training/recert-snapshot'
import RecertAnalyticsClient from './RecertAnalyticsClient'

vi.mock('@/lib/training/recert-admin', () => ({ loadRecertAnalytics: vi.fn() }))
vi.mock('@/lib/training/recert-snapshot', () => ({ loadComplianceTrend: vi.fn(), loadRecertThroughput: vi.fn() }))
vi.mock('../loader', () => ({ getAllClients: async () => [], getAllCurricula: async () => [] }))
vi.mock('./RecertAnalyticsClient', () => ({ default: vi.fn(() => null) }))

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(loadRecertAnalytics).mockResolvedValue(buildRecertAnalytics([], 0))
  vi.mocked(loadComplianceTrend).mockResolvedValue([])
  vi.mocked(loadRecertThroughput).mockResolvedValue([])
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
