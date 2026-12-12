// scripts/rls-admin-tier/batches/b2.mjs
// Admin-tier batch B2, Clients, detachments and deployment (spec §4 row B2). Units: ≤ 8 tables; detachment_supervisors
// (U6) and detachments (U7) alone, each flagged window (prod scan counters 2026-10-29: 307 M and 142 M).
// The 71 policies are the docs/rls/admin-tier-baseline.json entries on these 35 tables (measured 2026-10-29).
// emit: 2 turns on the batch-2 emitter (role/permissive and per-clause postconditions); B1 has no emit field (= 1).
// There are no overrides: the four shapes B1 refused are engine rules (batch-lib.mjs).
import { CLI, DET, EMP, uid } from '../../lib/rls-differential.mjs'

// Short quoted-literal builders for extraRows (values are interpolated as SQL text, as-is).
const E = (n) => `'${EMP(n)}'`
const D = (n) => `'${DET(n)}'`
const C = (n) => `'${CLI(n)}'`
const U = (n) => `'${uid(n)}'`
const PHT_TODAY = "(now() AT TIME ZONE 'Asia/Manila')::date"

export default {
  id: 'b2',
  title: 'Clients, detachments and deployment',
  dumpDate: '2026-10-29',
  emit: 2,
  expectCount: 71,
  expectActive: 11,
  match: /^(clients|stores|store_types|detachment|sa_store_assignments|branch_guard_slots|guard_slot_history|guard_movement|guard_requests|guard_request_access_log|temp_out_guards|roster_drafts|demand_snapshots|doc201_|mcdo_store|unmanned_post|ddo_|idof_|augmentation_reports)/,
  functions: ['has_admin_tier_role', 'is_admin_tier', 'is_admin', 'is_admin_or_supervisor', 'is_active_user', 'sa_head_client_ids', 'sa_supervised_client_ids', 'is_inspection_supervisor'],
  // Read by the employees-joining policies and by the three definer helpers; the harness fixture builds them.
  context: { tables: ['employees', 'sa_client_heads', 'dar_supervisor_coverage'] },
  units: [
    { label: 'U1', stamp: '20261030090000', slug: 'rls_b2_u1_clients_master', tables: ['clients', 'stores', 'store_types', 'sa_store_assignments', 'branch_guard_slots', 'guard_slot_history'] },
    { label: 'U2', stamp: '20261030090100', slug: 'rls_b2_u2_detachment_config', tables: ['detachment_posts', 'detachment_post_proposals', 'detachment_post_proposal_items', 'detachment_ddos', 'detachment_dar_hours_history', 'detachment_supervisor_allowance', 'detachment_supervisor_allowance_audit', 'doc201_detachment_targets'] },
    { label: 'U3', stamp: '20261030090200', slug: 'rls_b2_u3_shifts_rosters', tables: ['detachment_shift_audit', 'detachment_shift_change_requests', 'detachment_roster_snapshots', 'roster_drafts', 'demand_snapshots', 'unmanned_post_reviews'] },
    { label: 'U4', stamp: '20261030090300', slug: 'rls_b2_u4_movements_requests', tables: ['guard_movement_audit', 'guard_movement_reports', 'guard_movement_transition_audit', 'guard_requests', 'guard_request_access_log', 'temp_out_guards', 'augmentation_reports'] },
    { label: 'U5', stamp: '20261030090400', slug: 'rls_b2_u5_ddo_idof_imports', tables: ['ddo_bulk_runs', 'ddo_regen_requests', 'idof_entries', 'idof_import_aliases', 'idof_import_runs', 'mcdo_store_imports'] },
    { label: 'U6', stamp: '20261030090500', slug: 'rls_b2_u6_detachment_supervisors', tables: ['detachment_supervisors'], window: true },
    { label: 'U7', stamp: '20261030090600', slug: 'rls_b2_u7_detachments', tables: ['detachments'], window: true },
    // A2 must apply AFTER U2, U3 and U5: it shares policies with them (built on their rewritten text), and re-running
    // one of those units after A2 would drop the active-user gate (they carry the re-run guard).
    {
      label: 'A2', stamp: '20261030090700', slug: 'rls_b2_a2_active_user',
      tables: ['ddo_bulk_runs', 'ddo_regen_requests', 'detachment_ddos', 'detachment_shift_audit', 'idof_import_aliases', 'idof_import_runs', 'mcdo_store_imports'],
      active: [
        { table: 'ddo_bulk_runs', name: 'ddo_bulk_runs_read' },
        { table: 'ddo_bulk_runs', name: 'ddo_bulk_runs_write' },
        { table: 'ddo_regen_requests', name: 'ddo_regen_requests_admin_update' },
        { table: 'ddo_regen_requests', name: 'ddo_regen_requests_insert' },
        { table: 'ddo_regen_requests', name: 'ddo_regen_requests_read' },
        { table: 'detachment_ddos', name: 'detachment_ddos_read' },
        { table: 'detachment_ddos', name: 'detachment_ddos_write' },
        { table: 'detachment_shift_audit', name: 'admin_select' },
        { table: 'idof_import_aliases', name: 'idof_import_aliases_read' },
        { table: 'idof_import_runs', name: 'idof_import_runs_read' },
        { table: 'mcdo_store_imports', name: 'mcdo_store_imports_read' },
      ],
    },
  ],
  overrides: {},
  moves: {
    // Behaviour-neutral: anon has no grant on the table (20260910200000).
    'detachment_shift_audit|admin_select': { roles: ['authenticated'] },
  },
  // Differential-arm fixture rows the one-column-at-a-time generator cannot produce: conjunctive branches (join + link
  // test). Rule: every retained branch AND every sub-branch of a link test (employees.user_id = uid vs
  // uid = ANY (linked_user_ids) / linked_user_ids @> [uid]) gets a row only it admits, because the oracle compares
  // cells and a branch whose rows another branch also admits can vanish unseen. EMP(6) is the supervisor linked by
  // linked_user_ids ONLY (harness), uid(5) the SA, uid(6) the supervisor.
  extraRows: {
    employees: [
      { id: E(10), user_id: U(6) }, // supervisor linked by user_id ONLY (the harness's EMP(6) links by linked_user_ids only)
      { id: E(5), user_id: U(5), employee_type: "'sa'", status: "'active'" }, // SA by user_id; type + status make sa_head_client_ids() accept it
      { id: E(11), linked_user_ids: `ARRAY['${uid(5)}']::uuid[]` }, // SA linked by linked_user_ids ONLY
    ],
    detachment_supervisors: [
      { detachment_id: D(1), employee_id: E(10) }, // supervisor on D1 by user_id only (direct supervisor branches)
      { detachment_id: D(5), employee_id: E(6) }, // supervisor on D5 by linked_user_ids only
      { detachment_id: D(2), employee_id: E(5), position: "'Security Assistant'" }, // SA on D2 (user_id): same-client branch of shift-change requests
      { detachment_id: D(7), employee_id: E(11), position: "'Security Assistant'" }, // SA on D7 (linked_user_ids): same-client branch, array link
    ],
    detachments: [
      { id: D(2), client_id: C(1) }, // SA's D2 and D3 share client C1 (same-client branch, user_id link)
      { id: D(3), client_id: C(1) }, // the request detachment the user_id-linked SA reaches through C1
      { id: D(4), client_id: C(2) }, // client C2: reached only through sa_head_client_ids() (SA head branch)
      { id: D(7), client_id: C(3) }, // SA's D7 and D8 share client C3 (same-client branch, linked_user_ids link)
      { id: D(8), client_id: C(3) }, // the request detachment the array-linked SA reaches through C3
    ],
    sa_client_heads: [
      { client_id: C(2), employee_id: E(5) }, // makes the SA a head of client C2 (sa_head_client_ids())
    ],
    dar_supervisor_coverage: [
      // the supervisor covers D6 without being assigned to it: only is_inspection_supervisor()'s coverage arm admits D6.
      // Window yesterday..tomorrow PHT so both date tests (today, and the noon tail now() - 12 h) pass at any hour.
      { detachment_id: D(6), covering_employee_id: E(10), covering_from: `(${PHT_TODAY} - 1)`, covering_until: `(${PHT_TODAY} + 1)` },
    ],
    augmentation_reports: [
      { detachment_id: D(1) }, // 'aug: read scoped' supervisor branch (user_id link only, by policy)
      { detachment_id: D(1), submitted_by: U(6), review_status: "'pending'" }, // 'aug: insert own' supervisor branch, user_id link
      { detachment_id: D(5), submitted_by: U(6), review_status: "'pending'" }, // 'aug: insert own' supervisor branch, linked_user_ids link
      { submitted_by: U(2), review_status: "'pending'" }, // admin atom of 'aug: insert own' (WITH CHECK also needs submitted_by = uid AND pending)
      { submitted_by: U(3), review_status: "'pending'" }, // same, second tier identity (without these no tier identity could ever insert)
      { submitted_by: U(1), review_status: "'pending'" }, // same, the plain admin identity (the literal-admin atom's own witness)
      { submitted_by: U(4), review_status: "'pending'" }, // same, super_admin + admin (the identity holding both roles)
    ],
    guard_movement_reports: [
      { detachment_id: D(1) }, // 'gmv: read scoped' supervisor branch (user_id only, by policy)
    ],
    detachment_posts: [
      { detachment_id: D(1) }, // direct supervisor branch of detachment_posts_select_scoped, user_id link
      { detachment_id: D(5) }, // same, linked_user_ids link
      { detachment_id: D(6) }, // ONLY is_inspection_supervisor()'s coverage arm admits this one
    ],
    guard_requests: [
      { detachment_id: D(1) }, // scoped_read detachment-supervisor branch, user_id link
      { detachment_id: D(5) }, // same, linked_user_ids link (subject-guard branch is split by the generated EMP(7)/EMP(6) rows)
    ],
    detachment_shift_change_requests: [
      { requested_by: U(5), detachment_id: D(3) }, // SA same-client branch, user_id link (D2 and D3 are both C1)
      { requested_by: U(5), detachment_id: D(8) }, // SA same-client branch, linked_user_ids link (D7 and D8 are both C3)
      { requested_by: U(5), detachment_id: D(4) }, // SA head branch (C2 via sa_client_heads)
    ],
    ddo_regen_requests: [
      { requested_by: U(10) }, // inactive supervisor: outside OWNER_N, so the INSERT loss under A2 is observable
      { requested_by: U(14) }, // inactive super admin: same
    ],
  },
  // Ruling (no witness possible): the direct detachment-supervisor branch of detachment_posts_select_scoped is the same
  // join and link test as the first EXISTS inside is_inspection_supervisor() (a SECURITY DEFINER helper the same policy
  // ORs in), so every row it admits the helper admits too; losing it would change no one's access and the oracle correctly
  // cannot see that. The helper's call is witnessed (D6). Revoked/expired coverage rows and the helpers' own link modes are
  // not added: B2 changes no function body (--check-prod pins them), so they would test the helpers, not the rewrite.
  //
  // Every retained non-admin branch of a rewritten policy, and every rewritten admin atom in a conjunctive clause, must
  // allow something in the oracle pass, or the arm cannot see it lost.
  mustAllow: [
    { table: 'augmentation_reports', cmd: 'INSERT', ident: 'admin' },
    { table: 'augmentation_reports', cmd: 'INSERT', ident: 'super_only' },
    { table: 'augmentation_reports', cmd: 'INSERT', ident: 'dm_only' },
    { table: 'augmentation_reports', cmd: 'INSERT', ident: 'super_admin' },
    { table: 'augmentation_reports', cmd: 'INSERT', ident: 'supervisor' },
    { table: 'augmentation_reports', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'guard_movement_reports', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'guard_movement_transition_audit', cmd: 'INSERT', ident: 'supervisor' },
    { table: 'guard_movement_transition_audit', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'demand_snapshots', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'demand_snapshots', cmd: 'INSERT', ident: 'supervisor' },
    { table: 'demand_snapshots', cmd: 'UPDATE', ident: 'supervisor' },
    { table: 'demand_snapshots', cmd: 'DELETE', ident: 'supervisor' },
    { table: 'unmanned_post_reviews', cmd: 'SELECT', ident: 'sa' },
    { table: 'unmanned_post_reviews', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'unmanned_post_reviews', cmd: 'INSERT', ident: 'sa' },
    { table: 'unmanned_post_reviews', cmd: 'UPDATE', ident: 'supervisor' },
    { table: 'detachment_posts', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'detachment_shift_change_requests', cmd: 'INSERT', ident: 'sa' },
    { table: 'detachment_shift_change_requests', cmd: 'SELECT', ident: 'sa' },
    { table: 'guard_requests', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'guard_requests', cmd: 'SELECT', ident: 'guard' },
    { table: 'guard_requests', cmd: 'UPDATE', ident: 'supervisor' },
    { table: 'ddo_regen_requests', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'ddo_regen_requests', cmd: 'INSERT', ident: 'supervisor' },
    { table: 'detachment_ddos', cmd: 'SELECT', ident: 'supervisor' },
  ],
  // A2's only behaviour changes: inactive admin-holders lose all 11 policies; an inactive supervisor also loses the three
  // mixed ones (admin OR supervisor, no gate today), including the INSERT-only policy.
  a2Deltas: {
    all: ['inactive_admin', 'inactive_super_admin'],
    mixed: { idents: ['inactive_supervisor'], policies: ['ddo_regen_requests_read', 'ddo_regen_requests_insert', 'detachment_ddos_read'] },
  },
}
