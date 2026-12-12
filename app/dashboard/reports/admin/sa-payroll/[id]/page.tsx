import { Suspense } from 'react'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { gateSaPayrollAdminPage } from '@/lib/sa-payroll/admin-page-gate'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { loadOwnEmployeeIds } from '@/lib/sa-payroll/own-employees'
import { isOwnDmc } from '@/lib/sa-payroll/review-authority'
import { canEditSection } from '@/lib/admin-rbac/access'
import { buildSAPayrollGrid } from '@/lib/sa-payroll/grid-builder'
import { getCoverupReviews } from '@/lib/sa-payroll/coverup-reviews'
import { verifyBeforeApprove, approveBlockedMessage, type ApproveVerdict, type VerifiedLedger } from '@/lib/sa-payroll/approval-check'
import type { LedgerSummary } from '@/lib/sa-payroll/duty-ledger'
import { eachDayPHT } from '@/lib/datetime/pht'
import { loadDayVisits } from '@/lib/sa-payroll/day-data'
import { loadDayReviewsForDmc } from '@/lib/sa-payroll/day-reviews-read'
import { dayReviewStates } from '@/lib/sa-payroll/day-review-check'
import { fingerprintDay, sliceLedgerForDay, type DayVisit } from '@/lib/sa-payroll/day-fingerprint'
import { dailyTotalsFromSummary } from '@/lib/sa-payroll/day-totals'
import { saPayrollDayHref, saPayrollDmcHref } from '@/lib/sa-payroll/hrefs'
import { UNAVAILABLE_VERDICT } from '@/lib/sa-payroll/queue-signals'
import ReviewPanel from './ReviewPanel'
import ReadOnlyGrid from './ReadOnlyGrid'
import { loadOpenFlagsForDmc } from '@/lib/sa-payroll/day-flags-read'
import PeriodStoresSection from './PeriodStoresSection'
import DayReviewSummary from './DayReviewSummary'
import DaySections from './day/[date]/DaySections'
import { dayHeading } from './day/[date]/day-links'
import OverrideAuditTrail from './OverrideAuditTrail'
import DmcFixesCard from './DmcFixesCard'
import { loadDmcFixes } from '@/lib/sa-payroll/corrections/dmc-fixes'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import SummaryStrip from '@/app/dashboard/reports/securityassistant/payroll/SummaryStrip'
import { formatMins } from '@/lib/sa-payroll/format'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'

export const metadata = { title: 'SA Payroll' }


type Props = { params: Promise<{ id: string }> }

export default async function AdminSAPayrollDetailPage({ params }: Props) {
  const { id } = await params
  // Admin-only (owner decision 2026-10-01): a non-admin is redirected to their own
  // SA payroll page; an admin without reports-admin view gets the card below.
  const access = await gateSaPayrollAdminPage()
  if (!access) return <div className="p-6 text-sm text-red-600">Not authorised.</div>
  const supabase = await createClient()
  const user = { id: access.userId }

  const { data: dmc } = await (supabase as any)
    .from('sa_payroll_dmcs')
    .select('id, sa_id, payroll_period_id, review_status, reviewer_notes, reviewed_at, submitted_at, total_mcdo_hours, total_operation_hours, total_admin_hours, employees(full_name), payroll_periods(period_code, start_date, end_date)')
    .eq('id', id)
    .single()

  if (!dmc) notFound()

  // Every record the admin IS (primary + aliases), read past RLS; unreadable =
  // no decision or delete controls (the server fails closed the same way).
  const own = hasAdminClient() ? await loadOwnEmployeeIds(createAdminClient(), user.id) : null
  const isOwn = !own?.ok || isOwnDmc(own.ids, dmc.sa_id)
  // One rule for decide / delete / cover-up pay status (each re-checked on the server):
  // admin with reports-admin edit, and never on their own record.
  const canReview = canEditSection(access, 'reports-admin') && !isOwn

  // Same re-check the approve action runs — shown before anyone clicks. Only a
  // submitted, still-pending DMC can be approved. A re-check that can't run
  // (no service role) is "unavailable", never a clean page.
  // Started now so the strict ledger pass overlaps the grid build below.
  const unavailable: ApproveVerdict = UNAVAILABLE_VERDICT
  // Filled by the same strict pass: the day-review section reuses it instead of loading the ledger a second time.
  const ledgers = new Map<string, VerifiedLedger>()
  const verdictP: Promise<ApproveVerdict | null> = dmc.submitted_at && dmc.review_status === 'pending'
    ? (hasAdminClient()
        ? // verifyBeforeApprove seeds every requested id and never throws; the
        // rejection handler is belt and braces.
        verifyBeforeApprove(createAdminClient(), [id], ledgers).then((m) => m.get(id) ?? unavailable, () => unavailable)
        : Promise.resolve(unavailable))
    : Promise.resolve(null)

  const [grid, overrides, verdict, fixes, flagsRes] = await Promise.all([
    buildSAPayrollGrid(supabase as any, {
      saId:      dmc.sa_id,
      startDate: dmc.payroll_periods.start_date,
      endDate:   dmc.payroll_periods.end_date,
      dmcId:     dmc.id,
    }),
    (supabase as any)
      .from('sa_payroll_cell_overrides')
      .select('cell_date, cell_hour_start, original_value, override_value, reason, edited_at')
      .eq('payroll_dmc_id', id)
      .order('edited_at', { ascending: false }),
    verdictP,
    // Applied / reverted sound-off fixes in this period (service role, read only after the admin gate above); a failed read is a visible line on the card, never a quiet blank.
    hasAdminClient()
      ? loadDmcFixes(createAdminClient(), { saId: dmc.sa_id, periodStart: dmc.payroll_periods.start_date, periodEnd: dmc.payroll_periods.end_date })
      : Promise.resolve({ ok: false as const }),
    // Open day flags (the admin tier reads them through the session under RLS). A failed read is stated below, never shown as "no flags".
    loadOpenFlagsForDmc(supabase, dmc.id),
  ])
  const flaggedDates: Record<string, string> = flagsRes.ok ? Object.fromEntries(flagsRes.flags.map((x) => [x.workDate, x.note])) : {}

  const coverupReviews = await getCoverupReviews(
    supabase as any,
    grid.ledger.coverUps.map((c) => c.dtrEntryId),
  )

  // Day reviews: the viewer's own ticks vs fresh day fingerprints, from the strict ledger the verdict already loaded (no second load).
  const periodStart = dmc.payroll_periods.start_date
  const periodEnd = dmc.payroll_periods.end_date
  const dayHrefBase = `${saPayrollDmcHref(dmc.id)}/day`
  const gatherDays = !!dmc.submitted_at && dmc.review_status === 'pending'
  const ledger = ledgers.get(id)
  // A legacy-fingerprint DMC never reaches the ledger load (approval-check only loads current ones), so no day check ran or could: the Approve block message (send back, re-submit) is the whole story, not a "reload" lock.
  let dayReview: { states: Record<string, 'current' | 'stale' | 'none'>; reviewed: number; total: number; fingerprint: string; remainingDays: Record<string, string>; remaining: { date: string; visits: DayVisit[] }[]; summary: LedgerSummary } | null = null
  // Only a viewer who can review this DMC gets any review UI (row, counter, Mark all, lock): view-only and own-DMC admins (incl. linked accounts) get none.
  // The period-wide visits, when this page loaded them: handed to the stores section so it does not read them a second time. null = the load failed (the section says so); undefined = never loaded here.
  let periodVisits: Map<string, DayVisit[]> | null | undefined
  if (gatherDays && canReview && ledger && hasAdminClient()) {
    try {
      const admin = createAdminClient()
      const [visits, reviews] = await Promise.all([
        loadDayVisits(admin, { saId: dmc.sa_id, periodStart, periodEnd }).then((v) => { periodVisits = v.ok ? v.byDay : null; return v }),
        loadDayReviewsForDmc(admin, id),
      ])
      if (visits.ok) {
        const days = eachDayPHT(periodStart, periodEnd)
        const states = dayReviewStates({ reviews, approverUserId: user.id, summary: ledger.summary, visitsByDay: visits.byDay, periodDays: days })
        // The days this render shows as not reviewed / stale. Each one's visits are read ONCE here and used twice: hashed for Mark all (same inputs as the day page: strict summary +
        // visits.byDay.get(d) ?? []) and handed to the DaySections rendered inside Mark all's disclosure, so what the admin is shown is exactly what gets certified.
        const remaining = days.filter((d) => states.get(d) !== 'current').map((date) => ({ date, visits: visits.byDay.get(date) ?? [] }))
        const remainingDays = Object.fromEntries(remaining.map(({ date, visits: v }) => [date, fingerprintDay(ledger.summary, v, date)]))
        dayReview = { states: Object.fromEntries(states), reviewed: days.filter((d) => states.get(d) === 'current').length, total: days.length, fingerprint: ledger.fingerprint, remainingDays, remaining, summary: ledger.summary }
      }
    } catch (e) {
      console.error('[sa-payroll] detail page: day reviews unavailable', e)
      periodVisits ??= null
    }
  }

  // Declared day-offs the SA still logged work on — worked hours are folded
  // into the regular totals; this callout makes the reviewer aware before sign-off.
  const dayOffWorked = grid.ledger.dayOffs
    .map((o) => o.workDate)
    .filter((d) => (grid.dailyLedger[d]?.workedMins ?? 0) > 0)
    .map((d) => ({ date: d, mins: grid.dailyLedger[d].workedMins }))
  const fmtDayOffDate = (d: string) =>
    new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', {
      weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC',
    })

  return (
    <div className={cn(WIDE_PAGE, 'py-4 md:py-6 space-y-4')}>
      <BreadcrumbName value={id} label={dmc.employees?.full_name} />

      <div>
        <h1 className="text-xl font-bold text-gray-900">
          {dmc.employees?.full_name ?? 'Security Assistant'} — {dmc.payroll_periods.period_code}
        </h1>
        <p className="text-sm text-gray-500 mt-0.5">
          {dmc.payroll_periods.start_date} → {dmc.payroll_periods.end_date}
        </p>
      </div>

      <div className="flex items-start justify-between gap-3">
        <div className="flex-1">
          <SummaryStrip totals={grid.ledger.totals} />
        </div>
        <Link
          href={`/dashboard/reports/securityassistant/payroll/print?dmc=${dmc.id}`}
          target="_blank"
          className={cn('inline-flex items-center text-sm border border-gray-300 rounded-lg px-3 py-1.5 bg-white hover:bg-gray-50 text-gray-700 shrink-0', TAP_MD)}
        >
          Print
        </Link>
      </div>

      <DmcFixesCard result={fixes} saId={dmc.sa_id} periodCode={dmc.payroll_periods.period_code} />

      {dayOffWorked.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="inline-block w-2.5 h-2.5 rounded-full bg-amber-500" />
            <h2 className="text-sm font-semibold text-amber-900">
              Worked on a day-off — {formatMins(grid.ledger.totals.dayOffWorkMins)} folded into regular hours
            </h2>
          </div>
          <p className="text-xs text-amber-800 mt-1">
            This SA logged work on {dayOffWorked.length} declared day-off
            {dayOffWorked.length === 1 ? '' : 's'}. Those hours are already included in the Worked /
            Regular totals above (overtime only past the threshold):
          </p>
          <ul className="mt-2 flex flex-wrap gap-2">
            {dayOffWorked.map((w) => (
              <li
                key={w.date}
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-xs text-amber-900"
              >
                <span className="font-medium">{fmtDayOffDate(w.date)}</span>
                <span className="font-mono">{formatMins(w.mins)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {dayReview && (
        <DayReviewSummary dmcId={dmc.id} reviewed={dayReview.reviewed} total={dayReview.total} expectedSourceFingerprint={dayReview.fingerprint} remainingDays={dayReview.remainingDays} canTick={canReview}>
          {dayReview.remaining.map(({ date, visits: dayVisits }) => (
            <section key={date} data-day={date} aria-label={dayHeading(date)} className="space-y-3">
              <div className="flex flex-wrap items-center gap-3">
                <h2 className="text-base font-semibold text-gray-900">{dayHeading(date)}</h2>
                <Link href={saPayrollDayHref(dmc.id, date)} className={cn('inline-flex items-center text-sm font-medium text-blue-700 hover:underline', TAP_MD)}>Open day page</Link>
              </div>
              <DaySections idPrefix={`${date}-`} headingLevel={3} slice={sliceLedgerForDay(dayReview.summary, date)} pay={dailyTotalsFromSummary(dayReview.summary, date)} visits={dayVisits} />
            </section>
          ))}
        </DayReviewSummary>
      )}

      {!flagsRes.ok && <p role="status" className="text-xs text-gray-600">Couldn&apos;t load day flags — reload to try again.</p>}
      <ReadOnlyGrid
        flaggedDates={flaggedDates}
        grid={grid}
        payrollDmcId={dmc.id}
        coverupReviews={Object.fromEntries(coverupReviews)}
        canReviewCoverups={canReview}
        dayHrefBase={dayHrefBase}
        dayReviewStates={dayReview?.states ?? null}
      />

      <Suspense fallback={<p role="status" className="text-sm text-gray-600">Loading assigned stores…</p>}>
        <PeriodStoresSection saId={dmc.sa_id} periodStart={periodStart} periodEnd={periodEnd} visitsByDay={periodVisits} />
      </Suspense>

      <OverrideAuditTrail overrides={(overrides.data ?? []) as any[]} />

      {verdict && verdict.kind !== 'match' && (
        <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <strong>Approving is blocked.</strong> {approveBlockedMessage(verdict)}
        </div>
      )}

      <ReviewPanel
        payrollDmcId={dmc.id}
        status={dmc.review_status}
        reviewerNotes={dmc.reviewer_notes}
        submittedAt={dmc.submitted_at}
        canReview={canReview}
        canDelete={canReview}
        daysToReview={gatherDays && canReview ? (dayReview ? { remaining: dayReview.total - dayReview.reviewed } : verdict?.kind === 'legacy' ? null : { unavailable: true }) : null}
      />
    </div>
  )
}
