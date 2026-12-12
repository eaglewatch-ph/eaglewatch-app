// app/dashboard/admin/deployment/guard-request/guard-request-config.tsx
//
// Per-page configuration consumed by QueuePageShell. This file is server-
// safe (no 'use client') so the page.tsx can pass it down. Action wiring
// (the `onTransition` field) is supplied by the page, not here, so this
// file stays tree-shakeable for testing.

import type { ColumnDef, MobileFieldsConfig, FilterBarConfig, StatusTaxonomyEntry, MetricCardSpec } from '@/components/admin/queue-page/types'
import StatusPill from '@/components/admin/queue-page/StatusPill'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import Link from 'next/link'
import { ReasonCell } from '@/components/movements/ReasonCell'
import { RolePill } from '@/components/movements/RolePill'
import { fmtDateRangeParts } from '@/lib/movements/format'
import GuardThumbnail from '@/components/admin/queue-page/GuardThumbnail'
import { REQUEST_TYPE_LABEL } from '@/lib/guard-requests/types'
import type { ApprovalSnapshot } from '@/lib/guard-requests/approval-snapshot'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

// Derive the status union from an explicit const array so TS can prove
// GuardRequestStatus ⊆ StatusTone, eliminating the need for `as StatusTone`.
const REQUEST_STATUSES = ['pending', 'approved', 'flagged', 'cancelled'] as const
export type GuardRequestStatus = typeof REQUEST_STATUSES[number]

// Order: Pending → Flagged → Approved → Cancelled (only Cancelled
// default-collapsed). Flagged sits above Approved so the admin's
// remaining work-to-do clusters at the top of the page.
export const REQUEST_STATUS_TAXONOMY: StatusTaxonomyEntry[] = [
  { id: 'pending',   label: 'Pending',   tone: 'pending' },
  { id: 'flagged',   label: 'Flagged',   tone: 'flagged' },
  { id: 'approved',  label: 'Approved',  tone: 'approved' },
  { id: 'cancelled', label: 'Cancelled', tone: 'cancelled', defaultCollapsed: true },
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

// Columns patterned on the Guard Movement queue (which mirrors the Out Guards
// tracker). Same column set; only the type chip + attachment count differs
// because the underlying source data differs.
export const guardRequestColumns: ColumnDef<GuardRequestQueueRow>[] = [
  // Row number — page-relative
  {
    id: '#',
    label: '#',
    width: '32px',
    className: 'w-8 text-xs text-gray-400 tabular-nums',
    thClassName: 'w-8',
    render: (_r, i) => i + 1,
  },
  // Type — Vacation Leave / Swap / Consec / Transfer chip + "View →"
  {
    id: 'type',
    label: 'Type',
    width: '150px',
    sortable: { key: 'type' },
    render: (r) => (
      <div>
        <EmployeeStatusPill status={r.request_type} label={REQUEST_TYPE_LABEL[r.request_type]} />
        <div className="mt-1">
          <Link
            href={`/dashboard/admin/deployment/guard-request/${r.id}`}
            className={cn(TAP_MD, 'inline-flex items-center md:inline text-[10px] text-blue-600 hover:underline')}
          >
            View →
          </Link>
        </div>
      </div>
    ),
  },
  // Guard — code + position + name link
  {
    id: 'guard',
    label: 'Guard',
    width: '210px',
    sortable: { key: 'guard' },
    render: (r) => (
      <div className="flex items-start gap-2 min-w-[180px] max-w-[230px]">
        <GuardThumbnail
          id={r.guard_id}
          fullName={r.guard_full_name}
          photoUrl={r.guard_photo_url}
          size={32}
          className="mt-0.5 flex-shrink-0"
        />
        <div className="min-w-0 flex-1">
          {(r.guard_code || r.guard_position) && (
            <div className="text-[10px] text-gray-500 line-clamp-1">
              {r.guard_code && <span className="font-mono text-gray-400">{r.guard_code}</span>}
              {r.guard_code && r.guard_position && <span className="mx-1 text-gray-300">·</span>}
              {r.guard_position && <span>{r.guard_position}</span>}
            </div>
          )}
          <Link
            href={`/dashboard/admin/human-resources/employees/${r.guard_id}`}
            className={cn(TAP_MD, 'block text-sm font-medium text-blue-700 hover:text-blue-900 hover:underline line-clamp-2 leading-tight')}
          >
            {r.guard_full_name}
          </Link>
        </div>
      </div>
    ),
  },
  // Detachment
  {
    id: 'detachment',
    label: 'Detachment',
    width: '168px',
    className: 'text-sm text-gray-700 w-[180px]',
    sortable: { key: 'detachment' },
    render: (r) => (
      <div className="line-clamp-2 leading-tight break-words">{r.detachment_name ?? '—'}</div>
    ),
  },
  // Date range — two-line layout: date on line 1, "(N days)" on line 2.
  // Structured via fmtDateRangeParts so the day count never wraps inline.
  {
    id: 'date',
    label: 'Date',
    width: '160px',
    className: 'text-sm text-gray-900 w-[170px]',
    sortable: { key: 'date', kind: 'date' },
    render: (r) => {
      const { dateRange, dayLabel } = fmtDateRangeParts(r.start_date, r.end_date)
      return (
        <div className="leading-tight">
          <div className="whitespace-nowrap">{dateRange}</div>
          {dayLabel && <div className="text-xs text-gray-500 mt-0.5 whitespace-nowrap">({dayLabel})</div>}
        </div>
      )
    },
  },
  // Attachments — request letter + proof of ticket
  {
    id: 'attachments',
    label: '📎',
    width: '40px',
    className: 'w-8 text-center',
    thClassName: 'w-8 text-center',
    render: (r) =>
      r.attachment_count > 0 ? (
        <Link
          href={`/dashboard/admin/deployment/guard-request/${r.id}`}
          className={cn(TAP_MD, 'inline-flex items-center gap-0.5 text-xs text-blue-600 hover:text-blue-800 hover:underline')}
          title={`${r.attachment_count} attachment${r.attachment_count === 1 ? '' : 's'}`}
        >
          📎 {r.attachment_count}
        </Link>
      ) : (
        <span className="text-xs text-gray-300">—</span>
      ),
  },
  // Reason — supervisor's filing reason (request.reason). Intentionally NO
  // `width` — the flexible column that absorbs the table's slack under the
  // shared fixed layout (fixedTableLayout in GuardRequestClient).
  {
    id: 'reason',
    label: 'Reason',
    className: 'max-w-[360px]',
    render: (r) => <ReasonCell text={r.reason} />,
  },
  // Remarks — admin reviewer's note (read-only here; full edit lives on detail)
  {
    id: 'remarks',
    label: 'Remarks',
    width: '186px',
    render: (r) =>
      r.admin_note
        ? <ReasonCell text={r.admin_note} />
        : <span className="text-xs text-gray-400">—</span>,
  },
  // Submitted / Edited by
  {
    id: 'submitter',
    label: 'Submitted / Edited by',
    width: '190px',
    className: 'w-[240px]',
    render: (r) => (
      <div className="text-xs text-gray-700 space-y-1.5">
        <div>
          <div className="leading-tight whitespace-nowrap"><PhtDateTime value={r.filed_at} preset="medium" /></div>
          <div className="flex items-center gap-1.5 mt-0.5">
            <span className="text-[11px] text-gray-600 line-clamp-1">{r.submitted_by_name}</span>
            <RolePill name={r.submitted_by_name} isAdmin={!!r.submitted_by_admin} />
          </div>
        </div>
        {r.updated_at && r.updated_at !== r.filed_at && (
          <div className="pt-1.5 border-t border-gray-100">
            <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide">Edited</div>
            <div className="leading-tight whitespace-nowrap"><PhtDateTime value={r.updated_at} preset="medium" /></div>
            {r.edited_by_name && (
              <div className="flex items-center gap-1.5 mt-0.5">
                <span className="text-[11px] text-gray-600 line-clamp-1">{r.edited_by_name}</span>
                <RolePill name={r.edited_by_name} isAdmin={!!r.edited_by_is_admin} />
              </div>
            )}
          </div>
        )}
      </div>
    ),
  },
  // Status — shell injects interactive StatusInlineSelect via renderStatus.
  // `block` makes the static-fallback pill uniform-width too.
  {
    id: 'status',
    label: 'Status',
    width: '128px',
    className: 'w-32',
    render: (r) => <StatusPill tone={r.status} block />,
  },
]

/** SubmitterPill — Admin / Supervisor label on the mobile-card pills row.
 *  Always renders one or the other (never absent), based on whether the
 *  submitter is an admin user. */
function SubmitterPill({ isAdmin }: { isAdmin: boolean }) {
  const cls = isAdmin
    ? 'bg-purple-100 text-purple-800'
    : 'bg-sky-100 text-sky-800'
  return (
    <span className={`inline-block rounded-full ${cls} px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide`}>
      {isAdmin ? 'Admin' : 'Supervisor'}
    </span>
  )
}

/** Mobile card — four stacked rows replacing the older primary/body/footer
 *  layout. Row 1 carries the scanning anchors (type + status + submitter
 *  role) so the user can sweep the queue by request kind, status, or who
 *  filed it. Rows 2-4 give the context the user needs to decide whether to
 *  tap in: who the guard is, where they're deployed, when. The `secondary`
 *  slot is intentionally null — we own the entire visible card surface
 *  through `primary`. */
export const guardRequestMobileFields: MobileFieldsConfig<GuardRequestQueueRow> = {
  // Guard thumbnail rendered to the left of the card body — adopted from
  // the sprint-a profile-polish work so all queue cards carry the same
  // visual anchor.
  avatar: (r) => (
    <GuardThumbnail
      id={r.guard_id}
      fullName={r.guard_full_name}
      photoUrl={r.guard_photo_url}
      size={40}
    />
  ),
  primary: (r, ctx) => {
    const { dateRange, dayLabel } = fmtDateRangeParts(r.start_date, r.end_date)
    return (
      <div className="space-y-1.5">
        {/* Row 1 — Status (interactive) + Type + Submitter pills.
            Status sits first so users can tap it to change the row state.
            Falls back to the static StatusPill on pages without renderStatus. */}
        <div className="flex flex-wrap items-center gap-1.5">
          {/* renderStatus output is a `block w-full` button by default —
              wrap in an inline-block so it sizes to its content and the
              other pills stay on the same row. */}
          {ctx?.renderStatus
            ? <span className="inline-block">{ctx.renderStatus(r)}</span>
            : <StatusPill tone={r.status} />}
          <EmployeeStatusPill status={r.request_type} label={REQUEST_TYPE_LABEL[r.request_type]} />
          <SubmitterPill isAdmin={!!r.submitted_by_admin} />
        </div>
        {/* Row 2 — code · guard name. Avatar already shows the photo on
            the left; the name stays here so screen-reader / text-only
            search continues to find it. */}
        <div className="text-sm font-normal text-gray-900 leading-snug">
          {r.guard_code && <span className="font-mono text-gray-500">{r.guard_code} · </span>}
          <span className="font-medium">{r.guard_full_name}</span>
        </div>
        {/* Row 3 — detachment on its own line for long names */}
        <div className="text-sm font-normal text-gray-700 leading-snug">
          {r.detachment_name ?? '—'}
        </div>
        {/* Row 4 — dates + day count */}
        <div className="text-sm font-normal text-gray-600 tabular-nums">
          {dateRange}
          {dayLabel && <span className="text-xs text-gray-500 ml-1.5">({dayLabel})</span>}
        </div>
      </div>
    )
  },
  // Intentionally null — primary owns the full card body. The shell renders
  // the secondary slot's outer div either way; an empty value collapses to
  // nothing visible.
  secondary: () => null,
}

export const guardRequestFilterConfig: FilterBarConfig = {
  typePills: [
    { id: 'vacation_leave',      label: REQUEST_TYPE_LABEL.vacation_leave },
    { id: 'swap_day_off',        label: REQUEST_TYPE_LABEL.swap_day_off },
    { id: 'consecutive_day_off', label: REQUEST_TYPE_LABEL.consecutive_day_off },
    { id: 'transfer',            label: REQUEST_TYPE_LABEL.transfer },
  ],
  search: { placeholder: 'Search guard name or code…', defaultValue: '' },
  detachmentPicker: { detLabel: 'Detachment', detSubLabel: 'Filter by detachment', clearable: true },
  // Stack Detachment + Search on their own row above the type pills.
  controlsOnTop: true,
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
