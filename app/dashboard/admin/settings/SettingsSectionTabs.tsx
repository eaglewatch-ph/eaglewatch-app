'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { SETTINGS_TABS, activeSettingsTabHref } from '@/lib/admin/settings-tabs'
import { TAB_STRIP, tabItemClass } from './tab-styles'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/**
 * Shared "App Settings" header + tab strip rendered at the top of each of the
 * four settings pages (General / Notification Settings / Audit Log / Cron
 * Health). These tabs NAVIGATE between routes, so we follow the app's routed-
 * nav convention (NavItem-style: a `<nav>` landmark + `aria-current="page"`,
 * not faux `role="tab"` which implies an in-page tabpanel). Visual styling
 * mirrors the SettingsForm tablist underline. The Audit Log tab is hidden
 * unless `isSuperAdmin` (its page also notFound()s non-super-admins); the
 * Email Activity tab (superAdminOrDeptMgr flag) is hidden unless
 * `isSuperAdmin` or `isDepartmentManager`.
 */
export default function SettingsSectionTabs({ isSuperAdmin, isDepartmentManager = false }: { isSuperAdmin: boolean; isDepartmentManager?: boolean }) {
  const pathname = usePathname()
  const active = activeSettingsTabHref(pathname)
  const tabs = SETTINGS_TABS.filter((t) =>
    (!t.superAdminOnly || isSuperAdmin) &&
    (!t.superAdminOrDeptMgr || isSuperAdmin || isDepartmentManager)
  )

  return (
    <div className="mb-6">
      <h1 className="text-xl font-bold text-gray-900 mb-3">App Settings</h1>
      <nav aria-label="App Settings sections" className={TAB_STRIP}>
        {tabs.map((t) => {
          const isActive = active === t.href
          return (
            <Link
              key={t.href}
              href={t.href}
              aria-current={isActive ? 'page' : undefined}
              className={cn(TAP_MD, 'inline-flex items-center', tabItemClass(isActive))}
            >
              {t.label}
            </Link>
          )
        })}
      </nav>
    </div>
  )
}
