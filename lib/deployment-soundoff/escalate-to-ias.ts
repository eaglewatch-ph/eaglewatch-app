// lib/deployment-soundoff/escalate-to-ias.ts — pure: build an IasRecordDraft for
// a chronic arrival-non-compliance case. No DB / framework deps (client-safe).
// Mirrors lib/manhour/single-post-recon-escalate.ts.
import type { IasRecordDraft } from '@/lib/ias/types'
import type { ArrivalShift } from '@/lib/deployment-soundoff/arrival-status'

export const ARRIVAL_CHRONIC_DEVIATION = 'Failure to Report — Chronic Arrival Non-Compliance'
// Keep in sync with the IAS_TEMPLATES `chronic_arrival` entry's offense string.
export const ARRIVAL_CHRONIC_OFFENSE = 'Chronic failure to report / confirm arrival for duty'

export type ChronicMissEvidence = { effectiveDate: string; shift: ArrivalShift | null; deadline: string }
export type ChronicLateEvidence = { effectiveDate: string; shift: ArrivalShift | null; minutesLate: number }

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function fmtDate(iso: string): string {
  const [, m, d] = iso.split('-').map(Number)
  return `${MONTHS[m - 1]} ${d}`
}

export function buildChronicNarrative(input: {
  missed: ChronicMissEvidence[]
  late: ChronicLateEvidence[]
  windowDays: number
}): string {
  const missed = [...input.missed].sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate))
  const missedList = missed.map((m) => `${fmtDate(m.effectiveDate)} (${m.shift ?? '—'})`).join('; ')
  let s = `Failed to report / confirm arrival for duty on ${missed.length} occasion(s) within the last ${input.windowDays} days: ${missedList}.`
  if (input.late.length > 0) {
    const late = [...input.late].sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate))
    const lateList = late.map((l) => `${fmtDate(l.effectiveDate)} (+${l.minutesLate}m)`).join('; ')
    s += ` Additionally arrived late on ${late.length} occasion(s) (context): ${lateList}.`
  }
  return s
}

export function prefillIASFromArrivalChronic(input: {
  guardId: string
  guardName: string | null
  detachmentId: string
  detachmentName: string | null
  missed: ChronicMissEvidence[]
  late: ChronicLateEvidence[]
  windowDays: number
  narrativeOverride?: string
}): IasRecordDraft {
  const sorted = [...input.missed].sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate))
  const earliest = sorted[0]?.effectiveDate ?? null
  return {
    guard_id: input.guardId,
    detachment_id: input.detachmentId,
    deviation: ARRIVAL_CHRONIC_DEVIATION,
    offense: ARRIVAL_CHRONIC_OFFENSE,
    time_observed: null,
    incident_who: input.guardName ?? '[Unknown guard]',
    incident_what:
      input.narrativeOverride ??
      buildChronicNarrative({ missed: input.missed, late: input.late, windowDays: input.windowDays }),
    incident_where: input.detachmentName ?? '[Unknown detachment]',
    incident_when: earliest ? `${earliest}T00:00:00+08:00` : null,
    incident_why: '[To be filled by the guard during investigation]',
  }
}
