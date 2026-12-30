export type SoundoffType   = 'start' | 'end' | 'day_off'
export type SoundoffShift  = 'DS' | 'NS'
export type SASoundoffStatus = 'on_duty' | 'day_off'

export interface SaSoundoff {
  id: string
  sa_id: string
  submitted_by: string
  status: SASoundoffStatus
  shift: SoundoffShift
  type: SoundoffType
  latitude: number | null
  longitude: number | null
  submitted_at: string
}

export interface GuardSoundoff {
  id: string
  guard_id: string
  submitted_by: string
  store_id: string | null
  detachment_id: string | null
  shift: SoundoffShift | null
  type: SoundoffType
  hours_rendered: number | null
  photo_url: string | null
  latitude: number | null
  longitude: number | null
  submitted_at: string
}

export type ReviewStatus = 'pending' | 'reviewed' | 'approved'

// UIR-specific review status (4-stage approval workflow)
export type UirReviewStatus = 'pending' | 'for_revision' | 'rejected' | 'approved'

export type UniformHygieneDeviation = { type: 'haircut' | 'uniform'; note: string }

export interface SaInspectionSP {
  id: string
  sa_id: string | null
  submitted_by: string
  store_id: string | null
  review_status: ReviewStatus
  reviewer_notes: string | null
  inspection_ref: string | null
  overall_score: number | null
  guard_id: string | null
  guard_name: string | null
  guard_cellphone_type: string | null
  place_of_origin: string | null
  travel_time_mins: number | null
  start_time: string | null
  end_time: string | null
  // PHT dates of the store visit (migration 20261104120000). Both NULL = legacy row (payroll credits the submit time).
  // Optional so older fixtures and legacy-shaped inserts stay valid; the DB CHECK sp_visit_span_valid is the real rule.
  visit_date?: string | null
  end_date?: string | null
  time_since_last_activity_mins: number | null
  bearing_rating: number | null
  uniform_hygiene_deviations: UniformHygieneDeviation[]
  uniform_appearance_rating: number | null
  alertness_rating: number | null
  politeness_rating: number | null
  cellphone_compliance_rating: number | null
  uir_last_datetime: string | null
  uir_rating: number | null
  critical_incident_rating: number | null
  attendance_rating: number | null
  logbook_rating: number | null
  travel_path_signed: boolean
  travel_paths_completed_count: number | null
  health_declaration_required: boolean
  health_declaration_done: boolean
  opening_closing_required: boolean
  opening_closing_checklist_done: boolean
  lfo_compliant: boolean
  tickler_policy_compliant: boolean
  bag_inspection_compliant: boolean
  midnight_sales_violation: boolean
  parking_overstaying: boolean
  break_receipts_compliant: boolean
  generator_set_ok: boolean
  alarm_backdoor_ok: boolean
  cctv_defective_count: number | null
  dvr_defective_count: number | null
  parking_monitored: boolean
  drive_thru_present: boolean
  drive_thru_checked: boolean
  parking_slots_count: number | null
  time_spent_mins: number | null
  rm_mic_on_duty: boolean
  rm_mic_name: string | null
  rm_mic_contact: string | null
  rm_mic_concerns: string | null
  sa_recommendation: string | null
  photo_url: string | null
  latitude: number | null
  longitude: number | null
  submitted_at: string
}

/** What a SELECT returns from sa_inspections_sp / sa_inspections_planet_sports_sp. `inspected_at` (migration 20261105100000) is a
 *  GENERATED column: the visit START (visit_date + start_time, PHT) for a dated row, submitted_at for a legacy row. Use it, not
 *  submitted_at, for "when was this store last inspected". Never write it (INSERT/UPDATE naming it fails with SQLSTATE 428C9),
 *  which is why it lives here and not on SaInspectionSP (the write shape). */
export type SaInspectionSPRow = SaInspectionSP & { inspected_at: string }

// -------------------------------------------------------
// Plan 5: Incident Reports
// -------------------------------------------------------

export type RiskCategory = 'blue' | 'red' | 'orange' | 'green'

export const RISK_CATEGORY_LABELS: Record<RiskCategory, string> = {
  blue:   'Code Blue — Highly Critical',
  red:    'Code Red — High Risk',
  orange: 'Code Orange — Medium Risk',
  green:  'Code Green — Low Risk',
}

export const RISK_CATEGORY_SHORT: Record<RiskCategory, string> = {
  blue:   'Code Blue',
  red:    'Code Red',
  orange: 'Code Orange',
  green:  'Code Green',
}

/**
 * Solid band colour per risk category, as a literal hex.
 *
 * Shared by the incident email (which can't use Tailwind classes — inline CSS
 * only) and the in-app incident header, so a report looks like the same
 * document in both places. Severity order is the app's own: **Code Blue is the
 * most critical**, so it carries an alert colour, not a calm one.
 */
export const RISK_BAND_HEX: Record<RiskCategory, string> = {
  blue:   '#1d4ed8',
  red:    '#b91c1c',
  orange: '#c2410c',
  green:  '#15803d',
}

/**
 * The three 1–10 assessment scales on the critical-incident form. One source
 * of truth for the filing form, the edit form and the incident email so the
 * scale wording can never drift between what the SA answered and what the
 * client reads.
 */
export const INCIDENT_RATING_SCALES = {
  criticality: { label: 'Criticality',           scale: '1 = Minor, 10 = Extremely critical' },
  agency:      { label: 'Agency response',       scale: '1 = No response from Eagle Watch, 10 = Fully engaged and in control' },
  guard:       { label: 'Guard controllability', scale: '1 = Nothing the guard could have done, 10 = Entirely within the guard\'s control' },
} as const

export type IncidentRatingKey = keyof typeof INCIDENT_RATING_SCALES

/** One line per value, index 0 = rating 1. Shown as the option title on each
 *  RatingSelector button and in the "What do the numbers mean?" popover. The
 *  owner may reword these; keep exactly ten per scale (types/reports.test.ts). */
export const INCIDENT_RATING_ANCHORS: Record<IncidentRatingKey, readonly string[]> = {
  criticality: [
    'Trivial, no loss',
    'Minor nuisance',
    'Minor loss, handled on site',
    'Moderate loss or disruption',
    'Police or medical involved, no injury',
    'Injury or notable loss',
    'Serious injury or major loss',
    'Threat to life or major theft',
    'Severe: weapon, fire, robbery',
    'Extremely critical: death or catastrophic loss',
  ],
  agency: [
    'No response',
    'Acknowledged only',
    'Responded after the fact',
    'Responded late',
    'Responded with limited help',
    'Attended and assisted',
    'Attended promptly and assisted',
    'Led the response on site',
    'Led and coordinated with client and police',
    'Fully engaged and in control throughout',
  ],
  guard: [
    'Nothing the guard could have done',
    'Almost nothing the guard could have done',
    'Could have delayed it',
    'Could have reduced the loss',
    'Partly preventable with normal vigilance',
    'Preventable by following standard procedure',
    'Clearly preventable, procedure not followed',
    'The guard\'s inaction allowed it',
    'The guard\'s action caused it',
    'Entirely within the guard\'s control',
  ],
}

export const RISK_CATEGORY_COLORS: Record<RiskCategory, string> = {
  blue:   'bg-blue-100 border-blue-400 text-blue-800',
  red:    'bg-red-100 border-red-400 text-red-800',
  orange: 'bg-orange-100 border-orange-400 text-orange-800',
  green:  'bg-green-100 border-green-400 text-green-800',
}

export const INCIDENT_TYPES_BY_CATEGORY: Record<RiskCategory, Array<{ label: string; code: string }>> = {
  blue: [
    { label: 'Robbery', code: 'R' },
    { label: 'Bomb Threat', code: 'BT' },
    { label: 'Car Napping', code: 'C' },
    { label: 'Possession of Deadly Weapon', code: 'PDW/IPDW' },
    { label: 'Threat', code: 'TRT' },
    { label: 'Shooting Incident', code: '' },
    { label: 'Abduction', code: '' },
    { label: 'Stampede', code: '' },
    { label: 'Military Takeover', code: '' },
    { label: 'Bomb Explosion', code: '' },
    { label: 'Fire (Major)', code: '' },
    { label: 'Earthquake', code: '' },
    { label: 'Major Rallies / Demonstration / Strikes', code: '' },
    { label: 'Typhoon Signal No. 2-4', code: '' },
    { label: 'Heavy Rain Causing Flood', code: '' },
    { label: 'Major Leaks / Flooding', code: '' },
    { label: 'Deliberate Lost / Damaged Lock & Keys', code: '' },
  ],
  red: [
    { label: 'Alarm / Electronic System', code: 'ALM/EAS' },
    { label: 'CCTV', code: 'CT/CCTV' },
    { label: 'Lock and Keys', code: 'L&K/LAK' },
    { label: 'Defective Equipment / Security Hardware', code: 'DE/DEE' },
    { label: 'Fire Extinguisher', code: 'FE' },
    { label: 'Fake Bill Detector', code: 'FBD' },
    { label: 'Traffic / Drive Thru Parking', code: 'TDP' },
    { label: 'Slip and Falls', code: 'SAF' },
    { label: 'Burns', code: 'E' },
    { label: 'Fire', code: 'F' },
    { label: 'Other Accident', code: 'DA' },
    { label: 'Rider Accident', code: 'RA' },
    { label: 'Vehicular Accident', code: 'VA' },
    { label: 'Managers Theft', code: 'MT' },
    { label: 'Employees Theft', code: 'ET' },
    { label: 'Salisi Complain', code: 'SC' },
    { label: 'Bukas Kotse', code: 'BK' },
    { label: 'Drugs & Alcohol', code: 'DAI' },
    { label: 'Harassment', code: 'H' },
    { label: 'Challenging to Fight', code: 'CTF' },
    { label: 'Physical Injuries', code: 'PI' },
    { label: 'Pilferage', code: 'PL' },
    { label: 'Salisi Incident', code: '' },
    { label: 'Sexual Harassment Cases', code: '' },
    { label: 'Breakdown of Major Equipment', code: '' },
    { label: 'Brownout with Genset Power', code: '' },
    { label: 'Small Rallies / Demonstrations / Strikes', code: '' },
    { label: 'Tropical Depression & Typhoon Signal No. 1', code: '' },
    { label: 'Lost / Damaged Lock & Keys', code: '' },
  ],
  orange: [
    { label: 'Cash Short', code: 'CS' },
    { label: 'Cash Over', code: 'CO' },
    { label: 'Cash Control Violation', code: 'CCV' },
    { label: 'Loitering / Overstaying', code: 'L/O' },
    { label: 'Uniform Violation', code: 'UV' },
    { label: 'Bag Inspection Violation', code: 'BIV' },
    { label: 'Fake Bill Procedure Violation', code: 'FBD/FBV' },
    { label: 'No Issuance of Transfer Ticket', code: 'NIT/NITT' },
    { label: 'Backdoor Policy Violation', code: 'BPV' },
    { label: 'Violation MC Keys', code: 'VKY/VKEYS' },
    { label: 'Violation Midnight Sales', code: 'VMS' },
    { label: 'Lost and Found', code: 'LAF' },
    { label: 'Cooler Freezer Violation', code: 'CFV' },
    { label: 'Stockroom Violation', code: 'SV' },
    { label: 'None Issuance of Receipt', code: 'NIR' },
    { label: 'Unlocked Storage Areas', code: 'USA' },
    { label: 'Lightings', code: 'L' },
    { label: 'Budol-Budol', code: 'BB' },
    { label: 'Entrapment Operations', code: 'EO' },
    { label: 'Security Policy Violations', code: '' },
    { label: 'Breakdown of Minor Equipment', code: '' },
  ],
  green: [
    { label: 'Eating on Duty', code: 'EoD' },
    { label: 'Past UTD', code: 'PUTD/UTD' },
    { label: '8McDo Waste', code: '8MW' },
    { label: 'Temporary Store Close', code: 'TSC' },
    { label: 'Unlogged / Unrecorded Waste', code: 'UW' },
    { label: 'Waste', code: 'W' },
    { label: 'Bank Pickup Incident', code: 'BPO' },
    { label: 'Employee Meal Violation', code: 'EMV' },
    { label: 'Late Store Opening', code: 'LSO' },
    { label: 'Food Service Customer Complaint', code: 'FDS/FSCC' },
    { label: 'Tardiness', code: 'T' },
    { label: 'Using Cellphone while on Duty', code: 'UCO' },
    { label: 'Havi Delivery', code: 'HF' },
    { label: 'LFO / Party Food', code: 'LFO' },
    { label: 'Dial 8 Case', code: 'D8C' },
    { label: 'Drive Thru Procedures', code: 'DTP' },
    { label: 'Garbage Collection Disposal', code: 'FCD' },
    { label: 'Customer Complaints', code: '' },
    { label: 'Operational Policy Violation', code: '' },
    { label: 'Other Information', code: 'OI' },
  ],
}

export type IncidentStatus = 'unresolved' | 'resolved' | 'email_sent'

export interface SaCriticalIncident {
  id: string
  sa_id: string
  submitted_by: string
  store_id: string | null
  detachment_id: string | null
  status: IncidentStatus
  review_status: ReviewStatus
  reviewer_id: string | null
  reviewer_notes: string | null
  reviewed_at: string | null
  approved_by: string | null
  approved_at: string | null
  risk_category: RiskCategory
  incident_type: string | null
  incident_date: string
  who_text: string | null
  what_text: string | null
  when_text: string | null
  where_text: string | null
  why_text: string | null
  how_text: string | null
  investigation_result: string | null
  actions_taken: string | null
  recommendation: string | null
  agency_notified: boolean
  guard_controllable: boolean
  criticality_rating: number | null
  agency_rating: number | null
  guard_rating: number | null
  photo_urls: string[]
  video_urls: string[]
  email_recipients: string | null
  latitude: number | null
  longitude: number | null
  created_at: string
  is_resolved: boolean
  resolved_at: string | null
  resolved_by: string | null
  resolution_notes: string | null
  cctv_requested: boolean
  cctv_given_to_police: boolean
  cctv_form_url: string | null
  incident_ref: string | null
  last_emailed_at: string | null
  last_emailed_by: string | null
  /** Snapshot of the last send. `shareLink` is present only when that email
   *  carried a public client share link (see ensureCiShareLinkForEmail). */
  last_email_recipients: {
    to?: string[]
    cc?: string[]
    bcc?: string[]
    /** Resend message id of this send — joins to email_delivery_events. Absent on pre-PR4 sends and dev no-op sends. */
    messageId?: string
    shareLink?: { expires_at: string }
  } | null
  /** Error from the most recent email send; null = last send OK. Surfaced on the Last Emailed card. */
  last_email_error: string | null
  /** Optional self-reported minutes spent responding — used for payroll idle-time insight. */
  time_spent_mins: number | null
  /** Case owner (profiles.id). Defaults to the filer at insert; null only when an admin clears it. */
  assigned_to: string | null
  assigned_at: string | null
  /** Who set assigned_to; null = system (filing default or backfill). */
  assigned_by: string | null
  /** Police-CCTV step dates, stamped by the ci_stamp_cctv_steps trigger. Null = date unknown. */
  cctv_requested_at: string | null
  cctv_form_uploaded_at: string | null
  cctv_given_at: string | null
  /** Internal staff visibility tier — publishes this ONE incident as an example
   *  case to a progressively wider audience: null = not shared,
   *  'admins_sa' = admins + SAs, or 'admins_sa_supervisors' = admins + SAs +
   *  supervisors. Admins always see every incident regardless, so no tier
   *  names them alone. This is NOT
   *  `ci_share_tokens` (the external, public, client-facing share link) — there
   *  is no token and no outside access here. Admin-only to set; stamped by the
   *  `trg_ci_guard_sharing` trigger. */
  shared_audience: 'admins_sa' | 'admins_sa_supervisors' | null
  shared_at: string | null
  /** Who last set shared_audience to a non-null value; null = never shared. */
  shared_by: string | null
  /** Optimistic-concurrency counter for the narrative fields (spec §3) — advances only on a real text change. */
  narrative_rev: number
}

export interface GuardUIR {
  id: string
  guard_id: string
  submitted_by: string
  store_id: string | null
  review_status: UirReviewStatus   // UIR-specific 4-stage workflow
  reviewer_id: string | null
  reviewer_notes: string | null
  reviewed_at: string | null
  incident_date: string
  incident_type: string | null
  risk_category: string | null
  who_text: string | null
  what_text: string | null
  when_text: string | null
  where_text: string | null
  why_text: string | null
  how_text: string | null
  actions_taken: string | null
  agency_notified: boolean
  guard_controllable: boolean | null
  photo_urls: string[]
  email_recipients: string | null
  latitude: number | null
  longitude: number | null
  created_at: string
  /** The guard's Submit tap (null on older rows: fall back to created_at). */
  filed_at?: string | null
  // New columns from migration 042:
  revision_count: number
  revised_at: string | null
  rejected_by: string | null
  rejected_at: string | null
  rejection_reason: string | null
  uir_ref: string | null
  approved_by: string | null
  approved_at: string | null
  /** Optimistic-concurrency counter for the narrative fields (spec §3) — advances only on a real text change. */
  narrative_rev: number
}

// -------------------------------------------------------
// Plan 6: Leave Management
// -------------------------------------------------------

export type LeaveType = 'emergency' | 'sick'
export type AcknowledgeStatus = 'pending' | 'acknowledged'
export type LeaveApplicationStatus = 'pending' | 'reviewed' | 'approved' | 'rejected'

export interface LeaveApplication {
  id: string
  guard_id: string
  submitted_by: string
  store_id: string | null
  review_status: LeaveApplicationStatus
  reviewer_id: string | null
  reviewer_notes: string | null
  reviewed_at: string | null
  leave_type: LeaveType
  leave_start: string
  leave_end: string
  reason: string | null
  contact_person: string | null
  contact_number: string | null
  contact_address: string | null
  doctor_name: string | null
  clinic_hospital: string | null
  diagnosis: string | null
  fit_to_work: boolean
  latitude: number | null
  longitude: number | null
  created_at: string
}

export interface Leave3rdDayStatus {
  id: string
  guard_id: string
  submitted_by: string
  review_status: AcknowledgeStatus
  reviewer_id: string | null
  reviewed_at: string | null
  leave_type: LeaveType
  report_date: string
  condition_update: string | null
  expected_return: string | null
  latitude: number | null
  longitude: number | null
  created_at: string
}

export interface BackToDutyRequest {
  id: string
  guard_id: string
  submitted_by: string
  review_status: AcknowledgeStatus
  reviewer_id: string | null
  reviewed_at: string | null
  return_date: string
  clearance_note: string | null
  fit_to_work: boolean
  latitude: number | null
  longitude: number | null
  created_at: string
}

export type Beyond12HoursType = 'beyond_12_hours' | 'unmanned_post'
/** initial = unknowns allowed ("To follow"); final = complete. A final report never goes back to initial. */
export type Beyond12Stage = 'initial' | 'final'
/** The two departments that each acknowledge a final report. */
export type Beyond12Dept = 'deployment' | 'manhour'
/** guard = the retired self-filing form (read-only legacy rows); supervisor = filed through beyond12_file. */
export type Beyond12FiledVia = 'guard' | 'supervisor'

export interface Beyond12Hours {
  id: string
  guard_id: string
  submitted_by: string
  store_id: string | null
  review_status: AcknowledgeStatus
  reviewer_id: string | null
  reviewed_at: string | null
  report_type: Beyond12HoursType
  incident_date: string
  start_time: string | null
  end_time: string | null
  reason: string | null
  latitude: number | null
  longitude: number | null
  created_at: string
  // Supervisor two-stage report (20261205100000). Every old guard-filed row reads stage 'final', filed_via 'guard' and null here.
  stage: Beyond12Stage
  filed_via: Beyond12FiledVia
  detachment_id: string | null
  shift: 'day' | 'night' | null
  post_assigned: string | null
  regular_end_at: string | null
  time_out_at: string | null
  recalled_guard_id: string | null
  recalled_at: string | null
  recalled_time_in_at: string | null
  recalled_duty_end_at: string | null
  unmanned_from_at: string | null
  hazard_pay: boolean | null
  reported_by_name: string | null
  /** "No guard was recalled" was answered (20270321100000); only ever true with all four recalled fields null. */
  no_guard_recalled: boolean
  finalized_at: string | null
  finalized_by: string | null
  deployment_ack_at: string | null
  deployment_ack_by: string | null
  manhour_ack_at: string | null
  manhour_ack_by: string | null
  /** Optimistic-concurrency stamp: pass the raw string back to beyond12_update / beyond12_acknowledge, never through Date. */
  updated_at: string
  duplicate_override: boolean
  // Audit stamps and the 24 h reminder marker (20261217100000). updated_by + edited_at = the last change through beyond12_update (show edited_at, never
  // updated_at); reopened_* = the LAST reopen; initial_reminder_at = when the Initial reminder was claimed.
  updated_by: string | null
  edited_at: string | null
  reopened_by: string | null
  reopened_at: string | null
  reopen_reason: string | null
  initial_reminder_at: string | null
}

// -------------------------------------------------------
// Plan 7: Accessibility Reports + DTR
// -------------------------------------------------------

export interface SaAccessibilityReport {
  id: string
  sa_id: string
  submitted_by: string
  store_id: string | null
  report_type: 'single_post' | 'detachment'
  review_status: ReviewStatus
  reviewer_id: string | null
  reviewer_notes: string | null
  reviewed_at: string | null
  ramp_present: boolean
  ramp_compliant: boolean
  parking_present: boolean
  parking_compliant: boolean
  restroom_present: boolean
  restroom_compliant: boolean
  signage_present: boolean
  signage_compliant: boolean
  elevator_present: boolean
  elevator_compliant: boolean
  overall_rating: number | null
  observations: string | null
  recommendations: string | null
  photo_url: string | null
  latitude: number | null
  longitude: number | null
  created_at: string
}

export interface AccessibilityReport {
  id: string
  employee_id: string
  submitted_by: string
  submitted_at: string
  contact_number: string | null
  civil_status: string | null
  address_line_1: string | null
  address_line_2: string | null
  city: string | null
  mode_of_transportation: string | null
  travel_time: string | null
  travel_time_to_detachment: string | null
  travel_time_home: string | null
  children_visit_frequency: string | null
  spouse_visit_frequency: string | null
  had_changes: boolean
  changed_fields: string[]
}

export interface DtrEntry {
  id: string
  guard_id: string
  store_id: string | null
  work_date: string
  time_in: string | null
  time_out: string | null
  hours_worked: number | null
  hours_rendered: number | null
  is_extension: boolean
  confirmed_by: string | null
  confirmed_at: string | null
  status: 'present' | 'absent' | 'day_off' | 'leave'
  created_at: string
  updated_at: string
}

export type DutyExtensionStatus = 'pending' | 'approved' | 'denied'

export interface DutyExtension {
  id: string
  guard_id: string
  submitted_by: string
  store_id: string | null
  detachment_id: string | null
  soundoff_id: string | null
  work_date: string
  prescribed_hours: number
  actual_hours: number
  extension_hours: number
  reason: string | null
  relief_arrived: boolean
  review_status: DutyExtensionStatus
  reviewer_id: string | null
  reviewed_at: string | null
  reviewer_notes: string | null
  created_at: string
}

export interface SaInspectionDet {
  id: string
  sa_id: string
  submitted_by: string
  detachment_id: string | null
  review_status: ReviewStatus
  reviewer_notes: string | null
  travel_time_mins: number | null
  visit_date: string | null
  end_date: string | null
  /** Generated: the visit start for a dated row, submitted_at for an undated one. */
  inspected_at: string | null
  time_in: string | null
  time_out: string | null
  time_spent_mins: number | null
  cellphone_policy_ok: boolean
  firearms_policy_ok: boolean
  uniform_haircut_ok: boolean
  biometrics_ok: boolean
  logbook_recording_ok: boolean
  ddo_license_ok: boolean
  guard_post_jd_ok: boolean
  key_handling_ok: boolean
  frisking_policy_ok: boolean
  guard_mounting_ok: boolean
  forecast_schedule_ok: boolean
  accessibility_form_ok: boolean
  manpower_tracker_ok: boolean
  guard_list_ok: boolean
  post_rotation_ok: boolean
  shift_rotation_ok: boolean
  mdbdo_ratio_ok: boolean
  vehicle_stat_report_ok: boolean
  viber_text_formats_ok: boolean
  client_reports_ok: boolean
  egts_chips_ok: boolean
  motorcycle_standard_ok: boolean
  agency_equipment_ok: boolean
  client_equipment_ok: boolean
  guard_appraisal_done: boolean
  security_hazards_notes: string | null
  total_violations: number
  remarks: string | null
  photo_url: string | null
  latitude: number | null
  longitude: number | null
  submitted_at: string
}
