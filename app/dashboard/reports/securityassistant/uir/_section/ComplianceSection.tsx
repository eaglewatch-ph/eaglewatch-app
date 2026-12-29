import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdminPage, assertSaUirAccess } from '@/lib/auth'
import type { ReactNode } from 'react'
import { loadSectionUirRequirement } from '@/lib/uir/shortfall-scope'
import { dayMonthYearYmd } from '@/lib/datetime/day-month-pht'
import UirTabBar from '@/components/nav/UirTabBar'
import UirComplianceDashboard from '../compliance/UirComplianceDashboard'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { resolveClientUirScopeChecked, applyUirClientFilter, type ClientUirScope } from '@/lib/uir/scope'
import { buildSaScopeOr, phtDayStart } from '@/lib/uir/queue-filters'
import { loadViewerCoverageWindows } from '@/lib/coverage-windows'
import { coveredDetachmentIdsForClient, coveredReadGroups, isCoveredViewOnly, scopeOrWithCovered } from '@/lib/uir/coverage-scope'
import { uirScopeSubtitle, type UirSectionDef } from '@/lib/uir/sections'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { addDaysPHT, validPeriodParams } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { UIR_NARRATIVE_FIELDS } from '@/lib/reports/narrative-fields'
import { reviewHint } from '@/lib/ai-grammar/review-hint'
import { classifyPendingRows } from '@/lib/ai-grammar/pending'
import { uirCoachingAudience } from '@/lib/ai-grammar/rates-scope'
import { loadUirGuardDayCounts, withGuardDayCounts } from '@/lib/uir/guard-day-counts'

/** What the Compliance board shows about waiting AI suggestions: null = the viewer may not review (nothing is shown). */
export type UirComplianceAiReview = { guardIds: string[]; uirCount: number } | { unavailable: true } | null

/**
 * Guards (and the UIR count) with a PENDING UIR on `reportDate` that still holds an undecided AI suggestion. Bounded to ONE
 * incident day, read with the USER client under the page's checked client scope; any failure is `{ unavailable: true }`,
 * never "nothing pending" (a missing marker must not read as a clean day).
 */
async function loadAiReview(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  access: Awaited<ReturnType<typeof requireSaOrAdminPage>>,
  scope: ClientUirScope,
  reportDate: string,
  coveredDetachmentIds: ReadonlySet<string>,
): Promise<UirComplianceAiReview> {
  try {
    // Exclusive next-day PHT start (as the guard-day editor does), not phtDayEnd's inclusive 23:59:59.999.
    const dayStart = phtDayStart(reportDate)
    const nextDayStart = phtDayStart(addDaysPHT(reportDate, 1))
    type Row = Record<string, string | null>
    const cols = ['id', 'guard_id', 'store_id', 'detachment_id', ...UIR_NARRATIVE_FIELDS].join(', ')
    const rows = await fetchAllRows<Row>(() =>
      applyUirClientFilter(
        supabase.from('guard_uirs').select(cols)
          .eq('review_status', 'pending')
          .is('deleted_at', null)
          .gte('incident_date', dayStart)
          .lt('incident_date', nextDayStart),
        scope,
      ))
    // Covered sites on this day too (the board lists them, view-only): the read above is the user client, so RLS already bounds the date.
    const visible = rows.filter((r) =>
      assertSaUirAccess(access, r.store_id, r.detachment_id) || (!!r.detachment_id && coveredDetachmentIds.has(r.detachment_id)))
    const { counts } = await classifyPendingRows('uir', visible)
    const waiting = visible.filter((r) => (counts[r.id as string] ?? 0) > 0)
    return { guardIds: Array.from(new Set(waiting.map((r) => r.guard_id as string))), uirCount: waiting.length }
  } catch (error) {
    console.error('[uir-compliance] ai review markers failed', { error })
    return { unavailable: true }
  }
}

/**
 * The daily "who filed no UIR" compliance board for ONE client. Rendered by
 * each client section's route; `section` supplies the client hard scope.
 */
export default async function UirComplianceSection({
  searchParams,
  section,
  tabBar,
}: {
  searchParams: Promise<{ date?: string | string[] }>
  section: UirSectionDef
  tabBar: ReactNode
}) {
  const { date } = await searchParams
  const access = await requireSaOrAdminPage()
  const supabase = await createClient()
  // Started now so it overlaps the reads below; never rejects (uirCoachingAudience swallows into false).
  const coachingAudience = uirCoachingAudience()

  const manilaToday = getRequestTodayPHT()
  // A hand-typed or repeated ?date= (abc, 2026-02-30, a=1&a=2) is not a day: it reads as absent, never reaches addDaysPHT (which throws on it).
  const reportDate = (typeof date === 'string' && validPeriodParams(date, date, 0)?.start) || manilaToday
  // Reviewer-only (reviewHint: switch + edit gate), started now so the hint overlaps the scope lookup; never rejects.
  const hintPromise = reviewHint('uir_review')

  // Client hard scope. Every read below is bound to it, so another client's
  // guards, stores and SAs can never appear on this board.
  const scopeRes = await resolveClientUirScopeChecked(supabase, access, section.clientName)
  // Fail CLOSED: a failed lookup must not become "no client restriction". Throwing reaches the reports error boundary,
  // the same place a failed chunked read on this page already lands.
  if (!scopeRes.ok) throw new Error('UIR client scope unavailable')
  const scope = scopeRes.scope
  const storeIds = scope.storeIds
  // Covered sites (READ only): a covering SA / supervisor also sees the guards of the sites they cover ON THIS DAY, view-only. The
  // view and the guard_uirs read are RLS-bound (the policies apply each window's dates); this only decides which detachments to ask
  // about, bounded to the one report day. Admins and a failed coverage read get none (the own board, as before).
  // `ids` = every covered detachment on the day (classifies rows view-only); `boardIds` = those the duty-day board may ASK about.
  const coveredPromise: Promise<{ ids: string[]; boardIds: string[] }> = access.isAdmin
    ? Promise.resolve({ ids: [], boardIds: [] })
    : loadViewerCoverageWindows(supabase, access.userId, { from: reportDate, to: addDaysPHT(reportDate, 1) }).then(
        (res) => {
          if (!res.ok) return { ids: [], boardIds: [] }
          const opts = { clientDetachmentIds: scope.clientDetachmentIdsAll, ownDetachmentIds: access.detachmentIds, from: reportDate, to: reportDate }
          // The board is a duty-day count: on a stretch's FINAL day a night shift's UIRs fall past the window, hidden by RLS, so that
          // site would read as a miss that is not confirmed (R1-B3). The AI marker lists UIR rows (dated by incident), so it keeps it.
          // The windows are loaded through the next day so back-to-back windows on one site are ONE stretch, exactly as the queue's
          // shortfall read treats them (coveredReadGroups, R2-F3).
          const ids = coveredDetachmentIdsForClient(res.windows, opts)
          return { ids, boardIds: coveredReadGroups(res.windows, ids, reportDate, reportDate).flatMap((g) => g.detachmentIds) }
        },
        () => ({ ids: [] as string[], boardIds: [] as string[] }),
      )
  // Overlaps the reads below; never rejects (loadAiReview folds every failure into { unavailable: true }).
  const aiReviewPromise: Promise<UirComplianceAiReview> = hintPromise.then(
    async (hinted) => (hinted ? loadAiReview(supabase, access, scope, reportDate, new Set((await coveredPromise).ids)) : null),
  )

  // SA assignments for the filter dropdown — this client's stores only.
  // Chunked: the admin branch spans every store of the client (141 for
  // McDonald's), past the point where Vercel truncates the query string and
  // the dropdown silently loses whoever sits past the cut.
  type SaAssignmentRow = { sa_id: string; store_id: string; employees: unknown }
  const saData: SaAssignmentRow[] = storeIds.length === 0
    ? []
    : await selectAllInChunks<SaAssignmentRow>(storeIds, (chunk) =>
        (supabase as any)
          .from('sa_store_assignments')
          .select('sa_id, store_id, employees!sa_id(id, full_name)')
          .in('store_id', chunk))

  const saMap = new Map<string, { id: string; name: string; storeIds: string[]; detachmentIds: string[] }>()
  for (const row of ((saData ?? []) as any[])) {
    const saId = row.sa_id as string
    const saName = (row.employees as any)?.full_name ?? 'Unknown SA'
    if (!saMap.has(saId)) saMap.set(saId, { id: saId, name: saName, storeIds: [], detachmentIds: [] })
    saMap.get(saId)!.storeIds.push(row.store_id as string)
  }

  const storeToSaName: Record<string, string> = {}
  for (const row of ((saData ?? []) as any[])) {
    const storeId = row.store_id as string
    const saName = (row.employees as any)?.full_name ?? ''
    if (saName && !storeToSaName[storeId]) storeToSaName[storeId] = saName
  }

  // Canonical SA per detachment + enrich each dropdown SA with the detachments
  // they cover, so filtering by an SA catches detachment-anchored shortfalls.
  // (Enriches SAs already in the dropdown only — population unchanged.)
  const dsData = await selectAllInChunks<{ detachment_id: string; employee_id: string; employees: { full_name: string } | null }>(
    scope.clientDetachmentIdsAll,
    (chunk) => (supabase as any)
      .from('detachment_supervisors')
      .select('detachment_id, employee_id, employees:employees!inner(full_name)')
      .eq('position', 'Security Assistant')
      .in('detachment_id', chunk),
  )
  const detachmentToSaName: Record<string, string> = {}
  for (const row of ((dsData ?? []) as any[])) {
    const detId = row.detachment_id as string
    const saId = row.employee_id as string
    const saName = (row.employees as any)?.full_name ?? ''
    if (saName && !detachmentToSaName[detId]) detachmentToSaName[detId] = saName
    const entry = saMap.get(saId)
    if (entry && detId) entry.detachmentIds.push(detId)
  }

  const sas = Array.from(saMap.values())

  // Client hard scope on the view's `client_id` (same 3-tier precedence as
  // guard_uirs.client_id: the store's client, else the client of the store's
  // detachment, else the row's own detachment's client). Passing the
  // client's 141 store + 225 detachment ids in an `.or()` instead would
  // overrun the query string and truncate silently. applyUirClientFilter picks
  // the equality (single-client section) or the exclusion (catch-all).
  let q = applyUirClientFilter(
    (supabase as any)
      .from('v_uir_shortfall_daily')
      .select('*')
      .eq('report_date', reportDate),
    scope,
  )

  const covered = await coveredPromise
  const coveredIds = covered.boardIds
  if (!access.isAdmin) {
    // Match by EITHER store or detachment — the shortfall view carries
    // detachment_id for guards whose UIR is detachment-anchored only.
    // buildSaScopeOr: ordinary assignments by id, a head SA's whole client on client_id
    // (100+ ids inlined here would overrun the URL). Empty scope → zero-uuid sentinel.
    q = q.or(scopeOrWithCovered(buildSaScopeOr(access), coveredIds))
  }

  const { data: rawRows, error: boardError } = await q
  // Fail CLOSED: a failed read must not render an empty board ("nobody is short"). Same error boundary as the scope lookup above.
  if (boardError) {
    console.error('[uir-compliance] board read failed', { error: boardError })
    throw new Error('UIR compliance board unavailable')
  }

  // View-only is classified against the FULL coverage set, not the board's: an own-home-store guard at a covered site on the stretch's
  // final day still comes back through the store arm, and must be dropped (not counted as own, R2-B1).
  const coveredSet = new Set(covered.ids)
  const boardSet = new Set(coveredIds)
  const viewRows = ((rawRows ?? []) as Array<{
    guard_id: string
    full_name: string | null
    guard_code: string | null
    store_id: string
    store_name: string | null
    detachment_id: string | null
    detachment_name: string | null
    report_date: string
    uir_count: number
  }>)
    .filter((r) => !(isCoveredViewOnly(access, coveredSet, r) && !boardSet.has(r.detachment_id as string)))
    .map((r) => ({ ...r, ...(isCoveredViewOnly(access, coveredSet, r) && { view_only: true }) }))

  // The view counts only what the viewer's row security shows; a guard's UIR filed at another SA's site still counts (issue 411). A day with
  // no count row leaves the board: a hidden live start or day-off cancels it, or the start is at a host site outside the viewer's own
  // (listed only because the guard's home store matches and the viewer filed it). See lib/uir/guard-day-counts.ts.
  let rows = viewRows
  try {
    const counts = await loadUirGuardDayCounts(supabase, viewRows.map((r) => r.guard_id), reportDate, reportDate)
    rows = withGuardDayCounts(viewRows, counts)
  } catch (error) {
    console.error('[uir-compliance] guard-day counts failed', { error })
    throw new Error('UIR compliance board unavailable')
  }

  // "UIRs required": the board's rows already honour it in SQL (v_uir_shortfall_daily), so an OFF client has none; this says WHY it is empty.
  // Decided from the section's own clients, never the viewer's scope. A single-client section also explains a day before its switch-on day.
  const requirement = await loadSectionUirRequirement(supabase, section)
  const notRequiredNote = requirement.required.length === 0 ? `UIRs aren't required for ${section.label}.` : null
  const since = section.clientName !== null ? requirement.required[0]?.since ?? null : null
  const beforeSinceNote = since && reportDate < since ? `UIRs are counted for ${section.label} from ${dayMonthYearYmd(since) ?? since}.` : null

  const showCoaching = await coachingAudience
  const aiReview = await aiReviewPromise

  const clientStoreIdSet = new Set(scope.clientStoreIdsAll)
  const stores = access.stores
    .filter((s: { id: string }) => clientStoreIdSet.has(s.id))
    .map((s: { id: string; name: string }) => ({ id: s.id, name: s.name }))

  return (
    <div className="flex flex-col min-h-dvh">
      {tabBar}
      <UirTabBar isAdmin={access.isAdmin} section={section} clientId={scope.clientId} />
      <div className="flex-1">
        <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
          <div>
            <h1 className="text-2xl font-bold text-gray-900">{section.label} — UIR Compliance</h1>
            <p className="text-sm text-gray-500 mt-0.5">
              {uirScopeSubtitle(section, access.isAdmin, storeIds.length)}
            </p>
          </div>
          <UirComplianceDashboard
            key={reportDate}
            rows={rows}
            stores={stores}
            isAdmin={access.isAdmin}
            defaultDate={reportDate}
            sas={sas}
            storeToSaName={storeToSaName}
            detachmentToSaName={detachmentToSaName}
            showCoaching={showCoaching}
            aiReview={aiReview}
            basePath={section.basePath}
            sectionKey={section.key}
            notRequiredNote={notRequiredNote}
            beforeSinceNote={beforeSinceNote}
          />
        </div>
      </div>
    </div>
  )
}
