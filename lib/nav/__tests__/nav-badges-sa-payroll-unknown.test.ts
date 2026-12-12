import { beforeEach, describe, expect, it, vi } from 'vitest'

const countSaPayroll = vi.fn<() => Promise<number | null>>()
vi.mock('@/lib/idof/waiting-on-accounting-count', () => ({ countIdofWaitingOnAccounting: async () => 0 }))
vi.mock('@/lib/soundoff/duplicates', () => ({ countLikelySoundoffDuplicates: async () => 0 }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ select: () => ({ eq: () => ({ is: async () => ({ count: 0 }) }) }) }) }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: 0 }) }) }))
vi.mock('../nav-counts', () => ({ readNavCounts: async () => ({ pendingMovements: 0, pendingRequests: 0 }) }))
vi.mock('../extra-counts', () => {
  const zero = async () => 0
  return {
    countOpenNcTags: zero,
    countNewWebsiteLeads: zero,
    countPendingDailyReports: zero,
    countPendingSaPayroll: () => countSaPayroll(),
    countTrashedRows: zero,
    countOverdueAccessibility: zero,
    countPendingPostProposals: zero,
    countShiftChangesToReviewBadge: async () => ({ count: 0, capped: false }),
  }
})

import { loadNavBadges } from '../nav-badges'

beforeEach(() => countSaPayroll.mockReset())

describe('pendingSaPayroll badge: unknown is never zero (FU-8c)', () => {
  it('a lost read is listed as unknown (and carried as 0 only so the number type holds)', async () => {
    countSaPayroll.mockResolvedValue(null)
    const b = await loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: false, canSeeBadge: () => true })
    expect(b.unknown).toEqual(['pendingSaPayroll'])
    expect(b.pendingSaPayroll).toBe(0)
  })
  it('a real count (including a real 0) is NOT unknown', async () => {
    countSaPayroll.mockResolvedValue(3)
    expect((await loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: false, canSeeBadge: () => true })).unknown).toBeUndefined()
    countSaPayroll.mockResolvedValue(0)
    const b = await loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: false, canSeeBadge: () => true })
    expect(b.unknown).toBeUndefined()
    expect(b.pendingSaPayroll).toBe(0)
  })
  it('a non-admin never queries it and is never unknown', async () => {
    const b = await loadNavBadges({ userId: 'u', isAdmin: false, isSuperAdmin: false, canSeeBadge: () => true })
    expect(countSaPayroll).not.toHaveBeenCalled()
    expect(b.unknown).toBeUndefined()
  })
})
