'use client'

import { Suspense } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { NavBadge } from './NavBadge'
import { reportToolsTabForPath, type ReportToolsTab } from '@/lib/nav/report-tools'

/** Tab strip for the Report Tools hub (see lib/nav/report-tools.ts). `tabs` is
 *  already filtered for the viewer server-side; the active tab comes from the
 *  pathname so no page has to thread it. */
export default function ReportToolsTabBar({ tabs }: { tabs: ReportToolsTab[] }) {
  const active = reportToolsTabForPath(usePathname())

  return (
    <nav aria-label="Report Tools" className="border-b border-gray-200">
      <div className="flex items-center gap-0.5 -mb-px overflow-x-auto">
        {tabs.map((t) => {
          const isActive = t.id === active
          return (
            <Link
              key={t.id}
              href={t.href}
              aria-current={isActive ? 'page' : undefined}
              className={cn(
                `px-4 py-3 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                  isActive ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300'
                }`,
                'inline-flex items-center',
                TAP_MD,
              )}
            >
              {t.label}
              {t.badge && (
                <span className="ml-1.5 inline-flex align-middle">
                  <Suspense fallback={null}>
                    <NavBadge source={t.badge} noun="likely duplicate sound-offs" />
                  </Suspense>
                </span>
              )}
            </Link>
          )
        })}
      </div>
    </nav>
  )
}
