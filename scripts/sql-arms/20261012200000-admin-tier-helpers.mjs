// scripts/sql-arms/20261012200000-admin-tier-helpers.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// PR 1 of the admin-tier RLS rewrite (spec docs/superpowers/specs/2026-10-08-rls-admin-tier-pr1-design.md).
// The fixture holds prod's pre-PR-1 is_admin()/is_admin_or_supervisor() verbatim (pg_get_functiondef,
// 2026-10-08). The payload is the whole migration. Behaviour-neutral for every profile that holds 'admin',
// and tier-only profiles join the tier.
import { readFileSync } from 'node:fs'
import { ADMIN_TIER_HELPERS, bodyFingerprint, FINGERPRINT_SQL } from '../lib/admin-tier-contract.mjs'
import { extractFunctionDefinitions } from '../lib/admin-tier-matchers.mjs'

const MIGRATION = 'supabase/migrations/20261012200000_admin_tier_helpers.sql'
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const as = (n) => `RESET ROLE; SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(n)}","role":"authenticated"}', false);`

// person -> roles, status. 9 has no profile row.
const PEOPLE = {
  1: ["ARRAY['admin']", 'active'],
  2: ["ARRAY['super_admin']", 'active'],
  3: ["ARRAY['department_manager']", 'active'],
  4: ["ARRAY['super_admin','admin']", 'active'],
  5: ["ARRAY['guard','supervisor','sa']", 'active'],
  6: ["ARRAY['guard','supervisor']", 'active'],
  7: ["ARRAY['guard']", 'active'],
  8: ["ARRAY['super_admin','admin']", 'inactive'],
  10: ['NULL', 'active'],
  11: ["ARRAY[]::text[]", 'active'],
}
const ALL = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
const T = true
const F = false
// Expected answers per person, in ALL order.
const IS_ADMIN_BEFORE = [T, F, F, T, F, F, F, T, F, F, F]
const IS_ADMIN_TIER = [T, T, T, T, F, F, F, T, F, F, F] // status is is_active_user()'s job, as today
const IS_ADMIN_OR_SUP_BEFORE = [T, F, F, T, T, T, F, T, F, F, F]
const IS_ADMIN_OR_SUP_AFTER = [T, T, T, T, T, T, F, T, F, F, F]

const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$
  SELECT nullif(current_setting('request.jwt.claims', true)::json->>'sub', '')::uuid $f$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[], status text NOT NULL DEFAULT 'active');
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
INSERT INTO public.profiles (id, roles, status) VALUES
${Object.entries(PEOPLE).map(([n, [r, s]]) => `  ('${id(n)}', ${r}, '${s}')`).join(',\n')};
-- prod, 2026-10-08, verbatim bodies:
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $f$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid()) and roles @> array['admin']::text[]
  );
$f$;
CREATE FUNCTION public.is_admin_or_supervisor() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $f$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid())
      and roles && array['admin', 'supervisor']::text[]
  );
$f$;
REVOKE ALL ON FUNCTION public.is_admin(), public.is_admin_or_supervisor() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin(), public.is_admin_or_supervisor() TO authenticated, service_role;
-- Probe tables gated the way the 37 prod policies are.
CREATE TABLE public.probe_admin (id int); INSERT INTO public.probe_admin VALUES (1), (2), (3);
CREATE TABLE public.probe_sup (id int);   INSERT INTO public.probe_sup VALUES (1), (2), (3);
ALTER TABLE public.probe_admin ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.probe_sup ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.probe_admin, public.probe_sup TO authenticated;
CREATE POLICY probe_admin_read ON public.probe_admin FOR SELECT TO authenticated USING ((SELECT public.is_admin()));
CREATE POLICY probe_sup_read ON public.probe_sup FOR SELECT TO authenticated USING ((SELECT public.is_admin_or_supervisor()));
`

const truth = (expr, answers, label) => ALL.map((n, i) => `${as(n)}
DO $c$ BEGIN
  IF (SELECT ${expr}) IS DISTINCT FROM ${answers[i]} THEN
    RAISE EXCEPTION '${label}: person ${n} got %, expected ${answers[i]}', (SELECT ${expr});
  END IF;
END $c$;`).join('\n') + '\nRESET ROLE;'

const rows = (table, answers, label) => ALL.map((n, i) => `${as(n)}
DO $c$ BEGIN
  IF (SELECT count(*) FROM public.${table}) <> ${answers[i] ? 3 : 0} THEN
    RAISE EXCEPTION '${label}: person ${n} saw % rows', (SELECT count(*) FROM public.${table});
  END IF;
END $c$;`).join('\n') + '\nRESET ROLE;'

// Generic-plan cross-user probe: a plan cached while one user runs must not answer for the next.
const planProbe = (fn, label) => `
RESET ROLE;
CREATE TABLE public.plan_${label} (id int); INSERT INTO public.plan_${label} VALUES (1), (2), (3);
ALTER TABLE public.plan_${label} ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.plan_${label} TO authenticated;
CREATE POLICY plan_${label}_read ON public.plan_${label} FOR SELECT TO authenticated USING ((SELECT public.${fn}()));
SET plan_cache_mode = force_generic_plan;
${as(4)}
-- Create the temp schema before PREPARE: creating it later invalidates cached plans (a silent replan).
CREATE TEMP TABLE r_${label}_warm (x int);
PREPARE q_${label}(int) AS SELECT count(*) AS n FROM public.plan_${label} WHERE id > $1;
CREATE TEMP TABLE r_${label}_tier_first AS EXECUTE q_${label}(0);
SELECT set_config('request.jwt.claims', '{"sub":"${id(7)}","role":"authenticated"}', false);
CREATE TEMP TABLE r_${label}_guard_second AS EXECUTE q_${label}(0);
DEALLOCATE q_${label};
PREPARE q2_${label}(int) AS SELECT count(*) AS n FROM public.plan_${label} WHERE id > $1;
CREATE TEMP TABLE r_${label}_guard_first AS EXECUTE q2_${label}(0);
SELECT set_config('request.jwt.claims', '{"sub":"${id(4)}","role":"authenticated"}', false);
CREATE TEMP TABLE r_${label}_tier_second AS EXECUTE q2_${label}(0);
DO $c$ BEGIN
  IF (SELECT generic_plans FROM pg_prepared_statements WHERE name = 'q2_${label}') < 2 THEN
    RAISE EXCEPTION 'plan-cache arm (${label}) never ran a generic plan';
  END IF;
  IF (SELECT n FROM r_${label}_tier_first) <> 3 THEN RAISE EXCEPTION 'plan (${label}): tier user saw % rows', (SELECT n FROM r_${label}_tier_first); END IF;
  IF (SELECT n FROM r_${label}_guard_second) <> 0 THEN RAISE EXCEPTION 'plan-cache leak (${label}): guard saw % rows through a plan cached for a tier user', (SELECT n FROM r_${label}_guard_second); END IF;
  IF (SELECT n FROM r_${label}_guard_first) <> 0 THEN RAISE EXCEPTION 'plan (${label}): guard saw % rows', (SELECT n FROM r_${label}_guard_first); END IF;
  IF (SELECT n FROM r_${label}_tier_second) <> 3 THEN RAISE EXCEPTION 'plan-cache leak (${label}): tier user saw % rows through a plan cached for a guard', (SELECT n FROM r_${label}_tier_second); END IF;
END $c$;
RESET ROLE; RESET plan_cache_mode;`

// Read at load: before the migration exists this throws ENOENT, which is the expected first failure.
const UNIT = readFileSync(MIGRATION, 'utf8').split('-- BEGIN UNIT')[1].split('-- END UNIT')[0]

// Fingerprint parity: the migration postcondition hashes prosrc in SQL, the catalog audit hashes it in JS.
// btrim() strips only spaces, so the SQL must collapse whitespace FIRST; "trim then collapse" disagreed with
// JS on all four helper bodies (each starts with a newline; measured on Postgres 17.6, 2026-10-09).
// Samples: tabs, newlines, CR, VT, FF, leading/trailing runs, empty. JS answers are computed here, at load.
const FP_SAMPLES = ['\n\tSELECT  1\n', '\r\n SELECT\t\t1 \n\n', '  \v\fx  ', '', 'no-ws', '\tlead', 'trail\n', ' a \t b \r\n c ']
const dollar = (s) => { let t = 's'; while (s.includes(`$${t}$`)) t += 's'; return `$${t}$${s}$${t}$` }
const MIGRATION_BODIES = new Map(extractFunctionDefinitions(readFileSync(MIGRATION, 'utf8')).map((d) => [d.name, d.body]))
const fingerprintParity = (sqlFp) => `DO $c$ BEGIN
${FP_SAMPLES.map((s, i) => `  IF ${sqlFp(dollar(s))} IS DISTINCT FROM '${bodyFingerprint(s)}' THEN RAISE EXCEPTION 'fingerprint parity: sample ${i} SQL % <> JS ${bodyFingerprint(s)}', ${sqlFp(dollar(s))}; END IF;`).join('\n')}
${ADMIN_TIER_HELPERS.map((h) => {
    const js = bodyFingerprint(MIGRATION_BODIES.get(h.signature.replace(/^public\./, '').replace(/\(.*$/, '')))
    const live = `(SELECT ${sqlFp('prosrc')} FROM pg_proc WHERE oid = to_regprocedure('${h.signature}'))`
    return `  IF ${live} IS DISTINCT FROM '${js}' OR '${js}' <> '${h.initialBodyMd5 ?? h.bodyMd5}' THEN RAISE EXCEPTION 'fingerprint parity: ${h.signature} SQL % / JS ${js} / contract ${h.initialBodyMd5 ?? h.bodyMd5}', ${live}; END IF;`
  }).join('\n')}
END $c$;`

export default {
  fixture,
  payloadFrom: { file: MIGRATION, from: '-- BEGIN UNIT', to: '-- END UNIT' },
  arms: [
    { name: 'pre-fix: is_admin() admits only holders of admin', payload: 'SELECT 1;', check: truth('public.is_admin()', IS_ADMIN_BEFORE, 'before is_admin') + rows('probe_admin', IS_ADMIN_BEFORE, 'before probe_admin'), expect: 'pass' },
    { name: 'pre-fix: is_admin_or_supervisor() admits admin + supervisor holders only', payload: 'SELECT 1;', check: truth('public.is_admin_or_supervisor()', IS_ADMIN_OR_SUP_BEFORE, 'before is_admin_or_sup'), expect: 'pass' },
    { name: 'is_admin_tier() truth table', check: truth('public.is_admin_tier()', IS_ADMIN_TIER, 'is_admin_tier'), expect: 'pass' },
    { name: 'is_admin() now answers the tier (every admin holder unchanged)', check: truth('public.is_admin()', IS_ADMIN_TIER, 'after is_admin') + rows('probe_admin', IS_ADMIN_TIER, 'after probe_admin'), expect: 'pass' },
    { name: 'is_admin_or_supervisor() = tier OR supervisor', check: truth('public.is_admin_or_supervisor()', IS_ADMIN_OR_SUP_AFTER, 'after is_admin_or_sup') + rows('probe_sup', IS_ADMIN_OR_SUP_AFTER, 'after probe_sup'), expect: 'pass' },
    {
      name: 'has_admin_tier_role(): each role, NULL and empty',
      check: `DO $c$ BEGIN
  IF NOT public.has_admin_tier_role(ARRAY['admin']) OR NOT public.has_admin_tier_role(ARRAY['super_admin'])
     OR NOT public.has_admin_tier_role(ARRAY['department_manager']) OR NOT public.has_admin_tier_role(ARRAY['guard','super_admin'])
     OR public.has_admin_tier_role(ARRAY['sa','supervisor','guard']) OR public.has_admin_tier_role(NULL)
     OR public.has_admin_tier_role(ARRAY[]::text[]) OR public.has_admin_tier_role(ARRAY['Admin'])
  THEN RAISE EXCEPTION 'has_admin_tier_role truth table wrong'; END IF;
END $c$;`,
      expect: 'pass',
    },
    { name: 'anon cannot execute is_admin_tier()', check: 'RESET ROLE; SET ROLE anon; SELECT public.is_admin_tier();', expectError: 'permission denied for function is_admin_tier' },
    { name: 'a stray anon grant on is_admin() is revoked again', setup: 'GRANT EXECUTE ON FUNCTION public.is_admin() TO anon;', check: 'RESET ROLE; SET ROLE anon; SELECT public.is_admin();', expectError: 'permission denied for function is_admin' },
    {
      name: 'postcondition bites: a pre-existing is_admin_tier() owned by another role makes the unit raise',
      setup: `CREATE ROLE intruder; CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS 'SELECT true';
ALTER FUNCTION public.is_admin_tier() OWNER TO intruder;`,
      check: 'SELECT 1;',
      expectError: 'public.is_admin_tier() owner is intruder',
    },
    {
      // A branch no CREATE OR REPLACE / REVOKE can repair: something outside the unit re-grants after every REVOKE.
      name: 'postcondition bites: an event trigger that re-grants anon after each REVOKE makes the unit raise',
      setup: `CREATE FUNCTION public.regrant_anon() RETURNS event_trigger LANGUAGE plpgsql AS $t$ BEGIN
  IF to_regprocedure('public.is_admin_tier()') IS NOT NULL AND NOT has_function_privilege('anon', 'public.is_admin_tier()', 'EXECUTE') THEN
    GRANT EXECUTE ON FUNCTION public.is_admin_tier() TO anon;
  END IF;
END $t$;
CREATE EVENT TRIGGER regrant_anon ON ddl_command_end WHEN TAG IN ('REVOKE') EXECUTE FUNCTION public.regrant_anon();`,
      check: 'SELECT 1;',
      expectError: 'public.is_admin_tier() executable by anon',
    },
    { name: 'applied twice is a no-op', payload: UNIT + UNIT, check: truth('public.is_admin()', IS_ADMIN_TIER, 'twice'), expect: 'pass' },
    { name: 'generic plan does not leak across users: is_admin_tier()', check: planProbe('is_admin_tier', 'tier'), expect: 'pass' },
    { name: 'generic plan does not leak across users: is_admin()', check: planProbe('is_admin', 'admin'), expect: 'pass' },
    {
      // Also the evidence that the probe really REUSES one cached plan across users: an IMMUTABLE helper is
      // folded at plan time, so it can only leak if the guard's execution ran the tier user's plan.
      name: 'negative control: an IMMUTABLE is_admin_tier() leaks through a generic plan (the plan arm has teeth)',
      inject: 'ALTER FUNCTION public.is_admin_tier() IMMUTABLE;',
      check: planProbe('is_admin_tier', 'immut'),
      expectError: 'plan-cache leak (immut)',
    },
    {
      name: 'fingerprint parity: SQL md5(btrim(regexp_replace(…))) = JS bodyFingerprint (samples + the 4 installed bodies)',
      check: fingerprintParity(FINGERPRINT_SQL),
      expect: 'pass',
    },
    {
      // Negative control: the old SQL order (trim, then collapse) must DISAGREE, or the parity arm proves nothing.
      name: 'negative control: trim-then-collapse SQL disagrees with JS (the parity arm has teeth)',
      check: fingerprintParity((e) => `md5(regexp_replace(btrim(${e}), '\\s+', ' ', 'g'))`),
      expectError: 'fingerprint parity: sample 0',
    },
  ],
}
