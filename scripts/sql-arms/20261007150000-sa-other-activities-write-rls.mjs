// Other Activities write RLS (20261007150000). Throwaway Postgres with the LIVE
// sa_other_activities policies (prod pg_policies read 2026-10-07) and real role
// shapes (every SA is ['guard','supervisor','sa']). Proves:
//   pre-fix  a pure supervisor / guard can INSERT directly, and a submitter can
//            UPDATE their own row (the gaps);
//   post-fix INSERT only for sa / admin / super_admin / department_manager acting
//            as themselves and active; supervisor, guard, an inactive SA, a
//            stranger's submitted_by and a profile-less user are refused;
//            UPDATE only for an admin (the SA submitter's own row: 0 rows);
//            DELETE and SELECT are unchanged.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { readFileSync } from 'node:fs'

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const SA = 1, SUP = 2, GUARD = 3, ADMIN = 4, SUPER = 5, DEPT = 6, INACTIVE_SA = 7, NOPROFILE = 8, SA2 = 9, SA3 = 10
// Each login's own employees row (employees.user_id). SA3 has none: it is only a LINKED login of SA2's employee.
const EMP_OF = { [SA]: 101, [SA2]: 102, [ADMIN]: 103, [SUPER]: 104, [DEPT]: 105, [SUP]: 106, [GUARD]: 107, [INACTIVE_SA]: 108 }
const EMP = EMP_OF[SA]
const employeeRows = Object.entries(EMP_OF).map(([u, e]) =>
  `  ('${id(e)}', '${id(u)}', ${Number(u) === SA2 ? `ARRAY['${id(SA3)}'::uuid]` : 'ARRAY[]::uuid[]'}, 'pii ${e}')`).join(',\n')
const ROW_SA = 201, ROW_SA2 = 202

const roles = `(SELECT profiles.roles FROM profiles WHERE profiles.id = (SELECT auth.uid()))`

// Verbatim shape of prod pg_policies, 2026-10-07.
const livePolicies = `
CREATE POLICY "sa_other: sa insert own" ON sa_other_activities FOR INSERT TO authenticated
  WITH CHECK ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())));
CREATE POLICY "sa_other: read own or sa+" ON sa_other_activities FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND ((submitted_by = (SELECT auth.uid())) OR (${roles} && ARRAY['sa'::text,'supervisor'::text,'admin'::text])));
CREATE POLICY "sa_other: sa update own" ON sa_other_activities FOR UPDATE TO authenticated
  USING ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())))
  WITH CHECK ((SELECT is_active_user()) AND (submitted_by = (SELECT auth.uid())));
CREATE POLICY "sa_other: admin delete" ON sa_other_activities FOR DELETE TO authenticated
  USING ((SELECT is_active_user()) AND (${roles} && ARRAY['admin'::text]));
`

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, anon;
-- Live is_active_user() reads profiles.is_active; mirrored here with a flag column.
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[], is_active boolean NOT NULL DEFAULT true);
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  AS $$ SELECT coalesce((SELECT is_active FROM public.profiles WHERE id = auth.uid()), false) $$;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;
INSERT INTO public.profiles (id, roles, is_active) VALUES
  ('${id(SA)}',   ARRAY['guard','supervisor','sa'], true),
  ('${id(SA2)}',  ARRAY['guard','supervisor','sa'], true),
  ('${id(SUP)}',  ARRAY['guard','supervisor'], true),
  ('${id(GUARD)}', ARRAY['guard'], true),
  ('${id(ADMIN)}', ARRAY['admin'], true),
  ('${id(SUPER)}', ARRAY['super_admin'], true),
  ('${id(DEPT)}',  ARRAY['department_manager'], true),
  ('${id(INACTIVE_SA)}', ARRAY['guard','supervisor','sa'], false),
  ('${id(SA3)}', ARRAY['guard','supervisor','sa'], true);
-- LIVE employees shape: SELECT policy USING (is_active_user()); authenticated holds only a
-- COLUMN grant (id, user_id, linked_user_ids are among them, load-bearing for RLS joins).
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[] NOT NULL DEFAULT '{}', full_name text);
INSERT INTO public.employees (id, user_id, linked_user_ids, full_name) VALUES
${employeeRows};
ALTER TABLE public.employees ENABLE ROW LEVEL SECURITY;
CREATE POLICY "employees: authenticated read" ON public.employees FOR SELECT TO authenticated USING ((SELECT is_active_user()));
CREATE TABLE public.sa_other_activities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id uuid NOT NULL REFERENCES public.employees(id),
  submitted_by uuid NOT NULL,
  category text NOT NULL DEFAULT 'other',
  description text);
INSERT INTO public.sa_other_activities (id, sa_id, submitted_by, description) VALUES
  ('${id(ROW_SA)}',  '${id(EMP)}', '${id(SA)}',  'sa row'),
  ('${id(ROW_SA2)}', '${id(EMP)}', '${id(SA2)}', 'sa2 row');
ALTER TABLE public.sa_other_activities ENABLE ROW LEVEL SECURITY;
${livePolicies}
GRANT SELECT ON public.profiles TO authenticated;
GRANT SELECT (id, user_id, linked_user_ids) ON public.employees TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sa_other_activities TO authenticated;
`

const as = (uid) =>
  `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(uid)}","role":"authenticated"}', false);`
const RLS = 'new row violates row-level security policy'
const ins = (by, emp = EMP_OF[by] ?? 199) => `INSERT INTO sa_other_activities (sa_id, submitted_by) VALUES ('${id(emp)}', '${id(by)}')`
// Write arms assert the row count so an RLS filter can never pass silently.
const rows = (sql, n, label) =>
  `DO $t$ DECLARE c int; BEGIN ${sql}; GET DIAGNOSTICS c = ROW_COUNT; IF c <> ${n} THEN RAISE EXCEPTION '${label}: expected ${n} row(s), got %', c; END IF; END $t$;`
const count = (sql, n, label) =>
  `DO $t$ DECLARE c int; BEGIN SELECT count(*) INTO c FROM (${sql}) q; IF c <> ${n} THEN RAISE EXCEPTION '${label}: expected ${n}, got %', c; END IF; END $t$;`
const upd = (rowId) => `UPDATE sa_other_activities SET description = 'edited' WHERE id = '${id(rowId)}'`
const del = (rowId) => `DELETE FROM sa_other_activities WHERE id = '${id(rowId)}'`

const migrationFile = 'supabase/migrations/20261007150000_sa_other_activities_write_rls.sql'
const policyBlock = (() => {
  const s = readFileSync(migrationFile, 'utf8')
  return s.slice(s.indexOf('-- BEGIN POLICIES'), s.indexOf('-- END POLICIES'))
})()
const twice = policyBlock + '\n' + policyBlock

export default {
  fixture,
  payloadFrom: {
    file: 'supabase/migrations/20261007150000_sa_other_activities_write_rls.sql',
    from: '-- BEGIN POLICIES',
    to: '-- END POLICIES',
  },
  arms: [
    // ── Fixture faithfulness: the live policies reproduce every gap. ──
    { name: 'pre-fix: a pure supervisor can INSERT directly', payload: 'SELECT 1;',
      check: as(SUP) + rows(ins(SUP), 1, 'sup insert'), expect: 'pass' },
    { name: 'pre-fix: a guard can INSERT directly', payload: 'SELECT 1;',
      check: as(GUARD) + rows(ins(GUARD), 1, 'guard insert'), expect: 'pass' },
    { name: "pre-fix: an SA can insert with another employee's sa_id (payroll attribution forgery)", payload: 'SELECT 1;',
      check: as(SA) + rows(ins(SA, EMP_OF[SA2]), 1, 'sa forged sa_id'), expect: 'pass' },
    { name: 'pre-fix: an SA can UPDATE its own row', payload: 'SELECT 1;',
      check: as(SA) + rows(upd(ROW_SA), 1, 'sa update'), expect: 'pass' },

    // ── INSERT: SA or admin tier, as yourself, active. ──
    { name: 'SA inserts as itself', check: as(SA) + rows(ins(SA), 1, 'sa insert'), expect: 'pass' },
    { name: 'admin inserts as itself', check: as(ADMIN) + rows(ins(ADMIN), 1, 'admin insert'), expect: 'pass' },
    { name: 'super_admin (no injected admin) inserts as itself', check: as(SUPER) + rows(ins(SUPER), 1, 'super insert'), expect: 'pass' },
    { name: 'department_manager (no injected admin) inserts as itself', check: as(DEPT) + rows(ins(DEPT), 1, 'dept insert'), expect: 'pass' },
    { name: 'pure supervisor INSERT refused', check: as(SUP) + ins(SUP), expectError: RLS },
    { name: 'guard INSERT refused', check: as(GUARD) + ins(GUARD), expectError: RLS },
    { name: "SA cannot insert with someone else's submitted_by (own sa_id, so only the submitted_by pin refuses)", check: as(SA) + ins(SA2, EMP_OF[SA]), expectError: RLS },
    { name: "admin cannot insert with someone else's submitted_by (own sa_id, so only the submitted_by pin refuses)", check: as(ADMIN) + ins(SA, EMP_OF[ADMIN]), expectError: RLS },
    { name: 'inactive SA INSERT refused', check: as(INACTIVE_SA) + ins(INACTIVE_SA), expectError: RLS },
    { name: 'a user with no profile row INSERT refused', check: as(NOPROFILE) + ins(NOPROFILE), expectError: RLS },

    // ── INSERT sa_id pin: only as yourself (employees.user_id OR linked_user_ids). ──
    { name: "SA cannot insert with another employee's sa_id", check: as(SA) + ins(SA, EMP_OF[SA2]), expectError: RLS },
    { name: "admin cannot insert with another employee's sa_id", check: as(ADMIN) + ins(ADMIN, EMP_OF[SA]), expectError: RLS },
    { name: 'SA cannot insert with an sa_id that matches no employee', check: as(SA) + ins(SA, 199), expectError: RLS },
    { name: 'SA inserts with its own sa_id via employees.user_id', check: as(SA2) + rows(ins(SA2, EMP_OF[SA2]), 1, 'sa2 insert'), expect: 'pass' },
    { name: "a linked login inserts with its alias employee's sa_id (linked_user_ids)", check: as(SA3) + rows(ins(SA3, EMP_OF[SA2]), 1, 'linked insert'), expect: 'pass' },
    { name: "a linked login cannot insert with an unrelated employee's sa_id", check: as(SA3) + ins(SA3, EMP_OF[SA]), expectError: RLS },
    { name: 'the employees-RLS subquery resolves for every allowed role (active users see employees)',
      check: [SA, ADMIN, SUPER, DEPT].map((u) => as(u) + count("SELECT 1 FROM employees WHERE user_id = '" + id(u) + "'", 1, 'own employee') + 'RESET ROLE;').join('\n'), expect: 'pass' },

    // ── Postcondition: a stray / missing policy makes the migration raise. ──
    { name: 'a stray permissive INSERT policy makes the migration raise', payload: undefined,
      setup: 'CREATE POLICY "sa_other: stray" ON sa_other_activities FOR INSERT TO authenticated WITH CHECK (true);',
      check: 'SELECT 1;', expectError: 'unexpected policy INSERT|sa_other: stray' },
    { name: 'a stray FOR ALL policy makes the migration raise',
      setup: 'CREATE POLICY "sa_other: stray all" ON sa_other_activities FOR ALL TO authenticated USING (true) WITH CHECK (true);',
      check: 'SELECT 1;', expectError: 'unexpected policy ALL|sa_other: stray all' },
    { name: 'a missing SELECT policy makes the migration raise',
      setup: 'DROP POLICY "sa_other: read own or sa+" ON sa_other_activities;',
      check: 'SELECT 1;', expectError: 'missing policy SELECT|sa_other: read own or sa+' },
    { name: 'the postcondition accumulates and counts every problem (typed appends, one raise)',
      setup: 'CREATE POLICY "sa_other: stray" ON sa_other_activities FOR INSERT TO authenticated WITH CHECK (true); DROP POLICY "sa_other: admin delete" ON sa_other_activities;',
      check: 'SELECT 1;', expectError: '2 problem(s)' },

    // ── UPDATE: admin only. ──
    { name: "admin updates any submitter's row", check: as(ADMIN) + rows(upd(ROW_SA), 1, 'admin update'), expect: 'pass' },
    { name: 'SA cannot UPDATE its own row (0 rows)', check: as(SA) + rows(upd(ROW_SA), 0, 'sa update'), expect: 'pass' },
    { name: 'pure supervisor cannot UPDATE (0 rows)', check: as(SUP) + rows(upd(ROW_SA), 0, 'sup update'), expect: 'pass' },
    { name: 'admin may also re-assign submitted_by (WITH CHECK is admin-only, not submitter-pinned)',
      check: as(ADMIN) + rows(`UPDATE sa_other_activities SET submitted_by = '${id(ADMIN)}' WHERE id = '${id(ROW_SA)}'`, 1, 'admin reassign'), expect: 'pass' },
    { name: 'inactive SA cannot UPDATE (0 rows)', check: as(INACTIVE_SA) + rows(upd(ROW_SA), 0, 'inactive update'), expect: 'pass' },

    // ── Unchanged: DELETE admin-only, SELECT unchanged. ──
    { name: 'admin deletes', check: as(ADMIN) + rows(del(ROW_SA), 1, 'admin delete'), expect: 'pass' },
    { name: 'SA cannot delete its own row (0 rows)', check: as(SA) + rows(del(ROW_SA), 0, 'sa delete'), expect: 'pass' },
    { name: 'pure supervisor still SEES every row (SELECT unchanged)', check: as(SUP) + count('SELECT 1 FROM sa_other_activities', 2, 'sup sees') , expect: 'pass' },
    { name: 'guard sees none of the SA rows (SELECT unchanged)', check: as(GUARD) + count('SELECT 1 FROM sa_other_activities', 0, 'guard sees'), expect: 'pass' },

    // ── Replay safety: running the policy block twice is a no-op. ──
    { name: 'policy block is replay-safe (applied twice) and still enforces', payload: twice,
      check: as(SA) + rows(ins(SA), 1, 'sa insert') + `RESET ROLE;` + as(SUP) + rows(upd(ROW_SA), 0, 'sup update'), expect: 'pass' },
  ],
}
