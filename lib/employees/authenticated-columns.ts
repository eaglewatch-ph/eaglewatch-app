// The ONLY columns of public.employees that the shared `authenticated`
// Postgres role may SELECT. `authenticated` covers guards, supervisors, SAs
// AND admins alike — a column removed here is closed to every signed-in user,
// so anything an admin genuinely needs must be read with the service-role
// client behind an explicit admin gate instead (see
// app/dashboard/admin/human-resources/employees/[id]/page.tsx).
//
// Keep in sync with the LATEST grant migration —
// supabase/migrations/20260908130000_employees_column_grant_tier_c.sql —
// `npm run lint:employee-columns` fails if a read site names a column absent
// from this list, and the migration's fail-loud DO block asserts the grant on
// prod matches it exactly, by name, in both directions.
//
// WHY A COLUMN GRANT AND NOT AN RLS POLICY: RLS filters ROWS, never columns.
// `employees`'s SELECT policy is `is_active_user()` — true for any active
// login — so all 697 plain-guard logins can read all 110 columns of all 11,318
// rows today. A column privilege is the only mechanism in Postgres that closes
// a column.
//
// THIS LIST IS COMPLETE — there is no longer a deferred half. PR4 re-routed the
// last 36 reads, so every column below is here because a guard-facing surface
// genuinely needs it, not because closing it would have broken a page. Adding
// one back is a real widening of what all 697 plain-guard logins can read.
// A new PII read belongs behind createAdminClient() with a
// `// pii-read: service-role — <gate>` marker instead; the marker is honoured
// on the line IMMEDIATELY above the `.from('employees')` line and nowhere else.
export const AUTHENTICATED_EMPLOYEE_COLUMNS = [
  // ---- roster-safe: the whole open set (30) --------------------------------
  // identity / account linkage — required by 39 RLS policies on 20 other tables
  'id', 'user_id', 'linked_user_ids', 'person_group_id',
  // roster identity
  'guard_code', 'previous_guard_codes',
  'full_name', 'full_name_unaccent', 'first_name', 'middle_name', 'last_name', 'suffix',
  // posting
  'employee_type', 'employment_type', 'position', 'shift', 'status',
  'is_non_confirming', 'is_placeholder',
  'detachment_id', 'store_id', 'area',
  'photo_url',
  // tenure / lifecycle
  'start_date', 'end_date', 'created_at',
  'awol_notice_sequence',
  'license_expiry_date',
  // the licence version token (20261109150000): granted to sessions exactly like license_expiry_date
  'license_generation',
  // the link-list version counter (20270120120000): the HR save reads it back; a counter, not personal data
  'links_version',
  'training_enrollment_synced_at',
  'latest_uniform_release',
] as const

// The columns the grant CLOSES (82 of the 112 on prod today) are every column
// of employees not listed above. They are not enumerated here on purpose:
// deriving the closed set by subtraction is what makes a newly added column
// closed-by-default rather than silently open. The grant migrations assert the
// table's width (110 when they ran) so that a new column shows up as a failure
// instead; the two placeholder keys added since are CLOSED (see below).

export type AuthenticatedEmployeeColumn = typeof AUTHENTICATED_EMPLOYEE_COLUMNS[number]

// Every column public.employees actually has, read from pg_attribute on prod
// (2026-09-07: 110 columns, attnum order; the two placeholder keys at the end
// were added by 20261006200000 / 20261009140000; prod is 112 columns wide, checked 2026-10-29 —
// `authenticated` holds no SELECT on either, so they sit in the CLOSED tier:
// here, and deliberately NOT in AUTHENTICATED_EMPLOYEE_COLUMNS).
//
// WHY THE GUARD NEEDS THIS AS WELL AS THE KEEP-LIST. The guard must separate
// three kinds of token: a column that IS on employees and is NOT in the
// keep-list (a real violation — the read would 42501), a token that is not an
// employees column but is a KNOWN derived column of one of the invoker views
// (`effective_detachment_name`, `reasons`, `missing` — listed per view in
// DERIVED_COLUMNS in scripts/check-employee-column-reads.mjs; clean), and
// everything else (reported as `unknown-column`: a typo, a renamed column, or a
// column added to employees without being triaged into this list — it is
// never waved through as "probably an alias"). The difference between the
// first two is only knowable from the catalog, so the catalog is recorded here.
//
// Each grant migration asserts this list equals pg_attribute on prod, so a column
// added to the table without being triaged into a tier fails loudly rather than
// being silently readable.
//
// EDIT HISTORY (#2746): a column added here must ALSO be classified for the employee edit history, or it is
// withheld there ({"withheld": true}, never its value). public.employees_edit_history_columns() (migration
// 20270121103700) holds the value / withheld / generated sets; supabase/tests/employee_edit_history.test.sql
// asserts they equal the live employees columns, so the PR that adds a column fails its own pgTAP until a
// migration moves it into the value set (government IDs and bank details never go there).
export const ALL_EMPLOYEE_COLUMNS = [
  'id', 'user_id', 'employee_type', 'guard_code', 'is_non_confirming',
  'first_name', 'middle_name', 'last_name', 'suffix', 'full_name',
  'gender', 'birth_date', 'height_feet', 'height_inches', 'civil_status',
  'religion', 'educational_attainment', 'employment_type', 'photo_url',
  'contact_number', 'street', 'barangay', 'city', 'province', 'postal_code',
  'store_id', 'detachment_id', 'position', 'shift', 'gss_number',
  'license_task_number', 'license_expiry_date', 'license_generation',
  'training_01b6_batch', 'training_01b6_win_batch', 'training_01b6_jgss_batch',
  'training_bsoc_batch', 'training_cut_batch',
  'date_changed_order', 'probation_order_date', 'interview_date',
  'supervisor_training_date', 'rate', 'remarks', 'area', 'google_form_name',
  'status', 'created_at', 'address_is_current', 'mode_of_transportation',
  'travel_time', 'address_is_confirmed', 'build', 'personality', 'writing',
  'temporary_residence', 'frequency_of_seeing_wife',
  'father_name', 'father_occupation', 'mother_name', 'mother_occupation',
  'sss_number', 'bir_tin', 'philhealth_prn', 'hdmf_id',
  'atm_bank_name', 'atm_number', 'atm_card_number',
  'start_date', 'end_date', 'net_worth', 'with_atm',
  'latest_uniform_release', 'latest_vitamins_release', 'distance_from_home',
  'pre_orientation_score', 'supervisor_appraisal_score', 'regularization_date',
  'is_placeholder', 'email', 'person_group_id', 'emails', 'linked_user_ids',
  'children_visit_frequency', 'spouse_visit_frequency',
  'travel_time_to_detachment', 'travel_time_home', 'recruitment_benefit_used',
  'language', 'skills', 'health', 'previous_guard_codes',
  'awol_notice_sequence',
  'address_street', 'address_barangay', 'address_city', 'address_postal_code',
  'remarks_updated_at', 'latitude', 'longitude', 'geocode_precision',
  'geocoded_at', 'full_name_unaccent',
  'travel_grade_admin', 'travel_grade_admin_at', 'travel_grade_admin_by',
  'travel_grade_admin_context', 'training_enrollment_synced_at',
  'address_fix_dismissed_at', 'address_fix_dismissed_by', 'address_fix_note',
  'placeholder_name_key', 'placeholder_open_key', 'links_version',
] as const

export type EmployeeColumn = typeof ALL_EMPLOYEE_COLUMNS[number]
