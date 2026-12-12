// app/dashboard/reports/admin/sa-payroll/page.tsx
//
// SA Payroll Approval queue. Server Component: reads one paginated slice per
// status section from `v_sa_payroll_dmc_rows`, resolves reviewer names and
// provisional draft totals in batched passes, and hands plain data to
// SaPayrollClient (the QueuePageShell wrapper).
//
// Everything that narrows the list — search, period, SA, reviewer, period date
// range, quick lens, the hide-future-periods default — is applied server-side
// BEFORE `.range()`, so the section counts, the pagination footer, the bulk
// "select all matching" and the CSV export all describe the same filtered set.

import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import { gateSaPayrollAdminPage } from '@/lib/sa-payroll/admin-page-gate'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { loadOwnEmployeeIds } from '@/lib/sa-payroll/own-employees'
import { canEditSection } from '@/lib/admin-rbac/access'
import { parseSort } from '@/lib/queue-page/sort'
import { loadPendingRequests } from '@/lib/sa-payroll/corrections/pending'
import { annotateQueueRows, type PendingRead } from '@/lib/sa-payroll/queue-annotations'
import { unannotatedSignals } from '@/lib/sa-payroll/queue-signals'
import { listMyDayReviewDates } from '@/lib/sa-payroll/day-reviews-read'
import { dayProgressForRows } from '@/lib/sa-payroll/queue-day-progress'
import {
  SA_PAYROLL_LENSES,
  SA_PAYROLL_SECTIONS,
  applySaPayrollFilter,
  filterParams,
  isFilterActive,
  parsePage,
  parsePerPage,
  parseSaPayrollFilter,
  sectionPageParam,
  type SaPayrollFilter,
  type SaPayrollLens,
} from '@/lib/sa-payroll/queue'
import { stableFilterKey } from '@/components/admin/queue-page/bulk-selection'
import { VIEW, loadReviewerNames, loadSectionPage } from './queue-loader'
import SaPayrollClient from './SaPayrollClient'
import SaPayrollTabs from './SaPayrollTabs'
import { loadProvisionalTotals, provisionalFor } from './provisional-totals'
import type { PeriodOption, ReviewerOption, SaOption } from './SaPayrollFilters'
import type { SaPayrollRow } from './queue-config'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'SA Payroll Approval' }

export const dynamic = 'force-dynamic'

/** Cap on the (SA, period) pairs we compute provisional totals for in one render.
 *  The batch loader fetches ONE union window, so the cost scales with how far
 *  back the oldest visible draft reaches, not with the pair count — but an
 *  unbounded page (per_page=100 spanning a year) would still sweep a lot of
 *  sound-offs. Over the cap the oldest pairs are dropped and the page says so. */
const MAX_PROVISIONAL_PAIRS = 60

type SearchParams = Promise<Record<string, string | undefined>>

export default async function AdminSAPayrollListPage({ searchParams }: { searchParams: SearchParams }) {
  // Admin-only (owner decision 2026-10-01): a non-admin is redirected to their own
  // SA payroll page; an admin without reports-admin view gets the card below.
  const access = await gateSaPayrollAdminPage()
  if (!access) {
    return (
      <div className="p-6">
        <h1 className="text-xl font-bold text-gray-900">SA Payroll Approval</h1>
        <p className="mt-3 text-sm text-red-600">Not authorised.</p>
      </div>
    )
  }
  const supabase = await createClient()
  const user = { id: access.userId }

  // Approve / deny / send back are admin-only (owner decision 2026-09-30):
  // every SA account carries the supervisor role, so "not an admin" must mean
  // "cannot decide". Own rows are hidden per row below and refused server-side.
  const mayDecide = canEditSection(access, 'reports-admin')
  // Every record the admin IS (primary + aliases), read past RLS. If it can't be
  // read, nobody is shown decision controls — the server fails closed the same way.
  const own = mayDecide && hasAdminClient() ? await loadOwnEmployeeIds(createAdminClient(), user.id) : null
  const canReview = mayDecide && !!own?.ok
  const ownSaIds = own?.ok ? [...own.ids] : []

  const sp = await searchParams
  const filter = parseSaPayrollFilter(sp)
  const sort = parseSort(sp.sort)
  const perPage = parsePerPage(sp.per_page)
  const today = getRequestTodayPHT()
  const filtersActive = isFilterActive(filter)

  const pages: Record<string, number> = Object.fromEntries(
    SA_PAYROLL_SECTIONS.map((s) => [s, parsePage(sp[sectionPageParam(s)])]),
  )

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = supabase as any
  const headCount = () => db.from(VIEW).select('id', { count: 'exact', head: true })

  /** The metric strip and the "N of M" denominator describe the page's SCOPE, not
   *  its filters — but "future periods hidden" IS the scope, so that one rule is
   *  applied to them. Otherwise the strip would count 2 rows the list refuses to
   *  show, which reads as a bug. */
  const scopeOnly: SaPayrollFilter = {
    q: '', periodId: null, saId: null, reviewerId: null, from: null, to: null, lens: null,
    includeFuture: filter.includeFuture,
  }
  const scoped = () => applySaPayrollFilter(headCount(), scopeOnly, today)

  const [
    sectionResults,
    grandTotalRes,
    pendingRes,
    draftRes,
    overdueRes,
    oldestPendingRes,
    pendingMatchingRes,
    lensCountResults,
    periodsRes,
    sasRes,
    reviewersRes,
  ] = await Promise.all([
    // One paginated read per section, each carrying the same filters + sort.
    Promise.all(
      SA_PAYROLL_SECTIONS.map(async (section) => ({
        section,
        page: pages[section],
        ...(await loadSectionPage({
          supabase: db, section, filter, sort, today, page: pages[section], perPage,
        })),
      })),
    ),

    // Unfiltered-but-in-scope denominator for "N of M DMCs" — only worth a query
    // when a filter is actually narrowing the set.
    filtersActive ? scoped() : Promise.resolve({ count: null, error: null }),

    // ── Metric strip (scope-only, see above).
    scoped().eq('queue_status', 'pending'),
    scoped().eq('queue_status', 'draft'),
    scoped().is('submitted_at', null).lt('period_deadline', today),
    // Dedicated scalar read — the pending section is newest-first and paginated,
    // so its last visible row is NOT the longest-waiting submission.
    applySaPayrollFilter(db.from(VIEW).select('submitted_at'), scopeOnly, today)
      .eq('queue_status', 'pending')
      .not('submitted_at', 'is', null)
      .order('submitted_at', { ascending: true })
      .limit(1)
      .maybeSingle(),

    // How many PENDING rows match the CURRENT filters — the "Select all N
    // matching" ceiling for bulk review. Pending-only because that is all a bulk
    // decision can touch.
    applySaPayrollFilter(headCount().eq('queue_status', 'pending'), filter, today),

    // Faceted pill counts: each lens counted with the OTHER active filters
    // applied, so a pill's tally previews what clicking it actually yields.
    Promise.all(
      SA_PAYROLL_LENSES.map(async (lens: SaPayrollLens) => {
        const q = applySaPayrollFilter(headCount(), { ...filter, lens }, today)
        const res = await q
        // A pill whose count could not be read shows no number (undefined), never a 0.
        return { lens, count: readFailed(res) ? undefined : res.count ?? 0 }
      }),
    ),

    db.from('v_sa_payroll_dmc_periods')
      .select('payroll_period_id, period_code, period_start, period_end, dmc_count')
      .order('period_start', { ascending: false }),
    db.from('v_sa_payroll_dmc_sas')
      .select('sa_id, sa_name, sa_guard_code, dmc_count')
      .order('sa_name', { ascending: true }),
    db.from('v_sa_payroll_dmc_reviewers').select('reviewer_id, dmc_count'),
  ])

  const rawRows = sectionResults.flatMap((r) => r.rows)

  // ── Change-after-submit (pending) + last refused Submit (drafts) ──────────
  // After the page gate above (admin + reports-admin view). Service role: the
  // strict ledger reads every source and audit_log is super-admin-only under RLS.
  // Started now so it overlaps the provisional-totals pass below (both are
  // ledger passes on a force-dynamic page — they must not run back to back).
  // The waiting-correction-requests read is made ONCE here (the tab bar needs the total as well as the per-row counts) and handed to
  // annotateQueueRows. No service role is the same as a failed read: unknown, never zero.
  const adminDb = hasAdminClient() ? createAdminClient() : null
  const pendingP: Promise<PendingRead> = adminDb ? loadPendingRequests(adminDb) : Promise.resolve({ ok: false })
  const annotationsP = annotateQueueRows(adminDb, db, rawRows, pendingP)

  // ── Provisional totals for unsubmitted rows ───────────────────────────────
  // Shared with the CSV export (provisional-totals.ts): the stored bucket columns
  // are only written by submitPayrollForApproval, so a draft's 0.00 means "not
  // computed". One batched ledger pass over the union window; a failure degrades
  // to "—" per row rather than blanking the queue.
  const { byPairKey: provisional, truncated: provisionalTruncated } = await loadProvisionalTotals(db, rawRows, {
    maxPairs: MAX_PROVISIONAL_PAIRS, nowMs: getRequestNow(),
  })

  const annotations = await annotationsP
  // "Reviewed by you: n/16" - only for viewers who can tick (reports-admin EDIT with a readable own-employee set) and only on DMCs that are
  // not their own (own rows are refused server-side). Everyone else gets no progress (a dash), never a to-do-looking "0/16". ONE grouped read for the
  // eligible pending rows; a failure is unknown ("—"), never 0.
  const progressRows = canReview ? rawRows.filter((r) => r.queue_status === 'pending' && !ownSaIds.includes(r.sa_id)) : []
  const myTicked = adminDb && progressRows.length > 0
    ? await listMyDayReviewDates(adminDb, progressRows.map((r) => r.id), user.id).catch((e) => {
        console.error('[sa-payroll] queue day-review counts unavailable', e)
        return null
      })
    : null
  const dayProgress = progressRows.length > 0 ? dayProgressForRows(progressRows, myTicked) : new Map()
  const pendingRead = await pendingP

  // One reviewer-name pass across every section's rows (not per-section) plus the
  // reviewer dropdown's ids, so the page issues a single `profiles` read.
  const reviewerIdsForFilter: string[] = (reviewersRes.data ?? [])
    .map((r: { reviewer_id: string }) => r.reviewer_id)
  const reviewerNames = await loadReviewerNames(db, [
    ...rawRows.map((r) => r.reviewer_id).filter((x): x is string => !!x),
    ...reviewerIdsForFilter,
  ])

  const sections = sectionResults.map((r) => ({
    statusId: r.section,
    page: r.page,
    totalRows: r.totalRows,
    loadFailed: r.failed,
    rows: r.rows.map((raw): SaPayrollRow => ({
      ...raw,
      total_mcdo_hours: Number(raw.total_mcdo_hours ?? 0),
      total_operation_hours: Number(raw.total_operation_hours ?? 0),
      total_admin_hours: Number(raw.total_admin_hours ?? 0),
      total_hours: Number(raw.total_hours ?? 0),
      reviewer_name: raw.reviewer_id ? (reviewerNames[raw.reviewer_id] ?? null) : null,
      provisional: provisionalFor(provisional, raw),
      dayProgress: dayProgress.get(raw.id),
      ...(annotations.get(raw.id) ?? unannotatedSignals(raw.queue_status, raw.submitted_at)),
    })),
  }))

  const periods: PeriodOption[] = (periodsRes.data ?? []).map((p: PeriodOption) => ({
    payroll_period_id: p.payroll_period_id,
    period_code: p.period_code,
    period_start: p.period_start,
    period_end: p.period_end,
  }))
  const periodCounts: Record<string, number> = Object.fromEntries(
    (periodsRes.data ?? []).map((p: { payroll_period_id: string; dmc_count: number }) => [
      p.payroll_period_id, Number(p.dmc_count),
    ]),
  )

  const sas: SaOption[] = (sasRes.data ?? []).map((s: SaOption) => ({
    sa_id: s.sa_id,
    sa_name: s.sa_name,
    sa_guard_code: s.sa_guard_code,
  }))
  const saCounts: Record<string, number> = Object.fromEntries(
    (sasRes.data ?? []).map((s: { sa_id: string; dmc_count: number }) => [s.sa_id, Number(s.dmc_count)]),
  )

  const reviewers: ReviewerOption[] = reviewerIdsForFilter
    .map((id) => ({ id, name: reviewerNames[id] ?? 'Reviewer' }))
    .sort((a, b) => a.name.localeCompare(b.name))

  const lensCounts: Record<string, number> = Object.fromEntries(
    lensCountResults.map((r) => [r.lens, r.count]),
  )

  // Params the CSV export and the bulk filter-mode selection both replay, so a
  // download and a "select all matching" describe exactly what is on screen.
  const exportParams: Record<string, string | undefined> = {
    ...filterParams(filter),
    ...(sp.sort ? { sort: sp.sort } : {}),
  }

  // MEMBERSHIP only (no sort): select-all is cleared when this changes, kept when the user just re-sorts.
  const membershipKey = stableFilterKey(filterParams(filter))

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-3')}>
      <SaPayrollTabs active="queue" counts={{ corrections: pendingRead.ok ? pendingRead.items.length : null }} />
      <SaPayrollClient
        sections={sections}
        perPage={perPage}
        filter={filter}
        sortRaw={sp.sort ?? null}
        todayPht={today}
        canReview={canReview}
        ownSaIds={ownSaIds}
        periods={periods}
        sas={sas}
        reviewers={reviewers}
        periodCounts={periodCounts}
        saCounts={saCounts}
        lensCounts={lensCounts}
        grandTotal={readFailed(grandTotalRes) ? undefined : grandTotalRes.count ?? sections.reduce((a, s) => a + s.totalRows, 0)}
        pendingMatching={readFailed(pendingMatchingRes) ? null : pendingMatchingRes.count ?? 0}
        // A count that failed is null ("—" + "couldn't load" on the card), never 0: a zero reads as "nothing pending / nothing overdue".
        stats={{
          pending: readFailed(pendingRes) ? null : pendingRes.count ?? 0,
          drafts: readFailed(draftRes) ? null : draftRes.count ?? 0,
          overdueDrafts: readFailed(overdueRes) ? null : overdueRes.count ?? 0,
          oldestPendingSubmittedAt: readFailed(oldestPendingRes) ? null : oldestPendingRes.data?.submitted_at ?? null,
          oldestPendingUnavailable: readFailed(oldestPendingRes),
        }}
        // A filter list that failed to load shows a note under its select, not an empty list.
        listsUnavailable={{ periods: readFailed(periodsRes), sas: readFailed(sasRes), reviewers: readFailed(reviewersRes) }}
        provisionalTruncated={provisionalTruncated}
        pendingUnavailable={!pendingRead.ok}
        exportParams={exportParams}
        membershipKey={membershipKey}
        exportFilename={`sa-payroll-dmcs-${today}.csv`}
      />
    </div>
  )
}
