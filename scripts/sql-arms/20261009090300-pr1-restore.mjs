// scripts/sql-arms/20261009090300-pr1-restore.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// The PR 1 restore file (docs/runbooks/2026-10-09-rls-admin-tier-pr1-restore.sql) does what it promises:
// §(a) puts is_admin()/is_admin_or_supervisor() back to "holds the admin literal", §(b) drops the CHECK
// within ~2 s or not at all.
import { readFileSync } from 'node:fs'

const section = (f, tag) => readFileSync(f, 'utf8').split(`-- BEGIN ${tag}`)[1].split(`-- END ${tag}`)[0]
const unit = (f) => section(f, 'UNIT')
const RESTORE = 'docs/runbooks/2026-10-09-rls-admin-tier-pr1-restore.sql'
const PR1 = unit('supabase/migrations/20261012200000_admin_tier_helpers.sql')
  + unit('supabase/migrations/20261012200100_profiles_elevated_implies_admin.sql')
  + unit('supabase/migrations/20261012200200_profiles_elevated_implies_admin_validate.sql')
const CONN = `'dbname=arm user=postgres password=throwaway'`
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const as = (n) => `RESET ROLE; SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(n)}","role":"authenticated"}', false);`

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$
  SELECT nullif(current_setting('request.jwt.claims', true)::json->>'sub', '')::uuid $f$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active');
INSERT INTO public.profiles (id, roles) VALUES ('${id(1)}', ARRAY['admin']), ('${id(3)}', ARRAY['department_manager','admin']);
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public'
  AS $f$ select exists (select 1 from public.profiles where id = (select auth.uid()) and roles @> array['admin']::text[]); $f$;
CREATE FUNCTION public.is_admin_or_supervisor() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public'
  AS $f$ select exists (select 1 from public.profiles where id = (select auth.uid()) and roles && array['admin', 'supervisor']::text[]); $f$;
REVOKE ALL ON FUNCTION public.is_admin(), public.is_admin_or_supervisor() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin(), public.is_admin_or_supervisor() TO authenticated, service_role;
`

export default {
  fixture,
  payload: PR1,
  arms: [
    {
      name: 'restore (a): a DM WITHOUT admin is back to is_admin() = false; the definition is the old literal check',
      inject: `ALTER TABLE public.profiles DROP CONSTRAINT profiles_elevated_implies_admin;
UPDATE public.profiles SET roles = ARRAY['department_manager'] WHERE id = '${id(3)}';
${section(RESTORE, 'RESTORE A')}`,
      check: `${as(3)} DO $c$ BEGIN IF (SELECT public.is_admin()) THEN RAISE EXCEPTION 'restore (a) left is_admin() on the tier'; END IF; END $c$;
${as(1)} DO $c$ BEGIN IF NOT (SELECT public.is_admin()) THEN RAISE EXCEPTION 'restore (a) broke plain admin'; END IF; END $c$;
RESET ROLE;
DO $c$ BEGIN IF (SELECT proconfig FROM pg_proc WHERE oid = 'public.is_admin()'::regprocedure) <> ARRAY['search_path=public'] THEN RAISE EXCEPTION 'restore (a) config differs'; END IF; END $c$;
DO $c$ BEGIN IF obj_description('public.is_admin()'::regprocedure, 'pg_proc') IS NOT NULL OR obj_description('public.is_admin_or_supervisor()'::regprocedure, 'pg_proc') IS NOT NULL THEN RAISE EXCEPTION 'restore (a) left a PR 1 comment on is_admin() or is_admin_or_supervisor()'; END IF; END $c$;`,
      expect: 'pass',
    },
    {
      name: 'restore (b) drops the CHECK',
      inject: section(RESTORE, 'RESTORE B'),
      check: `DO $c$ BEGIN IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'profiles_elevated_implies_admin') THEN RAISE EXCEPTION 'still there'; END IF; END $c$;`,
      expect: 'pass',
    },
    {
      name: 'restore (b) under a held profiles lock gives up in ~2 s and changes nothing',
      check: `
SELECT dblink_connect('holder', ${CONN});
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', 'LOCK TABLE public.profiles IN ACCESS SHARE MODE');
DO $c$ DECLARE t0 timestamptz := clock_timestamp(); msg text := 'no error'; BEGIN
  BEGIN PERFORM dblink_exec(${CONN}, $u$${section(RESTORE, 'RESTORE B')}$u$);
  EXCEPTION WHEN query_canceled THEN msg := SQLERRM; WHEN others THEN msg := SQLERRM; END;
  IF msg NOT LIKE '%lock timeout%' THEN RAISE EXCEPTION 'expected a lock timeout, got: %', msg; END IF;
  IF clock_timestamp() - t0 > interval '6 seconds' THEN RAISE EXCEPTION 'restore (b) waited %', clock_timestamp() - t0; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'profiles_elevated_implies_admin') THEN RAISE EXCEPTION 'dropped despite failure'; END IF;
END $c$;
SELECT dblink_exec('holder', 'ROLLBACK');`,
      expect: 'pass',
    },
  ],
}
