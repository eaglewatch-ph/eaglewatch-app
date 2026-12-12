// components/dashboard/launchpad/RecentsPanel.tsx
'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { getRecents } from '@/lib/dashboard/launchpad/recents-tracker'
import { formatPhtRelative } from '@/lib/datetime/pht'
import type { RecentEntry } from '@/lib/dashboard/launchpad/types'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const ROUTE_BUILDERS: Record<RecentEntry['type'], (id: string) => string> = {
  detachment: id => `/dashboard/admin/clients/detachments/${id}`,
  guard_request: id => `/dashboard/admin/deployment/guard-request/${id}`,
  employee: id => `/dashboard/admin/human-resources/employees/${id}`,
}

const TYPE_LABELS: Record<RecentEntry['type'], string> = {
  detachment: 'Detachment',
  guard_request: 'Guard Request',
  employee: 'Employee',
}

export default function RecentsPanel() {
  const [recents, setRecents] = useState<RecentEntry[]>([])
  const [showAll, setShowAll] = useState(false)
  // Set in the SAME effect tick as `recents` (React batches both updates into
  // one re-render), so by the time `visible.map` below reads `now` it is
  // never null. An event-handler / post-mount Date.now() read, not a
  // render-time one — formatPhtRelative's `nowSec` is required.
  const [now, setNow] = useState<number | null>(null)

  useEffect(() => {
    setRecents(getRecents())
    setNow(Date.now())
  }, [])

  if (recents.length === 0) {
    return (
      <div className="text-xs text-slate-400 italic px-2 py-3">
        No recently visited entities. Open a detachment, guard request, or employee to start populating this.
      </div>
    )
  }

  // Internal LRU is capped at 20 (MAX_STORED in recents-tracker), so "Show
  // more" can safely reveal the full set.
  const visibleCount = showAll ? 20 : 5
  const visible = recents.slice(0, visibleCount)
  const canShowMore = !showAll && recents.length > 5

  return (
    <div className="flex flex-col gap-1.5">
      {visible.map(r => (
        <Link
          key={`${r.type}-${r.id}`}
          href={ROUTE_BUILDERS[r.type](r.id)}
          className={cn('flex items-center justify-between gap-2 rounded-md bg-white px-3 py-2 text-xs text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500', TAP_MD)}
        >
          <span className="flex items-center gap-2 truncate">
            <span aria-hidden>◷</span>
            <span className="text-slate-500">{TYPE_LABELS[r.type]} ·</span>
            <span className="truncate font-medium">{r.label}</span>
          </span>
          <span className="text-[10px] text-slate-400 whitespace-nowrap">{formatPhtRelative(r.ts, now == null ? r.ts : Math.floor(now / 1000))}</span>
        </Link>
      ))}
      {canShowMore && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className={cn('text-[11px] text-blue-600 hover:underline px-3 py-1 self-start', TAP_MD)}
        >
          Show more ({recents.length - 5} more)
        </button>
      )}
    </div>
  )
}
