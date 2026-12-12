// scripts/rls-admin-tier/batches/b1.mjs
// Admin-tier batch B1, People and HR (spec §4 row B1). Units: ≤ 8 tables, employees alone (quiet window).
// The 78 policies are the docs/rls/admin-tier-baseline.json entries on these 35 tables (measured 2026-10-12).
import { EMP, uid } from '../../lib/rls-differential.mjs'
const UID = '(SELECT auth.uid())'
const ACT = '( SELECT is_active_user() AS is_active_user)'
const TIER = '(SELECT public.is_admin_tier())'
// The two correlated disciplinary_records policies (spec §4: rewritten by hand). Before (prod deparse):
//   ACT AND EXISTS (p: p.id = uid AND (p.roles && {admin} OR (p.roles && {supervisor} AND issued_by = uid)))
// After: the admin arm moves to the tier; the supervisor-who-issued-it arm is unchanged. UPDATE carries the same
// predicate in USING and WITH CHECK on prod (20260726120000_discipline_write_policy_gaps.sql), so both get it.
const DISC = `(${ACT} AND (${TIER} OR (EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = ${UID} AND p.roles && ARRAY['supervisor']::text[] AND disciplinary_records.issued_by = ${UID}))))`

export default {
  id: 'b1',
  title: 'People and HR',
  dumpDate: '2026-10-13',
  expectCount: 78,
  expectActive: 6,
  match: /^(employee|employees|disciplinary_records|ias_records|awol_|back_to_duty|leave_|experience_milestone|exit_start|prior_stint|promotion_order|uniform_releases|placement_matches|screening_criteria|supervisor_profile|website_)/,
  functions: ['has_admin_tier_role', 'is_admin_tier', 'is_admin', 'is_admin_or_supervisor', 'is_active_user'],
  units: [
    { label: 'U1', stamp: '20261013090000', slug: 'rls_b1_u1_employee_records', tables: ['employee_addresses', 'employee_contacts', 'employee_dependents', 'employee_document_records', 'employee_employment_episodes', 'employee_training_entries', 'employee_work_experience', 'employee_prior_employment'] },
    { label: 'U2', stamp: '20261013090100', slug: 'rls_b1_u2_employee_reviews', tables: ['employee_appraisals', 'employee_background_investigations', 'employee_memorandums', 'employee_offenses', 'experience_milestone_awards', 'placement_matches', 'screening_criteria'] },
    { label: 'U3', stamp: '20261013090200', slug: 'rls_b1_u3_discipline', tables: ['disciplinary_records', 'ias_records', 'ias_records_audit', 'awol_batches', 'awol_cases', 'awol_notice_remails', 'awol_notices'] },
    { label: 'U4', stamp: '20261013090300', slug: 'rls_b1_u4_requests_profiles', tables: ['back_to_duty_requests', 'leave_3rd_day_status', 'leave_applications', 'uniform_releases', 'promotion_order_signatories', 'supervisor_profiles', 'supervisor_profile_audit'] },
    { label: 'U5', stamp: '20261013090400', slug: 'rls_b1_u5_audits_backfills', tables: ['employees_name_audit', 'employees_status_audit', 'exit_start_backfills', 'prior_stint_backfill_skips', 'website_leads_trash'] },
    { label: 'U6', stamp: '20261013090500', slug: 'rls_b1_u6_employees', tables: ['employees'], window: true },
    // A1 must apply AFTER U5: its two shared policies (employees_name_audit: admin select, website_leads_trash_admin_read)
    // are built on U5's rewritten text, and re-running U5 after A1 would drop the active-user gate.
    {
      label: 'A1', stamp: '20261013090600', slug: 'rls_b1_a1_active_user',
      tables: ['employees_name_audit', 'website_leads_trash', 'website_applications', 'website_inquiries'],
      active: [
        { table: 'employees_name_audit', name: 'employees_name_audit: admin select' },
        { table: 'website_leads_trash', name: 'website_leads_trash_admin_read' },
        { table: 'website_applications', name: 'website_applications_admin_select' },
        { table: 'website_applications', name: 'website_applications_admin_update' },
        { table: 'website_inquiries', name: 'website_inquiries_admin_select' },
        { table: 'website_inquiries', name: 'website_inquiries_admin_update' },
      ],
    },
  ],
  overrides: {
    'disciplinary_records|disciplinary_records_delete': { using: DISC },
    'disciplinary_records|disciplinary_records_update': { using: DISC, check: DISC },
  },
  moves: {
    'employee_offenses|employee_offenses_write': { roles: ['authenticated'] },
  },
  // Differential-arm fixture rows the one-column-at-a-time generator cannot produce: a conjunctive ownership
  // policy needs both halves true at once (20260726180000: status = 'awarded' AND the caller is linked to the
  // employee, by employees.user_id or employees.linked_user_ids), plus the near misses.
  //
  // edr_read (employee_document_records) reaches a document through its employee two ways: employees.user_id or
  // employees.linked_user_ids @> [uid]. The default fixture links the guard only by user_id (EMP(7)) and the only
  // array-linked identity is the supervisor, who reads every document through edr_read's role branch anyway, so deleting
  // the linked_user_ids condition changed no captured cell (Codex P2). EMP(9) is linked to the GUARD ONLY through the
  // array (user_id NULL), and its document is readable by the guard through that one condition and nothing else.
  extraRows: {
    employees: [
      { id: `'${EMP(9)}'`, linked_user_ids: `ARRAY['${uid(7)}']::uuid[]` }, // guard, linked by linked_user_ids ONLY
    ],
    employee_document_records: [
      { employee_id: `'${EMP(9)}'` }, // only edr_read's linked_user_ids branch lets the guard read this row
    ],
    experience_milestone_awards: [
      { status: "'awarded'", employee_id: `'${EMP(7)}'` }, // guard, linked by user_id
      { status: "'awarded'", employee_id: `'${EMP(6)}'` }, // supervisor, linked by linked_user_ids
      { status: "'pending'", employee_id: `'${EMP(7)}'` }, // linked, not awarded
      { status: "'awarded'", employee_id: `'${EMP(5)}'` }, // awarded, nobody linked
    ],
  },
  // Every non-admin branch B1 keeps must allow something in the oracle pass, or the arm cannot see it lost.
  mustAllow: [
    { table: 'back_to_duty_requests', cmd: 'SELECT', ident: 'guard' },
    { table: 'back_to_duty_requests', cmd: 'SELECT', ident: 'sa' },
    { table: 'back_to_duty_requests', cmd: 'UPDATE_PLAIN', ident: 'supervisor' },
    { table: 'leave_3rd_day_status', cmd: 'SELECT', ident: 'guard' },
    { table: 'leave_3rd_day_status', cmd: 'UPDATE_PLAIN', ident: 'sa' },
    { table: 'leave_3rd_day_status', cmd: 'DELETE_PLAIN', ident: 'supervisor' },
    { table: 'leave_applications', cmd: 'SELECT', ident: 'guard' },
    { table: 'leave_applications', cmd: 'UPDATE', ident: 'supervisor' },
    { table: 'disciplinary_records', cmd: 'INSERT', ident: 'supervisor' },
    { table: 'disciplinary_records', cmd: 'UPDATE_PLAIN', ident: 'supervisor' },
    { table: 'disciplinary_records', cmd: 'UPDATE_SET', ident: 'supervisor' },
    { table: 'disciplinary_records', cmd: 'DELETE_PLAIN', ident: 'supervisor' },
    { table: 'employee_document_records', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'employee_document_records', cmd: 'SELECT', ident: 'guard' }, // user_id branch; the linked_user_ids branch is held by the EMP(9) row (the per-row differential)
    { table: 'employee_offenses', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'experience_milestone_awards', cmd: 'SELECT', ident: 'guard' },
    { table: 'experience_milestone_awards', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'ias_records', cmd: 'SELECT', ident: 'discipline_officer' },
    { table: 'ias_records', cmd: 'INSERT', ident: 'discipline_officer' },
    { table: 'ias_records', cmd: 'UPDATE', ident: 'discipline_officer' },
  ],
}
