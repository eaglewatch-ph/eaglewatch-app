import { beforeEach, describe, expect, it, vi } from 'vitest'

// The IDOF Command Center row's number is the sum of the tabs the viewer can open. Exact / capped / unknown / excluded.
const reports = vi.fn(async () => 2)
const proposals = vi.fn(async () => 3)
const shift = vi.fn(async (): Promise<{ count: number; capped: boolean; failed: boolean }> => ({ count: 4, capped: false, failed: false }))
vi.mock('@/lib/idof/waiting-on-accounting-count', () => ({ countIdofWaitingOnAccounting: async () => 9 }))
vi.mock('@/lib/soundoff/duplicates', () => ({ countLikelySoundoffDuplicates: async () => 0 }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ select: () => ({ eq: () => ({ is: async () => ({ count: 0 }) }) }) }) }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: 0 }) }) }))
vi.mock('../nav-counts', () => ({ readNavCounts: async () => ({ pendingMovements: 0, pendingRequests: 0 }) }))
vi.mock('../extra-counts', () => {
  const zero = async () => 0
  return {
    countOpenNcTags: zero, countNewWebsiteLeads: zero, countPendingSaPayroll: zero, countTrashedRows: zero, countOverdueAccessibility: zero,
    countPendingDailyReports: () => reports(), countPendingPostProposals: () => proposals(), countShiftChangesToReviewBadge: () => shift(),
  }
})

import { loadNavBadges } from '../nav-badges'

const load = (o: { canViewClients?: boolean; canViewReportsAdmin?: boolean } = {}) =>
  loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: false, canSeeBadge: () => true, ...o })

beforeEach(() => {
  shift.mockResolvedValue({ count: 4, capped: false, failed: false })
})

describe('pendingIdofHub', () => {
  it('exact: reports + proposals + shift reviews, no cap flag, nothing unknown', async () => {
    const b = await load()
    expect(b.pendingIdofHub).toBe(9)
    expect(b.pendingIdofHubCapped).toBe(0)
    expect(b.unknown).toBeUndefined()
  })
  it('capped: a capped shift scan makes the sum a lower bound (N+)', async () => {
    shift.mockResolvedValue({ count: 4, capped: true, failed: false })
    const b = await load()
    expect(b.pendingIdofHub).toBe(9)
    expect(b.pendingIdofHubCapped).toBe(1)
  })
  it('unknown: a failed shift read makes the hub sum (and the tab pill) unknown, not a smaller exact number', async () => {
    shift.mockResolvedValue({ count: 0, capped: false, failed: true })
    const b = await load()
    expect(b.unknown).toEqual(expect.arrayContaining(['pendingIdofHub', 'shiftChangesToReview']))
  })
  it('excluded by access: without Clients, neither proposals nor shift reviews (nor their cap/unknown) join the sum', async () => {
    shift.mockResolvedValue({ count: 4, capped: true, failed: true })
    const b = await load({ canViewClients: false })
    expect(b.pendingIdofHub).toBe(2) // Augmentation only
    expect(b.pendingIdofHubCapped).toBe(0)
    expect(b.unknown ?? []).not.toContain('pendingIdofHub')
  })
  it('excluded by access: without reports-admin the Augmentation count is left out', async () => {
    const b = await load({ canViewReportsAdmin: false })
    expect(b.pendingIdofHub).toBe(7) // proposals 3 + shift 4
  })
})
