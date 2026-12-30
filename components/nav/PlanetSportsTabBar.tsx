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
  { label: 'Dashboard',         href: '/dashboard/reports/securityassistant/planet-sports/dashboard' },
  { label: 'Territories',       href: '/dashboard/reports/securityassistant/planet-sports/territories', title: "Who covers which Planet Sports stores, with each SA's territory on a map" },
  { label: 'Manpower',          href: '/dashboard/reports/securityassistant/planet-sports/manpower' },
  { label: 'Sound-off',         href: '/dashboard/reports/securityassistant/planet-sports/soundoff' },
  { label: 'DMC',               href: '/dashboard/reports/securityassistant/planet-sports/dtr' },
  // Cross-link to the Planet Sports Inspection tab of Sound-off & Inspection (#1292).
  { label: 'Inspection',        href: INSPECTION_LIST_PATH.planet_sports },
  { label: 'UIR',               href: '/dashboard/reports/securityassistant/planet-sports/uir' },
  { label: 'Non-Compliance',    href: '/dashboard/reports/securityassistant/planet-sports/noncompliance' },
  { label: '7th-Day Duty',      href: '/dashboard/reports/securityassistant/planet-sports/seven-day-duty', title: 'Justify and approve 7th-day duty', sevenDayBadge: true },
  { label: 'Manhour Deviation', href: '/dashboard/reports/securityassistant/planet-sports/manhour-deviation' },
]

export default function PlanetSportsTabBar() {
  const pathname = usePathname()
  const activeHref = activeTabHref(pathname, TABS.map((t) => t.href))
  const stripRef = useActiveTabInView(activeHref)

  return (
    <div ref={stripRef} className="relative border-b border-gray-200 bg-white px-4 md:px-6 overflow-x-auto">
      <nav aria-label="Planet Sports sections" className="flex items-center gap-0.5 -mb-px">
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
                  <LiveCountBadge initialCount={null} source="sevenDayPending" client="planet-sports" noun="to do" fetchOnMount />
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
