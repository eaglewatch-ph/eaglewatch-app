'use client'

// The main action and the "Action ···" menu of a Guard Request row. Both only ASK (`api.onAct`): the list owns every dialog and server call, so a
// transition still goes through the page's one dispatch (invariant #12: the menu never writes guard_requests itself).
// Main action: Pending → Approve; Flagged → Return to Pending; any other row (or a viewer who cannot edit) → Open request. A pending transfer is also
// "Open request": approving it needs a destination detachment, which only the request page collects (approveRequest refuses it without one).
import Link from 'next/link'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import { getRequestRowActionItems } from '@/lib/guard-requests/row-actions-items'
import type { RequestTransitionTarget } from '@/lib/guard-requests/use-request-status-dispatch'
import { fmtDateRange } from '@/lib/movements/format'
import { REQUEST_TYPE_LABEL } from '@/lib/guard-requests/types'
import type { GuardRequestQueueRow } from './guard-request-config'
import { TAP_MD } from '@/lib/ui/tap-target'

export type RequestActionsApi = {
  /** The action in flight on this row (its transition key), if any. */
  busyAction: (row: GuardRequestQueueRow) => string | undefined
  /** The row is locked: its own write, or a bulk run, is going. */
  locked: (row: GuardRequestQueueRow) => boolean
  onAct: (row: GuardRequestQueueRow, to: RequestTransitionTarget) => void
}

const BUSY_LABEL: Record<RequestTransitionTarget, string> = {
  approved: 'Approving…', flagged: 'Sending back…', pending: 'Returning…', cancelled: 'Cancelling…',
}

/** The one transition a row offers as its main action; null = the main action is "Open request". */
export function mainTransition(row: { status: string; request_type: string }, canEdit: boolean): RequestTransitionTarget | null {
  if (!canEdit) return null
  if (row.status === 'pending') return row.request_type === 'transfer' ? null : 'approved'
  if (row.status === 'flagged') return 'pending'
  return null
}

export function RequestMainAction({ row, canEdit, api }: { row: GuardRequestQueueRow; canEdit: boolean; api: RequestActionsApi }) {
  const to = mainTransition(row, canEdit)
  if (!to) {
    return (
      <Button asChild variant="outline" className={TAP_MD}>
        {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
        <Link href={`/dashboard/admin/deployment/guard-request/${row.id}`} aria-label={`Open request of ${row.guard_full_name}`}>Open request</Link>
      </Button>
    )
  }
  const label = getRequestRowActionItems({ status: row.status }).find((i) => i.key === to)!.label
  const busy = api.busyAction(row)
  return (
    <Button type="button" aria-label={`${label} for ${row.guard_full_name}`} disabled={api.locked(row)} onClick={() => api.onAct(row, to)} className={TAP_MD}>
      {busy === to ? BUSY_LABEL[to] : label}
    </Button>
  )
}

/** "Copy details": the request as plain text on the clipboard (a blocked clipboard says so in a toast, never a native alert). */
export async function copyRequestDetails(row: GuardRequestQueueRow): Promise<void> {
  const text = [
    `Type: ${REQUEST_TYPE_LABEL[row.request_type]}`,
    `Name: ${row.guard_full_name}`,
    `Detachment: ${row.detachment_name ?? '—'}`,
    `Dates: ${fmtDateRange(row.start_date ?? null, row.end_date ?? null)}`,
    `Reason: ${row.reason?.trim() ? row.reason.trim() : '—'}`,
    `Submitted by: ${row.submitted_by_name ?? '—'}`,
  ].join('\n')
  try {
    await navigator.clipboard.writeText(text)
    toast.success('Details copied.')
  } catch {
    toast.error('Copy failed. Your browser may not allow clipboard access.')
  }
}

export function RequestMenu({ row, canEdit, api }: { row: GuardRequestQueueRow; canEdit: boolean; api: RequestActionsApi }) {
  const main = mainTransition(row, canEdit)
  const items: RowMenuItem[] = []
  for (const i of getRequestRowActionItems({ status: row.status })) {
    if (i.group === 'transition') {
      // A transfer has no Approve here at all (see the file header): the menu would otherwise offer the same unusable approval.
      if (canEdit && i.key !== main && !(i.key === 'approved' && row.request_type === 'transfer')) items.push({ key: i.key, label: i.label, onSelect: () => api.onAct(row, i.key as RequestTransitionTarget) })
    } else if (i.key === 'view') {
      // The main action is already "Open request" when there is no transition to offer.
      if (main) items.push({ key: 'view', label: 'Open request', href: `/dashboard/admin/deployment/guard-request/${row.id}` })
    } else {
      items.push({ key: 'copy', label: i.label, onSelect: () => { void copyRequestDetails(row) } })
    }
  }
  return <RowMenu who={row.guard_full_name} items={items} disabled={api.locked(row)} />
}
