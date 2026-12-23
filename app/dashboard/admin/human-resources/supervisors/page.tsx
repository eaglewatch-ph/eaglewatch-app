import { Fragment } from 'react'
import Link from 'next/link'
import { BackLink } from '@/components/nav/BackLink'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { createClient } from '@/lib/supabase/server'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { requireAdmin } from '@/lib/auth'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { EMPLOYEE_TYPE_LABELS } from '@/lib/employees'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import type { EmployeeStatus, EmployeeType } from '@/types/master-lists'
import FilterBar from '../employees/list/FilterBar'
import SupervisorsToolbar, { type SupervisorsSortKey } from './SupervisorsToolbar'
import SupervisorColumnToggles from './SupervisorColumnToggles'
import { PhoneNumber } from '@/components/PhoneNumber'
import SupervisorRowActions, { type ClusterDetachment } from './SupervisorRowActions'
import PromotionsTab from './PromotionsTab'
import PermanentOutTab from './PermanentOutTab'
import PermanentOutBookmarkNotice from '../PermanentOutBookmarkNotice'
import AllowanceTab from './allowance/AllowanceTab'
import { PERMANENT_OUT_STATUS_IN_LIST, EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { formatAllowance } from '@/lib/allowance/format'
import { normalizeCity, cityRank, sectionForCluster, type DemandSection } from '@/lib/demand/city-rules'
import { positionRank, SUPPORT_POSITIONS, type Position } from '@/lib/allowance/types'
import { formatTenure } from '@/lib/tenure'
import { loadActiveTiers } from '@/lib/allowance/tiers'
import { loadSupportRates } from '@/lib/allowance/support-rates-server'
import { loadPoolScope } from '@/lib/allowance/pool-scope-loader'
import type { ScopedAllowance } from '@/lib/allowance/pool-scope'
import { dcByDetachment, rosterClusterKey } from '@/lib/allowance/roster-clusters'
import DerivedCell from '@/app/dashboard/admin/clients/detachments/[id]/supervisors-tab/DerivedCell'
import AllowanceStatusBadge from '@/components/admin/AllowanceStatusBadge'
import { classifyAllowanceStatus, standardToNumber } from '@/lib/allowance/status-rule'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { parseDirectionFilter } from '@/lib/employees/reclassify-pure'

export const metadata = { title: 'Supervisors' }


const VALID_SORTS: SupervisorsSortKey[] = ['asc', 'desc']
// Section headers shown above each block, ordered top-to-bottom.
const SECTION_ORDER: DemandSection[] = ['NCR', 'Luzon', 'Visayas', 'Mindanao']
const SECTION_LABELS: Record<DemandSection, string> = {
  'NCR':      'NCR',
  'Luzon':    'LUZON',
  'Visayas':  'VISAYAS',
  'Mindanao': 'MINDANAO',
}

interface SearchParams {
  status?: EmployeeStatus
  det?: string
  city?: string
  code?: string
  q?: string
  sort?: string
  view?: string
  dir?: string
  page?: string
  from?: string
  to?: string
  /** Roster role-kind filter: 'supervisory' | 'support' | undefined (= all). */
  kind?: string
}

interface ProfileLite {
  license_type: string | null
  screening_start_date: string | null
  screening_date: string | null
  start_date: string | null
  promotion_order_date: string | null
}

export default async function SupervisorsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>
}) {
  await requireAdmin()
  await requireAdminSection('human-resources')
  const params = await searchParams
  const supabase = await createClient()

  // Tab switch: Roster (default) | Promotions history. The Promotions tab
  // reads from employee_classification_changes via PromotionsTab; the roster
  // JSX below is rendered unchanged when not on the Promotions tab.
  // `dir` is already used at function-body scope (sort direction), so the
  // promotions filter param is read as `promotionDir`.
  const view =
    params.view === 'promotions' ? 'promotions'
    : params.view === 'permanent_out' ? 'permanent_out'
    : params.view === 'allowance' ? 'allowance'
    : 'roster'
  const promotionDir = parseDirectionFilter(params.dir)
  const page = Number(params.page) || 1

  // Detachments for the filter dropdown — terminated detachments are hidden.
  // City + area both pulled so we can populate the city filter, resolve
  // city-scoped employee filtering via detachment_id, and bucket rows
  // into Metro Manila / Luzon / Visayas sections at render time.
  // address/uniform/duty_ds_start are also pulled so the row Actions menu
  // can build the "Copy Detachment Details" clipboard string without an
  // extra round-trip per row.
  type DetInfo = {
    id: string; name: string; city: string | null; area: string | null;
    contact_number: string | null; address_1: string | null; address_2: string | null;
    uniform_type: string | null; duty_ds_start: string | null;
    parent_detachment_id: string | null; status: string | null; end_date: string | null; reliever_ratio: number | null;
  }
  // Paged + error-checked (fetchAllRows throws): the pool and the cluster grouping below must never be built from a short read (E-R2).
  const detOptionsTyped = await fetchAllRows<DetInfo>(() =>
    (supabase as any)
      .from('detachments')
      .select('id, name, city, area, contact_number, address_1, address_2, uniform_type, duty_ds_start, parent_detachment_id, status, end_date, reliever_ratio')
      .neq('status', 'terminated')
      .order('name'))
  const detachmentMap = new Map<string, DetInfo>()
  for (const d of detOptionsTyped) detachmentMap.set(d.id, d)
  const today = getRequestTodayPHT()
  // Chunked + paged + throws on any failed read: a short pool would silently change the roster's Standard (E-R2).
  // stored: 'all' keeps this page's LEGACY allowance-row selection (no effective-date filter) for every row, pooled too (E-R6).
  // topologyDate = today: the roster is a live view.
  const loadedPools = await loadPoolScope(supabase, detOptionsTyped.map((d) => d.id), today, { stored: 'all', topologyDate: today })
  const poolScope = loadedPools.scope
  const allowanceByKey = loadedPools.storedByKey
  // City filter dropdown lists normalized cities, ordered like the demand chart.
  const allCities = Array.from(
    new Set(
      detOptionsTyped
        .map((d) => normalizeCity(d.city))
        .filter((c): c is string => !!c),
    ),
  ).sort((a, b) => {
    // Use the same section + cityRank ordering the table itself uses, so the
    // dropdown reads in the same operational order supervisors expect.
    const areaForCity = (c: string): DemandSection => {
      const det = detOptionsTyped.find((d) => normalizeCity(d.city) === c)
      const raw = det?.area
      if (raw === 'NCR' || raw === 'Luzon' || raw === 'Visayas' || raw === 'Mindanao') return raw
      return 'Luzon'
    }
    const sa = SECTION_ORDER.indexOf(areaForCity(a))
    const sb = SECTION_ORDER.indexOf(areaForCity(b))
    if (sa !== sb) return sa - sb
    const ra = cityRank(SECTION_ORDER[sa] ?? 'Mindanao', a)
    const rb = cityRank(SECTION_ORDER[sb] ?? 'Mindanao', b)
    if (ra !== rb) return ra - rb
    return a.localeCompare(b)
  })

  // The page is detachment-centric, but multiple detachments sharing the
  // same Detachment Commander cluster into one group (same rule as the
  // demand chart's grouping.ts). Each cluster shows up as one block,
  // with each unique supervisor appearing ONCE inside the cluster — at
  // their highest-rank position across that cluster's detachments.
  const sort: SupervisorsSortKey = (VALID_SORTS as string[]).includes(params.sort ?? '')
    ? (params.sort as SupervisorsSortKey)
    : 'asc'

  // Compute Detachment Commander per detachment from an UNFILTERED query
  // so clusters form correctly even when filters are active. Run alongside
  // the supervisor-profile fetch — both feed render but don't depend on
  // each other. Profiles are fetched unconditionally now: the column
  // groups are toggled client-side via CSS, so the data must always be
  // in the HTML payload to avoid a server round-trip per toggle.
  const [
    { data: profileRows },
    trainingRows,
    tiers,
    supportRates,
    { count: permanentOutCount },
  ] = await Promise.all([
    (supabase as any)
      .from('supervisor_profiles')
      .select(`employee_id, license_type, screening_start_date, screening_date, start_date, promotion_order_date`),
    // Training entries are free-form — table shows a count badge. Paged (1,000-row cap, h18): an unpaged read under-counted past 1,000
    // entries; a failed page throws rather than showing short counts.
    fetchAllRows<{ employee_id: string }>(() => (supabase as any)
      .from('employee_training_entries')
      .select('employee_id')),
    // Active allowance tiers for today.
    loadActiveTiers(today),
    // House rates for support roles (Safety Marshal / CCTV).
    loadSupportRates(),
    // Count for the Permanent Out tab badge (cheap head count).
    (supabase as any)
      .from('employees')
      .select('id', { count: 'exact', head: true })
      .in('employee_type', ['supervisor', 'sa'])
      .in('status', [...EMPLOYEE_INACTIVE_STATUSES]),
  ])
  const profileByEmpId = new Map<string, ProfileLite>()
  for (const p of (profileRows ?? []) as (ProfileLite & { employee_id: string })[]) {
    profileByEmpId.set(p.employee_id, p)
  }
  const trainingCountByEmpId = new Map<string, number>()
  for (const r of trainingRows) {
    trainingCountByEmpId.set(r.employee_id, (trainingCountByEmpId.get(r.employee_id) ?? 0) + 1)
  }
  // E2 recheck P2#2: DC per detachment comes from the COMPLETE loader result (paged, error-checked, permanent-out removed), never from a
  // separate unpaged read that could fragment clusters. Lowest-id DC wins when a detachment has two (loader order is id-ascending per chunk).
  const dcByDetId = dcByDetachment(loadedPools.supervisorRows)

  const NO_ALLOWANCE: ScopedAllowance = { handled: null, standard: null, total_actual: null, excess_lacking: null, own_total_actual: null, pool: null }
  // One roster row per person per CLUSTER (cluster members sorted by name). The assignment is chosen FIRST (legacy: the cluster's
  // first detachment; a pooled tier-paid assignment elsewhere in the cluster otherwise), THEN resolved to the pool anchor — a
  // main-only ADC whose cluster starts with a sub still gets the pooled Standard (E-R3).
  function computeFor(clusterDetIds: string[], employeeId: string): { anchorDetId: string | null; computed: ScopedAllowance } {
    const pick = poolScope.rosterAssignment(clusterDetIds, employeeId)
    if (!pick) return { anchorDetId: null, computed: NO_ALLOWANCE }
    const { detachmentId: anchorDetId, result } = poolScope.computeAnchored({ detachmentId: pick.detachmentId, self: pick.self, tiers, supportRates })
    return { anchorDetId, computed: result }
  }

  // Cluster key: detachments with the same DC + same area + same city
  // share one cluster. Without a DC, the detachment is its own cluster.
  const clusterKeyForDet = (det: DetInfo): string => rosterClusterKey(det, dcByDetId.get(det.id))
  type Cluster = {
    key: string
    detachmentIds: string[]
    name: string                  // joined detachment names, alphabetical
    city: string                  // normalized city
    area: DemandSection
    contactNumbers: string[]      // unique contacts across cluster members
  }
  const clusterMap = new Map<string, Cluster>()
  for (const det of detOptionsTyped) {
    const key = clusterKeyForDet(det)
    let cluster = clusterMap.get(key)
    if (!cluster) {
      cluster = {
        key,
        detachmentIds: [],
        name: '',
        city: normalizeCity(det.city),
        area: (det.area === 'NCR' || det.area === 'Luzon' || det.area === 'Visayas' || det.area === 'Mindanao')
          ? det.area
          : 'Luzon',
        contactNumbers: [],
      }
      clusterMap.set(key, cluster)
    }
    cluster.detachmentIds.push(det.id)
  }
  // Finalize each cluster's name + contact list now that members are collected.
  for (const cluster of clusterMap.values()) {
    const sortedDets = cluster.detachmentIds
      .map((id) => detachmentMap.get(id))
      .filter((d): d is DetInfo => !!d)
      .sort((a, b) => a.name.localeCompare(b.name))
    cluster.detachmentIds = sortedDets.map((d) => d.id)
    cluster.name = sortedDets.map((d) => d.name).join(' / ')
    cluster.contactNumbers = Array.from(new Set(
      sortedDets.map((d) => d.contact_number).filter((c): c is string => !!c),
    ))
  }

  // Other tabs reuse ?status= and ?q=, and this read also feeds the header counts: filter it on the Roster tab only.
  const rosterFilters: SearchParams = view === 'roster' ? params : {}
  // Resolve which detachment_ids match the city filter (if any).
  const detIdsForCity = rosterFilters.city
    ? detOptionsTyped.filter((d) => normalizeCity(d.city) === rosterFilters.city).map((d) => d.id)
    : null

  // Build a FRESH query each call — Supabase builders are thenable and
  // single-use, so a chunked/paged read can't reuse one instance.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const assignmentsQuery = (): any => {
    let q = (supabase as any)
      .from('detachment_supervisors')
      .select(`
        detachment_id,
        employee_id,
        position,
        employees!employee_id!inner(id, full_name, guard_code, employee_type, status, is_non_confirming, license_expiry_date, awol_notice_sequence),
        detachments!inner(name, city, area)
      `)
      .neq('position', 'Security Assistant')
      .not('employees.status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
    if (rosterFilters.status) q = q.eq('employees.status', rosterFilters.status)
    if (rosterFilters.det)    q = q.eq('detachment_id', rosterFilters.det)
    if (rosterFilters.code)   q = q.ilike('employees.guard_code', `%${rosterFilters.code}%`)
    if (rosterFilters.q)      q = q.ilike('employees.full_name', `%${rosterFilters.q}%`)
    return q
  }

  // The city filter resolves to a detachment-id list that is NOT small: the
  // biggest bucket is 206 detachments ("Unknown"), and Quezon City alone is
  // 69 — both past the point where inlining every UUID truncates the query
  // string and the roster silently comes back short. Chunk that filter; page
  // the unfiltered read (PostgREST caps any single response at 1000 rows and
  // this table is already at 433). `rosterTotal` is now the true row count
  // rather than a `count: 'exact'` that could disagree with the rows shown.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const assignments: any[] = detIdsForCity === null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ? await fetchAllRows<any>(() => assignmentsQuery())
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    : await selectAllInChunks<any>(detIdsForCity, (chunk) => assignmentsQuery().in('detachment_id', chunk))
  const rosterTotal = assignments.length
  // Keep assignment visibility under the session's RLS; enrich only those
  // employees through the authorized lookup for protected contact details.
  const contactByEmployee = await loadEmployeePii(
    assignments.map((a) => a.employee_id),
    ['contact_number'],
    'requireAdmin + requireAdminSection(human-resources)',
  )

  // Each filtered assignment row gets mapped to its cluster. Within a
  // cluster, an employee appears ONCE — at their highest-rank position
  // (DC > ADC > Supervisor Reliever > others) seen across the cluster's
  // detachments. So a DC managing 3 Eton detachments produces 1 row.
  type SupervisorRow = {
    id: string
    employee_id: string
    full_name: string | null
    guard_code: string | null
    employee_type: EmployeeType
    status: EmployeeStatus
    is_non_confirming: boolean
    contact_number: string | null
    license_expiry_date: string | null
    cluster_key: string
    position: string | null
    awol_notice_sequence?: number | null
  }
  // positionRank (shared, lib/allowance/types) orders DC → ADC → Supervisor →
  // Supervisor Reliever → Safety Marshal → SA → unknown, so newer roles
  // ("Supervisor", "Safety Marshal") slot in correctly for both the
  // highest-rank-per-cluster pick and the in-cluster sort.
  const _rawAssignments = (assignments ?? []) as any[]
  const distinctSupervisorCount = new Set(_rawAssignments.map((a) => a.employee_id)).size
  const rowMap = new Map<string, SupervisorRow>()
  for (const a of _rawAssignments) {
    const det = detachmentMap.get(a.detachment_id)
    if (!det) continue
    const clusterKey = clusterKeyForDet(det)
    const rowId = `${a.employee_id}-${clusterKey}`
    const existing = rowMap.get(rowId)
    if (!existing) {
      rowMap.set(rowId, {
        id: rowId,
        employee_id: a.employee_id,
        full_name: a.employees?.full_name ?? null,
        guard_code: a.employees?.guard_code ?? null,
        employee_type: a.employees?.employee_type,
        status: a.employees?.status,
        is_non_confirming: a.employees?.is_non_confirming ?? false,
        contact_number: contactByEmployee.get(a.employee_id)?.contact_number ?? null,
        license_expiry_date: a.employees?.license_expiry_date ?? null,
        cluster_key: clusterKey,
        position: a.position,
        awol_notice_sequence: a.employees?.awol_notice_sequence ?? null,
      })
    } else if (positionRank(a.position) < positionRank(existing.position)) {
      existing.position = a.position
    }
  }
  const rosterRowsRaw: SupervisorRow[] = Array.from(rowMap.values())

  // Sort client-side using the demand chart's city ordering: section first
  // (Metro Manila → Luzon → Visayas), then cityRank within section, then
  // cluster name (joined detachment names). WITHIN a cluster, supervisors
  // are ranked by command hierarchy (DC → ADC → Supervisor Reliever →
  // others), then alphabetically by name. Sort direction toggle reverses
  // only the outer section+city axis.
  const sectionForCluster_ = (c: Cluster): DemandSection =>
    sectionForCluster(c.area, c.city)
  const dir = sort === 'asc' ? 1 : -1
  // Role kind. Support roles (Safety Marshal / CCTV) hold a detachment
  // assignment but are not in the chain of command, so the roster lets you
  // isolate either group rather than reading them interleaved.
  const isSupportRow = (p: string | null) => SUPPORT_POSITIONS.has(p as Position)
  const supportCount = rosterRowsRaw.filter((r) => isSupportRow(r.position)).length
  const supervisoryCount = rosterRowsRaw.length - supportCount
  const kind = params.kind === 'support' || params.kind === 'supervisory' ? params.kind : null
  const rosterRowsFiltered = kind === null
    ? rosterRowsRaw
    : rosterRowsRaw.filter((r) => (kind === 'support' ? isSupportRow(r.position) : !isSupportRow(r.position)))
  const rosterRows = [...rosterRowsFiltered].sort((a, b) => {
    const ca = clusterMap.get(a.cluster_key)
    const cb = clusterMap.get(b.cluster_key)
    if (!ca || !cb) return 0
    const sa = SECTION_ORDER.indexOf(sectionForCluster_(ca))
    const sb = SECTION_ORDER.indexOf(sectionForCluster_(cb))
    if (sa !== sb) return dir * (sa - sb)
    const cra = cityRank(sectionForCluster_(ca), ca.city)
    const crb = cityRank(sectionForCluster_(cb), cb.city)
    if (cra !== crb) return dir * (cra - crb)
    if (ca.city !== cb.city) return dir * ca.city.localeCompare(cb.city)
    if (ca.name !== cb.name) return ca.name.localeCompare(cb.name)
    const pa = positionRank(a.position)
    const pb = positionRank(b.position)
    if (pa !== pb) return pa - pb
    return (a.full_name ?? '').localeCompare(b.full_name ?? '')
  })

  // Total visible columns = base (8) + every extra column. The
  // SupervisorColumnToggles client component hides groups via CSS without
  // changing HTML, so colSpan only needs to count the cells that exist
  // in the markup. License (2) + Screening (4: Scr.Start, Scr.Date, Start Date,
  // Promo.Order) + Allowance (5) + Training (1, count) = 12 extra; 8 + 12 = 20.
  const totalColCount = 20

  // Semantic color tokens for position pills (skill UI/UX rules). Status uses
  // the shared EmployeeStatusPill.
  const positionPillCls = (p: string | undefined): string => {
    if (!p) return 'bg-slate-50 text-slate-500 ring-1 ring-slate-200'
    const norm = p.trim().toLowerCase()
    // Three primary supervisor roles, each visually distinct.
    if (norm === 'detachment commander')           return 'bg-blue-100 text-blue-800 ring-1 ring-blue-300'
    if (norm === 'assistant detachment commander') return 'bg-violet-100 text-violet-700 ring-1 ring-violet-200'
    if (norm === 'supervisor reliever')            return 'bg-amber-100 text-amber-800 ring-1 ring-amber-300'
    // Plain "Supervisor" — teal, between the primary three and the legacy tones.
    if (norm === 'supervisor')                     return 'bg-teal-100 text-teal-800 ring-1 ring-teal-300'
    // Support roles — warm/cool pair, deliberately outside the supervisory
    // palette above so they read as a different KIND of assignment at a glance.
    if (norm === 'safety marshal')                 return 'bg-orange-100 text-orange-800 ring-1 ring-orange-300'
    if (norm === 'cctv')                           return 'bg-sky-100 text-sky-800 ring-1 ring-sky-300'
    // Secondary positions kept on cooler tones so they don't compete with the
    // primary three above.
    if (/field supervisor/i.test(p))               return 'bg-teal-100 text-teal-700 ring-1 ring-teal-200'
    if (/roving/i.test(p))                         return 'bg-cyan-100 text-cyan-700 ring-1 ring-cyan-200'
    if (/operations/i.test(p))                     return 'bg-indigo-100 text-indigo-700 ring-1 ring-indigo-200'
    return 'bg-slate-100 text-slate-700 ring-1 ring-slate-200'
  }

  return (
    <div className="p-6">
      <div className="flex items-start justify-between mb-4 gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Supervisors</h1>
          <p className="text-sm text-slate-500 mt-0.5">
            {distinctSupervisorCount.toLocaleString()} supervisor{distinctSupervisorCount !== 1 ? 's' : ''}
            {' · '}
            {(rosterTotal ?? 0).toLocaleString()} assignment{(rosterTotal ?? 0) !== 1 ? 's' : ''}
          </p>
        </div>
        <BackLink href="/dashboard/admin/human-resources/employees">Back to Employees dashboard</BackLink>
      </div>

      <nav className="flex gap-4 border-b border-gray-200 mb-4 text-sm">
        <Link href="/dashboard/admin/human-resources/supervisors" className={cn(TAP_MD, 'inline-flex items-center', view === 'roster' ? 'pb-2 border-b-2 border-blue-600 font-medium' : 'pb-2 text-gray-500')}>Roster</Link>
        <Link href="/dashboard/admin/human-resources/supervisors?view=promotions" className={cn(TAP_MD, 'inline-flex items-center', view === 'promotions' ? 'pb-2 border-b-2 border-blue-600 font-medium' : 'pb-2 text-gray-500')}>Promotions</Link>
        <Link href="/dashboard/admin/human-resources/supervisors?view=permanent_out" className={cn(TAP_MD, 'inline-flex items-center', view === 'permanent_out' ? 'pb-2 border-b-2 border-blue-600 font-medium' : 'pb-2 text-gray-500')}>
          Permanent Out
          {(permanentOutCount ?? 0) > 0 && (
            <span className="ml-1.5 inline-flex items-center rounded-full bg-slate-100 text-slate-600 text-[11px] font-semibold px-1.5 py-0.5 tabular-nums">
              {permanentOutCount}
            </span>
          )}
        </Link>
        <Link href="/dashboard/admin/human-resources/supervisors?view=allowance" className={cn(TAP_MD, 'inline-flex items-center', view === 'allowance' ? 'pb-2 border-b-2 border-blue-600 font-medium' : 'pb-2 text-gray-500')}>Allowance</Link>
      </nav>

      {view === 'permanent_out' ? (
        <PermanentOutTab page={page} q={params.q} status={params.status} sort={params.sort} />
      ) : view === 'promotions' ? (
        <PromotionsTab page={page} direction={promotionDir} from={params.from} to={params.to} q={params.q} />
      ) : view === 'allowance' ? (
        <AllowanceTab searchParams={params as Record<string, string | string[] | undefined>} />
      ) : (
      <>
      <PermanentOutBookmarkNotice
        status={params.status}
        permanentOutHref="/dashboard/admin/human-resources/supervisors?view=permanent_out"
      />
      <FilterBar
        detachments={detOptionsTyped.map(({ id, name }) => ({ id, name }))}
        initial={{ det: params.det, code: params.code, status: params.status, q: params.q }}
        excludeStatuses={EMPLOYEE_INACTIVE_STATUSES}
      />

      {/* Role kind. Support roles are assigned to detachments but are not in
          the chain of command, so they'd otherwise read as commanders. */}
      <div className="flex items-center gap-1 mb-3" role="group" aria-label="Filter by role kind">
        {([
          { key: null,           label: 'All roles',   count: rosterRowsRaw.length },
          { key: 'supervisory',  label: 'Supervisory', count: supervisoryCount },
          { key: 'support',      label: 'Support',     count: supportCount },
        ] as const).map((opt) => {
          const active = kind === opt.key
          const qs = new URLSearchParams(
            Object.entries(params).filter(([k, v]) => k !== 'kind' && k !== 'page' && typeof v === 'string') as [string, string][],
          )
          if (opt.key) qs.set('kind', opt.key)
          const href = `/dashboard/admin/human-resources/supervisors${qs.toString() ? `?${qs}` : ''}`
          return (
            <Link
              key={opt.label}
              href={href}
              aria-current={active ? 'true' : undefined}
              className={cn(TAP_MD, `inline-flex items-center text-xs font-medium px-2.5 py-1 rounded-full transition-colors ${
                active
                  ? 'bg-slate-800 text-white'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`)}
            >
              {opt.label}
              <span className="ml-1.5 tabular-nums opacity-70">{opt.count.toLocaleString()}</span>
            </Link>
          )
        })}
      </div>
      <SupervisorsToolbar
        cities={allCities}
        initial={{ city: params.city, sort }}
      />
      <SupervisorColumnToggles />

      <div className="mt-3 bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="overflow-auto overscroll-contain max-h-[calc(100dvh-220px)]">
          <table className="w-full text-sm">
            <thead className="text-[11px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="sticky top-0 z-30 bg-slate-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap">City</th>
                <th className="sticky top-0 z-30 bg-slate-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap">Detachment</th>
                <th className="sticky top-0 z-30 bg-slate-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap">Code</th>
                <th className="sticky top-0 z-30 bg-slate-50 border-b border-slate-200 text-left px-3 py-2 font-semibold">Name</th>
                <th className="sticky top-0 z-30 bg-slate-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap">Position</th>
                <th className="sticky top-0 z-30 bg-slate-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap">Status</th>
                <th className="sticky top-0 z-30 bg-slate-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap">Contact</th>
                <th data-col-group="license"   className="sticky top-0 z-30 bg-amber-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap text-amber-800">Lic. Type</th>
                <th data-col-group="license"   className="sticky top-0 z-30 bg-amber-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap text-amber-800">Lic. Expiry</th>
                <th data-col-group="screening" className="sticky top-0 z-30 bg-emerald-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap text-emerald-800">Scr. Start</th>
                <th data-col-group="screening" className="sticky top-0 z-30 bg-emerald-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap text-emerald-800">Scr. Date</th>
                <th data-col-group="screening" className="sticky top-0 z-30 bg-emerald-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap text-emerald-800">Start Date</th>
                <th data-col-group="screening" className="sticky top-0 z-30 bg-emerald-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap text-emerald-800">Promo. Order</th>
                <th data-col-group="allowance" className="sticky top-0 z-30 bg-sky-50 border-b border-slate-200 text-right px-3 py-2 font-semibold whitespace-nowrap text-sky-800">Standard</th>
                <th data-col-group="allowance" className="sticky top-0 z-30 bg-sky-50 border-b border-slate-200 text-right px-3 py-2 font-semibold whitespace-nowrap text-sky-800">Client Sub.</th>
                <th data-col-group="allowance" className="sticky top-0 z-30 bg-sky-50 border-b border-slate-200 text-right px-3 py-2 font-semibold whitespace-nowrap text-sky-800">Agency Sub.</th>
                <th data-col-group="allowance" className="sticky top-0 z-30 bg-sky-50 border-b border-slate-200 text-right px-3 py-2 font-semibold whitespace-nowrap text-sky-800">Total Actual</th>
                <th data-col-group="allowance" className="sticky top-0 z-30 bg-sky-50 border-b border-slate-200 text-right px-3 py-2 font-semibold whitespace-nowrap text-sky-800">Excess / Lacking</th>
                <th data-col-group="training"  className="sticky top-0 z-30 bg-violet-50 border-b border-slate-200 text-right px-3 py-2 font-semibold whitespace-nowrap text-violet-800">Trainings</th>
                <th className="sticky top-0 z-30 bg-slate-50 border-b border-slate-200 text-right px-3 py-2 font-semibold whitespace-nowrap w-px">Action</th>
              </tr>
            </thead>
            <tbody>
              {(() => {
                // Compute rowSpans by cluster (group of detachments sharing
                // a Detachment Commander) and by city (group of clusters
                // sharing a city).
                const clusterSpans = new Map<number, number>()
                const citySpans = new Map<number, number>()
                let i = 0
                while (i < rosterRows.length) {
                  let j = i + 1
                  while (j < rosterRows.length && rosterRows[j].cluster_key === rosterRows[i].cluster_key) j++
                  clusterSpans.set(i, j - i)
                  i = j
                }
                i = 0
                while (i < rosterRows.length) {
                  const c = clusterMap.get(rosterRows[i].cluster_key)
                  const cityVal = c?.city ?? ''
                  let j = i + 1
                  while (j < rosterRows.length && (clusterMap.get(rosterRows[j].cluster_key)?.city ?? '') === cityVal) j++
                  citySpans.set(i, j - i)
                  i = j
                }

                return rosterRows.map((r, idx) => {
                  const cluster = clusterMap.get(r.cluster_key)
                  const isClusterStart = clusterSpans.has(idx)
                  const isCityStart = citySpans.has(idx)
                  const prev = idx > 0 ? rosterRows[idx - 1] : null
                  const prevCluster = prev ? clusterMap.get(prev.cluster_key) : null
                  const sectionNow = cluster ? sectionForCluster_(cluster) : 'Visayas' as DemandSection
                  const sectionPrev = prevCluster ? sectionForCluster_(prevCluster) : null
                  const isSectionStart = sectionNow !== sectionPrev
                  const rowBorder = isClusterStart ? 'border-t-2 border-slate-200' : 'border-t border-slate-100'
                  const groupBg = isClusterStart ? '' : 'bg-slate-50/40'
                  const position = r.position ?? undefined
                  return (
                    <Fragment key={r.id}>
                    {isSectionStart && (
                      <tr>
                        <td
                          colSpan={totalColCount}
                          className="sticky top-[38px] z-20 bg-slate-100 border-y-2 border-slate-300 px-4 py-1.5 text-[11px] font-bold uppercase tracking-widest text-slate-700"
                        >
                          {SECTION_LABELS[sectionNow]}
                        </td>
                      </tr>
                    )}
                    <tr className={`${rowBorder} ${groupBg} hover:bg-blue-50/40 transition-colors [content-visibility:auto] [contain-intrinsic-size:auto_36px]`}>
                      {isCityStart && (
                        <td
                          rowSpan={citySpans.get(idx)}
                          className="px-3 py-1.5 align-middle text-slate-800 font-bold whitespace-nowrap bg-slate-50 border-r border-slate-200"
                        >
                          {cluster?.city || '—'}
                        </td>
                      )}
                      {isClusterStart && (
                        <td
                          rowSpan={clusterSpans.get(idx)}
                          className="px-3 py-1.5 align-middle bg-white border-r border-slate-100 max-w-[12rem]"
                        >
                          <div className="flex flex-col gap-0.5">
                            {(cluster?.detachmentIds ?? []).map((detId) => {
                              const det = detachmentMap.get(detId)
                              if (!det) return null
                              return (
                                <Link
                                  key={detId}
                                  href={`/dashboard/admin/clients/detachments/${detId}`}
                                  className={cn(TAP_MD, 'inline-flex items-center font-semibold text-blue-700 hover:text-blue-900 hover:underline transition-colors text-[13px] leading-tight')}
                                >
                                  {det.name}
                                </Link>
                              )
                            })}
                            {(cluster?.contactNumbers ?? []).length > 0 && (
                              <div className="mt-1 text-[11px] text-slate-500 leading-tight space-y-0.5">
                                {(cluster?.contactNumbers ?? []).map((c, i) => (
                                  <div key={i} className="flex items-center gap-1">
                                    <span aria-hidden className="text-slate-400">☎</span>
                                    <span className="tabular-nums">{c}</span>
                                    <span className="sr-only">Site contact number</span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        </td>
                      )}
                      <td className="px-3 py-1.5 font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap" translate="no">
                        {r.guard_code ?? <span className="text-slate-300">—</span>}
                      </td>
                      <td className="px-3 py-1.5 text-slate-900">
                        <Link
                          href={`/dashboard/admin/human-resources/employees/${r.employee_id}`}
                          className={cn(TAP_MD, 'inline-flex items-center font-medium text-slate-900 hover:text-blue-700 hover:underline transition-colors')}
                        >
                          {r.full_name ?? '—'}
                        </Link>
                        {r.is_non_confirming && (
                          <span className="ml-2 inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold bg-amber-100 text-amber-800 ring-1 ring-amber-200">
                            Non-Confirming
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-1.5 whitespace-nowrap">
                        {position ? (
                          <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${positionPillCls(position)}`}>
                            {position}
                          </span>
                        ) : (
                          <span className="text-slate-300 text-xs">{EMPLOYEE_TYPE_LABELS[r.employee_type]}</span>
                        )}
                      </td>
                      <td className="px-3 py-1.5 whitespace-nowrap">
                        <EmployeeStatusPill status={r.status} noticeSequence={r.awol_notice_sequence ?? undefined} />
                      </td>
                      <td className="px-3 py-1.5 text-slate-600 text-xs tabular-nums whitespace-nowrap">
                        <PhoneNumber value={r.contact_number} />
                      </td>
                      {(() => {
                        const p = profileByEmpId.get(r.employee_id)
                        const dash = <span className="text-slate-300">—</span>
                        const txt = (v: string | null | undefined) => v && v.trim() ? v : dash
                        return (
                          <>
                            <td data-col-group="license"   className="px-3 py-1.5 text-xs text-slate-700 whitespace-nowrap bg-amber-50/40">{txt(p?.license_type)}</td>
                            <td data-col-group="license"   className="px-3 py-1.5 text-xs text-slate-700 whitespace-nowrap bg-amber-50/40 tabular-nums">{txt(r.license_expiry_date)}</td>
                            <td data-col-group="screening" className="px-3 py-1.5 text-xs text-slate-700 whitespace-nowrap bg-emerald-50/40 tabular-nums">{txt(p?.screening_start_date)}</td>
                            <td data-col-group="screening" className="px-3 py-1.5 text-xs text-slate-700 whitespace-nowrap bg-emerald-50/40 tabular-nums">{txt(p?.screening_date)}</td>
                            <td data-col-group="screening" className="px-3 py-1.5 text-xs text-slate-700 whitespace-nowrap bg-emerald-50/40 tabular-nums">
                              {(() => {
                                const sd = p?.start_date
                                if (!sd || !sd.trim()) return dash
                                const t = formatTenure(sd, today)
                                return <span>{sd}{t ? <span className="text-slate-400"> · {t}</span> : null}</span>
                              })()}
                            </td>
                            <td data-col-group="screening" className="px-3 py-1.5 text-xs text-slate-700 whitespace-nowrap bg-emerald-50/40 tabular-nums">{txt(p?.promotion_order_date)}</td>
                          </>
                        )
                      })()}
                      {(() => {
                        const cluster = clusterMap.get(r.cluster_key)
                        const { anchorDetId, computed } = computeFor(cluster?.detachmentIds ?? [], r.employee_id)
                        const stored = anchorDetId ? allowanceByKey.get(`${anchorDetId}:${r.employee_id}`) : null
                        const pooledMain = computed.pool?.kind === 'main-pooled' ? computed.pool : null
                        const badgeStatus = classifyAllowanceStatus(computed.excess_lacking, standardToNumber(computed.standard))
                        const badgeTooltip = (() => {
                          if (badgeStatus === 'gray') {
                            if (computed.excess_lacking === null) return 'Allowance health: no data yet (fill Client/Agency to grade)'
                            if (computed.standard === 'Pro-Rated') return 'Allowance health: Pro-Rated row, not graded'
                            return 'Allowance health: standard not available'
                          }
                          const stdNum = standardToNumber(computed.standard)
                          const pct = computed.excess_lacking !== null && stdNum
                            ? `${Math.round(Math.abs(computed.excess_lacking) / stdNum * 100)}%`
                            : ''
                          const labels = { green: 'Healthy', yellow: 'Watch', red: 'Off-target' } as const
                          return `Allowance health: ${labels[badgeStatus]} (${pct} off standard)`
                        })()
                        return (
                          <>
                            <td data-col-group="allowance" className="px-3 py-1.5 text-xs whitespace-nowrap bg-sky-50/40 tabular-nums text-right">
                              <span className="inline-flex flex-nowrap items-center gap-1.5 justify-end">
                                <AllowanceStatusBadge status={badgeStatus} tooltip={badgeTooltip} />
                                {computed.standard !== null ? (
                                  <DerivedCell
                                    display={<span className="text-slate-900 font-semibold">{formatAllowance(computed.standard)}</span>}
                                    tooltip={pooledMain ? `Standard for the whole pool of ${cluster?.name ?? '—'}` : `Standard for ${cluster?.name ?? '—'}`}
                                  />
                                ) : <span className="text-slate-400">—</span>}
                              </span>
                            </td>
                            <td data-col-group="allowance" className="px-3 py-1.5 text-xs text-slate-700 whitespace-nowrap bg-sky-50/40 tabular-nums text-right">
                              {pooledMain
                                ? (pooledMain.actual_client !== null ? formatAllowance(String(pooledMain.actual_client)) : <span className="text-slate-400">—</span>)
                                : stored?.client_subsidized ? formatAllowance(stored.client_subsidized) : <span className="text-slate-400">—</span>}
                            </td>
                            <td data-col-group="allowance" className="px-3 py-1.5 text-xs text-slate-700 whitespace-nowrap bg-sky-50/40 tabular-nums text-right">
                              {pooledMain
                                ? (pooledMain.actual_agency !== null ? formatAllowance(String(pooledMain.actual_agency)) : <span className="text-slate-400">—</span>)
                                : stored?.agency_subsidized ? formatAllowance(stored.agency_subsidized) : <span className="text-slate-400">—</span>}
                            </td>
                            <td data-col-group="allowance" className="px-3 py-1.5 text-xs text-slate-900 font-semibold whitespace-nowrap bg-sky-50/40 tabular-nums text-right">
                              {computed.total_actual !== null ? (
                                <DerivedCell
                                  display={<span>{formatAllowance(String(computed.total_actual))}</span>}
                                  tooltip={pooledMain ? `Client + Agency (includes ${formatAllowance(String(pooledMain.included_total))} recorded on sub-detachments)` : 'Client + Agency'}
                                />
                              ) : <span className="text-slate-400">—</span>}
                            </td>
                            <td data-col-group="allowance" className={`px-3 py-1.5 text-xs whitespace-nowrap bg-sky-50/40 tabular-nums text-right font-semibold ${
                              computed.excess_lacking === null ? 'text-slate-400' :
                              computed.excess_lacking < 0 ? 'text-red-600' :
                              computed.excess_lacking > 0 ? 'text-green-600' :
                              'text-slate-700'
                            }`}>
                              {computed.excess_lacking !== null ? (
                                <DerivedCell
                                  display={<span>{formatAllowance(String(computed.excess_lacking))}</span>}
                                  tooltip="Total Actual − Standard"
                                />
                              ) : '—'}
                            </td>
                            <td data-col-group="training"  className="px-3 py-1.5 text-xs text-slate-700 whitespace-nowrap bg-violet-50/40 tabular-nums text-right">{trainingCountByEmpId.get(r.employee_id) ?? <span className="text-slate-300">0</span>}</td>
                          </>
                        )
                      })()}
                      <td className="px-3 py-1.5 text-right whitespace-nowrap">
                        <SupervisorRowActions
                          employeeId={r.employee_id}
                          supervisorName={r.full_name}
                          supervisorContact={r.contact_number}
                          cluster={(cluster?.detachmentIds ?? []).map((detId): ClusterDetachment => {
                            const det = detachmentMap.get(detId)
                            return {
                              id: detId,
                              name: det?.name ?? '—',
                              contact_number: det?.contact_number ?? null,
                              address_1: det?.address_1 ?? null,
                              address_2: det?.address_2 ?? null,
                              city: det?.city ?? null,
                              uniform_type: det?.uniform_type ?? null,
                              duty_ds_start: det?.duty_ds_start ?? null,
                            }
                          })}
                        />
                      </td>
                    </tr>
                    </Fragment>
                  )
                })
              })()}
              {rosterRows.length === 0 && (
                <tr>
                  <td colSpan={totalColCount} className="px-4 py-12 text-center text-slate-400 text-sm">
                    No supervisors match the current filters.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <p className="mt-3 text-xs text-slate-500">
        {distinctSupervisorCount.toLocaleString()} supervisor{distinctSupervisorCount !== 1 ? 's' : ''} ·{' '}
        {(rosterTotal ?? 0).toLocaleString()} detachment assignment{(rosterTotal ?? 0) !== 1 ? 's' : ''}
      </p>
      </>
      )}
    </div>
  )
}
