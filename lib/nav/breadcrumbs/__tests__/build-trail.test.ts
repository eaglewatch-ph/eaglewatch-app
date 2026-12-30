import { describe, expect, it } from 'vitest'
import { buildTrail } from '../build-trail'
import { INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'
import { formatDateSegment, titleizeSegment } from '../labels'

const ADMIN_HOME = '/dashboard/admin'
const GUARD_HOME = '/dashboard/reports/guard'
const UUID = '3f1c2a9e-8b7d-4c6e-9f0a-1b2c3d4e5f60'

describe('buildTrail', () => {
  it('labels the real-device check page "Date + time check", its sibling health/tenure by folder name', () => {
    expect(buildTrail({ pathname: '/dashboard/admin/health/datetime', homePath: ADMIN_HOME })?.at(-1)).toEqual({ label: 'Date + time check' })
    expect(buildTrail({ pathname: '/dashboard/admin/health/tenure', homePath: ADMIN_HOME })?.at(-1)).toEqual({ label: 'Tenure' })
  })

  it('labels the 7th-Day Duty report "7th-Day Duty", matching its tab bars and title, not "Seven Day Duty"', () => {
    expect(buildTrail({ pathname: '/dashboard/reports/securityassistant/mcdonalds/seven-day-duty', homePath: ADMIN_HOME })?.at(-1)).toEqual({ label: '7th-Day Duty' })
    expect(buildTrail({ pathname: '/dashboard/reports/securityassistant/planet-sports/seven-day-duty', homePath: ADMIN_HOME })?.at(-1)).toEqual({ label: '7th-Day Duty' })
  })

  it('renders nothing on the home page, /dashboard, print views and non-dashboard paths', () => {
    expect(buildTrail({ pathname: ADMIN_HOME, homePath: ADMIN_HOME })).toBeNull()
    expect(buildTrail({ pathname: `${ADMIN_HOME}/`, homePath: ADMIN_HOME })).toBeNull()
    expect(buildTrail({ pathname: '/dashboard', homePath: ADMIN_HOME })).toBeNull()
    expect(buildTrail({ pathname: `/dashboard/admin/deployment/guard-movement/${UUID}/print`, homePath: ADMIN_HOME })).toBeNull()
    expect(buildTrail({ pathname: `/dashboard/admin/deployment/guard-movement/${UUID}/record-print`, homePath: ADMIN_HOME })).toBeNull()
    expect(buildTrail({ pathname: `/dashboard/admin/clients/detachments/${UUID}/ddo/print`, homePath: ADMIN_HOME })).toBeNull()
    expect(buildTrail({ pathname: '/login', homePath: ADMIN_HOME })).toBeNull()
  })

  it('starts at the role home and uses sidebar labels', () => {
    expect(buildTrail({ pathname: '/dashboard/admin/users', homePath: ADMIN_HOME })).toEqual([
      { label: 'Home', href: ADMIN_HOME },
      { label: 'Manage Users' },
    ])
  })

  it('links only steps that have a page; bare folders are plain text', () => {
    expect(buildTrail({ pathname: '/dashboard/admin/clients/detachments/new', homePath: ADMIN_HOME })).toEqual([
      { label: 'Home', href: ADMIN_HOME },
      { label: 'Clients' },
      { label: 'Detachments', href: '/dashboard/admin/clients/detachments' },
      { label: 'New' },
    ])
  })

  it('uses a registered name for a dynamic step, else the param fallback', () => {
    const path = `/dashboard/admin/human-resources/employees/${UUID}/edit`
    expect(buildTrail({ pathname: path, homePath: ADMIN_HOME })).toEqual([
      { label: 'Home', href: ADMIN_HOME },
      { label: 'Human Resources' },
      { label: 'Employees', href: '/dashboard/admin/human-resources/employees' },
      { label: 'Details', href: `/dashboard/admin/human-resources/employees/${UUID}` },
      { label: 'Edit' },
    ])
    expect(
      buildTrail({ pathname: path, homePath: ADMIN_HOME, names: { [UUID]: 'Juan Dela Cruz' } })?.[3],
    ).toEqual({ label: 'Juan Dela Cruz', href: `/dashboard/admin/human-resources/employees/${UUID}` })
  })

  it('drops an unnamed dynamic folder that has no page of its own', () => {
    expect(buildTrail({ pathname: `/dashboard/employees/${UUID}/deviations`, homePath: ADMIN_HOME })).toEqual([
      { label: 'Home', href: ADMIN_HOME },
      { label: 'Employees' },
      { label: 'Deviations' },
    ])
  })

  it('keeps a date step even without a page, formatted', () => {
    expect(
      buildTrail({ pathname: '/dashboard/supervisors-portal/daily-reports/2026-09-28/dar', homePath: '/dashboard/supervisors-portal' }),
    ).toEqual([
      { label: 'Home', href: '/dashboard/supervisors-portal' },
      { label: 'Daily Reports (DAR)', href: '/dashboard/supervisors-portal/daily-reports' },
      { label: 'Sep 28, 2026' },
      { label: 'DAR' },
    ])
  })

  it('labels the Guard Guide home from the sidebar and a section step with the generic fallback, never a section title', () => {
    expect(buildTrail({ pathname: `${GUARD_HOME}/guide`, homePath: GUARD_HOME })).toEqual([
      { label: 'Home', href: GUARD_HOME },
      { label: 'Guard Guide' },
    ])
    expect(buildTrail({ pathname: `${GUARD_HOME}/guide/sup-back-to-duty`, homePath: GUARD_HOME })).toEqual([
      { label: 'Home', href: GUARD_HOME },
      { label: 'Guard Guide', href: `${GUARD_HOME}/guide` },
      { label: 'Section' },
    ])
  })

  it("collapses the home's own folders for field roles", () => {
    expect(buildTrail({ pathname: `/dashboard/reports/guard/soundoff/${UUID}`, homePath: GUARD_HOME })).toEqual([
      { label: 'Home', href: GUARD_HOME },
      { label: 'Sound-off History', href: '/dashboard/reports/guard/soundoff' },
      { label: 'Details' },
    ])
  })

  it("folds a supervisor's report folder into their home", () => {
    const SUPERVISOR_HOME = '/dashboard/supervisors-portal'
    // No page lives under /reports/supervisor any more, so the fold is exercised
    // through the routes seam with a synthetic page.
    const routes = ['/dashboard/reports/supervisor/sample', '/dashboard/reports/supervisor/sample/new']
    expect(buildTrail({ pathname: '/dashboard/reports/supervisor/sample', homePath: SUPERVISOR_HOME, routes })).toEqual([
      { label: 'Home', href: SUPERVISOR_HOME },
      { label: 'Sample' },
    ])
    expect(buildTrail({ pathname: '/dashboard/reports/supervisor/sample/new', homePath: SUPERVISOR_HOME, routes })?.slice(0, 2)).toEqual([
      { label: 'Home', href: SUPERVISOR_HOME },
      { label: 'Sample', href: '/dashboard/reports/supervisor/sample' },
    ])
    // Admins still see where the page lives.
    expect(buildTrail({ pathname: '/dashboard/reports/supervisor/sample', homePath: ADMIN_HOME, routes })?.map((c) => c.label)).toEqual([
      'Home',
      'Reports',
      'Supervisor',
      'Sample',
    ])
  })

  it('shows the full path when the page sits outside the viewer home', () => {
    expect(buildTrail({ pathname: `/dashboard/reports/guard/soundoff/${UUID}`, homePath: ADMIN_HOME })).toEqual([
      { label: 'Home', href: ADMIN_HOME },
      { label: 'Reports' },
      { label: 'Guard', href: GUARD_HOME },
      { label: 'Sound-off History', href: '/dashboard/reports/guard/soundoff' },
      { label: 'Details' },
    ])
    expect(buildTrail({ pathname: '/dashboard/notifications', homePath: ADMIN_HOME })).toEqual([
      { label: 'Home', href: ADMIN_HOME },
      { label: 'Inbox' },
    ])
  })

  it('prefers a static folder over a sibling dynamic one', () => {
    const trail = buildTrail({ pathname: `/dashboard/admin/clients/detachments/${UUID}/idofs/new`, homePath: ADMIN_HOME })
    expect(trail?.at(-1)).toEqual({ label: 'New' })
    expect(trail?.at(-2)).toEqual({ label: 'Authorized Manhours' })
  })

  it('does not treat a lookalike prefix as the home', () => {
    // /dashboard/admin-x is not under /dashboard/admin.
    expect(buildTrail({ pathname: '/dashboard/administer', homePath: ADMIN_HOME })?.[1]).toEqual({ label: 'Administer' })
  })

  it('Sound-off & Inspection tabs and the det detail trail read in plain words', () => {
    const SA = '/dashboard/reports/securityassistant'
    expect(
      buildTrail({ pathname: `${SA}/soundoff/inspection/planet-sports/detachments`, homePath: SA }),
    ).toEqual([
      { label: 'Home', href: SA },
      { label: 'Sound-off & Inspection', href: `${SA}/soundoff` },
      { label: 'Inspection' },
      { label: 'Planet Sports Inspection', href: `${SA}/soundoff/inspection/planet-sports` },
      { label: 'Detachment Inspections' },
    ])
    // det/[id] did not move; its list parent is no longer a page, so the crumb
    // links through STEP_HREF_OVERRIDES to the new tabless list.
    expect(buildTrail({ pathname: `${SA}/planet-sports/inspection/det/abc`, homePath: SA })?.[3]).toEqual({
      label: 'Detachment Inspections',
      href: INSPECTION_LIST_PATH.planet_sports_det,
    })
  })

  it('detail/new pages link their list crumb to the new Sound-off & Inspection list', () => {
    const SA = '/dashboard/reports/securityassistant'
    expect(buildTrail({ pathname: `${SA}/mcdonalds/inspection/${UUID}`, homePath: SA })).toEqual([
      { label: 'Home', href: SA },
      { label: "McDonald's" },
      { label: "McDonald's Inspection", href: INSPECTION_LIST_PATH.mcdo },
      { label: 'Details' },
    ])
    expect(buildTrail({ pathname: `${SA}/mcdonalds/inspection/new`, homePath: SA })?.[2]).toEqual({
      label: "McDonald's Inspection",
      href: INSPECTION_LIST_PATH.mcdo,
    })
    expect(buildTrail({ pathname: `${SA}/planet-sports/inspection/${UUID}`, homePath: SA })?.[2]).toEqual({
      label: 'Planet Sports Inspection',
      href: INSPECTION_LIST_PATH.planet_sports,
    })
    expect(buildTrail({ pathname: `${SA}/planet-sports/inspection/new`, homePath: SA })?.[2]).toEqual({
      label: 'Planet Sports Inspection',
      href: INSPECTION_LIST_PATH.planet_sports,
    })
    expect(buildTrail({ pathname: `${SA}/planet-sports/inspection/det/${UUID}`, homePath: SA })?.[3]).toEqual({
      label: 'Detachment Inspections',
      href: INSPECTION_LIST_PATH.planet_sports_det,
    })
    expect(buildTrail({ pathname: `${SA}/planet-sports/inspection/det/new`, homePath: SA })).toEqual([
      { label: 'Home', href: SA },
      { label: 'Planet Sports', href: `${SA}/planet-sports` },
      { label: 'Planet Sports Inspection', href: INSPECTION_LIST_PATH.planet_sports },
      { label: 'Detachment Inspections', href: INSPECTION_LIST_PATH.planet_sports_det },
      { label: 'New' },
    ])
  })

  it('never throws on an unknown path or malformed escape', () => {
    expect(buildTrail({ pathname: '/dashboard/nope/%E0%A4%A', homePath: ADMIN_HOME })).toEqual([
      { label: 'Home', href: ADMIN_HOME },
      { label: 'Nope' },
      { label: '%E0%A4%A' },
    ])
  })
})

describe('labels', () => {
  it('title-cases folder names and keeps acronyms', () => {
    expect(titleizeSegment('guard-movement')).toBe('Guard Movement')
    expect(titleizeSegment('dtr-divergence')).toBe('DTR Divergence')
    expect(titleizeSegment('securityassistant')).toBe('Security Assistant')
  })

  it('formats an ISO date and rejects anything else', () => {
    expect(formatDateSegment('2026-01-05')).toBe('Jan 5, 2026')
    expect(formatDateSegment('2026-13-05')).toBeUndefined()
    expect(formatDateSegment(UUID)).toBeUndefined()
  })
})
