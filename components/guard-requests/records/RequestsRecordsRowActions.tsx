'use client'

// components/guard-requests/records/RequestsRecordsRowActions.tsx
//
// Per-row actions for the portal's Requests Records-style table (Task 6).
// Renders one of two disjoint UI branches gated on viewerIsAdmin — never
// both — so the supervisor branch never exposes a transition trigger or an
// admin-route href. Every status change still routes through the existing
// server actions (which call transitionStatus, the sole guard_requests.status
// funnel — CLAUDE.md invariant #12); this component never writes the table
// directly.
//
//   Admin:      ⋯ dropdown built from getRequestRowActionItems (Approve /
//               Flag / Cancel / Move-to-Pending, whichever the state machine
//               allows from the row's current status) + "View →" to the admin
//               detail page + Copy details. Status dispatch is delegated to
//               the shared useRequestStatusDispatch hook
//               (lib/guard-requests/use-request-status-dispatch.ts), the same
//               hook GuardRequestExpandedPanel.tsx's RequestStatusActions
//               widget uses — the reason-prompt, toast, and
//               router.refresh() on success live there once, not duplicated.
//   Supervisor: the moved GuardRequestsRowActions (Cancel-own on
//               pending/flagged + Revise/Edit-own — the roster block's
//               existing capability, preserved deliberately) plus a
//               standalone Copy button, since GuardRequestsRowActions has no
//               copy affordance of its own. No View link (isAdmin={false}
//               hides it — supervisors can't reach /dashboard/admin/* routes).

import { useState } from 'react'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import Link from 'next/link'
import { MoreHorizontal, CheckCheck, Flag, RotateCcw, X, Copy, CheckCircle2, Eye } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { getRequestRowActionItems } from '@/lib/guard-requests/row-actions-items'
import { useRequestStatusDispatch, type RequestTransitionTarget } from '@/lib/guard-requests/use-request-status-dispatch'
import { REQUEST_TYPE_LABEL } from '@/lib/guard-requests/types'
import { fmtDateRange } from '@/lib/movements/format'
import type { RequestRecordsRow } from '@/lib/guard-requests/records-query'
import GuardRequestsRowActions from './GuardRequestsRowActions'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SM } from '@/lib/ui/tap-target'

const ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  approved: CheckCheck,
  flagged: Flag,
  pending: RotateCcw,
  cancelled: X,
  view: Eye,
  copy: Copy,
}

// Plaintext summary format copied from the admin queue's
// GuardRequestRowActions.tsx Copy handler, using the shared REQUEST_TYPE_LABEL
// (Task 6) instead of that file's local TYPE_LABEL and RequestRecordsRow's
// flattened fields (same underlying columns).
function buildCopyText(row: RequestRecordsRow): string {
  return [
    `Type: ${REQUEST_TYPE_LABEL[row.request_type]}`,
    `Name: ${row.guard_full_name}`,
    `Detachment: ${row.detachment_name ?? '—'}`,
    `Dates: ${fmtDateRange(row.start_date ?? null, row.end_date ?? null)}`,
    `Reason: ${row.reason?.trim() ? row.reason.trim() : '—'}`,
    `Submitted by: ${row.submitted_by_name ?? '—'}`,
  ].join('\n')
}

/** Shared copy-to-clipboard state + handler — one implementation for both
 *  the supervisor branch's standalone CopyButton and the admin dropdown's
 *  Copy item (which previously duplicated it inline). */
function useCopyDetails(row: RequestRecordsRow) {
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()
  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(buildCopyText(row))
      setCopied(true)
      flashTimer.after(() => setCopied(false), 2000)
    } catch {
      alert('Copy failed. Your browser may not allow clipboard access.')
    }
  }
  return { copied, handleCopy }
}

/** Standalone Copy button for the supervisor branch — GuardRequestsRowActions
 *  (the moved roster component) has no copy affordance of its own. The admin
 *  branch's copy lives inside the ⋯ dropdown instead (matches the admin
 *  queue's GuardRequestRowActions.tsx). */
function CopyButton({ row }: { row: RequestRecordsRow }) {
  const { copied, handleCopy } = useCopyDetails(row)
  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      className={cn('text-xs rounded-md px-3 py-2 sm:px-2.5 sm:py-1 font-medium text-gray-700 border border-gray-300 bg-white hover:bg-gray-50 inline-flex items-center gap-1', TAP_SM)}
    >
      {copied ? (
        <>
          <CheckCircle2 className="w-3.5 h-3.5 text-green-600" />
          Copied!
        </>
      ) : (
        <>
          <Copy className="w-3.5 h-3.5" />
          Copy
        </>
      )}
    </button>
  )
}

function AdminRowActions({ row }: { row: RequestRecordsRow }) {
  const { busy, dispatch, storeClosedDialog } = useRequestStatusDispatch({ id: row.id, status: row.status, approval_snapshot: row.approval_snapshot })
  const { copied, handleCopy } = useCopyDetails(row)
  const items = getRequestRowActionItems({ status: row.status })
  const detailHref = `/dashboard/admin/deployment/guard-request/${row.id}`

  const transitions = items.filter((i) => i.group === 'transition')
  const meta = items.filter((i) => i.group === 'meta')

  return (
    <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={busy}
          aria-label="Request actions"
          className={cn('px-2 py-0.5 bg-gray-100 text-gray-700 rounded text-xs hover:bg-gray-200 inline-flex items-center gap-1 disabled:opacity-50', TAP_MD)}
        >
          Action
          <MoreHorizontal className="w-3 h-3" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        {transitions.map((item) => {
          const Icon = ICON[item.key]
          return (
            <DropdownMenuItem
              key={item.key}
              disabled={busy}
              onClick={() => void dispatch(item.key as RequestTransitionTarget)}
              className={item.kind === 'danger' ? 'text-red-600 focus:text-red-700 focus:bg-red-50' : ''}
            >
              {Icon && <Icon className="w-3.5 h-3.5 mr-2" />}
              {item.label}
            </DropdownMenuItem>
          )
        })}
        {transitions.length > 0 && <DropdownMenuSeparator />}
        {meta.map((item) =>
          item.key === 'view' ? (
            <DropdownMenuItem key="view" asChild>
              {/* tap-ok: DropdownMenuItem asChild — dropdown-menu.tsx merges its own flex items-center + TAP_MD onto this Link via Radix Slot */}
              <Link href={detailHref}>
                <Eye className="w-3.5 h-3.5 mr-2" />
                {item.label}
              </Link>
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem key="copy" onClick={() => void handleCopy()}>
              {copied ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5 mr-2 text-green-600" />
                  Copied!
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 mr-2" />
                  {item.label}
                </>
              )}
            </DropdownMenuItem>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
    {storeClosedDialog}
    </>
  )
}

export default function RequestsRecordsRowActions({
  row,
  viewerIsAdmin,
  currentUserId,
}: {
  row: RequestRecordsRow
  viewerIsAdmin: boolean
  currentUserId: string
}) {
  if (viewerIsAdmin) {
    return <AdminRowActions row={row} />
  }

  const isOwner = row.filing_supervisor_id === currentUserId
  // Same eligibility rule the retired roster requests block used when
  // building revisePayload: flagged → "Revise" (resubmit to admin), pending
  // → "Edit" (in-place, no resubmit) — both owner-gated.
  const canRevise = isOwner && (row.status === 'flagged' || row.status === 'pending')

  return (
    <div className="inline-flex flex-wrap items-center gap-2">
      <GuardRequestsRowActions
        requestId={row.id}
        status={row.status}
        isOwner={isOwner}
        isAdmin={false}
        revisePayload={
          canRevise
            ? {
                requestType: row.request_type,
                guardId: row.guard_id,
                guardName: row.guard_full_name,
                guardCode: row.guard_code,
                // RequestRecordsRow.detachment_id is nullable (mirrors
                // GuardRequestQueueRow); RevisePayload wants a plain string —
                // a guard request row always carries a real detachment in
                // practice, so '' is a defensive fallback, never expected live.
                detachmentId: row.detachment_id ?? '',
                detachmentLabel: row.detachment_name ?? '',
                userId: currentUserId, // canRevise implies isOwner, so this is the row's filer: the signed-in account
                initialRequest: {
                  id: row.id,
                  status: row.status,
                  start_date: row.start_date,
                  end_date: row.end_date,
                  date_submitted: row.date_submitted,
                  reason: row.reason,
                  location_during_leave: row.location_during_leave,
                  unused_recruit_benefit: row.unused_recruit_benefit,
                  supervisor_recommendation: row.supervisor_recommendation,
                  supervisor_reason: row.supervisor_reason,
                  supervisor_remarks: row.supervisor_remarks,
                },
              }
            : null
        }
      />
      <CopyButton row={row} />
    </div>
  )
}
