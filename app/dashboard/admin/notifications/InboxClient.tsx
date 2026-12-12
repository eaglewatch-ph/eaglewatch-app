'use client'

import { useRouter, useSearchParams, usePathname } from 'next/navigation'
import { useEffect, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import { SeverityTag } from '@/components/notifications/SeverityTag'
import { NotificationFactsStrip } from '@/components/notifications/NotificationFactsStrip'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import { SwipeActionsRow, SwipeRowProvider } from '@/components/admin/queue-page/SwipeActionsRow'
import type { SwipeAction } from '@/components/admin/queue-page/types'
import { markReadUnified, markUnreadUnified } from '@/lib/notifications/unified-read-actions'
import { unacknowledgeNotification } from '@/lib/notifications/inbox-read-actions'
import { acknowledgeNotifications } from './actions'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { SourceBadge } from '@/components/notifications/SourceBadge'
import { ExpandableBody } from '@/components/notifications/ExpandableBody'
import { DigestBody } from '@/components/notifications/DigestBody'
import { isDigestKind, digestNoun } from '@/lib/notifications/parse-digest'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

export type InboxRow = {
  id: string
  source: 'admin' | 'personal' | 'supervisor'
  type: string
  label: string
  severity: string
  topic: string
  title: string
  body: string
  payload: Record<string, any> | null
  created_at: string
  detachment_id: string | null
  resource_type: string | null
  resource_id: string | null
  status: 'unread' | 'acknowledged' | null
  pending: boolean
  action_required: boolean
  read_by_me: boolean
  archived: boolean
  acknowledged_at: string | null
  acknowledged_by_name: string | null
  href: string | null
  actions: { label: string; href: string }[]
}

export default function InboxClient({
  rows,
  tab,
  page,
  perPage,
  total,
  prevHref,
  nextHref,
}: {
  rows: InboxRow[]
  tab: 'action' | 'all' | 'archived'
  page: number
  perPage: number
  total: number
  prevHref: string | null
  nextHref: string | null
}) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const pathname = usePathname()
  const sp = useSearchParams()
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // Ids of a bulk write that went through but whose refresh has not been issued yet. Another action's refresh can supersede afterBulk's (it cancels
  // the armed retry, so onRefreshed never runs): fresh rows then drop these and any id that no longer exists from the selection.
  const landedIds = useRef<Set<string>>(new Set())
  useEffect(() => {
    const gone = landedIds.current
    landedIds.current = new Set()
    const present = new Set(rows.map((r) => r.id))
    setSelected((prev) => {
      let changed = false
      const next = new Set<string>()
      for (const id of prev) { if (present.has(id) && !gone.has(id)) next.add(id); else changed = true }
      return changed ? next : prev
    })
  }, [rows])
  const [isPending, startTransition] = useTransition()

  const allIds = rows.map((r) => r.id)
  const allSelected = allIds.length > 0 && allIds.every((id) => selected.has(id))
  const someSelected = selected.size > 0

  function toggleAll() {
    if (allSelected) {
      setSelected(new Set())
    } else {
      setSelected(new Set(allIds))
    }
  }

  function toggleRow(id: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function clearSelection() {
    setSelected(new Set())
  }

  function makePerPageUrl(value: number): string {
    const params = new URLSearchParams(sp?.toString() ?? '')
    params.set('per_page', String(value))
    params.set('page', '1')
    return `${pathname}?${params.toString()}`
  }

  function handlePerPageChange(value: number) {
    router.push(makePerPageUrl(value), { scroll: false })
  }

  // Awaited inside the caller's transition: the selection bar (shown only while rows are selected) stays mounted — with its buttons locked and the
  // toast's Retry — through the probe; the submitted rows leave the selection when the refresh is issued (rows picked meanwhile stay selected).
  async function afterBulk(submitted: string[]) {
    for (const id of submitted) landedIds.current.add(id)
    await safeRefresh({
      startTransition,
      onRefreshed: () => setSelected((prev) => { const next = new Set(prev); for (const id of submitted) next.delete(id); return next }),
    })
  }

  // A REJECTED write (network drop, deploy) may have landed: fixed sentence (never the caught text), breadcrumb, one probed repaint (h34).
  // Runs inside the caller's transition (awaited), so the controls stay locked until the refresh is decided.
  async function guarded(crumb: string, verb: string, run: () => Promise<void>) {
    try {
      await run()
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', `admin-inbox:${crumb}`)
      toast.error(actionFailureText(e, maybeDoneText(verb, 'saved')))
      if (!isSignedOutRejection(e)) await safeRefresh()
    }
  }

  function selItems(): { source: 'admin' | 'personal' | 'supervisor'; id: string }[] {
    return [...selected].map(id => { const r = rows.find(x => x.id === id); return r ? { source: r.source, id } : null }).filter(Boolean) as any
  }

  async function handleMarkRead() {
    if (!selected.size) return
    await guarded('mark-read', 'Mark read', async () => {
      const submitted = [...selected]
      await markReadUnified(selItems(), { revalidate: false })
      noteServerReached() // the repaint below covers an owed refresh
      await afterBulk(submitted)
    })
  }

  async function handleMarkUnread() {
    if (!selected.size) return
    await guarded('mark-unread', 'Mark unread', async () => {
      const submitted = [...selected]
      await markUnreadUnified(selItems())
      noteServerReached()
      await afterBulk(submitted)
    })
  }

  async function handleAcknowledge() {
    if (!selected.size) return
    const adminIds = [...selected].filter(id => rows.find(r => r.id === id)?.source === 'admin')
    if (!adminIds.length) { toast('Acknowledge applies to Admin notifications only'); return }
    await guarded('acknowledge', 'Acknowledge', async () => {
      const submitted = [...selected]
      await acknowledgeNotifications(adminIds)
      noteServerReached()
      if (adminIds.length < selected.size) toast(`Acknowledged ${adminIds.length} of ${selected.size} (others n/a)`)
      await afterBulk(submitted)
    })
  }

  async function handleUnacknowledge() {
    const ackedIds = [...selected].filter(id => { const r = rows.find(x => x.id === id); return r?.source === 'admin' && r?.status === 'acknowledged' })
    if (!ackedIds.length) { toast('Nothing to un-acknowledge in selection'); return }
    await guarded('unacknowledge', 'Un-acknowledge', async () => {
      const submitted = [...selected]
      for (const id of ackedIds) await unacknowledgeNotification(id)
      noteServerReached()
      await afterBulk(submitted)
    })
  }

  async function handleRowAcknowledge(id: string) {
    startTransition(async () => {
      await guarded('acknowledge-row', 'Acknowledge', async () => {
        await acknowledgeNotifications([id])
        noteServerReached()
        await safeRefresh({ startTransition }) // awaited: the controls stay locked until the refreshed rows land
      })
    })
  }

  async function handleRowUnacknowledge(id: string) {
    startTransition(async () => {
      await guarded('unacknowledge-row', 'Un-acknowledge', async () => {
        await unacknowledgeNotification(id)
        noteServerReached()
        await safeRefresh({ startTransition })
      })
    })
  }

  const severityBorderClass: Record<string, string> = {
    critical: 'border-l-rose-500',
    high: 'border-l-amber-500',
    medium: 'border-l-sky-500',
    low: 'border-l-zinc-300 dark:border-l-zinc-600',
  }

  const emptyMessages: Record<string, string> = {
    action: 'Nothing needs you right now',
    all: 'No notifications',
    archived: 'Nothing archived',
  }

  return (
    <div>
      {/* Bulk action bar */}
      {someSelected && (
        <div className="flex items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 mb-3 shadow-md sticky top-2 z-10 flex-wrap">
          {/* ✕ close */}
          <button
            type="button"
            onClick={clearSelection}
            aria-label="Clear selection"
            className={cn(TAP_ICON_MD, 'flex items-center justify-center w-5 h-5 border border-border rounded text-muted-foreground hover:bg-accent text-xs')}
          >
            ✕
          </button>
          <span className="text-[12.5px] font-bold">{selected.size} selected</span>
          <div className="w-px h-5 bg-border" />
          <button
            type="button"
            disabled={isPending}
            onClick={() => startTransition(handleMarkRead)}
            className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-semibold hover:bg-accent disabled:opacity-50')}
          >
            Mark read
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={() => startTransition(handleMarkUnread)}
            className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-semibold hover:bg-accent disabled:opacity-50')}
          >
            Mark unread
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={() => startTransition(handleAcknowledge)}
            className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-lg border-transparent bg-emerald-600 text-white px-2.5 py-1.5 text-xs font-bold hover:bg-emerald-700 disabled:opacity-50')}
          >
            ✓ Acknowledge
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={() => startTransition(handleUnacknowledge)}
            className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-lg border border-rose-400/40 text-rose-600 dark:text-rose-400 bg-card px-2.5 py-1.5 text-xs font-semibold hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-50')}
          >
            Un-acknowledge
          </button>
        </div>
      )}

      {/* Row list */}
      {rows.length === 0 ? (
        <div className="py-20 text-center text-muted-foreground text-sm">
          {tab === 'action' ? 'Nothing needs you right now 🎉' : emptyMessages[tab]}
        </div>
      ) : (
        <>
          {/* Select-all header */}
          <div className="flex items-center gap-2 px-1 mb-2">
            <button
              type="button"
              role="checkbox"
              aria-checked={allSelected}
              onClick={toggleAll}
              className={cn(TAP_ICON_MD, [
                'flex-none flex items-center justify-center w-4 h-4 rounded border-[1.5px] transition-colors',
                allSelected ? 'bg-sky-500 border-sky-500 text-white' : 'border-input bg-card hover:border-sky-400',
              ].join(' '))}
              aria-label={allSelected ? 'Deselect all on this page' : 'Select all on this page'}
            >
              {allSelected && (
                <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round">
                  <path d="M1.5 5.5l2.5 2.5 4.5-5" />
                </svg>
              )}
            </button>
            <span className="text-[11px] text-muted-foreground font-medium">
              {someSelected ? `${selected.size} selected` : `Select all ${rows.length}`}
            </span>
          </div>
        <SwipeRowProvider>
          <ul className="space-y-2" role="list">
            {rows.map((row, rowIndex) => {
              const isSelected = selected.has(row.id)
              const borderColor = severityBorderClass[row.severity] ?? 'border-l-zinc-300 dark:border-l-zinc-600'
              const isArchived = row.archived
              const isUnread = !row.read_by_me && row.status === 'unread'

              return (
                <li
                  key={row.id}
                  className={[
                    'flex gap-3 items-start rounded-xl border border-border border-l-4 p-3',
                    borderColor,
                    isArchived ? 'bg-muted/50 opacity-90' : 'bg-card',
                    isSelected ? 'outline outline-2 outline-sky-400/50 -outline-offset-1' : '',
                  ].join(' ')}
                >
                  {/* Checkbox */}
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={isSelected}
                    onClick={() => toggleRow(row.id)}
                    className={cn(TAP_ICON_MD, [
                      'mt-0.5 flex-none flex items-center justify-center w-4 h-4 rounded border-[1.5px] transition-colors',
                      isSelected
                        ? 'bg-sky-500 border-sky-500 text-white'
                        : 'border-input bg-card hover:border-sky-400',
                    ].join(' '))}
                    aria-label={`Select notification: ${row.title}`}
                  >
                    {isSelected && (
                      <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round">
                        <path d="M1.5 5.5l2.5 2.5 4.5-5" />
                      </svg>
                    )}
                  </button>

                  {/* Body */}
                  <SwipeActionsRow
                    rowId={row.id}
                    isFirst={rowIndex === 0}
                    actions={
                      isUnread
                        ? ([{ id: 'read', label: 'Mark read', tone: 'neutral' }] as SwipeAction[])
                        : []
                    }
                    onAction={() => {
                      startTransition(async () => {
                        await guarded('mark-read-swipe', 'Mark read', async () => {
                          await markReadUnified([{ source: row.source, id: row.id }], { revalidate: false })
                          noteServerReached()
                          await safeRefresh({ startTransition })
                        })
                      })
                    }}
                  >
                    <div className="flex-1 min-w-0">
                      {/* Meta row */}
                      <div className="flex items-center gap-2 flex-wrap mb-1">
                        <SourceBadge source={row.source === 'personal' ? 'me' : row.source === 'supervisor' ? 'supervisor' : 'admin'} />
                        <SeverityTag severity={row.severity} />
                        <span className="text-[11px] text-muted-foreground font-medium uppercase tracking-wide">{row.topic}</span>
                        {row.label && row.label !== row.topic && (
                          <span className="text-[11px] text-muted-foreground">{row.label}</span>
                        )}
                        {isUnread && (
                          <span className="inline-block w-2 h-2 rounded-full bg-sky-500 ml-1" aria-label="Unread" />
                        )}
                      </div>

                      {/* Title */}
                      <div className={['font-bold text-[14px] tracking-tight leading-snug', isArchived ? 'line-through decoration-border text-muted-foreground' : ''].join(' ')}>
                        {row.href ? (
                          <Link href={row.href} className={cn(TAP_MD, 'inline-flex items-center md:inline hover:underline')}>
                            {row.title}
                          </Link>
                        ) : (
                          row.title
                        )}
                      </div>

                      {/* Body text — grouped digests get a structured card
                          (DigestBody parses the "— Group —" + line + "…and N
                          more" shape shared by every digest builder);
                          everything else clamps. */}
                      {row.body && (
                        isDigestKind(row.type)
                          ? <DigestBody body={row.body} noun={digestNoun(row.type)} />
                          : <ExpandableBody text={row.body} className="text-[12.5px] text-muted-foreground mt-0.5 leading-snug" />
                      )}

                      {/* Facts strip */}
                      <NotificationFactsStrip facts={row.payload?.facts} />

                      {/* Acknowledged line */}
                      {row.status === 'acknowledged' && (
                        <div className="flex items-center gap-2 mt-2 flex-wrap">
                          <span className="text-[11.5px] text-emerald-600 dark:text-emerald-400 font-semibold flex items-center gap-1">
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                              <path d="M20 6L9 17l-5-5" />
                            </svg>
                            Acknowledged{row.acknowledged_by_name ? ` by ${row.acknowledged_by_name}` : ''}
                            {row.acknowledged_at ? ` · ${formatPhtDateTime(row.acknowledged_at, 'monthDay', { fallback: '' })}` : ''}
                          </span>
                          <button
                            type="button"
                            disabled={isPending}
                            onClick={() => handleRowUnacknowledge(row.id)}
                            className={cn(TAP_MD, 'text-[11px] font-semibold text-muted-foreground underline hover:text-foreground disabled:opacity-50')}
                          >
                            Un-acknowledge
                          </button>
                        </div>
                      )}
                    </div>
                  </SwipeActionsRow>

                  {/* Right side: time + action */}
                  <div className="flex flex-col items-end gap-2 shrink-0 ml-1">
                    <PhtDateTime value={row.created_at} preset="monthDay" fallback="" title className="text-[11px] text-muted-foreground whitespace-nowrap" />

                    {row.source === 'admin' && row.action_required && row.pending ? (
                      <button
                        type="button"
                        disabled={isPending}
                        onClick={() => handleRowAcknowledge(row.id)}
                        className={cn(TAP_MD, 'inline-flex items-center gap-1 text-[11.5px] font-bold rounded-lg bg-emerald-600 text-white px-2.5 py-1 hover:bg-emerald-700 disabled:opacity-50 whitespace-nowrap')}
                      >
                        ✓ Acknowledge
                      </button>
                    ) : row.href ? (
                      <Link
                        href={row.href}
                        className={cn(TAP_MD, 'inline-flex items-center gap-1 text-[11.5px] font-semibold rounded-lg border border-sky-400/40 bg-sky-50 dark:bg-sky-950/30 text-sky-700 dark:text-sky-400 px-2.5 py-1 hover:bg-sky-100 dark:hover:bg-sky-900/40 whitespace-nowrap')}
                      >
                        Open →
                      </Link>
                    ) : null}
                    {row.actions.map((a) => (
                      <Link
                        key={a.label}
                        href={a.href}
                        className={cn(TAP_MD, 'inline-flex items-center gap-1 text-[11.5px] font-semibold rounded-lg border border-amber-400/50 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-400 px-2.5 py-1 hover:bg-amber-100 dark:hover:bg-amber-900/40 whitespace-nowrap')}
                      >
                        {a.label} →
                      </Link>
                    ))}
                  </div>
                </li>
              )
            })}
          </ul>
        </SwipeRowProvider>
        </>
      )}

      {/* Pagination */}
      <div className="mt-4">
        <PaginationFooter
          page={page}
          perPage={perPage}
          total={total}
          prevHref={prevHref ?? undefined}
          nextHref={nextHref ?? undefined}
          onPerPageChange={handlePerPageChange}
        />
      </div>
    </div>
  )
}
