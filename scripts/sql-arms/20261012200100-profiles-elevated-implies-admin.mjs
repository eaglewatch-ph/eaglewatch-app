// scripts/sql-arms/20261012200100-profiles-elevated-implies-admin.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// PR 1 units (b)+(c): profiles_elevated_implies_admin. Until the retirement project stops injecting
// 'admin', a super_admin / department_manager profile WITHOUT 'admin' would silently lose 309 legacy
// policies while the app still shows the menus. This turns that into a loud 23514 at save time.
import { readFileSync } from 'node:fs'

const B = 'supabase/migrations/20261012200100_profiles_elevated_implies_admin.sql'
const C = 'supabase/migrations/20261012200200_profiles_elevated_implies_admin_validate.sql'
const unit = (f) => readFileSync(f, 'utf8').split('-- BEGIN UNIT')[1].split('-- END UNIT')[0]
const BOTH = unit(B) + unit(C)
const CONN = `'dbname=arm user=postgres password=throwaway'`

const fixture = `
CREATE EXTENSION dblink;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'pending');
INSERT INTO public.profiles (id, roles) VALUES
  ('00000000-0000-4000-8000-000000000001', ARRAY['super_admin','admin']),
  ('00000000-0000-4000-8000-000000000002', ARRAY['department_manager','admin']),
  ('00000000-0000-4000-8000-000000000003', ARRAY['admin']),
  ('00000000-0000-4000-8000-000000000004', ARRAY['guard']),
  ('00000000-0000-4000-8000-000000000005', ARRAY[]::text[]);
`
const CHECK_VIOLATION = 'violates check constraint "profiles_elevated_implies_admin"'

export default {
  fixture,
  payload: BOTH,
  arms: [
    { name: 'pre-fix: a DM without admin can be saved', payload: 'SELECT 1;', check: `INSERT INTO public.profiles (id, roles) VALUES (gen_random_uuid(), ARRAY['department_manager']);`, expect: 'pass' },
    { name: 'a DM without admin is refused', check: `INSERT INTO public.profiles (id, roles) VALUES (gen_random_uuid(), ARRAY['department_manager']);`, expectError: CHECK_VIOLATION },
    { name: 'stripping admin from a super admin is refused', check: `UPDATE public.profiles SET roles = ARRAY['super_admin'] WHERE id = '00000000-0000-4000-8000-000000000001';`, expectError: CHECK_VIOLATION },
    {
      name: 'plain admin, guard, empty, removing admin together with the elevation: all allowed',
      check: `
INSERT INTO public.profiles (id, roles) VALUES (gen_random_uuid(), ARRAY['admin']), (gen_random_uuid(), ARRAY['guard','supervisor','sa']), (gen_random_uuid(), ARRAY[]::text[]);
UPDATE public.profiles SET roles = ARRAY['guard'] WHERE id = '00000000-0000-4000-8000-000000000002';
UPDATE public.profiles SET roles = ARRAY[]::text[] WHERE id = '00000000-0000-4000-8000-000000000003';`,
      expect: 'pass',
    },
    { name: 'the constraint is validated after unit (c)', check: `DO $c$ BEGIN IF NOT (SELECT convalidated FROM pg_constraint WHERE conname = 'profiles_elevated_implies_admin') THEN RAISE EXCEPTION 'not validated'; END IF; END $c$;`, expect: 'pass' },
    {
      name: 'unit (c) names every violator and refuses to validate',
      payload: unit(B),
      inject: `ALTER TABLE public.profiles DROP CONSTRAINT profiles_elevated_implies_admin;
INSERT INTO public.profiles (id, roles) VALUES
  ('00000000-0000-4000-8000-0000000000aa', ARRAY['super_admin']),
  ('00000000-0000-4000-8000-0000000000bb', ARRAY['department_manager']);
${unit(B)}${unit(C)}`,
      check: 'SELECT 1;',
      // string_agg(... ORDER BY id): both violators, in id order
      expectError: '00000000-0000-4000-8000-0000000000aa, 00000000-0000-4000-8000-0000000000bb',
    },
    {
      name: 'unit (c) alone refuses to validate a weaker same-name constraint',
      payload: unit(C),
      setup: `ALTER TABLE public.profiles ADD CONSTRAINT profiles_elevated_implies_admin
  CHECK (NOT (roles && ARRAY['super_admin','department_manager']::text[]) OR roles @> ARRAY['admin']::text[] OR roles @> ARRAY['guard']::text[]) NOT VALID;`,
      check: 'SELECT 1;',
      expectError: 'profiles_elevated_implies_admin missing or different',
    },
    {
      name: 'a same-name constraint with a WEAKER definition makes unit (b) raise instead of being accepted',
      payload: unit(B),
      setup: `ALTER TABLE public.profiles ADD CONSTRAINT profiles_elevated_implies_admin
  CHECK (NOT (roles && ARRAY['super_admin','department_manager']::text[]) OR roles && ARRAY['admin','guard']::text[]) NOT VALID;`,
      check: 'SELECT 1;',
      expectError: 'profiles_elevated_implies_admin exists with a different definition',
    },
    {
      name: 'the stored definition equals the deparse of the spec text (Global Constraints), and is a validated CHECK',
      check: `
CREATE TEMP TABLE spec_ref (roles text[],
  CONSTRAINT spec CHECK (NOT (roles && ARRAY['super_admin','department_manager']::text[]) OR roles @> ARRAY['admin']::text[]));
DO $c$ DECLARE want text; have text; ok boolean; BEGIN
  SELECT pg_get_constraintdef(oid) INTO want FROM pg_constraint WHERE conrelid = 'pg_temp.spec_ref'::regclass AND conname = 'spec';
  SELECT pg_get_constraintdef(oid), contype = 'c' AND convalidated INTO have, ok FROM pg_constraint
   WHERE conrelid = 'public.profiles'::regclass AND conname = 'profiles_elevated_implies_admin';
  IF have IS DISTINCT FROM want THEN RAISE EXCEPTION 'definition drifted from the spec: % vs %', have, want; END IF;
  IF NOT ok THEN RAISE EXCEPTION 'not a validated CHECK'; END IF;
END $c$;`,
      expect: 'pass',
    },
    { name: 'both units applied twice are a no-op', payload: BOTH + BOTH, check: `DO $c$ BEGIN IF (SELECT count(*) FROM pg_constraint WHERE conname = 'profiles_elevated_implies_admin') <> 1 THEN RAISE EXCEPTION 'expected exactly one constraint'; END IF; END $c$;`, expect: 'pass' },
    {
      name: 'unit (c) gives up after ~2s behind a session holding SHARE MODE, and leaves the constraint unvalidated',
      payload: unit(B),
      check: `
SELECT dblink_connect('holder', ${CONN});
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', 'LOCK TABLE public.profiles IN SHARE MODE');
DO $c$ DECLARE t0 timestamptz := clock_timestamp(); msg text := 'no error'; BEGIN
  BEGIN PERFORM dblink_exec(${CONN}, $u$${unit(C)}$u$); EXCEPTION WHEN others THEN msg := SQLERRM; END;
  IF msg NOT LIKE '%lock timeout%' THEN RAISE EXCEPTION 'expected a lock timeout, got: %', msg; END IF;
  IF clock_timestamp() - t0 > interval '6 seconds' THEN RAISE EXCEPTION 'waited % (lock_timeout not applied)', clock_timestamp() - t0; END IF;
  IF (SELECT convalidated FROM pg_constraint WHERE conname = 'profiles_elevated_implies_admin') THEN RAISE EXCEPTION 'validated despite failure'; END IF;
END $c$;
SELECT dblink_exec('holder', 'ROLLBACK');`,
      expect: 'pass',
    },
    {
      name: 'unit (b) gives up after ~2s behind another session holding a lock, and changes nothing',
      payload: 'SELECT 1;',
      check: `
SELECT dblink_connect('holder', ${CONN});
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', 'LOCK TABLE public.profiles IN ACCESS SHARE MODE');
DO $c$ DECLARE t0 timestamptz := clock_timestamp(); msg text := 'no error'; BEGIN
  BEGIN PERFORM dblink_exec(${CONN}, $u$${unit(B)}$u$); EXCEPTION WHEN others THEN msg := SQLERRM; END;
  IF msg NOT LIKE '%lock timeout%' THEN RAISE EXCEPTION 'expected a lock timeout, got: %', msg; END IF;
  IF clock_timestamp() - t0 > interval '6 seconds' THEN RAISE EXCEPTION 'waited % (lock_timeout not applied)', clock_timestamp() - t0; END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'profiles_elevated_implies_admin') THEN RAISE EXCEPTION 'constraint added despite failure'; END IF;
END $c$;
SELECT dblink_exec('holder', 'ROLLBACK');`,
      expect: 'pass',
    },
  ],
}
