import Link from 'next/link'
import { unstable_rethrow } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { LinkTabs } from '@/components/ui/link-tabs'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import { TAP_MD } from '@/lib/ui/tap-target'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { loadClientRequirements } from '@/lib/client-requirements/load'
import { effectiveUniform } from '@/lib/client-requirements/resolve'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { requireAdmin } from '@/lib/auth'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { EMPLOYEE_TYPE_LABELS } from '@/lib/employees'
import type { EmployeeStatus, EmployeeType } from '@/types/master-lists'
import RoleKindFilter, { type RoleKind } from './RoleKindFilter'
import RosterFilterBar from './RosterFilterBar'
import SupervisorsToolbar, { type SupervisorsSortKey } from './SupervisorsToolbar'
import RosterTable, { type RosterAllowance, type RosterRow } from './RosterTable'
import type { ClusterDetachment } from './SupervisorRowActions'
import PromotionsTab from './PromotionsTab'
import IncompleteTab from './IncompleteTab'
import { incompleteSites, loadIncompletePeople } from './incomplete-data'
import { isIncomplete } from './incomplete'
import PermanentOutTab from './PermanentOutTab'
import PermanentOutBookmarkNotice from '../PermanentOutBookmarkNotice'
import AllowanceTab from './allowance/AllowanceTab'
import { PERMANENT_OUT_STATUS_IN_LIST, EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { excessText, formatAllowance } from '@/lib/allowance/format'
import { normalizeCity, cityRank, sectionForCluster, type DemandSection } from '@/lib/demand/city-rules'
import { positionRank, SUPPORT_POSITIONS, type Position } from '@/lib/allowance/types'
import { formatTenure } from '@/lib/tenure'
import { loadActiveTiers } from '@/lib/allowance/tiers'
import { loadSupportRates } from '@/lib/allowance/support-rates-server'
import { loadPoolScope } from '@/lib/allowance/pool-scope-loader'
import type { ScopedAllowance } from '@/lib/allowance/pool-scope'
import { dcByDetachment, rosterClusterKey } from '@/lib/allowance/roster-clusters'
import { classifyAllowanceStatus, standardToNumber } from '@/lib/allowance/status-rule'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { canEditSection } from '@/lib/admin-rbac/access'
import { parseChangeFilter } from './changes-list'

export const metadata = { title: 'Supervisors' }


const VALID_SORTS: SupervisorsSortKey[] = ['asc', 'desc']
// Region blocks of the roster, ordered top-to-bottom.
const SECTION_ORDER: DemandSection[] = ['NCR', 'Luzon', 'Visayas', 'Mindanao']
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

/** Everything the Roster tab and the heading show. Throws when any read does not come back: a partial roster would look complete. */
async function loadRoster(supabase: Awaited<ReturnType<typeof createClient>>, params: SearchParams, view: string) {
  // Detachments for the filter dropdown — terminated detachments are hidden.
  // City + area both pulled so we can populate the city filter, resolve
  // city-scoped employee filtering via detachment_id, and bucket rows
  // into Metro Manila / Luzon / Visayas sections at render time.
  // address/uniform/duty_ds_start are also pulled so the row Actions menu
  // can build the "Copy Detachment Details" clipboard string without an
  // extra round-trip per row.
  type DetInfo = {
    id: string; name: string; client_id: string | null; city: string | null; area: string | null;
    contact_number: string | null; address_1: string | null; address_2: string | null;
    uniform_type: string | null; duty_ds_start: string | null;
    parent_detachment_id: string | null; status: string | null; end_date: string | null; reliever_ratio: number | null;
  }
  // Paged + error-checked (fetchAllRows throws): the pool and the cluster grouping below must never be built from a short read (E-R2).
  const [detOptionsTyped, clientReqs] = await Promise.all([
    fetchAllRows<DetInfo>(() =>
      // The site phone is read by the server, behind requireAdmin() and the section gate of this page.
      (createAdminClient() as any)
        .from('detachments')
        .select('id, name, client_id, city, area, contact_number, address_1, address_2, uniform_type, duty_ds_start, parent_detachment_id, status, end_date, reliever_ratio')
        .neq('status', 'terminated')
        .order('name')),
    loadClientRequirements(supabase),
  ])
  const detachmentMap = new Map<string, DetInfo>()
  for (const d of detOptionsTyped) detachmentMap.set(d.id, { ...d, uniform_type: effectiveUniform(clientReqs.get(d.client_id ?? '')?.values, d.uniform_type) })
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
  // each other.
  const [
    profileRows,
    trainingRows,
    tiers,
    supportRates,
  ] = await Promise.all([
    // Paged + throws when the read errors (the table has no `id`, so the tiebreak is its key): an ignored error showed every licence and
    // screening cell as "nothing on file".
    fetchAllRows<ProfileLite & { employee_id: string }>(() => (supabase as any)
      .from('supervisor_profiles')
      .select(`employee_id, license_type, screening_start_date, screening_date, start_date, promotion_order_date`), 1000, { tiebreak: 'employee_id' }),
    // Training entries are free-form — table shows a count badge. Paged (1,000-row cap, h18): an unpaged read under-counted past 1,000
    // entries; a failed page throws rather than showing short counts.
    fetchAllRows<{ employee_id: string }>(() => (supabase as any)
      .from('employee_training_entries')
      .select('employee_id')),
    // Active allowance tiers for today.
    loadActiveTiers(today),
    // House rates for support roles (Safety Marshal / CCTV).
    loadSupportRates(),
  ])
  const profileByEmpId = new Map<string, ProfileLite>()
  for (const p of profileRows) {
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
  const kind: RoleKind | null = rosterFilters.kind === 'support' || rosterFilters.kind === 'supervisory' ? rosterFilters.kind : null
  const rosterRowsFiltered = kind === null
    ? rosterRowsRaw
    : rosterRowsRaw.filter((r) => (kind === 'support' ? isSupportRow(r.position) : !isSupportRow(r.position)))
  // The heading counts what the table shows: only the assignments behind a row the role filter left. An assignment whose detachment is not in
  // the list (terminated) has no row.
  const shownRowIds = new Set(rosterRowsFiltered.map((r) => r.id))
  const shownAssignments = _rawAssignments.filter((a) => {
    const det = detachmentMap.get(a.detachment_id)
    return !!det && shownRowIds.has(`${a.employee_id}-${clusterKeyForDet(det)}`)
  })
  const rosterTotal = shownAssignments.length
  const distinctSupervisorCount = new Set(shownAssignments.map((a) => a.employee_id)).size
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

  // Everything a row shows, as plain data for the client table.
  const text = (v: string | null | undefined): string | null => (v && v.trim() ? v : null)
  const rows = rosterRows.map((r): RosterRow => {
    const cluster = clusterMap.get(r.cluster_key)
    const detachments = (cluster?.detachmentIds ?? []).map((detId): ClusterDetachment => {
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
    })
    const p = profileByEmpId.get(r.employee_id)
    const startDate = text(p?.start_date)

    const { anchorDetId, computed } = computeFor(cluster?.detachmentIds ?? [], r.employee_id)
    const stored = anchorDetId ? allowanceByKey.get(`${anchorDetId}:${r.employee_id}`) : null
    const pooledMain = computed.pool?.kind === 'main-pooled' ? computed.pool : null
    const badgeStatus = classifyAllowanceStatus(computed.excess_lacking, standardToNumber(computed.standard))
    const health = ((): RosterAllowance['health'] => {
      if (badgeStatus === 'gray') {
        if (computed.standard === 'Pro-Rated') return { tone: null, label: 'Not graded', title: 'Allowance health: Pro-Rated row, not graded' }
        if (standardToNumber(computed.standard) !== null && computed.excess_lacking === null) return { tone: null, label: 'No data', title: 'Allowance health: no data yet (fill Client/Agency to grade)' }
        return { tone: null, label: 'Not graded', title: 'Allowance health: standard not available' }
      }
      const stdNum = standardToNumber(computed.standard)
      const pct = computed.excess_lacking !== null && stdNum
        ? `${Math.round(Math.abs(computed.excess_lacking) / stdNum * 100)}%`
        : ''
      const labels = { green: 'Healthy', yellow: 'Watch', red: 'Off-target' } as const
      const tones = { green: 'success', yellow: 'warning', red: 'danger' } as const
      return {
        tone: tones[badgeStatus],
        label: badgeStatus === 'green' ? labels.green : `${labels[badgeStatus]} ${pct}`,
        title: `Allowance health: ${labels[badgeStatus]} (${pct} off standard)`,
      }
    })()
    const excess = computed.excess_lacking
    const allowance: RosterAllowance = {
      standard: computed.standard !== null ? formatAllowance(computed.standard) : null,
      client: pooledMain
        ? (pooledMain.actual_client !== null ? formatAllowance(String(pooledMain.actual_client)) : null)
        : stored?.client_subsidized ? formatAllowance(stored.client_subsidized) : null,
      agency: pooledMain
        ? (pooledMain.actual_agency !== null ? formatAllowance(String(pooledMain.actual_agency)) : null)
        : stored?.agency_subsidized ? formatAllowance(stored.agency_subsidized) : null,
      total: computed.total_actual !== null ? formatAllowance(String(computed.total_actual)) : null,
      excess: excess === null ? null : {
        sign: excess < 0 ? -1 : excess > 0 ? 1 : 0,
        text: excess === 0 ? formatAllowance(String(excess)) : excessText(excess),
      },
      health,
      standardNote: pooledMain ? `Standard for the whole pool of ${cluster?.name ?? '—'}` : null,
      totalNote: pooledMain ? `Client + Agency (includes ${formatAllowance(String(pooledMain.included_total))} recorded on sub-detachments)` : null,
    }

    return {
      id: r.id,
      employeeId: r.employee_id,
      name: r.full_name,
      code: r.guard_code,
      typeLabel: EMPLOYEE_TYPE_LABELS[r.employee_type],
      status: r.status,
      noticeNumber: r.awol_notice_sequence ?? null,
      nonConfirming: r.is_non_confirming,
      contact: r.contact_number,
      position: r.position,
      support: isSupportRow(r.position),
      section: cluster ? sectionForCluster_(cluster) : 'Visayas',
      city: cluster?.city ?? '',
      clusterKey: r.cluster_key,
      detachments,
      siteContacts: cluster?.contactNumbers ?? [],
      licenseType: text(p?.license_type),
      licenseExpiry: text(r.license_expiry_date),
      screeningStart: text(p?.screening_start_date),
      screeningDate: text(p?.screening_date),
      startDate,
      tenure: startDate ? formatTenure(startDate, today) : null,
      promotionOrder: text(p?.promotion_order_date),
      trainings: trainingCountByEmpId.get(r.employee_id) ?? 0,
      allowance,
    }
  })

  return {
    sites: incompleteSites(loadedPools.supervisorRows, (id) => detachmentMap.get(id)?.name),
    supervisorSince: new Map(profileRows.map((p) => [p.employee_id, text(p.start_date)])),
    detachments: detOptionsTyped.map(({ id, name }) => ({ id, name })),
    cities: allCities,
    supervisorCount: distinctSupervisorCount,
    assignmentCount: rosterTotal,
    allRoleCount: rosterRowsRaw.length,
    supervisoryCount,
    supportCount,
    sort,
    kind,
    rows,
  }
}

export default async function SupervisorsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>
}) {
  await requireAdmin()
  const canEdit = canEditSection(await requireAdminSection('human-resources'), 'human-resources')
  const params = await searchParams
  const supabase = await createClient()

  // Tab switch: Roster (default) and the tabs below; the roster JSX renders only on the Roster tab.
  const view =
    params.view === 'promotions' ? 'promotions'
    : params.view === 'permanent_out' ? 'permanent_out'
    : params.view === 'allowance' ? 'allowance'
    : params.view === 'incomplete' ? 'incomplete'
    : 'roster'
  const changeKind = parseChangeFilter(params.dir)
  const page = Number(params.page) || 1

  // The roster also feeds the heading on every tab, so a load problem is caught here: only the Roster tab shows it.
  const [roster, permanentOut] = await Promise.all([
    loadRoster(supabase, params, view).catch((e: unknown) => {
      unstable_rethrow(e)
      console.error('[supervisors] could not read the roster', { error: e })
      return null
    }),
    // Count for the Permanent Out tab badge (cheap head count).
    (supabase as any)
      .from('employees')
      .select('id', { count: 'exact', head: true })
      .in('employee_type', ['supervisor', 'sa'])
      .in('status', [...EMPLOYEE_INACTIVE_STATUSES]),
  ])
  if (permanentOut.error) console.error('[supervisors] could not count the permanent-out records', { error: permanentOut.error })
  const permanentOutCount: number = permanentOut.error ? 0 : (permanentOut.count ?? 0)
  // Read on every tab: the tab's own label carries the number.
  const people = roster
    ? await loadIncompletePeople(supabase, roster.sites, roster.supervisorSince, view === 'incomplete', getRequestTodayPHT()).catch((e: unknown) => {
      unstable_rethrow(e)
      console.error('[supervisors] could not read the incomplete records', { error: e })
      return null
    })
    : null
  const incompleteCount = people?.filter(isIncomplete).length ?? 0

  return (
    // Phones: bottom padding lets the last card scroll clear of the floating QuickCreateFab (as the Deployment statistics pages).
    <div className="p-4 pb-[calc(max(1rem,env(safe-area-inset-bottom))+4.5rem)] md:p-6">
      <PageHeading
        className="mb-4"
        title="Supervisors"
        caption={roster
          ? `${roster.supervisorCount.toLocaleString()} supervisor${roster.supervisorCount !== 1 ? 's' : ''} · ${roster.assignmentCount.toLocaleString()} assignment${roster.assignmentCount !== 1 ? 's' : ''}`
          : undefined}
        secondary={
          <Button asChild variant="outline" className={TAP_MD}>
            {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
            <Link href="/dashboard/admin/human-resources/employees">Back to Employees dashboard</Link>
          </Button>
        }
      />

      <LinkTabs
        className="mb-4"
        label="Supervisors views"
        current={view}
        items={[
          { id: 'roster', label: 'Roster', href: '/dashboard/admin/human-resources/supervisors' },
          { id: 'incomplete', label: incompleteCount > 0 ? `Incomplete info (${incompleteCount})` : 'Incomplete info', href: '/dashboard/admin/human-resources/supervisors?view=incomplete' },
          { id: 'promotions', label: 'Promotions and changes', href: '/dashboard/admin/human-resources/supervisors?view=promotions' },
          { id: 'permanent_out', label: permanentOutCount > 0 ? `Permanent Out (${permanentOutCount})` : 'Permanent Out', href: '/dashboard/admin/human-resources/supervisors?view=permanent_out' },
          { id: 'allowance', label: 'Allowance', href: '/dashboard/admin/human-resources/supervisors?view=allowance' },
        ]}
      />

      {view === 'incomplete' ? (
        <IncompleteTab people={people} canEdit={canEdit} />
      ) : view === 'permanent_out' ? (
        <PermanentOutTab page={page} q={params.q} status={params.status} sort={params.sort} />
      ) : view === 'promotions' ? (
        <PromotionsTab page={page} kind={changeKind} from={params.from} to={params.to} q={params.q} canEdit={canEdit} />
      ) : view === 'allowance' ? (
        <AllowanceTab searchParams={params as Record<string, string | string[] | undefined>} />
      ) : !roster ? (
        <LoadFailedAlert what="the supervisors roster" />
      ) : (
      <>
      <PermanentOutBookmarkNotice
        status={params.status}
        permanentOutHref="/dashboard/admin/human-resources/supervisors?view=permanent_out"
      />
      <RosterFilterBar
        detachments={roster.detachments}
        initial={{ det: params.det, code: params.code, status: params.status, q: params.q }}
        excludeStatuses={EMPLOYEE_INACTIVE_STATUSES}
      />

      <RoleKindFilter
        kind={roster.kind}
        counts={{ all: roster.allRoleCount, supervisory: roster.supervisoryCount, support: roster.supportCount }}
      />
      <SupervisorsToolbar
        cities={roster.cities}
        initial={{ city: params.city, sort: roster.sort }}
      />

      <div className="mt-3">
        <RosterTable
          rows={roster.rows}
          hasFilters={!!(params.det || params.code || params.status || params.q || params.city || roster.kind)}
        />
      </div>
      </>
      )}
    </div>
  )
}
