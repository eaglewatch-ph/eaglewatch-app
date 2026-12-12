// lib/awol/discipline-narrative.ts
// Pure builders for the AWOL → discipline (IAS) linkage: the facts-only
// IasRecordDraft narrative and the file-eligibility rule. Kept separate from
// the server creator (discipline-link.ts) so both are unit-testable without a
// DB, mirroring letter-copy.ts vs letter-generate.tsx.
//
// Facts only (owner decision): Section A + deviation + the canned offense
// text. Demerits / penalty / Section C stay unset — the Discipline Officer
// decides and signs; the system never pre-adjudicates.

import type { IasRecordDraft } from '@/lib/ias/types'
import { formatDatePHT, formatTimestampDatePHT } from '@/lib/datetime/pht'
import { ordinalShort, reasonMiddleClause, type AwolReason } from '@/lib/awol/letter-copy'

/** Matches the IAS_TEMPLATES 'awol_no_notif' entry (lib/ias/templates.ts). */
export const AWOL_DEVIATION = 'AWOL — no notification'
export const AWOL_OFFENSE = 'Absence without leave — failure to notify supervisor'

export type AwolDisciplineCaseInput = {
  id: string
  employee_id: string
  detachment_id: string | null
  last_duty_date: string | null // YYYY-MM-DD
  reason: AwolReason
  reason_clause: string | null
  confirmed_at: string | null // timestamptz ISO
  closed_at: string | null // timestamptz ISO
  outcome: 'returned' | 'permanent' | 'cleared' | null
}

export type SentNotice = { sequence: number; date_sent: string } // YYYY-MM-DD

export type FileDisciplineEligibility =
  | { ok: true }
  | { ok: false; reason: 'already_filed' | 'not_confirmed' | 'closed_not_permanent' }

/**
 * Owner-approved scope (spec decision 4): confirmed cases onward while open,
 * plus closed-permanent (catch-up). Closed returned/cleared cases get nothing.
 */
export function canFileDisciplineCase(c: {
  confirmed_at: string | null
  closed_at: string | null
  outcome: string | null
  hasLinkedIas: boolean
}): FileDisciplineEligibility {
  if (c.hasLinkedIas) return { ok: false, reason: 'already_filed' }
  if (!c.confirmed_at) return { ok: false, reason: 'not_confirmed' }
  if (c.closed_at && c.outcome !== 'permanent') return { ok: false, reason: 'closed_not_permanent' }
  return { ok: true }
}

function whyFromReason(reason: AwolReason, reasonClause: string | null): string {
  const c = reasonClause?.trim()
  if (c) return `Did not return (${c}); no vacation leave or resignation was filed.`
  if (reason === 'sick_leave') return 'Did not return after sick leave; no vacation leave or resignation was filed.'
  if (reason === 'emergency_leave') return 'Did not return after emergency leave; no vacation leave or resignation was filed.'
  return 'Stopped reporting for duty; no vacation leave or resignation was filed.'
}

/**
 * Facts-only Section A narrative from case + sent letters. The permanent
 * declaration line appears ONLY when the case is closed with outcome
 * 'permanent'. incident_when anchors 00:00 PHT on last_duty_date (biometric
 * prefill convention), falling back to confirmed_at.
 */
export function buildAwolIasDraft(input: {
  awolCase: AwolDisciplineCaseInput
  guardFullName: string
  guardCode: string | null
  detachmentName: string
  sentNotices: SentNotice[]
}): IasRecordDraft {
  const c = input.awolCase
  const det = input.detachmentName.trim()
  const clause = reasonMiddleClause(c.reason, c.reason_clause)
  const sent = [...input.sentNotices]
    .filter((n) => n.date_sent && n.date_sent.trim())
    .sort((a, b) => a.sequence - b.sequence)

  const sentences: string[] = []
  sentences.push(
    c.last_duty_date
      ? `Rendered last duty on ${formatDatePHT(c.last_duty_date)} at ${det} ${clause} the guard no longer reported for duty.`
      : `No longer reported for duty at ${det} (last duty date not on record).`,
  )
  if (sent.length === 0) {
    sentences.push('No AWOL notice letters have been mailed yet.')
  } else {
    const list = sent.map((n) => `${ordinalShort(n.sequence)} on ${formatDatePHT(n.date_sent)}`).join('; ')
    sentences.push(`AWOL notice letters mailed: ${list}. No response received.`)
  }
  if (c.closed_at && c.outcome === 'permanent') {
    sentences.push(`Declared permanent AWOL effective ${formatTimestampDatePHT(c.closed_at)}.`)
  }

  return {
    guard_id: c.employee_id,
    detachment_id: c.detachment_id,
    deviation: AWOL_DEVIATION,
    offense: AWOL_OFFENSE,
    incident_who: input.guardCode ? `${input.guardFullName} (${input.guardCode})` : input.guardFullName,
    incident_what: sentences.join(' '),
    incident_where: det,
    incident_when: c.last_duty_date ? `${c.last_duty_date}T00:00:00+08:00` : c.confirmed_at,
    incident_why: whyFromReason(c.reason, c.reason_clause),
  }
}
