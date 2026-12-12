// The Launchpad (and the quick-create FAB, which shares ROUTES) are client
// components, so they keep literal URLs and labels instead of importing the
// nav config into the browser bundle. This pins them to it: a route move or a
// rename in lib/nav/admin-nav.ts reds here until the Launchpad follows.
import { describe, it, expect } from 'vitest'
import { ROUTES } from '../routes'
import { QUICK_ACTIONS, POWER_USER, SECTION_TILES } from '../items'
import { allNavLinks, navLink, type NavId } from '@/lib/nav/admin-nav'

// ROUTES key → the sidebar page it opens.
const ROUTE_IDS: Partial<Record<keyof typeof ROUTES, NavId>> = {
  demandChart: 'demand-chart',
  guardMovement: 'guard-movement',
  guardRequest: 'guard-requests',
  manpowerDeviation: 'manpower-deviation',
  employees: 'employees',
  auditLog: 'audit-log',
  detachments: 'detachments',
  augmentation: 'augmentation',
  dar: 'dar',
  saPayrollApproval: 'sa-payroll-approval',
  allowanceReview: 'allowance-review',
  supervisorsPortal: 'supervisors-portal',
  dmcList: 'dmc',
  postProposals: 'post-proposals',
}

// Tiles whose wording deliberately differs from the sidebar label: an action
// ("file a request"), a filtered view, or the umbrella name.
const OWN_WORDING = new Set(['guard-request', 'tile-daily-reports', 'tile-dar', 'tile-dmc-pending'])

describe('Launchpad ↔ nav config', () => {
  it('every sidebar-page route matches the nav link carrying its id', () => {
    for (const [key, id] of Object.entries(ROUTE_IDS)) {
      expect(ROUTES[key as keyof typeof ROUTES], key).toBe(navLink(id!).href)
    }
  })

  it('a route that opens a sidebar page must be bound above (so it cannot drift silently)', () => {
    const navHrefs = new Set(allNavLinks().map((l) => l.href))
    const unbound = Object.entries(ROUTES)
      .filter(([key, href]) => navHrefs.has(href) && !(key in ROUTE_IDS))
      .map(([key]) => key)
    expect(unbound).toEqual([])
  })

  it('tiles opening a sidebar page use its sidebar label, unless their wording is deliberate', () => {
    const byHref = new Map(allNavLinks().map((l) => [l.href, l.label]))
    for (const item of [...QUICK_ACTIONS, ...POWER_USER, ...SECTION_TILES]) {
      if (!item.href || OWN_WORDING.has(item.key)) continue
      const navLabel = byHref.get(item.href)
      if (navLabel) expect(item.label, item.key).toBe(navLabel)
    }
  })

  it('every NavId is on exactly one nav link', () => {
    const ids = allNavLinks().flatMap((l) => (l.id ? [l.id] : []))
    expect(ids.length).toBe(new Set(ids).size)
    for (const id of Object.values(ROUTE_IDS)) expect(navLink(id!), id).toBeDefined()
  })
})
