// Data-minimization allowlist for the PUBLIC, no-login Inspection share view.
// SECURITY GATE: only the fields below ever reach a client. Adding a field here
// exposes it publicly — change with review. This allowlist is PER-RESOURCE (it is
// NOT the UIR or CI allowlist). See docs/superpowers/specs/2026-06-24-inspection-public-share-design.md §5.
// TWO shapes: SP (guard-performance inspection) and DET (detachment compliance inspection).

// ─── Shared embed types ───────────────────────────────────────────────────────

type ClientEmbed = {
  name: string | null
  logo_url: string | null
  logo_public: boolean | null
} | null

type DetachmentEmbed = {
  name: string | null
  clients?: ClientEmbed
} | null

type SaEmbed = {
  full_name: string | null
} | null

// ─── SP shape ─────────────────────────────────────────────────────────────────

/** A raw sa_inspections_sp (or sa_inspections_planet_sports_sp) row as fetched for the public
 *  reader. Includes all columns (allowlisted + internal) so the leak test can verify drops. */
export type RawSharedSpRow = {
  // Allowlisted columns
  inspection_ref: string | null
  overall_score: number | null
  submitted_at: string | null
  guard_name: string | null
  travel_time_mins: number | null
  time_spent_mins: number | null
  visit_date: string | null
  end_date: string | null
  start_time: string | null
  end_time: string | null
  time_since_last_activity_mins: number | null
  latitude: number | null
  longitude: number | null
  photo_url: string | null
  bearing_rating: number | null
  uniform_appearance_rating: number | null
  alertness_rating: number | null
  politeness_rating: number | null
  cellphone_compliance_rating: number | null
  uir_rating: number | null
  critical_incident_rating: number | null
  attendance_rating: number | null
  logbook_rating: number | null
  uniform_hygiene_deviations: Array<{ type: string; note: string }> | null
  travel_path_signed: boolean | null
  travel_paths_completed_count: number | null
  health_declaration_required: boolean | null
  health_declaration_done: boolean | null
  opening_closing_required: boolean | null
  opening_closing_checklist_done: boolean | null
  lfo_compliant: boolean | null
  tickler_policy_compliant: boolean | null
  bag_inspection_compliant: boolean | null
  midnight_sales_violation: boolean | null
  parking_overstaying: boolean | null
  break_receipts_compliant: boolean | null
  generator_set_ok: boolean | null
  alarm_backdoor_ok: boolean | null
  parking_monitored: boolean | null
  drive_thru_present: boolean | null
  drive_thru_checked: boolean | null
  cctv_defective_count: number | null
  dvr_defective_count: number | null
  parking_slots_count: number | null
  rm_mic_on_duty: boolean | null
  rm_mic_name: string | null
  rm_mic_concerns: string | null
  sa_recommendation: string | null
  // Embeds (derive location_name, sa_name, client co-brand)
  security_assistants: SaEmbed
  detachments: DetachmentEmbed
  // Internal fields — included in type so leak tests can prove they're dropped
  // (cast through `as any` in rawWithEverythingSp() in tests)
}

/** Exactly the fields a public client may see for an SP inspection. No internal IDs,
 *  review/approval chain, PII (guard hometown, manager contact), or scope ids. */
export type PublicInspectionSp = {
  inspection_ref: string | null
  overall_score: number | null
  submitted_at: string | null
  location_name: string | null
  sa_name: string | null
  guard_name: string | null
  client_name: string | null
  client_logo_url: string | null
  travel_time_mins: number | null
  time_spent_mins: number | null
  visit_date: string | null
  end_date: string | null
  start_time: string | null
  end_time: string | null
  time_since_last_activity_mins: number | null
  latitude: number | null
  longitude: number | null
  photo_path: string | null
  bearing_rating: number | null
  uniform_appearance_rating: number | null
  alertness_rating: number | null
  politeness_rating: number | null
  cellphone_compliance_rating: number | null
  uir_rating: number | null
  critical_incident_rating: number | null
  attendance_rating: number | null
  logbook_rating: number | null
  uniform_hygiene_deviations: Array<{ type: string; note: string }> | null
  travel_path_signed: boolean | null
  travel_paths_completed_count: number | null
  health_declaration_required: boolean | null
  health_declaration_done: boolean | null
  opening_closing_required: boolean | null
  opening_closing_checklist_done: boolean | null
  lfo_compliant: boolean | null
  tickler_policy_compliant: boolean | null
  bag_inspection_compliant: boolean | null
  midnight_sales_violation: boolean | null
  parking_overstaying: boolean | null
  break_receipts_compliant: boolean | null
  generator_set_ok: boolean | null
  alarm_backdoor_ok: boolean | null
  parking_monitored: boolean | null
  drive_thru_present: boolean | null
  drive_thru_checked: boolean | null
  cctv_defective_count: number | null
  dvr_defective_count: number | null
  parking_slots_count: number | null
  rm_mic_on_duty: boolean | null
  rm_mic_name: string | null
  rm_mic_concerns: string | null
  sa_recommendation: string | null
}

export function minimizeInspectionSpForPublic(row: RawSharedSpRow): PublicInspectionSp {
  const client = row.detachments?.clients ?? null
  const consented = !!client?.logo_public
  return {
    inspection_ref: row.inspection_ref ?? null,
    overall_score: row.overall_score ?? null,
    submitted_at: row.submitted_at ?? null,
    location_name: row.detachments?.name ?? null,
    sa_name: row.security_assistants?.full_name ?? null, // NAME ONLY — no id
    guard_name: row.guard_name ?? null,
    client_name: consented ? (client?.name ?? null) : null,
    client_logo_url: consented && client?.logo_url ? client.logo_url : null,
    travel_time_mins: row.travel_time_mins ?? null,
    time_spent_mins: row.time_spent_mins ?? null,
    visit_date: row.visit_date ?? null,
    end_date: row.end_date ?? null,
    start_time: row.start_time ?? null,
    end_time: row.end_time ?? null,
    time_since_last_activity_mins: row.time_since_last_activity_mins ?? null,
    latitude: row.latitude ?? null,
    longitude: row.longitude ?? null,
    photo_path: row.photo_url ?? null,
    bearing_rating: row.bearing_rating ?? null,
    uniform_appearance_rating: row.uniform_appearance_rating ?? null,
    alertness_rating: row.alertness_rating ?? null,
    politeness_rating: row.politeness_rating ?? null,
    cellphone_compliance_rating: row.cellphone_compliance_rating ?? null,
    uir_rating: row.uir_rating ?? null,
    critical_incident_rating: row.critical_incident_rating ?? null,
    attendance_rating: row.attendance_rating ?? null,
    logbook_rating: row.logbook_rating ?? null,
    uniform_hygiene_deviations: row.uniform_hygiene_deviations ?? null,
    travel_path_signed: row.travel_path_signed ?? null,
    travel_paths_completed_count: row.travel_paths_completed_count ?? null,
    health_declaration_required: row.health_declaration_required ?? null,
    health_declaration_done: row.health_declaration_done ?? null,
    opening_closing_required: row.opening_closing_required ?? null,
    opening_closing_checklist_done: row.opening_closing_checklist_done ?? null,
    lfo_compliant: row.lfo_compliant ?? null,
    tickler_policy_compliant: row.tickler_policy_compliant ?? null,
    bag_inspection_compliant: row.bag_inspection_compliant ?? null,
    midnight_sales_violation: row.midnight_sales_violation ?? null,
    parking_overstaying: row.parking_overstaying ?? null,
    break_receipts_compliant: row.break_receipts_compliant ?? null,
    generator_set_ok: row.generator_set_ok ?? null,
    alarm_backdoor_ok: row.alarm_backdoor_ok ?? null,
    parking_monitored: row.parking_monitored ?? null,
    drive_thru_present: row.drive_thru_present ?? null,
    drive_thru_checked: row.drive_thru_checked ?? null,
    cctv_defective_count: row.cctv_defective_count ?? null,
    dvr_defective_count: row.dvr_defective_count ?? null,
    parking_slots_count: row.parking_slots_count ?? null,
    rm_mic_on_duty: row.rm_mic_on_duty ?? null,
    rm_mic_name: row.rm_mic_name ?? null,
    rm_mic_concerns: row.rm_mic_concerns ?? null,
    sa_recommendation: row.sa_recommendation ?? null,
  }
}

// ─── DET shape ────────────────────────────────────────────────────────────────

/** A raw sa_inspections_det (or sa_inspections_planet_sports_det) row as fetched for the public
 *  reader. Includes all columns (allowlisted + internal) so the leak test can verify drops. */
export type RawSharedDetRow = {
  // Allowlisted columns
  submitted_at: string | null
  /** Visit date span (20261218100000); null on an undated legacy row. time_in / time_out are its clock times. */
  visit_date?: string | null
  end_date?: string | null
  time_in: string | null
  time_out: string | null
  travel_time_mins: number | null
  time_spent_mins: number | null
  cellphone_policy_ok: boolean | null
  firearms_policy_ok: boolean | null
  uniform_haircut_ok: boolean | null
  biometrics_ok: boolean | null
  logbook_recording_ok: boolean | null
  ddo_license_ok: boolean | null
  guard_post_jd_ok: boolean | null
  key_handling_ok: boolean | null
  frisking_policy_ok: boolean | null
  guard_mounting_ok: boolean | null
  forecast_schedule_ok: boolean | null
  accessibility_form_ok: boolean | null
  manpower_tracker_ok: boolean | null
  guard_list_ok: boolean | null
  post_rotation_ok: boolean | null
  shift_rotation_ok: boolean | null
  mdbdo_ratio_ok: boolean | null
  vehicle_stat_report_ok: boolean | null
  viber_text_formats_ok: boolean | null
  client_reports_ok: boolean | null
  egts_chips_ok: boolean | null
  motorcycle_standard_ok: boolean | null
  agency_equipment_ok: boolean | null
  client_equipment_ok: boolean | null
  guard_appraisal_done: boolean | null
  security_hazards_notes: string | null
  total_violations: number | null
  remarks: string | null
  latitude: number | null
  longitude: number | null
  photo_url: string | null
  // Embeds (derive location_name, sa_name, client co-brand)
  security_assistants: SaEmbed
  detachments: DetachmentEmbed
  // Internal fields — included in type so leak tests can prove they're dropped
  // (cast through `as any` in rawWithEverythingDet() in tests)
}

/** Exactly the fields a public client may see for a DET inspection. No internal IDs,
 *  review/approval chain, internal timestamp, or scope ids. DET has no inspection_ref
 *  or overall_score column. */
export type PublicInspectionDet = {
  submitted_at: string | null
  location_name: string | null
  sa_name: string | null
  client_name: string | null
  client_logo_url: string | null
  visit_date: string | null
  end_date: string | null
  time_in: string | null
  time_out: string | null
  travel_time_mins: number | null
  time_spent_mins: number | null
  cellphone_policy_ok: boolean | null
  firearms_policy_ok: boolean | null
  uniform_haircut_ok: boolean | null
  biometrics_ok: boolean | null
  logbook_recording_ok: boolean | null
  ddo_license_ok: boolean | null
  guard_post_jd_ok: boolean | null
  key_handling_ok: boolean | null
  frisking_policy_ok: boolean | null
  guard_mounting_ok: boolean | null
  forecast_schedule_ok: boolean | null
  accessibility_form_ok: boolean | null
  manpower_tracker_ok: boolean | null
  guard_list_ok: boolean | null
  post_rotation_ok: boolean | null
  shift_rotation_ok: boolean | null
  mdbdo_ratio_ok: boolean | null
  vehicle_stat_report_ok: boolean | null
  viber_text_formats_ok: boolean | null
  client_reports_ok: boolean | null
  egts_chips_ok: boolean | null
  motorcycle_standard_ok: boolean | null
  agency_equipment_ok: boolean | null
  client_equipment_ok: boolean | null
  guard_appraisal_done: boolean | null
  security_hazards_notes: string | null
  total_violations: number | null
  remarks: string | null
  latitude: number | null
  longitude: number | null
  photo_path: string | null
}

export function minimizeInspectionDetForPublic(row: RawSharedDetRow): PublicInspectionDet {
  const client = row.detachments?.clients ?? null
  const consented = !!client?.logo_public
  return {
    submitted_at: row.submitted_at ?? null,
    location_name: row.detachments?.name ?? null,
    sa_name: row.security_assistants?.full_name ?? null, // NAME ONLY — no id
    client_name: consented ? (client?.name ?? null) : null,
    client_logo_url: consented && client?.logo_url ? client.logo_url : null,
    visit_date: row.visit_date ?? null,
    end_date: row.end_date ?? null,
    time_in: row.time_in ?? null,
    time_out: row.time_out ?? null,
    travel_time_mins: row.travel_time_mins ?? null,
    time_spent_mins: row.time_spent_mins ?? null,
    cellphone_policy_ok: row.cellphone_policy_ok ?? null,
    firearms_policy_ok: row.firearms_policy_ok ?? null,
    uniform_haircut_ok: row.uniform_haircut_ok ?? null,
    biometrics_ok: row.biometrics_ok ?? null,
    logbook_recording_ok: row.logbook_recording_ok ?? null,
    ddo_license_ok: row.ddo_license_ok ?? null,
    guard_post_jd_ok: row.guard_post_jd_ok ?? null,
    key_handling_ok: row.key_handling_ok ?? null,
    frisking_policy_ok: row.frisking_policy_ok ?? null,
    guard_mounting_ok: row.guard_mounting_ok ?? null,
    forecast_schedule_ok: row.forecast_schedule_ok ?? null,
    accessibility_form_ok: row.accessibility_form_ok ?? null,
    manpower_tracker_ok: row.manpower_tracker_ok ?? null,
    guard_list_ok: row.guard_list_ok ?? null,
    post_rotation_ok: row.post_rotation_ok ?? null,
    shift_rotation_ok: row.shift_rotation_ok ?? null,
    mdbdo_ratio_ok: row.mdbdo_ratio_ok ?? null,
    vehicle_stat_report_ok: row.vehicle_stat_report_ok ?? null,
    viber_text_formats_ok: row.viber_text_formats_ok ?? null,
    client_reports_ok: row.client_reports_ok ?? null,
    egts_chips_ok: row.egts_chips_ok ?? null,
    motorcycle_standard_ok: row.motorcycle_standard_ok ?? null,
    agency_equipment_ok: row.agency_equipment_ok ?? null,
    client_equipment_ok: row.client_equipment_ok ?? null,
    guard_appraisal_done: row.guard_appraisal_done ?? null,
    security_hazards_notes: row.security_hazards_notes ?? null,
    total_violations: row.total_violations ?? null,
    remarks: row.remarks ?? null,
    latitude: row.latitude ?? null,
    longitude: row.longitude ?? null,
    photo_path: row.photo_url ?? null,
  }
}

// ─── Photo URL helper ─────────────────────────────────────────────────────────

/** Resolve a stored media path to a public URL (photos bucket is public).
 *  Absolute URLs pass through. `supabaseUrl` = NEXT_PUBLIC_SUPABASE_URL.
 *  Note: inspection photo_url values are typically already full public URLs
 *  (pass-through); bare paths are resolved for defensive completeness. */
export function publicInspectionPhotoUrl(path: string, supabaseUrl: string): string {
  if (path.startsWith('http')) return path
  return `${supabaseUrl.replace(/\/$/, '')}/storage/v1/object/public/photos/${path}`
}
