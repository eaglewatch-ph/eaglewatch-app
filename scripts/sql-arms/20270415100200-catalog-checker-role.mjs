// scripts/sql-arms/20270415100200-catalog-checker-role.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// catalog_checker (supabase/migrations/20270415100200_catalog_checker_role.sql), the login the weekly checks use: it can run three
// functions and read nothing else. Arms: the migration from zero and again over an existing role, what the role may do, what it is
// refused, and the controls that prove the postcondition block can fail. Then the WEEKLY CHECK of the same login
// (scripts/lib/catalog-checker-invariant.mjs, run by scripts/check-catalog-checker-role.mjs): one arm per drift it must report.
//
// THE WORLD is a mini-schema: one public table, one auth table, storage.objects with RLS on and no policy, an extension in public
// (its functions are PUBLIC-executable and must not count), and the two existing functions cut verbatim out of their migrations.
// ORDER MATTERS: roles are cluster-wide, so only the FIRST arm sees the role absent. An arm that changes the role itself (its
// attributes, settings, memberships, ownership or name) undoes that in its own check.
import fs from 'node:fs'
import { assert, slice } from './lib/kit.mjs'
import { buildCatalogCheckerSql, WRONG_LOGIN_SQL } from '../lib/catalog-checker-invariant.mjs'

const M = (name) => `supabase/migrations/${name}.sql`
const MIGRATION = fs.readFileSync(M('20270415100200_catalog_checker_role'), 'utf8')
const AUDIT = M('20260907102000_security_definer_grant_audit_rpc')
const REGISTRY = M('20261019121900_storage_retirements')

const MARK = '-- Postconditions.'
if (MIGRATION.split(MARK).length !== 2) throw new Error('the postcondition marker was not found exactly once in the migration')
const [DDL, POST] = MIGRATION.split(MARK)

const fixture = `
CREATE TABLE public.people (id int PRIMARY KEY, note text);
CREATE EXTENSION citext SCHEMA public;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id int PRIMARY KEY);
CREATE SCHEMA storage;
CREATE TABLE storage.objects (bucket_id text, name text);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
${slice(AUDIT, 'CREATE OR REPLACE FUNCTION public.security_definer_grant_audit()', 'TO service_role;')}
${slice(REGISTRY, 'CREATE OR REPLACE FUNCTION public.storage_reference_arms()', 'GRANT EXECUTE ON FUNCTION public.storage_reference_arms() TO service_role;')}
`

// seven names encodeURI would escape, one it would not, and one escaping name in another bucket
const objects = `INSERT INTO storage.objects (bucket_id, name)
  SELECT 'photos', 'x/' || n || ' b.jpg' FROM generate_series(1, 7) n;
INSERT INTO storage.objects VALUES ('photos', 'x/clean-1.jpg'), ('videos', 'x/0 other.mp4');`

const ROLE = `(SELECT oid FROM pg_roles WHERE rolname = 'catalog_checker')`
const NEW_TABLES = 'other-grant default privileges on new relations belonging to role postgres in schema public'

const WEEKLY = buildCatalogCheckerSql()
// The weekly check's findings as one line; `want` is an SQL expression for that line ('' = clean).
const reports = (want) => `DO $t$ DECLARE got text; BEGIN
  SELECT coalesce(string_agg(kind || ' ' || object, '; ' ORDER BY kind, object), '') INTO got FROM (${WEEKLY}) t WHERE kind <> 'census';
  IF got IS DISTINCT FROM ${want} THEN RAISE EXCEPTION 'weekly check reported: [%]', got; END IF;
END $t$;`

export default {
  fixture,
  payload: MIGRATION,
  arms: [
    {
      name: 'from zero: the migration creates the role, NOLOGIN, and its postconditions pass',
      setup: assert(`${ROLE} IS NULL`, 'from zero: the role already existed'),
      check: assert(`(SELECT NOT rolcanlogin FROM pg_roles WHERE oid = ${ROLE})`, 'from zero: the role can log in'),
      expect: 'pass',
    },
    {
      name: 'second replay over an existing role passes and leaves LOGIN alone',
      setup: `${MIGRATION}\nALTER ROLE catalog_checker LOGIN;`,
      check: `${assert(`(SELECT rolcanlogin FROM pg_roles WHERE oid = ${ROLE})`, 'replay: LOGIN was switched off')}
        ALTER ROLE catalog_checker NOLOGIN;`,
      expect: 'pass',
    },
    {
      name: 'ALLOW: as the role the three functions run, and the object-name read counts only escaping photos-bucket names (5 examples)',
      setup: objects,
      check: `SET ROLE catalog_checker;
        ${assert(`EXISTS (SELECT 1 FROM public.security_definer_grant_audit() WHERE bare_name = 'encoded_photo_object_names' AND NOT anon_execute AND NOT authenticated_execute)`, 'allow: audit read')}
        ${assert(`(SELECT count(*) FROM public.storage_reference_arms()) > 0`, 'allow: registry read')}
        ${assert(`(SELECT name_count = 7 AND json_array_length(examples) = 5 AND examples->>0 = 'x/1 b.jpg' FROM public.encoded_photo_object_names())`, 'allow: object names')}
        RESET ROLE;`,
      expect: 'pass',
    },
    {
      name: 'DENY: the role cannot read a public table',
      check: `SET ROLE catalog_checker; SELECT count(*) FROM public.people;`,
      expectError: 'permission denied for table people',
    },
    {
      name: 'DENY: the role cannot read storage.objects',
      check: `SET ROLE catalog_checker; SELECT count(*) FROM storage.objects;`,
      expectError: 'permission denied for schema storage',
    },
    {
      name: 'DENY: the role cannot insert',
      check: `SET ROLE catalog_checker; INSERT INTO public.people VALUES (1, 'x');`,
      expectError: 'permission denied for table people',
    },
    {
      name: 'DENY: authenticated cannot execute the new function',
      check: `SET ROLE authenticated; SELECT * FROM public.encoded_photo_object_names();`,
      expectError: 'permission denied for function encoded_photo_object_names',
    },
    {
      name: 'DENY: anon cannot execute the new function',
      check: `SET ROLE anon; SELECT * FROM public.encoded_photo_object_names();`,
      expectError: 'permission denied for function encoded_photo_object_names',
    },
    {
      name: 'CONTROL: a table grant to the role makes the postcondition raise',
      payload: DDL,
      inject: `GRANT SELECT ON public.people TO catalog_checker;`,
      check: POST,
      expectError: 'role holds a privilege on: public.people',
    },
    {
      name: 'CONTROL: a grant to authenticated on the new function makes the postcondition raise',
      payload: DDL,
      inject: `GRANT EXECUTE ON FUNCTION public.encoded_photo_object_names() TO authenticated;`,
      check: POST,
      expectError: 'a session role can execute encoded_photo_object_names()',
    },
    {
      name: 'WEEKLY clean: the migrated role has no finding, and the census saw schemas, relations and functions',
      check: `${reports(`''`)}
        ${assert(`(SELECT count(*) = 1 AND bool_and(object ~ '^schemas=[1-9][0-9]* relations=[1-9][0-9]* functions=[1-9][0-9]*$') FROM (${WEEKLY}) t WHERE kind = 'census')`, 'weekly clean: census')}`,
      expect: 'pass',
    },
    {
      // The weekly run connects as the role: every catalog the query reads must be visible to it, or a drift would go unseen.
      name: 'WEEKLY as the role itself, read-only: it sees a setting, a schema, a by-name grant it cannot reach, a default privilege and an owned object',
      inject: `CREATE TABLE public.zz_owned (id int);
        ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO catalog_checker;
        ALTER TABLE public.zz_owned OWNER TO catalog_checker;
        GRANT SELECT ON auth.users TO catalog_checker;
        GRANT USAGE ON SCHEMA storage TO catalog_checker;
        ALTER ROLE catalog_checker RESET statement_timeout;`,
      check: `BEGIN READ ONLY;
        SET LOCAL ROLE catalog_checker;
        ${reports(`'${NEW_TABLES}; owns table zz_owned; relation-grant auth.users; schema-usage storage; setting-missing statement_timeout=60s'`)}
        ROLLBACK;
        ALTER TABLE public.zz_owned OWNER TO postgres;
        ALTER ROLE catalog_checker SET statement_timeout = '60s';`,
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: USAGE on another schema, to the role and through PUBLIC',
      inject: `GRANT USAGE ON SCHEMA storage TO catalog_checker;
        GRANT USAGE ON SCHEMA auth TO PUBLIC;`,
      check: reports(`'schema-usage auth; schema-usage storage'`),
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: CREATE on public',
      inject: `GRANT CREATE ON SCHEMA public TO catalog_checker;`,
      check: reports(`'schema-create public'`),
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: CREATE on the database',
      inject: `DO $t$ BEGIN EXECUTE format('GRANT CREATE ON DATABASE %I TO catalog_checker', current_database()); END $t$;`,
      check: reports(`'database-create ' || current_database()`),
      expect: 'pass',
    },
    {
      // PUBLIC and the owner keep their own entries here: only the ones naming the role may be reported.
      name: 'WEEKLY drift: the database by name, CONNECT that may be passed on and a plain TEMPORARY',
      inject: `DO $t$ BEGIN
          EXECUTE format('GRANT CONNECT ON DATABASE %I TO catalog_checker WITH GRANT OPTION', current_database());
          EXECUTE format('GRANT TEMPORARY ON DATABASE %I TO catalog_checker', current_database());
        END $t$;`,
      check: reports(`'grant-option database CONNECT; other-grant database TEMPORARY'`),
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: a table grant to the role by name',
      inject: `GRANT SELECT ON public.people TO catalog_checker;`,
      check: reports(`'relation-grant public.people'`),
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: a column grant by name in a schema the role cannot reach',
      inject: `GRANT SELECT (id) ON auth.users TO catalog_checker;`,
      check: reports(`'relation-grant auth.users'`),
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: a PUBLIC table grant in a reachable schema',
      inject: `GRANT SELECT ON public.people TO PUBLIC;`,
      check: reports(`'relation-grant public.people'`),
      expect: 'pass',
    },
    {
      name: 'WEEKLY control: PUBLIC grants inside a schema the role cannot reach are not reported',
      inject: `GRANT SELECT ON auth.users TO PUBLIC;
        GRANT SELECT (name) ON storage.objects TO PUBLIC;
        CREATE FUNCTION auth.zz_open() RETURNS int LANGUAGE sql AS 'SELECT 1';`,
      check: reports(`''`),
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: a fourth function, granted to the role by name, in public and in a schema it cannot reach',
      inject: `CREATE FUNCTION public.zz_fourth(p int) RETURNS int LANGUAGE sql AS 'SELECT 1';
        CREATE FUNCTION auth.zz_fifth() RETURNS int LANGUAGE sql AS 'SELECT 1';
        REVOKE EXECUTE ON FUNCTION public.zz_fourth(int), auth.zz_fifth() FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.zz_fourth(int), auth.zz_fifth() TO catalog_checker;`,
      check: reports(`'function-extra auth.zz_fifth(); function-extra public.zz_fourth(p integer)'`),
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: a new function in public left open to PUBLIC',
      inject: `CREATE FUNCTION public.zz_open() RETURNS int LANGUAGE sql AS 'SELECT 1';`,
      check: reports(`'function-extra public.zz_open()'`),
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: one of the three functions can no longer be run',
      inject: `REVOKE EXECUTE ON FUNCTION public.storage_reference_arms() FROM catalog_checker, PUBLIC;`,
      check: reports(`'function-missing public.storage_reference_arms()'`),
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: EXECUTE on one of the three functions may be passed on',
      inject: `GRANT EXECUTE ON FUNCTION public.storage_reference_arms() TO catalog_checker WITH GRANT OPTION;`,
      check: reports(`'grant-option public.storage_reference_arms()'`),
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: USAGE on public may be passed on',
      inject: `GRANT USAGE ON SCHEMA public TO catalog_checker WITH GRANT OPTION;`,
      check: reports(`'grant-option schema public'`),
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: USAGE on a system schema may be passed on',
      inject: `GRANT USAGE ON SCHEMA pg_catalog, information_schema TO catalog_checker WITH GRANT OPTION;`,
      check: reports(`'grant-option schema information_schema; grant-option schema pg_catalog'`),
      expect: 'pass',
    },
    {
      // No other row reads pg_toast, and a grant there opens the table's long values.
      name: 'WEEKLY drift: a by-name grant in pg_toast',
      inject: `GRANT USAGE ON SCHEMA pg_toast TO catalog_checker;
        DO $t$ BEGIN
          EXECUTE (SELECT format('GRANT SELECT ON %s TO catalog_checker', reltoastrelid::regclass)
                     FROM pg_class WHERE oid = 'public.people'::regclass);
        END $t$;`,
      check: reports(`'other-grant schema pg_toast; other-grant toast table ' || (SELECT reltoastrelid::regclass::text FROM pg_class WHERE oid = 'public.people'::regclass)`),
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: a procedure standing in for one of the three functions',
      inject: `DROP FUNCTION public.storage_reference_arms();
        CREATE PROCEDURE public.storage_reference_arms() LANGUAGE sql AS 'SELECT 1';
        REVOKE EXECUTE ON PROCEDURE public.storage_reference_arms() FROM PUBLIC;
        GRANT EXECUTE ON PROCEDURE public.storage_reference_arms() TO catalog_checker;`,
      check: reports(`'function-extra public.storage_reference_arms(); function-missing public.storage_reference_arms()'`),
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: a default privilege, so every table created later would be readable',
      inject: `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO catalog_checker;`,
      check: reports(`'${NEW_TABLES}'`),
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: membership in a role',
      inject: `GRANT pg_read_all_data TO catalog_checker;`,
      check: `${reports(`'member-of pg_read_all_data'`)}
        REVOKE pg_read_all_data FROM catalog_checker;`,
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: attributes, and a per-database override of a setting (LOGIN is not judged)',
      inject: `ALTER ROLE catalog_checker LOGIN CREATEDB INHERIT CONNECTION LIMIT 11;
        DO $t$ BEGIN EXECUTE format('ALTER ROLE catalog_checker IN DATABASE %I SET default_transaction_read_only = off', current_database()); END $t$;`,
      check: `${reports(`'attribute connection limit is not 10; attribute createdb; attribute inherit; setting-missing default_transaction_read_only=on'`)}
        ALTER ROLE catalog_checker NOLOGIN NOCREATEDB NOINHERIT CONNECTION LIMIT 10;
        DO $t$ BEGIN EXECUTE format('ALTER ROLE catalog_checker IN DATABASE %I RESET ALL', current_database()); END $t$;`,
      expect: 'pass',
    },
    {
      name: 'WEEKLY prod login: postgres, also when acting as the role, is reported; the role\'s own session is not',
      check: `${assert(`(SELECT count(*) FROM (${WRONG_LOGIN_SQL}) t) = 1`, 'prod login: postgres was not reported')}
        SET ROLE catalog_checker;
        ${assert(`(SELECT count(*) FROM (${WRONG_LOGIN_SQL}) t) = 1`, 'prod login: SET ROLE from postgres was not reported')}
        RESET ROLE;
        SET SESSION AUTHORIZATION catalog_checker;
        ${assert(`(SELECT count(*) FROM (${WRONG_LOGIN_SQL}) t) = 0`, 'prod login: the role itself was reported')}
        RESET SESSION AUTHORIZATION;`,
      expect: 'pass',
    },
    {
      name: 'WEEKLY drift: the role is missing',
      inject: `ALTER ROLE catalog_checker RENAME TO zz_renamed_away;`,
      check: `${reports(`'role-missing catalog_checker'`)}
        ALTER ROLE zz_renamed_away RENAME TO catalog_checker;`,
      expect: 'pass',
    },
  ],
}
