// app/dashboard/admin/deployment/guard-request/guard-request-config.tsx
//
// Per-page configuration of the Guard Requests list: status sections, the row shape, the list columns and the metric tiles. The columns
// are ResponsiveTable columns (the list left the shared queue shell in EWDS batch 18c). Action wiring (every call and dialog) lives in
// GuardRequestClient, not here.

import Link from 'next/link'
import type { RTColumn } from '@/components/cards/responsive-table'
import type { MobileSortOption } from '@/components/tables/MobileSortSelect'
import type { StatusTaxonomyEntry, MetricCardSpec } from '@/components/admin/queue-page/types'
import GuardThumbnail from '@/components/admin/queue-page/GuardThumbnail'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { Button } from '@/components/ui/button'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { RolePill } from '@/components/movements/RolePill'
import { fmtDateRangeParts } from '@/lib/movements/format'
import { REQUEST_TYPE_LABEL } from '@/lib/guard-requests/types'
import type { ApprovalSnapshot } from '@/lib/guard-requests/approval-snapshot'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { RowTick } from '@/components/admin/list/bulk'
import { sortHead, type SortOpts } from '../accessibility/accessibility-columns'
import { RequestMainAction, RequestMenu, type RequestActionsApi } from './GuardRequestRowActions'

// Derive the status union from an explicit const array so TS can prove
// GuardRequestStatus ⊆ StatusTone, eliminating the need for `as StatusTone`.
const REQUEST_STATUSES = ['pending', 'approved', 'flagged', 'cancelled'] as const
export type GuardRequestStatus = typeof REQUEST_STATUSES[number]

// Order: Pending → Flagged → Approved → Cancelled. Flagged sits above Approved so the admin's
// remaining work-to-do clusters at the top of the page.
export const REQUEST_STATUS_TAXONOMY: StatusTaxonomyEntry[] = [
  { id: 'pending',   label: 'Pending',   tone: 'pending',   definition: 'Waiting for an admin to approve, send back or cancel.', emptyBody: 'Nothing is waiting for review.' },
  { id: 'flagged',   label: 'Flagged',   tone: 'flagged',   definition: 'Sent back to the supervisor for changes. They resubmit it, or an admin returns it to Pending.', emptyBody: 'Nothing is waiting on a supervisor.' },
  { id: 'approved',  label: 'Approved',  tone: 'approved',  definition: 'Approved. The overnight job starts it on the start date.', emptyBody: 'No approved requests.' },
  // A cancelled request cannot be acted on any more, so it carries no bulk tick.
  { id: 'cancelled', label: 'Cancelled', tone: 'cancelled', definition: 'Cancelled by the supervisor or an admin.', emptyBody: 'No cancelled requests.', selectable: false },
]

// The Queue tab's rolling 30-day created_at window. Work still waiting on an admin (pending, flagged) always
// shows however old it is: the Pending tile counts it, so hiding it would make the list read shorter than the tile.
// Only the finished statuses (approved, cancelled) age out. The CSV export mirrors this (export-loader.ts).
export function queueCutoffApplies(tab: string, status: string): boolean {
  return tab === 'queue' && status !== 'pending' && status !== 'flagged'
}

// GuardRequestQueueRow — flattened view shape used by columns / mobile fields.
// Distinct from lib/guard-requests/types.ts GuardRequestRow (the join shape).
export type GuardRequestQueueRow = {
  id: string
  request_type: 'vacation_leave' | 'swap_day_off' | 'consecutive_day_off' | 'transfer'
  status: GuardRequestStatus
  guard_id: string
  guard_full_name: string
  guard_code: string
  guard_position: string
  guard_photo_url: string | null
  detachment_id: string | null
  detachment_name: string | null
  start_date: string
  end_date: string | null
  filed_at: string
  updated_at: string | null
  reason: string | null               // request.reason (supervisor's reason)
  admin_note: string | null           // admin reviewer remarks (the "Remarks" column)
  attachment_count: number            // request_letter_url + proof_ticket_url
  submitted_by_name: string
  submitted_by_admin: boolean         // filing supervisor is also an admin
  edited_by_name: string | null
  edited_by_is_admin: boolean
  /** The RAW start_date / end_date / reason columns (not the display-normalised fields above: '' stays '', a null end_date stays null).
   *  Approve sends it back so the server refuses an approval of dates / a reason that changed after the admin opened the row. */
  approval_snapshot: ApprovalSnapshot
}

export const REQUEST_ALLOWED_TRANSITIONS = {
  pending:   ['approved', 'flagged', 'cancelled'],
  flagged:   ['pending', 'cancelled'],
  // approved → pending is the admin "undo my approval" path. See
  // lib/guard-requests/status-transitions.ts for the runtime guard and
  // unapproveRequest in actions.ts for the materialized-movement rollback.
  approved:  ['pending', 'cancelled'],
  cancelled: [],
} as const

export const REQUEST_TRANSITIONS_REQUIRING_REASON = new Set<string>(['flagged'])
export const REQUEST_TRANSITIONS_WITH_OPTIONAL_REASON = new Set<string>(['cancelled'])

// Request-type pill colours live in the shared status-pill map
// (lib/status-pill-colors.ts), rendered by EmployeeStatusPill.

// ---------------------------------------------------------------- list columns
// The Queue / All tabs show every column below as ResponsiveTable columns (no picker, no Cards / Table switch): the table shows them all with
// Status + the main action + the "Action ···" menu pinned right; the phone card takes name / code / chips / fact / main action / menu from the
// tagged ones and puts the rest in Details. Imported only by GuardRequestClient, so the render functions never cross an RSC boundary.

/** What the columns need from the page: who may edit, the select mode, the open Details and the row actions (the page owns every call and dialog). */
export type GuardRequestColumnOpts = SortOpts & {
  canEdit: boolean
  /** Select mode: a tick column on the table, a tick in front of the name on the phone (rows of a selectable status only). */
  bulk: boolean
  /** Desktop only: which rows show their Details under them, and the toggle. */
  expanded: ReadonlySet<string>
  onToggle: (id: string) => void
  /** The per-row action state and the one call the row's buttons make. */
  actions: RequestActionsApi
}

export const detailsId = (id: string) => `guard-request-details-${id}`

/** Status → chip. Colour never stands alone: every tone carries its icon and the word. */
const STATUS_CHIP: Record<GuardRequestStatus, { tone: StatusTone; icon?: 'attention'; label: string }> = {
  pending: { tone: 'warning', label: 'Pending' },
  flagged: { tone: 'warning', icon: 'attention', label: 'Flagged' },
  approved: { tone: 'success', label: 'Approved' },
  cancelled: { tone: 'neutral', label: 'Cancelled' },
}
export function RequestStatusChip({ status }: { status: GuardRequestStatus }) {
  const c = STATUS_CHIP[status]
  return <StatusChip tone={c.tone} icon={c.icon}>{c.label}</StatusChip>
}

/** A cancelled request can no longer be acted on in bulk, so it carries no tick. */
export const requestTicks = (r: GuardRequestQueueRow) => r.status !== 'cancelled'
export const requestTickLabel = (r: GuardRequestQueueRow) => `${r.guard_full_name}’s ${REQUEST_TYPE_LABEL[r.request_type]} request`
export const requestHref = (id: string) => `/dashboard/admin/deployment/guard-request/${id}`

/** The phone's Sort list: the same columns the table headers sort (the cards have no headers). Keys are the `?sort=` keys the headers write. */
export const GUARD_REQUEST_SORT_OPTIONS: MobileSortOption[] = [
  { key: 'type', label: 'Type', kind: 'text' }, { key: 'guard', label: 'Guard', kind: 'text' },
  { key: 'detachment', label: 'Detachment', kind: 'text' }, { key: 'date', label: 'Date', kind: 'date' },
]

const wrap = 'whitespace-pre-wrap break-words'

export function guardRequestColumnsFor(o: GuardRequestColumnOpts): RTColumn<GuardRequestQueueRow>[] {
  const a = o.actions
  return [
    ...(o.bulk ? [{
      id: 'select', label: '', cardLabel: '', thClassName: 'w-10',
      render: (r: GuardRequestQueueRow) => (requestTicks(r) ? <RowTick id={r.id} kind={r.request_type} label={requestTickLabel(r)} /> : null),
    }] : []),
    { id: 'number', label: '#', cardLabel: '', thClassName: 'w-8', tdClassName: 'text-xs text-muted-foreground tabular-nums', render: (_r, i) => i + 1 },
    {
      id: 'type', card: 'chip', ...sortHead('Type', 'type', o),
      render: (r) => (
        <div>
          <EmployeeStatusPill status={r.request_type} label={REQUEST_TYPE_LABEL[r.request_type]} />
          <div className="mt-1">
            <Link href={requestHref(r.id)} className={cn(TAP_MD, 'inline-flex items-center md:inline text-xs text-link hover:underline')}>View →</Link>
          </div>
        </div>
      ),
      cardRender: (r) => <EmployeeStatusPill status={r.request_type} label={REQUEST_TYPE_LABEL[r.request_type]} />,
    },
    {
      id: 'guard', card: 'name', ...sortHead('Guard', 'guard', o),
      render: (r) => (
        <div className="flex min-w-[11rem] items-start gap-2">
          <GuardThumbnail id={r.guard_id} fullName={r.guard_full_name} photoUrl={r.guard_photo_url} size={32} className="mt-0.5 flex-shrink-0" />
          <div className="min-w-0 flex-1">
            {(r.guard_code || r.guard_position) && (
              <div className="break-words text-xs text-muted-foreground">
                {r.guard_code && <span className="font-mono">{r.guard_code}</span>}
                {r.guard_code && r.guard_position && <span className="mx-1">·</span>}
                {r.guard_position && <span>{r.guard_position}</span>}
              </div>
            )}
            <Link href={`/dashboard/admin/human-resources/employees/${r.guard_id}`} className={cn(TAP_MD, 'block break-words text-sm font-medium text-link hover:underline')}>
              {r.guard_full_name}
            </Link>
          </div>
        </div>
      ),
      cardRender: (r) => (
        <span className="inline-flex flex-wrap items-center gap-2">
          {o.bulk && requestTicks(r) && <RowTick id={r.id} kind={r.request_type} label={requestTickLabel(r)} />}
          <Link href={`/dashboard/admin/human-resources/employees/${r.guard_id}`} className={cn(TAP_MD, 'inline-flex items-center md:inline text-link hover:underline')}>{r.guard_full_name}</Link>
        </span>
      ),
    },
    // Card-only: the table's Guard cell already shows the code and position.
    {
      id: 'guard_code', label: 'Guard code', card: 'code', tableHidden: true,
      render: (r) => [r.guard_code, r.guard_position].filter(Boolean).join(' · ') || null,
    },
    {
      id: 'detachment', card: 'fact', ...sortHead('Detachment', 'detachment', o),
      render: (r) => <span className="break-words text-sm">{r.detachment_name ?? '—'}</span>,
      cardRender: (r) => {
        const { dateRange, dayLabel } = fmtDateRangeParts(r.start_date, r.end_date)
        return `${r.detachment_name ?? 'No detachment'} · ${dateRange}${dayLabel ? ` (${dayLabel})` : ''}`
      },
    },
    {
      id: 'date', cardLabel: '', ...sortHead('Date', 'date', o), // on the phone it sits in the fact line
      render: (r) => {
        const { dateRange, dayLabel } = fmtDateRangeParts(r.start_date, r.end_date)
        return (
          <div className="leading-tight">
            <div className="whitespace-nowrap text-sm">{dateRange}</div>
            {dayLabel && <div className="mt-0.5 whitespace-nowrap text-xs text-muted-foreground">({dayLabel})</div>}
          </div>
        )
      },
    },
    {
      id: 'attachments', label: '📎', cardLabel: 'Attachments', thTitle: 'Attachments', thClassName: 'text-center', tdClassName: 'text-center',
      render: (r) => (r.attachment_count > 0 ? (
        <Link href={requestHref(r.id)} className={cn(TAP_MD, 'inline-flex items-center gap-0.5 text-xs text-link hover:underline')} title={`${r.attachment_count} attachment${r.attachment_count === 1 ? '' : 's'}`}>
          📎 {r.attachment_count}
        </Link>
      ) : <span className="text-xs text-muted-foreground">—</span>),
      cardRender: (r) => (r.attachment_count > 0 ? `${r.attachment_count} attachment${r.attachment_count === 1 ? '' : 's'}` : null),
    },
    { id: 'reason', label: 'Reason', tdClassName: 'min-w-[14rem] max-w-[24rem]', render: (r) => (r.reason?.trim() ? <p className={cn('text-sm', wrap)}>{r.reason}</p> : <span className="text-xs text-muted-foreground">—</span>), cardRender: (r) => r.reason },
    { id: 'remarks', label: 'Remarks', tdClassName: 'min-w-[10rem] max-w-[18rem]', render: (r) => (r.admin_note?.trim() ? <p className={cn('text-sm', wrap)}>{r.admin_note}</p> : <span className="text-xs text-muted-foreground">—</span>), cardRender: (r) => r.admin_note },
    {
      id: 'submitter', label: 'Submitted by', tdClassName: 'min-w-[11rem]',
      render: (r) => (
        <div className="text-xs">
          <div className="whitespace-nowrap"><PhtDateTime value={r.filed_at} preset="medium" /></div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
            <span className="break-words text-muted-foreground">{r.submitted_by_name}</span>
            <RolePill name={r.submitted_by_name} isAdmin={!!r.submitted_by_admin} />
          </div>
        </div>
      ),
      cardRender: (r) => (
        <span>
          <PhtDateTime value={r.filed_at} preset="medium" />{' · '}{r.submitted_by_name}{' '}
          <RolePill name={r.submitted_by_name} isAdmin={!!r.submitted_by_admin} large />
        </span>
      ),
    },
    // Card-only: on the table the status chip sits in the pinned Actions cell.
    { id: 'status_chip', label: 'Status', card: 'chip', tableHidden: true, render: (r) => <RequestStatusChip status={r.status} /> },
    // Desktop: a toggle under the row (Details opens in a row of its own). The phone's Details button shows the columns above instead.
    {
      id: 'details', label: 'Details', cardLabel: '',
      render: (r) => {
        const open = o.expanded.has(r.id)
        return (
          <Button type="button" variant="ghost" className={TAP_MD} aria-expanded={open} aria-controls={open ? detailsId(r.id) : undefined}
            aria-label={`${open ? 'Hide' : 'Show'} details for ${r.guard_full_name}`} onClick={() => o.onToggle(r.id)}>
            {open ? 'Hide' : 'Show'}
          </Button>
        )
      },
    },
    {
      id: 'actions', label: 'Status and actions', card: 'mainAction', pinEnd: '18.5rem', align: 'right', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => (
        <div className="flex flex-col items-end gap-1.5">
          <RequestStatusChip status={r.status} />
          <div className="flex items-center justify-end gap-2">
            <RequestMainAction row={r} canEdit={o.canEdit} api={a} />
            <RequestMenu row={r} canEdit={o.canEdit} api={a} />
          </div>
        </div>
      ),
      cardRender: (r) => <RequestMainAction row={r} canEdit={o.canEdit} api={a} />,
    },
    { id: 'menu', label: 'Action menu', card: 'menu', tableHidden: true, render: (r) => <RequestMenu row={r} canEdit={o.canEdit} api={a} /> },
  ]
}

const COULD_NOT_LOAD = 'Couldn\u2019t load'

/** A tile whose figure could not be read is `unavailable` (the strip draws "—") with a note, never a 0 that reads as "nothing waiting". */
export function buildGuardRequestMetrics(args: {
  /** null = the metrics call failed: Pending and Oldest pending are unavailable. */
  pendingCount: number | null
  oldestPendingDays: number | null
  /** null = the weekly count failed. */
  approvedThisWeek: number | null
}): MetricCardSpec[] {
  const { pendingCount } = args
  const oldestTone = (args.oldestPendingDays ?? 0) >= 3 ? 'red' : (args.oldestPendingDays ?? 0) >= 1 ? 'yellow' : 'neutral'
  return [
    pendingCount == null
      ? { label: 'Pending', value: '—', unavailable: true, tone: 'neutral', hint: COULD_NOT_LOAD }
      : { label: 'Pending', value: pendingCount, tone: pendingCount >= 5 ? 'yellow' : 'neutral' },
    pendingCount == null
      ? { label: 'Oldest pending', value: '—', unavailable: true, tone: 'neutral', hint: COULD_NOT_LOAD }
      : { label: 'Oldest pending', value: args.oldestPendingDays != null ? `${args.oldestPendingDays}d` : '—', tone: oldestTone, hint: 'Days since submission' },
    args.approvedThisWeek == null
      ? { label: 'Approved this week', value: '—', unavailable: true, tone: 'neutral', hint: COULD_NOT_LOAD }
      : { label: 'Approved this week', value: args.approvedThisWeek, tone: 'neutral' },
  ]
}
