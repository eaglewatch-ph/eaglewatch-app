// Client-safe (no server imports): shared tab metadata + active-tab resolution
// for the App Settings section strip. Rendered by SettingsSectionTabs on each
// of the four settings pages. Routes are NOT co-located, so we resolve the
// active tab by longest-prefix match against the current pathname.
export type SettingsTab = {
  href: string
  label: string
  /** Audit Log is super-admin-only; hidden from the strip otherwise. */
  superAdminOnly?: boolean
  /** Visible to super_admin OR department_manager (e.g. Email Activity). */
  superAdminOrDeptMgr?: boolean
}

export const SETTINGS_TABS: SettingsTab[] = [
  { href: '/dashboard/admin/settings',               label: 'General' },
  { href: '/dashboard/admin/notifications/settings', label: 'Notification Rules' },
  { href: '/dashboard/admin/notifications/email-log', label: 'Email Activity', superAdminOrDeptMgr: true },
  { href: '/dashboard/admin/audit-log',              label: 'Audit Log', superAdminOnly: true },
  { href: '/dashboard/admin/cron-health',            label: 'Cron Health' },
]

/**
 * Which tab href should be highlighted for the given pathname.
 * Longest-prefix wins so e.g. /audit-log/dtr-confirmations lights "Audit Log",
 * and /settings/admin-classifications lights "General" — while
 * /notifications/settings is matched on its own (it does NOT start with
 * "/dashboard/admin/settings/"). Returns null when no tab matches.
 */
export function activeSettingsTabHref(pathname: string): string | null {
  let best: string | null = null
  for (const t of SETTINGS_TABS) {
    if (pathname === t.href || pathname.startsWith(t.href + '/')) {
      if (best === null || t.href.length > best.length) best = t.href
    }
  }
  return best
}
