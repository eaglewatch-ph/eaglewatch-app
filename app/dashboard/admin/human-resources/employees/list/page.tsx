import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { redirect } from 'next/navigation'
import { resolvePageDefaultRedirect } from '@/lib/queue-views/page-defaults'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { tokenizeEmployeeSearchRaw } from '@/lib/employee-search-tokens'
import { applyEmployeeSearchFilter } from '@/lib/employees/search-filter'
import {
  RANK_CAP, RANK_FALLBACK_HINT, rankEmployees, filterRankedByStatus, pageOfRanked, withinRankCap,
  type RankInput, type RankedRow, type RankedPageRow,
} from '@/lib/employees/search-rank'
import { STATUS_LABELS } from '@/lib/employees'
import { EMPLOYEE_TIERS, statusesForTier, aggregateTierCounts, type EmployeeTierId } from '@/lib/employees/tiers'
import { EMPLOYEE_INACTIVE_STATUSES, PERMANENT_OUT_STATUS_IN_LIST, EMPLOYEE_TRAINING_ONLY_STATUSES } from '@/lib/employee-statuses'
import { buildEmployeeActiveFilters, type EmployeeListFilter, applyCohortFilter, parseCohort } from '@/lib/employees/list-filter'
import EmployeesListClient from './EmployeesListClient'
import { EmployeeAddButton, EmployeeExportButton, EmployeeDashboardLink } from './EmployeesHeadingActions'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { sectionFromReads, failAllSections, type ListSection } from './section-result'
import { EmployeesNewItemsBanner } from './EmployeesNewItemsBanner'
import { exportColumns, exportFilename } from '../export-loader'
import type { EmployeeRow } from './employee-config'
import type { EmployeeStatus, EmployeeType } from '@/types/master-lists'
import { getOpenArrivalOverlay } from '@/lib/deployment-soundoff/overlay'
import { selectInChunks, selectInChunksStrict, selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { listFlaggedEmployeeIds, isRehireContext } from '@/lib/awol/rehire-flag'
import { listExpiredMedicalIds } from '@/lib/medical/expiry-flag'
import { parseSort } from '@/lib/movements/sort-state'
import { applyExperienceBandFilter } from '@/lib/experience/band-filter'
import type { ExperienceBand } from '@/lib/experience/types'
import { BANDS } from '@/lib/experience/constants'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Employees — List' }


export const dynamic = 'force-dynamic'

const DEFAULT_PAGE_SIZE = 20
const PAGE_SIZE_OPTIONS = [10, 20, 25, 50, 100]

interface SearchParams {
  tier?: string; status?: string; det?: string; code?: string; q?: string
  reapplied?: string; rehiredAwol?: string; medicalExpired?: string; group?: string; pageSize?: string
  all_page?: string; in_process_page?: string; active_page?: string
  temp_inactive_page?: string; perm_inactive_page?: string
  sort?: string; band?: string; workforce?: string; cohort?: string
}

type RawRow = {
  id: string; full_name: string | null; guard_code: string | null
  previous_guard_codes: string[] | null; employee_type: EmployeeType
  position: string | null
  status: EmployeeStatus; is_non_confirming: boolean
  start_date: string | null; end_date: string | null
  detachment_id: string | null
  effective_detachment_id: string | null
  effective_detachment_name: string | null
  awol_notice_sequence: number | null
}

// Reads go through v_employees_with_effective_detachment (Bug ③ Option-2):
// effective_* = current assignment, else last CLOSED episode's detachment —
// keeps terminal employees' last posting visible after detachment_id is
// nulled. The view exposes the name directly (no detachments!… embed).
//
// Deliberately NO experience_* columns here — the view's interval-merge CTEs
// are join-ELIMINATED by the planner only when the query references none of
// experience_ew_days / experience_outside_days / experience_has_usable_start
// (measured ~80ms vs ~334ms with them in the SELECT, over the ~11k-row
// masterlist). Display values are supplied by a bounded per-page join
// against v_guard_experience_days below (mirrors getOpenArrivalOverlay).
// ORDER BY / band-facet predicates below DO reference the columns when
// active (sort=experience, band=<x>) — that's an explicit, acceptable cost
// since it only triggers on those two opt-in paths.
const SELECT =
  'id, full_name, guard_code, previous_guard_codes, employee_type, position, status, is_non_confirming, start_date, end_date, detachment_id, effective_detachment_id, effective_detachment_name, awol_notice_sequence'

// Lightweight candidate rows for the ranked search path: just what the ranker
// reads. The page's full rows are hydrated by id afterwards (see
// fetchRankedSections).
const RANK_SELECT = 'id, full_name, full_name_unaccent, guard_code, previous_guard_codes, status'

function toRow(r: RawRow): EmployeeRow {
  return {
    id: r.id, full_name: r.full_name, guard_code: r.guard_code,
    previous_guard_codes: r.previous_guard_codes, employee_type: r.employee_type,
    position: r.position,
    status: r.status, is_non_confirming: r.is_non_confirming,
    start_date: r.start_date, end_date: r.end_date,
    detachment_id: r.effective_detachment_id,
    awol_notice_sequence: r.awol_notice_sequence,
    detachment_name: r.effective_detachment_name ?? null,
    // Populated by the per-page v_guard_experience_days join below (_expMap
    // loop) before rows cross to the client — left unset here on purpose.
  }
}

const tierLabel = (id: string) => EMPLOYEE_TIERS.find((t) => t.id === id)?.label.toLowerCase() ?? 'employee'

export default async function EmployeesListPage({
  searchParams,
}: { searchParams: Promise<SearchParams> }) {
  await requireAdmin()
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'human-resources')
  // Filing a movement is a Deployment write (adminSubmitMovement -> requireSectionEdit('deployment')),
  // not an HR one: the row menu's File Movement / Change Status follow this flag.
  const canFileMovement = canEditSection(access, 'deployment')
  const params = await searchParams
  const __defaultQuery = await resolvePageDefaultRedirect('employees-list', params as Record<string, string | string[] | undefined>)
  if (__defaultQuery) redirect(`/dashboard/admin/human-resources/employees/list?${__defaultQuery}`)
  const supabase = await createClient()

  // Which workforce this page is looking at. The office cohort is 13 records
  // with a status ('office_staff') that belongs to no guard tier, so the tier
  // vocabulary — grouping, tier chips, the bulk engine — is meaningless there
  // and is switched off rather than shown empty. See EMPLOYEE_COHORTS.
  const cohort = parseCohort(params.cohort)
  const isOffice = cohort === 'office'
  const grouped = params.group === 'tier' && !isOffice
  const tier = (isOffice
    ? undefined
    : EMPLOYEE_TIERS.find((t) => t.id === params.tier)?.id ?? undefined) as EmployeeTierId | undefined
  const filter: EmployeeListFilter = {
    tier,
    status: params.status || undefined,
    det: params.det || undefined,
    code: params.code || undefined,
    q: params.q || undefined,
    reapplied: params.reapplied === '1' || undefined,
    rehiredAwol: params.rehiredAwol === '1' || undefined,
    medicalExpired: params.medicalExpired === '1' || undefined,
    band: (BANDS as readonly string[]).includes(params.band ?? '') ? (params.band as ExperienceBand) : undefined,
    workforce: params.workforce === 'active' ? 'active' : undefined,
    cohort,
  }
  const sort = parseSort(params.sort)
  const perPage = (() => {
    const n = parseInt(params.pageSize ?? String(DEFAULT_PAGE_SIZE), 10)
    return PAGE_SIZE_OPTIONS.includes(n) ? n : DEFAULT_PAGE_SIZE
  })()

  // Bulk-eligible (non-terminal) status set — hoisted above applyFilters (the
  // workforce=active predicate references it) and fetchSection so the
  // row-fetch JS-merge path and the bulk-eligible count share it too.
  const TERMINAL = EMPLOYEE_INACTIVE_STATUSES as readonly string[]

  // Page rows only — deliberately NO `count: 'exact'`. The exact-count window
  // forces Postgres to materialise ALL ~11k wide view rows (≈1.7 kB each) on
  // every load and spill to temp disk (~700 ms measured). The total is fetched
  // separately via a cheap head-count, in parallel (see fetchSection) — same
  // numbers, a fraction of the cost.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function dataQuery(): any {
    let q = (supabase as any).from('v_employees_with_effective_detachment').select(SELECT)
    if (sort?.key === 'experience') {
      q = q.order('experience_ew_days', { ascending: sort.dir === 'asc', nullsFirst: false }).order('full_name').order('id')
    } else {
      q = q.order('full_name').order('id')
    }
    return q
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function countQuery(): any {
    return (supabase as any).from('v_employees_with_effective_detachment').select('id', { count: 'exact', head: true })
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function applyFilters(q: any): any {
    // First, unconditionally: the view no longer excludes head office itself
    // (migration 20260915190000), so an un-narrowed read here would fold 13
    // office records into every guard headcount on this page.
    let query = applyCohortFilter(q, cohort)
    if (filter.det)    query = query.eq('effective_detachment_id', filter.det)
    if (filter.status) query = query.eq('status', filter.status)
    if (filter.code)   query = query.or(`guard_code.ilike.%${filter.code}%,previous_guard_codes.cs.{${filter.code}}`)
    if (filter.reapplied) query = query.not('previous_guard_codes', 'eq', '{}')
    // Shared with the bulk resolver and the export (lib/employees/search-filter.ts).
    query = applyEmployeeSearchFilter(query, filter.q)
    if (filter.band) query = applyExperienceBandFilter(query, filter.band)
    // Active-workforce axis: excludes the 5 terminal statuses (matches the
    // Experience page's banding population, so chart deep-links reconcile).
    if (filter.workforce === 'active') query = query.not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
    return query
  }

  // Ranked search: q set (with at least one real token) and no explicit sort.
  // sort=… is a deliberate user choice and keeps its order.
  const searchTokens = filter.q ? tokenizeEmployeeSearchRaw(filter.q) : []
  const rankedMode = searchTokens.length > 0 && !sort
  // Set when the ranked read was too big (> RANK_CAP rows) or failed: the page
  // then shows the A–Z server path plus a hint.
  let rankFallback = false
  // The facet path's ranked array (built once in buildFacetRows when rankedMode).
  let facetRanked: RankedRow<RawRow>[] | null = null
  // A cohort facet is on but one of its loaders failed: the sections are marked failed instead of empty.
  let facetFailed = false

  function markedRow(p: RankedPageRow<RawRow>): EmployeeRow {
    const r = toRow(p.row)
    if (p.exactLabel) r.searchExactLabel = true
    if (p.terminalDivider !== null) r.searchTerminalDivider = p.terminalDivider
    if (p.muted) r.searchMuted = true
    return r
  }

  // Ranked read (see lib/employees/search-rank.ts): fetch the lightweight
  // candidates once (capped at RANK_CAP + 1 so an oversized result is detected
  // rather than silently truncated), rank in JS, slice each section's page, and
  // hydrate only those rows. Grouped mode slices ONE ranked array per tier.
  // Returns null for the A–Z fallback. This slicer is separate from the facet
  // path's: it never applies the facet-only terminal exclusion.
  async function fetchRankedSections(): Promise<SectionResult | null> {
    try {
      const fetchStatusIn = !grouped && tier ? (statusesForTier(tier) as readonly string[]) : null
      const candidates = await fetchAllRows<RankInput>(() => {
        let q = applyFilters((supabase as any).from('v_employees_with_effective_detachment').select(RANK_SELECT))
        if (fetchStatusIn) q = q.in('status', fetchStatusIn as string[])
        return q
      }, 1000, { maxRows: RANK_CAP + 1 })
      if (!withinRankCap(candidates.length)) return null
      const ranked = rankEmployees(candidates, searchTokens)
      const plans = (grouped
        ? EMPLOYEE_TIERS.map((t) => ({ id: t.id as string, statusIn: statusesForTier(t.id) as readonly string[], pageParam: params[`${t.id}_page` as keyof SearchParams] as string | undefined }))
        : [{ id: 'all', statusIn: null as readonly string[] | null, pageParam: params.all_page }]
      ).map((p) => {
        const page = Math.max(1, parseInt(p.pageParam ?? '1', 10) || 1)
        return { ...p, page, ...pageOfRanked(filterRankedByStatus(ranked, p.statusIn), page, perPage, { regions: !grouped }) }
      })
      // Hydrate the visible rows in chunks (< 100 ids per .in(), hard rule h12).
      const ids = plans.flatMap((p) => p.rows.map((r) => r.row.id))
      const full = await selectAllInChunks<RawRow>(
        ids,
        (chunk) => (supabase as any).from('v_employees_with_effective_detachment').select(SELECT).in('id', chunk),
      )
      const byId = new Map(full.map((r) => [r.id, r]))
      const sections = plans.map((p) => ({
        sectionId: p.id,
        rows: p.rows.flatMap((m) => {
          const raw = byId.get(m.row.id)
          return raw ? [markedRow({ ...m, row: raw })] : []
        }),
        totalRows: p.total,
        page: p.page,
      }))
      return { sections, totalMatching: sections.reduce((sum, x) => sum + x.totalRows, 0) }
    } catch {
      return null
    }
  }

  // Rows + total for one section. `facet` is the pre-fetched cohort array when
  // a cohort facet is on, and null otherwise (the ordinary path, which queries
  // the view directly).
  async function fetchSection(
    sectionId: string,
    statusIn: readonly string[] | null,
    pageParam: string | undefined,
    facetRows: RawRow[] | null,
  ): Promise<ListSection> {
    if (facetRows !== null) {
      if (facetRanked) {
        // Ranked facet (q set, no explicit sort): same ranker as the ordinary
        // path. The terminal exclusion below is facet-only; the ranked-path
        // section slicer (fetchRankedSections) never applies it.
        const page = Math.max(1, parseInt(pageParam ?? '1', 10) || 1)
        const scopedRanked = filterRankedByStatus(facetRanked, statusIn).filter((r) => !TERMINAL.includes(r.row.status))
        const p = pageOfRanked(scopedRanked, page, perPage, { regions: !grouped })
        return { sectionId, rows: p.rows.map(markedRow), totalRows: p.total, page }
      }
      // JS-merge path: section/status filter + paginate over the shared
      // pre-sorted facet array. Terminal exclusion is UNCONDITIONAL for both
      // cohort facets, even in the Permanently Inactive tier section (whose
      // statusIn IS the terminal set): "rehired after AWOL" means back in play,
      // and an expired medical on a dismissed/resigned guard is not a chase
      // target — the same read-time exclusion the rest of the 201 program
      // applies (see lib/doc201/read.ts).
      const scoped = facetRows.filter((r) =>
        (statusIn ? (statusIn as readonly string[]).includes(r.status) : true) &&
        !TERMINAL.includes(r.status))
      const page = Math.max(1, parseInt(pageParam ?? '1', 10) || 1)
      const from = (page - 1) * perPage
      return { sectionId, rows: scoped.slice(from, from + perPage).map(toRow), totalRows: scoped.length, page }
    }
    const page = Math.max(1, parseInt(pageParam ?? '1', 10) || 1)
    const from = (page - 1) * perPage
    const to = from + perPage - 1
    let dq = applyFilters(dataQuery()).range(from, to)
    let cq = applyFilters(countQuery())
    if (statusIn) { dq = dq.in('status', statusIn as string[]); cq = cq.in('status', statusIn as string[]) }
    // Rows + total in parallel (was a single count:'exact' query that scanned
    // all 11k wide rows). Identical result, ~400 ms cheaper per load.
    const [rowsRead, countRead] = await Promise.all([dq, cq])
    if (rowsRead.error || countRead.error) {
      console.error('[employees-list] section read failed', { section: sectionId, code: (rowsRead.error ?? countRead.error).code })
    }
    return sectionFromReads<RawRow>(sectionId, page, rowsRead, countRead, toRow)
  }

  type SectionResult = { sections: ListSection[]; totalMatching: number }

  async function fetchSections(facetRows: RawRow[] | null): Promise<SectionResult> {
    if (facetRows === null && rankedMode) {
      const ranked = await fetchRankedSections()
      if (ranked) return ranked
      rankFallback = true
    }
    if (grouped) {
      const s = await Promise.all(EMPLOYEE_TIERS.map((t) =>
        fetchSection(t.id, statusesForTier(t.id), params[`${t.id}_page` as keyof SearchParams] as string | undefined, facetRows)
      ))
      return { sections: s, totalMatching: s.reduce((sum, x) => sum + x.totalRows, 0) }
    }
    const statusIn = tier ? statusesForTier(tier) : null
    const one = await fetchSection('all', statusIn, params.all_page, facetRows)
    return { sections: [one], totalMatching: one.totalRows }
  }

  // Bulk-eligible (non-terminal) count for the current filter — drives the
  // "Select all N matching" banner + the bulk dialog's captured count. Mirrors
  // the eligible-status logic in bulk-actions.ts:resolveEmployeeBulkRows.
  // Depends only on the filter, so on the ordinary path it rides in the same
  // wave as the rows rather than waiting for them.
  // Null = the count read failed: the page hides the "Select all N matching" offer rather than show 0.
  async function fetchBulkEligible(facetRows: RawRow[] | null): Promise<number | null> {
    // Bulk movement needs Deployment edit (canFileMovement), like File Movement.
    // Bulk actions are guard operations (movements, status changes, detachment
    // reassignment) — none of them mean anything for a head-office record, and
    // the eligible-status maths below is built from the guard tier sets.
    if (!canFileMovement || isOffice) return 0
    const tierStatuses = tier ? (statusesForTier(tier) as readonly string[]) : null
    let eligible: string[] | null = tierStatuses ? tierStatuses.filter((s) => !TERMINAL.includes(s)) : null
    if (filter.status) {
      eligible = TERMINAL.includes(filter.status) ? [] : (eligible ? eligible.filter((s) => s === filter.status) : [filter.status])
    }
    if (facetRows !== null) {
      // Reuse the shared facet array (RawRow carries id + status) — no
      // second chunked fetch. `eligible` statuses are non-terminal by
      // construction, so both arms exclude terminal guards.
      return facetRows.filter((r) =>
        eligible ? eligible.includes(r.status) : !TERMINAL.includes(r.status)).length
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // Same view as the table — applyFilters keys on effective_detachment_id,
    // which doesn't exist on raw `employees`.
    let cq: any = applyFilters((supabase as any).from('v_employees_with_effective_detachment').select('id', { count: 'exact', head: true }))
    if (eligible) cq = cq.in('status', eligible.length ? eligible : ['__none__'])
    else cq = cq.not('status', 'in', `(${TERMINAL.join(',')})`)
    const { count: bec, error: becError } = await cq
    if (becError) {
      console.error('[employees-list] bulk-eligible count read failed', { code: becError.code })
      return null
    }
    // A missing exact count with no error is unavailable too, never a successful 0.
    if (bec == null) {
      console.error('[employees-list] bulk-eligible count missing')
      return null
    }
    return bec
  }

  // Builds the shared cohort array when a cohort facet is on: fetch the matching
  // flagged rows ONCE, above the sections logic — grouped mode's 5 tier sections
  // all filter/slice this shared array instead of re-running the identical
  // chunked fetch per section. Chunked per the 100+-UUID .in() rule; the
  // per-chunk ordering is irrelevant here (chunks interleave) —
  // re-sorted in JS after merge (ranked when a search is on, else name then id).
  //
  // Two cohort facets share this path. With both on, the cohorts INTERSECT
  // (guards who are both back-in-play after AWOL and carrying an expired
  // medical) — the same AND semantics every other filter on this page uses.
  // A null set means its loader failed, which collapses the whole cohort to
  // empty rather than silently widening the result.
  async function buildFacetRows(sets: (Set<string> | null)[]): Promise<RawRow[]> {
    let facetIds: string[] = []
    facetFailed = sets.some((s) => s === null)
    if (!facetFailed) {
      const present = sets as Set<string>[]
      // Intersect starting from the smallest set — fewest membership probes.
      const [seed, ...rest] = [...present].sort((a, b) => a.size - b.size)
      facetIds = [...seed].filter((id) => rest.every((s) => s.has(id)))
    }
    // Strict: a failed employee chunk must mark the sections failed, not leave a short or empty list.
    let rows: RawRow[] = []
    try {
      rows = await selectInChunksStrict<RawRow>(
        facetIds,
        (chunk) => applyFilters(dataQuery()).in('id', chunk),
      )
    } catch {
      console.error('[employees-list] facet employee read failed')
      facetFailed = true
    }
    if (sort?.key === 'experience') {
      // rows is bounded (flagged ids only) — a second chunked lookup against
      // v_guard_experience_days for just this sort comparison is cheap and does
      // NOT get attached to RawRow permanently (the final per-page _expMap join
      // below supplies the display values for whatever page slice renders).
      const _facetExpRows = await selectInChunks<{ employee_id: string; ew_days: number }>(
        rows.map((r) => r.id),
        (chunk) => (supabase as any).from('v_guard_experience_days').select('employee_id, ew_days').in('employee_id', chunk),
      )
      const _facetExpMap = new Map(_facetExpRows.map((r) => [r.employee_id, r.ew_days]))
      rows.sort((a, b) => {
        const av = _facetExpMap.get(a.id) ?? -1, bv = _facetExpMap.get(b.id) ?? -1
        return (sort.dir === 'asc' ? av - bv : bv - av) || a.id.localeCompare(b.id)
      })
    } else if (rankedMode) {
      facetRanked = rankEmployees(rows, searchTokens)
      return facetRanked.map((r) => r.row)
    } else {
      rows.sort((a, b) => (a.full_name ?? '').localeCompare(b.full_name ?? '') || a.id.localeCompare(b.id))
    }
    return rows
  }

  // ── Wave 1: everything that depends only on the URL ────────────────────────
  // This used to be four serial waves (facets + counts, then the AWOL/medical
  // cohort loaders, then the rows, then the bulk-eligible count). Only the
  // cohort FACET path genuinely needs the cohort sets before it can query rows,
  // and that facet is opt-in — so every other load runs the lot at once.
  //
  // PR12 shared flagged-id set — ONE bounded fetch per request (~3-5 indexed
  // queries over the permanent-AWOL history cohort, same cost class as the
  // arrivalOverlay batch below) feeding the row badge, the facet, AND the
  // bulk-eligible count. Failure → null: badges simply absent (advisory);
  // if the facet is active it yields 0 rows (fail-closed, never
  // over-inclusive).
  // The expired-medical cohort rides alongside on the same contract: one
  // bounded indexed query over `employee_document_records` (~1,327 rows), fail
  // -> null -> badge absent / facet yields 0. allSettled so one loader failing
  // can't take the other's badge down with it.
  const cohortFacetOn = Boolean(filter.rehiredAwol || filter.medicalExpired)

  const [{ data: detOptions, error: detError }, { data: statusCounts, error: countsError }, [awolRes, medRes], prefetched] = await Promise.all([
    supabase.from('detachments').select('id, name').neq('status', 'terminated').order('name'),
    // Service-role client — see the note in ../page.tsx: definer RPC, org-wide
    // totals, no `authenticated` grant; requireAdmin() above authorizes.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (createAdminClient() as any).rpc('get_employee_status_counts', { p_cohort: cohort }),
    Promise.allSettled([
      listFlaggedEmployeeIds(supabase as any),
      listExpiredMedicalIds(supabase as any),
    ]),
    cohortFacetOn
      ? Promise.resolve(null)
      : Promise.all([fetchSections(null), fetchBulkEligible(null)]),
  ])

  // A failed read is shown as a failure: an empty detachment picker, or tier chips and a total of 0, would read as "none".
  if (detError) console.error('[employees-list] detachments read failed', { code: detError.code })
  if (countsError) console.error('[employees-list] status counts read failed', { code: countsError.code })
  const detachmentsFailed = Boolean(detError)
  const countsFailed = Boolean(countsError)
  const detachments = (detOptions ?? []) as { id: string; name: string }[]
  const detNames: Record<string, string> = {}
  for (const d of detachments) detNames[d.id] = d.name
  const perStatus = (statusCounts ?? []) as { status: string; total: number }[]
  const tierCountMap = aggregateTierCounts(perStatus)
  const tierCounts = EMPLOYEE_TIERS.map((t) => ({ id: t.id, label: t.label, count: tierCountMap[t.id] }))

  const flaggedSet: Set<string> | null = awolRes.status === 'fulfilled' ? awolRes.value : null
  const medicalExpiredSet: Set<string> | null = medRes.status === 'fulfilled' ? medRes.value : null

  // ── Wave 2 (cohort facet only): the facet rows, then the sections over them ─
  let sectionResult: SectionResult
  let bulkEligibleMatching: number | null
  if (prefetched) {
    ;[sectionResult, bulkEligibleMatching] = prefetched
  } else {
    const facetSets: (Set<string> | null)[] = []
    if (filter.rehiredAwol) facetSets.push(flaggedSet)
    if (filter.medicalExpired) facetSets.push(medicalExpiredSet)
    const facetRows = await buildFacetRows(facetSets)
    ;[sectionResult, bulkEligibleMatching] = await Promise.all([
      fetchSections(facetRows),
      fetchBulkEligible(facetRows),
    ])
    if (facetFailed) {
      sectionResult = { sections: failAllSections(sectionResult.sections), totalMatching: 0 }
      bulkEligibleMatching = null
    }
  }
  const { sections, totalMatching } = sectionResult

  // ── Final wave: the two per-page overlays, which genuinely need the row ids ─
  // Arrival overlay + experience display, in parallel (they were serial). The
  // experience fetch is a bounded per-page join against v_guard_experience_days:
  // the base SELECT deliberately omits experience_* so the default query stays
  // join-eliminated (see the SELECT comment), and this is scoped to exactly the
  // ids on the current page(s), never the full ~11k roster. Non-guards/office
  // aren't in the guard-only view -> x undefined -> renders "—", as before.
  const _allRows = sections.flatMap((s) => s.rows)
  const _rowIds = _allRows.map((r) => r.id)
  const [_arrivalOverlay, _expRows] = await Promise.all([
    getOpenArrivalOverlay(_rowIds),
    selectInChunks<{ employee_id: string; ew_days: number; outside_days: number; has_usable_start: boolean }>(
      _rowIds,
      (chunk) => (supabase as any).from('v_guard_experience_days').select('employee_id, ew_days, outside_days, has_usable_start').in('employee_id', chunk),
    ),
  ])
  const _expMap = new Map(_expRows.map((r) => [r.employee_id, r]))
  for (const r of _allRows) {
    r.arrivalOverlay = _arrivalOverlay.get(r.id) ?? null
    const x = _expMap.get(r.id)
    r.experienceEwDays = x ? x.ew_days : null
    r.experienceOutsideDays = x ? x.outside_days : null
    r.experienceHasStart = x ? x.has_usable_start : undefined
    // PR12 row badge — off the shared flagged set, zero extra queries. The set
    // carries the same `flagged` semantics as loadRehireFlags (evidence union,
    // sibling-expanded); null set (loader failed) → badges absent (advisory).
    r.rehiredAwol = Boolean(flaggedSet?.has(r.id)) && isRehireContext(r.status)
    // Same contract for the medical badge. Terminal guards are excluded here
    // too — an expired medical only matters for someone still on the roster,
    // and this keeps the badge consistent with the facet's row set.
    r.medicalExpired = Boolean(medicalExpiredSet?.has(r.id)) && !TERMINAL.includes(r.status)
  }

  const activeFilters = buildEmployeeActiveFilters(filter, detNames, STATUS_LABELS as Record<string, string>)

  const exportParams = {
    status: params.status, det: params.det, code: params.code, q: params.q, reapplied: params.reapplied,
    rehiredAwol: params.rehiredAwol, medicalExpired: params.medicalExpired,
    band: params.band, workforce: params.workforce,
    cohort: params.cohort,
  }

  // The two cohorts' status vocabularies are disjoint: STATUS_LABELS is the
  // guard workforce, and every office record carries the single training-only
  // status. Offering the guard list on the Office lens would be 28 filters that
  // all return nothing.
  const allStatuses = isOffice
    ? [...EMPLOYEE_TRAINING_ONLY_STATUSES]
    : Object.keys(STATUS_LABELS)

  return (
    <div className={cn(WIDE_PAGE, 'space-y-4 py-4 sm:py-6')}>
      <PageHeading
        title={isOffice ? 'Office staff' : 'Employees'}
        caption={isOffice
          ? 'Head-office records. Not part of the guard workforce, and excluded from every guard headcount.'
          : 'All employees across every tier.'}
        action={canEdit ? <EmployeeAddButton /> : undefined}
        secondary={<>
          <EmployeeExportButton label={isOffice ? 'Office staff' : 'Employees'} filename={`${exportFilename}-${getRequestTodayPHT()}.csv`} columns={exportColumns} exportParams={exportParams} />
          <EmployeeDashboardLink />
        </>}
      />
      <EmployeesNewItemsBanner />
      <div className="space-y-3 empty:hidden">
        {countsFailed && <LoadFailedAlert what="the employee counts" />}
        {detachmentsFailed && <LoadFailedAlert what="the detachment list" />}
        {sections.filter((s) => s.loadFailed).map((s) => (
          <LoadFailedAlert key={s.sectionId} what={grouped ? `the ${tierLabel(s.sectionId)} employees` : 'the employee list'} />
        ))}
      </div>
      <EmployeesListClient
        sections={sections}
        perPage={perPage}
        grouped={grouped}
        canEdit={canEdit}
        canFileMovement={canFileMovement}
        filter={filter}
        activeFilters={activeFilters}
        tierCounts={tierCounts}
        grandTotal={perStatus.reduce((sum, r) => sum + r.total, 0)}
        detachments={detachments}
        statuses={allStatuses}
        bulkEligibleMatching={bulkEligibleMatching}
        countsFailed={countsFailed}
        sortRaw={params.sort ?? null}
        cohort={cohort}
        rankFallbackHint={rankFallback ? RANK_FALLBACK_HINT : null}
      />
    </div>
  )
}
