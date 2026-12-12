// The movement row the AO quick-file action (createAOLikeMovement, app/dashboard/admin/deployment/guard-movement/actions.ts) hands to the single filing.
// Pure, so a test can serialize the real row and check its keys against fileInputColumns (#2900 PR 5). The training_warning snapshot is added by the action
// after this builder (it needs a database read); its 8 keys are pinned by TRAINING_WARNING_KEYS.

export const TRAINING_WARNING_KEYS = ['reason', 'curriculum_id', 'curriculum_name', 'worst_due_at', 'grace_ends_at', 'past_grace', 'mode', 'checked_at'] as const

export type AoQuickFileInput = {
  guardId: string
  detachmentId: string
  movementType: string
  reportDate: string
  reportTime: string
  shift: string
  soundedOff: boolean
  /** The sounded-off instant as an ISO string (already anchored to +08:00); only read when soundedOff. */
  soundedOffAtIso: string | null
  sicId: string
  remarks: string
  firearmKind: string | null
  firearmMakeCal: string | null
  firearmSerial: string | null
  firearmLicValidity: string | null
}

export function buildAoQuickFileRow(i: AoQuickFileInput): Record<string, unknown> {
  return {
    guard_id:           i.guardId,
    detachment_id:      i.detachmentId,
    movement_type:      i.movementType,
    effective_date:     i.reportDate,
    notes:              i.remarks || null,
    ao_report_time:     i.reportTime,
    ao_shift:           i.shift,
    ao_sounded_off:     i.soundedOff,
    ao_sounded_off_at:  i.soundedOff ? i.soundedOffAtIso : null,
    ao_sic_id:          i.sicId || null,
    ao_firearm_kind:         i.firearmKind,
    ao_firearm_make_cal:     i.firearmMakeCal,
    ao_firearm_serial:       i.firearmSerial,
    ao_firearm_lic_validity: i.firearmLicValidity,
  }
}
