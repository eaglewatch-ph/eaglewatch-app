// @vitest-environment jsdom
// The HR training page over reads that do not load: the list and the coverage figures fail apart, and neither takes the page down.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, screen } from '@testing-library/react'
import type { TrainingDashboardRow } from '@/lib/training/dashboard-loader'

const { loadList, loadCoverage } = vi.hoisted(() => ({ loadList: vi.fn(), loadCoverage: vi.fn() }))
vi.mock('@/lib/training/dashboard-loader', () => ({ loadTrainingDashboard: loadList }))
vi.mock('@/lib/training/coverage-queries', () => ({ loadTrainingCoverage: loadCoverage }))
vi.mock('@/lib/training/bulk-invite-candidates', () => ({ getBulkInviteCandidates: async () => ({}) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true, canViewSection: () => true }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-10-07T00:00:00Z') }))
vi.mock('../BulkInviteDialog', () => ({ default: () => null }))
vi.mock('../TrainingCoveragePanel', () => ({ default: () => <p>coverage figures</p> }))
vi.mock('../InviteFunnelStat', () => ({ default: () => null }))
vi.mock('../nudge-actions', () => ({ nudgeTrainingSupervisor: vi.fn(), bulkNudgeTrainingSupervisors: vi.fn() }))
vi.mock('../export-actions', () => ({ exportTrainingDashboardRows: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/training/dashboard',
  useSearchParams: () => new URLSearchParams(),
}))

import TrainingHrDashboardPage from '../page'

const ROW: TrainingDashboardRow = {
  employeeId: 'e1', guardCode: 'G-1', fullName: 'Olivia Overdue', status: 'for_ojt', detachmentId: 'det-1', detachmentName: 'Det One',
  dateHired: '2026-09-01', assignedAt: '2026-09-01T00:00:00Z', completedAt: null, enrollmentStatus: 'in_progress',
  requiredModulesTotal: 1, requiredModulesComplete: 0, overallPct: 0, requiredComplete: false, lastActivityAt: null, daysStuck: 10,
  state: 'overdue', curriculumId: 'c1', curriculumName: 'New Guard Onboarding', moduleProgress: [],
}

async function open() {
  render(await TrainingHrDashboardPage({ searchParams: Promise.resolve({}) }))
}

beforeEach(() => {
  loadList.mockResolvedValue({ rows: [ROW], noRequiredCurriculum: false, modules: [] })
  loadCoverage.mockResolvedValue({})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('HR training page: a read that does not load', () => {
  // The failure caught: the whole page went to the error screen, or (worse) said no curriculum was published.
  it('says the list did not load, keeps the rest, and shows no roster and no "no curriculum" text', async () => {
    loadList.mockRejectedValue(new Error('boom'))
    await open()
    expect(screen.getByRole('alert').textContent).toContain('load the training list')
    expect(screen.getByText('coverage figures')).toBeTruthy()
    expect(screen.queryByText('Olivia Overdue')).toBeNull()
    expect(screen.queryByText(/No required curriculum/)).toBeNull()
  })

  // The failure caught: a lost coverage read took the list down with it.
  it('keeps the list when the coverage figures do not load', async () => {
    loadCoverage.mockRejectedValue(new Error('boom'))
    await open()
    expect(screen.getByRole('alert').textContent).toContain('load the training coverage')
    expect(screen.getAllByText('Olivia Overdue').length).toBeGreaterThan(0)
  })
})
