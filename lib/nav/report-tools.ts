// lib/nav/report-tools.ts
//
// The "Report Tools" hub under Management: three standalone admin pages
// (Share Links, CI Email Coverage, Sound-off Duplicates) that share one
// sidebar item and one tab strip. The pages keep their own routes — many
// links point at them (notifications, the UIR/CI "Share Links →" shortcuts,
// the CI coverage export) — so the hub is only a shared strip, not a route
// group. Plain data, safe to hand from a Server Component to a Client one.

import type { NavBadgeKey } from './nav-badges'

export type ReportToolsTabId = 'share-links' | 'ci-email-coverage' | 'soundoff-duplicates'

export type ReportToolsTab = {
  id: ReportToolsTabId
  label: string
  href: string
  /** Mirrors the page's own gate (soundoff-duplicates/page.tsx notFound()s
   *  anyone else). All three also sit behind 'reports-admin'. */
  superAdminOnly?: boolean
  /** Sidebar badge mirrored on the tab (same pattern as the IDOF hub). */
  badge?: Extract<NavBadgeKey, 'likelySoundoffDuplicates'>
}

export const REPORT_TOOLS_TABS: ReportToolsTab[] = [
  { id: 'share-links', label: 'Share Links', href: '/dashboard/admin/reports/share-links' },
  { id: 'ci-email-coverage', label: 'CI Email Coverage', href: '/dashboard/admin/reports/ci-email-coverage' },
  { id: 'soundoff-duplicates', label: 'Sound-off Duplicates', href: '/dashboard/admin/soundoff-duplicates', superAdminOnly: true, badge: 'likelySoundoffDuplicates' },
]

export function visibleReportToolsTabs(viewer: { isSuperAdmin: boolean }): ReportToolsTab[] {
  return REPORT_TOOLS_TABS.filter((t) => !t.superAdminOnly || viewer.isSuperAdmin)
}

/** The tab a pathname belongs to, or null outside the hub. */
export function reportToolsTabForPath(pathname: string): ReportToolsTabId | null {
  return REPORT_TOOLS_TABS.find((t) => pathname === t.href || pathname.startsWith(`${t.href}/`))?.id ?? null
}
