// Arms for supabase/migrations/20260910000000_capture_prod_rls_six_tables.sql
//
// Run: node scripts/verify-sql-arms.mjs scripts/sql-arms/20260910000000-capture-prod-rls.mjs
//
// WHY THIS EXISTS. `migration-replay.yml` can only ever build ONE starting
// state — from zero, where the six tables have RLS off and carry only the four
// inert Security-Assistant policies 20260514003001 wrote. The state this
// migration ALSO has to be correct in is production's: RLS already on, all 23
// policies already present. The whole claim of the change is "applying this to
// prod is a no-op", and replay-from-zero is structurally incapable of testing
// it. That is the `prod state` arm below.
//
// The fixture reproduces every object the policy expressions name, with
// production's real column types (uuid / text[] / uuid[]), because the
// postcondition compares an md5 of `pg_get_expr` — a `text` where production has
// `uuid` would deparse a cast into the expression and the fingerprints would
// diverge. That the `from zero` arm passes at all is therefore also a check on
// the fixture: it can only pass if the transcription and the shapes both match.

import fs from 'node:fs'
import path from 'node:path'

const MIGRATION = path.join('supabase', 'migrations', '20260910000000_capture_prod_rls_six_tables.sql')

const SIX = [
  'payroll_periods', 'idof_entries', 'temp_out_guards',
  'branch_guard_slots', 'guard_slot_history', 'notification_settings',
]

/** The FROM-ZERO world: the out-of-band tables as 000_bootstrap recreates them
 *  (RLS off), the referenced tables with production's column types, and the four
 *  INERT, DRIFTED Security-Assistant policies 20260514003001 leaves behind —
 *  they have no is_active_user() conjunct, which is the drift this repairs. */
const fixture = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;

CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[], status text);
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[]);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, client_id uuid);
CREATE TABLE public.detachment_supervisors (employee_id uuid, detachment_id uuid, "position" text);

CREATE FUNCTION public.is_active_user() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND status = 'active');
$$;

CREATE TABLE public.payroll_periods (id uuid PRIMARY KEY, start_date date, end_date date);
CREATE TABLE public.idof_entries (id uuid PRIMARY KEY, detachment_id uuid);
CREATE TABLE public.temp_out_guards (id uuid PRIMARY KEY, detachment_id uuid);
CREATE TABLE public.branch_guard_slots (id uuid PRIMARY KEY, detachment_id uuid);
CREATE TABLE public.guard_slot_history (id uuid PRIMARY KEY, detachment_id uuid);
CREATE TABLE public.notification_settings (type text PRIMARY KEY, emails text);

-- The pre-2026-09-07 default ACL handed both session roles the full bundle on
-- every new public table. That grant is what makes RLS-off a real exposure and
-- what the postcondition's positive control asserts is still in place.
${SIX.map((t) => `GRANT ALL ON public.${t} TO anon, authenticated, service_role;`).join('\n')}

-- The four policies the repo really does write (20260513006000 -> 20260514000001
-- -> 20260514003001), verbatim in shape: no is_active_user() conjunct, and RLS
-- never enabled, so Postgres has never consulted them.
CREATE POLICY "branch_guard_slots_sa_insert" ON public.branch_guard_slots FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.detachment_supervisors ds
    JOIN public.employees e ON e.id = ds.employee_id
    JOIN public.detachments asg_d ON asg_d.id = ds.detachment_id
    JOIN public.detachments tgt_d ON tgt_d.id = branch_guard_slots.detachment_id
    WHERE ds.position = 'Security Assistant'
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
      AND asg_d.client_id = tgt_d.client_id));
CREATE POLICY "guard_slot_history_sa_insert" ON public.guard_slot_history FOR INSERT TO authenticated
  WITH CHECK (EXISTS (SELECT 1 FROM public.detachment_supervisors ds
    JOIN public.employees e ON e.id = ds.employee_id
    JOIN public.detachments asg_d ON asg_d.id = ds.detachment_id
    JOIN public.detachments tgt_d ON tgt_d.id = guard_slot_history.detachment_id
    WHERE ds.position = 'Security Assistant'
      AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY(e.linked_user_ids))
      AND asg_d.client_id = tgt_d.client_id));
`

/** The migration split in two: the DDL, and the postcondition that judges it.
 *  Kept apart so a control can inject a defect BETWEEN them — sabotage placed
 *  before the DDL would simply be overwritten by the DROP/CREATE and the arm
 *  would read as a pass. */
const [payload, check] = (() => {
  const lines = fs.readFileSync(MIGRATION, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.startsWith('alter table public.payroll_periods enable row level security;'))
  const m = lines.findIndex((l) => l.startsWith('do $verify$'))
  const b = lines.findIndex((l) => l.startsWith('$verify$;'))
  if (a === -1 || m === -1 || b === -1) throw new Error('anchors not found — did the migration change shape?')
  return [lines.slice(a, m).join('\n'), lines.slice(m, b + 1).join('\n')]
})()

export default {
  fixture,
  payload,
  check,
  arms: [
    // --- fidelity: the check must have teeth against the REAL pre-fix state ---
    // Run the postcondition over the from-zero world with the migration's DDL
    // removed. If this ever passes, the fixture is not the world the migration
    // is meant to change and every arm below is worth nothing.
    {
      name: 'FIDELITY the postcondition fails on the untouched from-zero world',
      payload: '',
      expectError: 'RLS is NOT enabled on: payroll_periods idof_entries temp_out_guards',
    },
    {
      name: 'FIDELITY the same run also names the missing policy fingerprints',
      payload: '',
      expectError: 'production has and this database does not',
    },

    // --- the two worlds the migration must both satisfy ---------------------
    { name: 'passes from zero (RLS off, 4 inert drifted SA policies)', expect: 'pass' },
    {
      name: 'passes on the PROD state — RLS already on, all 23 policies present (the no-op claim)',
      // Applying the migration's own DDL first IS production's state, by
      // construction: this migration is the definition of what prod has.
      setup: payload,
      expect: 'pass',
    },

    // --- every control must still FAIL when broken --------------------------
    {
      name: 'CONTROL a dropped policy is caught',
      inject: 'DROP POLICY "idof_read_all" ON public.idof_entries;',
      expectError: 'production has and this database does not: idof_entries|idof_read_all',
    },
    {
      name: 'CONTROL a policy that lost its is_active_user() conjunct is caught (the exact drift being repaired)',
      inject: `DROP POLICY "temp_out_read" ON public.temp_out_guards;
               CREATE POLICY "temp_out_read" ON public.temp_out_guards FOR SELECT TO authenticated USING (true);`,
      expectError: 'production has and this database does not: temp_out_guards|temp_out_read',
    },
    {
      name: 'CONTROL a policy re-roled from authenticated to PUBLIC is caught',
      inject: `DROP POLICY "payroll_periods_read" ON public.payroll_periods;
               CREATE POLICY "payroll_periods_read" ON public.payroll_periods FOR SELECT
                 USING ((select is_active_user()) and true);`,
      expectError: 'payroll_periods|payroll_periods_read|r|PUBLIC',
    },
    {
      name: 'CONTROL an EXTRA policy nobody reviewed is caught',
      inject: `CREATE POLICY "surprise" ON public.guard_slot_history FOR DELETE TO authenticated USING (true);`,
      expectError: 'this database has and production does not: guard_slot_history|surprise',
    },
    {
      name: 'CONTROL RLS switched back off is caught',
      inject: 'ALTER TABLE public.notification_settings DISABLE ROW LEVEL SECURITY;',
      expectError: 'RLS is NOT enabled on: notification_settings',
    },
    {
      name: 'CONTROL FORCE row level security is caught (it would subject the owner too)',
      inject: 'ALTER TABLE public.branch_guard_slots FORCE ROW LEVEL SECURITY;',
      expectError: 'FORCE row level security is ON for: branch_guard_slots',
    },
    {
      name: 'CONTROL the positive arm — authenticated losing SELECT is caught',
      // inject, not setup: this migration issues no GRANTs, but a revoke placed
      // in setup would still be the state the check sees, so use inject to keep
      // the arm honest about WHEN the damage happens.
      inject: 'REVOKE ALL ON public.payroll_periods FROM authenticated;',
      expectError: 'authenticated LOST SELECT on: payroll_periods',
    },

    // --- the accumulator: ONE run must report ALL the problems ---------------
    {
      name: 'ACCUMULATOR four independent defects are all named in one failure',
      inject: `
        ALTER TABLE public.notification_settings DISABLE ROW LEVEL SECURITY;
        ALTER TABLE public.branch_guard_slots FORCE ROW LEVEL SECURITY;
        REVOKE ALL ON public.payroll_periods FROM authenticated;
        DROP POLICY "idof_read_all" ON public.idof_entries;`,
      expectError: '4 postcondition(s) failed',
    },
  ],
}
