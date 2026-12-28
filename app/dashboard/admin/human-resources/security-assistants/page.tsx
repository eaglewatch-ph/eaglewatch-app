import { Fragment } from 'react'
import Link from 'next/link'
import { BackLink } from '@/components/nav/BackLink'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { createClient } from '@/lib/supabase/server'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { loadFailedText } from '@/lib/ui/failure-text'
import { requireAdmin } from '@/lib/auth'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { EMPLOYEE_TYPE_LABELS } from '@/lib/employees'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import type { EmployeeStatus, EmployeeType } from '@/types/master-lists'
import RosterFilterBar from '../supervisors/RosterFilterBar'
import SupervisorsToolbar, { type SupervisorsSortKey } from '../supervisors/SupervisorsToolbar'
import SupervisorColumnToggles from '../supervisors/SupervisorColumnToggles'
import { PhoneNumber } from '@/components/PhoneNumber'
import SaRowActions, { type BlockDetachment } from './SaRowActions'
import PermanentOutBookmarkNotice from '../PermanentOutBookmarkNotice'
import { formatAllowance } from '@/lib/allowance/format'
import { normalizeCity, cityRank, type DemandSection } from '@/lib/demand/city-rules'
import { PERMANENT_OUT_STATUS_IN_LIST, EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'

export const metadata = { title: 'Security Assistants' }


const VALID_SORTS: SupervisorsSortKey[] = ['asc', 'desc']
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
}

interface ProfileLite {
  license_type: string | null
  screening_start_date: string | null
  screening_date: string | null
  promotion_order_date: string | null
}

function SaLoadFailed() {
  return (
    <div className="p-6">
      <h1 className="text-2xl font-bold text-foreground">Security Assistants</h1>
      <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
        {loadFailedText('the Security Assistants')}
      </div>
    </div>
  )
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

  // Detachments: filter dropdown options + per-cluster contact-number lookup.
  // Address/uniform/duty_ds_start are also pulled so the row Actions menu can
  // build the "Copy Detachment Details" clipboard string without an extra
  // round-trip per row.
  type DetInfo = {
    id: string; name: string; city: string | null; area: string | null;
    contact_number: string | null; address_1: string | null; address_2: string | null;
    uniform_type: string | null; duty_ds_start: string | null;
  }
  // Every read is paged (PostgREST's 1,000-row cap, h18; fetchAllRows adds the unique id / PK tiebreak, h17) and a failed page THROWS:
  // a failed read shows the load-failed panel, never a roster built from a short pool (#3185).
  const loaded = await Promise.all([
    fetchAllRows<DetInfo>(() => supabase
      .from('detachments')
      .select('id, name, city, area, contact_number, address_1, address_2, uniform_type, duty_ds_start')
      .neq('status', 'terminated')
      .order('name')),
    // SAs share the supervisor_profiles table — same fields apply (license,
    // screening). Fetched always so the column toggles
    // (controlled client-side via CSS) can run with no server round-trip.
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
  ]).catch((e: unknown) => {
    console.error('[security-assistants] could not read the roster inputs', { error: e })
    return null
  })
  if (!loaded) return <SaLoadFailed />
  const [detOptions, profileRows, trainingRows, allowanceRows] = loaded
  const detOptionsTyped = detOptions
  const detachmentMap = new Map<string, DetInfo>()
  for (const d of detOptionsTyped) detachmentMap.set(d.id, d)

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
  const assignments: any[] | null = await (detIdsForCity === null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ? fetchAllRows<any>(() => assignmentsQuery())
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    : selectAllInChunks<any>(detIdsForCity, (chunk) => assignmentsQuery().in('detachment_id', chunk))
  ).catch((e: unknown) => {
    console.error('[security-assistants] could not read the assignments', { error: e })
    return null
  })
  if (!assignments) return <SaLoadFailed />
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

  const positionPillCls = (_p: string | undefined): string =>
    'bg-emerald-100 text-emerald-800 ring-1 ring-emerald-300'

  // Base columns (8) + extra column groups (9) — all rendered always;
  // SupervisorColumnToggles hides groups client-side via CSS.
  // License (2) + Screening (3) + Allowance (3) + Training count (1) = 9.
  const totalColCount = 17

  return (
    <div className="p-6">
      <div className="flex items-start justify-between mb-4 gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Security Assistants</h1>
          <p className="text-sm text-slate-500 mt-0.5">
            {distinctSaCount.toLocaleString()} security assistant{distinctSaCount !== 1 ? 's' : ''}
            {' · '}
            {(rosterTotal ?? 0).toLocaleString()} assignment{(rosterTotal ?? 0) !== 1 ? 's' : ''}
          </p>
        </div>
        <BackLink href="/dashboard/admin/human-resources/employees">Back to Employees dashboard</BackLink>
      </div>

      <PermanentOutBookmarkNotice
        status={params.status}
        permanentOutHref="/dashboard/admin/human-resources/supervisors?view=permanent_out"
      />
      <RosterFilterBar
        detachments={detOptionsTyped.map(({ id, name }) => ({ id, name }))}
        initial={{ det: params.det, code: params.code, status: params.status, q: params.q }}
        excludeStatuses={EMPLOYEE_INACTIVE_STATUSES}
      />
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
                <th data-col-group="screening" className="sticky top-0 z-30 bg-emerald-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap text-emerald-800">Promo. Order</th>
                <th data-col-group="allowance" className="sticky top-0 z-30 bg-sky-50 border-b border-slate-200 text-right px-3 py-2 font-semibold whitespace-nowrap text-sky-800">Client Sub.</th>
                <th data-col-group="allowance" className="sticky top-0 z-30 bg-sky-50 border-b border-slate-200 text-right px-3 py-2 font-semibold whitespace-nowrap text-sky-800">Agency Sub.</th>
                <th data-col-group="allowance" className="sticky top-0 z-30 bg-sky-50 border-b border-slate-200 text-right px-3 py-2 font-semibold whitespace-nowrap text-sky-800">Total Actual</th>
                <th data-col-group="training"  className="sticky top-0 z-30 bg-violet-50 border-b border-slate-200 text-right px-3 py-2 font-semibold whitespace-nowrap text-violet-800">Trainings</th>
                <th className="sticky top-0 z-30 bg-slate-50 border-b border-slate-200 text-right px-3 py-2 font-semibold whitespace-nowrap w-px">Action</th>
              </tr>
            </thead>
            <tbody>
              {(() => {
                const clusterSpans = new Map<number, number>()
                const sameBlock = (i: number, j: number) =>
                  rosterRows[i].cluster_key === rosterRows[j].cluster_key &&
                  rosterRows[i].sub_section === rosterRows[j].sub_section
                let i = 0
                while (i < rosterRows.length) {
                  let j = i + 1
                  while (j < rosterRows.length && sameBlock(i, j)) j++
                  clusterSpans.set(i, j - i)
                  i = j
                }

                return rosterRows.map((r, idx) => {
                  const isClusterStart = clusterSpans.has(idx)
                  const prev = idx > 0 ? rosterRows[idx - 1] : null
                  const sectionNow = r.sub_section
                  const sectionPrev = prev ? prev.sub_section : null
                  const isSectionStart = sectionNow !== sectionPrev
                  const rowBorder = isClusterStart ? 'border-t-2 border-slate-200' : 'border-t border-slate-100'
                  const groupBg = isClusterStart ? '' : 'bg-slate-50/40'
                  const position = r.position ?? undefined
                  const rowSpan = clusterSpans.get(idx)
                  const profile = profileByEmpId.get(r.employee_id)
                  const block = (blockDetachments.get(r.cluster_key) ?? []).map((d): BlockDetachment => ({
                    id: d.id,
                    name: d.name,
                    contact_number: d.contact_number,
                    address_1: d.address_1,
                    address_2: d.address_2,
                    city: d.city,
                    uniform_type: d.uniform_type,
                    duty_ds_start: d.duty_ds_start,
                  }))
                  const dash = <span className="text-slate-300">—</span>
                  const txt = (v: string | null | undefined) => v && v.trim() ? v : dash
                  return (
                    <Fragment key={r.id}>
                    {isSectionStart && (
                      <tr>
                        <td
                          colSpan={totalColCount}
                          className="sticky top-[38px] z-20 bg-slate-100 border-y-2 border-slate-300 px-3 py-1.5 text-[11px] font-bold uppercase tracking-widest text-slate-700"
                        >
                          {SECTION_LABELS[sectionNow]}
                        </td>
                      </tr>
                    )}
                    <tr className={`${rowBorder} ${groupBg} hover:bg-blue-50/40 transition-colors`}>
                      <td className="px-3 py-1.5 align-middle text-slate-800 font-bold whitespace-nowrap bg-slate-50 border-r border-slate-200">
                        {r.sub_city || '—'}
                      </td>
                      <td className="px-3 py-1.5 align-middle bg-white border-r border-slate-100 max-w-[12rem]">
                        <div className="flex flex-col gap-0.5">
                          {r.sub_city_det_ids.map((detId) => {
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
                          {r.sub_city_contact_numbers.length > 0 && (
                            <div className="mt-1 text-[11px] text-slate-500 tabular-nums leading-tight space-y-0.5">
                              {r.sub_city_contact_numbers.map((c, i) => (
                                <div key={i}>{c}</div>
                              ))}
                            </div>
                          )}
                        </div>
                      </td>
                      {isClusterStart && (
                        <>
                          <td rowSpan={rowSpan}
                            className="px-3 py-1.5 align-middle font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap border-l border-slate-100">
                            {r.guard_code ?? <span className="text-slate-300">—</span>}
                          </td>
                          <td rowSpan={rowSpan}
                            className="px-3 py-1.5 align-middle text-slate-900">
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
                          <td rowSpan={rowSpan}
                            className="px-3 py-1.5 align-middle whitespace-nowrap">
                            {position ? (
                              <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${positionPillCls(position)}`}>
                                {position}
                              </span>
                            ) : (
                              <span className="text-slate-300 text-xs">{EMPLOYEE_TYPE_LABELS[r.employee_type]}</span>
                            )}
                          </td>
                          <td rowSpan={rowSpan}
                            className="px-3 py-1.5 align-middle whitespace-nowrap">
                            <EmployeeStatusPill status={r.status} noticeSequence={r.awol_notice_sequence ?? undefined} />
                          </td>
                          <td rowSpan={rowSpan}
                            className="px-3 py-1.5 align-middle text-slate-600 text-xs tabular-nums whitespace-nowrap">
                            <PhoneNumber value={r.contact_number} />
                          </td>
                          <td data-col-group="license"   rowSpan={rowSpan} className="px-3 py-1.5 align-middle text-xs text-slate-700 whitespace-nowrap bg-amber-50/40">{txt(profile?.license_type)}</td>
                          <td data-col-group="license"   rowSpan={rowSpan} className="px-3 py-1.5 align-middle text-xs text-slate-700 whitespace-nowrap bg-amber-50/40 tabular-nums">{txt(r.license_expiry_date)}</td>
                          <td data-col-group="screening" rowSpan={rowSpan} className="px-3 py-1.5 align-middle text-xs text-slate-700 whitespace-nowrap bg-emerald-50/40 tabular-nums">{txt(profile?.screening_start_date)}</td>
                          <td data-col-group="screening" rowSpan={rowSpan} className="px-3 py-1.5 align-middle text-xs text-slate-700 whitespace-nowrap bg-emerald-50/40 tabular-nums">{txt(profile?.screening_date)}</td>
                          <td data-col-group="screening" rowSpan={rowSpan} className="px-3 py-1.5 align-middle text-xs text-slate-700 whitespace-nowrap bg-emerald-50/40 tabular-nums">{txt(profile?.promotion_order_date)}</td>
                          {(() => {
                            const primaryDet = blockDetachments.get(r.cluster_key)?.[0]
                            const stored = primaryDet ? allowanceByKey.get(`${primaryDet.id}:${r.employee_id}`) : undefined
                            const client = stored?.client_subsidized ?? null
                            const agency = stored?.agency_subsidized ?? null
                            const clientNum = client ? parseFloat(client.replace(/[^\d.-]/g, '')) : NaN
                            const agencyNum = agency ? parseFloat(agency.replace(/[^\d.-]/g, '')) : NaN
                            const total = Number.isFinite(clientNum) && Number.isFinite(agencyNum) ? clientNum + agencyNum : null
                            return (
                              <>
                                <td data-col-group="allowance" rowSpan={rowSpan} className="px-3 py-1.5 align-middle text-xs text-slate-700 whitespace-nowrap bg-sky-50/40 tabular-nums text-right">{client ? formatAllowance(client) : dash}</td>
                                <td data-col-group="allowance" rowSpan={rowSpan} className="px-3 py-1.5 align-middle text-xs text-slate-700 whitespace-nowrap bg-sky-50/40 tabular-nums text-right">{agency ? formatAllowance(agency) : dash}</td>
                                <td data-col-group="allowance" rowSpan={rowSpan} className="px-3 py-1.5 align-middle text-xs text-slate-900 font-semibold whitespace-nowrap bg-sky-50/40 tabular-nums text-right">{total !== null ? formatAllowance(String(total)) : dash}</td>
                              </>
                            )
                          })()}
                          <td data-col-group="training"  rowSpan={rowSpan} className="px-3 py-1.5 align-middle text-xs text-slate-700 whitespace-nowrap bg-violet-50/40 tabular-nums text-right">{trainingCountByEmpId.get(r.employee_id) ?? <span className="text-slate-300">0</span>}</td>
                          <td rowSpan={rowSpan}
                            className="px-3 py-1.5 align-middle text-right whitespace-nowrap">
                            <SaRowActions
                              employeeId={r.employee_id}
                              saName={r.full_name}
                              saContact={r.contact_number}
                              block={block}
                            />
                          </td>
                        </>
                      )}
                    </tr>
                    </Fragment>
                  )
                })
              })()}
              {rosterRows.length === 0 && (
                <tr>
                  <td colSpan={totalColCount} className="px-4 py-12 text-center text-slate-400 text-sm">
                    No security assistants match the current filters.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <p className="mt-3 text-xs text-slate-500">
        {distinctSaCount.toLocaleString()} security assistant{distinctSaCount !== 1 ? 's' : ''} ·{' '}
        {(rosterTotal ?? 0).toLocaleString()} detachment assignment{(rosterTotal ?? 0) !== 1 ? 's' : ''}
      </p>
    </div>
  )
}
