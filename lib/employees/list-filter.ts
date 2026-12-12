// Pure filter model for the employee masterlist result-summary chips. No bulk
// SerializedFilter here (bulk is PR-B2). Tier label resolves via EMPLOYEE_TIERS.
import type { ActiveFilter } from '@/components/admin/queue-page/result-summary'
import { EMPLOYEE_TIERS, type EmployeeTierId } from './tiers'
import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import { BANDS, BAND_LABELS } from '@/lib/experience/constants'
import type { ExperienceBand } from '@/lib/experience/types'

export type EmployeeListFilter = {
  tier?: EmployeeTierId
  status?: string
  det?: string
  code?: string
  q?: string
  reapplied?: boolean
  rehiredAwol?: boolean
  /** True = only guards with an EXPIRED medical doc (APE or Chest PA). Like
   *  rehiredAwol this is a cohort facet, not a SQL predicate — resolved from
   *  lib/medical/expiry-flag.ts and JS-merged, see list/page.tsx. */
  medicalExpired?: boolean
  /** Experience-band facet (chart deep-links). In the filter model so the
   *  bulk engine's server-side re-resolution can't diverge from the table
   *  (it previously did — band was applied to the page query + eligible
   *  count but ignored by resolveEmployeeBulkRows). */
  band?: ExperienceBand
  /** 'active' = status NOT IN the 5 terminal statuses — the same "active
   *  workforce" population the Experience page bands, so chart deep-links
   *  land on a matching count. */
  workforce?: 'active'
  /** Which workforce this list is looking at. Absent = the field workforce
   *  (the default, and the only thing this page ever showed). 'office' = the
   *  head-office records, which used to be filtered out of the masterlist's
   *  view and status-count RPC entirely and so were invisible and uneditable
   *  in HR. See applyCohortFilter / EMPLOYEE_COHORTS. */
  cohort?: EmployeeCohort
}

/**
 * The two disjoint employee cohorts the masterlist can look at.
 *
 * Total partition on `employee_type = 'office'` — every row resolves to
 * exactly one cohort, so none can be hidden by both lenses or shown by both.
 * Deliberately the same shape as the Training dashboard's `matchesAudience`
 * (lib/training/dashboard-state.ts), which splits the same two populations on
 * `status = 'office_staff'`.
 */
export const EMPLOYEE_COHORTS = ['field', 'office'] as const
export type EmployeeCohort = (typeof EMPLOYEE_COHORTS)[number]

/** Narrow a URL param to a cohort. Anything unrecognised is the default. */
export function parseCohort(raw: string | undefined | null): EmployeeCohort {
  return raw === 'office' ? 'office' : 'field'
}

/**
 * Apply the cohort predicate to a `v_employees_with_effective_detachment`
 * query. **Every read of that view must call this**, because the view no
 * longer excludes the office rows itself — migration
 * 20260915190000_employee_office_cohort_lens moved that exclusion out of the
 * data layer and into this default, so an un-narrowed read would start showing
 * head office inside guard headcounts.
 *
 * `employee_type` is NOT NULL on `employees` (0 nulls measured), so `neq`
 * reproduces the view's old `IS DISTINCT FROM 'office'` predicate exactly.
 *
 * Typed loosely because the three callers hold PostgREST builders behind the
 * usual `(supabase as any)` cast; the point of the helper is that the
 * predicate itself exists in ONE place.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applyCohortFilter<T = any>(query: T, cohort: EmployeeCohort | undefined): T {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const q = query as any
  return (cohort === 'office'
    ? q.eq('employee_type', 'office')
    : q.neq('employee_type', 'office')) as T
}

const BASE_PATH = '/dashboard/admin/human-resources/employees/list'

function tierLabel(id: EmployeeTierId): string {
  return EMPLOYEE_TIERS.find((t) => t.id === id)?.label ?? id
}

export function buildEmployeeFilterSummary(
  f: EmployeeListFilter,
  detNames: Record<string, string>,
  statusLabels: Record<string, string>,
): string {
  const parts: string[] = []
  if (f.tier)      parts.push(`Tier: ${tierLabel(f.tier)}`)
  if (f.status)    parts.push(`Status: ${statusLabels[f.status] ?? f.status}`)
  if (f.det)       parts.push(`Detachment: ${detNames[f.det] ?? f.det}`)
  if (f.code)      parts.push(`Code: ${f.code}`)
  if (f.q)         parts.push(`Search: “${f.q}”`)
  if (f.reapplied) parts.push('Reapplied')
  if (f.rehiredAwol) parts.push('Rehired after AWOL')
  if (f.medicalExpired) parts.push('Medical expired')
  if (f.band)      parts.push(`Experience: ${BAND_LABELS[f.band]}`)
  if (f.workforce) parts.push('Active workforce')
  if (f.cohort === 'office') parts.push('Office staff')
  return parts.length > 0 ? parts.join(' · ') : 'All employees'
}

export function buildEmployeeActiveFilters(
  f: EmployeeListFilter,
  detNames: Record<string, string>,
  statusLabels: Record<string, string>,
  basePath: string = BASE_PATH,
): ActiveFilter[] {
  const present: { key: string; param: string; label: string }[] = []
  if (f.tier)      present.push({ key: 'tier',      param: 'tier',      label: `Tier: ${tierLabel(f.tier)}` })
  if (f.status)    present.push({ key: 'status',    param: 'status',    label: `Status: ${statusLabels[f.status] ?? f.status}` })
  if (f.det)       present.push({ key: 'det',       param: 'det',       label: `Detachment: ${detNames[f.det] ?? f.det}` })
  if (f.code)      present.push({ key: 'code',      param: 'code',      label: `Code: ${f.code}` })
  if (f.q)         present.push({ key: 'q',         param: 'q',         label: `Search: “${f.q}”` })
  if (f.reapplied) present.push({ key: 'reapplied', param: 'reapplied', label: 'Reapplied' })
  if (f.rehiredAwol) present.push({ key: 'rehiredAwol', param: 'rehiredAwol', label: 'Rehired after AWOL' })
  if (f.medicalExpired) present.push({ key: 'medicalExpired', param: 'medicalExpired', label: 'Medical expired' })
  if (f.band)      present.push({ key: 'band',      param: 'band',      label: `Experience: ${BAND_LABELS[f.band]}` })
  if (f.workforce) present.push({ key: 'workforce', param: 'workforce', label: 'Active workforce' })
  // Deliberately NOT a dismissible chip: the cohort is the lens the whole page
  // is looking through (its tab is the control), not a filter narrowing a
  // result set. A clear-X here would silently swap which workforce is on
  // screen. It still appears in the summary line above so the export and the
  // printed header say which cohort they describe.

  const paramValue: Record<string, string> = {}
  if (f.tier)      paramValue.tier = f.tier
  if (f.status)    paramValue.status = f.status
  if (f.det)       paramValue.det = f.det
  if (f.code)      paramValue.code = f.code
  if (f.q)         paramValue.q = f.q
  if (f.reapplied) paramValue.reapplied = '1'
  if (f.rehiredAwol) paramValue.rehiredAwol = '1'
  if (f.medicalExpired) paramValue.medicalExpired = '1'
  if (f.band)      paramValue.band = f.band
  if (f.workforce) paramValue.workforce = f.workforce
  // Carried but never in `present`: clearing any OTHER chip must not silently
  // swap which workforce is on screen, so the cohort rides along in every
  // clearHref while having no chip of its own.
  if (f.cohort === 'office') paramValue.cohort = f.cohort

  return present.map((p) => {
    const sp = new URLSearchParams()
    for (const [k, v] of Object.entries(paramValue)) {
      if (k === p.param) continue
      sp.set(k, v)
    }
    const qs = sp.toString()
    return { key: p.key, label: p.label, clearHref: qs ? `${basePath}?${qs}` : basePath }
  })
}

const TIER_IDS = new Set<string>(EMPLOYEE_TIERS.map((t) => t.id))

/** Opaque SerializedFilter the bulk engine round-trips for "select all N
 *  matching" (re-resolved server-side in bulk-actions.ts - never an id array). */
export function serializeEmployeeFilter(f: EmployeeListFilter): SerializedFilter {
  const s: SerializedFilter = {}
  if (f.tier)      s.tier = f.tier
  if (f.status)    s.status = f.status
  if (f.det)       s.det = f.det
  if (f.code)      s.code = f.code
  if (f.q)         s.q = f.q
  if (f.reapplied) s.reapplied = true
  if (f.rehiredAwol) s.rehiredAwol = true
  if (f.medicalExpired) s.medicalExpired = true
  if (f.band)      s.band = f.band
  if (f.workforce) s.workforce = f.workforce
  if (f.cohort === 'office') s.cohort = 'office'
  return s
}

export function parseEmployeeFilter(s: SerializedFilter): EmployeeListFilter {
  const f: EmployeeListFilter = {}
  if (typeof s.tier === 'string' && TIER_IDS.has(s.tier)) f.tier = s.tier as EmployeeTierId
  if (typeof s.status === 'string' && s.status) f.status = s.status
  if (typeof s.det === 'string' && s.det) f.det = s.det
  if (typeof s.code === 'string' && s.code) f.code = s.code
  if (typeof s.q === 'string' && s.q) f.q = s.q
  if (s.reapplied === true) f.reapplied = true
  if (s.rehiredAwol === true) f.rehiredAwol = true
  if (s.medicalExpired === true) f.medicalExpired = true
  if (typeof s.band === 'string' && (BANDS as readonly string[]).includes(s.band)) f.band = s.band as ExperienceBand
  if (s.workforce === 'active') f.workforce = 'active'
  if (s.cohort === 'office') f.cohort = 'office'
  return f
}
