import { createClient } from '@/lib/supabase/server'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { addDaysPHT } from '@/lib/datetime/pht'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { daysToYears } from '@/lib/experience/experience'
import { aggregateTopList } from './lib/analytics'
import { SYSTEM_NUDGER_LABEL } from './lib/nudge-throttle'
import type { DeviationCaseRow, RbtdCaseRow, DeviationSource, TopListEntry, NudgeInfo, GuardExperienceInfo } from './lib/types'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

// Per-source row cap for the on-screen workbench (rows are loaded once + filtered
// in-browser). Exports pass a higher `cap` (EXPORT_CAP in export-loader.ts) so a
// big download isn't quietly trimmed; the all-time KPI uses KPI_FETCH_CAP so the
// "Needs action" count isn't under-reported on a large backlog.
export const FETCH_CAP = 500
const KPI_FETCH_CAP = 5000

function sourceFromType(t: string | null): DeviationSource {
  switch (t) {
    case 'biometric_violation': return 'biometric'
    case 'single_post_recon': return 'single_post'
    case 'arrival_soundoff_chronic': return 'arrival'
    case 'awol_case': return 'awol'
    default: return 'manual'
  }
}

type Named = { name: string | null } | { name: string | null }[] | null
function nameOf(rel: Named): string {
  if (!rel) return '—'
  const r = Array.isArray(rel) ? rel[0] : rel
  return r?.name ?? '—'
}
type Emp = { full_name: string | null; guard_code: string | null }
// contact_number is no longer part of the embed — the employees column grant
// closes it to every signed-in user — so it arrives separately, read as the
// service role, and is passed in rather than plucked off the joined row.
function empOf(
  rel: Emp | Emp[] | null,
  contactNumber: string | null,
): { name: string; code: string | null; contactNumber: string | null } {
  const r = Array.isArray(rel) ? rel[0] : rel
  return { name: r?.full_name ?? '—', code: r?.guard_code ?? null, contactNumber }
}

/** IAS-backed deviation cases: ias_records with parent_movement_id IS NULL, in window by filed_at. */
// `client` lets a caller inject a different Supabase client (e.g. the
// service-role admin client for the DO home, whose viewer may be a pure
// `discipline_officer` that RLS on deviation_actions / guard_movement_reports
// would otherwise block). Defaults to the cookie client — admin page unchanged.
export async function fetchDeviationIasCases(months: number, client?: any, cap: number = FETCH_CAP): Promise<DeviationCaseRow[]> {
  const supabase = client ?? await createClient()
  const cutoff = addDaysPHT(getRequestTodayPHT(), -30 * months)
  const { data } = await (supabase as any)
    .from('ias_records')
    .select(`
      id, blotter_case_no, guard_id, detachment_id, deviation, source_type, source_id,
      filed_at, filed_by, action_taken, voided_at, void_reason, guard_explanation_url,
      incident_who, incident_what, incident_where, incident_when, incident_why, time_observed,
      offense, demerits_offense, demerits_total_6mo,
      commander_signed_at, discipline_officer_signed_at, guard_signed_at,
      employees!guard_id(full_name, guard_code),
      detachments!detachment_id(name)
    `)
    .is('parent_movement_id', null)
    .gte('filed_at', cutoff + 'T00:00:00+08:00')
    .order('filed_at', { ascending: false })
    .range(0, cap - 1)
  const rows = data ?? []
  const piiByGuard = await loadEmployeePii(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rows.map((r: any) => r.guard_id as string | null),
    ['contact_number'],
    "requireAdminSection('discipline') on the page, requireDisciplineViewer() on the DO home",
  )

  // Resolve filer names (filed_by) from profiles — batched to avoid URL-length issues.
  const filerIds = [...new Set(rows.map((r: any) => r.filed_by).filter(Boolean))] as string[]
  const filerProfs = filerIds.length
    ? await selectInChunks<{ id: string; full_name: string | null }>(filerIds, (chunk) =>
        (supabase as any).from('profiles').select('id, full_name').in('id', chunk))
    : []
  const nameById = new Map(filerProfs.map((p) => [p.id, p.full_name ?? '—']))

  return rows.map((r: any): DeviationCaseRow => {
    const emp = empOf(r.employees, piiByGuard.get(r.guard_id)?.contact_number ?? null)
    return {
      kind: 'ias', id: r.id, iasId: r.id, blotterCaseNo: r.blotter_case_no,
      guardId: r.guard_id, guardName: emp.name, guardCode: emp.code, guardContactNumber: emp.contactNumber,
      detachmentId: r.detachment_id, detachmentName: nameOf(r.detachments),
      deviation: r.deviation ?? '—', source: sourceFromType(r.source_type),
      filedAt: r.filed_at, actionTaken: r.action_taken, voidedAt: r.voided_at, voidReason: r.void_reason,
      incidentWho: r.incident_who, incidentWhat: r.incident_what, incidentWhere: r.incident_where,
      incidentWhen: r.incident_when, incidentWhy: r.incident_why, timeObserved: r.time_observed,
      offense: r.offense, demeritsOffense: r.demerits_offense, demeritsTotal6mo: r.demerits_total_6mo,
      commanderSignedAt: r.commander_signed_at, disciplineOfficerSignedAt: r.discipline_officer_signed_at,
      guardSignedAt: r.guard_signed_at, sourceType: r.source_type, sourceId: r.source_id,
      deviationCategory: null, deviationReason: null, flaggedByName: null,
      filedById: r.filed_by ?? null,
      filedByName: r.filed_by ? (nameById.get(r.filed_by) ?? null) : null,
      guardExplanationUrl: r.guard_explanation_url ?? null,
    }
  })
}

/** Flagged deviations awaiting an IAS form: deviation_actions action_type='for_discipline', in window by submitted_at. */
export async function fetchFlaggedDeviations(months: number, client?: any, cap: number = FETCH_CAP): Promise<DeviationCaseRow[]> {
  const supabase = client ?? await createClient()
  const cutoff = addDaysPHT(getRequestTodayPHT(), -30 * months)
  const { data } = await (supabase as any)
    .from('deviation_actions')
    .select(`
      id, deviation_kind, deviation_category, reason, submitted_at, submitted_by,
      ias_record_id, guard_id, detachment_id,
      employees!guard_id(full_name, guard_code),
      detachments!detachment_id(name)
    `)
    .eq('action_type', 'for_discipline')
    .is('ias_record_id', null)
    .gte('submitted_at', cutoff + 'T00:00:00+08:00')
    .order('submitted_at', { ascending: false })
    .range(0, cap - 1)
  const rows = data ?? []
  const piiByGuard = await loadEmployeePii(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rows.map((r: any) => r.guard_id as string | null),
    ['contact_number'],
    "requireAdminSection('discipline') on the page, requireDisciplineViewer() on the DO home",
  )

  // Resolve submitter names (flagged-by) from profiles.
  const ids = [...new Set(rows.map((r: any) => r.submitted_by).filter(Boolean))] as string[]
  const profs = ids.length
    ? await selectInChunks<{ id: string; full_name: string | null }>(ids, (chunk) =>
        (supabase as any).from('profiles').select('id, full_name').in('id', chunk))
    : []
  const nameById = new Map(profs.map((p) => [p.id, p.full_name ?? '—']))

  return rows.map((r: any): DeviationCaseRow => {
    const emp = empOf(r.employees, piiByGuard.get(r.guard_id)?.contact_number ?? null)
    const flaggedByName = nameById.get(r.submitted_by) ?? '—'
    return {
      kind: 'flagged', id: r.id, iasId: null, blotterCaseNo: null,
      guardId: r.guard_id, guardName: emp.name, guardCode: emp.code, guardContactNumber: emp.contactNumber,
      detachmentId: r.detachment_id, detachmentName: nameOf(r.detachments),
      deviation: r.deviation_kind ?? r.deviation_category ?? '—', source: 'deviation_queue',
      filedAt: r.submitted_at, actionTaken: null, voidedAt: null, voidReason: null,
      incidentWho: null, incidentWhat: null, incidentWhere: null, incidentWhen: null, incidentWhy: null,
      timeObserved: null, offense: null, demeritsOffense: null, demeritsTotal6mo: null,
      commanderSignedAt: null, disciplineOfficerSignedAt: null, guardSignedAt: null,
      sourceType: null, sourceId: null,
      deviationCategory: r.deviation_category, deviationReason: r.reason,
      flaggedByName,
      filedById: r.submitted_by ?? null,
      filedByName: r.submitted_by ? (nameById.get(r.submitted_by) ?? null) : null,
      guardExplanationUrl: null,
    }
  })
}

/** RBTD discipline cases in window by effective_date, with linked IAS resolved. */
export async function fetchRbtdCases(months: number, client?: any, cap: number = FETCH_CAP): Promise<RbtdCaseRow[]> {
  const supabase = client ?? await createClient()
  const cutoff = addDaysPHT(getRequestTodayPHT(), -30 * months)
  const { data } = await (supabase as any)
    .from('guard_movement_reports')
    .select(`
      id, effective_date, review_status, rbtd_violation_count, rbtd_ias_record_id,
      guard_id, detachment_id, submitted_by, rbtd_guard_explanation_url,
      employees!guard_id(full_name, guard_code),
      detachments!detachment_id(name),
      ias_records!guard_movement_reports_rbtd_ias_record_id_fkey(blotter_case_no, action_taken, voided_at)
    `)
    .eq('movement_type', 'request_back_to_duty')
    .eq('rbtd_is_discipline_case', true)
    .gte('effective_date', cutoff)
    .order('effective_date', { ascending: false })
    .range(0, cap - 1)
  const rows = data ?? []
  const piiByGuard = await loadEmployeePii(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rows.map((r: any) => r.guard_id as string | null),
    ['contact_number'],
    "requireAdminSection('discipline') on the page, requireDisciplineViewer() on the DO home",
  )

  // Resolve submitter names (submitted_by) from profiles — batched to avoid URL-length issues.
  const submitterIds = [...new Set(rows.map((r: any) => r.submitted_by).filter(Boolean))] as string[]
  const submitterProfs = submitterIds.length
    ? await selectInChunks<{ id: string; full_name: string | null }>(submitterIds, (chunk) =>
        (supabase as any).from('profiles').select('id, full_name').in('id', chunk))
    : []
  const nameById = new Map(submitterProfs.map((p) => [p.id, p.full_name ?? '—']))

  return rows.map((r: any): RbtdCaseRow => {
    const emp = empOf(r.employees, piiByGuard.get(r.guard_id)?.contact_number ?? null)
    const linked = Array.isArray(r.ias_records) ? r.ias_records[0] : r.ias_records
    return {
      id: r.id, effectiveDate: r.effective_date,
      guardId: r.guard_id, guardName: emp.name, guardCode: emp.code, guardContactNumber: emp.contactNumber,
      detachmentId: r.detachment_id, detachmentName: nameOf(r.detachments),
      violationCount: r.rbtd_violation_count, reviewStatus: r.review_status,
      iasRecordId: r.rbtd_ias_record_id ?? null,
      iasBlotter: linked?.blotter_case_no ?? null,
      iasActionTaken: linked?.action_taken ?? null,
      iasVoidedAt: linked?.voided_at ?? null,
      submittedById: r.submitted_by ?? null,
      submittedByName: r.submitted_by ? (nameById.get(r.submitted_by) ?? null) : null,
      guardExplanationUrl: r.rbtd_guard_explanation_url ?? null,
    }
  })
}

/** All IAS rows (any parent) for the all-time Needs-action KPI. */
export async function fetchAllOpenIasForKpi(client?: any): Promise<DeviationCaseRow[]> {
  const supabase = client ?? await createClient()
  const { data } = await (supabase as any)
    .from('ias_records')
    .select('id, filed_at, action_taken, voided_at')
    .is('action_taken', null)
    .is('voided_at', null)
    .order('filed_at', { ascending: false })
    // Gap D: the all-time "Needs action" KPI (count + stalled subset, computed
    // from these rows) was capped at 500 and under-reported on a large backlog.
    // Open IAS realistically stays well under KPI_FETCH_CAP; the select is 4 tiny columns.
    .range(0, KPI_FETCH_CAP - 1)
  return (data ?? []).map((r: any): DeviationCaseRow => ({
    kind: 'ias', id: r.id, iasId: r.id, blotterCaseNo: null, guardId: null, guardName: '—', guardCode: null,
    guardContactNumber: null,
    detachmentId: null, detachmentName: '—', deviation: '—', source: 'manual',
    filedAt: r.filed_at, actionTaken: r.action_taken, voidedAt: r.voided_at, voidReason: null,
    incidentWho: null, incidentWhat: null, incidentWhere: null, incidentWhen: null, incidentWhy: null,
    timeObserved: null, offense: null, demeritsOffense: null, demeritsTotal6mo: null,
    commanderSignedAt: null, disciplineOfficerSignedAt: null, guardSignedAt: null,
    sourceType: null, sourceId: null, deviationCategory: null, deviationReason: null, flaggedByName: null,
    filedById: null, filedByName: null, guardExplanationUrl: null,
  }))
}

/** Top supervisors filing discipline cases = RBTD submitted_by + IAS (parent NULL) filed_by, window-scoped. */
export async function fetchTopSupervisors(months: number, limit = 5, client?: any): Promise<TopListEntry[]> {
  const supabase = client ?? await createClient()
  const cutoffDate = addDaysPHT(getRequestTodayPHT(), -30 * months)
  const [rbtdRes, iasRes] = await Promise.all([
    (supabase as any)
      .from('guard_movement_reports')
      .select('submitted_by')
      .eq('movement_type', 'request_back_to_duty')
      .eq('rbtd_is_discipline_case', true)
      .gte('effective_date', cutoffDate)
      .not('submitted_by', 'is', null)
      .range(0, FETCH_CAP - 1),
    (supabase as any)
      .from('ias_records')
      .select('filed_by')
      .is('parent_movement_id', null)
      .gte('filed_at', cutoffDate + 'T00:00:00+08:00')
      .not('filed_by', 'is', null)
      .range(0, FETCH_CAP - 1),
  ])
  const rbtdRows = rbtdRes.data ?? []
  const iasRows = iasRes.data ?? []
  const userIds = [...new Set([
    ...rbtdRows.map((r: any) => r.submitted_by),
    ...iasRows.map((r: any) => r.filed_by),
  ].filter(Boolean))] as string[]
  const profs = userIds.length
    ? await selectInChunks<{ id: string; full_name: string | null }>(userIds, (chunk) =>
        (supabase as any).from('profiles').select('id, full_name').in('id', chunk))
    : []
  const nameById = new Map(profs.map((p) => [p.id, p.full_name ?? '—']))
  const items = [
    ...rbtdRows.map((r: any) => ({ id: r.submitted_by as string | null, name: nameById.get(r.submitted_by) ?? '—' })),
    ...iasRows.map((r: any) => ({ id: r.filed_by as string | null, name: nameById.get(r.filed_by) ?? '—' })),
  ]
  return aggregateTopList(items, limit)
}

/** Count deviation_actions flagged for discipline with no IAS filed yet, within the window. */
export async function countAwaitingIas(months: number, client?: any): Promise<number> {
  const supabase = client ?? await createClient()
  const cutoff = addDaysPHT(getRequestTodayPHT(), -30 * months)
  const { count } = await (supabase as any)
    .from('deviation_actions')
    .select('id', { count: 'exact', head: true })
    .eq('action_type', 'for_discipline')
    .is('ias_record_id', null)
    .gte('submitted_at', cutoff + 'T00:00:00+08:00')
  return count ?? 0
}

/** Latest-nudge-per-IAS map for the given ids (chunked ≤50). Resolves nudger
 *  names; null nudged_by → SYSTEM_NUDGER_LABEL. Returns a plain Record (RSC-safe). */
export async function fetchNudgeMap(iasIds: string[]): Promise<Record<string, NudgeInfo>> {
  const ids = [...new Set(iasIds.filter(Boolean))]
  if (ids.length === 0) return {}
  const supabase = await createClient()
  const rows = await selectInChunks<{ ias_record_id: string; nudged_by: string | null; nudged_at: string }>(
    ids,
    (chunk) => (supabase as any).from('discipline_case_nudges').select('ias_record_id, nudged_by, nudged_at').in('ias_record_id', chunk).order('nudged_at', { ascending: false }),
  )
  const byIas = new Map<string, { nudged_by: string | null; nudged_at: string }[]>()
  for (const r of rows) {
    const arr = byIas.get(r.ias_record_id) ?? []
    arr.push({ nudged_by: r.nudged_by, nudged_at: r.nudged_at })
    byIas.set(r.ias_record_id, arr)
  }
  const nudgerIds = [...new Set(rows.map((r) => r.nudged_by).filter(Boolean) as string[])]
  const nameById = new Map<string, string>()
  if (nudgerIds.length > 0) {
    const people = await selectInChunks<{ id: string; full_name: string | null }>(
      nudgerIds,
      (chunk) => (supabase as any).from('profiles').select('id, full_name').in('id', chunk),
    )
    for (const p of people) if (p.full_name) nameById.set(p.id, p.full_name)
  }
  const nameOf = (uid: string | null) => (uid ? (nameById.get(uid) ?? SYSTEM_NUDGER_LABEL) : SYSTEM_NUDGER_LABEL)
  const out: Record<string, NudgeInfo> = {}
  for (const [iasId, list] of byIas) {
    out[iasId] = {
      at: list[0].nudged_at,
      by: nameOf(list[0].nudged_by),
      count: list.length,
      recent: list.slice(0, 5).map((n) => ({ at: n.nudged_at, by: nameOf(n.nudged_by) })),
    }
  }
  return out
}

/** Guard-id -> experience map for the given ids (chunked ≤50), read through
 *  `v_guard_experience_days`. Plain Record (RSC-safe); missing ids (e.g.
 *  non-guard employee_type) are simply absent from the map. `hasStart` mirrors
 *  the employees-list "unknown" convention: a guard with no usable start date
 *  has `ew_days=0`, which would otherwise render as a misleading "0.0 yrs". */
export async function fetchExperienceMap(guardIds: string[], client?: any): Promise<Record<string, GuardExperienceInfo>> {
  const ids = [...new Set(guardIds.filter(Boolean))] as string[]
  if (ids.length === 0) return {}
  const supabase = client ?? await createClient()
  const rows = await selectInChunks<{ employee_id: string; ew_days: number; has_usable_start: boolean }>(
    ids,
    (chunk) => (supabase as any).from('v_guard_experience_days').select('employee_id, ew_days, has_usable_start').in('employee_id', chunk),
  )
  const out: Record<string, GuardExperienceInfo> = {}
  for (const r of rows) out[r.employee_id] = { years: daysToYears(r.ew_days), hasStart: r.has_usable_start }
  return out
}
