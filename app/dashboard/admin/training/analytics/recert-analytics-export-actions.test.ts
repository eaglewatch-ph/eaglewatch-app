import { beforeEach, describe, expect, it, vi } from 'vitest'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { requireAdmin } from '@/lib/auth'
import { loadRecertAnalytics } from '@/lib/training/recert-admin'
import { buildRecertAnalytics } from '@/lib/training/recert-analytics'
import { exportRecertAnalyticsRows } from './recert-analytics-export-actions'

vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/training/recert-admin', () => ({ loadRecertAnalytics: vi.fn() }))

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(loadRecertAnalytics).mockResolvedValue({
    ...buildRecertAnalytics([], 0),
    byCurriculum: [{ key: 'cur1', label: 'Safety', totalGuards: 2, compliant: 1, dueSoon: 0, overdue: 1, rate: 50 }],
  })
})

describe('analytics CSV audience', () => {
  it.each(['office', 'guards', undefined] as const)('threads %s and filters through the gated loader', async (audience) => {
    const rows = await exportRecertAnalyticsRows({ audience, clientId: null, curriculumId: 'cur1', cohort: 'curriculum' })
    expect(requireAdminSection).toHaveBeenCalledWith('training')
    expect(requireAdmin).toHaveBeenCalled()
    expect(loadRecertAnalytics).toHaveBeenCalledWith({ audience, clientId: null, curriculumId: 'cur1' })
    expect(rows).toEqual([{ cohort: 'Safety', guards: 2, compliant: 1, dueSoon: 0, overdue: 1, rate: 50 }])
  })

  it('does not read analytics if authorization fails', async () => {
    vi.mocked(requireAdminSection).mockRejectedValue(new Error('denied'))
    await expect(exportRecertAnalyticsRows({ audience: 'office', clientId: null, curriculumId: null, cohort: 'client' })).rejects.toThrow('denied')
    expect(loadRecertAnalytics).not.toHaveBeenCalled()
  })
})
