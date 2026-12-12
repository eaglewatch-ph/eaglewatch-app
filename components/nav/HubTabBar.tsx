'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { hubTabForPath, type HubTab } from '@/lib/nav/hubs'

/** The one tab strip for the admin hubs in lib/nav/hubs.ts. These tabs
 *  NAVIGATE between routes, so it follows the routed-nav convention (a `<nav>`
 *  landmark + `aria-current="page"` on the current tab, not faux `role="tab"`).
 *  `tabs` is already filtered for the viewer on the server (HubTabs); the
 *  active tab comes from the pathname so no page threads it. Renders nothing
 *  on a path that is not one of the tabs' pages (a detail page, a sibling page
 *  that shares the layout). Narrow screens scroll the strip sideways. */
export default function HubTabBar({ label, tabs }: { label: string; tabs: HubTab[] }) {
  const active = hubTabForPath(tabs, usePathname())
  if (!active) return null

  return (
    <div className={cn(WIDE_PAGE, 'pt-4')}>
      <nav aria-label={label} className="border-b border-gray-200">
        <div className="flex items-center gap-0.5 -mb-px overflow-x-auto">
          {tabs.map((t) => {
            const isActive = t.id === active.id
            return (
              <Link
                key={t.id}
                href={t.href}
                aria-current={isActive ? 'page' : undefined}
                className={cn(
                  'inline-flex items-center px-4 py-3 text-sm font-medium border-b-2 transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500',
                  isActive ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300',
                  TAP_MD,
                )}
              >
                {t.label}
              </Link>
            )
          })}
        </div>
      </nav>
    </div>
  )
}
