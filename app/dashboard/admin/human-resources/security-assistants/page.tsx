import Link from 'next/link'
import { unstable_rethrow } from 'next/navigation'
import { Button } from '@/components/ui/button'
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
import RosterFilterBar from '../supervisors/RosterFilterBar'
import SupervisorsToolbar, { type SupervisorsSortKey } from '../supervisors/SupervisorsToolbar'
import type { ClusterDetachment } from '../supervisors/SupervisorRowActions'
import SaRosterTable, { type SaRosterRow } from './SaRosterTable'
import PermanentOutBookmarkNotice from '../PermanentOutBookmarkNotice'
import { formatAllowance } from '@/lib/allowance/format'
import { normalizeCity, cityRank, type DemandSection } from '@/lib/demand/city-rules'
import { PERMANENT_OUT_STATUS_IN_LIST, EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'

export const metadata = { title: 'Security Assistants' }


const VALID_SORTS: SupervisorsSortKey[] = ['asc', 'desc']
const SECTION_ORDER: DemandSection[] = ['NCR', 'Luzon', 'Visayas', 'Mindanao']

interface SearchParams {
  status?: EmployeeStatus
  det?: string
  city?: string
  code?: string
  q?: string
  sort?: string
}

interface ProfileLite {
  license_type: string | null
  screening_start_date: string | null
  screening_date: string | null
  promotion_order_date: string | null
}

/** Everything the roster and the heading show. Throws when any read does not come back: a partial roster would look complete. */
async function loadSaRoster(supabase: Awaited<ReturnType<typeof createClient>>, params: SearchParams) {
  // Detachments: filter dropdown options + per-cluster contact-number lookup.
  // Address/uniform/duty_ds_start are also pulled so the row Actions menu can
  // build the "Copy Detachment Details" clipboard string without an extra
  // round-trip per row.
  type DetInfo = {
    id: string; name: string; client_id: string | null; city: string | null; area: string | null;
    contact_number: string | null; address_1: string | null; address_2: string | null;
    uniform_type: string | null; duty_ds_start: string | null;
  }
  // Every read is paged (PostgREST's 1,000-row cap, h18; fetchAllRows adds the unique id / PK tiebreak, h17) and a failed page THROWS:
  // a failed read shows the load-failed panel, never a roster built from a short pool (#3185).
  const [detOptions, profileRows, trainingRows, allowanceRows, clientReqs] = await Promise.all([
    // The site phone is read by the server, behind requireAdmin() and the section gate of this page.
    fetchAllRows<DetInfo>(() => createAdminClient()
      .from('detachments')
      .select('id, name, client_id, city, area, contact_number, address_1, address_2, uniform_type, duty_ds_start')
      .neq('status', 'terminated')
      .order('name')),
    // SAs share the supervisor_profiles table — same fields apply (license,
    // screening).
    fetchAllRows<ProfileLite & { employee_id: string }>(() => (supabase as any)
      .from('supervisor_profiles')
      .select(`
        employee_id, license_type,
        screening_start_date, screening_date, promotion_order_date
      `), 1000, { tiebreak: 'employee_id' }),
    // Training entries are free-form — table column shows the count.
    fetchAllRows<{ employee_id: string }>(() => (supabase as any)
      .from('employee_training_entries')
      .select('employee_id')),
    // SA allowances: Client Subsidized + Agency Subsidized only (no DAR tiers). A pair can hold several effective-dated rows:
    // oldest first, so the map below ends on the LATEST one.
    fetchAllRows<{ detachment_id: string; employee_id: string; client_subsidized: string | null; agency_subsidized: string | null }>(() => (supabase as any)
      .from('detachment_supervisor_allowance')
      .select('detachment_id, employee_id, client_subsidized, agency_subsidized, effective_from')
      .order('effective_from', { ascending: true })
      // same start: the later-updated row wins, then the greater id (the paging tiebreak): as lib/allowance/pool-scope-loader.ts
      .order('updated_at', { ascending: true, nullsFirst: true })),
    loadClientRequirements(supabase),
  ])
  const detOptionsTyped = detOptions
  const detachmentMap = new Map<string, DetInfo>()
  for (const d of detOptionsTyped) detachmentMap.set(d.id, { ...d, uniform_type: effectiveUniform(clientReqs.get(d.client_id ?? '')?.values, d.uniform_type) })

  const profileByEmpId = new Map<string, ProfileLite>()
  for (const p of profileRows) {
    profileByEmpId.set(p.employee_id, p)
  }
  const trainingCountByEmpId = new Map<string, number>()
  for (const r of trainingRows) {
    trainingCountByEmpId.set(r.employee_id, (trainingCountByEmpId.get(r.employee_id) ?? 0) + 1)
  }

  const allowanceByKey = new Map<string, { client_subsidized: string | null; agency_subsidized: string | null }>()
  for (const a of allowanceRows) {
    allowanceByKey.set(`${a.detachment_id}:${a.employee_id}`, { client_subsidized: a.client_subsidized, agency_subsidized: a.agency_subsidized })
  }

  const allCities = Array.from(
    new Set(
      detOptionsTyped
        .map((d) => normalizeCity(d.city))
        .filter((c): c is string => !!c),
    ),
  ).sort((a, b) => {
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

  const sort: SupervisorsSortKey = (VALID_SORTS as string[]).includes(params.sort ?? '')
    ? (params.sort as SupervisorsSortKey)
    : 'asc'

  const detIdsForCity = params.city
    ? detOptionsTyped.filter((d) => normalizeCity(d.city) === params.city).map((d) => d.id)
    : null

  // Only Security Assistants — the inverse filter from the supervisors page.
  // Fresh builder per call — see the supervisors page for the full note on
  // why the city filter must be chunked (206 detachments in the biggest
  // bucket) and the unfiltered read paged (1000-row response cap).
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
      .eq('position', 'Security Assistant')
      .not('employees.status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
    if (params.status) q = q.eq('employees.status', params.status)
    if (params.det)    q = q.eq('detachment_id', params.det)
    if (params.code)   q = q.ilike('employees.guard_code', `%${params.code}%`)
    if (params.q)      q = q.ilike('employees.full_name', `%${params.q}%`)
    return q
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const assignments: any[] = await (detIdsForCity === null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ? fetchAllRows<any>(() => assignmentsQuery())
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    : selectAllInChunks<any>(detIdsForCity, (chunk) => assignmentsQuery().in('detachment_id', chunk))
  )
  // Preserve session RLS on assignments, then read protected contact details
  // only for the employees that passed that query and the HR gates above.
  const contactByEmployee = await loadEmployeePii(
    assignments.map((a) => a.employee_id),
    ['contact_number'],
    'requireAdmin + requireAdminSection(human-resources)',
  )

  type SaRow = {
    id: string
    employee_id: string
    full_name: string | null
    guard_code: string | null
    employee_type: EmployeeType
    status: EmployeeStatus
    is_non_confirming: boolean
    contact_number: string | null
    license_expiry_date: string | null
    awol_notice_sequence?: number | null
    cluster_key: string
    sub_section: DemandSection
    sub_city: string
    sub_city_det_ids: string[]
    sub_city_contact_numbers: string[]
    position: string | null
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const _rawAssignments = (assignments ?? []) as any[]
  let placedAssignments = 0
  type SaMeta = Pick<SaRow,
    'employee_id' | 'full_name' | 'guard_code' | 'employee_type' |
    'status' | 'is_non_confirming' | 'contact_number' | 'license_expiry_date' | 'position' | 'awol_notice_sequence'>
  const employeeMeta = new Map<string, SaMeta>()
  const empBuckets = new Map<string, Map<DemandSection, Map<string, DetInfo[]>>>()
  for (const a of _rawAssignments) {
    const det = detachmentMap.get(a.detachment_id)
    if (!det) continue
    // An area outside the four (or none) falls back to Luzon, exactly like the Supervisors page: dropping the row left the header count above the rows shown.
    const section: DemandSection = (det.area === 'NCR' || det.area === 'Luzon' || det.area === 'Visayas' || det.area === 'Mindanao') ? det.area : 'Luzon'
    placedAssignments++
    const city = normalizeCity(det.city) || '—'
    if (!employeeMeta.has(a.employee_id)) {
      employeeMeta.set(a.employee_id, {
        employee_id: a.employee_id,
        full_name: a.employees?.full_name ?? null,
        guard_code: a.employees?.guard_code ?? null,
        employee_type: a.employees?.employee_type,
        status: a.employees?.status,
        is_non_confirming: a.employees?.is_non_confirming ?? false,
        contact_number: contactByEmployee.get(a.employee_id)?.contact_number ?? null,
        license_expiry_date: a.employees?.license_expiry_date ?? null,
        awol_notice_sequence: a.employees?.awol_notice_sequence ?? null,
        position: a.position,
      })
    }
    const bySection = empBuckets.get(a.employee_id) ?? new Map<DemandSection, Map<string, DetInfo[]>>()
    const byCity = bySection.get(section) ?? new Map<string, DetInfo[]>()
    const dets = byCity.get(city) ?? []
    dets.push(det)
    byCity.set(city, dets)
    bySection.set(section, byCity)
    empBuckets.set(a.employee_id, bySection)
  }

  // The header counts what the table shows: an assignment whose detachment is not in the list (terminated) is not placed.
  const distinctSaCount = employeeMeta.size
  const rosterTotal = placedAssignments
  const rosterRowsRaw: SaRow[] = []
  // Per (employee, section) → all detachments the SA covers in that section.
  // Passed to the row actions menu so Print Promotion Order can include every
  // site in the block (and Copy joins them with " · ").
  const blockDetachments = new Map<string, DetInfo[]>()
  const anchorCityByEmpSection = new Map<string, string>()
  for (const [employeeId, bySection] of empBuckets) {
    const meta = employeeMeta.get(employeeId)
    if (!meta) continue
    const sortedSections = Array.from(bySection.entries())
      .sort(([sa], [sb]) => SECTION_ORDER.indexOf(sa) - SECTION_ORDER.indexOf(sb))
    for (const [section, byCity] of sortedSections) {
      const cityEntries = Array.from(byCity.entries())
        .map(([city, dets]) => {
          const sorted = [...dets].sort((a, b) => a.name.localeCompare(b.name))
          return {
            city,
            detIds: sorted.map((d) => d.id),
            contactNumbers: Array.from(new Set(
              sorted.map((d) => d.contact_number).filter((c): c is string => !!c),
            )),
            dets: sorted,
          }
        })
        .sort((a, b) => {
          const ra = cityRank(section, a.city)
          const rb = cityRank(section, b.city)
          if (ra !== rb) return ra - rb
          return a.city.localeCompare(b.city)
        })
      anchorCityByEmpSection.set(`${employeeId}|${section}`, cityEntries[0]?.city ?? '')
      const blockKey = `${employeeId}:${section}`
      blockDetachments.set(blockKey, cityEntries.flatMap((c) => c.dets))
      for (const cg of cityEntries) {
        rosterRowsRaw.push({
          id: `${employeeId}-${section}-${cg.city}`,
          ...meta,
          cluster_key: blockKey,
          sub_section: section,
          sub_city: cg.city,
          sub_city_det_ids: cg.detIds,
          sub_city_contact_numbers: cg.contactNumbers,
        })
      }
    }
  }

  const dir = sort === 'asc' ? 1 : -1
  const rosterRows = [...rosterRowsRaw].sort((a, b) => {
    const sa = SECTION_ORDER.indexOf(a.sub_section)
    const sb = SECTION_ORDER.indexOf(b.sub_section)
    if (sa !== sb) return dir * (sa - sb)
    const aAnchor = anchorCityByEmpSection.get(`${a.employee_id}|${a.sub_section}`) ?? ''
    const bAnchor = anchorCityByEmpSection.get(`${b.employee_id}|${b.sub_section}`) ?? ''
    const ara = cityRank(a.sub_section, aAnchor)
    const arb = cityRank(b.sub_section, bAnchor)
    if (ara !== arb) return dir * (ara - arb)
    if (aAnchor !== bAnchor) return dir * aAnchor.localeCompare(bAnchor)
    if (a.employee_id !== b.employee_id) return a.employee_id.localeCompare(b.employee_id)
    const cra = cityRank(a.sub_section, a.sub_city)
    const crb = cityRank(b.sub_section, b.sub_city)
    if (cra !== crb) return cra - crb
    return a.sub_city.localeCompare(b.sub_city)
  })

  // Everything a row shows, as plain data for the client table: one row per person per region, one line per city (the sort above
  // keeps a person's city lines together, in city order).
  const text = (v: string | null | undefined): string | null => (v && v.trim() ? v : null)
  const rows: SaRosterRow[] = []
  for (const r of rosterRows) {
    const cityLine: SaRosterRow['cities'][number] = {
      city: r.sub_city,
      detachments: r.sub_city_det_ids.flatMap((detId): ClusterDetachment[] => {
        const det = detachmentMap.get(detId)
        return det ? [{
          id: det.id,
          name: det.name,
          contact_number: det.contact_number,
          address_1: det.address_1,
          address_2: det.address_2,
          city: det.city,
          uniform_type: det.uniform_type,
          duty_ds_start: det.duty_ds_start,
        }] : []
      }),
      siteContacts: r.sub_city_contact_numbers,
    }
    const last = rows.at(-1)
    if (last?.id === r.cluster_key) {
      last.cities.push(cityLine)
      continue
    }
    const profile = profileByEmpId.get(r.employee_id)
    const primaryDet = blockDetachments.get(r.cluster_key)?.[0]
    const stored = primaryDet ? allowanceByKey.get(`${primaryDet.id}:${r.employee_id}`) : undefined
    const client = stored?.client_subsidized ?? null
    const agency = stored?.agency_subsidized ?? null
    const clientNum = client ? parseFloat(client.replace(/[^\d.-]/g, '')) : NaN
    const agencyNum = agency ? parseFloat(agency.replace(/[^\d.-]/g, '')) : NaN
    const total = Number.isFinite(clientNum) && Number.isFinite(agencyNum) ? clientNum + agencyNum : null
    rows.push({
      id: r.cluster_key,
      employeeId: r.employee_id,
      name: r.full_name,
      code: r.guard_code,
      status: r.status,
      noticeNumber: r.awol_notice_sequence ?? null,
      nonConfirming: r.is_non_confirming,
      contact: r.contact_number,
      position: r.position ?? EMPLOYEE_TYPE_LABELS[r.employee_type],
      section: r.sub_section,
      cities: [cityLine],
      licenseType: text(profile?.license_type),
      licenseExpiry: text(r.license_expiry_date),
      screeningStart: text(profile?.screening_start_date),
      screeningDate: text(profile?.screening_date),
      promotionOrder: text(profile?.promotion_order_date),
      trainings: trainingCountByEmpId.get(r.employee_id) ?? 0,
      allowance: {
        client: client ? formatAllowance(client) : null,
        agency: agency ? formatAllowance(agency) : null,
        total: total !== null ? formatAllowance(String(total)) : null,
      },
    })
  }

  return {
    detachments: detOptionsTyped.map(({ id, name }) => ({ id, name })),
    cities: allCities,
    saCount: distinctSaCount,
    assignmentCount: rosterTotal,
    sort,
    rows,
  }
}

export default async function SecurityAssistantsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>
}) {
  await requireAdmin()
  await requireAdminSection('human-resources')
  const params = await searchParams
  const supabase = await createClient()

  const roster = await loadSaRoster(supabase, params).catch((e: unknown) => {
    unstable_rethrow(e)
    console.error('[security-assistants] could not read the roster', { error: e })
    return null
  })

  return (
    // Phones: bottom padding lets the last card scroll clear of the floating QuickCreateFab (as the Deployment statistics pages).
    <div className="p-4 pb-[calc(max(1rem,env(safe-area-inset-bottom))+4.5rem)] md:p-6">
      <PageHeading
        className="mb-4"
        title="Security Assistants"
        caption={roster
          ? `${roster.saCount.toLocaleString()} security assistant${roster.saCount !== 1 ? 's' : ''} · ${roster.assignmentCount.toLocaleString()} assignment${roster.assignmentCount !== 1 ? 's' : ''}`
          : undefined}
        secondary={
          <Button asChild variant="outline" className={TAP_MD}>
            {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
            <Link href="/dashboard/admin/human-resources/employees">Back to Employees dashboard</Link>
          </Button>
        }
      />

      {!roster ? (
        <LoadFailedAlert what="the security assistants roster" />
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
          <SupervisorsToolbar
            cities={roster.cities}
            initial={{ city: params.city, sort: roster.sort }}
          />

          <div className="mt-3">
            <SaRosterTable
              rows={roster.rows}
              hasFilters={!!(params.det || params.code || params.status || params.q || params.city)}
            />
          </div>
        </>
      )}
    </div>
  )
}
