'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import type { AwolTabCounts } from '@/lib/awol/tab-counts'

const BASE = '/dashboard/admin/deployment/awol-notices'

/** `countKey` marks the two tabs that carry a backlog badge. */
const TABS: { label: string; href: string; countKey?: keyof AwolTabCounts }[] = [
  { label: 'Review',       href: BASE,                countKey: 'review' },
  { label: 'Active',       href: `${BASE}/active`,   countKey: 'active' },
  { label: 'Addresses',    href: `${BASE}/addresses` },
  { label: 'Weekly Batch', href: `${BASE}/batch` },
  { label: 'Resolved',     href: `${BASE}/resolved` },
  { label: 'Settings',     href: `${BASE}/settings` },
]

export default function AwolNoticesTabBar({ counts }: { counts?: AwolTabCounts }) {
  const pathname = usePathname()

  function isActive(href: string): boolean {
    if (href === BASE) {
      return (
        pathname === BASE ||
        (pathname.startsWith(BASE) &&
          !pathname.startsWith(`${BASE}/active`) &&
          !pathname.startsWith(`${BASE}/addresses`) &&
          !pathname.startsWith(`${BASE}/batch`) &&
          !pathname.startsWith(`${BASE}/resolved`) &&
          !pathname.startsWith(`${BASE}/settings`))
      )
    }
    return pathname.startsWith(href)
  }

  return (
    <div className="border-b border-gray-200 bg-white px-4 md:px-6">
      <div className="flex items-center gap-0.5 -mb-px overflow-x-auto">
        {TABS.map((tab) => {
          const active = isActive(tab.href)
          const n = tab.countKey ? counts?.[tab.countKey] : undefined
          return (
            <Link
              key={tab.href}
              href={tab.href}
              className={`inline-flex items-center gap-1.5 px-4 py-3 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${TAP_ALWAYS} ${
                active
                  ? 'border-blue-600 text-blue-700'
                  : 'border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300'
              }`}
            >
              {tab.label}
              {/* No badge when the count is null (the query failed) or zero —
                  a '0' chip is visual noise, and a wrong '0' over a full queue
                  would be worse than no number. */}
              {n !== null && n !== undefined && n > 0 && (
                <span
                  aria-label={`${n} ${tab.label.toLowerCase()}`}
                  className={`rounded-full px-1.5 py-0.5 text-[11px] font-semibold tabular-nums ${
                    active ? 'bg-blue-100 text-blue-700' : 'bg-gray-100 text-gray-600'
                  }`}
                >
                  {n}
                </span>
              )}
            </Link>
          )
        })}
      </div>
    </div>
  )
}
