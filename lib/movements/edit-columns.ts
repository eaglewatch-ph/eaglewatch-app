// The columns a movement edit may write, shared by the edit actions (app/dashboard/admin/deployment/guard-movement/actions.ts, a 'use server' file that
// cannot export them) and the allowlist pin test. The database function gm_edit_movement carries the SAME set as its positive allowlist
// (supabase/migrations/20270122110400_gm_edit_movement_linked_order.sql); the pin test keeps the two equal.

// Subset of FormData keys we accept on edit per movement_type. Keys outside
// this map are dropped so a malicious caller can't update arbitrary columns
// (e.g., review_status) through the typed-form path.
// Shared leave-screening criteria field keys (SL/EL/Pat/Mat). Snake_case keys
// the forms set directly; identity-mapped to columns in FORM_TO_COLUMN.
export const SCR_FIELDS = [
  'scr_texted_supv', 'scr_texted_at', 'scr_texted_person', 'scr_texted_attachment_url',
  'scr_called_supv', 'scr_called_at', 'scr_called_person', 'scr_called_attachment_url',
  'scr_proof_presented', 'scr_proof_attachment_url',
] as const

export const TYPED_FORM_FIELDS: Record<string, readonly string[]> = {
  on_sick_leave: [
    'detachmentId', 'effectiveDate', 'expectedReturn', 'notes',
    ...SCR_FIELDS,
    'recalledGuardData', 'extendedGuardData',
  ],
  on_vacation_leave: [
    'detachmentId', 'effectiveDate', 'expectedReturn', 'notes', 'reviewerNotes',
    'vlLocationDuringLeave',
    'vl_proof_ticket_url',
  ],
  on_emergency_leave: [
    'detachmentId', 'effectiveDate', 'expectedReturn', 'notes',
    ...SCR_FIELDS,
    'recalledGuardData', 'extendedGuardData',
  ],
  on_paternity_leave: [
    'detachmentId', 'effectiveDate', 'expectedReturn', 'notes', 'reviewerNotes',
    'pl_marriage_cert_url',
    ...SCR_FIELDS,
  ],
  on_maternity_leave: [
    'detachmentId', 'effectiveDate', 'expectedReturn', 'notes', 'reviewerNotes',
    'ml_birth_cert_url',
    ...SCR_FIELDS,
  ],
  on_training_leave: [
    'detachmentId', 'effectiveDate', 'expectedReturn', 'notes', 'reviewerNotes',
    'tlCourseType', 'tlTrainingSchool',
    'tl_attachment_url',
  ],
  awol_confirmed: [
    'detachmentId', 'effectiveDate', 'notes', 'reviewerNotes',
    'shift',
    'awol_attachment_url',
    'recalledGuardData', 'extendedGuardData',
    'exitSubReason',
  ],
  under_investigation: [
    'detachmentId', 'effectiveDate', 'expectedReturn',
    'shift',
    'uiDeviation', 'uiRecommendedReturnDate', 'reviewerNotes',
    'ui_explanation_url', 'ui_ias_url', 'ui_others_url',
  ],
  suspended: [
    'detachmentId', 'effectiveDate', 'expectedReturn', 'notes',
    'suspDeviation', 'suspReturnAfter',
  ],
  on_duty_borrowed: [
    'detachmentId', 'effectiveDate', 'expectedReturn', 'notes', 'reviewerNotes',
    'borrowedToDetachmentId',
  ],
  request_back_to_duty: [
    'detachmentId', 'effectiveDate', 'notes',
    'rbtdLeaveType', 'rbtdLeaveStart', 'rbtdLeaveEnd', 'rbtdLeaveReason',
    'rbtdDutyCountBeforeLeave', 'rbtdSlElCount30d',
    'rbtdTimeTextedSupv', 'rbtdTimeCalledSupv',
    'rbtdThirdDayUpdateCount',
    'rbtdProofPresented', 'rbtdViolation', 'rbtdRecommendation',
    'rbtd_attachment_url',
    // Policy-screening criteria (now editable + carried over from the leave).
    'rbtd_texted_supv', 'rbtd_texted_person_name', 'rbtd_texted_attachment_url',
    'rbtd_called_supv', 'rbtd_called_person_name', 'rbtd_called_attachment_url',
    'rbtd_proof_presented_bool', 'rbtd_proof_attachment_url',
  ],
  assignment_order: [
    'detachmentId', 'effectiveDate', 'notes',
    'aoReportTime', 'aoShift',
    'aoFirearmKind', 'aoFirearmMakeCal', 'aoFirearmSerial', 'aoFirearmLicValidity',
  ],
  for_interview: [
    'detachmentId', 'effectiveDate', 'notes',
    'aoReportTime', 'aoShift',
    'aoFirearmKind', 'aoFirearmMakeCal', 'aoFirearmSerial', 'aoFirearmLicValidity',
  ],
  for_ojt: [
    'detachmentId', 'effectiveDate', 'notes',
    'aoReportTime', 'aoShift',
    'aoFirearmKind', 'aoFirearmMakeCal', 'aoFirearmSerial', 'aoFirearmLicValidity',
  ],
  // Terminal exits: these types have no typed create form (generic quick-file
  // branch), but the exit sub-reason is routinely added AFTER filing — the
  // exit interview happens later — via the detail page's own small editor.
  // awol_permanent is auto-filed by the AWOL-notices escalation, so this edit
  // path is the ONLY way its sub-reason ever gets recorded.
  // resigned also carries the Desirable? flag, dismissed the May re-apply?
  // flag (both binary; the stats splits).
  resigned:       ['exitSubReason', 'desirable'],
  dismissed:      ['exitSubReason', 'mayReapply'],
  backout:        ['exitSubReason'],
  awol_permanent: ['exitSubReason'],
}

// Map a FormData field name to the DB column name.
export const FORM_TO_COLUMN: Record<string, string> = {
  detachmentId:              'detachment_id',
  effectiveDate:             'effective_date',
  expectedReturn:            'expected_return',
  notes:                     'notes',
  reviewerNotes:             'reviewer_notes',
  shift:                     'shift',
  // Terminal exits
  exitSubReason:             'exit_sub_reason',
  desirable:                 'desirable',
  mayReapply:                'may_reapply',
  // Sick Leave
  slTimeTextedSupv:          'sl_time_texted_supv',
  slTimeCalledSupv:          'sl_time_called_supv',
  slCalledBy:                'sl_called_by',
  slAnsweredBy:              'sl_answered_by',
  slCalledAt:                'sl_called_at',
  slSakit:                   'sl_sakit',
  slPlannedMedicine:         'sl_planned_medicine',
  slUsedMedicine:            'sl_used_medicine',
  slCount3mo:                'sl_count_3mo',
  slDutyCountBeforeLeave:    'sl_duty_count_before_leave',
  slKailangan:               'sl_kailangan',
  slEvidence:                'sl_evidence',
  sl_attachment_url:         'sl_attachment_url',
  // Emergency Leave
  elTimeTextedSupv:          'el_time_texted_supv',
  elTimeCalledSupv:          'el_time_called_supv',
  elCalledBy:                'el_called_by',
  elAnsweredBy:              'el_answered_by',
  elCalledAt:                'el_called_at',
  elEmergency:               'el_emergency',
  elPlannedMedicine:         'el_planned_medicine',
  elUsedMedicine:            'el_used_medicine',
  elCount3mo:                'el_count_3mo',
  elDutyCountBeforeLeave:    'el_duty_count_before_leave',
  elKailangan:               'el_kailangan',
  elEvidence:                'el_evidence',
  el_attachment_url:         'el_attachment_url',
  // Vacation Leave
  vlLocationDuringLeave:     'vl_location_during_leave',
  vl_proof_ticket_url:       'vl_proof_ticket_url',
  // Paternity Leave
  pl_marriage_cert_url:      'pl_marriage_cert_url',
  // Maternity Leave
  ml_birth_cert_url:         'ml_birth_cert_url',
  // Training Leave
  tlCourseType:              'tl_course_type',
  tlTrainingSchool:          'tl_training_school',
  tl_attachment_url:         'tl_attachment_url',
  // AWOL Verified
  awol_attachment_url:       'awol_attachment_url',
  // Under Investigation
  uiDeviation:               'ui_deviation',
  uiRecommendedReturnDate:   'ui_recommended_return_date',
  ui_explanation_url:        'ui_explanation_url',
  ui_ias_url:                'ui_ias_url',
  ui_others_url:             'ui_others_url',
  // Suspension
  suspDeviation:             'susp_deviation',
  suspReturnAfter:           'susp_return_after',
  // On Duty Borrowed
  borrowedToDetachmentId:    'borrowed_to_detachment_id',
  // Request Back to Duty
  rbtdLeaveType:             'rbtd_leave_type',
  rbtdLeaveStart:            'rbtd_leave_start',
  rbtdLeaveEnd:              'rbtd_leave_end',
  rbtdLeaveReason:           'rbtd_leave_reason',
  rbtdDutyCountBeforeLeave:  'rbtd_duty_count_before_leave',
  rbtdSlElCount30d:          'rbtd_sl_el_count_30d',
  rbtdTimeTextedSupv:        'rbtd_time_texted_supv',
  rbtdTimeCalledSupv:        'rbtd_time_called_supv',
  rbtdThirdDayUpdateCount:   'rbtd_third_day_update_count',
  rbtdProofPresented:        'rbtd_proof_presented',
  rbtdViolation:             'rbtd_violation',
  rbtdRecommendation:        'rbtd_recommendation',
  rbtd_attachment_url:       'rbtd_attachment_url',
  // RBTD policy-screening criteria (snake_case keys = column names).
  rbtd_texted_supv:          'rbtd_texted_supv',
  rbtd_texted_person_name:   'rbtd_texted_person_name',
  rbtd_texted_attachment_url: 'rbtd_texted_attachment_url',
  rbtd_called_supv:          'rbtd_called_supv',
  rbtd_called_person_name:   'rbtd_called_person_name',
  rbtd_called_attachment_url: 'rbtd_called_attachment_url',
  rbtd_proof_presented_bool: 'rbtd_proof_presented_bool',
  rbtd_proof_attachment_url: 'rbtd_proof_attachment_url',
  // Shared leave-screening criteria (SL/EL/Pat/Mat).
  scr_texted_supv:           'scr_texted_supv',
  scr_texted_at:             'scr_texted_at',
  scr_texted_person:         'scr_texted_person',
  scr_texted_attachment_url: 'scr_texted_attachment_url',
  scr_called_supv:           'scr_called_supv',
  scr_called_at:             'scr_called_at',
  scr_called_person:         'scr_called_person',
  scr_called_attachment_url: 'scr_called_attachment_url',
  scr_proof_presented:       'scr_proof_presented',
  scr_proof_attachment_url:  'scr_proof_attachment_url',
  // Assignment Order / For Interview / For OJT
  aoReportTime:              'ao_report_time',
  aoShift:                   'ao_shift',
  aoFirearmKind:             'ao_firearm_kind',
  aoFirearmMakeCal:          'ao_firearm_make_cal',
  aoFirearmSerial:           'ao_firearm_serial',
  aoFirearmLicValidity:      'ao_firearm_lic_validity',
  // JSONB
  recalledGuardData:         'recalled_guard_data',
  extendedGuardData:         'extended_guard_data',
}

// The columns updateMovementReport (the full report-edit form) writes besides the typed-form ones; it builds its patch by hand, not from the maps above.
export const REPORT_EDIT_COLUMNS = [
  'movement_type', 'detachment_id', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'exit_sub_reason', 'desirable', 'may_reapply',
] as const

/** Every column an edit action can put in the patch sent to gm_edit_movement. */
export function editablePatchColumns(): string[] {
  const reachable = new Set<string>(REPORT_EDIT_COLUMNS)
  for (const keys of Object.values(TYPED_FORM_FIELDS)) {
    for (const key of keys) {
      const col = FORM_TO_COLUMN[key]
      if (col) reachable.add(col)
    }
  }
  return [...reachable].sort()
}
