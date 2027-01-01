// scripts/sql-arms/20270415100000-catalog-checker-role.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// catalog_checker (supabase/migrations/20270415100000_catalog_checker_role.sql), the login the weekly checks use: it can run three
// functions and read nothing else. Arms: the migration from zero and again over an existing role, what the role may do, what it is
// refused, and the controls that prove the postcondition block can fail.
//
// THE WORLD is a mini-schema: one public table, one auth table, storage.objects with RLS on and no policy, an extension in public
// (its functions are PUBLIC-executable and must not count), and the two existing functions cut verbatim out of their migrations.
// ORDER MATTERS: roles are cluster-wide, so only the FIRST arm sees the role absent.
import fs from 'node:fs'
import { assert, slice } from './lib/kit.mjs'

const M = (name) => `supabase/migrations/${name}.sql`
const MIGRATION = fs.readFileSync(M('20270415100000_catalog_checker_role'), 'utf8')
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
  ],
}
