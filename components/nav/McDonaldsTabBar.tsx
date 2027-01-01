'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { activeTabHref } from '@/lib/nav/active-tab'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import TabPendingIndicator from './TabPendingIndicator'
import { LiveCountBadge } from './LiveCountBadge'
import { useActiveTabInView } from './useActiveTabInView'
import { INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'

const TABS: { label: string; href: string; title?: string; sevenDayBadge?: boolean }[] = [
  { label: 'Dashboard',         href: '/dashboard/reports/securityassistant/mcdonalds/dashboard' },
  { label: 'Territories',       href: '/dashboard/reports/securityassistant/mcdonalds/territories', title: "Who covers which McDonald's stores, with each SA's territory on a map" },
  { label: 'Manpower',          href: '/dashboard/reports/securityassistant/mcdonalds/manpower' },
  { label: 'Sound-off',         href: '/dashboard/reports/securityassistant/mcdonalds/soundoff' },
  { label: 'DMC',               href: '/dashboard/reports/securityassistant/mcdonalds/dtr' },
  { label: 'DTR',               href: '/dashboard/reports/securityassistant/mcdonalds/daily-time-record', title: "Check the guards' hours per half month" },
  // The inspection list lives under Sound-off & Inspection since #1292; this tab
  // keeps it where SAs look for it (a cross-link, like UIR).
  { label: 'Inspection',        href: INSPECTION_LIST_PATH.mcdo },
  { label: 'UIR',               href: '/dashboard/reports/securityassistant/uir' },
  { label: 'Non-Compliance',    href: '/dashboard/reports/securityassistant/mcdonalds/noncompliance' },
  { label: '7th-Day Duty',      href: '/dashboard/reports/securityassistant/mcdonalds/seven-day-duty', title: 'Justify and approve 7th-day duty', sevenDayBadge: true },
  { label: 'Manhour Deviation', href: '/dashboard/reports/securityassistant/mcdonalds/manhour-deviation' },
  { label: 'GADC Exams',        href: '/dashboard/reports/securityassistant/mcdonalds/exam-summary', title: 'GADC quarterly exam scores beside the guard’s EWI App exam results' },
  { label: 'ROG Chart',         href: '/dashboard/reports/securityassistant/mcdonalds/stores', title: 'Restaurant Operations Group — store directory with PC & RGM contacts' },
]

export default function McDonaldsTabBar() {
  const pathname = usePathname()
  const activeHref = activeTabHref(pathname, TABS.map((t) => t.href))
  const stripRef = useActiveTabInView(activeHref)

  return (
    <div ref={stripRef} className="relative border-b border-gray-200 bg-white px-4 md:px-6 overflow-x-auto">
      <nav aria-label="McDonald's sections" className="flex items-center gap-0.5 -mb-px">
        {TABS.map((tab) => {
          const active = tab.href === activeHref
          return (
            <Link
              key={tab.href}
              href={tab.href}
              title={tab.title}
              aria-current={active ? 'page' : undefined}
              className={`inline-flex items-center px-4 py-3 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${TAP_ALWAYS} ${
                active
                  ? 'border-blue-600 text-blue-700'
                  : 'border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300'
              }`}
            >
              {tab.label}
              {tab.sevenDayBadge && (
                <span className="ml-2 inline-flex">
                  <LiveCountBadge initialCount={null} source="sevenDayPending" client="mcdonalds" noun="to do" fetchOnMount />
                </span>
              )}
              <TabPendingIndicator />
            </Link>
          )
        })}
      </nav>
    </div>
  )
}
