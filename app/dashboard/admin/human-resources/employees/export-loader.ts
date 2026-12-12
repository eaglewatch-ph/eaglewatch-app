// app/dashboard/admin/human-resources/employees/export-loader.ts
// Full-filtered export loader for the employees list.
// Mirrors the filters from employees/list/page.tsx:
//   status, det (detachment_id), code (guard_code), q (name/code search), reapplied,
//   rehiredAwol (bounded flagged-id chunked path — see the branch below — then
//   narrowed to flagged && isRehireContext(status), i.e. "back in play", the
//   same semantics as the page facet + row badge; loader failure → 0 rows,
//   never an unfiltered export).
// The `page` / `pageSize` params are ignored — this returns ALL matching rows
// (fetchAllRows pages through with no cap; the ~11k roster previously truncated
// at 5 000 with a single .range).
// Used by Task 21 (CSV button) and Tasks 22/24 (PDFs).

import { createClient } from '@/lib/supabase/server'
import { applyCohortFilter, parseCohort } from '@/lib/employees/list-filter'
import { applyEmployeeSearchFilter } from '@/lib/employees/search-filter'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { listFlaggedEmployeeIds, isRehireContext } from '@/lib/awol/rehire-flag'
import { listExpiredMedicalIds } from '@/lib/medical/expiry-flag'
import { daysToYears } from '@/lib/experience/experience'
import { applyExperienceBandFilter } from '@/lib/experience/band-filter'
import type { ExperienceBand } from '@/lib/experience/types'
import { PERMANENT_OUT_STATUS_IN_LIST, isPermanentOutStatus } from '@/lib/employee-statuses'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

export type ExportRow = {
  guard_code: string
  full_name: string
  status: string
  detachment: string
  employee_type: string
  start_date: string
  end_date: string
  rehired_after_awol: string
  medical_expired: string
  experience_ew_yrs: string
  experience_outside_yrs: string
}

export async function loadAllForExport(params: {
  searchParams?: Record<string, string | undefined>
}): Promise<ExportRow[]> {
  const supabase = await createClient()
  const sp = params.searchParams ?? {}

  // Fresh filtered query per page (builders are single-use); fetchAllRows
  // pages through all matches with no row cap.
  const buildQuery = () => {
    // Lean SELECT — only the 7 columns needed for the CSV. Reads through
    // v_employees_with_effective_detachment (Bug ③ Option-2) so terminal
    // employees keep their last posting in the Detachment column.
    let query = (supabase as any)
      .from('v_employees_with_effective_detachment')
      .select(
        'id, guard_code, full_name, status, employee_type, start_date, end_date,' +
        ' previous_guard_codes, effective_detachment_name,' +
        ' experience_ew_days, experience_outside_days, experience_has_usable_start',
      )
      .order('full_name')

    // Mirror list/page.tsx filters. The cohort comes first and is
    // unconditional: the view no longer excludes head office itself
    // (migration 20260915190000), so without it a default export would gain
    // 13 rows the on-screen table doesn't show.
    query = applyCohortFilter(query, parseCohort(sp.cohort))
    if (sp.status) query = query.eq('status', sp.status)
    if (sp.det)    query = query.eq('effective_detachment_id', sp.det)
    if (sp.code) {
      query = query.or(
        `guard_code.ilike.%${sp.code}%,previous_guard_codes.cs.{${sp.code}}`,
      )
    }
    if (sp.reapplied) {
      query = query.not('previous_guard_codes', 'eq', '{}')
    }
    query = applyEmployeeSearchFilter(query, sp.q)
    if (sp.band) query = applyExperienceBandFilter(query, sp.band as ExperienceBand)
    if (sp.workforce === 'active') query = query.not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
    return query
  }

  type ExportSourceRow = {
    guard_code: string | null
    full_name: string | null
    status: string
    employee_type: string
    start_date: string | null
    end_date: string | null
    previous_guard_codes: string[] | null
    effective_detachment_name: string | null
    experience_ew_days: number | null
    experience_outside_days: number | null
    experience_has_usable_start: boolean | null
    id?: string
  }

  // Shared flagged-id set — feeds BOTH the "Rehired after AWOL" CSV column
  // and (when the facet is active) the bounding fetch + final "back in
  // play" filter below. ONE listFlaggedEmployeeIds call per export, never
  // two, and never a per-row loadRehireFlags over the full ~11k roster —
  // the column only needs the boolean, and this set IS that predicate
  // (evidence union, sibling-expanded) in ~5 bounded queries. Failure →
  // null: the column renders '' everywhere (advisory) and, if the facet
  // is active, the export yields ZERO rows rather than an unfiltered /
  // over-inclusive one (mirrors list/page.tsx: loader failure → 0 rows).
  // The expired-medical set rides the identical contract, and feeds both the
  // "Medical expired" CSV column and the facet's bounding fetch. allSettled so
  // one loader failing can't blank the other's column.
  let flaggedIds: Set<string> | null = null
  let medicalIds: Set<string> | null = null
  {
    const [awolRes, medRes] = await Promise.allSettled([
      listFlaggedEmployeeIds(supabase as any),
      listExpiredMedicalIds(supabase as any),
    ])
    flaggedIds = awolRes.status === 'fulfilled' ? awolRes.value : null
    medicalIds = medRes.status === 'fulfilled' ? medRes.value : null
  }

  const isBackInPlay = (r: ExportSourceRow): boolean =>
    flaggedIds != null && Boolean(r.id && flaggedIds.has(r.id)) && isRehireContext(r.status)
  // Terminal guards are excluded for the same reason the page facet excludes
  // them: an expired medical on a dismissed/resigned guard is not a chase target.
  const hasExpiredMedical = (r: ExportSourceRow): boolean =>
    medicalIds != null && Boolean(r.id && medicalIds.has(r.id)) && !isPermanentOutStatus(r.status)

  // Cohort facets: bounded id sets — chunked JS-merge path instead of
  // fetchAllRows (mirrors list/page.tsx). Both on → INTERSECT, matching the
  // page's AND semantics. A null set (loader failure) collapses the cohort to
  // empty, so the export yields ZERO rows rather than an unfiltered one.
  const facetSets: (Set<string> | null)[] = []
  if (sp.rehiredAwol) facetSets.push(flaggedIds)
  if (sp.medicalExpired) facetSets.push(medicalIds)

  let raw: ExportSourceRow[]
  if (facetSets.length > 0) {
    let facetIds: string[] = []
    if (!facetSets.some((s) => s === null)) {
      const sets = facetSets as Set<string>[]
      const [seed, ...rest] = [...sets].sort((a, b) => a.size - b.size)
      facetIds = [...seed].filter((id) => rest.every((s) => s.has(id)))
    }
    raw = await selectInChunks<ExportSourceRow>(
      facetIds,
      (chunk) => buildQuery().in('id', chunk),
    )
    raw.sort((a, b) =>
      (a.full_name ?? '').localeCompare(b.full_name ?? '') || (a.id ?? '').localeCompare(b.id ?? ''))
  } else {
    raw = await fetchAllRows<ExportSourceRow>(buildQuery)
  }

  // The id-set fetches above don't exclude terminal statuses (a guard still
  // sitting in awol_permanent/dismissed/etc. was never actually rehired, and
  // isn't worth chasing for a medical). Narrow to exactly the rows the page
  // facet and row badges show. On loader failure these yield [] (see above).
  if (sp.rehiredAwol) raw = raw.filter(isBackInPlay)
  if (sp.medicalExpired) raw = raw.filter(hasExpiredMedical)

  return raw.map((r) => ({
    guard_code:    r.guard_code ?? '',
    full_name:     r.full_name ?? '',
    status:        r.status,
    detachment:    r.effective_detachment_name ?? '',
    employee_type: r.employee_type,
    start_date:    r.start_date ?? '',
    end_date:      r.end_date ?? '',
    rehired_after_awol: isBackInPlay(r) ? 'yes' : '',
    medical_expired: hasExpiredMedical(r) ? 'yes' : '',
    experience_ew_yrs: r.experience_ew_days == null ? '' : daysToYears(r.experience_ew_days).toFixed(1),
    experience_outside_yrs: r.experience_outside_days == null ? '' : daysToYears(r.experience_outside_days).toFixed(1),
  }))
}

export const exportColumns: ColumnDef<ExportRow>[] = [
  { label: 'Guard Code',     field: 'guard_code' },
  { label: 'Full Name',      field: 'full_name' },
  { label: 'Status',         field: 'status' },
  { label: 'Detachment',     field: 'detachment' },
  { label: 'Employee Type',  field: 'employee_type' },
  { label: 'Start Date',     field: 'start_date' },
  { label: 'End Date',       field: 'end_date' },
  { label: 'Rehired after AWOL', field: 'rehired_after_awol' },
  { label: 'Medical expired', field: 'medical_expired' },
  { label: 'Experience EW (yrs)', field: 'experience_ew_yrs' },
  { label: 'Experience outside (yrs)', field: 'experience_outside_yrs' },
]

export const exportFilename = 'employees'
