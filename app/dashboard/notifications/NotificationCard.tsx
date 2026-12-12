// app/dashboard/notifications/NotificationCard.tsx
//
// One row in the inbox. Renders per-kind copy + a "View" link to either
// the admin queue (if recipient is an admin) or the supervisor portal.
//
// Why a client component:
//   - vote_needed cards have Agree/Disagree buttons that fire server
//     actions. We need useState + onClick handlers.
//   - All cards also fire `markRead` on click for fire-and-forget
//     read-receipt — done in a transition so the click feels instant.
//
// Defensive: notif.guard_requests can be null (the related request was
// hard-deleted; ON DELETE CASCADE on related_request_id keeps the
// notifications row alive but null-ed). All renders fall back to the
// kind label when joins are missing.

'use client'

import Link from 'next/link'
import { useState, useTransition } from 'react'
import { markRead, markManyRead } from './actions'
import { voteOnRequest } from '@/lib/guard-requests/actions'
import CoguardsModal from '@/components/guard-requests/forms/shared/CoguardsModal'
import type { NotificationKind, RequestType } from '@/lib/guard-requests/types'
import { renderPersonalNotif, personalNotifHref } from '@/lib/notifications/render-personal'
import { ExpandableBody } from '@/components/notifications/ExpandableBody'
import { SwipeActionsRow } from '@/components/admin/queue-page/SwipeActionsRow'
import type { SwipeAction } from '@/components/admin/queue-page/types'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

type GuardRequestJoin = {
  id: string
  request_type: RequestType
  subject_guard_id: string
  start_date: string
  end_date: string | null
  employees?: { full_name: string | null } | null
} | null

export type NotificationRow = {
  id: string
  recipient_id: string
  kind: NotificationKind
  related_request_id: string | null
  related_movement_id: string | null
  related_guard_id: string | null
  payload: Record<string, unknown> | null
  read_at: string | null
  created_at: string
  guard_requests: GuardRequestJoin
  related_guard: { full_name: string | null } | null
}

function CardCopy({ notif }: { notif: NotificationRow }) {
  const { title, body } = renderPersonalNotif(notif.kind, notif.payload, {
    guardRequest: notif.guard_requests
      ? { request_type: notif.guard_requests.request_type, start_date: notif.guard_requests.start_date, end_date: notif.guard_requests.end_date, subjectGuardName: notif.guard_requests.employees?.full_name ?? null }
      : null,
    relatedGuardName: notif.related_guard?.full_name ?? null,
  })
  return (<>
    <p className="font-medium text-slate-900">{title}</p>
    {body && <ExpandableBody text={body} className="text-sm text-slate-600" />}
  </>)
}

function VoteButtons({ requestId }: { requestId: string }) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [submitted, setSubmitted] = useState<'agree' | 'disagree' | null>(null)

  const cast = (vote: 'agree' | 'disagree') => {
    setError(null)
    startTransition(async () => {
      const res = await voteOnRequest({ request_id: requestId, vote })
      if (res.ok) setSubmitted(vote)
      else setError(res.error)
    })
  }

  if (submitted) {
    return (
      <p className="text-xs text-slate-500 mt-2">
        You {submitted === 'agree' ? 'agreed' : 'disagreed'}.
      </p>
    )
  }

  return (
    <div className="flex gap-2 mt-2">
      <button
        type="button"
        onClick={() => cast('agree')}
        disabled={pending}
        className={`px-3 py-1.5 rounded-md bg-emerald-600 text-white text-xs font-medium hover:bg-emerald-700 disabled:opacity-50 ${TAP_ALWAYS}`}
      >
        Agree
      </button>
      <button
        type="button"
        onClick={() => cast('disagree')}
        disabled={pending}
        className={`px-3 py-1.5 rounded-md bg-white border border-slate-300 text-slate-700 text-xs font-medium hover:bg-slate-50 disabled:opacity-50 ${TAP_ALWAYS}`}
      >
        Disagree
      </button>
      {error && <span className="text-xs text-red-600 self-center">{error}</span>}
    </div>
  )
}

// Per-kind digest title. Pluralised "(N)" appended at the call site so the
// label stays readable in both solo and digest renders.
const DIGEST_TITLE: Partial<Record<NotificationKind, string>> = {
  vote_needed:          'requests need your vote',
  request_new_in_queue: 'new requests in the queue',
  request_resubmitted:  'flagged requests resubmitted',
}

function digestGuardName(notif: NotificationRow): string {
  return notif.guard_requests?.employees?.full_name ?? 'a guard'
}

// One-line "Juan, Maria, +3 more" summary for a digest card. Caps the
// inline name list at 3 (matches typical mobile width) and indicates
// remaining count via "+N more". De-dupes names so a single guard with
// two requests doesn't appear twice.
function digestSubtitle(rows: NotificationRow[]): string {
  const seen = new Set<string>()
  const names: string[] = []
  for (const r of rows) {
    const n = digestGuardName(r)
    if (seen.has(n)) continue
    seen.add(n)
    names.push(n)
  }
  if (names.length <= 3) return names.join(', ')
  return `${names.slice(0, 3).join(', ')}, +${names.length - 3} more`
}

export default function NotificationCard({
  notif,
  siblings = [],
  isAdmin,
  isSupervisor = false,
  isFirst,
}: {
  notif: NotificationRow
  /** Other notifications of the same kind+day to fold into this card. */
  siblings?: NotificationRow[]
  isAdmin: boolean
  isSupervisor?: boolean
  /** True for the very first card in the inbox — drives the one-time swipe
   *  peek hint. Non-admin users only meet swipe here (queues are admin-only),
   *  so the hint must be reachable on this page too. */
  isFirst?: boolean
}) {
  const isDigest = siblings.length > 0
  const allRows = isDigest ? [notif, ...siblings] : [notif]
  const initialUnreadCount = allRows.filter((r) => r.read_at === null).length

  const [unreadCount, setUnreadCount] = useState(initialUnreadCount)
  const [expanded, setExpanded] = useState(false)
  const [votesOpen, setVotesOpen] = useState(false)
  // Captured at click time (not read during render) — CoguardsModal's votes
  // list only ever paints post-mount, but this keeps relativeTime a pure,
  // prop-driven function rather than reading Date.now() internally.
  const [votesOpenNowMs, setVotesOpenNowMs] = useState(0)
  const [locallyRead, setLocallyRead] = useState(false)
  const [, startTransition] = useTransition()
  const requestId = notif.related_request_id
  const unread = unreadCount > 0
  const isUnread = !notif.read_at && !locallyRead

  function markReadNow() {
    if (!isUnread) return
    setLocallyRead(true)
    startTransition(async () => {
      await markRead(notif.id)
    })
  }

  // Where View takes us. Admins see the admin queue detail page; everyone
  // else goes to their supervisor portal entry (or roster fallback if
  // there's no related request). DAR kinds link into payload-supplied URLs.
  // Movement-scoped notifications deep-link to the movement detail page.
  const viewHref = personalNotifHref(notif.kind, notif.payload, notif.related_movement_id, requestId, isAdmin, isSupervisor)

  // Solo card mark-as-read.
  const onClickSolo = () => {
    if (!unread) return
    setUnreadCount(0)
    void markRead(notif.id).catch(() => setUnreadCount(initialUnreadCount))
  }

  // Digest card click: expands AND batch-marks all siblings read.
  const onClickDigest = () => {
    setExpanded((prev) => !prev)
    if (!unread) return
    const unreadIds = allRows.filter((r) => r.read_at === null).map((r) => r.id)
    setUnreadCount(0)
    void markManyRead(unreadIds).catch(() => setUnreadCount(initialUnreadCount))
  }

  // Digest renderer — collapsed by default, expandable to show each row.
  if (isDigest) {
    const titleSuffix = DIGEST_TITLE[notif.kind] ?? 'notifications'
    return (
      <div
        className={`relative rounded-lg border p-3 transition-colors cursor-pointer ${TAP_ALWAYS} ${
          unread ? 'bg-blue-50/60 border-blue-200' : 'bg-white border-slate-200'
        }`}
        onClick={onClickDigest}
      >
        {unread && (
          <span
            aria-hidden
            className="absolute top-3 right-3 w-2 h-2 rounded-full bg-blue-600"
          />
        )}
        <p className="font-medium text-slate-900">
          {allRows.length} {titleSuffix}
        </p>
        <p className="text-sm text-slate-600">{digestSubtitle(allRows)}</p>
        <div className="flex items-center justify-between mt-2">
          <span className="text-xs text-slate-400">
            {new Date(notif.created_at).toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' })}
          </span>
          <span className="text-xs font-medium text-blue-700">
            {expanded ? 'Hide' : 'Show all'} →
          </span>
        </div>
        {expanded && (
          <div
            className="mt-3 pt-3 border-t border-slate-200 space-y-2"
            onClick={(e) => e.stopPropagation()}
          >
            {allRows.map((r) => (
              <NotificationCard
                key={r.id}
                notif={r}
                isAdmin={isAdmin}
                isSupervisor={isSupervisor}
              />
            ))}
          </div>
        )}
      </div>
    )
  }

  const swipeActs: SwipeAction[] = isUnread
    ? [{ id: 'read', label: 'Mark read', tone: 'neutral' }]
    : []

  return (
    <SwipeActionsRow rowId={notif.id} actions={swipeActs} isFirst={isFirst} onAction={() => markReadNow()}>
      <div
        className={`relative rounded-lg border p-3 transition-colors ${TAP_ALWAYS} ${
          isUnread ? 'bg-blue-50/60 border-blue-200' : 'bg-white border-slate-200'
        }`}
        onClick={onClickSolo}
      >
        {isUnread && (
          <span
            aria-hidden
            className="absolute top-3 right-3 w-2 h-2 rounded-full bg-blue-600"
          />
        )}
        <CardCopy notif={notif} />
        {notif.kind === 'vote_needed' && requestId && (
          <>
            <VoteButtons requestId={requestId} />
            <button
              type="button"
              onClick={(e) => {
                // Click on the link mustn't bubble to the card's
                // mark-as-read handler — that fires fine on the card itself.
                e.stopPropagation()
                setVotesOpenNowMs(Date.now())
                setVotesOpen(true)
              }}
              className={`mt-2 text-xs font-medium text-blue-700 hover:underline ${TAP_ALWAYS}`}
            >
              View all votes →
            </button>
            <CoguardsModal
              requestId={requestId}
              open={votesOpen}
              onClose={() => setVotesOpen(false)}
              nowMs={votesOpenNowMs}
            />
          </>
        )}
        <div className="flex items-center justify-between mt-2">
          <span className="text-xs text-slate-400">
            {new Date(notif.created_at).toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' })}
          </span>
          {viewHref && (
            <Link
              href={viewHref}
              className={`inline-flex items-center text-xs font-medium text-blue-700 hover:underline ${TAP_ALWAYS}`}
            >
              View →
            </Link>
          )}
        </div>
      </div>
    </SwipeActionsRow>
  )
}
