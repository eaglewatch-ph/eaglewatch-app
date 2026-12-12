// #2637: sidebar badge counts reach the browser, so an admin denied a section must not receive (or even trigger a query
// for) the counts of that section's nav links. The gate is the sidebar's own link visibility (visibleBadgeSources),
// driven here through a real AdminAccess snapshot, so a badge cannot drift from its link.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { buildNavViewer } from '@/lib/nav/build-viewer'
import { visibleBadgeSources } from '@/lib/nav/visibility'

const fns = vi.hoisted(() => ({
  navCounts: vi.fn(async () => ({ pendingMovements: 3, pendingRequests: 2 })),
  ncTags: vi.fn(async () => 5),
  leads: vi.fn(async () => 4),
  saPayroll: vi.fn<() => Promise<number | null>>(async () => 6),
  accessibility: vi.fn(async () => 7),
  dailyReports: vi.fn<() => Promise<number | null>>(async () => 8),
  postProposals: vi.fn<() => Promise<number | null>>(async () => 9),
  pendingUsers: vi.fn(async () => ({ data: 1 })),
}))
vi.mock('@/lib/idof/waiting-on-accounting-count', () => ({ countIdofWaitingOnAccounting: async () => 0 }))
vi.mock('@/lib/soundoff/duplicates', () => ({ countLikelySoundoffDuplicates: async () => 0 }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ select: () => ({ eq: () => ({ is: async () => ({ count: 0 }) }) }) }) }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: () => fns.pendingUsers() }) }))
vi.mock('../nav-counts', () => ({ readNavCounts: () => fns.navCounts() }))
vi.mock('../extra-counts', () => ({
  countOpenNcTags: () => fns.ncTags(),
  countNewWebsiteLeads: () => fns.leads(),
  countPendingDailyReports: () => fns.dailyReports(),
  countPendingSaPayroll: () => fns.saPayroll(),
  countTrashedRows: async () => 0,
  countOverdueAccessibility: () => fns.accessibility(),
  countPendingPostProposals: () => fns.postProposals(),
  countShiftChangesToReviewBadge: async () => ({ count: 0, capped: false, failed: false }),
}))

import { loadNavBadges } from '../nav-badges'

const access = (over: Partial<AdminAccess> = {}): AdminAccess => ({
  userId: 'u1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  isActive: true, classifications: ['deployment'] as never, managerClassifications: [], restrictions: new Set(), ...over,
})
const denying = (...sections: string[]) => access({ restrictions: new Set(sections.map((s) => `deployment:${s}:all`)) })

async function badgesFor(a: AdminAccess) {
  const viewer = buildNavViewer({ roles: ['admin'], access: a, arrivalEnabled: true, guideEnabled: true })
  const seen = visibleBadgeSources(viewer)
  return loadNavBadges({
    userId: 'u1', isAdmin: true, isSuperAdmin: false,
    canViewClients: viewer.canView('clients'), canViewReportsAdmin: viewer.canView('reports-admin'),
    canSeeBadge: (k) => seen.has(k),
  })
}

beforeEach(() => vi.clearAllMocks())

describe('loadNavBadges section gate (#2637)', () => {
  it('allow: an admin who sees every section gets every count', async () => {
    const b = await badgesFor(access({ isSuperAdmin: true }))
    expect(b).toMatchObject({
      pendingMovements: 3, pendingRequests: 2, openNcTags: 5, newWebsiteLeads: 4, pendingSaPayroll: 6,
      overdueAccessibility: 7, pendingDailyReports: 8, pendingPostProposals: 9, pendingUsers: 1,
    })
    expect(fns.navCounts).toHaveBeenCalledTimes(1)
  })

  it('deny deployment: pendingMovements / pendingRequests / overdueAccessibility are 0 and readNavCounts never runs', async () => {
    const b = await badgesFor(denying('deployment'))
    expect(b.pendingMovements).toBe(0)
    expect(b.pendingRequests).toBe(0)
    expect(b.overdueAccessibility).toBe(0)
    expect(fns.navCounts).not.toHaveBeenCalled()
    expect(fns.accessibility).not.toHaveBeenCalled()
    // other sections stay allowed
    expect(b.openNcTags).toBe(5)
    expect(b.newWebsiteLeads).toBe(4)
  })

  it('deny human-resources: Non-Conforming Tags (gated under human-resources) is 0 and never queried', async () => {
    const b = await badgesFor(denying('human-resources'))
    expect(b.openNcTags).toBe(0)
    expect(fns.ncTags).not.toHaveBeenCalled()
    expect(b.pendingMovements).toBe(3)
  })

  it('deny website-leads: newWebsiteLeads is 0 and never queried', async () => {
    const b = await badgesFor(denying('website-leads'))
    expect(b.newWebsiteLeads).toBe(0)
    expect(fns.leads).not.toHaveBeenCalled()
    expect(b.openNcTags).toBe(5)
  })

  it('deny reports-admin: SA Payroll and the Augmentation count are 0, never queried, and a failing read cannot be unknown', async () => {
    fns.saPayroll.mockResolvedValue(null)
    fns.dailyReports.mockResolvedValue(null)
    const b = await badgesFor(denying('reports-admin'))
    expect(b.pendingSaPayroll).toBe(0)
    expect(b.pendingDailyReports).toBe(0)
    expect(fns.saPayroll).not.toHaveBeenCalled()
    expect(fns.dailyReports).not.toHaveBeenCalled()
    expect(b.unknown ?? []).not.toContain('pendingSaPayroll')
    expect(b.unknown ?? []).not.toContain('pendingDailyReports')
  })

  it('deny clients: Post Proposals is 0 and never queried', async () => {
    const b = await badgesFor(denying('clients'))
    expect(b.pendingPostProposals).toBe(0)
    expect(fns.postProposals).not.toHaveBeenCalled()
  })

  it('one RPC, two badges: only the visible half comes back, and the call is skipped when neither is visible', async () => {
    const base = { userId: 'u1', isAdmin: true, isSuperAdmin: false }
    const onlyMovements = await loadNavBadges({ ...base, canSeeBadge: (k) => k === 'pendingMovements' })
    expect(onlyMovements).toMatchObject({ pendingMovements: 3, pendingRequests: 0 })
    const onlyRequests = await loadNavBadges({ ...base, canSeeBadge: (k) => k === 'pendingRequests' })
    expect(onlyRequests).toMatchObject({ pendingMovements: 0, pendingRequests: 2 })
    expect(fns.navCounts).toHaveBeenCalledTimes(2)
    fns.navCounts.mockClear()
    await loadNavBadges({ ...base, canSeeBadge: () => false })
    expect(fns.navCounts).not.toHaveBeenCalled()
  })
})
