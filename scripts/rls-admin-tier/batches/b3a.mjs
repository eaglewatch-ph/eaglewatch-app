// scripts/rls-admin-tier/batches/b3a.mjs
// Admin-tier batch B3a, Time and attendance (biometrics, DTR, DAR, sound-offs) plus the SA payroll DMC pair and kpi
// (plan: eaglewatch-rls-b3a-plan.md §2; owner decisions Q1 = A, Q2 = yes, Q3 = yes).
// 46 policies on 23 tables in 8 units. U1-U6 are cold; U7-U8 are single-table units flagged window, applied last.
// Window flags from prod's pg_stat_user_tables on 2026-11-17 (stats_reset is NULL: never reset, so lifetime totals on the
// same cluster as B2's 2026-10-29 reading, and B2's rule applies as is: ~100 M+ scans => alone + window):
//   dar_entries 609 M idx_scan => U7 window. dar_supervisor_coverage (1.08 M seq_scan) => U8 window by the dependency
//   rule whatever its counter says: five other batch tables' policies read it, and a multi-table unit would hold its
//   ACCESS EXCLUSIVE lock across their wait.
//   The plan's provisional flags on biometric_scans (104 k), biometric_scan_events (430) and sa_soundoffs (162 k) were
//   cold => folded back: the two biometric tables join U1; sa_soundoffs keeps its own unit (realtime-published) unflagged.
// No A unit: no policy on a B3a table lacks is_active_user() (checked 2026-11-17), so expectActive is 0.
// emit: 2 as in B2.
//
// Prod dump taken 2026-11-17 10:54Z (docs/rls/batches/b3a.prod.json: 61 policies on the 23 tables, realtime = 4,
// tier_without_admin = 0). Three hand overrides (the atom swap of plan §3/§4, comment block each) are the only non-generated
// text; every other policy is a plain engine rewrite.
import { DET, EMP, uid } from '../../lib/rls-differential.mjs'

// Short quoted-literal builders for extraRows (values are interpolated as SQL text, as-is).
const E = (n) => `'${EMP(n)}'`
const D = (n) => `'${DET(n)}'`
const U = (n) => `'${uid(n)}'`
const PHT_TODAY = "(now() AT TIME ZONE 'Asia/Manila')::date"
const WINDOW = { covering_from: `(${PHT_TODAY} - 1)`, covering_until: `(${PHT_TODAY} + 1)` } // yesterday..tomorrow PHT: valid at any hour

export default {
  id: 'b3a',
  title: 'Time and attendance, SA payroll DMC and kpi',
  dumpDate: '2026-11-17', // prod dump day (names the restore runbook)
  emit: 2,
  sourceGuard: true, // each unit locks its tables, then refuses to replace a policy that is no longer the committed prod text
  expectCount: 46,
  expectActive: 0,
  match: /^(biometric_import_batches|biometric_unmapped_scans|biometric_violations|biometric_scan_events|biometric_scans|dar_escalations|dar_handover_notes|dar_status_codes|dar_templates|dar_entries|dar_supervisor_coverage|dtr_conflict_resolutions|dtr_source_conflicts|duty_extensions|undertime_reports|beyond_12_hours|guard_fatigue_alerts|non_conforming_tags|non_conforming_tag_labels|sa_payroll_dmcs|sa_payroll_cell_overrides|kpi_daily_snapshots|sa_soundoffs)$/,
  functions: ['has_admin_tier_role', 'is_admin_tier', 'is_admin', 'is_admin_or_supervisor', 'is_active_user'],
  // Read by the retained supervisor / coverage branches and the SA link tests; rows only (RLS off in the fixture).
  // dar_supervisor_coverage is an in-batch table (U8) but is built as a context table (rows only, RLS off) in the main differential;
  // its own policies are proved by scripts/sql-arms/20261216090802-rls-b3a-coverage-differential.mjs.
  context: { tables: ['employees', 'detachment_supervisors'] },
  units: [
    { label: 'U1', stamp: '20261216090000', slug: 'rls_b3a_u1_biometrics', tables: ['biometric_import_batches', 'biometric_unmapped_scans', 'biometric_violations', 'biometric_scan_events', 'biometric_scans'] },
    { label: 'U2', stamp: '20261216090100', slug: 'rls_b3a_u2_dar_support', tables: ['dar_escalations', 'dar_handover_notes', 'dar_status_codes', 'dar_templates'] },
    { label: 'U3', stamp: '20261216090200', slug: 'rls_b3a_u3_time_reports', tables: ['dtr_conflict_resolutions', 'dtr_source_conflicts', 'duty_extensions', 'undertime_reports', 'beyond_12_hours', 'guard_fatigue_alerts'] },
    { label: 'U4', stamp: '20261216090300', slug: 'rls_b3a_u4_non_conforming', tables: ['non_conforming_tags', 'non_conforming_tag_labels'] },
    // Hand overrides live here (3): the two guard-refused cell-override policies and the kpi triplet. sa_payroll_dmcs stays
    // WITH its reader sa_payroll_cell_overrides so the pair switches atomically.
    { label: 'U5', stamp: '20261216090400', slug: 'rls_b3a_u5_sa_dmc_kpi', tables: ['sa_payroll_dmcs', 'sa_payroll_cell_overrides', 'kpi_daily_snapshots'] },
    { label: 'U6', stamp: '20261216090500', slug: 'rls_b3a_u6_sa_soundoffs', tables: ['sa_soundoffs'] }, // Realtime-published; cold (162 k scans)
    { label: 'U7', stamp: '20261216090600', slug: 'rls_b3a_u7_dar_entries', tables: ['dar_entries'], window: true }, // Realtime-published; hot (609 M scans)
    { label: 'U8', stamp: '20261216090700', slug: 'rls_b3a_u8_dar_supervisor_coverage', tables: ['dar_supervisor_coverage'], window: true }, // Realtime-published; read by 5 other batch tables
  ],
  // Hand overrides (3): each is the prod text (norm()-collapsed deparse of docs/rls/batches/b3a.prod.json) with exactly ONE
  // atom replaced by (SELECT public.is_admin_tier()), everything else byte for byte (the is_active_user() prefix, edited_by,
  // the DMC lock test, the ownership link test). scripts/__tests__/rls-b3a-overrides.test.ts pins that derivation, so a
  // hand-typed copy can never ship.
  overrides: {
    // PATH TO THE ATOM (why the engine refuses it and why a swap is still safe): the engine's positive-context guard refuses any
    // admin atom in a policy whose text has a NOT anywhere. Here the NOT sits on the "DMC is unlocked" conjunct; the atom is in
    // the sibling conjunct (d.sa_id IN (own employees) OR <atom>). Root to atom: policy AND -> IN (sub-select) -> WHERE AND ->
    // OR arm. No NOT, CASE, COALESCE, NULLIF, IS ... or boolean-literal comparison on that path, so the atom is in a positive
    // position: a replacement true for at least the same identities cannot lose access, and equal for every identity today
    // (profiles_elevated_implies_admin, tier_without_admin = 0), it changes none. The lock test stays AND-ed with the whole
    // (own OR tier) group, so a locked DMC admits nobody, tier included.
    // ATOM: (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text])
    'sa_payroll_cell_overrides|sa_dmc_override: delete own or admin, unlocked': {
      using: "(( SELECT is_active_user() AS is_active_user) AND (payroll_dmc_id IN ( SELECT d.id FROM sa_payroll_dmcs d WHERE ((NOT ((d.review_status = 'approved'::text) OR ((d.review_status = 'pending'::text) AND (d.submitted_at IS NOT NULL)))) AND ((d.sa_id IN ( SELECT e.id FROM employees e WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (SELECT public.is_admin_tier()))))))",
      check: null,
    },
    // PATH TO THE ATOM: as for the DELETE policy above, inside WITH CHECK; the (edited_by = auth.uid()) conjunct is untouched.
    // ATOM: (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text])
    'sa_payroll_cell_overrides|sa_dmc_override: insert own or admin, unlocked': {
      using: null,
      check: "(( SELECT is_active_user() AS is_active_user) AND (edited_by = ( SELECT auth.uid() AS uid)) AND (payroll_dmc_id IN ( SELECT d.id FROM sa_payroll_dmcs d WHERE ((NOT ((d.review_status = 'approved'::text) OR ((d.review_status = 'pending'::text) AND (d.submitted_at IS NOT NULL)))) AND ((d.sa_id IN ( SELECT e.id FROM employees e WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))) OR (SELECT public.is_admin_tier()))))))",
    },
    // PATH TO THE ATOM: the engine refuses the 'x' = ANY (profiles.roles) triplet form. The whole EXISTS (caller holds admin,
    // super_admin or department_manager) is the atom; it is directly an AND conjunct of the policy. is_admin_tier() is the same
    // test plus status = 'active', which the untouched ( SELECT is_active_user() ) prefix already demands, so every account gets
    // the same answer. The explicit is_active_user() prefix is kept byte for byte (defence in depth if the helper body changes).
    // ATOM: (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (('admin'::text = ANY (profiles.roles)) OR ('super_admin'::text = ANY (profiles.roles)) OR ('department_manager'::text = ANY (profiles.roles)))) LIMIT 1))
    'kpi_daily_snapshots|kpi_daily_snapshots_admin_read': {
      using: '(( SELECT is_active_user() AS is_active_user) AND (SELECT public.is_admin_tier()))',
      check: null,
    },
  },
  moves: {}, // all 46 policies are already TO authenticated
  // Differential-arm fixture rows the one-column-at-a-time generator cannot produce: conjunctive branches (join + link test),
  // the SA DMC lock states, the coverage window. Rule (B2): every retained branch AND every sub-branch of a link test
  // (employees.user_id = uid vs uid = ANY (linked_user_ids)) gets a row only it admits, because the oracle compares cells and a
  // branch whose rows another branch also admits can vanish unseen. EMP(7) is the guard linked by user_id, EMP(6) the
  // supervisor linked by linked_user_ids ONLY (harness); uid(5) the SA, uid(6) the supervisor.
  extraRows: {
    employees: [
      { id: E(10), user_id: U(6) }, // supervisor linked by user_id ONLY (the harness's EMP(6) links by linked_user_ids only)
      { id: E(5), user_id: U(5) }, // SA linked by user_id
      { id: E(11), linked_user_ids: `ARRAY['${uid(5)}']::uuid[]` }, // SA linked by linked_user_ids ONLY
    ],
    detachment_supervisors: [
      { detachment_id: D(1), employee_id: E(10) }, // supervisor of D1 by user_id only
      { detachment_id: D(5), employee_id: E(6) }, // supervisor of D5 by linked_user_ids only
    ],
    dar_supervisor_coverage: [
      // dar_cov_read / dar_cov_update / dar_cov_write: the detachment-supervisor arm, per link mode (the covering-employee arm of
      // dar_cov_read is witnessed by the generated EMP(7) / EMP(6) rows). granted_by_user_id = uid(6) for dar_cov_update.
      { detachment_id: D(1), granted_by_user_id: U(6) },
      { detachment_id: D(5), granted_by_user_id: U(6) },
      // The coverage branch of dar_entries / dar_handover_notes (and of the untouched biometric_*_supervisor_read): the supervisor
      // covers D6 / D9 without being assigned to them, user_id link then array link. Window yesterday..tomorrow PHT.
      { detachment_id: D(6), covering_employee_id: E(10), ...WINDOW },
      { detachment_id: D(9), covering_employee_id: E(6), ...WINDOW },
      // dar_cov_update's granted_by_user_id = uid conjunct: the supervisor of D1 does NOT hold this grant (granted by the plain admin).
      { detachment_id: D(1), granted_by_user_id: U(1) },
    ],
    dar_entries: [
      { detachment_id: D(1) }, // select_scoped detachment-supervisor arm, user_id link
      { detachment_id: D(5) }, // same, linked_user_ids link
      { detachment_id: D(6), work_date: PHT_TODAY }, // ONLY the coverage arm admits it, user_id link
      { detachment_id: D(9), work_date: PHT_TODAY }, // same, linked_user_ids link
    ],
    dar_handover_notes: [
      { detachment_id: D(1) },
      { detachment_id: D(5) },
      { detachment_id: D(6), work_date: PHT_TODAY },
      { detachment_id: D(9), work_date: PHT_TODAY },
    ],
    dar_templates: [
      { detachment_id: D(1) }, // dar_templates_select_supervisor_or_admin supervisor arm, user_id link
      { detachment_id: D(5) }, // same, linked_user_ids link
    ],
    sa_soundoffs: [
      { sa_id: E(5) }, // SA linked by user_id (read arm); submitted_by NULL so the own arm cannot admit it
      { sa_id: E(11) }, // SA linked by linked_user_ids ONLY
    ],
    // U5. The generator varies one column at a time (rls-differential.mjs rowsFor): no generated row has both edited_by and a usable
    // payroll_dmc_id, and review_status / submitted_at are not in sa_payroll_dmcs's own policy text, so every generated DMC reads as
    // locked (a NULL status). DMC ids E(21)..E(27); E(30) is "another SA" nobody is linked to.
    sa_payroll_dmcs: [
      { id: E(21), sa_id: E(30), review_status: "'draft'" }, // unlocked, other SA: reachable only by the tier atom
      { id: E(22), sa_id: E(30), review_status: "'approved'" }, // locked (approved)
      { id: E(23), sa_id: E(30), review_status: "'pending'", submitted_at: 'now()' }, // locked (pending and submitted)
      { id: E(24), sa_id: E(30), review_status: "'pending'" }, // unlocked (pending, not yet submitted)
      { id: E(25), sa_id: E(5), review_status: "'draft'" }, // unlocked, own SA by user_id link
      { id: E(26), sa_id: E(11), review_status: "'draft'" }, // unlocked, own SA by linked_user_ids ONLY
      { id: E(27), sa_id: E(5), review_status: "'approved'" }, // locked, own SA: not even the owner may touch it
    ],
    sa_payroll_cell_overrides: [
      // INSERT probes need edited_by = uid. The four tier identities on an UNLOCKED other-SA DMC (the tier atom's own witness) ...
      { payroll_dmc_id: E(21), edited_by: U(1) }, { payroll_dmc_id: E(21), edited_by: U(2) },
      { payroll_dmc_id: E(21), edited_by: U(3) }, { payroll_dmc_id: E(21), edited_by: U(4) },
      { payroll_dmc_id: E(21) }, // ... and the row SELECT / DELETE act on
      // ... the same four on a LOCKED DMC (the decisive witnesses: nobody may insert or delete there, before or after).
      { payroll_dmc_id: E(22), edited_by: U(1) }, { payroll_dmc_id: E(22), edited_by: U(2) },
      { payroll_dmc_id: E(22), edited_by: U(3) }, { payroll_dmc_id: E(22), edited_by: U(4) },
      { payroll_dmc_id: E(22) },
      { payroll_dmc_id: E(23), edited_by: U(2) }, { payroll_dmc_id: E(23) }, // pending + submitted_at set
      { payroll_dmc_id: E(24), edited_by: U(2) }, { payroll_dmc_id: E(24) }, // pending + submitted_at NULL (unlocked)
      { payroll_dmc_id: E(25), edited_by: U(5) }, { payroll_dmc_id: E(25) }, // own SA, user_id link
      { payroll_dmc_id: E(26), edited_by: U(5) }, { payroll_dmc_id: E(26) }, // own SA, linked_user_ids ONLY
      { payroll_dmc_id: E(27), edited_by: U(5) }, { payroll_dmc_id: E(27) }, // own SA, locked
    ],
  },
  // Every retained non-admin branch of a rewritten policy, and every rewritten admin atom in a conjunctive clause, must allow
  // something in the oracle pass, or the arm cannot see it lost. No witness is possible (ruling) for the detachment-supervisor
  // arm of dar_entries / dar_handover_notes writes: those policies (insert/update/delete_supervisor_or_coverage) are not rewritten.
  mustAllow: [
    { table: 'dar_entries', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'dar_handover_notes', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'dar_templates', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'dar_supervisor_coverage', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'dar_supervisor_coverage', cmd: 'SELECT', ident: 'guard' }, // the covering-employee arm (user_id link)
    { table: 'dar_supervisor_coverage', cmd: 'INSERT', ident: 'supervisor' },
    { table: 'dar_supervisor_coverage', cmd: 'UPDATE', ident: 'supervisor' },
    { table: 'duty_extensions', cmd: 'SELECT', ident: 'guard' }, // own row (submitted_by)
    { table: 'duty_extensions', cmd: 'SELECT', ident: 'sa' },
    { table: 'duty_extensions', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'duty_extensions', cmd: 'UPDATE', ident: 'sa' },
    { table: 'duty_extensions', cmd: 'UPDATE', ident: 'supervisor' },
    { table: 'undertime_reports', cmd: 'SELECT', ident: 'guard' },
    { table: 'undertime_reports', cmd: 'SELECT', ident: 'sa' },
    { table: 'undertime_reports', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'undertime_reports', cmd: 'UPDATE', ident: 'sa' },
    { table: 'undertime_reports', cmd: 'UPDATE', ident: 'supervisor' },
    { table: 'beyond_12_hours', cmd: 'SELECT', ident: 'guard' },
    { table: 'beyond_12_hours', cmd: 'SELECT', ident: 'sa' },
    { table: 'beyond_12_hours', cmd: 'SELECT', ident: 'supervisor' },
    { table: 'sa_soundoffs', cmd: 'SELECT', ident: 'guard' }, // own row / user_id-linked
    { table: 'sa_soundoffs', cmd: 'SELECT', ident: 'sa' }, // E(5) / E(11) rows
    { table: 'sa_soundoffs', cmd: 'SELECT', ident: 'supervisor' }, // the [admin, supervisor] role arm
    { table: 'sa_soundoffs', cmd: 'UPDATE', ident: 'guard' }, // submitter
    { table: 'sa_soundoffs', cmd: 'DELETE', ident: 'guard' },
    { table: 'sa_payroll_dmcs', cmd: 'SELECT', ident: 'sa' },
    { table: 'sa_payroll_dmcs', cmd: 'INSERT', ident: 'sa' },
    { table: 'sa_payroll_dmcs', cmd: 'UPDATE', ident: 'sa' },
    { table: 'sa_payroll_cell_overrides', cmd: 'SELECT', ident: 'sa' },
    // the hand-written pair: the tier atom inside the lock-and-own group, and each retained link branch
    ...['admin', 'super_only', 'dm_only', 'super_admin', 'sa'].flatMap((ident) => [
      { table: 'sa_payroll_cell_overrides', cmd: 'INSERT', ident },
      { table: 'sa_payroll_cell_overrides', cmd: 'DELETE', ident },
    ]),
    { table: 'kpi_daily_snapshots', cmd: 'SELECT', ident: 'dm_only' },
    { table: 'kpi_daily_snapshots', cmd: 'SELECT', ident: 'super_only' },
  ],
}
