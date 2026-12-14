// Discipline Information tab — DB readers.
//
// Two reads in parallel:
//   - disciplinary_records: the formal outcome rows (this PR's new table)
//   - deviation_actions where action_type='for_discipline': events that
//     prompted (or could prompt) a record. We surface them so the admin
//     sees the open queue alongside the closed records.
//
// deviation_actions columns we actually have:
//   id, deviation_key, action_type, reason, submitted_by, submitted_at,
//   guard_id, detachment_id, deviation_category, deviation_kind
// No `rule_label` / `period_code` / `created_at` — adapt accordingly.

import { createClient } from '@/lib/supabase/server'
import { getArrivalComplianceForWindow } from '@/lib/deployment-soundoff/compliance'
import { readFailed } from '../read-status'

export type DisciplinaryRecord = {
  id: string
  outcome: 'verbal_warning' | 'written_warning' | 'suspension' | 'demotion' | 'termination' | 'dismissed_no_action'
  issued_at: string
  issued_by_name: string
  resolution_date: string | null
  evidence_url: string | null
  notes: string | null
  prompted_by_deviation_action: string | null
}

export type DeviationActionRow = {
  id: string
  submitted_at: string
  action_type: string
  deviation_kind: string | null
  deviation_category: string | null
  reason: string | null
}

/** The newest DEVIATION_ACTIONS_CAP events; `truncated` = the guard has more than that (the tab says so). */
export const DEVIATION_ACTIONS_CAP = 200

export async function listDeviationActions(guardId: string): Promise<{ rows: DeviationActionRow[]; truncated: boolean }> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (supabase as any)
    .from('deviation_actions')
    .select('id, submitted_at, action_type, deviation_kind, deviation_category, reason')
    .eq('guard_id', guardId)
    .eq('action_type', 'for_discipline')
    .order('submitted_at', { ascending: false })
    .order('id', { ascending: false }) // unique tiebreak: rows sharing a timestamp cannot swap across the cap
    .limit(DEVIATION_ACTIONS_CAP + 1) // one extra row tells us there were more
  if (readFailed(res)) throw res.error ?? new Error('deviation_actions read failed')
  const all = (res.data ?? []) as DeviationActionRow[]
  return { rows: all.slice(0, DEVIATION_ACTIONS_CAP), truncated: all.length > DEVIATION_ACTIONS_CAP }
}

export async function listDisciplinaryRecords(employeeId: string): Promise<DisciplinaryRecord[]> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (supabase as any)
    .from('disciplinary_records')
    .select(`
      id, outcome, issued_at, resolution_date, evidence_url, notes, prompted_by_deviation_action,
      issuer:profiles!issued_by(full_name)
    `)
    .eq('employee_id', employeeId)
    .order('issued_at', { ascending: false })
  if (readFailed(res)) throw res.error ?? new Error('disciplinary_records read failed')
  return (res.data ?? []).map((r: Record<string, unknown>) => ({
    id: String(r.id),
    outcome: r.outcome as DisciplinaryRecord['outcome'],
    issued_at: String(r.issued_at),
    issued_by_name: (r.issuer as { full_name?: string } | null)?.full_name ?? '—',
    resolution_date: r.resolution_date ? String(r.resolution_date) : null,
    evidence_url: r.evidence_url ? String(r.evidence_url) : null,
    notes: r.notes ? String(r.notes) : null,
    prompted_by_deviation_action: r.prompted_by_deviation_action ? String(r.prompted_by_deviation_action) : null,
  }))
}

// ---------- IAS Records (ias_records) ----------

export async function listIasRecordsForGuard(guardId: string) {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (supabase as any)
    .from('ias_records')
    .select('id, blotter_case_no, offense, demerits_offense, demerits_total_6mo, post_suspension_action, commander_signed_at, action_taken, created_at, parent_movement_id, voided_at, void_reason, discipline_officer_signed_at, source_type, deviation, incident_who, incident_what, incident_where, incident_when, incident_why, time_observed, penalty_days, suspension_no_days, suspension_duration, rtb_date')
    .eq('guard_id', guardId)
    .order('created_at', { ascending: false })
  // A failed read throws like its siblings: the tab shows an alert, never "No IAS records on file."
  if (readFailed(res)) throw res.error ?? new Error('ias_records read failed')
  return (res.data ?? []) as Array<{
    id: string
    blotter_case_no: string | null
    offense: string | null
    demerits_offense: number | null
    demerits_total_6mo: number | null
    post_suspension_action: string | null
    commander_signed_at: string | null
    action_taken: string | null
    created_at: string
    parent_movement_id: string | null
    voided_at: string | null
    void_reason: string | null
    discipline_officer_signed_at: string | null
    source_type: string | null
    deviation: string | null
    incident_who: string | null
    incident_what: string | null
    incident_where: string | null
    incident_when: string | null
    incident_why: string | null
    time_observed: string | null
    penalty_days: number | null
    suspension_no_days: number | null
    suspension_duration: string | null
    rtb_date: string | null
  }>
}

// ---------- Memorandums (employee_memorandums) ----------

export type EmployeeMemorandum = {
  id: string
  memo_number: string
  direction: 'sent_to_guard' | 'received_from_guard'
  subject: string
  body: string | null
  issued_at: string
  issued_by_name: string
  attachment_path: string | null   // raw storage path; resolve via getHrDocumentSignedUrl
  related_discipline_id: string | null
  acknowledged_at: string | null
}

export async function listMemorandums(employeeId: string): Promise<EmployeeMemorandum[]> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (supabase as any)
    .from('employee_memorandums')
    .select(`
      id, memo_number, direction, subject, body, issued_at, attachment_url,
      related_discipline_id, acknowledged_at,
      issuer:profiles!issued_by(full_name)
    `)
    .eq('employee_id', employeeId)
    .order('issued_at', { ascending: false })
  if (readFailed(res)) throw res.error ?? new Error('employee_memorandums read failed')
  return (res.data ?? []).map((r: Record<string, unknown>) => ({
    id: String(r.id),
    memo_number: String(r.memo_number),
    direction: r.direction as EmployeeMemorandum['direction'],
    subject: String(r.subject),
    body: r.body ? String(r.body) : null,
    issued_at: String(r.issued_at),
    issued_by_name: (r.issuer as { full_name?: string } | null)?.full_name ?? '—',
    attachment_path: r.attachment_url ? String(r.attachment_url) : null,
    related_discipline_id: r.related_discipline_id ? String(r.related_discipline_id) : null,
    acknowledged_at: r.acknowledged_at ? String(r.acknowledged_at) : null,
  }))
}

// ---------- Arrival record (from arrival sound-off compliance engine) ----------

export type GuardArrivalRecord = {
  windowDays: number
  total: number
  missed: number
  late: number
  onTime: number
  recentMissedDates: string[] // ISO date strings, most-recent first, max 6
}

/** 'unavailable' = the arrival read failed: the tab says so, never a clean (or missing) record. */
export async function getGuardArrivalRecord(guardId: string): Promise<GuardArrivalRecord | 'unavailable' | null> {
  const windowDays = 90
  let aggs: Awaited<ReturnType<typeof getArrivalComplianceForWindow>>
  try {
    aggs = await getArrivalComplianceForWindow({ guardId, windowDays })
  } catch (e) {
    // The reader throws on a failed read. The arrival record is advisory: keep the rest of the tab up.
    console.error('[discipline-tab] arrival read failed', e)
    return 'unavailable'
  }
  if (aggs.length === 0) return null // dark, not enrolled, or no obligations
  // A guard may have obligations at >1 detachment in the window; sum across them.
  const total = aggs.reduce((s, a) => s + a.total, 0)
  const missedDates = aggs
    .flatMap((a) => a.missed.map((m) => m.effectiveDate))
    .sort((a, b) => (a < b ? 1 : -1))
  return {
    windowDays,
    total,
    missed: aggs.reduce((s, a) => s + a.missed.length, 0),
    late: aggs.reduce((s, a) => s + a.late.length, 0),
    onTime: aggs.reduce((s, a) => s + a.onTime, 0),
    recentMissedDates: missedDates.slice(0, 6),
  }
}
