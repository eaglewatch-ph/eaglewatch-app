import { describe, it, expect, vi, beforeEach } from 'vitest'

// The three Training export actions hand back every guard's training rows, read with the service-role client
// (loadTrainingDashboard / loadRefresherDueRows / loadRecertAnalytics). requireAdminSection('training') admits a profile
// with admin_classifications but no admin role, so each action must additionally require the admin tier.
const h = vi.hoisted(() => ({
  requireAdminSection: vi.fn(),
  requireAdmin: vi.fn(),
  loadTrainingDashboard: vi.fn(),
  loadRefresherDueRows: vi.fn(),
  loadRecertAnalytics: vi.fn(),
}))

vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.requireAdminSection }))
vi.mock('@/lib/auth', () => ({ requireAdmin: h.requireAdmin }))
vi.mock('@/lib/training/dashboard-loader', () => ({ loadTrainingDashboard: h.loadTrainingDashboard }))
vi.mock('@/lib/training/recert-admin', () => ({
  loadRefresherDueRows: h.loadRefresherDueRows,
  loadRecertAnalytics: h.loadRecertAnalytics,
}))
vi.mock('../analytics/recert-analytics-config', () => ({ cohortRowsFor: () => [] }))

import { exportTrainingDashboardRows } from '../dashboard/export-actions'
import { exportRefresherRows } from '../refreshers/refresher-export-actions'
import { exportRecertAnalyticsRows } from '../analytics/recert-analytics-export-actions'

const cases = [
  ['exportTrainingDashboardRows', () => exportTrainingDashboardRows({ scope: null, q: '', detachmentId: null }), h.loadTrainingDashboard],
  ['exportRefresherRows', () => exportRefresherRows({ q: '', detachmentId: null }), h.loadRefresherDueRows],
  ['exportRecertAnalyticsRows', () => exportRecertAnalyticsRows({ clientId: null, curriculumId: null, cohort: 'client' as never }), h.loadRecertAnalytics],
] as const

beforeEach(() => {
  vi.clearAllMocks()
  h.requireAdminSection.mockResolvedValue({ isAdmin: true })
  h.requireAdmin.mockResolvedValue(undefined)
  h.loadTrainingDashboard.mockResolvedValue({ rows: [] })
  h.loadRefresherDueRows.mockResolvedValue([])
  h.loadRecertAnalytics.mockResolvedValue({})
})

describe.each(cases)('%s', (_name, call, loader) => {
  it('exports for an admin with training view', async () => {
    await expect(call()).resolves.toEqual([])
    expect(loader).toHaveBeenCalledTimes(1)
  })

  it('refuses a non-admin who holds training via classifications: the service-role loader never runs', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin role required'))
    await expect(call()).rejects.toThrow('Forbidden')
    expect(loader).not.toHaveBeenCalled()
  })

  it('refuses a caller the section gate turns away', async () => {
    h.requireAdminSection.mockRejectedValue(new Error('NEXT_REDIRECT'))
    await expect(call()).rejects.toThrow('NEXT_REDIRECT')
    expect(h.requireAdmin).not.toHaveBeenCalled()
    expect(loader).not.toHaveBeenCalled()
  })
})
