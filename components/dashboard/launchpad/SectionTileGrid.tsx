'use client'

import Link from 'next/link'
import { SECTION_TILES } from '@/lib/dashboard/launchpad/items'
import { filterByAccess } from '@/lib/dashboard/launchpad/access'
import type { AdminAccess, LaunchpadCounts } from '@/lib/dashboard/launchpad/types'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

interface Props {
  access: AdminAccess
  counts: LaunchpadCounts
  /** Epoch seconds of the most recent successful counts refresh.
   *  When older than STALE_THRESHOLD_S, the count subtitle is rendered
   *  in a muted color with a ⌚ prefix. */
  countsAt?: number
  // Server-computed "now" (Launchpad seeds it from the server, then ticks it
  // via an interval) — never derive from Date.now() here, or the server HTML
  // and the device clock can disagree and fail hydration.
  nowS: number
}

/** 24h in seconds — staleness threshold for count subtitles. */
const STALE_THRESHOLD_S = 86_400

function formatTileSubtitle(item: typeof SECTION_TILES[number], counts: LaunchpadCounts): string | null {
  if (item.countKey) {
    const n = counts[item.countKey]
    if (n === null || n === undefined) return null
    const label = item.countKey === 'employees' ? 'active'
      : item.countKey === 'detachments' ? 'active'
      : item.countKey === 'saPayroll' ? 'pending'
      : item.countKey === 'allowanceReview' ? 'to review'
      : item.countKey === 'dailyReportsToday' ? 'pending'
      : item.countKey === 'deviationPendingToday' ? 'pending today'
      : item.countKey === 'darTotalToday' ? 'rows today'
      : item.countKey === 'supervisorsActive' ? 'active 7d'
      : item.countKey === 'pendingDmcsThisPeriod' ? 'unsigned'
      : item.countKey === 'pendingPostProposals' ? 'waiting'
      : ''
    return `${n.toLocaleString('en-PH')} ${label}`.trim()
  }
  return item.subtitle ?? null
}

export default function SectionTileGrid({ access, counts, countsAt, nowS }: Props) {
  const visible = filterByAccess(SECTION_TILES, access)

  if (visible.length === 0) {
    return (
      <div className="text-sm text-slate-500 italic px-2 py-3">
        No destinations available for your role. Use the sidebar to navigate, or talk to the Owner to add classifications.
      </div>
    )
  }

  const isStale = countsAt !== undefined && nowS - countsAt > STALE_THRESHOLD_S

  return (
    <div className="grid grid-cols-2 gap-2 md:grid-cols-3 lg:grid-cols-4">
      {visible.map(item => {
        const subtitle = formatTileSubtitle(item, counts)
        // Only count-derived subtitles get the staleness treatment.
        // Static `item.subtitle` text isn't tied to the polling cycle.
        const showStale = isStale && Boolean(item.countKey) && subtitle !== null
        const subtitleClass = showStale
          ? 'line-clamp-1 text-[10px] text-slate-300'
          : 'line-clamp-1 text-[10px] text-slate-500'
        return (
          <Link
            key={item.key}
            href={item.href ?? '#'}
            className={`flex flex-col gap-1 rounded-md border-l-[3px] bg-white px-3 py-3 text-slate-800 transition hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_MD} ${item.borderClass}`}
          >
            <span className="text-lg" aria-hidden>{item.icon}</span>
            <span className="line-clamp-2 text-xs font-medium">{item.label}</span>
            {subtitle && (
              <span
                className={subtitleClass}
                title={showStale ? 'Counts are more than 24 hours old' : undefined}
              >
                {showStale && (
                  <span aria-hidden className="mr-1">⌚</span>
                )}
                {subtitle}
              </span>
            )}
          </Link>
        )
      })}
    </div>
  )
}
