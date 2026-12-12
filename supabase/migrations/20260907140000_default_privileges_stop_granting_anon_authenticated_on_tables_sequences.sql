-- pg_default_acl Phase 3 — TABLES and SEQUENCES.
--
-- Phase 2 (20260907130000) did this for functions and came with a large caveat:
-- it could NOT make a new function born closed, because `acldefault('f', owner)`
-- is `{owner=X, =X}` and that bare `=X` is PUBLIC, re-added by an add-only merge
-- no matter what pg_default_acl says. All Phase 2 bought was that a per-function
-- `REVOKE … FROM PUBLIC` finally became SUFFICIENT.
--
-- ⚠️ THIS PHASE IS DIFFERENT, AND THE DIFFERENCE IS THE WHOLE POINT.
-- `acldefault('r', owner)` grants PUBLIC **nothing**. For tables and sequences
-- the pg_default_acl row is therefore the ONLY source of anon/authenticated
-- access on a newly created object — so revoking it genuinely makes new tables
-- born closed. This is the one place in this workstream where "born closed" is
-- a real, achievable end state rather than a footgun being filed down.
--
-- WHAT WAS THERE (prod, 2026-09-07), from grantor `postgres`:
--   pg_default_acl (postgres, public, 'r') = {postgres,anon,authenticated,service_role} = arwdDxtm
--   pg_default_acl (postgres, public, 'S') = {postgres,anon,authenticated,service_role} = rwU
-- Every `CREATE TABLE` a migration issued was born fully readable AND writable
-- by both the anon key that ships in the browser bundle and by all ~806 logins,
-- with only RLS standing behind it. A new table whose RLS policies are added in
-- a later statement — or whose author forgot them — was wide open in between.
--
-- ---------------------------------------------------------------------------
-- MEASURED, NOT ASSUMED (prod, inside a rolled-back block, 2026-09-07)
-- ---------------------------------------------------------------------------
--   BEFORE: create table  ->  {postgres,anon,authenticated,service_role}
--                             anon.select=t  authenticated.select=t
--   AFTER : create table  ->  {postgres,service_role}
--                             anon.select=f  authenticated.select=f  service_role.select=t
--   AFTER : its sequence  ->  anon.usage=f   authenticated.usage=f   service_role.usage=t
--
-- BLAST RADIUS ON WHAT ALREADY EXISTS: **NONE**, measured as a true before/after
-- delta rather than an absolute count (the absolute count misleads — 4 of the
-- 199 public tables already lacked authenticated SELECT before this change, all
-- four the snapshot tables 20260907101000 deliberately locked):
--   existing tables with authenticated SELECT: 195 -> 195   (delta 0)
--   existing sequences with authenticated USAGE:  6 ->   6   (delta 0)
--   existing objects whose privileges changed:  <none>
-- ALTER DEFAULT PRIVILEGES only ever affects objects created AFTER it. All 199
-- existing tables carry an EXPLICIT anon/authenticated grant in their own
-- relacl (191 and 195 respectively; zero rely on the default), so there is
-- nothing here that could quietly lose access.
--
-- ---------------------------------------------------------------------------
-- THIS IS A CUTOVER SUPABASE IS DOING TO US ANYWAY ON 2026-10-30
-- ---------------------------------------------------------------------------
-- Supabase flips exactly this default on existing projects on 2026-10-30: new
-- public-schema tables stop being auto-exposed to the Data API. Doing it here,
-- ~7 weeks early, means the cutover happens on a day we chose, with a static
-- guard (`npm run lint:table-grants`) already in place to catch the migrations
-- that would otherwise break on it — instead of arriving unannounced.
--
-- ---------------------------------------------------------------------------
-- WHAT EVERY NEW-TABLE MIGRATION MUST NOW DO
-- ---------------------------------------------------------------------------
--   GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.<t> TO anon, authenticated;
--   GRANT ALL ON TABLE public.<t> TO service_role;
-- and, ONLY for a `serial` / `bigserial` column (NOT for `generated … as identity`):
--   GRANT USAGE, SELECT ON SEQUENCE public.<t>_<col>_seq TO anon, authenticated;
--
-- That serial/identity split is measured too, on prod, with the table granted
-- and the sequence deliberately not:
--   bigserial -> INSERT fails 42501 "permission denied for sequence <t>_id_seq"
--   identity  -> INSERT SUCCEEDS (Postgres does not permission-check the
--                sequence behind an identity column)
-- So prefer `generated always as identity` in new tables: post-Phase-3 it has
-- strictly fewer ways to be got wrong.
--
-- GRANTs are not a substitute for RLS. RLS gates rows; the GRANT decides
-- whether PostgREST acknowledges the table at all.
--
-- ---------------------------------------------------------------------------
-- SCOPE
-- ---------------------------------------------------------------------------
-- * Grantor `postgres` only. The `supabase_admin` rows still name anon and
--   authenticated and CANNOT be changed from here (role postgres is not a
--   member: 42501 "permission denied to change default privileges"; the
--   dashboard SQL editor connects as postgres too, so it does not help). They
--   are also INERT for our purposes, and that is measured rather than argued:
--   pg_default_acl is keyed on the CREATING role, every migration runs as
--   postgres, and the probe below confirms a table created by postgres after
--   this migration is born {postgres, service_role} — the supabase_admin row
--   contributes nothing. No follow-up is owed on that arm.
-- * service_role is deliberately KEPT on both object types. It bypasses RLS and
--   is server-only, and dropping it would leave every new table unreachable by
--   createAdminClient() as well — turning a security fix into an outage.
-- ---------------------------------------------------------------------------

BEGIN;

-- Created BEFORE the revoke, on purpose: it is the positive control below.
--
-- 🚨 IDEMPOTENT BY DESIGN, and that is not theoretical. A parallel session
-- applied this same change to production out of band on 2026-09-07 (ledger
-- 20260907040056, `…_on_tables` — despite the name it covered sequences too),
-- so on prod these REVOKEs are already a no-op while on a from-zero replay they
-- are the real thing. An earlier draft of this block asserted "a table created
-- BEFORE the revoke is open to anon/authenticated" — TRUE on a fresh database,
-- FALSE on prod, where the defaults were already gone and the probe is born
-- closed. That assertion would have failed this migration on production only.
--
-- So the positive control does NOT lean on the starting default state. It
-- grants `authenticated` explicitly and checks the grant took: that proves the
-- role exists and has_table_privilege() answers truthfully, in either world.
-- The same explicit grant then doubles as the "does not reach back" assertion —
-- and an explicit grant is exactly what all 199 existing tables carry.
-- table-grant-ok: zz_phase3_probe_before — throwaway control, dropped in the verify block below
CREATE TABLE public.zz_phase3_probe_before (id bigserial PRIMARY KEY);
GRANT SELECT ON TABLE public.zz_phase3_probe_before TO authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;

-- Fail loud rather than ship a no-op. A permissions migration that quietly does
-- nothing is the exact failure this whole workstream exists because of
-- (20260601140000 revoked EXECUTE on 40 functions, is correct in this repo, and
-- never took effect on production). CI's "Replay from zero" job runs this file
-- against a real local Supabase, so these assertions are exercised before prod.
DO $verify$
DECLARE
  acl_r        text;
  acl_s        text;
  before_anon  boolean;
  before_auth  boolean;
  after_anon   boolean;
  after_auth   boolean;
  after_svc    boolean;
  seq_anon     boolean;
  seq_auth     boolean;
  seq_svc      boolean;
BEGIN
  SELECT d.defaclacl::text INTO acl_r
  FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace
  WHERE n.nspname = 'public' AND d.defaclobjtype = 'r' AND d.defaclrole = 'postgres'::regrole;

  SELECT d.defaclacl::text INTO acl_s
  FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace
  WHERE n.nspname = 'public' AND d.defaclobjtype = 'S' AND d.defaclrole = 'postgres'::regrole;

  -- A NULL row is NOT "safely empty". It means the defaults fell all the way
  -- back to acldefault (owner only), which would leave every new table
  -- unreachable by service_role too — a self-inflicted outage, not a fix.
  IF acl_r IS NULL THEN
    RAISE EXCEPTION 'pg_default_acl has no (postgres, public, TABLES) row — service_role lost the default too; new tables would be invisible to createAdminClient()';
  END IF;
  IF acl_s IS NULL THEN
    RAISE EXCEPTION 'pg_default_acl has no (postgres, public, SEQUENCES) row — service_role lost the default too';
  END IF;

  IF acl_r ~ '\manon\M' OR acl_r ~ '\mauthenticated\M' THEN
    RAISE EXCEPTION 'default privileges still name anon/authenticated on new TABLES: %', acl_r;
  END IF;
  IF acl_s ~ '\manon\M' OR acl_s ~ '\mauthenticated\M' THEN
    RAISE EXCEPTION 'default privileges still name anon/authenticated on new SEQUENCES: %', acl_s;
  END IF;

  IF acl_r !~ '\mservice_role\M' THEN
    RAISE EXCEPTION 'service_role lost the default grant on new TABLES: % — every new table would be unreachable by the admin client', acl_r;
  END IF;
  IF acl_s !~ '\mservice_role\M' THEN
    RAISE EXCEPTION 'service_role lost the default grant on new SEQUENCES: %', acl_s;
  END IF;

  -- POSITIVE CONTROL — the EXPLICIT grant made above must be visible here, and
  -- must survive the revoke. Deliberately not "was it open by default": that is
  -- true on a fresh database and false on one where this already ran.
  before_anon := has_table_privilege('anon',          'public.zz_phase3_probe_before', 'select');
  before_auth := has_table_privilege('authenticated', 'public.zz_phase3_probe_before', 'select');

  -- THE INVARIANT — an object minted after it must be born closed to both, and
  -- still reachable by service_role.
  -- table-grant-ok: zz_phase3_probe_after — throwaway probe, dropped below
  EXECUTE 'CREATE TABLE public.zz_phase3_probe_after (id bigserial PRIMARY KEY)';
  after_anon := has_table_privilege('anon',          'public.zz_phase3_probe_after', 'select');
  after_auth := has_table_privilege('authenticated', 'public.zz_phase3_probe_after', 'select');
  after_svc  := has_table_privilege('service_role',  'public.zz_phase3_probe_after', 'select');
  seq_anon   := has_sequence_privilege('anon',          'public.zz_phase3_probe_after_id_seq', 'usage');
  seq_auth   := has_sequence_privilege('authenticated', 'public.zz_phase3_probe_after_id_seq', 'usage');
  seq_svc    := has_sequence_privilege('service_role',  'public.zz_phase3_probe_after_id_seq', 'usage');

  EXECUTE 'DROP TABLE public.zz_phase3_probe_after';
  EXECUTE 'DROP TABLE public.zz_phase3_probe_before';

  IF NOT before_auth THEN
    RAISE EXCEPTION
      'positive control failed: an EXPLICIT grant of SELECT to authenticated is not visible on a pre-existing table — either ALTER DEFAULT PRIVILEGES reached back and stripped grants off existing objects (it must not; all 199 real tables depend on exactly such grants), or has_table_privilege is not measuring what every assertion here assumes';
  END IF;

  IF after_anon OR after_auth THEN
    RAISE EXCEPTION
      'new tables are STILL born open (anon=%, authenticated=%) — the REVOKE did not take effect',
      after_anon, after_auth;
  END IF;

  IF NOT after_svc THEN
    RAISE EXCEPTION 'new tables are born unreachable by service_role — the revoke was too broad';
  END IF;

  IF seq_anon OR seq_auth THEN
    RAISE EXCEPTION
      'new sequences are STILL born open (anon=%, authenticated=%)', seq_anon, seq_auth;
  END IF;

  IF NOT seq_svc THEN
    RAISE EXCEPTION 'new sequences are born unreachable by service_role — the revoke was too broad';
  END IF;

  -- `before_anon` is diagnostic, not an assertion: on a fresh database the probe
  -- was born anon-readable (t), on one where this already ran it was born closed
  -- (f). Both are correct outcomes, which is precisely why it cannot be asserted.
  RAISE NOTICE 'pg_default_acl phase 3 OK — new tables: %, new sequences: % (probe was born anon-readable: %)',
    acl_r, acl_s, before_anon;
END
$verify$;

COMMIT;
