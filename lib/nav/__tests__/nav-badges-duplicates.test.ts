import { beforeEach, describe, expect, it, vi } from 'vitest'

const countLikely = vi.fn(async () => 10)
vi.mock('@/lib/idof/waiting-on-accounting-count', () => ({ countIdofWaitingOnAccounting: async () => 0 }))
vi.mock('@/lib/soundoff/duplicates', () => ({ countLikelySoundoffDuplicates: () => countLikely() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: () => ({ is: async () => ({ count: 0 }) }) }) }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: 0 }) }) }))
vi.mock('../nav-counts', () => ({ readNavCounts: async () => ({ pendingMovements: 0, pendingRequests: 0 }) }))
vi.mock('../extra-counts', () => {
  const zero = async () => 0
  return {
    countOpenNcTags: zero,
    countNewWebsiteLeads: zero,
    countPendingDailyReports: zero,
    countPendingSaPayroll: zero,
    countTrashedRows: zero,
    countOverdueAccessibility: zero,
    countPendingPostProposals: zero,
    countShiftChangesToReviewBadge: async () => ({ count: 0, capped: false }),
  }
})

import { loadNavBadges } from '../nav-badges'

beforeEach(() => countLikely.mockClear())

describe('likelySoundoffDuplicates badge', () => {
  it('is counted for super admins', async () => {
    const b = await loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: true, canSeeBadge: () => true })
    expect(b.likelySoundoffDuplicates).toBe(10)
    expect(countLikely).toHaveBeenCalledTimes(1)
  })

  it('is never queried for a plain admin (the tab is super-admin only)', async () => {
    const b = await loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: false, canSeeBadge: () => true })
    expect(b.likelySoundoffDuplicates).toBe(0)
    expect(countLikely).not.toHaveBeenCalled()
  })
})
