import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { redirect } from 'next/navigation'
import ManhoursDeviationView from '@/components/reports/ManhoursDeviationView'
import { loadManhourDeviationData } from '../../../reports/securityassistant/_shared/manhour-deviation-loader'
import { resolveSaDeviationScope } from './_shared/sa-scope'
import { DEVIATION_STATUS_TAXONOMY, DEVIATION_STATUSES, type DeviationStatus } from './_shared/status'
import { parseSort, type SortState } from '@/lib/queue-page/sort'
import { type ExtensionRow } from './extension-config'
import { type UndertimeRow } from './undertime-config'
import { type UnmannedRow } from './unmanned-config'
import ManpowerDeviationShellClient from './ManpowerDeviationShellClient'
import { QueueOptimisticProvider } from '@/components/admin/queue-page/QueueOptimisticContext'
import AllStreamsDashboard from './AllStreamsDashboard'
import FilterBar from './FilterBar'
import StreamTabs from './StreamTabs'
// sortUrgent + types live in a server-safe module so page.tsx (server)
// can call them; importing through AllStreamsDashboard ('use client')
// would put the function reference on the client boundary and break at runtime.
import {
  sortUrgent,
  type StreamSummary,
  type UrgentRow,
} from './_shared/dashboard-data'
import {
  collapseActivityFeed,
  type RawActivityRow,
  type FeedEntry,
} from './_shared/activity-feed-collapse'
import { readDeviationActivityRows } from './_shared/activity-feed-read'
import type { DeviationExportRow } from './ManpowerDeviationShellClient'
import type { ColumnDef as CsvColumnDef } from '@/lib/dashboard/csv-export'
import {
  parseTimeToHours,
  formatExtensionTimeRange,
  formatUndertimeTimeRange,
  formatUnmannedTimeRange,
} from '@/lib/deviation/format-time-range'
import { loadUnmannedGaps } from '@/lib/unmanned/load-gaps'
import { AUTO_CLOSE_NOTE_PREFIX, materializeUnmannedReviewsForPeriod } from '@/lib/unmanned/materialize'
import { isRecentlyMaterialized, markMaterialized } from '@/lib/unmanned/materialize-guard'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { getHeadClientIds } from '@/lib/sa-scope/head'
import { driftingIdsForRows, type DriftInput } from '@/lib/detachments/drift'
import { loadDriftingStores } from '@/lib/dashboard/anomalies/rules/idof-hours-drift'
import { addDaysPHT, validPeriodParams } from '@/lib/datetime/pht'
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Manpower Deviation' }


// 30-second cache so repeat tab clicks within half a minute hit the cached
// HTML rather than re-running the 5-source query. Approve/deny server actions
// already call revalidatePath() so any write invalidates this immediately.
export const revalidate = 30

type ClientFilter = 'all' | 'mcdo' | 'ps'
type GapType = 'all' | 'extensions' | 'undertime' | 'unmanned' | 'manhours'

type DetScope =
  | { mode: 'client'; clientIds: string[] }
  | { mode: 'dets'; detIds: string[] }

// Scope a PostgREST query to a detachment set WITHOUT a giant detachment_id
// .in() list (Vercel truncates past ~100 ids — see CLAUDE.md). In 'client'
// mode the query's select MUST include an inner detachments embed so we can
// filter on detachments.client_id (1–2 ids, tiny URL). In 'dets' mode (a small
// SA / single-detachment subset) we filter detachment_id directly.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function scopeQuery<Q extends { in: (col: string, vals: any[]) => Q }>(q: Q, scope: DetScope): Q {
  return scope.mode === 'client'
    // wide-scope-ok: client mode filters client_id (1-2 ids, the deliberate indirection); dets mode is an SA subset
    ? q.in('detachments.client_id', scope.clientIds)
    // wide-scope-ok: client mode filters client_id (1-2 ids, the deliberate indirection); dets mode is an SA subset
    : q.in('detachment_id', scope.detIds)
}

// Detachment-scope variant for the flattened deviation VIEWS (the paged stream
// queries). The views expose the detachment's client_id as a real column
// (`detachment_client_id`) instead of the `detachments` embed, so 'client' mode
// filters that flat column rather than the embed path. 'dets' mode is identical
// to scopeQuery (detachment_id is a real column on both base table and view).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function scopeFlatQuery<Q extends { in: (col: string, vals: any[]) => Q }>(q: Q, scope: DetScope): Q {
  return scope.mode === 'client'
    // wide-scope-ok: client mode filters client_id (1-2 ids, the deliberate indirection); dets mode is an SA subset
    ? q.in('detachment_client_id', scope.clientIds)
    // wide-scope-ok: client mode filters client_id (1-2 ids, the deliberate indirection); dets mode is an SA subset
    : q.in('detachment_id', scope.detIds)
}

// Apply the header Sort dropdown (?sort=key:dir) to a stream's paged query.
// The paged queries read from the flattened deviation views, so the guard +
// detachment display names are REAL columns (`guard_full_name` /
// `detachment_name`) the DB can ORDER BY alongside `.range()` pagination.
// (The old form ordered the embedded to-one row via `referencedTable`, a no-op
// that never reordered the parent rows — same bug fixed for the Guard Movement
// / Guard Request queues in #234.) `created_at` is a stable, unique tiebreaker
// so rows with equal sort values keep a deterministic order across page
// boundaries (without it, ties can skip/dup between pages). `hasGuard` is false
// for the Unmanned stream (post-level, no guard). Default = newest work_date.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function applyDeviationSort(q: any, sort: SortState, hasGuard: boolean) {
  if (sort?.key === 'date') {
    return q.order('work_date', { ascending: sort.dir === 'asc' }).order('created_at', { ascending: false })
  }
  if (sort?.key === 'detachment') {
    return q
      .order('detachment_name', { ascending: sort.dir === 'asc', nullsFirst: false })
      .order('created_at', { ascending: false })
  }
  if (sort?.key === 'guard' && hasGuard) {
    return q
      .order('guard_full_name', { ascending: sort.dir === 'asc', nullsFirst: false })
      .order('created_at', { ascending: false })
  }
  return q.order('work_date', { ascending: false }).order('created_at', { ascending: false })
}

export default async function DutyExtensionsPage({
  searchParams,
}: {
  searchParams: Promise<{
    from?: string; to?: string; client?: string; sa?: string; type?: string; detachment?: string
    periodStart?: string; periodEnd?: string; shift?: string
    q?: string; per_page?: string; sort?: string
    pending?: string; approved?: string; denied?: string; audited_approved?: string
    urgent_n?: string; urgent_page?: string; urgent_stream?: string
  }>
}) {
  const params = await searchParams
  const parsedSort = parseSort(params.sort)
  const supabase = await createClient()
  // Server render instant + PHT calendar date, threaded down wherever a
  // client component would otherwise read the clock during render (period
  // chips, "Xd"/"Xm ago" badges) — a phone with a skewed clock could
  // otherwise disagree with the server HTML and fail hydration (#418).
  const nowMs = getRequestNow()
  const todayIso = getRequestTodayPHT()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const roles = activeRolesOf(profile)
  const isAdmin = roles.includes('supervisor') || isAdminRole(roles)
  const isAdminTier = isAdminRole(roles)
  const isSA    = roles.includes('sa')
  if (!isAdmin && !isSA) redirect('/dashboard')

  // Classification axis for the review controls, computed ONCE here and
  // threaded down. This page admits SUPERVISORS and SAs as well as admins, and
  // every review action in duty-gaps-actions.ts pairs requireReviewer() with
  // requireSectionEdit('manhour') — which waves every non-admin through
  // (lib/admin-rbac/require.ts:33). Mirror that shape exactly: a bare
  // canEditSection would take Approve/Deny away from supervisors and SAs, who
  // hold no classifications at all. getAdminAccess() is React-cache()'d per
  // request, so calling it unconditionally costs nothing. Null access
  // (impossible past the redirect above) fails closed.
  const sectionAccess = await getAdminAccess()
  const canEdit = sectionAccess ? (!sectionAccess.isAdmin || canEditSection(sectionAccess, 'manhour')) : false
  // Same mixed form, different section — gates the Manhours tab's DS/NS
  // Time-of-Duty click-to-edit trigger (ManhoursDeviationView's canEditTimes).
  // saveDutyShift (behind EditShiftTimesModal's admin path) now pairs
  // requireSectionEdit('master-lists').
  const canEditMasterLists = sectionAccess ? (!sectionAccess.isAdmin || canEditSection(sectionAccess, 'master-lists')) : false
  // recalcDeviations is deliberately narrower — admin-tier only, by its own
  // role check — so its button needs both legs. Today FilterBar gates it on the
  // LOOSE isAdmin (supervisor-or-admin), which renders a button the server
  // rejects with "Admin role required." for supervisors.
  const canRecalc = isAdminTier && canEdit

  // Tightened cast — anything unrecognised falls back to the dashboard so
  // every code path through this function returns. Old legacy `?type=foo`
  // would have hit the stacked-table fall-through; that path is deleted.
  const KNOWN_GAP_TYPES = new Set(['all', 'extensions', 'undertime', 'unmanned', 'manhours'])
  const gapType: GapType = (KNOWN_GAP_TYPES.has(params.type ?? '') ? (params.type as GapType) : 'all')
  const clientFilter = (params.client as ClientFilter) ?? 'all'

  // Active period window driven by the FilterBar (`?from` / `?to`). Applied
  // to every work_date-scoped query in the dashboard + stream branches.
  // Sentinel defaults cover all realistic dates so "no filter" reads as
  // "1 → 9999" and behaves like no constraint.
  const activeFrom = params.from || '0001-01-01'
  const activeTo   = params.to   || '9999-12-31'

  // Shift-time helpers used by every gapType branch that needs to format
  // time-range subtitles ("7:00AM - 7:00PM → 7:00PM - 9:00PM (2 Hrs)").
  // Detachment shift times come from PostgREST detachment embeds; when
  // missing, fall back chain: matching shift's other end → other shift →
  // global default.
  const DEFAULT_DS_START = 6        // 6:00AM
  const DEFAULT_DS_END   = 18       // 6:00PM
  const DEFAULT_NS_START = 18       // 6:00PM
  const DEFAULT_NS_END   = 6        // 6:00AM next day
  type DetTimes = { duty_ds_start: string | null; duty_ds_end: string | null; duty_ns_start: string | null; duty_ns_end: string | null }
  function pickShiftEnd(det: DetTimes | null, shift: 'DS' | 'NS' | null): number {
    if (shift) {
      const raw = det ? (shift === 'DS' ? det.duty_ds_end : det.duty_ns_end) : null
      return parseTimeToHours(raw) ?? (shift === 'DS' ? DEFAULT_DS_END : DEFAULT_NS_END)
    }
    const dsEnd = parseTimeToHours(det?.duty_ds_end)
    if (dsEnd != null) return dsEnd
    const nsEnd = parseTimeToHours(det?.duty_ns_end)
    if (nsEnd != null) return nsEnd
    return DEFAULT_DS_END
  }
  function pickShiftStart(det: DetTimes | null, shift: 'DS' | 'NS' | null): number {
    if (shift) {
      const raw = det ? (shift === 'DS' ? det.duty_ds_start : det.duty_ns_start) : null
      return parseTimeToHours(raw) ?? (shift === 'DS' ? DEFAULT_DS_START : DEFAULT_NS_START)
    }
    const dsStart = parseTimeToHours(det?.duty_ds_start)
    if (dsStart != null) return dsStart
    const nsStart = parseTimeToHours(det?.duty_ns_start)
    if (nsStart != null) return nsStart
    return DEFAULT_DS_START
  }
  function pickShiftRange(det: DetTimes | null, shift: 'DS' | 'NS'): { startH: number; endH: number } {
    return { startH: pickShiftStart(det, shift), endH: pickShiftEnd(det, shift) }
  }

  // ───────────────────────────────────────────────────────────────
  // Branch: Manhour Totals tab — period rollup across ALL detachments
  // (not restricted to McDo + PS like the event-based tabs).
  // ───────────────────────────────────────────────────────────────
  if (gapType === 'manhours') {
    const clientName = clientFilter === 'mcdo' ? 'McDonalds'
      : clientFilter === 'ps' ? 'Planet Sports'
      : null
    // Load deviation data + drifting stores in parallel.
    // driftingStores is plain serializable data; the Map is built inside
    // ManhoursDeviationView (client component) to stay on the right side
    // of the RSC boundary.
    const [result, driftingStores] = await Promise.all([
      loadManhourDeviationData({
        supabase,
        userId: user.id,
        // The ADMIN TIER only: row-scoped RLS gives a supervisor (and an SA) just their own sites' rows, so the loader scopes them.
        isAdmin: isAdminTier,
        isSA,
        headClientIds: isSA && !isAdminTier ? await getHeadClientIds() : [],
        clientName,
        detFilter: params.detachment,
        periodStart: params.periodStart,
        periodEnd: params.periodEnd,
        defaultPeriodMode: 'last30',
      }),
      isAdminTier ? loadDriftingStores({ supabase, today: getRequestTodayPHT() }) : Promise.resolve([]),
    ])
    // bulkResolveDrift gates on requireSectionEdit('master-lists') (the key follows
    // the data it writes), so the button follows the same flag as canEditTimes
    // (canEditMasterLists is true for non-admins, so keep the admin-tier leg).
    const canResolveDrift = isAdminTier && canEditMasterLists
    const manhourDetOptions = result.allDetachments.map((d) => ({
      id: d.id, name: d.name, clientId: '', client: '',
    }))
    return (
      <div className="space-y-4 px-4 py-4 sm:px-6 md:py-6">
        <StreamTabs active="manhours" />
        <FilterBar
          detachmentOptions={manhourDetOptions}
          saOptions={[]}
          isAdmin={isAdmin}
          canRecalc={canRecalc}
          currentDetachment={params.detachment ?? null}
          currentSa={null}
          currentFrom={params.from ?? null}
          currentTo={params.to ?? null}
          today={todayIso}
        />
        <ManhoursDeviationView
          key="manhour-section"
          blocks={result.blocks}
          periods={result.periods}
          periodStart={result.periodStart}
          periodEnd={result.periodEnd}
          countedThrough={result.countedThrough}
          shiftsStillOpen={result.shiftsStillOpen}
          closedStoresWithIdofHours={result.closedStoresWithIdofHours}
          detFilter={params.detachment ?? ''}
          shiftFilter={params.shift ?? ''}
          allDetachments={result.allDetachments}
          isAdmin={isAdmin}
          viewerIsAdmin={isAdminTier}
          canOpenClients={isAdminTier && canViewSection(sectionAccess, 'clients')}
          userId={user.id}
          showDrift={isAdminTier}
          canResolveDrift={canResolveDrift}
          driftingStores={driftingStores ?? []}
          canEditTimes={canEditMasterLists}
          saBucketsError={result.saBucketsError}
          today={todayIso}
        />
      </div>
    )
  }

  // ───────────────────────────────────────────────────────────────
  // Default branch: event-based tabs (all / extensions / undertime / unmanned)
  // ───────────────────────────────────────────────────────────────
  // PHT day — FilterBar's active preset compares against the same todayIso.
  const periodFrom = params.from ?? addDaysPHT(todayIso, -6)
  const periodTo   = params.to   ?? todayIso

  // Target clients
  const { data: clientsData } = await supabase
    .from('clients').select('id, name').in('name', ['McDonalds', 'Planet Sports'])
  type Client = { id: string; name: string }
  const clients = (clientsData ?? []) as Client[]
  const clientIdByName = new Map(clients.map((c) => [c.name, c.id]))
  const allClientIds = clients.map((c) => c.id)

  let targetClientIds = allClientIds
  if (clientFilter === 'mcdo')  targetClientIds = [clientIdByName.get('McDonalds')   ?? '']
  if (clientFilter === 'ps')    targetClientIds = [clientIdByName.get('Planet Sports') ?? '']
  targetClientIds = targetClientIds.filter(Boolean)

  // All detachments in scope (McDo + PS) with SA + batch info + duty end times
  const { data: detData } = await (supabase as any)
    .from('detachments')
    .select('id, name, client_id, sa_name_raw, duty_ds_end, duty_ns_end, clients!inner(name)')
    // wide-scope-ok: client mode filters client_id (1-2 ids, the deliberate indirection); dets mode is an SA subset
    .in('client_id', targetClientIds)

  type DetRow = {
    id: string; name: string; client_id: string; sa_name_raw: string | null
    duty_ds_end: string | null; duty_ns_end: string | null
    clients: { name: string }
  }
  const detachments = (detData ?? []) as DetRow[]
  const detachmentIds = detachments.map((d) => d.id)

  // Supervisor/SA → detachment junction (includes both employee types)
  const { data: saAssignmentsRaw } = await scopeQuery(
    (supabase as any)
      .from('detachment_supervisors')
      .select('detachment_id, employee_id, employees!inner(id, full_name, employee_type), detachments!detachment_id!inner(client_id)'),
    { mode: 'client', clientIds: targetClientIds },
  )
    .in('employees.employee_type', ['sa', 'supervisor'])

  type SvRow = { employee_id: string; full_name: string; employee_type: 'sa' | 'supervisor'; detachment_ids: string[] }
  const svMap = new Map<string, SvRow>()
  for (const row of (saAssignmentsRaw ?? []) as any[]) {
    const emp = row.employees
    if (!emp) continue
    if (!svMap.has(emp.id)) {
      svMap.set(emp.id, {
        employee_id: emp.id,
        full_name: emp.full_name ?? '(unnamed)',
        employee_type: emp.employee_type,
        detachment_ids: [],
      })
    }
    svMap.get(emp.id)!.detachment_ids.push(row.detachment_id)
  }
  const allSupervisors = [...svMap.values()].sort((a, b) => a.full_name.localeCompare(b.full_name))

  // Determine effective SA/supervisor scope (auto-scoping + admin ?sa param)
  let effectiveSaDetachmentIds: string[] | null = null
  let currentSaFilter: string | null = null
  if (isSA && !isAdmin) {
    // Alias-aware; no employee row (or an unreadable lookup) is an EMPTY scope, never null = unrestricted.
    const scope = await resolveSaDeviationScope(supabase, user.id, svMap)
    currentSaFilter = scope.employeeId
    effectiveSaDetachmentIds = scope.detachmentIds
  } else if (isAdmin && params.sa) {
    currentSaFilter = params.sa
    effectiveSaDetachmentIds = svMap.get(params.sa)?.detachment_ids ?? []
  }

  let visibleDetachmentIds = effectiveSaDetachmentIds !== null
    ? detachmentIds.filter((id) => effectiveSaDetachmentIds!.includes(id))
    : detachmentIds

  // Optional per-detachment filter
  if (params.detachment && visibleDetachmentIds.includes(params.detachment)) {
    visibleDetachmentIds = [params.detachment]
  }

  // Detachment scoping: a single-detachment filter or an SA subset is small
  // enough for a direct detachment_id .in(); the wide "all client detachments"
  // case (up to ~300 ids) MUST scope by client_id via an inner detachments
  // embed instead, or the URL truncates (CLAUDE.md). targetClientIds already
  // reflects the all/mcdo/ps client filter.
  const detScope: DetScope =
    (params.detachment && visibleDetachmentIds.includes(params.detachment))
      ? { mode: 'dets', detIds: [params.detachment] }
      : effectiveSaDetachmentIds !== null
        ? { mode: 'dets', detIds: visibleDetachmentIds }
        : { mode: 'client', clientIds: targetClientIds }

  // ───────────────────────────────────────────────────────────────
  // FilterBar inputs — computed once and reused across every gapType
  // branch so the toolbar's UI is consistent everywhere on the page.
  // ───────────────────────────────────────────────────────────────
  const filterDetachmentOptions = detachments
    .filter((d) => effectiveSaDetachmentIds === null || effectiveSaDetachmentIds.includes(d.id))
    .map((d) => ({
      id: d.id,
      name: d.name,
      clientId: d.client_id,
      client: d.clients?.name ?? '',
    }))
    .sort((a, b) => a.name.localeCompare(b.name))

  // Include both Supervisors and SAs — the dropdown is a "Supervisor"
  // filter in the user's language but the underlying detachment_supervisors
  // junction is shared by both employee_types.
  const filterSaOptions = allSupervisors
    .map((s) => ({ id: s.employee_id, name: s.full_name, employeeType: s.employee_type }))

  const filterBar = (
    <div className="space-y-3">
      <StreamTabs active={gapType} />
      <FilterBar
        detachmentOptions={filterDetachmentOptions}
        saOptions={filterSaOptions}
        isAdmin={isAdmin}
        canRecalc={canRecalc}
        currentDetachment={params.detachment ?? null}
        currentSa={isAdmin ? (params.sa ?? null) : null}
        currentFrom={params.from ?? null}
        currentTo={params.to ?? null}
        today={todayIso}
      />
    </div>
  )

  // ───────────────────────────────────────────────────────────────
  // Branch: ?type=extensions — shell-driven, paginated-by-status.
  // Replaces the legacy ExtensionTable. Other tab types still flow
  // (legacy stacked wrapper deleted in PR 2 cleanup).
  // ───────────────────────────────────────────────────────────────
  if (gapType === 'extensions') {
    const perPage = Math.max(1, Math.min(250, Number(params.per_page ?? '25') || 25))
    const detFilter = params.detachment ?? null

    function pageNumFor(statusKey: string): number {
      const raw = (params as Record<string, string | undefined>)[statusKey]
      const n = raw ? parseInt(raw, 10) : 1
      return Number.isFinite(n) && n >= 1 ? n : 1
    }

    // Read from the flattened v_duty_extensions_deviation view so the guard +
    // detachment names are real columns the DB can ORDER BY A–Z with `.range()`
    // pagination (see applyDeviationSort). The view INNER-joins detachments
    // (matching the old `!inner` embed, so the `count` excludes orphaned
    // detachment_ids exactly as before) and LEFT-joins employees + the auditor
    // profile. `reviewer_id` references auth.users(id), not profiles, so its
    // name is still batch-looked-up below (not on the view).
    const extSelect = `id, work_date, prescribed_hours, actual_hours, extension_hours, reason,
        relief_arrived, review_status, reviewed_at, reviewer_notes, reviewer_id,
        audit_notes, audited_at, detachment_id, guard_id,
        detachment_name, detachment_client_id, guard_full_name, guard_photo_url,
        duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, auditor_full_name`

    function baseExtQuery(status: DeviationStatus) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let q = scopeFlatQuery((supabase as any)
        .from('v_duty_extensions_deviation')
        .select(extSelect, { count: 'exact' })
        .eq('review_status', status), detScope)
        .gte('work_date', activeFrom).lte('work_date', activeTo)
      if (detFilter) q = q.eq('detachment_id', detFilter)
      return q
    }

    const STATUSES = DEVIATION_STATUSES
    const pagedQueries = STATUSES.map((s) => {
      const p = pageNumFor(s)
      const fromIdx = (p - 1) * perPage
      const toIdx   = fromIdx + perPage - 1
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return applyDeviationSort(baseExtQuery(s), parsedSort, true).range(fromIdx, toIdx)
        .then((res: any) => ({ status: s, page: p, res }))
    })

    const weekAgoISO = new Date(getRequestNow() - 7 * 86400_000).toISOString()
    const metricsQuery = (async () => {
      const [pendingRes, oldestRes, weekRes] = await Promise.all([
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        scopeQuery((supabase as any).from('duty_extensions').select('id, detachments!detachment_id!inner(client_id)', { count: 'exact', head: true })
          .eq('review_status', 'pending'), detScope)
          .gte('work_date', activeFrom).lte('work_date', activeTo),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        scopeQuery((supabase as any).from('duty_extensions').select('work_date, detachments!detachment_id!inner(client_id)')
          .eq('review_status', 'pending'), detScope)
          .gte('work_date', activeFrom).lte('work_date', activeTo)
          .order('work_date', { ascending: true }).limit(1).maybeSingle(),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        scopeQuery((supabase as any).from('duty_extensions').select('id, detachments!detachment_id!inner(client_id)', { count: 'exact', head: true })
          .in('review_status', ['approved', 'audited_approved']), detScope)
          .gte('work_date', activeFrom).lte('work_date', activeTo)
          .gte('reviewed_at', weekAgoISO),
      ])
      const pendingCount = pendingRes.count ?? 0
      const oldestPendingDays = oldestRes.data?.work_date
        ? Math.floor((getRequestNow() - new Date(oldestRes.data.work_date + 'T12:00:00Z').getTime()) / 86400_000)
        : null
      const approvedThisWeek = weekRes.count ?? 0
      return { pendingCount, oldestPendingDays, approvedThisWeek }
    })()

    const [paged, metrics] = await Promise.all([Promise.all(pagedQueries), metricsQuery])

    // Enrichment: derive shift + minutesPastEnd from dtr_entries for the
    // guard_ids/dates that actually appear on the visible page. Cheaper than
    // the legacy code's 500-row prefetch.
    // Flat row off v_duty_extensions_deviation. `& DetTimes` (the
    // duty_ds_start/end + duty_ns_start/end columns) lets the row be passed
    // straight to pickShiftStart/End, which take a DetTimes shape.
    type RawExtRow = {
      id: string; work_date: string; prescribed_hours: number; actual_hours: number
      extension_hours: number; reason: string | null; relief_arrived: boolean
      review_status: string; reviewed_at: string | null; reviewer_notes: string | null
      reviewer_id: string | null
      audit_notes: string | null; audited_at: string | null
      detachment_id: string | null; guard_id: string | null
      detachment_name: string | null; detachment_client_id: string | null
      guard_full_name: string | null; guard_photo_url: string | null
      auditor_full_name: string | null
    } & DetTimes
    const visibleRawRows: RawExtRow[] = paged.flatMap(({ res }) => (res.data ?? []) as RawExtRow[])
    const visibleDates    = visibleRawRows.map((r) => r.work_date).filter(Boolean).sort()
    const minDate = visibleDates[0] ?? null
    const maxDate = visibleDates[visibleDates.length - 1] ?? null

    type DtrEnrich = { guard_id: string; work_date: string; time_out: string | null; shift: string | null }
    // Scope by detachment_id + date range (matching the legacy enrichment
    // pattern). Avoids the PostgREST URL-length cliff when visible rows fan
    // out to many distinct guard_ids at high per_page values; the JS-side
    // dtrByKey lookup naturally filters down to the rows that need it.
    const dtrEnrichRows: DtrEnrich[] = visibleRawRows.length && minDate && maxDate
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? ((await scopeQuery((supabase as any)
          .from('dtr_entries')
          .select('guard_id, work_date, time_out, shift, detachments!detachment_id!inner(client_id)'), detScope)
          .gte('work_date', minDate)
          .lte('work_date', maxDate)).data ?? []) as DtrEnrich[]
      : []
    const dtrByKey = new Map<string, DtrEnrich>()
    for (const d of dtrEnrichRows) dtrByKey.set(`${d.guard_id}|${d.work_date}`, d)

    const dsEndById = new Map(detachments.map((d) => [d.id, d.duty_ds_end]))
    const nsEndById = new Map(detachments.map((d) => [d.id, d.duty_ns_end]))

    // Batched reviewer-name lookup. `reviewer_id` FK references auth.users(id),
    // not profiles, so PostgREST can't follow `profiles!reviewer_id` directly —
    // do a separate `.in()` against profiles (which shares the auth.users uuid).
    const reviewerIds = [...new Set(visibleRawRows.map((r) => r.reviewer_id).filter((x): x is string => !!x))]
    type ProfileLite = { id: string; full_name: string | null }
    const reviewerProfiles: ProfileLite[] = reviewerIds.length
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? ((await (supabase as any).from('profiles').select('id, full_name').in('id', reviewerIds)).data ?? []) as ProfileLite[]
      : []
    const reviewerNameById = new Map(reviewerProfiles.map((p) => [p.id, p.full_name ?? null]))

    // Drift flag: one chunked query over distinct detachment IDs appearing in
    // this page's rows. driftingIdsForRows handles active-only scoping and the
    // 50-id chunk limit internally.
    const extDetIds = [...new Set(visibleRawRows.map((r) => r.detachment_id).filter((x): x is string => !!x))]
    const extDetDriftRows = extDetIds.length
      ? await selectInChunks<DriftInput>(
          extDetIds,
          (chunk) => (supabase as any).from('detachments')
            .select('id, name, status, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, shift_cutoff_time')
            .in('id', chunk),
        )
      : []
    const extDriftIds = new Set(await driftingIdsForRows(supabase, extDetDriftRows, getRequestTodayPHT()))

    function computeMinutesPastEnd(guardId: string, workDate: string, detachmentId: string): number | null {
      const entry = dtrByKey.get(`${guardId}|${workDate}`)
      if (!entry?.time_out) return null
      const sh = entry.shift === 'DS' || entry.shift === 'NS' ? entry.shift : null
      if (!sh) return null
      const endStr = sh === 'DS' ? dsEndById.get(detachmentId) : nsEndById.get(detachmentId)
      if (!endStr) return null
      const [endHH] = endStr.split(':').map(Number)
      const isNsEndNextDay = sh === 'NS' && (endHH ?? 0) < 12
      const endDateStr = isNsEndNextDay
        ? new Date(new Date(workDate + 'T12:00:00Z').getTime() + 86400_000).toISOString().split('T')[0]
        : workDate
      const scheduledEndIso = `${endDateStr}T${endStr.length === 5 ? endStr + ':00' : endStr}+08:00`
      const diffMs = new Date(entry.time_out).getTime() - new Date(scheduledEndIso).getTime()
      return diffMs > 0 ? Math.round(diffMs / 60_000) : null
    }

    function projectRow(r: RawExtRow): ExtensionRow {
      const guardId      = r.guard_id ?? ''
      const detachmentId = r.detachment_id ?? ''
      const dtrShift     = dtrByKey.get(`${guardId}|${r.work_date}`)?.shift
      const shift        = dtrShift === 'DS' || dtrShift === 'NS' ? dtrShift : ''
      const minutesPastEnd = guardId && detachmentId
        ? computeMinutesPastEnd(guardId, r.work_date, detachmentId)
        : null
      // Subtitle used by the card-style row layout — same format as the
      // dashboard urgent list so the visual language matches.
      const shiftStartHours   = pickShiftStart(r, shift || null)
      const scheduledEndHours = pickShiftEnd  (r, shift || null)
      const subtitle = formatExtensionTimeRange({
        workDate: r.work_date,
        shiftStartHours,
        scheduledEndHours,
        extensionHours: Number(r.extension_hours ?? 0),
      })
      return {
        id:              r.id,
        guardId,
        guardName:       r.guard_full_name ?? '—',
        guardPhotoUrl:   r.guard_photo_url ?? null,
        detachmentId,
        detachmentName:  r.detachment_name ?? '—',
        workDate:        r.work_date,
        shift,
        prescribedHours: Number(r.prescribed_hours ?? 0),
        actualHours:     Number(r.actual_hours ?? 0),
        extensionHours:  Number(r.extension_hours ?? 0),
        reason:          r.reason ?? null,
        reliefArrived:   !!r.relief_arrived,
        minutesPastEnd,
        reviewStatus:    r.review_status as DeviationStatus,
        reviewedAt:      r.reviewed_at ?? null,
        reviewerNotes:   r.reviewer_notes ?? null,
        reviewerName:    r.reviewer_id ? (reviewerNameById.get(r.reviewer_id) ?? null) : null,
        auditNotes:      r.audit_notes ?? null,
        auditedAt:       r.audited_at ?? null,
        auditedByName:   r.auditor_full_name ?? null,
        subtitle,
        shiftStartHours,
        scheduledEndHours,
        driftStatus:     detachmentId && extDriftIds.has(detachmentId) ? 'drift' : null,
      }
    }

    const extSections = paged.map(({ status, page, res }) => {
      const taxonomy = DEVIATION_STATUS_TAXONOMY.find((t) => t.id === status)!
      const rows = ((res.data ?? []) as RawExtRow[]).map(projectRow)
      const totalRows = res.count ?? 0
      const totalPages = Math.max(1, Math.ceil(totalRows / perPage))
      function hrefFor(pg: number): string {
        const next = new URLSearchParams()
        for (const [k, v] of Object.entries(params)) {
          if (v !== undefined) next.set(k, String(v))
        }
        next.set(status, String(pg))
        return `?${next.toString()}`
      }
      return {
        taxonomy,
        rows,
        totalRows,
        page,
        perPage,
        prevHref: page > 1 ? hrefFor(page - 1) : null,
        nextHref: page < totalPages ? hrefFor(page + 1) : null,
      }
    })

    // ── Extension CSV export rows ─────────────────────────────────
    const extExportRows: DeviationExportRow[] = extSections.flatMap((s) =>
      s.rows.map((r) => ({
        guard:       r.guardName,
        detachment:  r.detachmentName,
        date:        r.workDate,
        shift:       r.shift,
        prescribed:  r.prescribedHours,
        actual:      r.actualHours,
        extension:   r.extensionHours,
        reason:      r.reason ?? '',
        status:      r.reviewStatus,
        reviewed_at: r.reviewedAt ?? '',
        drift:       r.driftStatus === 'drift' ? 'Drift' : '',
      })),
    )
    const extExportColumns: CsvColumnDef<DeviationExportRow>[] = [
      { label: 'Guard',        field: 'guard' },
      { label: 'Detachment',   field: 'detachment' },
      { label: 'Date',         field: 'date' },
      { label: 'Shift',        field: 'shift' },
      { label: 'Prescribed h', field: 'prescribed' },
      { label: 'Actual h',     field: 'actual' },
      { label: 'Extension h',  field: 'extension' },
      { label: 'Reason',       field: 'reason' },
      { label: 'Status',       field: 'status' },
      { label: 'Reviewed At',  field: 'reviewed_at' },
      { label: 'Drift',        field: 'drift' },
    ]

    const extPdfQs = new URLSearchParams()
    if (params.detachment) extPdfQs.set('det', params.detachment)
    if (params.periodStart) extPdfQs.set('periodStart', params.periodStart)
    if (params.periodEnd)   extPdfQs.set('periodEnd',   params.periodEnd)
    const extPdfHref = `/dashboard/admin/manhour/manpower-deviation/export-pdf${extPdfQs.toString() ? `?${extPdfQs}` : ''}`

    const extExportTruncated = extSections.some((s) => s.totalRows > s.rows.length)
    const extDriftCount = extSections.reduce((n, s) => n + s.rows.filter((r) => r.driftStatus === 'drift').length, 0)

    return (
      <div className="space-y-4 px-4 py-4 sm:px-6 md:py-6">
        {filterBar}
        <QueueOptimisticProvider>
          <ManpowerDeviationShellClient
            stream="extension"
            sections={extSections}
            searchValue={typeof params.q === 'string' ? params.q : ''}
            detachmentId={detFilter}
            isAdmin={isAdminTier}
            canEdit={canEdit}
            metricsArgs={metrics}
            exportRows={extExportRows}
            exportColumns={extExportColumns}
            exportFilename="manpower-extensions"
            pdfHref={extPdfHref}
            exportTruncationNote={extExportTruncated ? 'CSV includes only the current page — narrow filters to export fewer/all rows.' : undefined}
            driftCount={extDriftCount}
            nowMs={nowMs}
          />
        </QueueOptimisticProvider>
      </div>
    )
  }

  // ───────────────────────────────────────────────────────────────
  // Branch: ?type=undertime — shell-driven, paginated by status.
  // Mirrors the Extensions branch with shortage_hours instead of
  // extension_hours; no minutesPastEnd / coverage derivation.
  // ───────────────────────────────────────────────────────────────
  if (gapType === 'undertime') {
    const perPage = Math.max(1, Math.min(250, Number(params.per_page ?? '25') || 25))
    const detFilter = params.detachment ?? null

    function pageNumFor(statusKey: string): number {
      const raw = (params as Record<string, string | undefined>)[statusKey]
      const n = raw ? parseInt(raw, 10) : 1
      return Number.isFinite(n) && n >= 1 ? n : 1
    }

    // Read from the flattened v_undertime_reports_deviation view (same shape as
    // the extensions view) so guard + detachment names sort A–Z with
    // pagination. INNER detachments / LEFT employees + auditor match the old
    // embeds. reviewer_id FK targets auth.users, not profiles, so its name is
    // still batch-looked-up below.
    const undSelect = `id, work_date, prescribed_hours, actual_hours, shortage_hours, reason,
        relief_arrived, review_status, reviewed_at, reviewer_notes, reviewer_id,
        audit_notes, audited_at, detachment_id, guard_id,
        detachment_name, detachment_client_id, guard_full_name, guard_photo_url,
        duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, auditor_full_name`

    function baseUndQuery(status: DeviationStatus) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let q = scopeFlatQuery((supabase as any)
        .from('v_undertime_reports_deviation')
        .select(undSelect, { count: 'exact' })
        .eq('review_status', status), detScope)
        .gte('work_date', activeFrom).lte('work_date', activeTo)
      if (detFilter) q = q.eq('detachment_id', detFilter)
      return q
    }

    const STATUSES = DEVIATION_STATUSES
    const pagedQueries = STATUSES.map((s) => {
      const p = pageNumFor(s)
      const fromIdx = (p - 1) * perPage
      const toIdx   = fromIdx + perPage - 1
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return applyDeviationSort(baseUndQuery(s), parsedSort, true).range(fromIdx, toIdx)
        .then((res: any) => ({ status: s, page: p, res }))
    })

    const weekAgoISO = new Date(getRequestNow() - 7 * 86400_000).toISOString()
    const metricsQuery = (async () => {
      const [pendingRes, oldestRes, weekRes] = await Promise.all([
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        scopeQuery((supabase as any).from('undertime_reports').select('id, detachments!detachment_id!inner(client_id)', { count: 'exact', head: true })
          .eq('review_status', 'pending'), detScope)
          .gte('work_date', activeFrom).lte('work_date', activeTo),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        scopeQuery((supabase as any).from('undertime_reports').select('work_date, detachments!detachment_id!inner(client_id)')
          .eq('review_status', 'pending'), detScope)
          .gte('work_date', activeFrom).lte('work_date', activeTo)
          .order('work_date', { ascending: true }).limit(1).maybeSingle(),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        scopeQuery((supabase as any).from('undertime_reports').select('id, detachments!detachment_id!inner(client_id)', { count: 'exact', head: true })
          .in('review_status', ['approved', 'audited_approved']), detScope)
          .gte('work_date', activeFrom).lte('work_date', activeTo)
          .gte('reviewed_at', weekAgoISO),
      ])
      const pendingCount = pendingRes.count ?? 0
      const oldestPendingDays = oldestRes.data?.work_date
        ? Math.floor((getRequestNow() - new Date(oldestRes.data.work_date + 'T12:00:00Z').getTime()) / 86400_000)
        : null
      const approvedThisWeek = weekRes.count ?? 0
      return { pendingCount, oldestPendingDays, approvedThisWeek }
    })()

    const [paged, metrics] = await Promise.all([Promise.all(pagedQueries), metricsQuery])

    // Flat row off v_undertime_reports_deviation (see RawExtRow note).
    type RawUndRow = {
      id: string; work_date: string; prescribed_hours: number; actual_hours: number
      shortage_hours: number; reason: string | null; relief_arrived: boolean
      review_status: string; reviewed_at: string | null; reviewer_notes: string | null
      reviewer_id: string | null
      audit_notes: string | null; audited_at: string | null
      detachment_id: string | null; guard_id: string | null
      detachment_name: string | null; detachment_client_id: string | null
      guard_full_name: string | null; guard_photo_url: string | null
      auditor_full_name: string | null
    } & DetTimes
    const visibleRawRows: RawUndRow[] = paged.flatMap(({ res }) => (res.data ?? []) as RawUndRow[])
    const visibleDates    = visibleRawRows.map((r) => r.work_date).filter(Boolean).sort()
    const minDate = visibleDates[0] ?? null
    const maxDate = visibleDates[visibleDates.length - 1] ?? null

    // Shift comes from DTR — undertime_reports doesn't carry it natively.
    type DtrEnrich = { guard_id: string; work_date: string; shift: string | null }
    const dtrEnrichRows: DtrEnrich[] = visibleRawRows.length && minDate && maxDate
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? ((await scopeQuery((supabase as any)
          .from('dtr_entries')
          .select('guard_id, work_date, shift, detachments!detachment_id!inner(client_id)'), detScope)
          .gte('work_date', minDate)
          .lte('work_date', maxDate)).data ?? []) as DtrEnrich[]
      : []
    const dtrShiftByKey = new Map<string, string>()
    for (const d of dtrEnrichRows) {
      if (d.shift === 'DS' || d.shift === 'NS') dtrShiftByKey.set(`${d.guard_id}|${d.work_date}`, d.shift)
    }

    // Batched reviewer name lookup — reviewer_id FK is auth.users, not profiles.
    const reviewerIds = [...new Set(visibleRawRows.map((r) => r.reviewer_id).filter((x): x is string => !!x))]
    type ProfileLite = { id: string; full_name: string | null }
    const reviewerProfiles: ProfileLite[] = reviewerIds.length
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? ((await (supabase as any).from('profiles').select('id, full_name').in('id', reviewerIds)).data ?? []) as ProfileLite[]
      : []
    const reviewerNameById = new Map(reviewerProfiles.map((p) => [p.id, p.full_name ?? null]))

    // Drift flag for undertime rows.
    const undDetIds = [...new Set(visibleRawRows.map((r) => r.detachment_id).filter((x): x is string => !!x))]
    const undDetDriftRows = undDetIds.length
      ? await selectInChunks<DriftInput>(
          undDetIds,
          (chunk) => (supabase as any).from('detachments')
            .select('id, name, status, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, shift_cutoff_time')
            .in('id', chunk),
        )
      : []
    const undDriftIds = new Set(await driftingIdsForRows(supabase, undDetDriftRows, getRequestTodayPHT()))

    function projectUndRow(r: RawUndRow): UndertimeRow {
      const guardId      = r.guard_id ?? ''
      const detachmentId = r.detachment_id ?? ''
      const shift        = guardId && r.work_date ? (dtrShiftByKey.get(`${guardId}|${r.work_date}`) ?? '') : ''
      const shiftKey: 'DS' | 'NS' | null = shift === 'DS' || shift === 'NS' ? shift : null
      const shiftStartHours   = pickShiftStart(r, shiftKey)
      const scheduledEndHours = pickShiftEnd  (r, shiftKey)
      const subtitle = formatUndertimeTimeRange({
        workDate: r.work_date,
        shiftStartHours,
        scheduledEndHours,
        shortageHours: Number(r.shortage_hours ?? 0),
      })
      return {
        id:              r.id,
        guardId,
        guardName:       r.guard_full_name ?? '—',
        guardPhotoUrl:   r.guard_photo_url ?? null,
        detachmentId,
        detachmentName:  r.detachment_name ?? '—',
        workDate:        r.work_date,
        shift,
        prescribedHours: Number(r.prescribed_hours ?? 0),
        actualHours:     Number(r.actual_hours ?? 0),
        shortageHours:   Number(r.shortage_hours ?? 0),
        reason:          r.reason ?? null,
        reliefArrived:   !!r.relief_arrived,
        reviewStatus:    r.review_status as DeviationStatus,
        reviewedAt:      r.reviewed_at ?? null,
        reviewerNotes:   r.reviewer_notes ?? null,
        reviewerName:    r.reviewer_id ? (reviewerNameById.get(r.reviewer_id) ?? null) : null,
        auditNotes:      r.audit_notes ?? null,
        auditedAt:       r.audited_at ?? null,
        auditedByName:   r.auditor_full_name ?? null,
        subtitle,
        shiftStartHours,
        scheduledEndHours,
        driftStatus:     detachmentId && undDriftIds.has(detachmentId) ? 'drift' : null,
      }
    }

    const undSections = paged.map(({ status, page, res }) => {
      const taxonomy = DEVIATION_STATUS_TAXONOMY.find((t) => t.id === status)!
      const rows = ((res.data ?? []) as RawUndRow[]).map(projectUndRow)
      const totalRows = res.count ?? 0
      const totalPages = Math.max(1, Math.ceil(totalRows / perPage))
      function hrefFor(pg: number): string {
        const next = new URLSearchParams()
        for (const [k, v] of Object.entries(params)) {
          if (v !== undefined) next.set(k, String(v))
        }
        next.set(status, String(pg))
        return `?${next.toString()}`
      }
      return {
        taxonomy,
        rows,
        totalRows,
        page,
        perPage,
        prevHref: page > 1 ? hrefFor(page - 1) : null,
        nextHref: page < totalPages ? hrefFor(page + 1) : null,
      }
    })

    // ── Undertime CSV export rows ─────────────────────────────────
    const undExportRows: DeviationExportRow[] = undSections.flatMap((s) =>
      s.rows.map((r) => ({
        guard:       r.guardName,
        detachment:  r.detachmentName,
        date:        r.workDate,
        shift:       r.shift,
        prescribed:  r.prescribedHours,
        actual:      r.actualHours,
        shortage:    r.shortageHours,
        reason:      r.reason ?? '',
        status:      r.reviewStatus,
        reviewed_at: r.reviewedAt ?? '',
        drift:       r.driftStatus === 'drift' ? 'Drift' : '',
      })),
    )
    const undExportColumns: CsvColumnDef<DeviationExportRow>[] = [
      { label: 'Guard',        field: 'guard' },
      { label: 'Detachment',   field: 'detachment' },
      { label: 'Date',         field: 'date' },
      { label: 'Shift',        field: 'shift' },
      { label: 'Prescribed h', field: 'prescribed' },
      { label: 'Actual h',     field: 'actual' },
      { label: 'Shortage h',   field: 'shortage' },
      { label: 'Reason',       field: 'reason' },
      { label: 'Status',       field: 'status' },
      { label: 'Reviewed At',  field: 'reviewed_at' },
      { label: 'Drift',        field: 'drift' },
    ]

    const undPdfQs = new URLSearchParams()
    if (params.detachment) undPdfQs.set('det', params.detachment)
    if (params.periodStart) undPdfQs.set('periodStart', params.periodStart)
    if (params.periodEnd)   undPdfQs.set('periodEnd',   params.periodEnd)
    const undPdfHref = `/dashboard/admin/manhour/manpower-deviation/export-pdf${undPdfQs.toString() ? `?${undPdfQs}` : ''}`

    const undExportTruncated = undSections.some((s) => s.totalRows > s.rows.length)
    const undDriftCount = undSections.reduce((n, s) => n + s.rows.filter((r) => r.driftStatus === 'drift').length, 0)

    return (
      <div className="space-y-4 px-4 py-4 sm:px-6 md:py-6">
        {filterBar}
        <QueueOptimisticProvider>
          <ManpowerDeviationShellClient
            stream="undertime"
            sections={undSections}
            searchValue={typeof params.q === 'string' ? params.q : ''}
            detachmentId={detFilter}
            isAdmin={isAdminTier}
            canEdit={canEdit}
            metricsArgs={metrics}
            exportRows={undExportRows}
            exportColumns={undExportColumns}
            exportFilename="manpower-undertime"
            pdfHref={undPdfHref}
            exportTruncationNote={undExportTruncated ? 'CSV includes only the current page — narrow filters to export fewer/all rows.' : undefined}
            driftCount={undDriftCount}
            nowMs={nowMs}
          />
        </QueueOptimisticProvider>
      </div>
    )
  }

  // ───────────────────────────────────────────────────────────────
  // Branch: ?type=unmanned — shell-driven, paginated by status.
  // First materializes pending rows from live-computed gaps (IDOF auth
  // vs DTR present) for the visible period, then SELECTs by status.
  // ───────────────────────────────────────────────────────────────
  if (gapType === 'unmanned') {
    const perPage = Math.max(1, Math.min(250, Number(params.per_page ?? '25') || 25))
    const detFilter = params.detachment ?? null

    // Period for materialize step. Defaults to last 7 days; ?from/?to override.
    const matDefaultFrom = addDaysPHT(todayIso, -6)
    // Capped at validPeriodParams' 366-day default on purpose: this materialization WRITES on a page GET, so a
    // wider cap lets one URL fan out years of gap rows. History is already materialized by the nightly sweep
    // (lib/unmanned/sweep.ts); this load is a top-up, so an over-long range just tops up the default window.
    const matValid = validPeriodParams(params.from ?? matDefaultFrom, params.to ?? todayIso)
    const matFrom = matValid?.start ?? matDefaultFrom
    const matTo   = matValid?.end   ?? todayIso

    function pageNumFor(statusKey: string): number {
      const raw = (params as Record<string, string | undefined>)[statusKey]
      const n = raw ? parseInt(raw, 10) : 1
      return Number.isFinite(n) && n >= 1 ? n : 1
    }

    // Materialize: fetch IDOFs + DTR for the period, compute gaps, upsert
    // pending rows + auto-close stale ones.
    // Skip-if-recent guard: if the same (scope, period) was materialized
    // within the last 60 s on this serverless instance, skip the 2-query
    // prefetch + writes entirely — the table rows are already fresh.
    // The guard is best-effort (per-process); worst case it doesn't skip
    // and we materialize as before. It can never serve stale data because
    // it only skips work that was JUST completed for the identical key.
    const matDetIds = detFilter ? [detFilter] : visibleDetachmentIds
    const matKey = [...matDetIds].sort().join(',') + '|' + matFrom + '|' + matTo
    if (!isRecentlyMaterialized(matKey)) {
      await (async () => {
        if (!matDetIds.length) return

        const gaps = await loadUnmannedGaps(supabase, {
          scope: detScope,
          detachmentIds: matDetIds,
          from: matFrom,
          to: matTo,
        })

        await materializeUnmannedReviewsForPeriod(supabase, {
          visibleDetachmentIds: matDetIds,
          periodStart: matFrom,
          periodEnd:   matTo,
          gaps,
        })
      })()
      markMaterialized(matKey)
    }
    // (matDetIds hoisted above — still in scope for SELECT queries below if needed)

    // Read from the flattened v_unmanned_post_reviews_deviation view. Unmanned
    // is post-level (no guard), so no guard columns; INNER detachments / LEFT
    // auditor match the old embeds. detachment_name sorts A–Z with pagination.
    const unmSelect = `id, detachment_id, work_date, shift, expected_count, actual_count,
        review_status, reviewed_at, reviewer_notes, reviewer_id,
        audit_notes, audited_at,
        detachment_name, detachment_client_id,
        duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, auditor_full_name`

    function baseUnmQuery(status: DeviationStatus) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let q = scopeFlatQuery((supabase as any)
        .from('v_unmanned_post_reviews_deviation')
        .select(unmSelect, { count: 'exact' })
        .eq('review_status', status), detScope)
        .gte('work_date', activeFrom).lte('work_date', activeTo)
      if (detFilter) q = q.eq('detachment_id', detFilter)
      return q
    }

    const STATUSES = DEVIATION_STATUSES
    const pagedQueries = STATUSES.map((s) => {
      const p = pageNumFor(s)
      const fromIdx = (p - 1) * perPage
      const toIdx   = fromIdx + perPage - 1
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return applyDeviationSort(baseUnmQuery(s), parsedSort, false).range(fromIdx, toIdx)
        .then((res: any) => ({ status: s, page: p, res }))
    })

    const weekAgoISO = new Date(getRequestNow() - 7 * 86400_000).toISOString()
    const metricsQuery = (async () => {
      const [pendingRes, oldestRes, weekRes] = await Promise.all([
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        scopeQuery((supabase as any).from('unmanned_post_reviews').select('id, detachments!detachment_id!inner(client_id)', { count: 'exact', head: true })
          .eq('review_status', 'pending'), detScope)
          .gte('work_date', activeFrom).lte('work_date', activeTo),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        scopeQuery((supabase as any).from('unmanned_post_reviews').select('work_date, detachments!detachment_id!inner(client_id)')
          .eq('review_status', 'pending'), detScope)
          .gte('work_date', activeFrom).lte('work_date', activeTo)
          .order('work_date', { ascending: true }).limit(1).maybeSingle(),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        scopeQuery((supabase as any).from('unmanned_post_reviews').select('id, detachments!detachment_id!inner(client_id)', { count: 'exact', head: true })
          .in('review_status', ['approved', 'audited_approved']), detScope)
          .gte('work_date', activeFrom).lte('work_date', activeTo)
          .gte('reviewed_at', weekAgoISO),
      ])
      const pendingCount = pendingRes.count ?? 0
      const oldestPendingDays = oldestRes.data?.work_date
        ? Math.floor((getRequestNow() - new Date(oldestRes.data.work_date + 'T12:00:00Z').getTime()) / 86400_000)
        : null
      const approvedThisWeek = weekRes.count ?? 0
      return { pendingCount, oldestPendingDays, approvedThisWeek }
    })()

    const [paged, metrics] = await Promise.all([Promise.all(pagedQueries), metricsQuery])

    // Flat row off v_unmanned_post_reviews_deviation (see RawExtRow note).
    type RawUnmRow = {
      id: string; detachment_id: string; work_date: string; shift: 'DS' | 'NS'
      expected_count: number; actual_count: number
      review_status: string; reviewed_at: string | null; reviewer_notes: string | null
      reviewer_id: string | null
      audit_notes: string | null; audited_at: string | null
      detachment_name: string | null; detachment_client_id: string | null
      auditor_full_name: string | null
    } & DetTimes
    const visibleRawRows: RawUnmRow[] = paged.flatMap(({ res }) => (res.data ?? []) as RawUnmRow[])

    // Batched reviewer name lookup.
    const reviewerIds = [...new Set(visibleRawRows.map((r) => r.reviewer_id).filter((x): x is string => !!x))]
    type ProfileLite = { id: string; full_name: string | null }
    const reviewerProfiles: ProfileLite[] = reviewerIds.length
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? ((await (supabase as any).from('profiles').select('id, full_name').in('id', reviewerIds)).data ?? []) as ProfileLite[]
      : []
    const reviewerNameById = new Map(reviewerProfiles.map((p) => [p.id, p.full_name ?? null]))
    const clientNameByIdMap = new Map(clients.map((c) => [c.id, c.name]))

    // Drift flag for unmanned rows.
    const unmDetIds = [...new Set(visibleRawRows.map((r) => r.detachment_id).filter((x): x is string => !!x))]
    const unmDetDriftRows = unmDetIds.length
      ? await selectInChunks<DriftInput>(
          unmDetIds,
          (chunk) => (supabase as any).from('detachments')
            .select('id, name, status, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, shift_cutoff_time')
            .in('id', chunk),
        )
      : []
    const unmDriftIds = new Set(await driftingIdsForRows(supabase, unmDetDriftRows, getRequestTodayPHT()))

    function projectUnmRow(r: RawUnmRow): UnmannedRow {
      const clientName = r.detachment_client_id ? (clientNameByIdMap.get(r.detachment_client_id) ?? '') : ''
      const { startH, endH } = pickShiftRange(r, r.shift)
      const subtitle = formatUnmannedTimeRange({
        workDate: r.work_date,
        shiftStartHours: startH,
        shiftEndHours: endH,
      })
      return {
        id:             r.id,
        detachmentId:   r.detachment_id,
        detachmentName: r.detachment_name ?? '—',
        clientName,
        workDate:       r.work_date,
        shift:          r.shift,
        expectedCount:  Number(r.expected_count ?? 0),
        actualCount:    Number(r.actual_count ?? 0),
        reviewStatus:   r.review_status as DeviationStatus,
        reviewedAt:     r.reviewed_at ?? null,
        reviewerNotes:  r.reviewer_notes ?? null,
        reviewerName:   r.reviewer_id ? (reviewerNameById.get(r.reviewer_id) ?? null) : null,
        auditNotes:     r.audit_notes ?? null,
        auditedAt:      r.audited_at ?? null,
        auditedByName:  r.auditor_full_name ?? null,
        subtitle,
        shiftStartHours: startH,
        scheduledEndHours: endH,
        driftStatus:    unmDriftIds.has(r.detachment_id) ? 'drift' : null,
      }
    }

    const unmSections = paged.map(({ status, page, res }) => {
      const taxonomy = DEVIATION_STATUS_TAXONOMY.find((t) => t.id === status)!
      const rows = ((res.data ?? []) as RawUnmRow[]).map(projectUnmRow)
      const totalRows = res.count ?? 0
      const totalPages = Math.max(1, Math.ceil(totalRows / perPage))
      function hrefFor(pg: number): string {
        const next = new URLSearchParams()
        for (const [k, v] of Object.entries(params)) {
          if (v !== undefined) next.set(k, String(v))
        }
        next.set(status, String(pg))
        return `?${next.toString()}`
      }
      return {
        taxonomy,
        rows,
        totalRows,
        page,
        perPage,
        prevHref: page > 1 ? hrefFor(page - 1) : null,
        nextHref: page < totalPages ? hrefFor(page + 1) : null,
      }
    })

    // ── Unmanned CSV export rows ──────────────────────────────────
    const unmExportRows: DeviationExportRow[] = unmSections.flatMap((s) =>
      s.rows.map((r) => ({
        detachment:    r.detachmentName,
        client:        r.clientName,
        date:          r.workDate,
        shift:         r.shift,
        expected:      r.expectedCount,
        actual:        r.actualCount,
        gap:           r.expectedCount - r.actualCount,
        status:        r.reviewStatus,
        reviewed_at:   r.reviewedAt ?? '',
        drift:         r.driftStatus === 'drift' ? 'Drift' : '',
      })),
    )
    const unmExportColumns: CsvColumnDef<DeviationExportRow>[] = [
      { label: 'Detachment',   field: 'detachment' },
      { label: 'Client',       field: 'client' },
      { label: 'Date',         field: 'date' },
      { label: 'Shift',        field: 'shift' },
      { label: 'Expected',     field: 'expected' },
      { label: 'Actual',       field: 'actual' },
      { label: 'Gap',          field: 'gap' },
      { label: 'Status',       field: 'status' },
      { label: 'Reviewed At',  field: 'reviewed_at' },
      { label: 'Drift',        field: 'drift' },
    ]

    const unmPdfQs = new URLSearchParams()
    if (params.detachment) unmPdfQs.set('det', params.detachment)
    if (params.periodStart) unmPdfQs.set('periodStart', params.periodStart)
    if (params.periodEnd)   unmPdfQs.set('periodEnd',   params.periodEnd)
    const unmPdfHref = `/dashboard/admin/manhour/manpower-deviation/export-pdf${unmPdfQs.toString() ? `?${unmPdfQs}` : ''}`

    const unmExportTruncated = unmSections.some((s) => s.totalRows > s.rows.length)
    const unmDriftCount = unmSections.reduce((n, s) => n + s.rows.filter((r) => r.driftStatus === 'drift').length, 0)

    return (
      <div className="space-y-4 px-4 py-4 sm:px-6 md:py-6">
        {filterBar}
        <QueueOptimisticProvider>
          <ManpowerDeviationShellClient
            stream="unmanned"
            sections={unmSections}
            searchValue={typeof params.q === 'string' ? params.q : ''}
            detachmentId={detFilter}
            isAdmin={isAdminTier}
            canEdit={canEdit}
            metricsArgs={metrics}
            exportRows={unmExportRows}
            exportColumns={unmExportColumns}
            exportFilename="manpower-unmanned"
            pdfHref={unmPdfHref}
            exportTruncationNote={unmExportTruncated ? 'CSV includes only the current page — narrow filters to export fewer/all rows.' : undefined}
            driftCount={unmDriftCount}
            nowMs={nowMs}
          />
        </QueueOptimisticProvider>
      </div>
    )
  }

  // ───────────────────────────────────────────────────────────────
  // Branch: ?type=all — multi-stream dashboard. 3 summary cards, a
  // cross-stream urgent list, and a recent-activity feed. Materializes
  // pending unmanned rows for the rolling 7-day window first so the
  // counts reflect current reality.
  // ───────────────────────────────────────────────────────────────
  if (gapType === 'all') {
    const accessibleDetSet = new Set(visibleDetachmentIds)

    // Urgent-list params. urgent_n is the per-page count (1..500, free
    // numeric input on the dashboard); urgent_page is 1-indexed.
    // urgent_stream filters the merged list to one stream.
    const rawUrgentN = Math.floor(Number(params.urgent_n ?? '10'))
    const urgentN = Number.isFinite(rawUrgentN) && rawUrgentN >= 1
      ? Math.min(500, rawUrgentN)
      : 10
    const rawUrgentPage = Number(params.urgent_page ?? '1') || 1
    const urgentPage = Math.max(1, Math.floor(rawUrgentPage))
    const urgentStream: 'all' | 'extensions' | 'undertime' | 'unmanned' =
      params.urgent_stream === 'extensions' || params.urgent_stream === 'undertime' || params.urgent_stream === 'unmanned'
        ? params.urgent_stream
        : 'all'
    const perStreamFetchCap = Math.min(2000, urgentN * urgentPage)

    // Window for unmanned materialize. Last 7 days; matches the legacy
    // ?type=all default and the dedicated ?type=unmanned default.
    const matFrom = addDaysPHT(todayIso, -6)
    const matTo   = todayIso

    // Materialize unmanned gaps for the visible period before counting.
    // Skip-if-recent guard: if the same (scope, period) was materialized
    // within the last 60 s on this serverless instance, skip the 2-query
    // prefetch + writes entirely — the table rows are already fresh.
    const matDetIds = visibleDetachmentIds
    const matKey = [...matDetIds].sort().join(',') + '|' + matFrom + '|' + matTo
    if (!isRecentlyMaterialized(matKey)) {
      await (async () => {
        if (!matDetIds.length) return
        const gaps = await loadUnmannedGaps(supabase, {
          scope: detScope,
          detachmentIds: matDetIds,
          from: matFrom,
          to: matTo,
        })
        await materializeUnmannedReviewsForPeriod(supabase, {
          visibleDetachmentIds: matDetIds,
          periodStart: matFrom,
          periodEnd:   matTo,
          gaps,
        })
      })()
      markMaterialized(matKey)
    }

    const ACTIONS_OF_INTEREST = [
      'deviation.extension.review',        'deviation.extension.bulk_review',        'deviation.extension.audit_approve',
      'deviation.undertime.review',        'deviation.undertime.bulk_review',        'deviation.undertime.audit_approve',
      'deviation.unmanned.review',         'deviation.unmanned.bulk_review',         'deviation.unmanned.audit_approve',
    ]
    const weekAgoISO = new Date(getRequestNow() - 7 * 86400_000).toISOString()

    // Candidate resource ids for a non-admin viewer's activity feed: per source
    // table, the most recently reviewed rows and the most recently audit-approved
    // rows inside the viewer's detachment scope. Bounded (6 x FEED_CANDIDATES_PER_QUERY
    // = 90 ids max) so the audit_log .in('resource_id', ...) URL stays short. A failed
    // read just yields fewer candidates, never wider access.
    const FEED_CANDIDATES_PER_QUERY = 15
    async function feedCandidateIds(): Promise<string[]> {
      const ids = new Set<string>()
      const reads: PromiseLike<{ data: { id: string }[] | null; error: unknown }>[] = []
      for (const table of ['duty_extensions', 'undertime_reports', 'unmanned_post_reviews']) {
        for (const col of ['reviewed_at', 'audited_at']) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          let q = (supabase as any).from(table).select('id, detachments!detachment_id!inner(client_id)').not(col, 'is', null)
          // Only the unmanned auto-close stamps reviewed_at with no reviewer and no audit event (nothing else does for
          // duty_extensions / undertime_reports), and it writes AUTO_CLOSE_NOTE_PREFIX into reviewer_notes. Exclude
          // those rows by that marker, null-safe. Do NOT require reviewer_id: it is ON DELETE SET NULL, so a deleted
          // reviewer's not-yet-audited reviews would drop out of the feed even though their audit events remain (#2515).
          // The value is double-quoted for PostgREST's or() grammar; '*' is the like wildcard there.
          if (col === 'reviewed_at' && table === 'unmanned_post_reviews') {
            q = q.or(`reviewer_id.not.is.null,reviewer_notes.is.null,reviewer_notes.not.like."${AUTO_CLOSE_NOTE_PREFIX}*"`)
          }
          reads.push(scopeQuery(q, detScope).order(col, { ascending: false }).limit(FEED_CANDIDATES_PER_QUERY))
        }
      }
      for (const res of await Promise.all(reads)) {
        if (res.error) {
          console.warn('[manpower-deviation] activity feed candidates unavailable')
          continue
        }
        for (const r of res.data ?? []) ids.add(r.id)
      }
      return [...ids]
    }

    // 12 parallel queries: 3 pending counts + 3 oldest pending + 3 approved-this-week
    // + 1 cross-stream urgent (3-way Promise.all) + 1 activity feed (non-admin: 6 candidate
    // reads, then the audit_log read) + 1 drift count.
    const [
      pendingExtRes, pendingUndRes, pendingUnmRes,
      oldestExtRes,  oldestUndRes,  oldestUnmRes,
      weekExtRes,    weekUndRes,    weekUnmRes,
      urgentParts,
      activityRes,
      driftStoresRes,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ] = await Promise.all<any>([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      scopeQuery((supabase as any).from('duty_extensions').select('id, detachments!detachment_id!inner(client_id)', { count: 'exact', head: true })
        .eq('review_status', 'pending'), detScope)
        .gte('work_date', activeFrom).lte('work_date', activeTo),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      scopeQuery((supabase as any).from('undertime_reports').select('id, detachments!detachment_id!inner(client_id)', { count: 'exact', head: true })
        .eq('review_status', 'pending'), detScope)
        .gte('work_date', activeFrom).lte('work_date', activeTo),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      scopeQuery((supabase as any).from('unmanned_post_reviews').select('id, detachments!detachment_id!inner(client_id)', { count: 'exact', head: true })
        .eq('review_status', 'pending'), detScope)
        .gte('work_date', activeFrom).lte('work_date', activeTo),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      scopeQuery((supabase as any).from('duty_extensions').select('work_date, detachments!detachment_id!inner(client_id)')
        .eq('review_status', 'pending'), detScope)
        .gte('work_date', activeFrom).lte('work_date', activeTo)
        .order('work_date', { ascending: true }).limit(1).maybeSingle(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      scopeQuery((supabase as any).from('undertime_reports').select('work_date, detachments!detachment_id!inner(client_id)')
        .eq('review_status', 'pending'), detScope)
        .gte('work_date', activeFrom).lte('work_date', activeTo)
        .order('work_date', { ascending: true }).limit(1).maybeSingle(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      scopeQuery((supabase as any).from('unmanned_post_reviews').select('work_date, detachments!detachment_id!inner(client_id)')
        .eq('review_status', 'pending'), detScope)
        .gte('work_date', activeFrom).lte('work_date', activeTo)
        .order('work_date', { ascending: true }).limit(1).maybeSingle(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      scopeQuery((supabase as any).from('duty_extensions').select('id, detachments!detachment_id!inner(client_id)', { count: 'exact', head: true })
        .in('review_status', ['approved', 'audited_approved']), detScope)
        .gte('work_date', activeFrom).lte('work_date', activeTo)
        .gte('reviewed_at', weekAgoISO),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      scopeQuery((supabase as any).from('undertime_reports').select('id, detachments!detachment_id!inner(client_id)', { count: 'exact', head: true })
        .in('review_status', ['approved', 'audited_approved']), detScope)
        .gte('work_date', activeFrom).lte('work_date', activeTo)
        .gte('reviewed_at', weekAgoISO),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      scopeQuery((supabase as any).from('unmanned_post_reviews').select('id, detachments!detachment_id!inner(client_id)', { count: 'exact', head: true })
        .in('review_status', ['approved', 'audited_approved']), detScope)
        .gte('work_date', activeFrom).lte('work_date', activeTo)
        .gte('reviewed_at', weekAgoISO),
      // Urgent cross-stream — 3 small parallel SELECTs, top oldest per
      // stream sized to fill the requested cross-stream page. Detachment
      // embed includes duty_*_start/end so the formatted time-range
      // subtitle ("9:00PM - 11:00PM") can be computed server-side.
      Promise.all([
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        scopeQuery((supabase as any).from('duty_extensions')
          .select('id, work_date, detachment_id, guard_id, extension_hours, reason, employees!guard_id(full_name), detachments!detachment_id!inner(client_id, name, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end)')
          .eq('review_status', 'pending'), detScope)
          .gte('work_date', activeFrom).lte('work_date', activeTo)
          .order('work_date', { ascending: true }).limit(perStreamFetchCap),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        scopeQuery((supabase as any).from('undertime_reports')
          .select('id, work_date, detachment_id, guard_id, shortage_hours, reason, employees!guard_id(full_name), detachments!detachment_id!inner(client_id, name, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end)')
          .eq('review_status', 'pending'), detScope)
          .gte('work_date', activeFrom).lte('work_date', activeTo)
          .order('work_date', { ascending: true }).limit(perStreamFetchCap),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        scopeQuery((supabase as any).from('unmanned_post_reviews')
          .select('id, work_date, shift, detachment_id, expected_count, actual_count, detachments!detachment_id!inner(client_id, name, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end)')
          .eq('review_status', 'pending'), detScope)
          .gte('work_date', activeFrom).lte('work_date', activeTo)
          .order('work_date', { ascending: true }).limit(perStreamFetchCap),
      ]),
      // Activity feed. actor_id on audit_log targets auth.users — PostgREST
      // embed via profiles fails silently (same trap as reviewer_id), so we
      // batch-look up actor names after fetching. Admin sees LIMIT 10
      // unfiltered. Anyone else is read only for the resource ids that
      // feedCandidateIds() found in the viewer's own detachments (SESSION
      // client, most recently reviewed / audit-approved first), so another
      // detachment's bulk reviews cannot push their rows out of the window
      // (#2504); the enrichment below then re-checks each row against the
      // accessible detachments and drops anything unresolved (fail-closed).
      // The audit_log read itself goes through the admin client (session
      // reads are refused); the scoping filter below still runs before any
      // actor name reaches render.
      isAdminTier
        ? readDeviationActivityRows({ isAdminTier, actions: ACTIONS_OF_INTEREST })
        : feedCandidateIds().then((resourceIds) => readDeviationActivityRows({ isAdminTier, actions: ACTIONS_OF_INTEREST, resourceIds })),
      // Agency-wide drift count — same data as the anomaly card. Uses todayPHT()
      // as required by AnomalyCtx; gracefully degrades to 0.
      loadDriftingStores({ supabase, today: getRequestTodayPHT() }),
    ])

    const driftStores = driftStoresRes
    const driftCount = (driftStores as { length?: number } | null)?.length ?? 0

    function daysSince(workDateISO: string | null | undefined): number | null {
      if (!workDateISO) return null
      return Math.floor((getRequestNow() - new Date(workDateISO + 'T12:00:00Z').getTime()) / 86400_000)
    }

    const summaries: StreamSummary[] = [
      {
        stream: 'extensions',
        label: 'Extensions',
        pendingCount: pendingExtRes.count ?? 0,
        oldestPendingDays: daysSince(oldestExtRes.data?.work_date),
        approvedThisWeek: weekExtRes.count ?? 0,
      },
      {
        stream: 'undertime',
        label: 'Undertime',
        pendingCount: pendingUndRes.count ?? 0,
        oldestPendingDays: daysSince(oldestUndRes.data?.work_date),
        approvedThisWeek: weekUndRes.count ?? 0,
      },
      {
        stream: 'unmanned',
        label: 'Unmanned',
        pendingCount: pendingUnmRes.count ?? 0,
        oldestPendingDays: daysSince(oldestUnmRes.data?.work_date),
        approvedThisWeek: weekUnmRes.count ?? 0,
      },
    ]

    // Cross-stream urgent: combine the 3 stream slices, label each row,
    // sort by daysPending DESC, then slice to the requested page.
    const [extUrgent, undUrgent, unmUrgent] = urgentParts as [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      any, any, any
    ]

    // Batched shift lookup for Extension + Undertime rows. Each stream's
    // urgent slice has (guard_id, work_date) — we need shift (DS/NS) from
    // dtr_entries to know which duty_*_end time applies. Unmanned already
    // has shift in the row.
    type EuRow = { id: string; work_date: string; guard_id: string | null; detachment_id: string | null }
    const euRows: EuRow[] = [
      ...((extUrgent.data ?? []) as EuRow[]),
      ...((undUrgent.data ?? []) as EuRow[]),
    ]
    const euGuardIds = [...new Set(euRows.map((r) => r.guard_id).filter((x): x is string => !!x))]
    const euDates = euRows.map((r) => r.work_date).filter(Boolean)
    const euMinDate = euDates.length ? euDates.reduce((a, b) => (a < b ? a : b)) : null
    const euMaxDate = euDates.length ? euDates.reduce((a, b) => (a > b ? a : b)) : null

    type DtrShift = { guard_id: string; work_date: string; shift: string | null }
    const dtrShiftRows: DtrShift[] = euGuardIds.length && euMinDate && euMaxDate
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? ((await (supabase as any).from('dtr_entries')
          .select('guard_id, work_date, shift')
          .in('guard_id', euGuardIds)
          .gte('work_date', euMinDate)
          .lte('work_date', euMaxDate)).data ?? []) as DtrShift[]
      : []
    const shiftByKey = new Map<string, 'DS' | 'NS'>()
    for (const d of dtrShiftRows) {
      if (d.shift === 'DS' || d.shift === 'NS') shiftByKey.set(`${d.guard_id}|${d.work_date}`, d.shift)
    }

    // pickShiftStart / pickShiftEnd / pickShiftRange are hoisted to the
    // outer function scope so the per-stream branches can reuse them too.

    const urgentRaw: UrgentRow[] = [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...((extUrgent.data ?? []) as any[]).map((r: any) => {
        const shift = (r.guard_id && shiftByKey.get(`${r.guard_id}|${r.work_date}`)) || null
        const scheduledEndHours = pickShiftEnd(r.detachments, shift)
        const shiftStartHours   = pickShiftStart(r.detachments, shift)
        return {
          id: r.id,
          stream: 'extensions' as const,
          daysPending: daysSince(r.work_date) ?? 0,
          label: `${r.detachments?.name ?? '—'} · ${r.employees?.full_name ?? '—'}`,
          subtitle: formatExtensionTimeRange({
            workDate: r.work_date,
            shiftStartHours,
            scheduledEndHours,
            extensionHours: Number(r.extension_hours ?? 0),
          }),
          reason: r.reason ?? null,
        }
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...((undUrgent.data ?? []) as any[]).map((r: any) => {
        const shift = (r.guard_id && shiftByKey.get(`${r.guard_id}|${r.work_date}`)) || null
        const scheduledEndHours = pickShiftEnd(r.detachments, shift)
        const shiftStartHours   = pickShiftStart(r.detachments, shift)
        return {
          id: r.id,
          stream: 'undertime' as const,
          daysPending: daysSince(r.work_date) ?? 0,
          label: `${r.detachments?.name ?? '—'} · ${r.employees?.full_name ?? '—'}`,
          subtitle: formatUndertimeTimeRange({
            workDate: r.work_date,
            shiftStartHours,
            scheduledEndHours,
            shortageHours: Number(r.shortage_hours ?? 0),
          }),
          reason: r.reason ?? null,
        }
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...((unmUrgent.data ?? []) as any[]).map((r: any) => {
        const { startH, endH } = pickShiftRange(r.detachments, r.shift)
        return {
          id: r.id,
          stream: 'unmanned' as const,
          daysPending: daysSince(r.work_date) ?? 0,
          label: `${r.detachments?.name ?? '—'} · ${r.shift}`,
          subtitle: formatUnmannedTimeRange({
            workDate: r.work_date,
            shiftStartHours: startH,
            shiftEndHours: endH,
          }),
        }
      }),
    ]
    // Apply stream filter, then sort by daysPending DESC, then paginate.
    const urgentFiltered = urgentStream === 'all'
      ? urgentRaw
      : urgentRaw.filter((r) => r.stream === urgentStream)
    const urgentSorted = urgentFiltered.slice().sort((a, b) => b.daysPending - a.daysPending)
    // Total = ground truth from pending counts (the 'urgent' list is the
    // sort over the union of pending in the active stream filter). Per-stream
    // fetch was capped to urgent_n * urgent_page so urgentSorted may be
    // smaller than urgentTotal for very deep pages — paginate over what we
    // fetched.
    const totalsByStream = {
      extensions: pendingExtRes.count ?? 0,
      undertime:  pendingUndRes.count ?? 0,
      unmanned:   pendingUnmRes.count ?? 0,
    }
    const urgentTotal = urgentStream === 'all'
      ? totalsByStream.extensions + totalsByStream.undertime + totalsByStream.unmanned
      : totalsByStream[urgentStream]
    const urgentSliceStart = (urgentPage - 1) * urgentN
    const urgentRows = urgentSorted.slice(urgentSliceStart, urgentSliceStart + urgentN)

    // Activity feed: enrich, scope, name-resolve, collapse.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let activityRows = activityRes as any[]

    // Batched per-source-table enrichment — replaces the old non-admin-only
    // scoping lookup. Returns detachment_id (for permission scope) AND a
    // human-friendly target label ("Juan Cruz" for ext/und; "DS · Foot
    // Locker BGC" for unmanned) used by the feed renderer's "reviewed
    // extension for X" copy. Three batched IN queries — one per source
    // table — regardless of how many activity rows there are.
    type Enrichment = { detachmentId: string | null; targetLabel: string }
    const enrichByKey = new Map<string, Enrichment>()
    if (activityRows.length) {
      const idsByTable = new Map<string, string[]>()
      for (const r of activityRows) {
        if (!r.resource_id || !r.resource_type) continue
        if (!idsByTable.has(r.resource_type)) idsByTable.set(r.resource_type, [])
        idsByTable.get(r.resource_type)!.push(r.resource_id)
      }

      const extIds = idsByTable.get('duty_extensions') ?? []
      const undIds = idsByTable.get('undertime_reports') ?? []
      const unmIds = idsByTable.get('unmanned_post_reviews') ?? []

      const [extEnrich, undEnrich, unmEnrich] = await Promise.all<
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        any
      >([
        extIds.length
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ? (supabase as any).from('duty_extensions')
              .select('id, detachment_id, employees!guard_id(full_name), detachments!detachment_id(name)')
              .in('id', extIds)
          : Promise.resolve({ data: [] }),
        undIds.length
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ? (supabase as any).from('undertime_reports')
              .select('id, detachment_id, employees!guard_id(full_name), detachments!detachment_id(name)')
              .in('id', undIds)
          : Promise.resolve({ data: [] }),
        unmIds.length
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ? (supabase as any).from('unmanned_post_reviews')
              .select('id, detachment_id, shift, detachments!detachment_id(name)')
              .in('id', unmIds)
          : Promise.resolve({ data: [] }),
      ])

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const r of ((extEnrich.data ?? []) as any[])) {
        enrichByKey.set(`duty_extensions|${r.id}`, {
          detachmentId: r.detachment_id ?? null,
          targetLabel: r.employees?.full_name ?? 'Unknown guard',
        })
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const r of ((undEnrich.data ?? []) as any[])) {
        enrichByKey.set(`undertime_reports|${r.id}`, {
          detachmentId: r.detachment_id ?? null,
          targetLabel: r.employees?.full_name ?? 'Unknown guard',
        })
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const r of ((unmEnrich.data ?? []) as any[])) {
        enrichByKey.set(`unmanned_post_reviews|${r.id}`, {
          detachmentId: r.detachment_id ?? null,
          targetLabel: `${r.shift ?? ''} · ${r.detachments?.name ?? 'Unknown post'}`.trim(),
        })
      }
    }

    if (!isAdminTier && activityRows.length) {
      activityRows = activityRows.filter((r: { resource_type: string; resource_id: string }) => {
        const det = enrichByKey.get(`${r.resource_type}|${r.resource_id}`)?.detachmentId
        return det && accessibleDetSet.has(det)
      }).slice(0, 10)
    }

    // Actor name batched lookup against profiles. audit_log.actor_id has no
    // FK to profiles (targets auth.users), so we can't embed via PostgREST.
    const actorIds = [...new Set(activityRows.map((r) => r.actor_id).filter((x): x is string => !!x))]
    type ProfileLite = { id: string; full_name: string | null }
    const actorProfiles: ProfileLite[] = actorIds.length
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? ((await (supabase as any).from('profiles').select('id, full_name').in('id', actorIds)).data ?? []) as ProfileLite[]
      : []
    const actorNameById = new Map(actorProfiles.map((p) => [p.id, p.full_name ?? 'Unknown']))

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rawFeed: RawActivityRow[] = activityRows.map((r: any) => ({
      id:           r.id,
      actorId:      r.actor_id ?? '',
      action:       r.action ?? '',
      resourceType: r.resource_type ?? '',
      resourceId:   r.resource_id ?? '',
      createdAt:    r.created_at,
      actorName:    actorNameById.get(r.actor_id ?? '') ?? 'Unknown',
      targetLabel:  enrichByKey.get(`${r.resource_type}|${r.resource_id}`)?.targetLabel ?? '',
    }))
    const feedEntries: FeedEntry[] = collapseActivityFeed(rawFeed)

    return (
      <>
        <div className="px-4 pt-4 sm:px-6 md:pt-6">
          {filterBar}
        </div>
        <AllStreamsDashboard
          summaries={summaries}
          urgentRows={urgentRows}
          urgentTotal={urgentTotal}
          urgentN={urgentN}
          urgentPage={urgentPage}
          urgentStream={urgentStream}
          feedEntries={feedEntries}
          isAdmin={isAdminTier}
          canEdit={canEdit}
          driftCount={driftCount}
          today={todayIso}
          nowMs={nowMs}
        />
      </>
    )
  }

}
