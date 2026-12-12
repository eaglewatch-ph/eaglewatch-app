import type { IasRecordDraft } from './types'

export function prefillIasFromDeviation(input: {
  guardId: string
  detachmentId: string | null
  guardFullName: string
  detachmentName: string
  deviationKind: string | null
  deviationCategory: string | null
  reason: string | null
  submittedAt: string
  /** The deviation_actions row: the IAS case is keyed on it (source_type 'deviation_action' + unique index), so one deviation mints ONE case. */
  deviationActionId: string
}): IasRecordDraft & { source_type: 'deviation_action'; source_id: string } {
  return {
    guard_id: input.guardId,
    detachment_id: input.detachmentId,
    deviation: input.deviationKind ?? input.deviationCategory ?? null,
    incident_who: input.guardFullName,
    incident_where: input.detachmentName,
    incident_when: input.submittedAt,
    incident_why: input.reason ?? '[To be filled during investigation]',
    source_type: 'deviation_action',
    source_id: input.deviationActionId,
  }
}
