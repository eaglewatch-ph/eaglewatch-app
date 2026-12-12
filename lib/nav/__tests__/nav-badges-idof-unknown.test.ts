import { beforeEach, describe, expect, it, vi } from 'vitest'

// A failed Augmentation / Post Proposals read is UNKNOWN ("?"), never 0; the IDOF hub sum is "?" only when the viewer can
// see the constituent whose read failed.
const reports = vi.fn<() => Promise<number | null>>()
const proposals = vi.fn<() => Promise<number | null>>()
const shift = vi.fn(async (): Promise<{ count: number; capped: boolean; failed: boolean }> => ({ count: 4, capped: false, failed: false }))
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
    countOpenNcTags: zero, countNewWebsiteLeads: zero, countPendingSaPayroll: zero, countTrashedRows: zero, countOverdueAccessibility: zero,
    countPendingDailyReports: () => reports(), countPendingPostProposals: () => proposals(), countShiftChangesToReviewBadge: () => shift(),
  }
})

import { loadNavBadges } from '../nav-badges'

const load = (o: { canViewClients?: boolean; canViewReportsAdmin?: boolean } = {}) =>
  loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: false, canSeeBadge: () => true, canViewClients: true, canViewReportsAdmin: true, ...o })

beforeEach(() => {
  reports.mockResolvedValue(2)
  proposals.mockResolvedValue(3)
  shift.mockResolvedValue({ count: 4, capped: false, failed: false })
})

describe('failed Augmentation count', () => {
  it('lists the tab count and the IDOF hub as unknown; the number carries 0 only so the type holds', async () => {
    reports.mockResolvedValue(null)
    const b = await load()
    expect(b.unknown).toEqual(expect.arrayContaining(['pendingDailyReports', 'pendingIdofHub']))
    expect(b.pendingDailyReports).toBe(0)
  })
  it('a viewer who cannot see Augmentation (reports-admin hidden) gets no read of it and no poisoned hub sum', async () => {
    reports.mockResolvedValue(null)
    const b = await load({ canViewReportsAdmin: false })
    // #2637: a count the viewer cannot see is never read at all, so it can be neither unknown nor leaked.
    expect(b.unknown).toBeUndefined()
    expect(b.pendingDailyReports).toBe(0)
    expect(b.pendingIdofHub).toBe(3 + 4)
  })
})

describe('failed Post Proposals count', () => {
  it('lists the tab count and the IDOF hub as unknown', async () => {
    proposals.mockResolvedValue(null)
    const b = await load()
    expect(b.unknown).toEqual(expect.arrayContaining(['pendingPostProposals', 'pendingIdofHub']))
    expect(b.pendingPostProposals).toBe(0)
  })
  it('a viewer who cannot see Clients gets no Post Proposals read and no poisoned hub sum', async () => {
    proposals.mockResolvedValue(null)
    const b = await load({ canViewClients: false })
    expect(b.unknown).toBeUndefined()
    expect(b.pendingPostProposals).toBe(0)
    expect(b.pendingIdofHub).toBe(2)
  })
})

describe('hub unknown is listed once', () => {
  it('two failed constituents (and a failed shift read) push pendingIdofHub a single time', async () => {
    reports.mockResolvedValue(null)
    proposals.mockResolvedValue(null)
    shift.mockResolvedValue({ count: 0, capped: false, failed: true })
    const b = await load()
    expect(b.unknown!.filter((k) => k === 'pendingIdofHub')).toHaveLength(1)
  })
})

describe('both reads succeed', () => {
  it('has no unknown key and sums as before', async () => {
    const b = await load()
    expect(b.unknown).toBeUndefined()
    expect(b.pendingDailyReports).toBe(2)
    expect(b.pendingPostProposals).toBe(3)
    expect(b.pendingIdofHub).toBe(2 + 3 + 4)
  })
})
