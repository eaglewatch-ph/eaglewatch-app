// components/dashboard/ActionInboxCard.tsx
// Tier 1B "Action Inbox" card on the admin dashboard. Renders unread
// admin_notifications grouped by type. All groups default-COLLAPSED
// (smart-expand-by-recency was CUT per spec Q4). Ack is single-item:
// optimistic remove via useOptimistic, auto-reverts on server error
// because we only commit into `acked` on success.
'use client'
import { useShortcutSection } from '@/components/shortcuts/ShortcutsContext'
import { useSingleKeyShortcutsEnabled } from '@/components/shortcuts/SingleKeyShortcuts'
import { isCharacterKey, shouldIgnoreShortcutKey } from '@/lib/shortcuts/single-key'
import { useEffect, useRef, useState, useTransition, useOptimistic } from 'react'
import { toast } from 'sonner'
import type { InboxItem } from '@/lib/dashboard/actions/inbox'
import {
  acknowledgeNotification,
  acknowledgeNotifications,
  getInboxItems,
  restoreNotifications,
} from '@/lib/dashboard/actions/inbox'
import { createRowGenerations, liveInboxRowDecision, verifyLiveInboxRow } from '@/lib/dashboard/inbox-live'
import { markInboxSeen, setInboxPriorityFilter } from '@/lib/dashboard/user-prefs'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { PhtTime } from '@/components/datetime/PhtTime'
import { inboxItemHref } from '@/lib/dashboard/inbox-href'
import { useDashboardRealtime } from '@/lib/hooks/useDashboardRealtime'
import { InboxAnnouncer, type AnnouncementQueueEntry } from './InboxAnnouncer'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'

type ActionInboxCardProps = {
  /** null = the inbox could not be read (getInboxItems is strict): the card says so instead of looking empty. */
  items: InboxItem[] | null
  newSinceLabel: string | null
  initialPriorityFilter: 'all' | 'critical' | 'high' | 'medium' | 'low'
  /** Optional kinds this admin switched off; null = the switches could not be read (live rows are then verified against the filtered list). */
  hiddenKinds: string[] | null
}

function groupBy<T, K extends string>(items: T[], keyFn: (item: T) => K): Record<K, T[]> {
  const acc = {} as Record<K, T[]>
  for (const item of items) {
    const k = keyFn(item)
    if (!acc[k]) acc[k] = []
    acc[k].push(item)
  }
  return acc
}

const typeLabels: Record<string, string> = {
  dar_shortfall: '⚠️ DAR shortfalls',
  empty_pool:    '📭 Empty flexible pools',
  period_lock:   '🔒 Period-lock attempts',
  cron_alert:    '🔧 Cron alerts',
  other:         '📨 Other notifications',
}

/** The inbox read failed: fixed text (Rule S, never error text) and one "Try again" that re-runs the server render through useSafeRefresh (h34: probe first, so an unreachable server shows the connection toast instead of hard-reloading). Own component so the hook is only needed on this path. */
function InboxUnavailable() {
  const safeRefresh = useSafeRefresh()
  return (
    <div role="status" className="py-6 text-center">
      <p className="text-sm text-gray-500">Inbox unavailable — reload to try again.</p>
      <button
        type="button"
        onClick={() => { addBreadcrumbLazy('action.rejected', 'dashboard:inbox-load'); void safeRefresh() }}
        className={`mt-2 text-[11px] px-2.5 py-1 rounded font-semibold bg-gray-100 text-gray-700 hover:bg-gray-200 transition-colors ${TAP_MD}`}
      >
        Try again
      </button>
    </div>
  )
}

export function ActionInboxCard({ items, newSinceLabel, initialPriorityFilter, hiddenKinds }: ActionInboxCardProps) {
  const [acked, setAcked] = useState<Set<string>>(new Set())
  const [optimisticAcked, addOptimistic] = useOptimistic(
    acked,
    (cur, id: string) => new Set(cur).add(id),
  )
  const [, startTransition] = useTransition()
  // All groups default-collapsed. Smart-expand-by-recency was CUT.
  const [expandedGroups, setExpanded] = useState<Set<string>>(new Set())
  const [liveItems, setLiveItems] = useState<InboxItem[]>(items ?? [])
  // Unknown (read failed) until a refresh brings a real list. While unknown a live INSERT would build a partial list that looks complete, so the
  // realtime branch ignores it (the row shows on the next load).
  const [unavailable, setUnavailable] = useState(items === null)
  if (unavailable && items !== null) {
    // "Try again" refreshed the route and the list arrived: adopt it (derived-state-from-props, set during render)
    setUnavailable(false)
    setLiveItems(items)
  }
  // clock-render-ok: never rendered to DOM — set then `void`'d below (kept for a future realtime-freshness card) — can't cause a hydration mismatch.
  const [asOfMs, setAsOfMs] = useState<number>(Date.now())
  const [pendingAckIds, setPendingAckIds] = useState<Set<string>>(new Set())
  // Mirror of pendingAckIds for use inside the realtime useEffect (deps
  // exclude pendingAckIds to keep handler stable; ref keeps the guard accurate
  // even when a realtime insert and a bulk-ack populate in the same tick).
  const pendingAckIdsRef = useRef(pendingAckIds)
  // Per-row event generations: a slow live-row verification may only admit its row while no newer event (insert, update, this tab's own ack) touched it.
  const [rowGens] = useState(createRowGenerations)
  useEffect(() => { pendingAckIdsRef.current = pendingAckIds }, [pendingAckIds])
  const { latestInboxEvent } = useDashboardRealtime()

  // E4: priority filter chip state
  const [priorityFilter, setPriorityFilter] = useState(initialPriorityFilter)

  // E5: keyboard navigation state
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const itemListRef = useRef<HTMLDivElement | null>(null)

  // E6: confirm dialog for bulk-ack when N>3
  const [confirmDialog, setConfirmDialog] = useState<
    | null
    | { ids: string[]; label: string }
  >(null)
  const confirmDialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(!!confirmDialog, confirmDialogRef)

  // E7: aria-live announcer queue
  const [announceQueue, setAnnounceQueue] = useState<AnnouncementQueueEntry[]>([])

  useEffect(() => {
    if (!latestInboxEvent) return
    const row = latestInboxEvent.row
    const gen = rowGens.bump(row.id)
    if (latestInboxEvent.type === 'insert') {
      if (unavailable) return
      if (pendingAckIdsRef.current.has(row.id)) return
      const admit = () => {
        // Realtime payload is a raw DB row with no derived `href` — compute it
        // here so keyboard Enter navigation works for live-arrived items.
        const enriched: InboxItem = row.href
          ? row
          : { ...row, href: inboxItemHref({ resource_type: row.resource_type, resource_id: row.resource_id }) }
        setLiveItems((prev) => {
          if (prev.some((i) => i.id === enriched.id)) return prev
          return [enriched, ...prev]
        })
        // E7: queue announcement for critical/high arrivals
        if (enriched.priority === 'critical' || enriched.priority === 'high') {
          setAnnounceQueue((q) => [...q, { id: enriched.id, priority: enriched.priority as 'critical' | 'high', title: enriched.title }])
        }
      }
      const decision = liveInboxRowDecision(row, hiddenKinds)
      if (decision === 'hide') return
      if (decision === 'verify') {
        // switches unknown: only a row the DB-filtered list also shows may appear
        void verifyLiveInboxRow(row.id, getInboxItems).then((ok) => {
          // admit only while this verification is still the newest word about the row: a later UPDATE (another admin acknowledged it) or a newer INSERT bumped the generation
          if (ok && rowGens.isCurrent(row.id, gen) && !pendingAckIdsRef.current.has(row.id)) admit()
        })
      } else {
        admit()
      }
    } else if ((row as InboxItem & { status?: string }).status !== 'unread') {
      setLiveItems((prev) => prev.filter((i) => i.id !== row.id))
    }
    setAsOfMs(Date.now())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [latestInboxEvent?.seq])

  // E7: drain the announce queue 1600ms after the last addition
  useEffect(() => {
    if (announceQueue.length === 0) return
    const t = setTimeout(() => setAnnounceQueue([]), 1600)
    return () => clearTimeout(t)
  }, [announceQueue])

  // Update inbox_last_seen_at after mount. We do this client-side rather than
  // fire-and-forget in the Server Component so the request reliably completes
  // (Server Component promises that aren't awaited can be dropped under load).
  // Once the page has finished streaming in: a Server Action dispatched
  // earlier duplicates its still-unrevealed parts (lib/ui/stream-settled.ts).
  // Not while the list is unavailable: nothing was shown, so nothing was seen (runs again once a retry brings the list).
  useEffect(() => {
    if (unavailable) return
    whenStreamSettled().then(() => markInboxSeen()).catch((err) => {
      console.error('[ActionInboxCard] markInboxSeen failed:', err)
    })
  }, [unavailable])

  // E4: apply priority filter + acked filter
  const visible = liveItems
    .filter((i) => !optimisticAcked.has(i.id))
    .filter((i) => priorityFilter === 'all' || i.priority === priorityFilter)
  const groups = groupBy(visible, (i) => (i.type in typeLabels ? i.type : 'other'))

  // E4: filter chip handler
  function onSelectFilter(f: typeof priorityFilter) {
    setPriorityFilter(f)
    // fire-and-forget; persistence is best-effort
    setInboxPriorityFilter(f).catch((err) => console.error('[inbox] setInboxPriorityFilter failed', err))
  }

  function toggleGroup(type: string) {
    const next = new Set(expandedGroups)
    if (next.has(type)) next.delete(type)
    else next.add(type)
    setExpanded(next)
  }

  function ack(id: string) {
    rowGens.bump(id)
    setPendingAckIds((prev) => new Set(prev).add(id))
    startTransition(async () => {
      addOptimistic(id)
      try {
        const result = await acknowledgeNotification(id)
        if ('ok' in result) {
          setAcked((prev) => new Set(prev).add(id))
        }
        // On error: useOptimistic auto-reverts because we never commit into
        // `acked`. No toast in Phase 1; the item simply reappears on next render.
      } finally {
        setPendingAckIds((prev) => {
          const next = new Set(prev)
          next.delete(id)
          return next
        })
      }
    })
  }

  // E5: keyboard navigation helpers
  function moveFocus(delta: 1 | -1) {
    if (visible.length === 0) return
    const i = focusedId ? visible.findIndex((it) => it.id === focusedId) : -1
    const next = ((i < 0 ? 0 : i + delta) + visible.length) % visible.length
    setFocusedId(visible[next].id)
  }

  useShortcutSection({
    title: 'Action inbox (click the card first)',
    items: [
      { keys: ['j', 'k', '↓', '↑'], label: 'Next / previous item' },
      { keys: ['Enter'], label: 'Open the highlighted item' },
      { keys: ['a'], label: 'Acknowledge the highlighted item' },
    ],
  })

  const singleKey = useSingleKeyShortcutsEnabled()

  function onKeyDown(e: React.KeyboardEvent) {
    // Modal is open → all inbox shortcuts disabled so j/k/a don't fire in the
    // background while the user is confirming a bulk-ack.
    if (confirmDialog) return
    // Chords (Ctrl+A …) and keys typed into a field are not inbox shortcuts. The
    // menu / modal / already-handled checks stay off: this listener sits on the
    // card itself, which is where focus has to be for any of these keys to arrive.
    if (shouldIgnoreShortcutKey(e, { ignoreMenus: false, ignoreModals: false, ignoreDefaultPrevented: false })) return
    // j, k and a are character keys; ↓ ↑ Enter are not and keep working.
    if (!singleKey && isCharacterKey(e.key)) return
    if (e.key === 'ArrowDown' || e.key === 'j') { e.preventDefault(); moveFocus(1) }
    else if (e.key === 'ArrowUp' || e.key === 'k') { e.preventDefault(); moveFocus(-1) }
    else if (e.key === 'Enter' && focusedId) {
      const item = visible.find((i) => i.id === focusedId)
      if (item) { window.location.href = item.href }
    }
    else if (e.key === 'a' && focusedId) {
      const item = visible.find((i) => i.id === focusedId)
      if (item) { ack(item.id) }   // reuses existing single-ack handler
    }
  }

  // E6: confirm dialog — Escape closes (matching FlagWithReasonDialog pattern)
  useEffect(() => {
    if (!confirmDialog) return
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setConfirmDialog(null)
    }
    document.addEventListener('keydown', onEsc)
    return () => document.removeEventListener('keydown', onEsc)
  }, [confirmDialog])

  // E6: bulk-ack functions
  async function performBulkAck(ids: string[]) {
    if (ids.length === 0) return
    for (const id of ids) rowGens.bump(id)
    setPendingAckIds((prev) => {
      const next = new Set(prev)
      for (const id of ids) next.add(id)
      return next
    })
    startTransition(async () => {
      for (const id of ids) addOptimistic(id)
      try {
        const result = await acknowledgeNotifications(ids)
        if ('ok' in result) {
          setAcked((prev) => {
            const next = new Set(prev)
            for (const id of ids) next.add(id)
            return next
          })
          toast.success(`${ids.length} cleared`, {
            action: {
              label: 'Undo',
              onClick: async () => {
                const r = await restoreNotifications(ids)
                if ('ok' in r) {
                  setAcked((prev) => {
                    const next = new Set(prev)
                    for (const id of ids) next.delete(id)
                    return next
                  })
                } else {
                  toast.error(`Couldn't undo: ${r.error}`)
                }
              },
            },
            duration: 6000,
          })
        } else {
          toast.error(`Couldn't clear — items restored`)
        }
      } finally {
        // Always clear the race-guard. Without finally, a thrown promise from
        // acknowledgeNotifications would strand the ids in pendingAckIdsRef
        // for the session and silently drop future realtime inserts for them.
        setPendingAckIds((prev) => {
          const next = new Set(prev)
          for (const id of ids) next.delete(id)
          return next
        })
      }
    })
  }

  function requestBulkAck(ids: string[], label: string) {
    if (ids.length <= 3) {
      void performBulkAck(ids)
    } else {
      setConfirmDialog({ ids, label })
    }
  }

  function clearAllVisible() {
    requestBulkAck(visible.map((i) => i.id), `Clear ${visible.length} notifications?`)
  }

  function ackGroup(groupItems: InboxItem[]) {
    requestBulkAck(groupItems.map((i) => i.id), `Ack ${groupItems.length} in this group?`)
  }

  // suppress unused-var warning for asOfMs (used by realtime freshness in a
  // future card integration; kept here for structural completeness)
  void asOfMs

  return (
    <div
      ref={itemListRef}
      className="bg-white border border-gray-200 rounded-lg p-3.5"
      tabIndex={0}
      role="region"
      aria-label="Action Inbox"
      onKeyDown={onKeyDown}
    >
      {/* E7: aria-live announcer */}
      <InboxAnnouncer queue={announceQueue} />

      <div className="flex items-center justify-between mb-2.5 gap-2 flex-wrap">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="text-sm font-semibold text-gray-900">
            <span aria-hidden="true">📥 </span>Action Inbox
          </span>
          {newSinceLabel && (
            <span className="text-[11px] bg-amber-100 text-amber-800 px-2 py-0.5 rounded-full font-semibold">
              {newSinceLabel}
            </span>
          )}
          {!unavailable && <span className="text-[11px] text-gray-500">{visible.length} unread</span>}
        </div>
        {!unavailable && visible.length > 0 && (
          <button
            type="button"
            onClick={clearAllVisible}
            aria-label={`Clear all ${visible.length} visible notifications`}
            className={`text-[11px] px-2.5 py-1 rounded font-semibold bg-gray-100 text-gray-700 hover:bg-gray-200 transition-colors ${TAP_MD}`}
          >
            Clear all
          </button>
        )}
      </div>

      {unavailable ? <InboxUnavailable /> : (<>
      {/* E4: priority filter chips */}
      <div className="flex gap-1 mb-2" role="group" aria-label="Priority filter">
        {(['all','critical','high','medium','low'] as const).map((f) => (
          <button
            key={f}
            type="button"
            onClick={() => onSelectFilter(f)}
            aria-pressed={priorityFilter === f}
            className={`text-[10px] px-2 py-0.5 rounded-full border transition-colors ${TAP_MD}
              ${priorityFilter === f
                ? 'bg-blue-600 border-blue-600 text-white'
                : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-50'}`}
          >
            {f === 'all' ? 'All' : f[0].toUpperCase() + f.slice(1)}
          </button>
        ))}
      </div>

      {visible.length === 0 ? (
        <p className="text-sm text-gray-500 py-6 text-center">
          🎉 Inbox zero! No outstanding admin notifications.
        </p>
      ) : (
        Object.entries(groups).map(([type, groupItems]) => {
          const expanded = expandedGroups.has(type)
          return (
            <div key={type} className="border-t border-gray-100 first:border-t-0 py-2">
              <div className="w-full flex items-center justify-between text-xs font-semibold text-gray-700">
                <button
                  type="button"
                  onClick={() => toggleGroup(type)}
                  aria-expanded={expanded}
                  aria-controls={`inbox-group-${type}`}
                  className={`flex items-center gap-1 flex-1 text-left ${TAP_MD}`}
                >
                  <span>
                    {typeLabels[type]}{' '}
                    <span className="ml-1 bg-amber-100 text-amber-800 px-1.5 rounded-full text-[10px]">
                      {groupItems.length}
                    </span>
                  </span>
                  <span aria-hidden="true" className="text-gray-300 ml-1">
                    {expanded ? '▾' : '▸'}
                  </span>
                </button>
                {/* E6: per-group Ack N button */}
                <button
                  type="button"
                  onClick={() => ackGroup(groupItems)}
                  className={`text-[10px] text-blue-700 hover:text-blue-900 ml-2 ${TAP_MD}`}
                >
                  Ack {groupItems.length}
                </button>
              </div>
              {expanded && (
                <ul id={`inbox-group-${type}`} className="mt-1.5 space-y-1">
                  {groupItems.map((it) => (
                    <li
                      key={it.id}
                      className={`flex items-start gap-2 px-1 py-1 rounded text-xs hover:bg-gray-50 ${TAP_MD} ${
                        focusedId === it.id ? 'ring-2 ring-blue-500 ring-offset-1' : ''
                      }`}
                      onClick={() => setFocusedId(it.id)}
                    >
                      <span
                        aria-hidden="true"
                        className={`w-1.5 h-1.5 rounded-full mt-1.5 shrink-0 ${
                          it.priority === 'critical' ? 'bg-red-600' : 'bg-amber-500'
                        }`}
                      />
                      <div className="flex-1 min-w-0">
                        <div className="text-gray-900 font-medium truncate">{it.title}</div>
                        <div className="text-gray-400 text-[10px]">
                          <PhtTime value={it.created_at} />
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => ack(it.id)}
                        aria-label={`Clear: ${it.title}`}
                        className={`text-[10px] bg-blue-50 text-blue-700 px-2 py-0.5 rounded hover:bg-blue-100 ${TAP_MD}`}
                      >
                        Clear
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )
        })
      )}
      </>)}

      {/* E6: confirm modal for bulk-ack when N>3 */}
      {confirmDialog && (
        <div
          // tap-ok: full-screen backdrop — click-anywhere-to-close, not a discrete tap target
          ref={confirmDialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="bulk-ack-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30"
          onClick={(e) => { if (e.target === e.currentTarget) setConfirmDialog(null) }}
        >
          <div className="bg-white rounded-lg shadow-lg p-4 max-w-sm w-full mx-4">
            <h3 id="bulk-ack-title" className="text-sm font-semibold mb-2">{confirmDialog.label}</h3>
            <p className="text-xs text-gray-600 mb-4">You can undo immediately after.</p>
            <div className="flex gap-2 justify-end">
              <button
                type="button"
                autoFocus
                onClick={() => setConfirmDialog(null)}
                className={`text-xs px-3 py-1.5 rounded bg-gray-100 text-gray-700 hover:bg-gray-200 ${TAP_MD}`}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={async () => {
                  const { ids } = confirmDialog
                  setConfirmDialog(null)
                  await performBulkAck(ids)
                }}
                className={`text-xs px-3 py-1.5 rounded bg-blue-600 text-white hover:bg-blue-700 ${TAP_MD}`}
              >
                Confirm
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
