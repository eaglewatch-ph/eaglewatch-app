import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdminPage } from '@/lib/auth'
import { hasSuperAdminRole } from '@/lib/roles'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import type { ReactNode } from 'react'
import UirTabBar from '@/components/nav/UirTabBar'
import ApprovedUirDashboard from '../approved/ApprovedUirDashboard'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { parseApprovedUirParams, buildScopeOr, buildSaScopeOr, phtDayStart, phtDayEnd } from '@/lib/uir/queue-filters'
import { addMonthsPHT } from '@/lib/datetime/pht'
import { APPROVED_RATES_MONTHS } from '@/lib/ai-grammar/rates-range'
import { uirAiRatesHint } from '@/lib/ai-grammar/uir-review-hint'
import { uirCoachingAudience } from '@/lib/ai-grammar/rates-scope'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { resolveClientUirScopeChecked, applyUirClientFilter } from '@/lib/uir/scope'
import { uirScopeSubtitle, type UirSectionDef } from '@/lib/uir/sections'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadMcdoChips } from '@/lib/mcdo-form/chip-data'
import { loadViewerCoverageWindows } from '@/lib/coverage-windows'
import { coveredDetachmentIdsForClient, isCoveredViewOnly, scopeOrWithCovered } from '@/lib/uir/coverage-scope'

/**
 * The approved-UIR analytics page for ONE client. Rendered by each client
 * section's route; `section` supplies the client hard scope and the tab hrefs.
 */
export default async function UirApprovedSection({
  searchParams,
  section,
  tabBar,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
  section: UirSectionDef
  tabBar: ReactNode
}) {
  const sp = new URLSearchParams(
    Object.entries(await searchParams).flatMap(([k, v]) =>
      v == null ? [] : Array.isArray(v) ? v.map((x) => [k, x] as [string, string]) : [[k, v] as [string, string]],
    ),
  )
  const params = parseApprovedUirParams(sp)
  const access = await requireSaOrAdminPage()
  const isSuperAdmin = hasSuperAdminRole(access.roles)
  const supabase = await createClient()
  // Started now so it overlaps the reads below; never rejects (uirCoachingAudience swallows into false).
  const coachingAudience = uirCoachingAudience()

  // Client hard scope. Every read below is bound to it, so another client's
  // approved UIRs, stores and SAs can never appear in this section.
  const scopeRes = await resolveClientUirScopeChecked(supabase, access, section.clientName)
  // Fail CLOSED: a failed lookup must not become "no client restriction". Throwing reaches the reports error boundary,
  // the same place a failed chunked read on this page already lands.
  if (!scopeRes.ok) throw new Error('UIR client scope unavailable')
  const scope = scopeRes.scope
  const storeIds = scope.storeIds

  // Classification axis, computed once here and threaded down. requireSaOrAdminPage()
  // admits plain SAs, who hold no classifications — mirror requireSectionEdit's own
  // "non-admins pass through" rule or they'd wrongly lose their controls. Key is
  // 'reports-sa' because that is what every UIR server action actually gates on
  // (uir/actions.ts, uir/share-actions.ts). NOTE: this page itself resolves to the
  // 'reports-admin' section by URL (sectionKeyForPath's longest-prefix match — see
  // lib/admin-rbac/sections.ts), but its actions (reassignUirs, returnToPendingUirAction,
  // setUirStatusBulk in ../actions.ts) hardcode 'reports-sa'. Deliberate mismatch, left
  // for a separate authz decision — computing against 'reports-sa' here keeps the UI
  // consistent with what the server actually enforces.
  const adminAccess = await getAdminAccess()
  const canEdit = !adminAccess?.isAdmin || canEditSection(adminAccess, 'reports-sa')

  // Phase 1 (parallel): SA store assignments + detachment supervisor assignments,
  // both narrowed to this client so the SA dropdown lists only its own SAs.
  // Chunked: the admin branch spans every store / detachment of the client
  // (141 + 225 for McDonald's), which is past the point where Vercel truncates
  // the query string and the dropdown silently loses whoever sits past the cut.
  type SaAssignmentRow = { sa_id: string; store_id: string; employees: unknown }
  type DsRow = { employee_id: string; detachment_id: string; employees: { full_name: string } | null }
  const [saData, dsData] = await Promise.all([
    storeIds.length === 0
      ? Promise.resolve([] as SaAssignmentRow[])
      : selectAllInChunks<SaAssignmentRow>(storeIds, (chunk) =>
          (supabase as any)
            .from('sa_store_assignments')
            .select('sa_id, store_id, employees!sa_id(id, full_name)')
            .in('store_id', chunk)),
    selectAllInChunks<DsRow>(scope.clientDetachmentIdsAll, (chunk) =>
      (supabase as any)
        .from('detachment_supervisors')
        .select('employee_id, detachment_id, employees:employees!inner(full_name)')
        .eq('position', 'Security Assistant')
        .in('detachment_id', chunk)),
  ])

  // Build per-SA detachment map (keyed by employee_id = same id space as sa_id).
  type SaEntry = { id: string; name: string; storeIds: string[]; detachmentIds: string[] }
  const saIdToDetIds = new Map<string, string[]>()
  const saIdToName = new Map<string, string>()
  for (const row of ((dsData ?? []) as any[])) {
    const empId = row.employee_id as string | null
    const detId = row.detachment_id as string | null
    const nm = (row.employees as any)?.full_name ?? ''
    if (empId && detId) {
      if (!saIdToDetIds.has(empId)) saIdToDetIds.set(empId, [])
      saIdToDetIds.get(empId)!.push(detId)
      if (nm && !saIdToName.has(empId)) saIdToName.set(empId, nm)
    }
  }

  const saMap = new Map<string, SaEntry>()
  for (const row of ((saData ?? []) as any[])) {
    const saId = row.sa_id as string
    const saName = (row.employees as any)?.full_name ?? 'Unknown SA'
    if (!saMap.has(saId)) saMap.set(saId, { id: saId, name: saName, storeIds: [], detachmentIds: [] })
    saMap.get(saId)!.storeIds.push(row.store_id as string)
  }

  // Attach detachment scope to existing SA entries.
  for (const sa of saMap.values()) {
    sa.detachmentIds = saIdToDetIds.get(sa.id) ?? []
  }
  // Union in SAs that supervise detachments but have no store assignment.
  for (const [empId, detIds] of saIdToDetIds) {
    if (!saMap.has(empId)) {
      saMap.set(empId, { id: empId, name: saIdToName.get(empId) ?? 'Unknown SA', storeIds: [], detachmentIds: detIds })
    }
  }

  const sas = Array.from(saMap.values())

  const storeToSaName: Record<string, string> = {}
  for (const row of ((saData ?? []) as any[])) {
    const storeId = row.store_id as string
    const saName = (row.employees as any)?.full_name ?? ''
    if (saName && !storeToSaName[storeId]) storeToSaName[storeId] = saName
  }

  // Canonical Security Assistant per detachment (masterlist) — same source
  // the queue uses, so the column matches across UIR surfaces.
  const detachmentToSaName: Record<string, string> = {}
  for (const row of ((dsData ?? []) as any[])) {
    const detId = row.detachment_id as string
    const saName = (row.employees as any)?.full_name ?? ''
    if (saName && !detachmentToSaName[detId]) detachmentToSaName[detId] = saName
  }

  const clientStoreIdSet = new Set(scope.clientStoreIdsAll)
  const stores = access.stores
    .filter((s: { id: string }) => clientStoreIdSet.has(s.id))
    .map((s: { id: string; name: string }) => ({ id: s.id, name: s.name }))

  // Viewer scope, ANDed with the client filter below. Admins see the whole
  // client; an SA is additionally narrowed to their own store OR detachment
  // assignments (≤27 ids, so the `.or()` string stays short) plus, for a head SA,
  // the whole headed client on `client_id` (never as a 100+ id list).
  // Optional SA-dropdown narrowing (narrows to one SA's store OR detachment
  // scope — many approved UIRs are detachment-anchored with store_id NULL).
  const sa = params.saId ? sas.find((s) => s.id === params.saId) : null

  // Covered sites (READ only): the SELECT policy "guard_uirs: read scoped" also admits a covering SA / supervisor to a covered
  // detachment's UIRs on the dates its window covers, so adding those detachments of THIS client to the viewer filter returns exactly
  // what RLS lets them read. Those rows are view_only below (no select box, no Return to Pending / reassign / copy-link). Unbounded
  // windows on purpose: this page filters on approved_at while the policy tests incident_date (#2172). A failed coverage read, or an
  // admin, keeps the own scope.
  let coveredIds: string[] = []
  if (!access.isAdmin) {
    const cov = await loadViewerCoverageWindows(supabase, access.userId)
    if (cov.ok) {
      coveredIds = coveredDetachmentIdsForClient(cov.windows, {
        clientDetachmentIds: scope.clientDetachmentIdsAll, ownDetachmentIds: access.detachmentIds,
      }).filter((id) => !sa || sa.detachmentIds.includes(id))
    }
  }
  const coveredSet = new Set(coveredIds)
  const scopeOr = access.isAdmin ? null : scopeOrWithCovered(buildSaScopeOr(access), coveredIds)

  const SELECT = `
    id, uir_ref, incident_date, created_at, filed_at, approved_at, risk_category, incident_type,
    store_id, stores(name),
    detachment_id, detachments(name),
    guards:employees!guard_id${params.guard ? '!inner' : ''}(id, full_name, guard_code),
    guard_id, who_text, what_text`

  function applyApprovedFilters<Q extends {
    eq: (c: string, v: string) => Q; in: (c: string, v: string[]) => Q
    or: (c: string) => Q; gte: (c: string, v: string) => Q; lte: (c: string, v: string) => Q
    ilike: (c: string, v: string) => Q; is: (c: string, v: null) => Q
  }>(q: Q): Q {
    // The client hard scope rides on the denormalised `guard_uirs.client_id`
    // (kept in step by trg_guard_uirs_client_id) — passing the client's 141
    // store + 225 detachment ids in an `.or()` instead would overrun the query
    // string and truncate silently. applyUirClientFilter picks the equality
    // (single-client section) or the exclusion (catch-all).
    let out = applyUirClientFilter(q.eq('review_status', 'approved'), scope)
    if (scopeOr) out = out.or(scopeOr)
    if (params.storeId) out = out.eq('store_id', params.storeId)
    if (sa) {
      out = out.or(buildScopeOr({ storeIds: sa.storeIds, detachmentIds: sa.detachmentIds }))
    }
    if (params.risk) out = out.eq('risk_category', params.risk)
    if (params.guard) out = out.ilike('guards.full_name', `%${params.guard}%`)
    if (params.from) out = out.gte('approved_at', phtDayStart(params.from))
    if (params.to) out = out.lte('approved_at', phtDayEnd(params.to))
    out = out.is('deleted_at', null)
    return out
  }

  const offset = (params.page - 1) * params.pageSize

  // Per-risk counts over the FULL filtered set (consistent with the filtered total).
  const RISKS = ['blue', 'red', 'orange', 'green'] as const

  // 6-month trend: minimal cols for approved-in-scope incidents over the window;
  // aggregate in JS in the dashboard. Capped to the 6-month window.
  const sixMonthsAgo = addMonthsPHT(getRequestTodayPHT(), -APPROVED_RATES_MONTHS)

  // Phase 2 (parallel): paginated rows, per-risk counts, and trend data all
  // depend only on sa/scopeOr — run together.
  const [{ data: uirData, count }, riskCountResults, trendRows, aiRatesHint] = await Promise.all([
    applyApprovedFilters((supabase as any).from('guard_uirs').select(SELECT, { count: 'exact' }))
      .order('approved_at', { ascending: false }).range(offset, offset + params.pageSize - 1),
    Promise.all(RISKS.map((rk) =>
      applyApprovedFilters((supabase as any).from('guard_uirs').select('id', { count: 'exact', head: true }))
        .eq('risk_category', rk).then((r: any) => [rk, r.count ?? 0] as const),
    )),
    // 6-month trend: fetchAllRows pages past the 1000-row cap so the chart
    // counts every approved-in-scope incident in the window (the global set
    // already exceeds 1000, so this was silently truncated).
    fetchAllRows<{ incident_date: string; risk_category: string | null }>(() =>
      applyApprovedFilters((supabase as any).from('guard_uirs').select('incident_date, risk_category'))
        .gte('incident_date', sixMonthsAgo).order('id')),
    // A network hint only (rates stay gated in the route); never throws.
    uirAiRatesHint(),
  ])

  const showCoaching = await coachingAudience
  const riskCounts = Object.fromEntries(riskCountResults) as Record<string, number>
  const totalApproved = count ?? 0

  type GuardJoin = { id: string; full_name: string | null; guard_code: string | null }

  const rows = ((uirData ?? []) as unknown as Array<{
    id: string
    uir_ref: string | null
    incident_date: string
    created_at: string
    filed_at?: string | null
    approved_at: string | null
    risk_category: string | null
    incident_type: string | null
    store_id: string | null
    stores: { name: string } | null
    detachment_id: string | null
    detachments: { name: string } | null
    guards: GuardJoin | null
    guard_id: string
    who_text: string | null
    what_text: string | null
  }>).map((u) => ({
    id: u.id,
    uir_ref: u.uir_ref,
    incident_date: u.incident_date,
    created_at: u.created_at,
    filed_at: u.filed_at ?? null,
    approved_at: u.approved_at,
    risk_category: u.risk_category,
    incident_type: u.incident_type,
    store_id: u.store_id,
    store_name: u.stores?.name ?? null,
    detachment_id: u.detachment_id,
    detachment_name: u.detachments?.name ?? null,
    guard_id: u.guard_id,
    guard_name: u.guards?.full_name ?? null,
    guard_code: u.guards?.guard_code ?? null,
    who_text: u.who_text,
    what_text: u.what_text,
    ...(isCoveredViewOnly(access, coveredSet, u) && { view_only: true }),
  }))

  // McDo send state for this page of rows (McDonald's section only; read through the viewer's own session).
  const mcdoChips = section.key === 'mcdonalds' ? await loadMcdoChips(supabase, rows.map((r) => r.id)) : {}

  return (
    <div className="flex flex-col min-h-dvh">
      {tabBar}
      <UirTabBar isAdmin={access.isAdmin} section={section} clientId={scope.clientId} />
      <div className="flex-1">
        <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
          <div>
            <h1 className="text-2xl font-bold text-gray-900">{section.label} — Approved UIRs</h1>
            <p className="text-sm text-gray-500 mt-0.5">
              {uirScopeSubtitle(section, access.isAdmin, storeIds.length)}
            </p>
          </div>
          <ApprovedUirDashboard
            rows={rows}
            stores={stores}
            isAdmin={access.isAdmin}
            isSuperAdmin={isSuperAdmin}
            canEdit={canEdit}
            sas={sas}
            storeToSaName={storeToSaName}
            detachmentToSaName={detachmentToSaName}
            totalApproved={totalApproved}
            riskCounts={riskCounts}
            trend={trendRows}
            filters={params}
            page={params.page}
            pageSize={params.pageSize}
            today={getRequestTodayPHT()}
            aiRatesHint={aiRatesHint}
            showCoaching={showCoaching}
            mcdoChips={mcdoChips}
          />
        </div>
      </div>
    </div>
  )
}
