'use client'
// app/dashboard/admin/activity/ActivityFeed.tsx
// Full-page activity feed: tabs, load-more pagination, and CSV export.

import { useState } from 'react'
import { ACTIVITY_TABS, ACTIVITY_PAGE_SIZE } from '@/lib/dashboard/activity/types'
import { ActivityEventItem } from '@/components/dashboard/activity/ActivityEventItem'
import { ActivityTabRow } from '@/components/dashboard/activity/ActivityTabRow'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { loadMoreActivity } from './actions'
import type { ActivityEvent } from '@/lib/dashboard/activity/types'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useToday } from '@/lib/datetime/today-context'
import { actionFailureText } from '@/lib/ui/failure-text'

const columns: ColumnDef<ActivityEvent>[] = [
  { label: 'When', field: 'occurredAt' },
  { label: 'Type', field: 'type' },
  { label: 'Who', field: 'actorName' },
  { label: 'What', field: 'title' },
  { label: 'Where', field: (r) => r.subtitle ?? '' },
]

type Props = {
  initial: ActivityEvent[]
  // Server-computed — never derive from Date.now() here, or the server HTML
  // and the device clock can disagree and fail hydration.
  nowSec: number
}

export function ActivityFeed({ initial, nowSec }: Props) {
  // Server-computed PHT day (the export filename is built at render time).
  const today = useToday()
  const [events, setEvents] = useState<ActivityEvent[]>(initial)
  const [activeTab, setActiveTab] = useState<string>('all')
  const [loading, setLoading] = useState(false)
  const [moreError, setMoreError] = useState<string | null>(null)
  const [hasMore, setHasMore] = useState(initial.length >= ACTIVITY_PAGE_SIZE)

  const activeTabDef = ACTIVITY_TABS.find((t) => t.key === activeTab) ?? ACTIVITY_TABS[0]
  const filtered = events.filter((e) =>
    activeTabDef.types.length === 0 || activeTabDef.types.includes(e.type),
  )

  async function handleLoadMore() {
    if (loading || events.length === 0) return
    setLoading(true)
    setMoreError(null)
    try {
      const cursor = events[events.length - 1].occurredAt
      const more = await loadMoreActivity(cursor)
      if (more.length === 0) {
        setHasMore(false)
        return
      }
      setEvents((prev) => {
        const seen = new Set(prev.map((e) => e.id))
        const deduped = more.filter((e) => !seen.has(e.id))
        return [...prev, ...deduped]
      })
      if (more.length < ACTIVITY_PAGE_SIZE) {
        setHasMore(false)
      }
    } catch (err) {
      // Server-action throw (network, runtime) — keep the list, surface
      // an inline message; the button itself is the retry affordance.
      setMoreError(actionFailureText(err, 'Could not load more — try again.'))
    } finally {
      setLoading(false)
    }
  }

  const filename = `activity-${today}.csv`

  return (
    <div className="flex flex-col gap-4">
      {/* Tab row + export */}
      <div className="flex items-center justify-between gap-2">
        <ActivityTabRow idPrefix="activity" active={activeTab} onChange={setActiveTab} size="md" />
        <div className="shrink-0">
          <ListExportMenu label="Activity Stream" csv={{ filename, rows: filtered, columns }} />
        </div>
      </div>

      {/* Event list */}
      <div
        role="tabpanel"
        id="activity-tabpanel"
        aria-labelledby={`activity-tab-${activeTab}`}
        className="rounded-lg border border-gray-200 bg-white"
      >
        {filtered.length === 0 ? (
          <p className="py-10 text-center text-sm text-gray-400">No activity in this category.</p>
        ) : (
          <ul className="divide-y divide-gray-100">
            {filtered.map((event) => (
              <li key={event.id} className="px-4 py-3 hover:bg-gray-50 transition-colors">
                <ActivityEventItem event={event} variant="page" nowSec={nowSec} />
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Load more */}
      {hasMore && (
        <div className="flex flex-col items-center gap-1">
          {moreError && <p className="text-xs text-rose-600">{moreError}</p>}
          <button
            type="button"
            onClick={handleLoadMore}
            disabled={loading}
            className={cn(TAP_MD, 'px-4 py-2 rounded border border-gray-300 text-sm text-gray-700 bg-white hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors')}
          >
            {loading ? 'Loading…' : 'Load more'}
          </button>
        </div>
      )}
    </div>
  )
}
