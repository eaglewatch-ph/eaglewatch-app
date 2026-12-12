// replay-ok: assertions run only against a disposable fixture; this does not generate migrations.
//
// 20260923140000_functions_born_closed — the event trigger that strips the
// hardwired PUBLIC EXECUTE from every routine created in / moved into `public`.
//
// The fixture is PROD-SHAPED: an RPC with an explicit authenticated grant (the
// 156-function norm), a PUBLIC-open straggler and an anon-granted straggler
// (what a from-zero replay leaves behind; prod has neither). The check then
// exercises the trigger AFTER the migration: a fresh function, a CREATE OR
// REPLACE of a granted one, and the ALTER … SET SCHEMA public path.
//
// Superuser throwaway Postgres: this proves the LOGIC. The supautils path (a
// non-superuser `postgres` creating the event trigger) is proved by the CI
// replay, which runs the same file on the Supabase image.
import fs from 'node:fs'

const payload = fs.readFileSync('supabase/migrations/20260923140000_functions_born_closed.sql', 'utf8')

const fixture = `
CREATE FUNCTION public.app_rpc(int) RETURNS int LANGUAGE sql AS 'SELECT $1';
REVOKE EXECUTE ON FUNCTION public.app_rpc(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_rpc(int) TO authenticated, service_role;
CREATE FUNCTION public.public_straggler() RETURNS int LANGUAGE sql AS 'SELECT 1';
CREATE FUNCTION public.anon_straggler() RETURNS int LANGUAGE sql AS 'SELECT 1';
REVOKE EXECUTE ON FUNCTION public.anon_straggler() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.anon_straggler() TO anon;
`

const check = `
DO $c$ BEGIN
  IF NOT has_function_privilege('authenticated', 'public.app_rpc(int)', 'EXECUTE') THEN
    RAISE EXCEPTION 'sweep stripped an explicit authenticated grant';
  END IF;
  IF has_function_privilege('anon', 'public.public_straggler()', 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC straggler still open after the sweep';
  END IF;
  IF has_function_privilege('anon', 'public.anon_straggler()', 'EXECUTE') THEN
    RAISE EXCEPTION 'anon straggler still open after the sweep';
  END IF;
END $c$;
CREATE FUNCTION public.after_fn() RETURNS int LANGUAGE sql AS 'SELECT 1';
CREATE OR REPLACE FUNCTION public.app_rpc(int) RETURNS int LANGUAGE sql AS 'SELECT $1 + 1';
CREATE SCHEMA zz_elsewhere;
CREATE FUNCTION zz_elsewhere.moved() RETURNS int LANGUAGE sql AS 'SELECT 1';
ALTER FUNCTION zz_elsewhere.moved() SET SCHEMA public;
CREATE PROCEDURE public.a_proc() LANGUAGE sql AS 'SELECT 1';
CREATE AGGREGATE public.an_agg(int) (sfunc = int4pl, stype = int);
CREATE FUNCTION zz_elsewhere.routed() RETURNS int LANGUAGE sql AS 'SELECT 1';
ALTER ROUTINE zz_elsewhere.routed() SET SCHEMA public;
CREATE AGGREGATE zz_elsewhere.moved_agg(int) (sfunc = int4pl, stype = int);
ALTER AGGREGATE zz_elsewhere.moved_agg(int) SET SCHEMA public;
CREATE PROCEDURE zz_elsewhere.moved_proc() LANGUAGE sql AS 'SELECT 1';
ALTER PROCEDURE zz_elsewhere.moved_proc() SET SCHEMA public;
DO $c$ BEGIN
  IF has_function_privilege('anon', 'public.after_fn()', 'EXECUTE') THEN
    RAISE EXCEPTION 'new function born open to anon';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.app_rpc(int)', 'EXECUTE') THEN
    RAISE EXCEPTION 'CREATE OR REPLACE stripped the authenticated grant';
  END IF;
  IF has_function_privilege('anon', 'public.moved()', 'EXECUTE') THEN
    RAISE EXCEPTION 'SET SCHEMA public path left the function open';
  END IF;
  IF has_function_privilege('anon', 'public.a_proc()', 'EXECUTE') THEN RAISE EXCEPTION 'CREATE PROCEDURE born open'; END IF;
  IF has_function_privilege('anon', 'public.an_agg(int)', 'EXECUTE') THEN RAISE EXCEPTION 'CREATE AGGREGATE born open'; END IF;
  IF has_function_privilege('anon', 'public.routed()', 'EXECUTE') THEN RAISE EXCEPTION 'ALTER ROUTINE SET SCHEMA public left it open'; END IF;
  IF has_function_privilege('anon', 'public.moved_agg(int)', 'EXECUTE') THEN RAISE EXCEPTION 'ALTER AGGREGATE SET SCHEMA public left it open'; END IF;
  IF has_function_privilege('anon', 'public.moved_proc()', 'EXECUTE') THEN RAISE EXCEPTION 'ALTER PROCEDURE SET SCHEMA public left it open'; END IF;
END $c$;
`

const without = (sql, start, end) => {
  const a = sql.indexOf(start)
  const b = sql.indexOf(end)
  if (a === -1 || b === -1 || b < a) throw new Error(`markers not found: ${start} / ${end}`)
  return sql.slice(0, a) + sql.slice(b + end.length)
}

export default {
  fixture,
  payload,
  check,
  arms: [
    { name: 'prod-shaped-world', expect: 'pass' },
    { name: 'idempotent-repeat', payload: payload + '\n' + payload, expect: 'pass' },
    {
      name: 'control-trigger-dropped-after-apply',
      inject: 'DROP EVENT TRIGGER functions_born_closed;',
      expectError: 'new function born open to anon',
    },
    {
      name: 'control-tags-narrowed',
      payload: payload.replace(
        /when tag in \([^)]*\)/,
        "when tag in ('CREATE FUNCTION')",
      ),
      expectError: 'functions_born_closed is misconfigured',
    },
    {
      name: 'control-lock-revokes-anon-not-public',
      payload: payload.replace("'revoke execute on routine %s from public'", "'revoke execute on routine %s from anon'"),
      expectError: 'still grants EXECUTE to PUBLIC',
    },
    {
      name: 'control-sweep-removed',
      payload: without(payload, '-- >>> sweep', '-- <<< sweep'),
      expectError: 'routine(s) in public still grant EXECUTE to PUBLIC or anon',
    },
  ],
}
