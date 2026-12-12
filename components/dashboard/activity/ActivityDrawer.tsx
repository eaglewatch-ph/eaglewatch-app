'use client'

// components/dashboard/activity/ActivityDrawer.tsx
// Recent Activity drawer body. Lazy-loads the RBAC-filtered stream on open
// (refetching only when stale or when realtime events arrived), highlights
// events newer than the viewer's last visit, supports tab filtering and
// load-more. Radix Sheet supplies overlay, Escape, focus trap + restore.

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { RefreshCw } from 'lucide-react'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet'
import {
  ACTIVITY_TABS,
  ACTIVITY_PAGE_SIZE,
  ACTIVITY_DRAWER_INITIAL,
} from '@/lib/dashboard/activity/types'
import { shouldRefetchOnOpen, isNewSince } from '@/lib/dashboard/activity/drawer-helpers'
import { formatPhtRelative } from '@/lib/datetime/pht'
import { loadRecentActivity, loadMoreActivity } from '@/app/dashboard/admin/activity/actions'
import { cn } from '@/lib/utils'
import { ActivityEventItem } from './ActivityEventItem'
import { ActivityTabRow } from './ActivityTabRow'
import type { ActivityEvent } from '@/lib/dashboard/activity/types'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { actionFailureText } from '@/lib/ui/failure-text'

type Props = {
  open: boolean
  onOpenChange: (v: boolean) => void
  /** Realtime badge count at open time — forces a refetch when > 0. */
  newCount: number
  /** Reset the badge once the drawer has shown fresh data. */
  onSeen: () => void
  /** Namespaces the last-seen stamp so shared machines don't cross-talk. */
  userId: string
  /** Where focus goes on close (LazyDialog's opener; the host has no Radix trigger). */
  onCloseAutoFocus?: (e: Event) => void
}

export function ActivityDrawer({ open, onOpenChange, newCount, onSeen, userId, onCloseAutoFocus }: Props) {
  const lastSeenKey = userId ? `ew-activity-last-seen:${userId}` : 'ew-activity-last-seen'
  const [events, setEvents] = useState<ActivityEvent[]>([])
  const [asOfMs, setAsOfMs] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<string>('all')
  const [hasMore, setHasMore] = useState(false)
  const [lastSeen, setLastSeen] = useState<string | null>(null)
  const lastFetchedMsRef = useRef<number | null>(null)

  async function fetchFresh() {
    setLoading(true)
    setError(null)
    try {
      const res = await loadRecentActivity()
      if (res.error) {
        setError(res.error)
        return
      }
      setEvents(res.events)
      setAsOfMs(res.asOfMs)
      setHasMore(res.events.length >= ACTIVITY_DRAWER_INITIAL)
      lastFetchedMsRef.current = Date.now()
    } catch (err) {
      setError(actionFailureText(err, 'Could not load activity.'))
    } finally {
      setLoading(false)
    }
  }

  // Open-side-effects live in an effect on the `open` PROP — not in the
  // Sheet's onOpenChange. Radix only fires onOpenChange for interactions
  // inside the Sheet (Escape / overlay); the host opens the drawer by
  // setting `open` directly, which never goes through that callback.
  const newCountRef = useRef(newCount)
  newCountRef.current = newCount
  useEffect(() => {
    if (!open) return
    // Capture last-seen BEFORE bumping it so highlights reflect the
    // previous visit, then stamp this visit.
    let prev: string | null = null
    try {
      prev = localStorage.getItem(lastSeenKey)
      localStorage.setItem(lastSeenKey, new Date().toISOString())
    } catch {
      // Private mode / storage denied — highlights just stay off.
    }
    setLastSeen(prev)
    if (shouldRefetchOnOpen(lastFetchedMsRef.current, Date.now(), newCountRef.current)) {
      void fetchFresh()
    }
    onSeen()
    // Deliberately keyed on the open transition only — newCount is read
    // via ref so a badge tick while open doesn't re-trigger a fetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  async function handleLoadMore() {
    if (loadingMore || events.length === 0) return
    setLoadingMore(true)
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
        return [...prev, ...more.filter((e) => !seen.has(e.id))]
      })
      if (more.length < ACTIVITY_PAGE_SIZE) setHasMore(false)
    } catch (err) {
      // Server-action throw (network, runtime) — keep the list, surface
      // an inline message; the button itself is the retry affordance.
      setMoreError(actionFailureText(err, 'Could not load more — try again.'))
    } finally {
      setLoadingMore(false)
    }
  }

  const activeTabDef = ACTIVITY_TABS.find((t) => t.key === activeTab) ?? ACTIVITY_TABS[0]
  const filtered = events.filter(
    (e) => activeTabDef.types.length === 0 || activeTabDef.types.includes(e.type),
  )

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full sm:max-w-md flex flex-col gap-0 p-0" onCloseAutoFocus={onCloseAutoFocus}>
        <SheetHeader className="border-b border-gray-100 px-4 py-3 space-y-1">
          <div className="flex items-center justify-between gap-2 pr-8">
            <SheetTitle className="text-base">Recent activity</SheetTitle>
            <div className="flex items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={() => void fetchFresh()}
                disabled={loading}
                aria-label="Refresh activity"
                className={cn(
                  TAP_ICON_MD,
                  'inline-flex items-center justify-center text-gray-400 hover:text-gray-600 disabled:opacity-50 transition-colors',
                )}
              >
                <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} aria-hidden />
              </button>
              <Link
                href="/dashboard/admin/activity"
                onClick={() => onOpenChange(false)}
                className={cn(
                  'inline-flex items-center md:inline text-xs font-medium text-blue-600 hover:text-blue-700 whitespace-nowrap',
                  TAP_MD,
                )}
              >
                View all →
              </Link>
            </div>
          </div>
          <SheetDescription className="text-xs">
            {asOfMs
              ? // lastFetchedMsRef is set in the same fetchFresh() call that sets
                // asOfMs (an event-handler Date.now() read, not a render-time one)
                // — asOfMs is only ever truthy once it's been set too, so the
                // fallback here never actually reads the clock at render.
                `As of ${formatPhtRelative(Math.floor(asOfMs / 1000), Math.floor((lastFetchedMsRef.current ?? asOfMs) / 1000))}`
              : 'What just happened across the operation.'}
          </SheetDescription>
        </SheetHeader>

        <ActivityTabRow
          idPrefix="drawer-activity"
          active={activeTab}
          onChange={setActiveTab}
          className="flex gap-1 overflow-x-auto px-4 py-2 border-b border-gray-100"
        />

        {/* Event list */}
        <div
          role="tabpanel"
          id="drawer-activity-tabpanel"
          aria-labelledby={`drawer-activity-tab-${activeTab}`}
          className="flex-1 overflow-y-auto"
        >
          {loading && events.length === 0 ? (
            <div className="animate-pulse space-y-3 p-4">
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="h-9 bg-gray-100 rounded" />
              ))}
            </div>
          ) : error ? (
            <div className="py-10 px-4 text-center">
              <p className="text-sm text-gray-500">{error}</p>
              <button
                type="button"
                onClick={() => void fetchFresh()}
                className={cn('mt-2 text-sm font-medium text-blue-600 hover:text-blue-700', TAP_MD)}
              >
                Retry
              </button>
            </div>
          ) : filtered.length === 0 ? (
            <p className="py-10 text-center text-sm text-gray-400">
              No recent activity{activeTab === 'all' ? '' : ' in this category'}.
            </p>
          ) : (
            <>
              <ul className="divide-y divide-gray-100">
                {filtered.map((event) => {
                  const isNew = isNewSince(event.occurredAt, lastSeen)
                  return (
                    <li
                      key={event.id}
                      className={`px-4 py-2.5 transition-colors ${isNew ? 'bg-blue-50/50' : 'hover:bg-gray-50'}`}
                    >
                      <ActivityEventItem
                        event={event}
                        variant="page"
                        isNew={isNew}
                        onNavigate={() => onOpenChange(false)}
                        // Rendered only after the client-side fetch resolves
                        // (post-mount) — not part of the SSR/hydration pass,
                        // so reading the clock here is safe.
                        nowSec={Math.floor(Date.now() / 1000)}
                      />
                    </li>
                  )
                })}
              </ul>
              {hasMore && (
                <div className="flex flex-col items-center gap-1 py-3">
                  {moreError && <p className="text-xs text-rose-600">{moreError}</p>}
                  <button
                    type="button"
                    onClick={() => void handleLoadMore()}
                    disabled={loadingMore}
                    className={cn(
                      'px-4 py-1.5 rounded border border-gray-300 text-xs text-gray-700 bg-white hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors',
                      TAP_MD,
                    )}
                  >
                    {loadingMore ? 'Loading…' : 'Load more'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}
