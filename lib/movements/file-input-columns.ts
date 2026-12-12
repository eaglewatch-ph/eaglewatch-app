// The columns a single-filing row may carry, per movement type: the SQL twin is public.gm_input_columns('file', type) (migration 20270128120000_gm_filing_core.sql),
// which _gm_file_movement_core uses as its positive input list (#2900 PR 5). The list is the union of the keys the real call sites SERIALIZE: submitMovement's admin path
// (parseMovementPayload per type plus its photo_urls and training_warning), the AO quick-file row (buildAoQuickFileRow), the importer, the tracker backfill and the DAR relief
// action (all of them reach the database through submitMovement). Pinned both ways: lib/movements/__tests__/file-input-columns.test.ts runs the real builders and compares
// this list with the migration text, and supabase/tests/gm_filing_core.test.sql checks every listed column exists on the table and none is one the function owns.
// request_back_to_duty is not a filing type here (it applies no status; submitMovement inserts it as a plain pending row).

export const FILE_INPUT_TYPES = ["new_guard","for_interview","for_ojt","assignment_order","on_educational_leave","on_vacation_leave","on_paternity_leave","on_maternity_leave","on_201_completion_leave","on_training_leave","on_emergency_leave","on_sick_leave","under_investigation","suspended","awol_confirmed","awol_unverified","awol_notice_sent","awol_permanent","reserve","floating","quarantine","on_lockdown","no_transportation","on_duty_borrowed","backout","resigned","deceased","dismissed","swap_day_off","consecutive_day_off"] as const

const BASE = ["guard_id","detachment_id","movement_type","effective_date","expected_return","notes","reviewer_notes","shift","photo_urls","recalled_guard_data","extended_guard_data"] as const
const ATTACH = ["pl_marriage_cert_url","ml_birth_cert_url","vl_proof_ticket_url","tl_attachment_url","el_attachment_url","sl_attachment_url","ui_explanation_url","ui_ias_url","ui_others_url","awol_attachment_url"] as const
const SCR = ["scr_texted_supv","scr_texted_at","scr_texted_person","scr_texted_attachment_url","scr_called_supv","scr_called_at","scr_called_person","scr_called_attachment_url","scr_proof_presented","scr_proof_attachment_url"] as const
export const AO_QUICK_FILE_COLUMNS = ["ao_report_time","ao_shift","ao_sounded_off","ao_sounded_off_at","ao_sic_id","ao_firearm_kind","ao_firearm_make_cal","ao_firearm_serial","ao_firearm_lic_validity"] as const
const EXTRA: Record<string, readonly string[]> = {
  for_interview: [...AO_QUICK_FILE_COLUMNS, 'ao_control_no'],
  for_ojt: [...AO_QUICK_FILE_COLUMNS, 'ao_control_no'],
  assignment_order: ["ao_report_time","ao_shift","ao_sounded_off","ao_sounded_off_at","ao_sic_id","ao_firearm_kind","ao_firearm_make_cal","ao_firearm_serial","ao_firearm_lic_validity","ao_control_no","training_warning"],
  under_investigation: ["ui_deviation","ui_recommended_return_date"],
  suspended: ["susp_deviation","susp_return_after"],
  resigned: ["exit_sub_reason","desirable"],
  dismissed: ["exit_sub_reason","may_reapply"],
  backout: ["exit_sub_reason"],
  awol_permanent: ["exit_sub_reason"],
  awol_confirmed: ["exit_sub_reason"],
  on_sick_leave: ["sl_time_texted_supv","sl_time_called_supv","sl_called_by","sl_answered_by","sl_called_at","sl_sakit","sl_planned_medicine","sl_used_medicine","sl_count_3mo","sl_duty_count_before_leave","sl_kailangan","sl_evidence","scr_texted_supv","scr_texted_at","scr_texted_person","scr_texted_attachment_url","scr_called_supv","scr_called_at","scr_called_person","scr_called_attachment_url","scr_proof_presented","scr_proof_attachment_url"],
  on_emergency_leave: ["el_time_texted_supv","el_time_called_supv","el_called_by","el_answered_by","el_called_at","el_emergency","el_planned_medicine","el_used_medicine","el_count_3mo","el_duty_count_before_leave","el_kailangan","el_evidence","scr_texted_supv","scr_texted_at","scr_texted_person","scr_texted_attachment_url","scr_called_supv","scr_called_at","scr_called_person","scr_called_attachment_url","scr_proof_presented","scr_proof_attachment_url"],
  on_paternity_leave: [...SCR],
  on_maternity_leave: [...SCR],
  on_vacation_leave: ["vl_location_during_leave"],
  on_training_leave: ["tl_course_type","tl_training_school"],
  on_duty_borrowed: ["borrowed_to_detachment_id"],
}

/** The keys a row of this type may carry into the single filing, or null when the type cannot be filed through it. */
export function fileInputColumns(type: string): readonly string[] | null {
  if (!(FILE_INPUT_TYPES as readonly string[]).includes(type)) return null
  return [...BASE, ...ATTACH, ...(EXTRA[type] ?? [])]
}

// The columns a row may carry into gm_submit_movement (op 'submit' of gm_input_columns, migration 20270128150000_gm_submit_movement.sql): the keys submitMovement SERIALIZES
// (parseMovementPayload per type plus photo_urls, and training_warning on an assignment order). new_guard has none; every other type is its 'file' list without any ao_* column
// (ao_control_no stays the database's); request_back_to_duty has its own list. Pinned both ways by file-input-columns.test.ts.
export const RBTD_SUBMIT_COLUMNS = ["rbtd_attachment_url","rbtd_leave_type","rbtd_duty_count_before_leave","rbtd_sl_el_count_30d","rbtd_leave_start","rbtd_leave_end","rbtd_leave_reason","rbtd_time_texted_supv","rbtd_time_called_supv","rbtd_third_day_update_count","rbtd_proof_presented","rbtd_violation","rbtd_recommendation","rbtd_uniform_ppe_ok","rbtd_grooming_ok","rbtd_texted_supv","rbtd_texted_person_name","rbtd_texted_attachment_url","rbtd_called_supv","rbtd_called_person_name","rbtd_called_attachment_url","rbtd_proof_presented_bool","rbtd_proof_attachment_url","rbtd_ias_record_id","rbtd_guard_explanation_url","rbtd_eligible_hazard_pay","rbtd_atd_attachment_url","rbtd_return_to_office_at","rbtd_violation_count","rbtd_is_discipline_case"] as const

/** The keys a row of this type may carry into gm_submit_movement, or null when the type cannot be submitted there (new_guard, an unknown type). */
export function submitInputColumns(type: string): readonly string[] | null {
  if (type === 'new_guard') return null
  if (type === 'request_back_to_duty') return [...BASE, ...ATTACH, ...RBTD_SUBMIT_COLUMNS]
  const file = fileInputColumns(type)
  return file === null ? null : file.filter((c) => !c.startsWith('ao_'))
}
