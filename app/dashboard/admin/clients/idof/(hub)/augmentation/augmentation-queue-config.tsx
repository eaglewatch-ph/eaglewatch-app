// app/dashboard/admin/clients/idof/(hub)/augmentation/augmentation-queue-config.tsx
//
// Per-page configuration consumed by QueuePageShell for the Augmentation
// Reports admin queue (PR5b Task 5b-11). Mirrors the shape of
// app/dashboard/admin/deployment/guard-request/guard-request-config.tsx.
// This file carries no 'use client' directive (server-safe, no next/headers
// deps) so app/dashboard/admin/clients/idof/(hub)/augmentation/page.tsx can import the
// taxonomy/type for its section-building — the interactive dispatch
// (`onTransition`, `bulkActions`) lives in AugmentationQueueClient.tsx.

import Link from 'next/link'
import type { ColumnDef, MobileFieldsConfig, FilterBarConfig, StatusTaxonomyEntry, AllowedTransitions } from '@/components/admin/queue-page/types'
import StatusPill from '@/components/admin/queue-page/StatusPill'
import GuardThumbnail from '@/components/admin/queue-page/GuardThumbnail'
import { ReasonCell } from '@/components/movements/ReasonCell'
import { fmtDateRangeParts } from '@/lib/movements/format'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { AugmentationShellState } from '@/lib/augmentation/derived'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

// Row shape used by columns / mobile fields — flattened, string-keyed, plain
// data assembled server-side in page.tsx. `state` is the derived shell state
// (lib/augmentation/derived.ts:deriveAugmentationState), computed server-side
// so no function ever crosses the server→client boundary.
export type AugmentationQueueRow = {
  id: string
  state: AugmentationShellState
  report_kind: 'augmentation' | 'temporary_reduction'
  detachment_id: string
  detachment_name: string
  guard_id: string | null
  guard_name: string | null
  /** Home detachment of the augmenting guard (`employees.detachment_id`).
   *  PR5c Task 5c-7: null for temporary_reduction rows (no augmenting
   *  guard) and for augmentation rows where the guard couldn't be resolved.
   *  Compared against `detachment_id` (the augmentation site) to decide
   *  whether to offer the "Offer borrowed movement" deep-link. */
  augmenting_guard_home_detachment_id: string | null
  covered_guard_id: string | null
  covered_name: string | null
  report_date: string
  end_date: string | null
  shift: 'day' | 'night'
  hours: number | null
  guards_count: number
  reason: string
  /** Tenant / JRF (20260925100000) — both optional, NEVER flagged when
   *  absent (decision 1: not every detachment uses JRFs). */
  tenant_name: string | null
  jrf_signed_on: string | null
  photo_urls: string[]
  filer_id: string | null
  filer_name: string
  created_at: string
  reviewer_notes: string | null
  reviewed_at: string | null
  completed_at: string | null
  idof_entry_id: string | null
  /** PR5c Task 5c-2: stamped by lib/augmentation/nudge.ts when a stale
   *  `pending` report gets the stale-pending digest nudge. It is NOT cleared
   *  on approve/reject (no writer resets it), so it retains the last nudge
   *  timestamp for the report's lifetime — the queue only surfaces the chip
   *  while state === 'pending', so a stale value on an approved row is inert. */
  last_nudged_at: string | null
}

// ── Status taxonomy ─────────────────────────────────────────────────────────
// Order: Pending → Awaiting Closeout (grouped "Needs action") → Active →
// Completed (collapsed) → Rejected (collapsed). Only Awaiting Closeout
// carries a groupLabel, so the shell renders exactly one group divider above
// it (StatusSection group-divider logic only fires on a *changed*, non-null
// groupLabel — see QueuePageShell.tsx).
export const AUGMENTATION_STATUS_TAXONOMY: StatusTaxonomyEntry[] = [
  { id: 'pending', label: 'Pending', tone: 'pending' },
  { id: 'awaiting_closeout', label: 'Awaiting Closeout', tone: 'awaiting_closeout', groupLabel: 'Needs action', selectable: false },
  { id: 'active', label: 'Active', tone: 'active', selectable: false },
  { id: 'completed', label: 'Completed', tone: 'completed', defaultCollapsed: true, selectable: false },
  { id: 'rejected', label: 'Rejected', tone: 'rejected', defaultCollapsed: true, selectable: false },
]

// ── State machine ────────────────────────────────────────────────────────
// pending → active (approve) / rejected (reject)
// active → rejected (unapprove)
// awaiting_closeout → rejected (unapprove) — completion happens via the
//   Closeout panel (Task 5b-13), not this dropdown.
// completed / rejected are terminal.
export const AUGMENTATION_ALLOWED_TRANSITIONS: AllowedTransitions = {
  pending: ['active', 'rejected'],
  awaiting_closeout: ['rejected'],
  active: ['rejected'],
  completed: [],
  rejected: [],
}

export const TRANSITIONS_REQUIRING_REASON = new Set<string>(['rejected'])
export const TRANSITIONS_WITH_OPTIONAL_REASON = new Set<string>()

// ── Small domain badges (report_kind / shift) ───────────────────────────────
// Deliberately not EmployeeStatusPill — that component's tone map
// (lib/employee-status-tone.ts) is tuned for employee/movement statuses, not
// this domain's report_kind/shift concepts.
function KindBadge({ kind }: { kind: AugmentationQueueRow['report_kind'] }) {
  const isAugmentation = kind === 'augmentation'
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium whitespace-nowrap ${
        isAugmentation ? 'bg-indigo-100 text-indigo-800' : 'bg-orange-100 text-orange-800'
      }`}
    >
      {isAugmentation ? 'Augmentation' : 'Temp Reduction'}
    </span>
  )
}

function ShiftBadge({ shift }: { shift: AugmentationQueueRow['shift'] }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium whitespace-nowrap ${
        shift === 'day' ? 'bg-amber-100 text-amber-800' : 'bg-indigo-100 text-indigo-800'
      }`}
    >
      {shift === 'day' ? 'Day' : 'Night'}
    </span>
  )
}

// "Nudged {date}" chip for stale pending rows (PR5c Task 5c-2). Uses
// fmtDateTime — an absolute PHT-pinned timestamp, not a relative "Xh ago"
// label — so it renders identically server- and client-side (no useEffect
// needed, unlike the discipline queue's NudgedAgoChip, which computes a
// relative label and therefore defers to a client-only effect).
function NudgedChip({ at }: { at: string }) {
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-700 whitespace-nowrap"
      title={`Stale-pending nudge sent ${formatPhtDateTime(at, 'medium')}`}
    >
      🔔 Nudged {formatPhtDateTime(at, 'medium')}
    </span>
  )
}

// ── Columns ──────────────────────────────────────────────────────────────
export const augmentationColumns: ColumnDef<AugmentationQueueRow>[] = [
  {
    id: '#',
    label: '#',
    width: '32px',
    className: 'w-8 text-xs text-gray-400 tabular-nums',
    thClassName: 'w-8',
    render: (_r, i) => i + 1,
  },
  {
    id: 'kind',
    label: 'Kind',
    width: '112px',
    render: (r) => (
      <div className="space-y-1">
        <KindBadge kind={r.report_kind} />
        <ShiftBadge shift={r.shift} />
      </div>
    ),
  },
  {
    id: 'site',
    label: 'Site',
    width: '170px',
    className: 'text-sm text-gray-700 w-[180px]',
    // Reachable on a phone: AugmentationQueueClient sets BOTH mobileViewToggle
    // and desktopCardView, so QueuePageShell's Cards/Table switch renders this
    // <td> at phone widths — StatusSection only hides the table below md when
    // mobileView === 'card'. TAP_MD reverts at md, so the desktop row is
    // unchanged. Site link.
    render: (r) => (
      <div>
        <Link
          href={`/dashboard/admin/clients/detachments/${r.detachment_id}`}
          className={cn(TAP_MD, 'block line-clamp-2 leading-tight break-words text-blue-700 hover:underline')}
        >
          {r.detachment_name}
        </Link>
        {r.tenant_name && <div className="mt-0.5 text-xs text-gray-500 line-clamp-1">{r.tenant_name}</div>}
      </div>
    ),
  },
  {
    id: 'guard',
    label: 'Guard',
    width: '200px',
    render: (r) =>
      r.guard_id && r.guard_name ? (
        <div className="flex items-start gap-2 min-w-[170px] max-w-[220px]">
          <GuardThumbnail id={r.guard_id} fullName={r.guard_name} photoUrl={null} size={28} className="mt-0.5 flex-shrink-0" />
          {/* Reachable on a phone: AugmentationQueueClient sets BOTH mobileViewToggle
              and desktopCardView, so QueuePageShell's Cards/Table switch renders this
              <td> at phone widths — StatusSection only hides the table below md when
              mobileView === 'card'. TAP_MD reverts at md, so the desktop row is
              unchanged. Guard link — the identical link in guard-movement-config.tsx
              (same shell, same flags) is already TAP_MD'd. */}
          <Link
            href={`/dashboard/admin/human-resources/employees/${r.guard_id}`}
            className={cn(TAP_MD, 'block text-sm font-medium text-blue-700 hover:text-blue-900 hover:underline line-clamp-2 leading-tight')}
          >
            {r.guard_name}
          </Link>
        </div>
      ) : (
        <span className="text-xs text-gray-500 italic">
          {r.guards_count} guard{r.guards_count === 1 ? '' : 's'}
        </span>
      ),
  },
  {
    id: 'covered',
    label: 'Covered',
    width: '170px',
    render: (r) =>
      r.covered_guard_id && r.covered_name ? (
        // Reachable on a phone: AugmentationQueueClient sets BOTH mobileViewToggle
        // and desktopCardView, so QueuePageShell's Cards/Table switch renders this
        // <td> at phone widths — StatusSection only hides the table below md when
        // mobileView === 'card'. TAP_MD reverts at md, so the desktop row is
        // unchanged. Covered-guard link.
        <Link
          href={`/dashboard/admin/human-resources/employees/${r.covered_guard_id}`}
          className={cn(TAP_MD, 'block text-sm text-blue-700 hover:text-blue-900 hover:underline line-clamp-2 leading-tight max-w-[180px]')}
        >
          {r.covered_name}
        </Link>
      ) : (
        <span className="text-xs text-gray-400 italic">
          {r.report_kind === 'augmentation' ? '(unmanned post)' : '—'}
        </span>
      ),
  },
  {
    id: 'range',
    label: 'Range',
    width: '150px',
    className: 'text-sm text-gray-900 w-[160px]',
    render: (r) => {
      const { dateRange, dayLabel } = fmtDateRangeParts(r.report_date, r.end_date)
      return (
        <div className="leading-tight">
          <div className="whitespace-nowrap">{dateRange}</div>
          {dayLabel && <div className="text-xs text-gray-500 mt-0.5 whitespace-nowrap">({dayLabel})</div>}
        </div>
      )
    },
  },
  {
    id: 'hrs',
    label: 'Hrs/day',
    width: '80px',
    className: 'text-sm text-gray-700 tabular-nums',
    render: (r) => (r.hours != null ? `${r.hours}h` : '—'),
  },
  {
    id: 'reason',
    label: 'Reason',
    className: 'max-w-[320px]',
    // ReasonCell line-clamps to 2 lines (~roughly the "60 chars" excerpt the
    // spec calls for) and opens a popover with the full text on click.
    render: (r) => <ReasonCell text={r.reason} />,
  },
  {
    id: 'filer',
    label: 'Filed by / at',
    width: '176px',
    className: 'w-[190px]',
    render: (r) => (
      <div className="text-xs text-gray-700 space-y-0.5">
        <div className="leading-tight whitespace-nowrap"><PhtDateTime value={r.created_at} preset="medium" /></div>
        <div className="text-[11px] text-gray-600 line-clamp-1">{r.filer_name}</div>
      </div>
    ),
  },
  {
    id: 'status',
    label: 'Status',
    width: '148px',
    className: 'w-36',
    render: (r) => (
      <div className="space-y-1">
        <StatusPill tone={r.state} block />
        {r.state === 'pending' && r.last_nudged_at && <NudgedChip at={r.last_nudged_at} />}
      </div>
    ),
  },
]

// ── Mobile / desktop-card fields ────────────────────────────────────────────
export const augmentationMobileFields: MobileFieldsConfig<AugmentationQueueRow> = {
  avatar: (r) => (r.guard_id && r.guard_name ? <GuardThumbnail id={r.guard_id} fullName={r.guard_name} photoUrl={null} size={40} /> : null),
  primary: (r, ctx) => {
    const { dateRange, dayLabel } = fmtDateRangeParts(r.report_date, r.end_date)
    return (
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {ctx?.renderStatus ? <span className="inline-block">{ctx.renderStatus(r)}</span> : <StatusPill tone={r.state} />}
          <KindBadge kind={r.report_kind} />
          <ShiftBadge shift={r.shift} />
          {r.state === 'pending' && r.last_nudged_at && <NudgedChip at={r.last_nudged_at} />}
        </div>
        <div className="text-sm font-medium text-gray-900 leading-snug">
          {r.detachment_name}
          {r.tenant_name && <span className="text-gray-500 font-normal"> · {r.tenant_name}</span>}
        </div>
        <div className="text-sm font-normal text-gray-700 leading-snug">
          {r.guard_id && r.guard_name ? r.guard_name : `${r.guards_count} guard${r.guards_count === 1 ? '' : 's'}`}
          {r.covered_name && <span className="text-gray-500"> · covers {r.covered_name}</span>}
        </div>
        <div className="text-sm font-normal text-gray-600 tabular-nums">
          {dateRange}
          {dayLabel && <span className="text-xs text-gray-500 ml-1.5">({dayLabel})</span>}
          {r.hours != null && <span className="text-xs text-gray-500 ml-1.5">· {r.hours}h/day</span>}
        </div>
      </div>
    )
  },
  // Primary owns the full card surface; secondary intentionally renders nothing.
  secondary: () => null,
}

// ── Filters ──────────────────────────────────────────────────────────────
// Base config; AugmentationQueueClient (the 'use client' wrapper) augments
// this with the interactive date-range `extraSlots` before handing it to
// QueuePageShell — mirrors how GuardRequestClient augments mobileFields.actions.
export const augmentationFilterConfig: FilterBarConfig = {
  typePills: [
    { id: 'augmentation', label: 'Augmentation' },
    { id: 'temporary_reduction', label: 'Temp Reduction' },
  ],
  detachmentPicker: { detLabel: 'Detachment', detSubLabel: 'Filter by detachment', clearable: true },
  controlsOnTop: true,
}
