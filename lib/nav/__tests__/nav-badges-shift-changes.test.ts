import { beforeEach, describe, expect, it, vi } from 'vitest'

const countBadge = vi.fn(async (): Promise<{ count: number; capped: boolean }> => ({ count: 4, capped: false }))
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
    countOpenNcTags: zero, countNewWebsiteLeads: zero, countPendingDailyReports: zero, countPendingSaPayroll: zero,
    countTrashedRows: zero, countOverdueAccessibility: zero, countPendingPostProposals: zero,
    countShiftChangesToReviewBadge: () => countBadge(),
  }
})

import { loadNavBadges } from '../nav-badges'
import { NAV_SECTIONS, isGroup, type NavLink } from '../admin-nav'

beforeEach(() => countBadge.mockClear())

describe('shiftChangesToReview badge', () => {
  it('is counted for admins', async () => {
    const b = await loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: false, canSeeBadge: () => true })
    expect(b.shiftChangesToReview).toBe(4)
    expect(b.shiftChangesToReviewCapped).toBe(0)
    expect(countBadge).toHaveBeenCalledTimes(1)
  })

  it('carries the scan-cap flag so the pill can read "N+"', async () => {
    countBadge.mockResolvedValueOnce({ count: 120, capped: true })
    const b = await loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: false, canSeeBadge: () => true })
    expect(b.shiftChangesToReview).toBe(120)
    expect(b.shiftChangesToReviewCapped).toBe(1)
  })

  it('is not queried for an admin who cannot view the Clients section', async () => {
    const b = await loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: false, canSeeBadge: () => true, canViewClients: false })
    expect(b.shiftChangesToReview).toBe(0)
    expect(b.shiftChangesToReviewCapped).toBe(0)
    expect(countBadge).not.toHaveBeenCalled()
  })

  it('is never queried for a non-admin', async () => {
    const b = await loadNavBadges({ userId: 'u', isAdmin: false, isSuperAdmin: false, canSeeBadge: () => true })
    expect(b.shiftChangesToReview).toBe(0)
    expect(b.shiftChangesToReviewCapped).toBe(0)
    expect(countBadge).not.toHaveBeenCalled()
  })
})

describe('Shift-Time Changes lives in the IDOF hub, not the sidebar', () => {
  const links: NavLink[] = []
  for (const s of NAV_SECTIONS) for (const e of s.entries) if (isGroup(e)) links.push(...e.items)

  it('has no sidebar row and a paletteOnly Cmd-K jump to the hub tab', () => {
    const shift = links.filter((l) => l.label === 'Shift-Time Changes')
    expect(shift).toHaveLength(1)
    expect(shift[0]).toMatchObject({ href: '/dashboard/admin/clients/idof/shift-changes', paletteOnly: true, gated: true })
    expect(shift[0].palette).toMatchObject({ keywords: expect.arrayContaining(['shift times', 'duty hours', 'audit', 'sa changes', 'idof']) })
    expect(links.some((l) => l.href === '/dashboard/admin/clients/detachments/shift-changes')).toBe(false)
    expect(links.find((l) => l.id === 'detachments')?.excludePrefixes).toBeUndefined()
  })

  it('the IDOF Command Center row carries the (capped) hub sum', () => {
    expect(links.find((l) => l.label === 'IDOF Command Center')).toMatchObject({ badgeSource: 'pendingIdofHub', badgeCappedSource: 'pendingIdofHubCapped' })
  })
})

describe('pendingIdofHub sum includes the shift-time reviews', () => {
  it('adds the shift count to the daily-report and proposal counts; the cap flag still rides along', async () => {
    countBadge.mockResolvedValueOnce({ count: 7, capped: true })
    const b = await loadNavBadges({ userId: 'u', isAdmin: true, isSuperAdmin: false, canSeeBadge: () => true })
    expect(b.pendingIdofHub).toBe(7) // the extra-counts mock above returns 0 for reports and proposals
    expect(b.shiftChangesToReviewCapped).toBe(1)
    expect(b.pendingIdofHubCapped).toBe(1)
  })
})
