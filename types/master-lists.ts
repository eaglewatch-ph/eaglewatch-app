// types/master-lists.ts

export type DetachmentStatus = 'operational' | 'single_post' | 'terminated'
export type RelieverRatio    = '4:1' | '5:1' | '6:1'
export type TimekeepingMode  = 'phone_soundoff' | 'biometrics'
export type SupervisorDayOff =
  | 'standard'
  | 'monday' | 'tuesday' | 'wednesday' | 'thursday'
  | 'friday' | 'saturday' | 'sunday'
export const SUPERVISOR_DAY_OFF_VALUES: SupervisorDayOff[] = [
  'standard','monday','tuesday','wednesday','thursday','friday','saturday','sunday',
]
export type StoreStatus      = 'active' | 'inactive'
export type GuardShift       = 'DS' | 'NS'

// -------------------------------------------------------
// Unified employee status (shared across guards/supervisors/SAs)
// -------------------------------------------------------
// 'office' is head-office / admin personnel (status `office_staff`). It has
// been a legal `employees.employee_type` value in the DB since
// 20260710083517_admin_training_office_staff.sql — it was simply missing from
// this union, which is why `employeeTypeFromPosition` had no way to return it
// and every admin profile save silently demoted the person to 'guard'.
export type EmployeeType = 'guard' | 'supervisor' | 'sa' | 'office'
export type EmployeeGender = 'male' | 'female'
export type EmployeeCivilStatus = 'single' | 'married' | 'widowed' | 'separated' | 'divorced'
export type EmploymentType = 'office_employee' | 'field_employee'

export type EmployeeStatus =
  // I. In Process
  | 'new_guard' | 'for_interview' | 'for_ojt'
  // II. Active
  | 'issued_assignment_order' | 'on_duty' | 'borrowed'
  // III.A On Leave
  | 'on_sick_leave' | 'on_emergency_leave' | 'on_vacation_leave' | 'on_maternity_leave'
  | 'on_paternity_leave' | 'on_201_completion_leave' | 'on_training_leave' | 'on_educational_leave'
  // III.B Discipline
  | 'under_investigation' | 'suspended' | 'awol_unverified' | 'awol_confirmed' | 'awol_notice_sent'
  // III.C Miscellaneous
  | 'reserve' | 'floating' | 'quarantine' | 'on_lockdown' | 'no_transportation'
  // IV. Permanently Inactive
  | 'deceased' | 'dismissed' | 'awol_permanent' | 'resigned' | 'backout'

// Legacy aliases — kept so existing code compiles
export type PersonnelStatus = EmployeeStatus
export type GuardStatus     = EmployeeStatus

export interface Client {
  id: string
  name: string
  created_at: string
  // DMC signature fields (Group F2)
  is_dmc_enabled: boolean
  signature_mode: 'paper' | 'digital' | 'both'
  dmc_portal_email: string | null
  dmc_portal_signatory_name: string | null
  // Logo pipeline (Map Program Track C)
  logo_url: string | null
  logo_public: boolean
  partner_since: string | null  // date string YYYY-MM-DD
  // Industry sectors (PR6f) — canonical set in lib/showcase/sectors.ts
  sectors: string[]
  // Client-level Critical Incident email recipients (PR6). A detachment
  // inherits these when its own client_email_recipients is empty; resolved
  // via lib/detachments/ci-recipients.ts:resolveCiRecipients (override-replaces).
  client_email_recipients: string[] | null
  // Standing CC / BCC defaults for this client's Critical Incident emails (PR3).
  // Unlike client_email_recipients these are NOT overridden by a site's own
  // list — they are client-wide policy addresses and apply to every incident
  // for this client. Channels are fixed (cc / bcc) and cannot be rerouted.
  client_email_cc: string[] | null
  client_email_bcc: string[] | null
  // DDO email pause: true = pause all this client's sites (sites can force-send
  // individually). null = not set / same as false.
  ddo_email_paused?: boolean | null
  ddo_auto_email_enabled?: boolean | null
  ddo_email_day?: number | null
  // Legacy "Client ID" from the old system (UI label "Client ID"). Named client_number, NOT client_id: client_id is
  // the uuid FK to clients everywhere else. Unique when set.
  client_number: number | null
  // At most one Client Group per company (client_groups, ON DELETE SET NULL).
  client_group_id: string | null
  // "UIRs required" switch: short-UIR days count only at clients with it ON, from `uirs_required_since` (the day it was
  // switched on; NULL = from the start). Written by updateClient (seed-gated); the since is set by the database.
  uirs_required?: boolean | null
  uirs_required_since?: string | null  // date string YYYY-MM-DD
}

export interface ClientGroup {
  id: string
  name: string
}

export interface StoreType {
  id: string
  name: string
  client_id: string | null
  created_at: string
}

// Day-of-month offsets that repeat every month (auto-recompute by date).
export interface PayrollBatch {
  id: string
  batch_number: number
  start_day: number          // 1-31: first day of payroll period
  end_day: number            // 1-31: last day of payroll period
  receive_hours_day: number  // 1-31: day DTR/hours must be submitted
  release_pay_day: number    // 1-31: day payroll is released
  active: boolean
  /** Days after a period ends before the nightly job closes it (0-60); null = the Settings default. */
  period_close_grace_days?: number | null
  created_at: string
}

export interface BillingBatch {
  id: string
  batch_number: number
  start_day: number
  end_day: number
  active: boolean
  created_at: string
}

export interface Detachment {
  id: string
  detachment_id: string | null
  /** The main detachment this one is part of (a sub-detachment); null for a main or stand-alone detachment. */
  parent_detachment_id: string | null
  /** The Eaglewatch main office. At most one; it has no main and no subs. */
  is_main_office: boolean
  name: string
  status: DetachmentStatus
  area: string | null           // 'NCR' | 'Luzon' | 'Visayas' | 'Mindanao'
  city: string                  // city like "QC", "Makati"
  client_id: string | null
  batch_id: string | null
  // Basic Info additions
  address_1: string | null
  address_2: string | null
  photo_url: string | null
  contact_number: string | null
  email: string | null
  // DDO email pause per-site override. true=pause, false=force-send (overrides
  // a paused client), null=inherit from client.
  ddo_email_paused?: boolean | null
  ddo_auto_email_enabled?: boolean | null
  ddo_email_day?: number | null
  shift_cutoff_time: string | null
  /** Client CONTRACT start — not when attendance filing began here. */
  start_date: string | null
  end_date: string | null
  /** First day this site filed guard attendance (DTR/sound-off) in the app.
   *  Distinct from start_date (contract) and dar_enabled_at (DAR rollout).
   *  Streak logic uses it to separate "site wasn't live yet" from "a filing
   *  was missed" — see duty_streak_start_evidence(). */
  dtr_filing_start_date?: string | null
  /** 'inferred' = auto-proposed from the earliest DTR row, not yet eyeballed;
   *  'confirmed' = a human reviewed it. */
  dtr_filing_start_source?: 'inferred' | 'confirmed' | null
  map_embed_url: string | null
  // Single-post-specific fields (null for regular detachments)
  store_type: string | null
  store_group: number | null
  store_code: string | null
  contact_name: string | null
  contact_position: string | null
  has_parking: boolean
  has_cctv: boolean
  has_alarm: boolean
  sa_name_raw: string | null
  duty_time_ds: string | null
  duty_time_ns: string | null
  duty_hrs_override: number | null
  duty_ds_start: string | null
  duty_ds_end: string | null
  duty_ns_start: string | null
  duty_ns_end: string | null
  ds_count: number
  ns_count: number
  out_count: number
  augment_count: number
  reliever_ratio: RelieverRatio
  // weekly authorized maximums — DS
  auth_ds_mon: number; auth_ds_tue: number; auth_ds_wed: number
  auth_ds_thu: number; auth_ds_fri: number; auth_ds_sat: number; auth_ds_sun: number
  // weekly authorized maximums — NS
  auth_ns_mon: number; auth_ns_tue: number; auth_ns_wed: number
  auth_ns_thu: number; auth_ns_fri: number; auth_ns_sat: number; auth_ns_sun: number
  // weekly reductions — DS
  red_ds_mon: number; red_ds_tue: number; red_ds_wed: number
  red_ds_thu: number; red_ds_fri: number; red_ds_sat: number; red_ds_sun: number
  // weekly reductions — NS
  red_ns_mon: number; red_ns_tue: number; red_ns_wed: number
  red_ns_thu: number; red_ns_fri: number; red_ns_sat: number; red_ns_sun: number
  // guard requirements
  height_req: string | null
  education_req: string | null
  uniform_type: string | null
  iot_required: boolean | null
  additional_req: string | null
  // master sheet check (20261227100500): height_req is the SG height; LG height shows only while lady_guard_required
  ppe_exposed: boolean | null
  ojt_allowance: boolean | null
  lady_guard_required: boolean | null
  lg_height_req: string | null
  final_interview_by: string | null
  // deployment
  primary_contact: string | null
  ojt_days: number | null
  min_years_experience: number | null
  final_interview_done: boolean
  client_email_recipients: string[]
  remarks: string | null
  // DAR & Timekeeping configuration (Phase 0 manhour audit)
  timekeeping_mode: TimekeepingMode
  md_bdo_pattern: RelieverRatio | null
  dar_submit_deadline_minutes: number
  // Supervisor day-off rule. Array of:
  //   'standard' = rotating equitable day-off
  //   'monday'..'sunday' = fixed weekday(s) — multi-select allowed
  // NULL = unset.
  supervisor_day_off: SupervisorDayOff[] | null
  // Map View geocoding (P1)
  latitude: number | null
  longitude: number | null
  geocode_precision: 'rooftop' | 'range' | 'approximate' | 'manual' | 'failed' | null
  geocode_source: 'google' | 'manual' | null
  geocoded_at: string | null
  geocode_stale: boolean
  geocode_query: string | null
  created_at: string
}

export interface Store {
  id: string
  name: string
  area: string
  client_id: string | null
  store_type_id: string | null
  detachment_id: string | null
  batch_id: string | null
  ds_count: number
  ns_count: number
  augment_count: number
  // weekly authorized maximums — DS
  auth_ds_mon: number; auth_ds_tue: number; auth_ds_wed: number
  auth_ds_thu: number; auth_ds_fri: number; auth_ds_sat: number; auth_ds_sun: number
  // weekly authorized maximums — NS
  auth_ns_mon: number; auth_ns_tue: number; auth_ns_wed: number
  auth_ns_thu: number; auth_ns_fri: number; auth_ns_sat: number; auth_ns_sun: number
  status: StoreStatus
  client_email_recipients: string[]
  remarks: string | null
  created_at: string
  /** Set by a trigger on every update; updateStore writes only over the value it compared. */
  updated_at: string
}

export interface SaStoreAssignment {
  id: string
  sa_id: string
  store_id: string
  created_at: string
}

// Unified employee (guards/supervisors/SAs share this shape)
export interface Employee {
  id: string
  user_id: string | null
  employee_type: EmployeeType

  guard_code: string | null
  is_non_confirming: boolean

  // Personal info
  first_name: string | null
  middle_name: string | null
  last_name: string | null
  suffix: string | null
  full_name: string | null
  gender: EmployeeGender | null
  birth_date: string | null
  height_feet: number | null
  height_inches: number | null
  civil_status: EmployeeCivilStatus | null
  religion: string | null
  educational_attainment: string | null
  employment_type: EmploymentType | null
  photo_url: string | null
  contact_number: string | null
  email: string | null
  emails: string[]

  // Address
  street: string | null
  barangay: string | null
  city: string | null
  province: string | null
  postal_code: string | null

  // Assignment
  store_id: string | null
  detachment_id: string | null
  position: string | null
  shift: GuardShift | null

  // Supervisor-specific legacy fields
  gss_number: string | null
  license_task_number: string | null
  license_expiry_date: string | null
  training_01b6_batch: string | null
  training_01b6_win_batch: string | null
  training_01b6_jgss_batch: string | null
  training_bsoc_batch: string | null
  training_cut_batch: string | null
  date_changed_order: string | null
  probation_order_date: string | null
  interview_date: string | null
  supervisor_training_date: string | null
  rate: number | null
  remarks: string | null

  // SA-specific
  area: string | null
  google_form_name: string | null

  status: EmployeeStatus
  start_date: string | null
  end_date: string | null
  created_at: string
}

// Legacy type aliases — the old tables are gone, but existing code uses these names
export type Guard = Employee
export type Supervisor = Employee
export type SecurityAssistant = Employee

export type PayrollPeriodStatus = 'open' | 'closed'

export interface PayrollPeriod {
  id: string
  period_code: string
  start_date: string
  end_date: string
  batch_id: string
  dmc_submission_date: string | null
  payroll_release_date: string | null
  status: PayrollPeriodStatus
  created_at: string
}

export type IdofRequestType = 'increase' | 'decrease'
export type IdofShift       = 'day' | 'night'
export type IdofPostType    = 'permanent' | 'temporary'
export type IdofType        = 'text' | 'viber' | 'email' | 'logbook' | 'form'

export interface IdofEntry {
  id: string
  detachment_id: string
  post_assignment: string
  request_type: IdofRequestType
  shift: IdofShift
  post_type: IdofPostType
  request_date: string | null
  start_date: string
  end_date: string | null
  hours_per_day: number
  idof_number: string | null
  idof_type: IdofType | null
  mon_count: number; tue_count: number; wed_count: number
  thu_count: number; fri_count: number; sat_count: number; sun_count: number
  // Per-shift counts. Single source of truth going forward; old
  // shift+*_count columns are kept for back-compat but no longer read.
  mon_ds_count: number; tue_ds_count: number; wed_ds_count: number
  thu_ds_count: number; fri_ds_count: number; sat_ds_count: number; sun_ds_count: number
  mon_ns_count: number; tue_ns_count: number; wed_ns_count: number
  thu_ns_count: number; fri_ns_count: number; sat_ns_count: number; sun_ns_count: number
  remarks: string | null
  attachment_url: string | null
  photo_urls: string[]
  created_at: string
  created_by: string | null
  flag_missing_data_reason: string | null
  reported_by?: string | null
  reported_by_employee_id?: string | null
  reported_date?: string | null
  received_by?: string | null
  received_date?: string | null
  accounting_informed_at?: string | null
  accounting_confirmed_at?: string | null
  // Free-text name of who at Accounting acknowledged it (usually not an app user); NULL = not recorded.
  accounting_confirmed_by_name?: string | null
  /** "Close this store automatically when this line ends?" (auto-close PR 2b): true = yes, false = keep open, null/absent = not asked. Written only by save_idof_entry. */
  auto_close_when_ended?: boolean | null
  auto_close_answered_by?: string | null
  auto_close_answered_at?: string | null
  // Who sent the line to Accounting (trigger-stamped; NULL = unknown) and, when the row was loaded with
  // IDOF_INFORMED_BY_EMBED (lib/idof/informed-by.ts), that user's profile.
  accounting_informed_by?: string | null
  informed_by_profile?: { full_name: string | null } | null
  import_source?: string | null
  import_row_ref?: string | null
  import_run_id?: string | null
  synthetic_end_date?: boolean
  // Back-link to the augmentation report that materialized this row on
  // approval (PR5b reshape). The REPORT is the sole writer of any row
  // where this is non-null — IDOF UI must render it read-only. Provenance
  // is this column, NEVER import_source (which stays NULL on these rows).
  augmentation_report_id?: string | null
}

export interface TempOutGuard {
  id: string
  detachment_id: string | null
  guard_name: string | null
  guard_phone: string | null
  reason: string | null
  start_date: string | null
  end_date: string | null
  created_at: string
}

export interface NotificationSetting {
  type: string
  emails: string
  updated_at: string
}

export interface AppSetting {
  key: string
  value: string
  updated_at: string
}
