// lib/nav/breadcrumbs/labels.ts
//
// Words for the shell breadcrumb trail. Resolution order for one step
// (see build-trail.ts):
//   1. a name the page registered with <BreadcrumbName> (a person, a site…)
//   2. PATH_LABELS — an exact URL pattern
//   3. the sidebar label for that exact href (lib/nav/admin-nav.ts), unless it
//      is a generic word like "Overview" that only makes sense inside its group
//   4. SEGMENT_LABELS — the folder name
//   5. the folder name title-cased, with ACRONYMS kept upper-case
//
// A dynamic step ([id], [date]…) with no registered name falls back to
// PARAM_LABELS by param name, or a formatted date for a YYYY-MM-DD value.

import { allNavLinks } from '@/lib/nav/admin-nav'
import { HUBS } from '@/lib/nav/hubs'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import { INSPECTION_DETAIL_BASE, INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'

/** Exact URL patterns whose label differs from what the folder name gives. */
export const PATH_LABELS: Record<string, string> = {
  '/dashboard/admin': 'Admin',
  // Supervisors portal pages are called what their tab is called (components/nav/portal-nav-config.tsx).
  '/dashboard/supervisors-portal/dmc': 'Manhour Chart (DMC)',
  '/dashboard/supervisors-portal/notifications': 'Inbox',
  '/dashboard/supervisors-portal/ddo': 'Duty Detail Order',
  '/dashboard/supervisors-portal/daily-reports': 'Daily Reports (DAR)',
  '/dashboard/supervisors-portal/critical-incidents': 'My Critical Incidents',
  '/dashboard/admin/manhour': 'Manhour',
  [`${promotionOrderPaths.list}/make`]: 'Make orders',
  // Not a page: STEP_HREF_OVERRIDES below links it to the list.
  [`${promotionOrderPaths.list}/site`]: 'Detachments',
  '/dashboard/admin/address-flags': 'Profile flags',
  '/dashboard/admin/training': 'Training',
  '/dashboard/reports/guard': 'Guard',
  '/dashboard/reports/securityassistant': 'Security Assistant',
  '/dashboard/reports/admin': 'Admin Reports',
  '/dashboard/admin/clients/idof': 'IDOF',
  '/dashboard/admin/health/datetime': 'Date + time check',
  '/dashboard/reports/securityassistant/mcdonalds/seven-day-duty/summary': 'Monthly summary',
  '/dashboard/reports/securityassistant/planet-sports/seven-day-duty/summary': 'Monthly summary',
  '/dashboard/reports/securityassistant/inspection/det': 'Other Detachments Inspection',
  '/dashboard/reports/securityassistant/uir/mcdo': 'McDo UIR Stats',
  '/dashboard/reports/securityassistant/uir/mcdo/held': 'Held reports',
  '/dashboard/reports/securityassistant/uir/mcdo/franchise': 'Franchise (not sent)',
  // The admin McDo UIR Stats tabs (the SA address above keeps the read-only own-stores view).
  '/dashboard/admin/mcdo-uir-stats/progress': 'Progress',
  '/dashboard/admin/mcdo-uir-stats/held': 'Held reports',
  '/dashboard/admin/mcdo-uir-stats/franchise': 'Franchise (not sent)',
  '/dashboard/admin/mcdo-uir-stats/settings': 'Settings',
  '/dashboard/admin/mcdo-uir-stats/alerts': 'Alerts',
  // Parent steps of the detail / new pages (they did not move; their old list
  // pages are redirects now). Keyed by the shared constants so no old list URL
  // is spelled out here. STEP_HREF_OVERRIDES below makes them links again.
  [INSPECTION_DETAIL_BASE.mcdo]: "McDonald's Inspection",
  [INSPECTION_DETAIL_BASE.planet_sports]: 'Planet Sports Inspection',
  [INSPECTION_DETAIL_BASE.planet_sports_det]: 'Detachment Inspections',
  '/dashboard/reports/securityassistant/soundoff/inspection/planet-sports/detachments': 'Detachment Inspections',
}

/**
 * Where a trail step links when its own URL is NOT a page (build-trail.ts only
 * links steps that are). The inspection detail / new pages stayed at their old
 * addresses while their list pages moved under Sound-off & Inspection, so the
 * old list URLs are redirects now: send the crumb straight to the new list.
 * Exact step URL → target; never applied to the current (last) step.
 */
export const STEP_HREF_OVERRIDES: Readonly<Record<string, string>> = {
  [INSPECTION_DETAIL_BASE.mcdo]: INSPECTION_LIST_PATH.mcdo,
  [INSPECTION_DETAIL_BASE.planet_sports]: INSPECTION_LIST_PATH.planet_sports,
  [INSPECTION_DETAIL_BASE.planet_sports_det]: INSPECTION_LIST_PATH.planet_sports_det,
  [`${promotionOrderPaths.list}/site`]: promotionOrderPaths.list,
}

/** Folder names that don't title-case well. */
export const SEGMENT_LABELS: Record<string, string> = {
  securityassistant: 'Security Assistant',
  'supervisors-portal': 'Supervisors Portal',
  'critical-incidents': 'Critical Incidents',
  'human-resources': 'Human Resources',
  'non-conforming-tags': 'Non-Conforming Tags',
  'sa-payroll': 'SA Payroll',
  soundoff: 'Sound-off',
  soundoffs: 'Sound-offs',
  'arrival-soundoffs': 'Arrival Sound-offs',
  'soundoff-duplicates': 'Sound-off Duplicates',
  'gps-misfiled-soundoffs': 'GPS-Misfiled Sound-offs',
  'soundoffs-hidden-detachments': 'Sound-offs at Hidden Detachments',
  mcdonalds: "McDonald's",
  'planet-sports': 'Planet Sports',
  'daily-time-record': 'DTR',
  'seven-day-duty': '7th-Day Duty',
  'seven-day-approvals': '7th-Day Approvals',
  'beyond-12-hours': 'Beyond 12 Hours',
  'awol-90d': 'AWOL 90 Days',
  'reports-trash': 'Reports Trash',
  'mcdo-uir-stats': 'McDo UIR Stats',
  'wifi-qr': 'Wi-Fi QR',
  'cron-health': 'Cron Health',
  'audit-log': 'Audit Log',
  'guard-request': 'Guard Requests',
  'guard-request-calendar': 'Guard Request Calendar',
  'single-post-recon': 'Single-Post Recon',
  'post-setup': 'Post Setup',
  'promotion-order': 'Promotion Order',
  'active-guards-no-store': 'Active Guards With No Store',
  'onduty-missing-guard-code': 'On-duty Missing Guard Code',
  'onduty-unclosed-leave': 'On-duty Unclosed Leave',
  noncompliance: 'Non-Compliance',
  'uir-stats-targets': 'UIR Stats Targets',
  'ci-stats-targets': 'CI Stats Targets',
  'ci-email-coverage': 'CI Email Coverage',
  det: 'Detachment',
  dc: 'DC',
  new: 'New',
  edit: 'Edit',
  fit: 'Guard Fit',
  kpis: 'KPIs',
  idofs: 'Authorized Manhours',
  'unbacked-prior-codes': 'Unbacked Prior Codes',
}

/** Words kept upper-case when a folder name is title-cased. */
export const ACRONYMS: Record<string, string> = {
  sa: 'SA',
  dar: 'DAR',
  dmc: 'DMC',
  ddo: 'DDO',
  dtr: 'DTR',
  idof: 'IDOF',
  uir: 'UIR',
  awol: 'AWOL',
  gps: 'GPS',
  ci: 'CI',
  hr: 'HR',
  qr: 'QR',
  kpi: 'KPI',
  doc201: 'DOC 201',
  ias: 'IAS',
}

/** Fallback label for a dynamic step the page did not name. */
export const PARAM_LABELS: Record<string, string> = {
  id: 'Details',
  guardId: 'Guard',
  saId: 'SA',
  detachment_id: 'Detachment',
  detachmentId: 'Detachment',
  orderId: 'Order',
  batch_id: 'Batch',
  violation_id: 'Violation',
  idofId: 'IDOF',
  lessonId: 'Lesson',
  moduleId: 'Module',
  // Guard Guide section page: its page registers the section title (BreadcrumbName),
  // so a supervisor-only title can only ever appear to a viewer who may open it.
  sectionId: 'Section',
}

/** Sidebar labels that only make sense inside their sidebar group. */
const GENERIC_NAV_LABELS = new Set(['Overview', 'Home', 'Dashboard'])

let navLabels: Map<string, string> | null = null

/** Sidebar label for an exact href (no query-string links). */
export function navLabelFor(href: string): string | undefined {
  if (!navLabels) {
    navLabels = new Map()
    // A hub tab keeps its page's own name (the sidebar row now carries the hub's), e.g. "DMC", not "DMC & DAR".
    for (const hub of Object.values(HUBS)) for (const t of hub.tabs) if (t.crumb) navLabels.set(t.href, t.crumb)
    for (const link of allNavLinks()) {
      if (link.href.includes('?') || GENERIC_NAV_LABELS.has(link.label)) continue
      // First link wins — render order puts the canonical sidebar item first.
      if (!navLabels.has(link.href)) navLabels.set(link.href, link.label)
    }
  }
  return navLabels.get(href)
}

export function titleizeSegment(segment: string): string {
  if (SEGMENT_LABELS[segment]) return SEGMENT_LABELS[segment]
  return segment
    .split('-')
    .filter(Boolean)
    .map((w) => ACRONYMS[w] ?? w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "2026-09-28" → "Sep 28, 2026". The value is a calendar date, not an
 *  instant, so it is split as text — no Date, no timezone to shift the day. */
export function formatDateSegment(value: string): string | undefined {
  if (!ISO_DATE.test(value)) return undefined
  const [y, m, d] = value.split('-').map(Number)
  if (m < 1 || m > 12 || d < 1 || d > 31) return undefined
  return `${MONTHS[m - 1]} ${d}, ${y}`
}
