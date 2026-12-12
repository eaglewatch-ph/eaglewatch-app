'use client'

// app/dashboard/reports/admin/sa-payroll/queue-config.tsx
//
// Row type, status taxonomy, and column / mobile-card renderers for the SA
// Payroll Approval queue. A 'use client' module because the renderers are
// functions held on the QueuePageConfig — passing them across an RSC boundary
// would crash at SSR (CLAUDE.md: "RSC serialization boundary check").

import Link from 'next/link'
import DayProgressCell from './DayProgressCell'
import type { DayProgress } from '@/lib/sa-payroll/queue-day-progress'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import StatusPill from '@/components/admin/queue-page/StatusPill'
import { fmtDate } from '@/lib/movements/format'
import { formatHours, isHoursPending, isSubmittedEarly, type SaPayrollSection } from '@/lib/sa-payroll/queue'
import SaPayrollRowActions from './SaPayrollRowActions'
import type { PendingCorrectionsInfo, QueueVerification, RefusedSubmitInfo } from '@/lib/sa-payroll/queue-signals'
import { fixAppliedLabel, waitingFixLabel } from '@/lib/sa-payroll/corrections/waiting-links'
import type { ColumnDef, MobileFieldsConfig, MobileFieldsContext, StatusTaxonomyEntry } from '@/components/admin/queue-page/types'
import type { ColumnDef as CsvColumnDef } from '@/lib/dashboard/csv-export'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { phtDateOf } from '@/lib/datetime/pht'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import OnDutyNowPill from '@/components/sa-payroll/OnDutyNowPill'

export { toQueueVerification, type PendingCorrectionsInfo, type QueueVerification, type RefusedSubmitInfo } from '@/lib/sa-payroll/queue-signals'

export const DETAIL_BASE = '/dashboard/reports/admin/sa-payroll'

/**
 * Hours computed live from the SA's sound-offs for a period they have NOT
 * submitted. The stored bucket columns are only written at submit time, so this
 * is the only way to see what a draft is worth — and `openDuties` is usually the
 * answer to "why hasn't this SA submitted": an unpaired Start blocks submission
 * outright.
 */
export type ProvisionalTotals = {
  mcdo: number
  operation: number
  admin: number
  total: number
  /** Real open duties only — a Start the SA is still on shift for is not counted. */
  openDuties: number
  /** ISO of the Start the SA is still on shift for (under 24h), or null. */
  onDutyNowAt?: string | null
}

export type SaPayrollRow = {
  id: string
  queue_status: SaPayrollSection
  sa_id: string
  sa_name: string | null
  sa_guard_code: string | null
  payroll_period_id: string | null
  period_code: string | null
  period_start: string | null
  period_end: string | null
  period_deadline: string | null
  total_mcdo_hours: number
  total_operation_hours: number
  total_admin_hours: number
  total_hours: number
  submitted_at: string | null
  reviewed_at: string | null
  reviewer_id: string | null
  reviewer_name: string | null
  reviewer_notes: string | null
  /** Null when not computed (a submitted row, or provisional totals switched off). */
  provisional: ProvisionalTotals | null
  /** Pending rows only: null = verified unchanged (or not checked); see lib/sa-payroll/approval-check.ts. */
  verification?: QueueVerification | null
  /** Pending rows only: my ticked days of the period (ticks only; stale ones show on the detail page). null = unknown, undefined = not applicable. */
  dayProgress?: DayProgress | null
  /** Draft rows only: the SA's latest Submit was refused (lib/sa-payroll/submit-attempts.ts). */
  refusedSubmit?: RefusedSubmitInfo | null
  /** Draft rows only: the refused-Submit history could not be read, so no pill does not mean "never refused". */
  refusalsUnavailable?: boolean
  /** Waiting SA correction requests whose target day is in this row's period (any status); null = none, or unknown (see pendingUnavailable). */
  pendingCorrections?: PendingCorrectionsInfo | null
  /** The waiting-requests read failed: the page shows ONE line above the table, rows show no pill, the CSV says 'unknown'. */
  pendingUnavailable?: boolean
  /** APPLIED sound-off fixes whose duty is in this row's period (reverted fixes do not count). */
  fixesApplied?: number
  /** The applied-fix count could not be read (or the row has no period id): `fixesApplied` is 0 but means UNKNOWN. The page shows ONE line, rows show no pill, the CSV says 'unknown'. */
  fixesUnavailable?: boolean
}

// Section order = reviewer priority, so the section needing a decision is first.
//
// The draft section is deliberately NOT `defaultCollapsed`, even though it is the
// biggest and least actionable: StatusSection seeds its collapsed state ONCE from
// `defaultCollapsed` (useState initialiser) and the section stays mounted across
// the soft navigations that filtering uses. A collapsed default therefore swallows
// its own search results — clicking the "Never submitted, past deadline" pill,
// whose matches are all drafts, rendered an apparently empty page. Pagination is
// what makes the volume tolerable instead; anyone who wants it out of the way can
// collapse it themselves.
export const SA_PAYROLL_TAXONOMY: StatusTaxonomyEntry[] = [
  {
    id: 'pending',
    label: 'Pending review',
    tone: 'pending',
    definition: 'Submitted by the SA and waiting for a supervisor/admin decision.',
    emptyTitle: 'Nothing waiting for review',
    emptyBody: 'Every submitted SA payroll DMC has been decided.',
  },
  {
    id: 'approved',
    label: 'Approved',
    tone: 'approved',
    definition: 'Approved for payroll. The SA can no longer edit the DMC.',
    // Bulk Approve / Deny only act on pending DMCs (the server re-asserts it), so
    // checkboxes here would only produce skipped rows.
    selectable: false,
  },
  {
    id: 'denied',
    label: 'Denied',
    tone: 'denied',
    definition: 'Rejected by a reviewer. See the reviewer notes on the DMC.',
    selectable: false,
  },
  {
    id: 'draft',
    label: 'Draft — not submitted',
    tone: 'draft',
    definition:
      'Opened by the SA (or sent back for correction) but never submitted. Stored hour totals are only written on submit, so these show a provisional figure computed live from sound-offs.',
    // No bulk-select: a draft cannot be approved (there is nothing submitted to
    // approve), so offering checkboxes here would only produce skipped rows.
    selectable: false,
    emptyTitle: 'No unsubmitted drafts',
    emptyBody: 'Every SA has submitted a DMC for the periods they opened.',
  },
]

const LABEL_BY_SECTION: Record<SaPayrollSection, string> = {
  pending: 'Pending',
  approved: 'Approved',
  denied: 'Denied',
  draft: 'Draft',
}

/**
 * The non-interactive status pill.
 *
 * Exported because the shell REPLACES the whole `status` column with the parent's
 * `renderStatus` whenever one is wired — a column-level fallback never runs. So
 * `renderStatus` has to return this itself for rows with no legal transition
 * (drafts), or their Status cell renders empty.
 */
export function SaPayrollStatusPill({ row, block }: { row: SaPayrollRow; block?: boolean }) {
  return <StatusPill tone={row.queue_status} label={LABEL_BY_SECTION[row.queue_status]} block={block} />
}

/** Is this draft past its period's DMC submission deadline? Drives the "overdue"
 *  badge — the same predicate the `overdue` lens filters on server-side. */
export function isOverdueDraft(row: SaPayrollRow, todayPht: string): boolean {
  return row.submitted_at === null && !!row.period_deadline && row.period_deadline < todayPht
}

/** Pick the value to show in an hours cell: the stored total for a submitted
 *  DMC, the provisional one for a draft, or nothing. */
function hoursValue(
  row: SaPayrollRow,
  field: 'mcdo' | 'operation' | 'admin' | 'total',
): { value: number; provisional: boolean } | null {
  if (!isHoursPending(row)) {
    const stored = {
      mcdo: row.total_mcdo_hours,
      operation: row.total_operation_hours,
      admin: row.total_admin_hours,
      total: row.total_hours,
    }[field]
    return { value: stored, provisional: false }
  }
  if (!row.provisional) return null
  return { value: row.provisional[field], provisional: true }
}

const PROVISIONAL_TITLE =
  'Provisional — computed live from this SA’s sound-offs and activities. Not submitted, so nothing is stored on the DMC yet.'

/** One hours cell. A draft's stored column is genuinely 0.00 (the totals are only
 *  written by submitPayrollForApproval), so printing that would claim the SA
 *  worked zero hours; the provisional figure is shown in italics instead, and an
 *  em-dash only when there is nothing computed at all. */
function HoursCell({
  row,
  field,
  strong,
}: {
  row: SaPayrollRow
  field: 'mcdo' | 'operation' | 'admin' | 'total'
  strong?: boolean
}) {
  const v = hoursValue(row, field)
  if (!v) {
    return (
      <span className="text-gray-300" title="Hour totals are computed when the SA submits this DMC.">
        —
      </span>
    )
  }
  if (v.provisional) {
    return (
      <span
        className={`tabular-nums italic text-gray-400 ${strong ? 'font-semibold' : ''}`}
        title={PROVISIONAL_TITLE}
      >
        {formatHours(v.value)}
      </span>
    )
  }
  return <span className={strong ? 'font-semibold tabular-nums' : 'tabular-nums'}>{formatHours(v.value)}</span>
}

function PeriodCell({ row }: { row: SaPayrollRow }) {
  if (!row.period_code && !row.period_start) {
    return <span className="text-amber-700" title="This DMC has no payroll period attached.">No period</span>
  }
  return (
    <div className="min-w-0">
      <span className="font-medium text-gray-900">{row.period_code ?? '—'}</span>
      <span className="block text-[11px] leading-tight text-gray-500 truncate">
        {row.period_start ? fmtDate(row.period_start) : '—'} → {row.period_end ? fmtDate(row.period_end) : '—'}
      </span>
    </div>
  )
}

/** An unpaired Start (or orphan End) makes Submit impossible for the SA, so it is
 *  the actual reason a draft is stuck. Worth showing next to "Overdue" — chasing
 *  the SA is pointless until the sound-off is fixed. */
function OpenDutyBadge({ row }: { row: SaPayrollRow }) {
  const n = row.provisional?.openDuties ?? 0
  const onDutyAt = row.provisional?.onDutyNowAt ?? null
  if (n === 0 && !onDutyAt) return null
  return (
    <>
      {n > 0 && (
        <span
          className="mt-0.5 inline-flex whitespace-nowrap rounded bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800"
          title={`${n} incomplete ${n === 1 ? 'duty' : 'duties'} (a Start with no End, or an End with no Start). The SA cannot submit until every duty is paired.`}
        >
          {n} open {n === 1 ? 'duty' : 'duties'}
        </span>
      )}
      {onDutyAt && <OnDutyNowPill at={onDutyAt} className="mt-0.5 whitespace-nowrap text-[11px]" />}
    </>
  )
}

const fmtH = (h: number) => `${h.toFixed(1)}h`

function VerificationPill({ row }: { row: SaPayrollRow }) {
  const v = row.verification
  if (!v) return null
  if (v.kind === 'changed') {
    return (
      <span
        className="mt-0.5 inline-flex whitespace-nowrap rounded bg-rose-50 px-1.5 py-0.5 text-[11px] font-medium text-rose-700"
        title="A sound-off, inspection, activity, incident, cover-up or payroll setting changed after the SA submitted. Approving is blocked — send it back so the SA re-submits."
      >
        Changed after submit · {fmtH(v.storedHours)} → {fmtH(v.currentHours)}
      </span>
    )
  }
  return (
    <span
      className="mt-0.5 inline-flex whitespace-nowrap rounded bg-gray-100 px-1.5 py-0.5 text-[11px] font-medium text-gray-700"
      title={v.kind === 'legacy'
        ? 'Submitted before change-checking existed — send it back so the SA re-submits.'
        : "Couldn't re-check this DMC's inputs right now. Approving re-checks first."}
    >
      Not verified
    </span>
  )
}

function RefusedSubmitPill({ row }: { row: SaPayrollRow }) {
  const r = row.refusedSubmit
  if (!r) return null
  const n = r.openDutyCount
  return (
    <Link
      href={r.href}
      className={cn('mt-0.5 inline-flex items-center whitespace-nowrap rounded bg-red-50 px-1.5 py-0.5 text-[11px] font-medium text-red-700 hover:underline', TAP_MD)}
      title={`The SA tried to submit ${formatPhtDateTime(r.at, 'medium')} and was refused: ${n === 0 ? 'still on duty (Start under 24h old, no End yet)' : `${n ?? 'some'} incomplete ${n === 1 ? 'duty' : 'duties'}`}. Open the Open duties tab to see which.`}
    >
      Submit refused{n === 0 ? ' · on duty' : n !== null ? ` · ${n} open` : ''}
    </Link>
  )
}

/** A fix the SA asked for is waiting on a reviewer. One pill per row (a count when several), linking to that SA's waiting requests. */
function WaitingFixPill({ row }: { row: SaPayrollRow }) {
  const p = row.pendingCorrections
  if (!p) return null
  return (
    <Link
      href={p.href}
      className={cn('mt-0.5 inline-flex items-center whitespace-nowrap rounded bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-800 hover:underline', TAP_MD)}
      title="A Security Assistant asked for a sound-off fix in this period. Open the Corrections tab to decide it."
    >
      {waitingFixLabel(p.count)}
    </Link>
  )
}

/** A sound-off fix was applied in this row's period. Links to the DMC page's fixes card. Hidden when the count is unknown (the page shows one line instead). */
function FixAppliedPill({ row }: { row: SaPayrollRow }) {
  const n = row.fixesApplied ?? 0
  if (n < 1 || row.fixesUnavailable) return null
  return (
    <Link
      href={`${DETAIL_BASE}/${row.id}#fixes`}
      className={cn('mt-0.5 inline-flex items-center whitespace-nowrap rounded bg-green-50 px-1.5 py-0.5 text-[11px] font-medium text-green-800 hover:underline', TAP_MD)}
      title="A sound-off in this period was corrected. Open the DMC to see what changed."
    >
      {fixAppliedLabel(n)}
    </Link>
  )
}

function RefusalsUnknownPill({ row }: { row: SaPayrollRow }) {
  if (!row.refusalsUnavailable || row.refusedSubmit || row.submitted_at) return null
  return (
    <span
      className="mt-0.5 inline-flex whitespace-nowrap rounded bg-gray-100 px-1.5 py-0.5 text-[11px] font-medium text-gray-700"
      title="Couldn't read this SA's Submit history right now, so we can't say whether they tried to submit and were refused."
    >
      Refusals unknown
    </span>
  )
}

/** Amber flag on a submitted row whose SA submitted before the period ended (any section, decided rows included). */
function SubmittedEarlyPill({ row }: { row: SaPayrollRow }) {
  if (!isSubmittedEarly(row)) return null
  return (
    <span
      className="mt-0.5 inline-flex whitespace-nowrap rounded bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800"
      title={`Submitted on ${fmtDate(phtDateOf(row.submitted_at!))}, before this period ended on ${fmtDate(row.period_end)}. Later duties may be missing. Check with the SA.`}
    >
      Submitted early
    </span>
  )
}

function SubmittedCell({ row, todayPht }: { row: SaPayrollRow; todayPht: string }) {
  if (row.submitted_at) {
    return (
      <div className="flex flex-col items-center">
        <span className="whitespace-nowrap text-xs text-gray-600"><PhtDateTime value={row.submitted_at} preset="medium" /></span>
        <SubmittedEarlyPill row={row} />
        {row.queue_status === 'pending' && <VerificationPill row={row} />}
        <WaitingFixPill row={row} />
        <FixAppliedPill row={row} />
      </div>
    )
  }
  return (
    <div className="flex flex-col items-center">
      {isOverdueDraft(row, todayPht) ? (
        <span
          className="inline-flex whitespace-nowrap rounded bg-rose-50 px-1.5 py-0.5 text-xs font-medium text-rose-700"
          title={`Never submitted — the DMC submission date for this period was ${fmtDate(row.period_deadline)}.`}
        >
          Overdue
        </span>
      ) : (
        <span className="text-xs text-gray-300">Not submitted</span>
      )}
      <OpenDutyBadge row={row} />
      <RefusedSubmitPill row={row} />
      <RefusalsUnknownPill row={row} />
      <WaitingFixPill row={row} />
      <FixAppliedPill row={row} />
    </div>
  )
}

/** Test seam: render the Submitted cell without the shell. */
export const SubmittedCellForTest = SubmittedCell

export type ColumnOpts = {
  todayPht: string
  /** Route a decision through the shell's onTransition + reason dialog. */
  dispatch: (rowId: string, from: string, to: string) => void
  canReview: boolean
  /** Every employee id the viewer IS; decision controls are hidden on their own DMCs. */
  ownSaIds: string[]
}

export function buildSaPayrollColumns(opts: ColumnOpts): ColumnDef<SaPayrollRow>[] {
  const { todayPht, dispatch, canReview, ownSaIds } = opts
  return [
    {
      id: 'sa',
      label: 'Security Assistant',
      sortable: { key: 'sa_name', kind: 'text' },
      render: (row) => (
        <div className="min-w-0">
          <Link
            href={`${DETAIL_BASE}/${row.id}`}
            className={cn('inline-flex items-center md:inline font-medium text-gray-900 hover:text-blue-700 hover:underline', TAP_MD)}
          >
            {row.sa_name ?? 'Unknown SA'}
          </Link>
          <span className="block text-xs text-gray-400">{row.sa_guard_code ?? '—'}</span>
        </div>
      ),
    },
    {
      id: 'period',
      width: '180px',
      label: 'Period',
      sortable: { key: 'period_start', kind: 'date' },
      render: (row) => <PeriodCell row={row} />,
    },
    {
      id: 'mcdo',
      width: '74px',
      label: 'McDo',
      className: 'text-center',
      thClassName: 'text-center',
      sortable: { key: 'total_mcdo_hours', kind: 'number' },
      render: (row) => <HoursCell row={row} field="mcdo" />,
    },
    {
      id: 'operation',
      width: '104px',
      label: 'Operation',
      className: 'text-center',
      thClassName: 'text-center',
      sortable: { key: 'total_operation_hours', kind: 'number' },
      render: (row) => <HoursCell row={row} field="operation" />,
    },
    {
      id: 'admin',
      width: '74px',
      label: 'Admin',
      className: 'text-center',
      thClassName: 'text-center',
      sortable: { key: 'total_admin_hours', kind: 'number' },
      render: (row) => <HoursCell row={row} field="admin" />,
    },
    {
      id: 'total',
      width: '78px',
      label: 'Total',
      className: 'text-center',
      thClassName: 'text-center',
      sortable: { key: 'total_hours', kind: 'number' },
      render: (row) => <HoursCell row={row} field="total" strong />,
    },
    {
      id: 'submitted',
      width: '132px',
      label: 'Submitted',
      className: 'text-center',
      thClassName: 'text-center',
      sortable: { key: 'submitted_at', kind: 'date' },
      render: (row) => <SubmittedCell row={row} todayPht={todayPht} />,
    },
    {
      id: 'reviewed',
      width: '130px',
      label: 'Reviewed',
      className: 'text-center',
      thClassName: 'text-center',
      sortable: { key: 'reviewed_at', kind: 'date' },
      render: (row) =>
        row.reviewed_at ? (
          <div className="min-w-0">
            <span className="whitespace-nowrap text-xs text-gray-600"><PhtDateTime value={row.reviewed_at} preset="medium" /></span>
            <span className="block truncate text-xs text-gray-400">{row.reviewer_name ?? '—'}</span>
          </div>
        ) : (
          <span className="text-xs text-gray-300">—</span>
        ),
    },
    {
      id: 'dayReviews',
      width: '110px',
      label: 'Days reviewed',
      className: 'text-center',
      thClassName: 'text-center',
      render: (row) => <DayProgressCell progress={row.queue_status === 'pending' ? row.dayProgress : undefined} />,
    },
    {
      id: 'status',
      width: '112px',
      label: 'Status',
      className: 'text-center',
      thClassName: 'text-center',
      // The shell swaps this for `renderStatus` (StatusInlineSelect) when the
      // parent wires one; this static pill is what a read-only viewer sees.
      render: (row, _i, ctx) => ctx?.renderStatus?.(row) ?? <SaPayrollStatusPill row={row} block />,
    },
    {
      id: 'actions',
      width: '56px',
      label: '',
      nonHideable: true,
      className: 'text-right',
      render: (row) => <SaPayrollRowActions row={row} dispatch={dispatch} canReview={canReview && !ownSaIds.includes(row.sa_id)} />,
    },
  ]
}

export function buildSaPayrollMobileFields(opts: ColumnOpts): MobileFieldsConfig<SaPayrollRow> {
  const { todayPht, dispatch, canReview, ownSaIds } = opts
  return {
    primary: (row) => (
      <Link
        href={`${DETAIL_BASE}/${row.id}`}
        className={cn('inline-flex items-center md:inline font-medium text-gray-900 hover:underline', TAP_MD)}
      >
        {row.sa_name ?? 'Unknown SA'}
      </Link>
    ),
    // Just the period code + guard code here — MobileCard lays `secondary` out
    // beside `primary`, so putting the full date range on this line squeezed the
    // SA's name into a three-line wrap on a 390px card. The range moves to `body`.
    secondary: (row) => (
      <span className="text-xs text-gray-500">
        {row.period_code ?? 'No period'}
        {row.sa_guard_code ? ` · ${row.sa_guard_code}` : ''}
      </span>
    ),
    body: (row) => (
      <div className="space-y-1 text-xs text-gray-600">
        {row.period_start && (
          <p className="text-gray-500">
            {fmtDate(row.period_start)} → {fmtDate(row.period_end)}
          </p>
        )}
        <div className="flex flex-wrap gap-x-3 gap-y-0.5">
          <span>McDo <HoursCell row={row} field="mcdo" /></span>
          <span>Operation <HoursCell row={row} field="operation" /></span>
          <span>Admin <HoursCell row={row} field="admin" /></span>
          <span className="text-gray-900">Total <HoursCell row={row} field="total" strong /></span>
        </div>
        {isHoursPending(row) && (
          <p className="text-gray-400">
            {row.provisional
              ? 'Provisional — computed from sound-offs, not yet submitted.'
              : 'Hour totals are computed when the SA submits.'}
          </p>
        )}
      </div>
    ),
    footer: (row, ctx?: MobileFieldsContext<SaPayrollRow>) => (
      <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500">
        {ctx?.renderStatus?.(row) ?? <SaPayrollStatusPill row={row} />}
        {row.submitted_at ? (
          <span>Submitted <PhtDateTime value={row.submitted_at} preset="medium" /></span>
        ) : isOverdueDraft(row, todayPht) ? (
          <span className="font-medium text-rose-700">Overdue — deadline {fmtDate(row.period_deadline)}</span>
        ) : (
          <span>Not submitted</span>
        )}
        <OpenDutyBadge row={row} />
        <SubmittedEarlyPill row={row} />
        {row.queue_status === 'pending' && <VerificationPill row={row} />}
        <RefusedSubmitPill row={row} />
        <RefusalsUnknownPill row={row} />
        <WaitingFixPill row={row} />
        <FixAppliedPill row={row} />
        {row.queue_status === 'pending' && row.dayProgress !== undefined && <span>Reviewed by you: <DayProgressCell progress={row.dayProgress} /></span>}
        {row.reviewed_at && <span>· Reviewed <PhtDateTime value={row.reviewed_at} preset="medium" /></span>}
      </div>
    ),
    actions: (row) => <SaPayrollRowActions row={row} dispatch={dispatch} canReview={canReview && !ownSaIds.includes(row.sa_id)} />,
  }
}

/**
 * CSV columns. Built here (a client module) so the `field` accessors stay on the
 * client side of the boundary — a function prop passed from a Server Component
 * is not serializable and crashes at SSR render.
 *
 * A draft exports its PROVISIONAL total with a marker column rather than an empty
 * cell, so a spreadsheet reader can tell "not computed" from "computed but not
 * submitted" — the distinction the whole feature exists to make.
 */
export const SA_PAYROLL_CSV_COLUMNS: CsvColumnDef<SaPayrollRow>[] = [
  { label: 'Security Assistant', field: (r) => r.sa_name ?? '' },
  { label: 'Guard code', field: (r) => r.sa_guard_code ?? '' },
  { label: 'Period', field: (r) => r.period_code ?? '' },
  { label: 'Period start', field: (r) => r.period_start ?? '' },
  { label: 'Period end', field: (r) => r.period_end ?? '' },
  { label: 'Status', field: (r) => LABEL_BY_SECTION[r.queue_status] ?? r.queue_status },
  { label: 'Hours are', field: (r) => (isHoursPending(r) ? (r.provisional ? 'provisional' : 'not computed') : 'submitted') },
  { label: 'McDo hours', field: (r) => csvHours(r, 'mcdo') },
  { label: 'Operation hours', field: (r) => csvHours(r, 'operation') },
  { label: 'Admin hours', field: (r) => csvHours(r, 'admin') },
  { label: 'Total hours', field: (r) => csvHours(r, 'total') },
  { label: 'Open duties', field: (r) => (r.provisional ? r.provisional.openDuties : '') },
  { label: 'Inputs since submit', field: (r) => csvInputsSinceSubmit(r) },
  { label: 'Last refused Submit', field: (r) => csvLastRefusedSubmit(r) },
  { label: 'Correction requests waiting', field: (r) => csvCorrectionRequestsWaiting(r) },
  { label: 'Fixes applied', field: (r) => csvFixesApplied(r) },
  // Still on shift (Start under 24h, no End) — deliberately NOT counted in 'Open duties'.
  { label: 'On duty now since', field: (r) => (r.provisional?.onDutyNowAt ? formatPhtDateTime(r.provisional.onDutyNowAt, 'medium') : '') },
  { label: 'Submitted at', field: (r) => (r.submitted_at ? formatPhtDateTime(r.submitted_at, 'medium') : '') },
  { label: 'Submitted early', field: (r) => (isSubmittedEarly(r) ? 'Yes' : 'No') },
  { label: 'Reviewed at', field: (r) => (r.reviewed_at ? formatPhtDateTime(r.reviewed_at, 'medium') : '') },
  { label: 'Reviewer', field: (r) => r.reviewer_name ?? '' },
  { label: 'Reviewer notes', field: (r) => r.reviewer_notes ?? '' },
]

/** Mirrors the Submitted cell's VerificationPill. A verdict that could not be read
 *  exports as 'not verified' (the pill's wording), never blank or 'unchanged'. */
export function csvInputsSinceSubmit(r: SaPayrollRow): string {
  if (r.queue_status !== 'pending' || !r.submitted_at) return ''
  const v = r.verification
  if (!v) return 'unchanged'
  if (v.kind === 'changed') return `changed (${fmtH(v.storedHours)} → ${fmtH(v.currentHours)})`
  return 'not verified'
}

/** Mirrors RefusedSubmitPill / RefusalsUnknownPill. A draft whose Submit history
 *  could not be read exports 'Refusals unknown' — a failed read is never blank. */
export function csvLastRefusedSubmit(r: SaPayrollRow): string {
  const x = r.refusedSubmit
  if (x) return `${formatPhtDateTime(x.at, 'medium')}${x.openDutyCount !== null ? ` (${x.openDutyCount} open)` : ''}`
  if (r.refusalsUnavailable && !r.submitted_at) return 'Refusals unknown'
  return ''
}

/** Mirrors WaitingFixPill: the count of waiting SA requests targeting this period, or 'unknown' when the read failed (never a silent 0). */
export function csvCorrectionRequestsWaiting(r: SaPayrollRow): string {
  if (r.pendingUnavailable) return 'unknown'
  return String(r.pendingCorrections?.count ?? 0)
}

/** Mirrors FixAppliedPill: applied sound-off fixes whose duty is in this row's period, or 'unknown' when the count could not be read (never a silent 0). */
export function csvFixesApplied(r: SaPayrollRow): string {
  if (r.fixesUnavailable !== false || r.fixesApplied === undefined) return 'unknown'
  return String(r.fixesApplied)
}

function csvHours(row: SaPayrollRow, field: 'mcdo' | 'operation' | 'admin' | 'total'): string {
  const v = hoursValue(row, field)
  return v ? formatHours(v.value) : ''
}
