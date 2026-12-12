// lib/post-inspections/escalate-to-ias.ts
//
// Pure helpers for escalating an inspection finding into an IAS record.
// No DB access — the caller resolves the subject employee and passes it in.
//
// Note on `incident_when`: ias_records.incident_when is a timestamptz column,
// so we emit an ISO timestamp anchored at 00:00 PHT (+08:00). Shift and round
// context moves into incident_what, where it survives the type coercion.
// Mirrors lib/biometrics/escalate-to-ias.ts.

import type { IasRecordDraft } from '@/lib/ias/types'
import type { FindingKind, FindingSeverity } from './findings'

/** Whose conduct a finding of each kind is actually about. */
export type SubjectRole = 'guard' | 'filer'

/** Total over FindingKind so a future kind cannot silently fall through.
 *  'turnover' and 'visitation' have no live producer (visitation was dropped
 *  from ANE's form at v2) — mapped for exhaustiveness only. */
export const SUBJECT_ROLE_BY_KIND: Record<FindingKind, SubjectRole> = {
  equipment: 'guard',
  visitation: 'guard',
  turnover: 'guard',
  custom: 'guard',
  distance: 'filer',
  pattern: 'filer',
  missed_round: 'filer',
}

export type EscalatableFinding = {
  id: string
  kind: FindingKind
  /** Carried through for the caller's UI (e.g. a confirm-dialog badge) —
   *  deliberately not part of the IasRecordDraft below. */
  severity: FindingSeverity
  title: string
  details: Record<string, unknown>
  detachmentId: string
}

export type EscalationSubject = {
  employeeId: string
  fullName: string
  role: SubjectRole
}

export type EscalatableSubmission = {
  postNameSnapshot: string | null
  inspectionDate: string
  shift: 'DS' | 'NS'
  roundNo: number | null
  filedAt: string
}

const ROLE_LABELS: Record<SubjectRole, string> = {
  guard: 'guard on post',
  filer: 'inspecting supervisor',
}

/** ias_records.incident_when is timestamptz — anchor at 00:00 PHT so the
 *  column coerces cleanly. Qualitative context lives in incident_what. */
function whenFromDate(date: string): string {
  return `${date}T00:00:00+08:00`
}

/** Shift / round suffix appended to every evidence line, because it cannot
 *  survive the incident_when type coercion. */
function contextSuffix(
  submission: EscalatableSubmission | null,
  details: Record<string, unknown>,
): string {
  if (submission) {
    const round = submission.roundNo != null ? `, round ${submission.roundNo}` : ''
    return ` (${submission.shift} shift${round}, ${submission.inspectionDate})`
  }
  return ` (${String(details.shift ?? '?')} shift, ${String(details.eff_date ?? '?')})`
}

function whatFromFinding(
  f: EscalatableFinding,
  submission: EscalatableSubmission | null,
): string {
  const d = f.details
  const ctx = contextSuffix(submission, d)
  switch (f.kind) {
    case 'equipment':
    case 'custom':
    case 'turnover':
    case 'visitation':
      return `${f.title}. Checked under "${String(d.section ?? 'Unknown section')}"; recorded answer: ${String(d.value ?? '—')}.${ctx}`
    case 'distance':
      return `Inspection round filed ${String(d.distance_m ?? '?')}m from the post, beyond the ${String(d.threshold_m ?? '?')}m threshold.${ctx}`
    case 'pattern':
      return `${String(d.count ?? '?')} inspection rounds filed within ${String(d.span_min ?? '?')} minutes near the end of the shift.${ctx}`
    case 'missed_round':
      return `Only ${String(d.filed ?? '?')} of ${String(d.expected ?? '?')} expected rounds were filed — ${String(d.behind_by ?? '?')} behind.${ctx}`
  }
}

export function buildFindingIasDraft(input: {
  finding: EscalatableFinding
  subject: EscalationSubject
  detachmentName: string
  submission: EscalatableSubmission | null
}): IasRecordDraft {
  const { finding, subject, detachmentName, submission } = input
  const date = submission?.inspectionDate ?? String(finding.details.eff_date ?? '')
  const where = submission?.postNameSnapshot
    ? `${detachmentName} — ${submission.postNameSnapshot}`
    : detachmentName
  return {
    guard_id: subject.employeeId,
    detachment_id: finding.detachmentId,
    deviation: finding.title,
    time_observed: submission?.filedAt ?? null,
    incident_who: `${subject.fullName} (${ROLE_LABELS[subject.role]})`,
    incident_what: whatFromFinding(finding, submission),
    incident_where: where,
    incident_when: date ? whenFromDate(date) : null,
    incident_why: '[To be filled by the guard during investigation]',
  }
}
