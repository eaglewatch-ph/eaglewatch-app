// DMC roster (dmc_added_guards) admin-tier RLS (20261008130000). Throwaway Postgres with the
// LIVE dmc_added_guards policies (prod pg_policies read 2026-10-08, all TO authenticated, role
// array sa|supervisor|admin) and real role shapes (every SA is ['guard','supervisor','sa']).
// Proves:
//   pre-fix  a super_admin / department_manager WITHOUT the injected admin bit is refused on
//            SELECT / INSERT / DELETE (the gap the app gate already closed);
//   post-fix sa, supervisor, admin, super_admin and department_manager can SELECT, INSERT (as
//            themselves) and DELETE; a guard and an inactive tier account are refused; an INSERT
//            whose added_by is not the caller is refused for every role; there is still no UPDATE.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { readFileSync } from 'node:fs'

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const SA = 1, SUP = 2, GUARD = 3, ADMIN = 4, SUPER = 5, DEPT = 6, INACTIVE_SUPER = 7, INACTIVE_DEPT = 8, NOPROFILE = 9
const TIER = [SA, SUP, ADMIN, SUPER, DEPT]
const ROW = (u) => 300 + u // one pre-existing roster row per user, for the DELETE / SELECT arms
const DET = 900, GUARD_EMP = 901

const roles = `(SELECT roles FROM profiles WHERE id = (SELECT auth.uid()))`

// Verbatim shape of prod pg_policies, 2026-10-08.
const livePolicies = `
CREATE POLICY "dmc_added_guards: sa supervisor admin read" ON dmc_added_guards FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (${roles} && ARRAY['sa','supervisor','admin']::text[]));
CREATE POLICY "dmc_added_guards: sa supervisor admin insert" ON dmc_added_guards FOR INSERT TO authenticated
  WITH CHECK ((SELECT is_active_user()) AND (added_by = (SELECT auth.uid())) AND (${roles} && ARRAY['sa','supervisor','admin']::text[]));
CREATE POLICY "dmc_added_guards: sa supervisor admin delete" ON dmc_added_guards FOR DELETE TO authenticated
  USING ((SELECT is_active_user()) AND (${roles} && ARRAY['sa','supervisor','admin']::text[]));
`

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, anon;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[], is_active boolean NOT NULL DEFAULT true);
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  AS $$ SELECT coalesce((SELECT is_active FROM public.profiles WHERE id = auth.uid()), false) $$;
GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;
INSERT INTO public.profiles (id, roles, is_active) VALUES
  ('${id(SA)}',    ARRAY['guard','supervisor','sa'], true),
  ('${id(SUP)}',   ARRAY['guard','supervisor'], true),
  ('${id(GUARD)}', ARRAY['guard'], true),
  ('${id(ADMIN)}', ARRAY['admin'], true),
  ('${id(SUPER)}', ARRAY['super_admin'], true),
  ('${id(DEPT)}',  ARRAY['department_manager'], true),
  ('${id(INACTIVE_SUPER)}', ARRAY['super_admin'], false),
  ('${id(INACTIVE_DEPT)}',  ARRAY['department_manager'], false);
-- dmc_added_guards' FKs (detachments, employees, auth.users) are not what is under test: plain uuids.
CREATE TABLE public.dmc_added_guards (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id  uuid        NOT NULL,
  guard_id       uuid        NOT NULL,
  period_start   date        NOT NULL,
  period_end     date        NOT NULL,
  added_by       uuid        NOT NULL,
  added_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (detachment_id, guard_id, period_start, period_end));
INSERT INTO public.dmc_added_guards (id, detachment_id, guard_id, period_start, period_end, added_by) VALUES
${[...TIER, GUARD, INACTIVE_SUPER, INACTIVE_DEPT].map((u) =>
  `  ('${id(ROW(u))}', '${id(DET)}', '${id(ROW(u))}', '2026-10-01', '2026-10-15', '${id(u)}')`).join(',\n')};
ALTER TABLE public.dmc_added_guards ENABLE ROW LEVEL SECURITY;
${livePolicies}
GRANT SELECT ON public.profiles TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.dmc_added_guards TO authenticated;
`

const as = (uid) =>
  `SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(uid)}","role":"authenticated"}', false);`
const RLS = 'new row violates row-level security policy'
// A fresh (guard_id) per caller so INSERT arms never collide on the UNIQUE key.
const ins = (by, addedBy = by) =>
  `INSERT INTO dmc_added_guards (detachment_id, guard_id, period_start, period_end, added_by) VALUES ('${id(DET)}', '${id(GUARD_EMP + by)}', '2026-10-01', '2026-10-15', '${id(addedBy)}')`
// Write arms assert the row count so an RLS filter can never pass silently.
const rows = (sql, n, label) =>
  `DO $t$ DECLARE c int; BEGIN ${sql}; GET DIAGNOSTICS c = ROW_COUNT; IF c <> ${n} THEN RAISE EXCEPTION '${label}: expected ${n} row(s), got %', c; END IF; END $t$;`
const count = (sql, n, label) =>
  `DO $t$ DECLARE c int; BEGIN SELECT count(*) INTO c FROM (${sql}) q; IF c <> ${n} THEN RAISE EXCEPTION '${label}: expected ${n}, got %', c; END IF; END $t$;`
const del = (u) => `DELETE FROM dmc_added_guards WHERE id = '${id(ROW(u))}'`
const upd = (u) => `UPDATE dmc_added_guards SET period_end = '2026-10-16' WHERE id = '${id(ROW(u))}'`
const NAME = { [SA]: 'sa', [SUP]: 'supervisor', [ADMIN]: 'admin', [SUPER]: 'super_admin (no injected admin)', [DEPT]: 'department_manager (no injected admin)' }

const migrationFile = 'supabase/migrations/20261008130000_dmc_added_guards_admin_tier.sql'
const policyBlock = (() => {
  const s = readFileSync(migrationFile, 'utf8')
  return s.slice(s.indexOf('-- BEGIN POLICIES'), s.indexOf('-- END POLICIES'))
})()
const twice = policyBlock + '\n' + policyBlock

const tierArms = TIER.flatMap((u) => [
  { name: `${NAME[u]} can SELECT the roster`, check: as(u) + count('SELECT 1 FROM dmc_added_guards', 8, `${u} sees`), expect: 'pass' },
  { name: `${NAME[u]} can INSERT as itself`, check: as(u) + rows(ins(u), 1, `${u} insert`), expect: 'pass' },
  { name: `${NAME[u]} can DELETE`, check: as(u) + rows(del(u), 1, `${u} delete`), expect: 'pass' },
  { name: `${NAME[u]} INSERT with added_by = someone else is refused`, check: as(u) + ins(u, GUARD), expectError: RLS },
])

export default {
  fixture,
  payloadFrom: {
    file: 'supabase/migrations/20261008130000_dmc_added_guards_admin_tier.sql',
    from: '-- BEGIN POLICIES',
    to: '-- END POLICIES',
  },
  arms: [
    // ── Fixture faithfulness: the live policies reproduce the gap. ──
    { name: 'pre-fix: super_admin (no injected admin) sees an empty roster', payload: 'SELECT 1;',
      check: as(SUPER) + count('SELECT 1 FROM dmc_added_guards', 0, 'pre super sees'), expect: 'pass' },
    { name: 'pre-fix: department_manager (no injected admin) INSERT is refused', payload: 'SELECT 1;',
      check: as(DEPT) + ins(DEPT), expectError: RLS },
    { name: 'pre-fix: super_admin (no injected admin) DELETE removes 0 rows', payload: 'SELECT 1;',
      check: as(SUPER) + rows(del(SUPER), 0, 'pre super delete'), expect: 'pass' },
    { name: 'pre-fix: a plain admin was already admitted (fixture control)', payload: 'SELECT 1;',
      check: as(ADMIN) + rows(ins(ADMIN), 1, 'pre admin insert'), expect: 'pass' },

    // ── Post-fix: the whole tier + sa + supervisor, as themselves. ──
    ...tierArms,

    // ── Refused: guard, inactive tier accounts, no profile. ──
    { name: 'guard INSERT refused', check: as(GUARD) + ins(GUARD), expectError: RLS },
    { name: 'guard sees none of the roster', check: as(GUARD) + count('SELECT 1 FROM dmc_added_guards', 0, 'guard sees'), expect: 'pass' },
    { name: 'guard DELETE removes 0 rows', check: as(GUARD) + rows(del(GUARD), 0, 'guard delete'), expect: 'pass' },
    { name: 'inactive super_admin INSERT refused', check: as(INACTIVE_SUPER) + ins(INACTIVE_SUPER), expectError: RLS },
    { name: 'inactive super_admin sees none of the roster', check: as(INACTIVE_SUPER) + count('SELECT 1 FROM dmc_added_guards', 0, 'inactive super sees'), expect: 'pass' },
    { name: 'inactive super_admin DELETE removes 0 rows', check: as(INACTIVE_SUPER) + rows(del(INACTIVE_SUPER), 0, 'inactive super delete'), expect: 'pass' },
    { name: 'inactive department_manager INSERT refused', check: as(INACTIVE_DEPT) + ins(INACTIVE_DEPT), expectError: RLS },
    { name: 'inactive department_manager DELETE removes 0 rows', check: as(INACTIVE_DEPT) + rows(del(INACTIVE_DEPT), 0, 'inactive dept delete'), expect: 'pass' },
    { name: 'a user with no profile row INSERT refused', check: as(NOPROFILE) + ins(NOPROFILE), expectError: RLS },

    // ── No UPDATE policy: nobody (admin tier included) can change a roster row. ──
    { name: 'super_admin UPDATE changes 0 rows (there is no UPDATE policy)',
      check: as(SUPER) + rows(upd(SUPER), 0, 'super update'), expect: 'pass' },
    { name: 'admin UPDATE changes 0 rows (there is no UPDATE policy)',
      check: as(ADMIN) + rows(upd(ADMIN), 0, 'admin update'), expect: 'pass' },

    // ── Postcondition: a stray / missing / weakened policy makes the migration raise. ──
    { name: 'a stray permissive INSERT policy makes the migration raise',
      setup: 'CREATE POLICY "dmc_added_guards: stray" ON dmc_added_guards FOR INSERT TO authenticated WITH CHECK (true);',
      check: 'SELECT 1;', expectError: 'unexpected policy INSERT|dmc_added_guards: stray' },
    { name: 'a stray UPDATE policy makes the migration raise',
      setup: 'CREATE POLICY "dmc_added_guards: stray upd" ON dmc_added_guards FOR UPDATE TO authenticated USING (true);',
      check: 'SELECT 1;', expectError: 'unexpected policy UPDATE|dmc_added_guards: stray upd' },
    { name: 'the postcondition accumulates and counts every problem (one raise)',
      setup: 'CREATE POLICY "dmc_added_guards: stray" ON dmc_added_guards FOR INSERT TO authenticated WITH CHECK (true); CREATE POLICY "dmc_added_guards: stray upd" ON dmc_added_guards FOR UPDATE TO authenticated USING (true);',
      check: 'SELECT 1;', expectError: '2 problem(s)' },

    // ── Replay safety: running the policy block twice is a no-op. ──
    { name: 'policy block is replay-safe (applied twice) and still enforces', payload: twice,
      check: as(SUPER) + rows(ins(SUPER), 1, 'super insert') + 'RESET ROLE;' + as(GUARD) + rows(del(GUARD), 0, 'guard delete'), expect: 'pass' },
  ],
}
