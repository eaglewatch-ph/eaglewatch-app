import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

// NOTE: sa_inspections_planet_sports_det is not in the feed (only the Planet Sports store form, _sp, is).

export async function qMovementAudit(supabase: any, limit = 25): Promise<any[]> {
  const { data } = await (supabase as any)
    .from('guard_movement_audit')
    .select('id, movement_id, op, changed_by, changed_at, changed_fields, new_row')
    .in('op', ['insert', 'update'])
    // only the updates normalizeMovementAudit renders: a bulk data write (#396 numbering) must not fill the newest `limit` rows
    .or('op.eq.insert,changed_fields.ov.{review_status,cancelled_at}')
    .order('changed_at', { ascending: false })
    .limit(limit)
  return data ?? []
}

export async function qRequestAudit(supabase: any, limit = 25): Promise<any[]> {
  const { data } = await (supabase as any)
    .from('guard_request_audit')
    .select('id, request_id, from_status, to_status, actor_id, occurred_at')
    .order('occurred_at', { ascending: false })
    .limit(limit)
  return data ?? []
}

export async function fetchRequestMeta(
  supabase: any,
  requestIds: string[],
): Promise<Record<string, { request_type: string; subject_guard_id: string | null; detachment_id: string | null }>> {
  const ids = [...new Set(requestIds.filter(Boolean))]
  if (ids.length === 0) return {}
  const result: Record<string, { request_type: string; subject_guard_id: string | null; detachment_id: string | null }> = {}
  const chunk = <T,>(a: T[], n: number): T[][] => {
    const out: T[][] = []
    for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n))
    return out
  }
  for (const c of chunk(ids, 50)) {
    const { data } = await (supabase as any)
      .from('guard_requests')
      .select('id, request_type, subject_guard_id, detachment_id')
      .in('id', c)
    for (const r of data ?? []) {
      result[r.id] = {
        request_type: r.request_type,
        subject_guard_id: r.subject_guard_id ?? null,
        detachment_id: r.detachment_id ?? null,
      }
    }
  }
  return result
}

export async function qBiometricViolations(supabase: any, limit = 25): Promise<any[]> {
  const { data } = await (supabase as any)
    .from('biometric_violations')
    .select('id, guard_id, detachment_id, violation_type, created_at')
    .order('created_at', { ascending: false })
    .limit(limit)
  return data ?? []
}

export async function qIasFiled(supabase: any, limit = 25): Promise<any[]> {
  const { data } = await (supabase as any)
    .from('ias_records')
    .select('id, guard_id, detachment_id, filed_by, filed_at, created_at, blotter_case_no')
    .order('filed_at', { ascending: false, nullsFirst: false })
    .limit(limit)
  return data ?? []
}

export async function qDarEscalations(supabase: any, limit = 25): Promise<any[]> {
  const { data } = await (supabase as any)
    .from('dar_escalations')
    .select('detachment_id, work_date, fired_at')
    .order('fired_at', { ascending: false })
    .limit(limit)
  return data ?? []
}

/**
 * True when an episode row is a real departure worth showing in the feed.
 *
 * `exit_reason IS NOT NULL` alone is not enough. The 862 `source='legacy_array'`
 * rows carry `exit_reason='unknown_legacy'` — they are prior-guard-code markers,
 * not departures (see the spec at
 * docs/superpowers/specs/2026-07-27-episode-date-integrity-design.md §1.3) — and
 * normalizeDeparture renders the reason verbatim, so one leaking through prints
 * a card reading "<Guard Name> — unknown_legacy". Requiring an `end_date` drops
 * the same class a second way and matches the filter the Attrition Mix card
 * already carries (lib/dashboard/health/cards/attrition.ts).
 *
 * Exported and pure so the rule can be asserted without a database.
 */
export function isFeedDeparture(row: {
  exit_reason?: string | null
  end_date?: string | null
}): boolean {
  return (
    row.exit_reason != null &&
    row.exit_reason !== 'unknown_legacy' &&
    row.end_date != null
  )
}

/**
 * One guard = one departure in the feed. A handful of guards carry duplicate
 * terminal closes (a bulk close-out that ran on two consecutive days closed the
 * same stint twice), which showed the same person leaving twice in the activity
 * stream.
 *
 * The ordering must be TOTAL. `created_at` alone is not unique here: the
 * 2026-05-27 backfill inserted the legacy markers in the SAME TRANSACTION as the
 * real closes, so ties are common and resolve arbitrarily — which could silently
 * swap a guard's real resignation for a placeholder. Appending `id` makes the
 * winner deterministic (CLAUDE.md: paged/ordered reads need a unique tiebreak).
 */
export function dedupeDeparturesByGuard<T extends { id: string; employee_id?: string | null; created_at: string }>(
  rows: T[],
  limit: number,
): T[] {
  const ordered = [...rows].sort(
    (a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  )
  const seen = new Set<string>()
  const out: T[] = []
  for (const row of ordered) {
    if (row.employee_id) {
      if (seen.has(row.employee_id)) continue
      seen.add(row.employee_id)
    }
    out.push(row)
    if (out.length >= limit) break
  }
  return out
}

export async function qDepartures(supabase: any, limit = 25): Promise<any[]> {
  const { data } = await (supabase as any)
    .from('employee_employment_episodes')
    .select('id, employee_id, detachment_id, exit_reason, end_date, created_at')
    .not('exit_reason', 'is', null)
    .neq('exit_reason', 'unknown_legacy')
    .not('end_date', 'is', null)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    // Over-fetch so the per-guard dedupe below can still fill `limit`.
    .limit(limit * 2)
  return dedupeDeparturesByGuard((data ?? []).filter(isFeedDeparture), limit)
}

export async function qHires(supabase: any, limit = 25): Promise<any[]> {
  const since = addDaysPHT(getRequestTodayPHT(), -30)
  const { data } = await (supabase as any)
    .from('employee_employment_episodes')
    .select('id, employee_id, detachment_id, start_date, created_at')
    .is('exit_reason', null)
    .eq('source', 'movement')
    .gte('start_date', since)
    .order('created_at', { ascending: false })
    .limit(limit)
  return data ?? []
}

export async function qUirs(supabase: any, limit = 25): Promise<any[]> {
  const { data } = await (supabase as any)
    .from('guard_uirs')
    .select('id, submitted_by, detachment_id, guard_id, uir_ref, incident_type, created_at')
    .is('deleted_at', null)
    .order('created_at', { ascending: false })
    .limit(limit)
  return data ?? []
}

export async function qInspections(supabase: any, limit = 25): Promise<any[]> {
  // The SP tables (McDonald's sa_inspections_sp, Planet Sports sa_inspections_planet_sports_sp) are ordered and stamped by the
  // generated inspected_at (visit start for a dated row, submitted_at for a legacy row), the instant payroll credits; visit_date
  // tells the normalizer whether the row is dated. The DET table carries inspected_at too (20261218100000) and is ordered by it.
  const spCols = 'id, submitted_by, store_id, visit_date, inspected_at, submitted_at'
  const [{ data: detData, error: detErr }, { data: spData, error: spErr }, { data: psSpData, error: psSpErr }] = await Promise.all([
    (supabase as any)
      .from('sa_inspections_det')
      .select('id, submitted_by, detachment_id, total_violations, visit_date, inspected_at, submitted_at')
      .order('inspected_at', { ascending: false })
      .limit(limit)
      .is('deleted_at', null),
    (supabase as any)
      .from('sa_inspections_sp')
      // No total_violations here (it lives on sa_inspections_det only); the feed title omits the count for sp rows.
      .select(spCols)
      .is('deleted_at', null)
      .order('inspected_at', { ascending: false })
      .limit(limit),
    (supabase as any)
      .from('sa_inspections_planet_sports_sp')
      .select(spCols)
      .is('deleted_at', null)
      .order('inspected_at', { ascending: false })
      .limit(limit),
  ])
  if (detErr) console.error('[activity] det inspections read failed', detErr)
  if (spErr) console.error('[activity] sp inspections read failed', spErr)
  if (psSpErr) console.error('[activity] ps sp inspections read failed', psSpErr)
  // _source picks the detail page in normalizeInspection.
  return [
    ...(detData ?? []).map((r: any) => ({ ...r, _source: 'det' })),
    ...(spData ?? []).map((r: any) => ({ ...r, detachment_id: r.store_id, _source: 'sp' })),
    ...(psSpData ?? []).map((r: any) => ({ ...r, detachment_id: r.store_id, _source: 'ps_sp' })),
  ]
}

export async function qDarSubmitted(supabase: any, limit = 25): Promise<any[]> {
  const { data } = await (supabase as any)
    .from('dar_entries')
    .select('id, detachment_id, draft_or_submitted, work_date, shift, created_at')
    .in('draft_or_submitted', ['submitted', 'amended'])
    .order('created_at', { ascending: false })
    .limit(limit)
  return data ?? []
}

export async function qCoverageGrants(supabase: any, limit = 25): Promise<any[]> {
  const { data } = await (supabase as any)
    .from('dar_supervisor_coverage')
    .select('id, detachment_id, covering_employee_id, granted_by_user_id, covering_from, covering_until, created_at')
    .order('created_at', { ascending: false })
    .limit(limit)
  return data ?? []
}

export async function qWebsiteConversions(supabase: any, limit = 25): Promise<any[]> {
  const { data } = await (supabase as any)
    .from('website_inquiries')
    .select('id, company, created_at, meta')
    .not('meta->converted', 'is', null)
    .order('created_at', { ascending: false })
    .limit(limit)
  return data ?? []
}

// NOTE: ordered/limited by created_at (filed time) like the sibling q-fns —
// a very-old report that was approved/completed recently can fall outside
// this most-recent-N window. Augmentation volume is low so this is fine,
// consistent with sibling behavior (e.g. qDarSubmitted).
export async function qAugmentation(supabase: any, limit = 25): Promise<any[]> {
  const { data } = await (supabase as any)
    .from('augmentation_reports')
    .select('id, detachment_id, submitted_by, augmenting_guard_id, report_date, end_date, review_status, report_kind, created_at, reviewed_at, reviewer_id, completed_at, completed_by, tenant_name')
    .order('created_at', { ascending: false })
    .limit(limit)
  return data ?? []
}

export async function qWebsiteHires(supabase: any, limit = 25): Promise<any[]> {
  const { data } = await (supabase as any)
    .from('website_applications')
    .select('id, full_name, created_at, meta')
    .not('meta->hired_employee_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(limit)
  return data ?? []
}
