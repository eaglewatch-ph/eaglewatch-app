// app/dashboard/admin/deployment/expiring-files/overview/ExpiredHistorySection.tsx
// Server component — "Expired documents — monthly history": running expired
// backlog as of each month-end (Jan 2026 → current month), one row per doc
// type + a Total row + a month-over-month change row. Data from the
// doc201_expired_history RPC via loadExpiredHistory. Closed months are saved at
// month-end (lock icon in the header) and no longer change; months before the
// renewal-ledger launch (Jul 2026) are minimums — marked with * and footnoted.
//
// This file owns the CARD: heading, description, the target-setting chips and
// the estimate footnote. The table body, the sparkline, the CSV export and the
// document filter chips live in the ExpiredHistoryTable client island
// (§3e item 11) — the toggle is local state that must move Total, Change, the
// sparkline, the CSV and the goal lines together, and none of that needs new
// data.
//
// Three things this section carries beyond the raw series:
//
//  • SCOPE. `scope` renders the same table for ONE detachment — on the
//    detachment 201 page, and on Overview when ?detachment= is set. When
//    scoped, `companyTotals` draws a comparison row so the site's share of the
//    org backlog is legible without leaving the page.
//
//  • TARGETS. The owner-set backlog goal and its expiring-soon sibling
//    (app_settings, see lib/doc201/backlog-target.ts) as reference lines on the
//    sparkline plus a row each under Change. COMPANY-WIDE ONLY: they measure
//    the whole workforce, so showing them against a scoped series would compare
//    a number to a different population. Per-detachment targets have their own
//    settings surface (§3e item 2) and arrive through `scopedTarget`.
//
//  • The footnote, which explains how months are counted (frozen at month-end,
//    status as of then, the current month as of today) and why pre-Jul 2026
//    months are minimums. That is a property of the RPC's method and so belongs
//    to the card rather than to any one view of it.
import { type Doc201GridKey } from '@/lib/doc201/expiry'
import {
  DOC201_HISTORY_EXACT_FROM_MONTH, type ExpiredHistoryData,
} from '@/lib/doc201/expired-history'
import { type Doc201BacklogTarget } from '@/lib/doc201/backlog-target'
import ExpiredHistoryTable, { type ExpiredHistoryView } from './ExpiredHistoryTable'
import BacklogTargetControl from './BacklogTargetControl'
import SectionCard from './SectionCard'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export interface ExpiredHistoryScope {
  detachmentId: string
  detachmentName: string
}

export default function ExpiredHistorySection({
  data,
  today,
  typeIdByKey,
  view = 'all',
  initialYear,
  initialYearExplicit = false,
  scope = null,
  companyTotals = null,
  target = null,
  expiringTarget = null,
  expiringByType = null,
  scopedTarget = null,
  canEditTarget = false,
  recordsHref = '',
  showByDetachmentLink = false,
  canEdit = false,
}: {
  data: ExpiredHistoryData | null
  today: string // YYYY-MM-DD
  /** document_types.id per grid key — lets a doc-type row label deep-link
   *  into All records. LESC has no document_types row (it lives on
   *  employees), so it stays plain text — same split FreshnessNote /
   *  DueByMonthSection make. */
  typeIdByKey: Partial<Record<Doc201GridKey, string>>
  /** Initial document-filter view (all, lesc, clearances, clinic, neuro, drug), from `?hist=`. */
  view?: ExpiredHistoryView
  /** Initial year shown, from `?hy=`; the table falls back to the default year when absent or not on the axis. */
  initialYear?: string
  /** True when `initialYear` came from a valid `?hy=` (the user chose it). */
  initialYearExplicit?: boolean
  /** Set to render the series for ONE detachment. Null = company-wide. */
  scope?: ExpiredHistoryScope | null
  /** Company-wide Total series, same months, for the comparison row. Only
   *  meaningful (and only rendered) when `scope` is set. */
  companyTotals?: number[] | null
  /** Owner-set company-wide backlog goal. Ignored when `scope` is set. */
  target?: Doc201BacklogTarget | null
  /** Owner-set company-wide expiring-soon goal. Ignored when `scope` is set. */
  expiringTarget?: Doc201BacklogTarget | null
  /** Documents due within 30 days per doc type as of today (loadExpiringStrip)
   *  — the measured figure the expiring goal is scored against. */
  expiringByType?: Partial<Record<Doc201GridKey, number>> | null
  /** This detachment's own backlog target (§3e item 2). Used INSTEAD of
   *  `target` when scoped — that is the whole point of per-detachment targets:
   *  the Target row and the goal line light up on a scoped table without the
   *  company-wide number ever being compared to one site's population. */
  scopedTarget?: Doc201BacklogTarget | null
  /** Whether this viewer may set/clear the targets (deployment section edit). */
  canEditTarget?: boolean
  /** Base href for the doc-type row deep links into All records. Defaults to
   *  a same-page query (`?tab=records…`), which is right on Overview. The
   *  detachment 201 page passes the absolute Overview path instead, because a
   *  bare `?` there would reload the detachment page with unknown params.
   *
   *  Whatever is passed must ALREADY carry the scope (`&detachment=<id>`) when
   *  scoped — a scoped table linking into an unscoped All records is exactly
   *  the silent-widening bug PR 1 existed to kill. */
  recordsHref?: string
  /** Overview only: a "See by detachment" link under the description. A frozen month from November 2026 on opens its saved list (the month-end
   *  list page); earlier months are totals only (no document identities were kept), so the follow-up they offer is the CURRENT backlog, site by site.
   *  The detachment 201 page leaves this off. */
  showByDetachmentLink?: boolean
  /** May rebuild an unsaved month-end list (deployment section edit + admin tier). Off by default: the detachment page's viewers see the note only. */
  canEdit?: boolean
}) {
  const isScoped = !!scope
  // Company-wide targets never travel onto a scoped table; a scoped table gets
  // the site's own target instead, or nothing.
  const effectiveTarget = isScoped ? scopedTarget : target
  const effectiveExpiringTarget = isScoped ? null : expiringTarget

  const heading = isScoped
    ? 'Expired documents — monthly history at this detachment'
    : 'Expired documents — monthly history'

  return (
    <SectionCard
      title={heading}
      description={
        <p>
          Running expired-document backlog among the workforce that was active
          {isScoped ? ` assigned to ${scope!.detachmentName}` : ''} as of each month-end.
          Closed months are saved and no longer change; the current month reads as of today.
          {showByDetachmentLink && (
            <>
              {' '}
              {/* tap-ok: inline prose link mid-sentence; a 44px box would break the paragraph's flow */}
              <a href="#by-detachment" className="font-medium text-link hover:underline">See by detachment</a>
              {' '}for who is expired today.
            </>
          )}
        </p>
      }
    >
      {/* The target controls sit on the LEFT, under the description, rather
          than in the right-hand group with the export and sparkline. Two
          reasons: that group already wraps to its own line on a laptop, and
          a right-anchored popover opening from a wrapped group lands under
          the sidebar (measured: x=81 against a 240px sidebar). Here it opens
          leftward into the content area at every width. It also reads better
          beside the sentence describing what the table counts. */}
      <div>
        {!isScoped && data && data.months.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <BacklogTargetControl
              kind="backlog"
              target={target}
              canEdit={canEditTarget}
              defaultMonth={data.months[data.months.length - 1]}
            />
            <BacklogTargetControl
              kind="expiring"
              target={expiringTarget}
              canEdit={canEditTarget}
              defaultMonth={data.months[data.months.length - 1]}
            />
          </div>
        )}
      </div>

      {!data || data.months.length === 0 ? (
        <p className="mt-3 text-xs text-muted-foreground">History is unavailable right now.</p>
      ) : (
        <>
          <ExpiredHistoryTable
            label={heading}
            data={data}
            today={today}
            typeIdByKey={typeIdByKey}
            initialView={view}
            initialYear={initialYear}
            initialYearExplicit={initialYearExplicit}
            isScoped={isScoped}
            companyTotals={companyTotals}
            target={effectiveTarget}
            expiringTarget={effectiveExpiringTarget}
            expiringByType={isScoped ? null : expiringByType}
            recordsHref={recordsHref}
            scopeName={scope?.detachmentName ?? null}
            detachmentId={scope?.detachmentId ?? null}
            canEdit={canEdit}
            filename={isScoped ? 'expired-monthly-history-detachment' : 'expired-monthly-history'}
          />
          {/* The long footnote, folded: a native disclosure that starts closed (the same text, nothing dropped). */}
          <details data-testid="history-how-counted" className="mt-2 text-xs text-muted-foreground">
            <summary className={cn(TAP_MD, 'inline-flex cursor-pointer items-center text-xs font-medium text-muted-foreground hover:text-foreground')}>How this is counted</summary>
            <p className="mt-1">
            A locked month is saved at month-end and no longer changes. Each month counts the
            guards who were employed at that month-end (by their employment dates, rehires included);
            documents awaiting renewal verification still count in past months. The current month
            reads as of today and leaves out uploads awaiting verification, matching the Expired card.
            * Months before {DOC201_HISTORY_EXACT_FROM_MONTH === '2026-07' ? 'Jul 2026' : DOC201_HISTORY_EXACT_FROM_MONTH} are
            minimums: renewals before 20 Jul 2026 were not recorded, so early months may undercount.
            {isScoped && ' A guard counts at the detachment they are assigned to TODAY, for every month shown — a transfer moves their whole history with them.'}
            </p>
          </details>
        </>
      )}
    </SectionCard>
  )
}
