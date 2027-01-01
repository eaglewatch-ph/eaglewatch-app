// app/dashboard/admin/deployment/guard-movement/page.tsx
//
// Server component. Migrated to the shared QueuePageShell (Task 5.6, Direction
// C Batch 5). All filtering / pagination state lives in the URL so navigation
// is shareable; sort is server-side via the existing `?sort=` parameter.
//
// PRESERVED behavior vs. the prior page (audited against the old file):
//   - In-memory `q` substring search on guard_name AND guard_code (NOT a
//     PostgREST .ilike on the join — the existing pattern).
//   - Server-side sort via `?sort=key:dir` (parseSort + SORT_KEY_TO_COL).
//   - Date filter (`from` / `to`) on `reviewed_at` for the Acknowledged
//     section only. `from` defaults to today when the URL has no `from` key.
//   - Per-type tile grid (22 chips) with live total + pending counts. The
//     total is scoped to a ?window= filed-date window (default last 30 days,
//     void rows excluded — see lib/movements/type-chip-window.ts); the
//     pending count is always all-time (it's the actionable number).
//   - submitter / reviewer / editor name fan-out via auth.users.id →
//     employees.user_id → profiles fallback (no PostgREST join on
//     auth.users — that's not granted to us).
//   - Admin badge: marks rows whose submitter / reviewer / editor holds an
//     admin-tier role on profiles (ADMIN_TIER_ROLES).
//   - `?new=<guardId>` deep-link prefills NewMovementModal.
//   - <MovementRealtime /> live-update subscription.
//   - <GuardMovementTabBarLive /> sibling-route tabs.
//
// NEW in this rewrite:
//   - Four sections (pending / acknowledged / flagged / cancelled) — adds
//     `cancelled` per the state-machine taxonomy.
//   - Count tiles (waiting / approved / oldest / flagged) built from the sections' exact counts (#2609 PR 3b-1).
//   - URL-driven per-section pagination (`<status>_page` + `per_page`,
//     replacing the old expand-all toggle).
//   - StatusInlineSelect wired through the shell's `renderStatus` prop
//     (pending thread S1).
//
// OUT-OF-SCOPE for this batch (consciously deferred; the shell does not yet
// support these without a structural extension):
//   - "Expand all" toggle (old useTableState behavior). Replaced by per-
//     section URL pagination, which is a more honest UX for large lists.
//     OOS-10.
//   - Optimistic local UI on status change. The shell uses router.refresh()
//     instead — small visible delay but consistent with shell's pattern.
//     OOS-9.

import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { redirect } from 'next/navigation'
import { resolvePageDefaultRedirect } from '@/lib/queue-views/page-defaults'
import { headers } from 'next/headers'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { selectAllInChunks, selectInChunks } from '@/lib/supabase/chunked-in'
import { rbtdProof, type RbtdProofLeave } from '@/lib/movements/rbtd-proof'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { getAdminAccess, canEditSection, canActOnAutoFiledResignation } from '@/lib/admin-rbac/access'
import GuardMovementClient from './GuardMovementClient'
import ImportReturnsChip from '@/components/movements/ImportReturnsChip'
import GuardMovementTabBarLive from '@/components/nav/GuardMovementTabBarLive'
import { parseSort } from '@/lib/movements/sort-state'
import { resolveGuardSearch, type GuardSearch } from '@/lib/movements/guard-search'
import {
  GM_OPEN_STATUSES, GM_RBTD_SECTION_IDS, GM_SECTION_ORDER, applyGmSectionFilter, applyGmStatusFilter, describeGmFilter,
  gmSectionStatus, parseGmFilter, serializeGmFilter, type GmSectionId,
} from '@/lib/movements/queue-filter'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import {
  TYPE_CHIP_WINDOWS,
  TYPE_CHIP_WINDOW_LABEL,
  TYPE_CHIP_WINDOW_CAPTION,
  DEFAULT_TYPE_CHIP_WINDOW,
  parseTypeChipWindow,
  typeChipWindowStart,
  type TypeChipWindow,
} from '@/lib/movements/type-chip-window'
import { employeeStatusDotClass, employeeStatusTone } from '@/lib/employee-status-tone'
import { STATUS_TONE_CLASS } from '@/components/ui/status-chip'
import { TAXONOMY_BY_SECTION, type GuardMovementRow } from './guard-movement-config'
import { buildQueueTiles } from './queue-tiles'
import { EMPLOYEE_ON_DUTY_COUNTED_STATUSES } from '@/lib/employee-statuses'
import type { ModalGuard } from '@/lib/movements/modal-guard'
import type { MovementStatus } from '@/lib/movements/status-transitions'
import { aggregateDeploymentStats, type DeploymentCountRow } from '@/lib/movements/deployment-category'
import { ON_LEAVE_MOVEMENTS } from './tracker/categories'
import { getOpenArrivalOverlay } from '@/lib/deployment-soundoff/overlay'
import { getCoverageForDetachments } from '@/lib/detachments/coverage'
import { movementCoverageFields } from '@/lib/movements/pool-coverage-row'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { diffDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import { ADMIN_TIER_ROLES } from '@/lib/roles'

export const metadata = { title: 'Guard Movement' }


export const dynamic = 'force-dynamic'

// All 22 movement types (label-derived) — used by per-type tile grid +
// prefillType fallback for the deep-link modal.
const ALL_MOVEMENT_TYPES = Object.keys(MOVEMENT_LABEL)

// Section render order: GM_SECTION_ORDER (lib/movements/queue-filter.ts) — back-to-duty requests waiting for approval,
// then the approved ones, then the other reports to review, then the folded "Done" lists. The standalone `back_to_duty`
// section is intentionally NOT rendered (Spec A §5.1): it only ever held fulfilled RBTDs, which are now the linked
// `deployed` AO + reachable via Records. back_to_duty rows are still queried below (cheap, for the parent-leave
// resolution) but not shown. The same list drives the bulk "select all matching" resolver.

const PER_PAGE_OPTIONS = [5, 10, 25, 50, 100] as const

function parsePerPage(raw: string | undefined, fallback: number): number {
  const n = parseInt(raw ?? '', 10)
  if ((PER_PAGE_OPTIONS as readonly number[]).includes(n)) return n
  return fallback
}

function parsePage(raw: string | undefined): number {
  const n = parseInt(raw ?? '1', 10)
  return Number.isFinite(n) && n > 0 ? n : 1
}

// Sort key → DB column. `detachment` / `guard` sort A–Z by the joined display
// name (exposed by the v_guard_movement_queue view) — NOT by the raw *_id UUID
// (which ordered randomly). The query below reads from that view so these
// columns exist to ORDER BY.
const SORT_KEY_TO_COL: Record<string, string> = {
  movement:   'movement_type',
  detachment: 'detachment_name',
  guard:      'guard_full_name',
  start_date: 'effective_date',
  end_date:   'expected_return',
}

// Columns selected for the queue rows. Includes every field the new
// GuardMovementRow shape needs (cancellation + snapshot + AO columns +
// photo_urls), plus the raw ID columns we resolve to display names below.
const COLS = `
  id, effective_date, expected_return, movement_type, review_status, notes,
  reviewer_notes, reviewer_id, reviewed_at, created_at, updated_at, edited_by,
  detachment_id, guard_id, submitted_by, duplicate_of, training_warning, applied_to_status,
  recalled_guard_data, vl_proof_ticket_url, pl_marriage_cert_url, ml_birth_cert_url,
  photo_urls, ao_control_no, ao_report_time, ao_shift, ao_sic_id, ao_sounded_off,
  ao_sounded_off_at, cancelled_at, cancelled_by, cancel_reason,
  prior_status, prior_detachment_id,
  withdrawn_at, withdrawn_by, withdrawn_reason,
  rbtd_is_discipline_case, rbtd_violation_count,
  rbtd_leave_type, rbtd_leave_start, resulting_movement_id, guard_status,
  rbtd_recommendation, rbtd_attachment_url, rbtd_texted_attachment_url, rbtd_called_attachment_url,
  rbtd_proof_attachment_url, rbtd_guard_explanation_url, rbtd_atd_attachment_url
`

/** A candidate leave of a return request's guard (an acknowledged leave): the exact-match lookup for the proof files + the View target. */
type RbtdCandidateLeave = RbtdProofLeave & { guard_id: string }

type SearchParams = Promise<{
  type?: string
  det?: string
  q?: string
  /** "By movement type" chip-row count window: 30d | month | all (default 30d). */
  window?: string
  new?: string
  /** Extra prefill for the ?new=<guardId>&type=on_duty_borrowed deep-link
   *  (Augmentation Reports "Offer borrowed movement" button) — the site the
   *  guard is borrowed TO + the date range. Deliberately NOT named `from`/`to`
   *  — those keys already default the Acknowledged section's date filter, so
   *  reusing them here would silently corrupt that filter's URL state. */
  borrowedTo?: string
  /** `placement` with ?new=<guardId>&type=assignment_order: the Assignment Order opens in review-placement mode (#1907) — the
   *  destination starts blank and must be chosen. Opened from the loan return check notice and Borrowed Guards. */
  review?: string
  prefillFrom?: string
  prefillTo?: string
  from?: string
  to?: string
  pending_from?: string
  pending_to?: string
  needs_review_from?: string
  needs_review_to?: string
  flagged_from?: string
  flagged_to?: string
  approved_back_to_duty_from?: string
  approved_back_to_duty_to?: string
  back_to_duty_from?: string
  back_to_duty_to?: string
  sort?: string
  per_page?: string
  pending_page?: string
  rbtd_pending_page?: string
  rbtd_needs_review_page?: string
  rbtd_flagged_page?: string
  needs_review_page?: string
  acknowledged_page?: string
  flagged_page?: string
  approved_back_to_duty_page?: string
  back_to_duty_page?: string
  cancelled_page?: string
  withdrawn_page?: string
  deployed_page?: string
  deployed_from?: string
  deployed_to?: string
  borrowed_page?: string
  /** [X2] `source=roster-import-returns&created_from&created_to`: only the returns a roster import filed (parseGmFilter reads them). */
  source?: string
  created_from?: string
  created_to?: string
}>

export default async function GuardMovementPage({
  searchParams,
}: {
  searchParams: SearchParams
}) {
  const sp = await searchParams
  const __defaultQuery = await resolvePageDefaultRedirect('guard-movement', sp as Record<string, string | string[] | undefined>)
  if (__defaultQuery) redirect(`/dashboard/admin/deployment/guard-movement?${__defaultQuery}`)
  const newGuardId = sp.new ?? ''
  const sort = sp.sort
  const chipWindow = parseTypeChipWindow(sp.window)

  // Per-section date filters + type / detachment / search, parsed by the SAME
  // module the bulk "select all matching" resolver uses
  // (lib/movements/queue-filter.ts), so the page and the resolver cannot drift.
  // Acknowledged / RBTD / Deployed default to today (PHT); Pending, Needs review
  // and Flagged default to ALL (an explicit empty string = the user cleared it).
  const today = getRequestTodayPHT()
  const filter = parseGmFilter(sp as Record<string, string | undefined>, today)
  const { type, det, q } = filter
  // Chip-row window start (PHT date, filed-date filter) — null = all time.
  const chipFrom = typeChipWindowStart(chipWindow, today)
  const ackFrom = filter.dates.acknowledged.from
  const ackTo = filter.dates.acknowledged.to
  const abtdFrom = filter.dates.approved_back_to_duty.from
  const abtdTo = filter.dates.approved_back_to_duty.to
  const btdFrom = filter.dates.back_to_duty.from
  const btdTo = filter.dates.back_to_duty.to
  // DEPLOYED mirrors Acknowledged: default-to-today. It keys on effective_date
  // (the AO's effective day, per spec §5.5 — the same attribution as the stats
  // RPC), see lib/movements/queue-filter.ts.
  const deployedFrom = filter.dates.deployed.from
  const deployedTo = filter.dates.deployed.to

  const parsedSort = parseSort(sort)

  // Viewport-aware per_page default (mobile gets 5; desktop 10).
  const ua = (await headers()).get('user-agent') ?? ''
  const isMobile = /Mobi|Android|iPhone|iPad|iPod/i.test(ua)
  const defaultPerPage = isMobile ? 5 : 10
  const perPage = parsePerPage(sp.per_page, defaultPerPage)

  const pageBySection: Record<GmSectionId | 'back_to_duty', number> = {
    rbtd_pending:      parsePage(sp.rbtd_pending_page),
    rbtd_needs_review: parsePage(sp.rbtd_needs_review_page),
    rbtd_flagged:      parsePage(sp.rbtd_flagged_page),
    pending:      parsePage(sp.pending_page),
    needs_review: parsePage(sp.needs_review_page),
    acknowledged: parsePage(sp.acknowledged_page),
    flagged:      parsePage(sp.flagged_page),
    approved_back_to_duty: parsePage(sp.approved_back_to_duty_page),
    back_to_duty:          parsePage(sp.back_to_duty_page),
    cancelled:    parsePage(sp.cancelled_page),
    withdrawn:    parsePage(sp.withdrawn_page),
    deployed:     parsePage(sp.deployed_page),
    borrowed:     parsePage(sp.borrowed_page),
  }

  const supabase = await createClient()
  const user = await getAuthUser()
  // The admin layout already sends a signed-out visitor to /login; this narrows `user` so the forms get a real upload id.
  if (!user) redirect('/login')

  // Guard name/code search, resolved ONCE and applied server-side inside every
  // per-status buildQuery (below) so it narrows rows AND the exact-count before
  // pagination — the old in-memory applyQ only searched the current page and
  // left the section counts wrong. Shared with the Records tab via
  // lib/movements/guard-search.ts.
  //
  // FAIL CLOSED: if the guard-code lookup behind a search errors,
  // resolveGuardSearch throws ('Guard search failed'). The page must never
  // silently list a narrower (name-only) set of rows, so on a failure NO section
  // is queried or shown: the client gets `searchFailed` (a fixed "Search
  // failed — try again" card) and empty sections, while the tab bar, metrics and
  // filter bar stay (they do not depend on the search). The count tiles DO depend on it: none of their reads ran, so
  // they show a dash (unavailable), never a 0. It used to
  // throw the whole queue to app/dashboard/admin/error.tsx.
  let guardSearch: GuardSearch = { tokens: [], codeIds: [] }
  let searchFailed = false
  try {
    guardSearch = await resolveGuardSearch(supabase, q)
  } catch {
    // resolveGuardSearch has already logged the lookup error (constant message + code).
    searchFailed = true
  }
  /** A section read; with a failed search it is an empty result, never an unfiltered query. */
  const sectionQuery = async (id: GmSectionId | 'back_to_duty') => {
    if (searchFailed) return { data: [], count: 0 }
    const res = await buildQuery(id)
    // PostgREST answers an offset beyond the exact count with 416 / PGRST103 (no rows, no count), not an empty page: a
    // stale ?<section>_page (a date filter or a bulk action left fewer rows) must not read as a failed section. Page 1 is
    // always satisfiable, so serve it (and report it as the page shown).
    if (res.error?.code === 'PGRST103' && pageBySection[id] > 1) {
      pageBySection[id] = 1
      return buildQuery(id)
    }
    return res
  }

  /** The queue view narrowed to ONE section (status + that section's dates + the RBTD / Other type split + type,
   *  detachment and search). `back_to_duty` is not a section: it only feeds the parent-leave resolution. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function sectionView(id: GmSectionId | 'back_to_duty', select: any): any {
    return id === 'back_to_duty'
      ? applyGmStatusFilter(select, 'back_to_duty', filter, guardSearch)
      : applyGmSectionFilter(select, id, filter, guardSearch)
  }

  function buildQuery(id: GmSectionId | 'back_to_duty') {
    const status = id === 'back_to_duty' ? 'back_to_duty' : gmSectionStatus(id)
    const page = pageBySection[id]
    const offset = (page - 1) * perPage
    const upper = offset + perPage - 1

    // Read from the joined view so detachment/guard A–Z can ORDER BY the
    // display name (guard_full_name / detachment_name), not the raw UUID.
    // The view is `SELECT gmr.*, …` so every COLS field still resolves.
    // Every filter (status, per-section dates, borrowed-active-only, type,
    // detachment, guard name/code search) comes from the shared module; the page
    // only adds the select, ordering and paging.
    let q2 = sectionView(
      id,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('v_guard_movement_queue').select(COLS, { count: 'exact' }),
    ).range(offset, upper)

    if (sort === 'violations') {
      // Power-user URL knob: ?sort=violations — sort by rbtd_violation_count
      // desc (nulls last), then created_at desc as tiebreak.
      q2 = q2
        .order('rbtd_violation_count', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
    } else if (parsedSort && SORT_KEY_TO_COL[parsedSort.key]) {
      // created_at as a stable tiebreaker so rows with equal sort values (e.g.
      // two movements at the same detachment) keep a deterministic order across
      // pages — without it, ties can duplicate/skip between page boundaries.
      q2 = q2
        .order(SORT_KEY_TO_COL[parsedSort.key], { ascending: parsedSort.dir === 'asc', nullsFirst: false })
        .order('created_at', { ascending: false })
    } else if (status === 'deployed') {
      q2 = q2.order('effective_date', { ascending: false }).order('reviewed_at', { ascending: false })
    } else if (status === 'acknowledged' || status === 'approved_back_to_duty' || status === 'back_to_duty') {
      q2 = q2.order('reviewed_at', { ascending: false })
    } else {
      q2 = q2.order('created_at', { ascending: false })
    }

    return q2
  }

  // Arguments for the deployed-stats RPC are derived from searchParams +
  // todayPHT() — both known before the fan-out — so we compute them here
  // and fire the RPC in the main parallel batch below.
  const deployedRpcFrom = deployedFrom || today
  const deployedRpcTo   = deployedTo || deployedFrom || today

  // The count tiles' two extra reads (skipped with a failed search, like the sections):
  //  - approved requests whose guard is already back on duty (left out of the "Approved" tile);
  //  - the oldest waiting back-to-duty request, per RBTD section (the min is taken below).
  const approvedOnDutyQuery = searchFailed
    ? Promise.resolve({ count: 0 })
    : sectionView(
        'approved_back_to_duty',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any).from('v_guard_movement_queue').select('id', { count: 'exact', head: true }),
      ).in('guard_status', [...EMPLOYEE_ON_DUTY_COUNTED_STATUSES])
  const oldestWaitingQueries = GM_RBTD_SECTION_IDS.map((id) =>
    searchFailed
      ? Promise.resolve({ data: [] })
      : sectionView(
          id,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (supabase as any).from('v_guard_movement_queue').select('created_at'),
        ).order('created_at', { ascending: true }).limit(1),
  )

  // Parallelize: section queries + admin access + detachments list +
  // per-type tile counts (windowed by ?window=, void rows excluded) +
  // ?new prefill + admin-role set + deployed-stats RPC + the count tiles' reads.
  const [
    sectionResults,
    backToDutyRes,
    detListRes,
    typeCountsRes,
    prefillRes,
    adminAccess,
    adminProfilesRes,
    deployedCountsRes,
    approvedOnDutyRes,
    oldestWaitingRes,
  ] = await Promise.all([
    Promise.all(GM_SECTION_ORDER.map((id) => sectionQuery(id))),
    sectionQuery('back_to_duty'),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachments').select('id, name').order('name'),
    // Tile-grid counter source: server-side aggregate via the
    // gm_type_counts(p_from) RPC — `total` counts non-void reports filed
    // on/after p_from (null = all time); `pending` is always all-time. See
    // migration 20260805190000_gm_type_counts_window.sql.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).rpc('gm_type_counts', { p_from: chipFrom }),
    newGuardId
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? (supabase as any).from('employees')
          .select('id, full_name, guard_code, position, detachment_id')
          .eq('id', newGuardId)
          .maybeSingle()
      : Promise.resolve({ data: null }),
    // Admin RBAC — cached per request (React cache()), so parallel here
    // costs zero extra round-trips if getAdminAccess() is called elsewhere
    // in the same request (e.g. the sidebar layout).
    getAdminAccess(),
    // Admin role set — no dependency on fan-out results; hoisted into
    // the main batch so it runs concurrently.
    // Admin pill follows the admin tier (admin | super_admin | department_manager),
    // not only the injected 'admin' role.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('profiles').select('id').overlaps('roles', [...ADMIN_TIER_ROLES]),
    // Deployed-stats RPC — arguments come from searchParams / todayPHT()
    // (computed above), no dependency on fan-out results; hoisted here.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).rpc('daily_deployment_counts', {
      p_from: deployedRpcFrom,
      p_to: deployedRpcTo,
      p_detachment: det ?? null,
    }),
    approvedOnDutyQuery,
    Promise.all(oldestWaitingQueries),
  ])
  const resBySection = Object.fromEntries(GM_SECTION_ORDER.map((id, i) => [id, sectionResults[i]])) as Record<GmSectionId, (typeof sectionResults)[number]>

  // ── Per-type chip counts (windowed totals + all-time pending) ────────────
  // gm_type_counts returns one row per movement_type with `total` and
  // `pending` already aggregated. Types with zero rows are absent from the
  // RPC result; the client fills them in as 0 via Object.keys(MOVEMENT_LABEL).
  const totalByType   = new Map<string, number>()
  const pendingByType = new Map<string, number>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const r of ((typeCountsRes.data ?? []) as Array<{ movement_type: string; total: number; pending: number }>)) {
    totalByType.set(r.movement_type, r.total)
    if (r.pending > 0) pendingByType.set(r.movement_type, r.pending)
  }

  // ── Detachment lookup ────────────────────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const detList = (detListRes.data ?? []) as Array<{ id: string; name: string }>
  const detName = new Map<string, string>(detList.map((d) => [d.id, d.name]))

  // ── Employee fan-out (one round-trip across all four sections) ───────────
  const rawBySection = Object.fromEntries(
    GM_SECTION_ORDER.map((id) => [id, resBySection[id].data ?? []]),
  ) as Record<GmSectionId, unknown[]>
  const countBySection = Object.fromEntries(
    GM_SECTION_ORDER.map((id) => [id, resBySection[id].count ?? 0]),
  ) as Record<GmSectionId, number>
  const backToDutyRaw: unknown[] = backToDutyRes.data ?? []

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const allRaw = ([] as any[]).concat(
    ...GM_SECTION_ORDER.filter((id) => id !== 'borrowed').map((id) => rawBySection[id]),
    backToDutyRaw,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ) as any[]
  const employeeIds = Array.from(new Set(
    allRaw.map((r) => r.guard_id).filter(Boolean),
  ))

  // ── Auth-user → name resolution inputs (submitter / reviewer / editor) ───
  // submitted_by / reviewer_id / edited_by are auth.users(id) FKs. We resolve
  // each via employees.user_id first, then fall back to profiles. We CANNOT
  // PostgREST-embed from auth.users here — the join isn't granted to us.
  const submitterAuthIds = Array.from(new Set([
    ...allRaw.map((r) => r.submitted_by),
    ...allRaw.map((r) => r.reviewer_id),
    ...allRaw.map((r) => r.edited_by),
    ...allRaw.map((r) => r.cancelled_by),
    ...allRaw.map((r) => r.withdrawn_by),
  ].filter(Boolean) as string[]))

  // RBTD parent-leave candidates (matched in JS further down).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rbtdRawRows = [
    ...(rawBySection.approved_back_to_duty ?? []),
    ...backToDutyRaw,
  ] as any[]
  // WAITING return requests (pending / needs review / flagged): their proof files are projected in toRow (lib/movements/rbtd-proof.ts),
  // which also needs the guard's acknowledged leaves (screening proof the filer did not re-upload stays on the leave).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rbtdWaitingRaw = GM_RBTD_SECTION_IDS.flatMap((id) => (rawBySection[id] ?? []) as any[])
  const rbtdGuardIds = [...new Set([...rbtdRawRows, ...rbtdWaitingRaw].map((r) => r.guard_id).filter(Boolean))]

  // The three post-fan-out enrichments below derive their inputs from the
  // already-fetched allRaw/rawBySection and produce disjoint maps only joined
  // in toRow() — no cross-dependency, so they run concurrently (they used to
  // be three sequential await blocks; audit Tier-2 item 9a). All .in() lists
  // stay chunked — at per_page=100 × 5 sections they can exceed the
  // ~100-UUID URL-truncation threshold (CLAUDE.md hard rule).
  const [emps, userIdToName, rbtdCandidateRes, piiByGuard] = await Promise.all([
    // Employee enrichment for every row's guard.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    selectInChunks<any>(employeeIds, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('employees')
        .select('id, full_name, user_id, guard_code, position, photo_url, detachment_id')
        .in('id', chunk),
    ),
    // Auth-user names (internally sequential by necessity: the profiles
    // fallback only queries ids the employees pass didn't resolve).
    (async () => {
      const names = new Map<string, string>()
      if (!submitterAuthIds.length) return names
      const empsByUser = await selectInChunks<{ user_id: string | null; full_name: string | null }>(
        submitterAuthIds,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (chunk) => (supabase as any).from('employees').select('user_id, full_name').in('user_id', chunk),
      )
      // Multiple employees can share a user_id (data quirk — same auth account
      // linked to several employee rows). First non-empty wins.
      for (const e of empsByUser) {
        if (e.user_id && !names.has(e.user_id) && e.full_name) {
          names.set(e.user_id, e.full_name)
        }
      }
      // Profile fallback for auth users without a linked employee row.
      const missing = submitterAuthIds.filter((id) => !names.has(id))
      if (missing.length) {
        const profs = await selectInChunks<{ id: string; first_name: string | null; last_name: string | null; full_name: string | null }>(
          missing,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (chunk) => (supabase as any).from('profiles').select('id, first_name, last_name, full_name').in('id', chunk),
        )
        for (const p of profs) {
          const name = [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || p.full_name || '(unnamed)'
          names.set(p.id, name)
        }
      }
      return names
    })(),
    // Candidate original leaves for RBTD rows. A failed read is NOT an empty list: the proof of a waiting request is then unknown
    // ('error' → "Proof: —"), and "View leave →" is absent as before.
    rbtdGuardIds.length
      ? selectAllInChunks<RbtdCandidateLeave>(rbtdGuardIds, (chunk) =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (supabase as any)
            .from('guard_movement_reports')
            .select('id, guard_id, movement_type, effective_date, scr_texted_attachment_url, scr_called_attachment_url, scr_proof_attachment_url')
            .in('guard_id', chunk)
            .in('movement_type', [...ON_LEAVE_MOVEMENTS])
            .eq('review_status', 'acknowledged'),
        ).catch(() => 'error' as const)
      : Promise.resolve([] as RbtdCandidateLeave[]),
    // Phone number for the queue rows — closed to `authenticated` by the
    // employees column grant. Gated by guard-movement/layout.tsx, which wraps
    // every page in this route.
    loadEmployeePii(employeeIds, ['contact_number'], 'requireAdmin() in guard-movement/layout.tsx'),
  ])

  const rbtdCandidateLeaves: RbtdCandidateLeave[] = rbtdCandidateRes === 'error' ? [] : rbtdCandidateRes
  // Candidates per guard, for the exact-match proof lookup (the nearest-date View target below keeps its own grouping).
  const leavesByGuard = new Map<string, RbtdProofLeave[]>()
  for (const lv of rbtdCandidateLeaves) {
    const arr = leavesByGuard.get(lv.guard_id) ?? []
    arr.push(lv); leavesByGuard.set(lv.guard_id, arr)
  }
  const waitingIds = new Set<string>(rbtdWaitingRaw.map((r) => String(r.id)))

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const empRow = new Map<string, any>((emps as any[]).map((e: any) => [e.id, e]))

  // ── Admin role set ───────────────────────────────────────────────────────
  // Result already fetched in the main Promise.all above (adminProfilesRes).
  const adminUserIds = new Set<string>(
    ((adminProfilesRes.data ?? []) as Array<{ id: string }>).map((p) => p.id),
  )

  // ── Map raw rows → GuardMovementRow ──────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function toRow(r: any): GuardMovementRow {
    const emp = empRow.get(r.guard_id)
    const attachmentCount =
      (r.vl_proof_ticket_url ? 1 : 0) +
      (r.pl_marriage_cert_url ? 1 : 0) +
      (r.ml_birth_cert_url    ? 1 : 0)
    const recalledName: string | null =
      r.recalled_guard_data && typeof r.recalled_guard_data === 'object'
        ? (r.recalled_guard_data.guard_name ?? null)
        : null
    return {
      id:               String(r.id),
      movement_type:    r.movement_type,
      review_status:    r.review_status as MovementStatus,

      guard_id:         String(r.guard_id ?? ''),
      guard_name:       emp?.full_name ?? '—',
      guard_code:       emp?.guard_code ?? '',
      guard_position:   emp?.position ?? '',
      guard_photo_url:  emp?.photo_url ?? null,
      guard_contact_number: piiByGuard.get(r.guard_id)?.contact_number ?? null,

      detachment_id:    r.detachment_id ?? null,
      detachment_name:  r.detachment_id ? (detName.get(r.detachment_id) ?? '—') : null,

      effective_date:   String(r.effective_date),
      expected_return:  r.expected_return ?? null,
      notes:            r.notes ?? null,
      reviewer_notes:   r.reviewer_notes ?? null,
      created_at:       String(r.created_at),
      reviewed_at:      r.reviewed_at ?? null,
      updated_at:       r.updated_at ?? null,

      supervisor_name:   r.submitted_by ? (userIdToName.get(r.submitted_by) ?? '—') : '—',
      submitted_by:      r.submitted_by ?? null,
      reviewer_name:     r.reviewer_id  ? (userIdToName.get(r.reviewer_id)  ?? null) : null,
      edited_by_name:    r.edited_by    ? (userIdToName.get(r.edited_by)    ?? null) : null,
      submitted_by_admin: r.submitted_by ? adminUserIds.has(r.submitted_by) : false,
      reviewer_is_admin:  r.reviewer_id  ? adminUserIds.has(r.reviewer_id)  : false,
      edited_by_is_admin: r.edited_by    ? adminUserIds.has(r.edited_by)    : false,

      applied_to_status: r.applied_to_status ?? null,
      duplicate_of:      r.duplicate_of ?? null,
      training_warning:  r.training_warning ?? null,

      recalled_replacement_name: recalledName,
      attachment_count:          attachmentCount,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      photo_urls:                Array.isArray(r.photo_urls) ? (r.photo_urls as string[]) : [],

      ao_control_no:     r.ao_control_no ?? null,
      ao_report_time:    r.ao_report_time ?? null,
      ao_shift:          (r.ao_shift as 'DS' | 'NS' | null) ?? null,
      ao_sic_id:         r.ao_sic_id ?? null,
      ao_sounded_off:    r.ao_sounded_off ?? null,
      ao_sounded_off_at: r.ao_sounded_off_at ?? null,

      cancelled_at:        r.cancelled_at ?? null,
      cancelled_by:        r.cancelled_by ?? null,
      cancel_reason:       r.cancel_reason ?? null,
      prior_status:        r.prior_status ?? null,
      prior_detachment_id: r.prior_detachment_id ?? null,
      prior_detachment_name: r.prior_detachment_id ? (detName.get(r.prior_detachment_id) ?? null) : null,

      withdrawn_at:        r.withdrawn_at ?? null,
      withdrawn_by:        r.withdrawn_by ?? null,
      withdrawn_reason:    r.withdrawn_reason ?? null,

      rbtd_is_discipline_case: r.rbtd_is_discipline_case ?? null,
      rbtd_violation_count:    r.rbtd_violation_count    ?? null,

      resulting_movement_id:    r.resulting_movement_id ?? null,
      returns_from_movement_id: returnsFromByRow.get(r.id) ?? null,
      rbtd_leave_type:          r.rbtd_leave_type ?? null,
      rbtd_leave_start:         r.rbtd_leave_start ?? null,
      rbtd_recommendation:      r.rbtd_recommendation ?? null,
      rbtd_proof: waitingIds.has(String(r.id))
        ? rbtdProof(r, rbtdCandidateRes === 'error' ? 'error' : (leavesByGuard.get(r.guard_id) ?? []))
        : null,
      guard_already_on_duty:
        r.movement_type === 'request_back_to_duty' && r.review_status === 'approved_back_to_duty'
        && (EMPLOYEE_ON_DUTY_COUNTED_STATUSES as readonly string[]).includes(r.guard_status ?? ''),
    }
  }

  // ── RBTD parent-leave resolution (the "View original leave" target) ──────
  // Match each RBTD row to the original leave it returns from (candidates
  // batch-fetched in the Promise.all above) by guard_id + nearest
  // effective_date to rbtd_leave_start.
  const returnsFromByRow = new Map<string, string>()
  if (rbtdCandidateLeaves.length) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const byGuard = new Map<string, any[]>()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const lv of rbtdCandidateLeaves as any[]) {
      const arr = byGuard.get(lv.guard_id) ?? []
      arr.push(lv); byGuard.set(lv.guard_id, arr)
    }
    // Best-effort View target (non-authoritative navigation): point at the
    // leave the guard was actually on when returning.
    for (const r of rbtdRawRows) {
      const cands = byGuard.get(r.guard_id) ?? []
      if (!cands.length) continue
      let target
      if (r.rbtd_leave_start) {
        const start = +new Date(r.rbtd_leave_start)
        // Prefer the most-recent leave that began at/before the return's leave-start.
        const atOrBefore = cands
          .filter((c: any) => +new Date(c.effective_date) <= start)
          .sort((a: any, b: any) => +new Date(b.effective_date) - +new Date(a.effective_date))
        target = atOrBefore[0]
          // Fallback: nearest by absolute distance (handles slightly-off dates).
          ?? cands.reduce((best: any, c: any) =>
              Math.abs(+new Date(c.effective_date) - start) <
              Math.abs(+new Date(best.effective_date) - start) ? c : best)
      } else {
        target = [...cands].sort((a: any, b: any) => +new Date(b.effective_date) - +new Date(a.effective_date))[0]
      }
      if (target?.id) returnsFromByRow.set(r.id, target.id)
    }
  }

  // Rows come back already narrowed by the server-side guardSearch (applied in
  // buildQuery), so no in-memory post-filter — the section counts stay accurate.
  const rowsBySection = Object.fromEntries(
    GM_SECTION_ORDER.map((id) => [id, (rawBySection[id] as unknown[]).map(toRow)]),
  ) as Record<GmSectionId, GuardMovementRow[]>

  // ── Arrival overlay (deployed rows) + Live Relievers/MDDBDO (all rows) ────
  // These two enrichments are independent, so run them in one Promise.all to
  // avoid two sequential post-query hops (CLAUDE.md "optimize loading times").
  //   - Arrival overlay: one fetch for all deployed guard ids → per-row chip.
  //   - Relievers/MDDBDO: distinct home detachments across ALL sections,
  //     computed LIVE (augmentation + reliever_ratio fetched in the same
  //     50-chunk loop as the coverage IDOF + on-duty counts → no N+1).
  //     RelieverCoverageCell renders nothing for rows whose detachment has no
  //     ratio (k null) or no detachment_id.
  const _allQueueRows = Object.values(rowsBySection).flat()
  const _relieverDetIds = [...new Set(_allQueueRows.map((r) => r.detachment_id).filter(Boolean))] as string[]
  const [_arrivalOv, _relieverByDet] = await Promise.all([
    rowsBySection.deployed.length
      ? getOpenArrivalOverlay(
          rowsBySection.deployed.map((r) => r.guard_id),
          // Scope the obligation load to this page's deployed detachments —
          // the AO behind each deployed row lives in this set, so every row
          // still resolves its chip without the app-wide load (audit 9c).
          { detachmentIds: [...new Set(rowsBySection.deployed.map((r) => r.detachment_id).filter(Boolean))] as string[] },
        )
      : Promise.resolve(null),
    _relieverDetIds.length
      ? getCoverageForDetachments(supabase, _relieverDetIds, getRequestTodayPHT(), { withRelievers: true })
      : Promise.resolve(null),
  ])
  if (_arrivalOv) {
    for (const r of rowsBySection.deployed) r.arrivalOverlay = _arrivalOv.get(r.guard_id) ?? null
  }
  if (_relieverByDet) {
    for (const r of _allQueueRows) {
      // Admin page: a sub shows its POOL's figures, labelled "Pool · {main}" (spec §6.2/§8).
      Object.assign(r, movementCoverageFields(r.detachment_id ? _relieverByDet.get(r.detachment_id) : undefined))
    }
  }

  // ── Count tiles ──────────────────────────────────────────────────────────
  // Exact section counts (so they follow the search / detachment / type filters and count rows past page 1), the
  // approved requests whose guard is already back on duty, and the age of the oldest waiting request (PHT days).
  // gm_sla_metrics is no longer read here (the RPC itself is untouched).
  // A read that failed is "unavailable", never 0 / "younger request is the oldest": the tiles show a dash for it and the
  // section is marked not loaded (hard rule h19: every Supabase .error is inspected).
  // With a failed guard search no section read ran, so every section counts as failed (the tiles show a dash, not 0).
  const failedSections = GM_SECTION_ORDER.filter((id) => searchFailed || !!resBySection[id].error)
  const oldestReads = oldestWaitingRes as Array<{ data?: Array<{ created_at: string }> | null; error?: unknown }>
  let oldestWaiting: { days: number; sectionId: GmSectionId } | 'unavailable' | null = null
  if (searchFailed || oldestReads.some((res) => !!res.error)) {
    oldestWaiting = 'unavailable'
  } else {
    // The oldest across the three waiting lists, with the list that holds it (the tile jumps there).
    let best: { createdAt: string; sectionId: GmSectionId } | null = null
    oldestReads.forEach((res, i) => {
      const createdAt = res.data?.[0]?.created_at
      if (createdAt && (!best || createdAt < best.createdAt)) best = { createdAt, sectionId: GM_RBTD_SECTION_IDS[i] }
    })
    const oldest = best as { createdAt: string; sectionId: GmSectionId } | null
    if (oldest) oldestWaiting = { days: Math.max(0, diffDaysPHT(phtDateOf(oldest.createdAt), today)), sectionId: oldest.sectionId }
  }
  const tiles = buildQueueTiles({
    countBySection,
    failedSections,
    approvedOnDuty: searchFailed || approvedOnDutyRes.error ? null : (approvedOnDutyRes.count ?? 0),
    oldestWaiting,
  })

  // ── DEPLOYED panel stats (A3 §5.5) ───────────────────────────────────────
  // Same effective-date window as the Deployed section + the active detachment
  // filter. RAW groupings from the RPC; category derived in JS (single source).
  // deployedRpcFrom / deployedRpcTo were computed before the main Promise.all
  // and the RPC result is already in deployedCountsRes (fetched in parallel).
  const deployedStats = aggregateDeploymentStats((deployedCountsRes.data ?? []) as DeploymentCountRow[])
  const deployedReportHref =
    `/dashboard/admin/deployment/guard-movement/deployment-report`
    + `?from=${encodeURIComponent(deployedRpcFrom)}&to=${encodeURIComponent(deployedRpcTo)}`
    + (det ? `&det=${encodeURIComponent(det)}` : '')

  // ── "Select all matching" ────────────────────────────────────────────────
  // totalMatching = the exact per-section counts fetched above, summed over the sections the page renders —
  // so the banner's number is what the resolver reads. `filter` is the PARSED filter (default-to-today dates
  // already explicit), so a selection made before PHT midnight resolves the dates the user saw. Plain data only:
  // `recountSelection` is attached in the client (no function crosses the server→client boundary).
  // "Select all matching" covers the OPEN lists only (scope 'open'), never the folded Done lists.
  const selectAllTotal = GM_SECTION_ORDER
    .filter((id) => (GM_OPEN_STATUSES as readonly string[]).includes(gmSectionStatus(id)))
    .reduce((n, id) => n + countBySection[id], 0)

  // ── Sections payload for the shell ───────────────────────────────────────
  // (A failed guard search shows no sections at all — see `searchFailed` above.)
  // A Done list a link points at starts open: its own range is explicit in the URL, or the roster-import-returns filter
  // is set (it only matches rows that land in these lists). Otherwise Done stays folded.
  const importReturnsOpen = (['acknowledged', 'deployed', 'borrowed'] as GmSectionId[])
  const doneStartsOpen = (id: GmSectionId) =>
    (id === 'acknowledged' && (sp.from !== undefined || sp.to !== undefined))
    || (id === 'deployed' && (sp.deployed_from !== undefined || sp.deployed_to !== undefined))
    || (!!filter.importReturns && importReturnsOpen.includes(id))
  const sections = searchFailed ? [] : GM_SECTION_ORDER.map((id) => ({
    taxonomy:  doneStartsOpen(id) ? { ...TAXONOMY_BY_SECTION[id], defaultCollapsed: false } : TAXONOMY_BY_SECTION[id],
    rows:      rowsBySection[id],
    totalRows: countBySection[id],
    loadFailed: failedSections.includes(id),
    page:      pageBySection[id],
    perPage,
  }))

  // ── Prefill guard for ?new=<guardId> deep-link ───────────────────────────
  let prefillGuard: ModalGuard | null = null
  const prefillType = ALL_MOVEMENT_TYPES.includes(type) ? type : 'on_sick_leave'
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const prefillRow = prefillRes.data as any
  if (prefillRow) {
    prefillGuard = {
      id:             prefillRow.id,
      full_name:      prefillRow.full_name ?? '(unnamed)',
      guard_code:     prefillRow.guard_code ?? '',
      guard_position: prefillRow.position ?? '',
      detachment_id:  prefillRow.detachment_id ?? '',
    }
  }

  // ── Extra prefill for the deep-link (borrowed-to detachment + date range) ──
  // Only meaningful alongside a resolved prefillGuard; flows straight through
  // to the typed form's `initial` prop (create-mode — no editingId).
  let prefillInitial: Record<string, unknown> | null = null
  const reviewPlacement = prefillGuard !== null && sp.review === 'placement' && prefillType === 'assignment_order'
  if (prefillGuard && (sp.borrowedTo || sp.prefillFrom || sp.prefillTo || reviewPlacement)) {
    prefillInitial = {
      ...(reviewPlacement ? { review_placement: true } : {}),
      ...(sp.borrowedTo ? { borrowed_to_detachment_id: sp.borrowedTo } : {}),
      ...(sp.prefillFrom ? { effective_date: sp.prefillFrom } : {}),
      ...(sp.prefillTo ? { expected_return: sp.prefillTo } : {}),
    }
  }

  const detachments = detList

  // ── RBAC props for the Actions column ────────────────────────────────────
  const isSuperAdmin = adminAccess?.isSuperAdmin ?? false
  const canEdit = canEditSection(adminAccess, 'deployment')

  // ── CSV export filter (on-demand) ────────────────────────────────────────
  // The full filtered list is not loaded on every render. The export takes the page's own parsed filter, serialized
  // exactly as "select all matching" serializes it (per-section date ranges, PHT bounds, name/code search), and the
  // client calls exportGuardMovementRows(exportFilter) when the user clicks Download CSV.
  const exportFilter = serializeGmFilter(filter)

  // ── Per-type tile grid (rendered above the shell — Option B from
  // deviation doc §3.6) ─────────────────────────────────────────────────────
  // We render this in the server page rather than via filterConfig.extraSlots
  // because the grid is full-width and prefers to sit below the title, above
  // the filter bar — extraSlots places content inside the FilterBar's right-
  // hand control cluster which is wrong layout-wise. Mobile users still get
  // the type pills via the shell's FilterBar.typePills.
  // Per-type tile grid. Visible on every breakpoint:
  //   - Mobile (≤sm): 2-column, compact (label only + count, no padding chrome)
  //   - Tablet (md): 3–4 column
  //   - Desktop (lg+): 5-column
  // The shell's FilterBar typePills used to back-fill the mobile case but
  // we removed those (they duplicated the tiles); the tiles themselves now
  // serve both surfaces.
  // Window-picker links always carry an explicit `window=` (even the default)
  // so the resulting URL has a filter param and never triggers the saved-view
  // default redirect. Chip links carry the window only when non-default, to
  // keep the common URLs short.
  const windowHref = (w: TypeChipWindow) => {
    const params = new URLSearchParams({ window: w })
    if (type !== 'all') params.set('type', type)
    return `/dashboard/admin/deployment/guard-movement?${params.toString()}`
  }
  const chipHref = (t: string) =>
    `/dashboard/admin/deployment/guard-movement?type=${t}${
      chipWindow !== DEFAULT_TYPE_CHIP_WINDOW ? `&window=${chipWindow}` : ''
    }`

  // The 24 type tiles fold behind one "By movement type" summary (open while a type filter is set); the tiles
  // themselves are still the type filter.
  const tileGrid = (
    <details open={type !== 'all'} className="group">
      <summary className={cn(TAP_MD, 'flex min-h-11 cursor-pointer items-center gap-2 text-xs font-semibold text-muted-foreground uppercase tracking-wide')}>
        By movement type
        <span className="ml-1 normal-case tracking-normal text-muted-foreground group-open:hidden" aria-hidden="true">▾</span>
        {type !== 'all' && (
          <span className="font-normal normal-case tracking-normal text-muted-foreground">· {MOVEMENT_LABEL[type] ?? type}</span>
        )}
      </summary>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 mb-2">
        <p className="text-xs text-muted-foreground">
          <span className="font-normal text-muted-foreground">
            {TYPE_CHIP_WINDOW_CAPTION[chipWindow]} · excludes cancelled/withdrawn ·{' '}
            <span className="font-semibold text-amber-600">amber</span> = awaiting review (any date)
          </span>
        </p>
        <div className="flex items-center gap-1" role="group" aria-label="Chip count window">
          {TYPE_CHIP_WINDOWS.map((w) => (
            <a
              key={w}
              href={windowHref(w)}
              aria-current={chipWindow === w ? 'true' : undefined}
              className={cn(
                TAP_MD,
                'inline-flex items-center md:inline rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors',
                chipWindow === w
                  ? 'border-blue-600 bg-blue-600 text-white'
                  : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
              )}
            >
              {TYPE_CHIP_WINDOW_LABEL[w]}
            </a>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-2">
        {Object.entries(MOVEMENT_LABEL).map(([value, label]) => {
          const total   = totalByType.get(value) ?? 0
          const pending = pendingByType.get(value) ?? 0
          const active  = type === value
          const isZero  = total === 0 && pending === 0
          const toneCls = STATUS_TONE_CLASS[employeeStatusTone(value)]
          return (
            <a
              key={value}
              href={chipHref(value)}
              className={cn(
                TAP_MD,
                'flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-shadow hover:shadow-sm',
                toneCls,
                active ? 'border-blue-500 ring-2 ring-blue-300' : 'border-transparent',
                isZero ? 'opacity-50' : ''
              )}
            >
              <span className="flex items-center gap-1.5 truncate">
                <span className={`w-2 h-2 rounded-full flex-shrink-0 ${employeeStatusDotClass(value)}`} aria-hidden="true" />
                {label}
              </span>
              <span className="flex items-center gap-1.5 shrink-0">
                <span className="font-bold text-sm tabular-nums">{total}</span>
                {pending > 0 && (
                  <span
                    className="rounded-full bg-amber-100 px-1.5 py-px text-[10px] font-bold leading-4 tabular-nums text-amber-800 ring-1 ring-amber-400"
                    title={`${pending} awaiting review`}
                  >
                    {pending}
                  </span>
                )}
              </span>
            </a>
          )
        })}
      </div>
    </details>
  )

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-3')}>
      <GuardMovementTabBarLive today={today} />

      {tileGrid}

      {filter.importReturns && (
        <ImportReturnsChip span={filter.importReturns} searchParams={sp} />
      )}

      <GuardMovementClient
        sections={sections}
        tiles={tiles}
        initialQ={q}
        initialType={type === 'all' ? null : type}
        initialDetachment={det ?? null}
        perPage={perPage}
        prefillGuard={prefillGuard}
        prefillType={prefillType}
        prefillInitial={prefillInitial}
        detachments={detachments}
        ackFrom={ackFrom}
        ackTo={ackTo}
        ackFromRaw={sp.from}
        ackToRaw={sp.to}
        abtdFrom={abtdFrom}
        abtdTo={abtdTo}
        abtdFromRaw={sp.approved_back_to_duty_from}
        abtdToRaw={sp.approved_back_to_duty_to}
        btdFrom={btdFrom}
        btdTo={btdTo}
        btdFromRaw={sp.back_to_duty_from}
        btdToRaw={sp.back_to_duty_to}
        deployedFrom={deployedFrom}
        deployedTo={deployedTo}
        deployedFromRaw={sp.deployed_from}
        deployedToRaw={sp.deployed_to}
        deployedRpcFrom={deployedRpcFrom}
        deployedRpcTo={deployedRpcTo}
        deployedStats={deployedStats}
        deployedReportHref={deployedReportHref}
        pendingFromRaw={sp.pending_from}
        pendingToRaw={sp.pending_to}
        needsReviewFromRaw={sp.needs_review_from}
        needsReviewToRaw={sp.needs_review_to}
        flaggedFromRaw={sp.flagged_from}
        flaggedToRaw={sp.flagged_to}
        importReturnsActive={!!filter.importReturns}
        sortRaw={sort ?? null}
        exportFilter={exportFilter}
        searchFailed={searchFailed}
        selectAllMatching={searchFailed ? undefined : {
          totalMatching: selectAllTotal,
          // The open-lists scope is the select-all filter only: the CSV export (exportFilter) never carries it.
          filter: serializeGmFilter({ ...filter, scope: 'open' }),
          // The suffix tells the admin the run skips rows the action does not apply to (the server reports them).
          filterSummary: `${describeGmFilter(filter, { detName: detName.get(filter.det ?? '') ?? null })} · open lists only (Done is not included) · rows the action can't apply to are skipped`,
        }}
        isSuperAdmin={isSuperAdmin}
        canEdit={canEdit}
        canActOnAutoFiledResignation={canActOnAutoFiledResignation(adminAccess)}
        userId={user.id}
        today={today}
      />
    </div>
  )
}
