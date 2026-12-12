'use client'

// app/dashboard/admin/deployment/guard-request/GuardRequestExpandedPanel.tsx
//
// Inline-expansion panel for a Guard Request row. Renders only the fields
// that are NOT already visible in the row above (mobile card or desktop
// table row) — so Request type, Guard, Detachment, and Dates are
// intentionally omitted. Drops straight in via the QueuePageShell
// `expandedContent` hook.
//
// Deeper interactions (decision-support, comment thread, materialised
// movement preview, attachments inline) live on the full detail page at
// /dashboard/admin/deployment/guard-request/[id].

import Link from 'next/link'
import { ArrowUpRight, Paperclip } from 'lucide-react'
import { RolePill } from '@/components/movements/RolePill'
import type { GuardRequestQueueRow } from './guard-request-config'
import { REQUEST_ALLOWED_TRANSITIONS } from './guard-request-config'
import { useRequestStatusDispatch, type RequestTransitionTarget as Target } from '@/lib/guard-requests/use-request-status-dispatch'
import { requestTransitionLabel } from '@/lib/guard-requests/row-actions-items'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

type Props = {
  row: GuardRequestQueueRow
  /** False for a supervisor-portal viewer (Task 6/9's RequestsRecordsTable) —
   *  hides the admin-only "Open full detail page" link, the attachments link
   *  (also an admin-route deep link), and the RequestStatusActions transition
   *  block entirely. Default true preserves today's admin queue behavior. */
  viewerIsAdmin?: boolean
  /** Base path for the "Open guard profile" link — role-adaptive so a
   *  supervisor's link lands on a portal-accessible profile route instead of
   *  the admin-gated one. Default is the admin employees route (today's
   *  behavior). */
  guardProfileBase?: string
  /** Deployment-section edit right (classification axis), computed server-side
   *  and threaded in by GuardRequestClient. Defaults to false so a missing
   *  prop fails closed — the "Change status" block is dropped and the panel
   *  stays a pure read surface (links + metadata). */
  canEdit?: boolean
}

/** Inline status-change widget for the GR View / expansion panel. Mirrors
 *  the GM version: legal-transition buttons that dispatch the per-row
 *  action and refresh the router on success. */
function RequestStatusActions({ row }: { row: GuardRequestQueueRow }) {
  const { busy, dispatch, storeClosedDialog } = useRequestStatusDispatch({ id: row.id, status: row.status, approval_snapshot: row.approval_snapshot })

  const targets = (REQUEST_ALLOWED_TRANSITIONS[row.status] ?? []) as readonly Target[]
  if (targets.length === 0) return null

  const TONE: Record<Target, string> = {
    approved:  'bg-emerald-600 hover:bg-emerald-700 text-white',
    flagged:   'bg-amber-600 hover:bg-amber-700 text-white',
    pending:   'bg-blue-600 hover:bg-blue-700 text-white',
    cancelled: 'bg-gray-200 hover:bg-gray-300 text-gray-800',
  }
  return (
    <div className="border-t border-gray-200 pt-3">
      <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 mb-2">Change status</p>
      <div className="flex flex-wrap gap-2">
        {targets.map((t) => (
          <button
            key={t}
            type="button"
            disabled={busy}
            onClick={() => dispatch(t)}
            className={cn(TAP_MD, 'text-sm px-3 py-1.5 rounded-md font-medium disabled:opacity-50', TONE[t])}
          >
            {requestTransitionLabel(t, row.status)}
          </button>
        ))}
      </div>
      {storeClosedDialog}
    </div>
  )
}

export default function GuardRequestExpandedPanel({
  row,
  viewerIsAdmin = true,
  guardProfileBase = '/dashboard/admin/human-resources/employees',
  canEdit = false,
}: Props) {
  const detailHref = `/dashboard/admin/deployment/guard-request/${row.id}`
  const wasEdited = !!(row.updated_at && row.updated_at !== row.filed_at)

  return (
    <div className="grid md:grid-cols-3 gap-4 p-4 bg-gray-50 border-t border-gray-200">
      {/* ── Left + center: metadata (spans 2 of 3 cols on desktop) ─────────── */}
      <dl className="md:col-span-2 text-sm space-y-3">
        {/* Reason (supervisor's filing reason — full text) */}
        <div>
          <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Reason</dt>
          <dd className="mt-1">
            {row.reason && row.reason.trim()
              ? <p className="whitespace-pre-wrap break-words text-gray-900">{row.reason}</p>
              : <em className="text-gray-400">—</em>}
          </dd>
        </div>

        {/* Admin remarks (reviewer's note) */}
        <div>
          <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Admin remarks</dt>
          <dd className="mt-1">
            {row.admin_note && row.admin_note.trim()
              ? <p className="whitespace-pre-wrap break-words text-gray-900">{row.admin_note}</p>
              : <em className="text-gray-400">—</em>}
          </dd>
        </div>

        {/* Submitter */}
        <div>
          <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Submitted</dt>
          <dd className="mt-1">
            <div className="text-gray-900"><PhtDateTime value={row.filed_at} preset="medium" /></div>
            <div className="flex items-center gap-1.5 mt-0.5 text-xs text-gray-600">
              <span>{row.submitted_by_name}</span>
              <RolePill name={row.submitted_by_name} isAdmin={!!row.submitted_by_admin} />
            </div>
          </dd>
        </div>

        {/* Edited (only if distinct from filed_at) */}
        {wasEdited && (
          <div>
            <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Edited</dt>
            <dd className="mt-1">
              <div className="text-gray-900"><PhtDateTime value={row.updated_at!} preset="medium" /></div>
              {row.edited_by_name && (
                <div className="flex items-center gap-1.5 mt-0.5 text-xs text-gray-600">
                  <span>{row.edited_by_name}</span>
                  <RolePill name={row.edited_by_name} isAdmin={!!row.edited_by_is_admin} />
                </div>
              )}
            </dd>
          </div>
        )}
      </dl>

      {/* ── Right: CTAs (attachments + open detail page) ───────────────────── */}
      <div className="space-y-3 md:border-l md:border-gray-200 md:pl-4">
        <div className="text-[11px] font-semibold text-gray-500 uppercase tracking-wide">Actions</div>

        {viewerIsAdmin && (
          <Link
            href={detailHref}
            className={cn(TAP_MD, 'flex items-center justify-between gap-2 rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-blue-700 hover:border-blue-300 hover:bg-blue-50')}
          >
            <span>Open full detail page</span>
            <ArrowUpRight className="size-4" aria-hidden="true" />
          </Link>
        )}

        <Link
          href={`${guardProfileBase}/${row.guard_id}`}
          className={cn(TAP_MD, 'flex items-center justify-between gap-2 rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-blue-700 hover:border-blue-300 hover:bg-blue-50')}
        >
          <span>Open guard profile</span>
          <ArrowUpRight className="size-4" aria-hidden="true" />
        </Link>

        {viewerIsAdmin && row.attachment_count > 0 && (
          <Link
            href={detailHref}
            className={cn(TAP_MD, 'flex items-center justify-between gap-2 rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-blue-700 hover:border-blue-300 hover:bg-blue-50')}
          >
            <span className="inline-flex items-center gap-1.5">
              <Paperclip className="size-4" aria-hidden="true" />
              {row.attachment_count} attachment{row.attachment_count === 1 ? '' : 's'}
            </span>
            <ArrowUpRight className="size-4" aria-hidden="true" />
          </Link>
        )}

        {viewerIsAdmin && (
          <p className="text-xs text-gray-500 leading-relaxed pt-1">
            Decision-support, comment thread, and the materialised movement preview
            live on the full detail page.
          </p>
        )}

        {viewerIsAdmin && canEdit && <RequestStatusActions row={row} />}
      </div>
    </div>
  )
}
