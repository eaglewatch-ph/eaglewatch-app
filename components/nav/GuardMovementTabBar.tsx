'use client'

import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { LiveCountBadge } from './LiveCountBadge'
import { pathReadsSearch } from '@/lib/movements/filter-chip-registry'

const BASE = '/dashboard/admin/deployment/guard-movement'

const TABS = [
  { label: 'Queue',      path: BASE },
  { label: 'Out Guards', path: `${BASE}/tracker` },
  { label: 'New Guards', path: `${BASE}/new-guards` },
  { label: 'Records',    path: `${BASE}/records` },
  { label: 'Calendar',   path: `${BASE}/calendar` },
  { label: 'Import',     path: `${BASE}/import` },
  { label: 'Borrowed',   path: `${BASE}/borrowed` },
  { label: 'Report',     path: `${BASE}/deployment-report` },
  { label: 'Held movements', path: `${BASE}/held` },
]

export default function GuardMovementTabBar({
  counts,
  showImport = false,
  showHeld = false,
}: {
  counts?: { pendingMovements?: number | null; outGuardsNeedAction?: number | null }
  /** Import is a write-only surface — its page bounces a viewer who can't edit
   *  the deployment section, so the tab is hidden for them rather than leading
   *  to a redirect. Defaults to false so a missing prop fails closed. */
  showImport?: boolean
  /** Held movements is for super admins only (its page sends everyone else back to the queue), so the tab is hidden unless the server says so. Fails closed. */
  showHeld?: boolean
} = {}) {
  const tabs = TABS.filter((t) => (t.path !== `${BASE}/import` || showImport) && (t.path !== `${BASE}/held` || showHeld))
  const pathname = usePathname()
  const params = useSearchParams()
  // Carry the shared filters (detachment + name/code search) across tabs so a
  // filter set on one tab stays applied when the user switches. The visible,
  // clearable state of these lives in <GuardMovementFilterChips> below the bar.
  // The search is carried only to tabs whose page applies it (not Report / Import).
  const det = params.get('det')
  const q = params.get('q')
  function queryFor(tabPath: string): string {
    const carried = new URLSearchParams()
    if (det) carried.set('det', det)
    if (q && pathReadsSearch(tabPath)) carried.set('q', q)
    const carriedStr = carried.toString()
    return carriedStr ? `?${carriedStr}` : ''
  }

  function isActive(path: string): boolean {
    if (path === `${BASE}/tracker`) return pathname.startsWith(`${BASE}/tracker`)
    if (path === `${BASE}/new-guards`) return pathname.startsWith(`${BASE}/new-guards`)
    if (path === `${BASE}/records`) return pathname.startsWith(`${BASE}/records`)
    if (path === `${BASE}/calendar`) return pathname.startsWith(`${BASE}/calendar`)
    if (path === `${BASE}/import`) return pathname.startsWith(`${BASE}/import`)
    if (path === `${BASE}/deployment-report`) return pathname.startsWith(`${BASE}/deployment-report`)
    if (path === `${BASE}/borrowed`) return pathname.startsWith(`${BASE}/borrowed`)
    if (path === `${BASE}/held`) return pathname.startsWith(`${BASE}/held`)
    return pathname.startsWith(BASE)
      && !pathname.startsWith(`${BASE}/tracker`)
      && !pathname.startsWith(`${BASE}/new-guards`)
      && !pathname.startsWith(`${BASE}/records`)
      && !pathname.startsWith(`${BASE}/calendar`)
      && !pathname.startsWith(`${BASE}/import`)
      && !pathname.startsWith(`${BASE}/deployment-report`)
      && !pathname.startsWith(`${BASE}/borrowed`)
      && !pathname.startsWith(`${BASE}/held`)
  }

  return (
    // The bleed matches the page gutter (WIDE_PAGE = px-4 sm:px-6): a flat -mx-6
    // overshot the viewport by 8px at phone width and scrolled the page sideways.
    <div className="border-b border-gray-200 bg-white -mx-4 px-4 sm:-mx-6 sm:px-6 mb-1">
      <div className="flex items-center gap-0.5 -mb-px overflow-x-auto">
        {tabs.map((tab) => {
          const active = isActive(tab.path)
          return (
            <Link
              key={tab.path}
              href={`${tab.path}${queryFor(tab.path)}`}
              className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                active
                  ? 'border-blue-600 text-blue-700'
                  : 'border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300'
              }`}
            >
              <span className="inline-flex items-center gap-1.5">
                {tab.label}
                {tab.path === BASE && (
                  <LiveCountBadge initialCount={counts?.pendingMovements ?? 0} source="pendingMovements" noun="pending" />
                )}
                {tab.path === `${BASE}/tracker` && (
                  <LiveCountBadge initialCount={counts?.outGuardsNeedAction ?? 0} source="outGuardsNeedAction" noun="need action" tone="orange" />
                )}
              </span>
            </Link>
          )
        })}
      </div>
    </div>
  )
}
