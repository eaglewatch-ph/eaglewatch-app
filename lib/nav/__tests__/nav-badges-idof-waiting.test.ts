import { beforeEach, describe, expect, it, vi } from 'vitest'

const countWaiting = vi.fn<() => Promise<number | null>>(async () => 5)
vi.mock('@/lib/idof/waiting-on-accounting-count', () => ({ countIdofWaitingOnAccounting: () => countWaiting() }))
vi.mock('@/lib/soundoff/duplicates', () => ({ countLikelySoundoffDuplicates: async () => 0 }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ select: () => ({ eq: () => ({ is: async () => ({ count: 0 }) }) }) }) }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: 0 }) }) }))
vi.mock('../nav-counts', () => ({ readNavCounts: async () => ({ pendingMovements: 0, pendingRequests: 0 }) }))
const pendingSaPayroll = vi.fn<() => Promise<number | null>>(async () => 0)
vi.mock('../extra-counts', () => {
  const zero = async () => 0
  return {
    countOpenNcTags: zero, countNewWebsiteLeads: zero, countPendingDailyReports: async () => 2,
    countPendingSaPayroll: () => pendingSaPayroll(),
    countTrashedRows: zero, countOverdueAccessibility: zero, countPendingPostProposals: async () => 3,
    countShiftChangesToReviewBadge: async () => ({ count: 0, capped: false }),
  }
})

import { loadNavBadges } from '../nav-badges'

beforeEach(() => { countWaiting.mockReset(); countWaiting.mockResolvedValue(5); pendingSaPayroll.mockResolvedValue(0) })

describe('idofWaitingOnAccounting badge', () => {
  it('is counted for an admin who can view Clients', async () => {
    const b = await loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: false, canSeeBadge: () => true })
    expect(b.idofWaitingOnAccounting).toBe(5)
    expect(b.unknown).toBeUndefined()
  })

  it('does not feed the sidebar sum (pendingIdofHub stays daily reports + post proposals + shift reviews)', async () => {
    const b = await loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: false, canSeeBadge: () => true })
    expect(b.pendingIdofHub).toBe(5) // 2 + 3 + 0 shift reviews, not + 5 waiting
  })

  it('is not queried for an admin who cannot view the Clients section', async () => {
    const b = await loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: false, canSeeBadge: () => true, canViewClients: false })
    expect(b.idofWaitingOnAccounting).toBe(0)
    expect(countWaiting).not.toHaveBeenCalled()
  })

  it('is never queried for a non-admin', async () => {
    const b = await loadNavBadges({ userId: 'u', isAdmin: false, isSuperAdmin: false, canSeeBadge: () => true })
    expect(b.idofWaitingOnAccounting).toBe(0)
    expect(countWaiting).not.toHaveBeenCalled()
  })

  it('a lost read is listed as unknown (carried as 0 only so the number type holds)', async () => {
    countWaiting.mockResolvedValue(null)
    const b = await loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: false, canSeeBadge: () => true })
    expect(b.unknown).toEqual(['idofWaitingOnAccounting'])
    expect(b.idofWaitingOnAccounting).toBe(0)
  })

  it('both lost reads are listed together', async () => {
    countWaiting.mockResolvedValue(null)
    pendingSaPayroll.mockResolvedValue(null)
    const b = await loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: false, canSeeBadge: () => true })
    expect(b.unknown).toEqual(['pendingSaPayroll', 'idofWaitingOnAccounting'])
  })
})
