'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { UIR_SECTIONS, UIR_STATS_PATH, type UirSectionDef } from '@/lib/uir/sections'

// The queue is the section root, so it is the one tab that must match EXACTLY —
// `startsWith(href + '/')` would light it up on every sub-page below it.
type Tab = { label: string; href: string; exact?: boolean }

function tabsFor(section: UirSectionDef, clientId: string | null): Tab[] {
  return [
    { label: 'Queue',      href: section.basePath, exact: true },
    { label: 'Approved',   href: `${section.basePath}/approved` },
    { label: 'Compliance', href: `${section.basePath}/compliance` },
    // Statistics is one cross-client explorer rather than a per-client copy;
    // the link preselects this section's client in its own Client filter.
    {
      label: 'Statistics',
      href: clientId
        ? `${UIR_STATS_PATH}?client=${encodeURIComponent(clientId)}`
        : UIR_STATS_PATH,
    },
  ]
}

export default function UirTabBar({
  isAdmin = false,
  section = UIR_SECTIONS.mcdonalds,
  clientId = null,
}: {
  isAdmin?: boolean
  section?: UirSectionDef
  /** Resolved `clients.id` for `section`, used to preselect the Statistics
   *  page's Client filter. Server pages pass it from the scope they resolved. */
  clientId?: string | null
}) {
  const pathname = usePathname()
  const tabs = tabsFor(section, clientId)

  return (
    <div className="border-b border-gray-200 bg-white px-4 md:px-6">
      <div className="flex items-center gap-0.5 -mb-px overflow-x-auto">
        {tabs.map((tab) => {
          // Compare against the path only — the Statistics tab carries a query
          // string, which `pathname` never includes.
          const path = tab.href.split('?')[0]
          const active = tab.exact ? pathname === path : pathname === path || pathname.startsWith(path + '/')
          return (
            <Link
              key={tab.href}
              href={tab.href}
              className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                active
                  ? 'border-blue-600 text-blue-700'
                  : 'border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300'
              }`}
            >
              {tab.label}
            </Link>
          )
        })}
        {isAdmin && (
          <Link
            href="/dashboard/admin/reports/share-links?tab=uir"
            className="ml-auto px-4 py-3 text-sm font-medium text-gray-500 hover:text-blue-700 whitespace-nowrap"
          >
            Share Links →
          </Link>
        )}
      </div>
    </div>
  )
}
