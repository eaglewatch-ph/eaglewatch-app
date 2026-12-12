-- Fourth companion to 20260907140000 (pg_default_acl Phase 3), and the result
-- of a SUPERSET sweep rather than a follow-up hunch.
--
-- ---------------------------------------------------------------------------
-- WHAT WAS AUDITED, AND WHAT THE SWEEP FOUND CLEAN
-- ---------------------------------------------------------------------------
-- Every relation-level GRANT in schema `public` was diffed against production's
-- live catalog on 2026-09-09 (238 relations: tables, views, matviews, sequences).
-- Repo intent was derived by parsing all 823 migrations in version order for the
-- LAST explicit GRANT/REVOKE per (relation, role) — 380 static pairs, plus the
-- dynamic `EXECUTE format(...)` revokes in 20260907101000, which a text scan of
-- top-level statements alone would miss. Zero statements failed to parse.
--
-- Four directions were checked. THREE WERE CLEAN, and that is worth recording so
-- the next sweep does not re-derive it:
--
--   1. DRIFTED-OPEN (repo revokes, prod still grants) — CLEAN, 76/76 pairs.
--      Every REVOKE this repo issues is in force on production, including all of
--      20260908010000 / 20260908020000 / 20260908040000. The only two misses are
--      `_backup_terminal_det_cleanup_employees` / `_episodes`, which no longer
--      exist on prod — already documented in 20260908040000's header. NOTHING HAS
--      VOIDED A PREVIOUSLY-APPLIED REVOKE.
--   2. DRIFTED-SHUT (repo grants, prod lacks it) — CLEAN, 0 pairs. No relation is
--      missing `service_role`, so there is no latent 42501 outage waiting.
--   3. THE DRIFT GENERATOR — CLEAN. `pg_default_acl` for grantor `postgres` in
--      `public` still grants anon/authenticated NOTHING on new tables, sequences
--      and functions, i.e. Phase 3 is intact. (The `supabase_admin` rows still
--      name anon; they are keyed on the CREATING role and every migration runs as
--      `postgres`, so they are inert. Known non-finding — do not re-open.)
--
-- Also verified clean and deliberately NOT touched here: no view granted to a
-- session role lacks `security_invoker`; no table has RLS disabled while granted;
-- no PUBLIC grant exists on any public relation; the `employees` column-grant
-- state matches 20260908130000 exactly (30/30 columns, table-wide SELECT still
-- revoked). Relations in `realtime`/`storage` carry anon/authenticated grants but
-- are Supabase-managed, not ours to revoke.
--
-- ---------------------------------------------------------------------------
-- WHAT IT FOUND — AND WHY THE PREVIOUS SWEEP STRUCTURALLY COULD NOT
-- ---------------------------------------------------------------------------
-- 20260908040000 derived its candidates as "pairs the repo REVOKES and never
-- re-grants", then diffed those against prod. That method can only ever find
-- objects the repo already has an opinion about. It is blind to the residue class
-- below, where the repo either grants the role deliberately or never mentions it
-- at all, and the default privileges did the granting.
--
-- This file uses a CATALOG-STATE INVARIANT instead of a repo-intent diff:
--   "a relation whose RLS admits no session-role rows, or a sequence (which RLS
--    cannot gate at all), must not carry an anon/authenticated grant."
-- Run as a query that generalises over policy ROLES rather than policy COUNT, it
-- returns exactly the two tables below and no others — the class is complete.
--
-- (A) TWO TABLES — RLS ENABLED, ZERO POLICIES, STILL FULLY GRANTED
--     `training_retro_exemptions`  (20260622180000_lms_retro_enforcement_core)
--     `training_retro_warnings`    (20260623021807_lms_retro_enforcement_4b)
--     Prod holds for BOTH anon and authenticated:
--       DELETE, INSERT, MAINTAIN, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE
--     The `authenticated` half was granted deliberately by those two migrations;
--     the `anon` half is pure default-privilege residue that no migration issued.
--     Neither table has ever had a policy, and both migrations SAY the access was
--     never meant to exist — 20260622180000 states in place: "RLS on with NO
--     authenticated policy: every read is via the SECURITY DEFINER RPC or the
--     service-role admin client, and every write is service-role — no
--     authenticated client touches it directly."
--
--     That claim was re-verified against the code rather than trusted: all seven
--     call sites go through `createAdminClient()` (service_role) —
--     app/dashboard/admin/training/actions.ts, lib/training/retro-admin.ts,
--     lib/training/retro-sweep.ts. The one RPC that reads the exemptions table,
--     `training_gate_inputs()`, is SECURITY DEFINER, so the session-role callers
--     in middleware.ts and lib/training/gate-server.ts execute it as the owner and
--     never consult this grant. No view selects from either table. Both are EMPTY
--     (0 rows) today.
--
-- (B) SIX SEQUENCES — anon/authenticated hold SELECT, UPDATE, USAGE
--     Sequences are the sharper half of this class: RLS does not gate a sequence
--     at all, so unlike a deny-all table there is NO compensating control behind
--     the grant. UPDATE on a sequence is `setval`. Five of the six carry no
--     migration statement whatsoever and are pure default-privilege residue;
--     `employees_name_audit_id_seq` was granted explicitly by 20260604180001 in
--     the same copy-paste that granted its (equally unused) table.
--
--     Each writer was traced to decide whether the grant is load-bearing. All are
--     SECURITY DEFINER functions owned by `postgres`, or service_role callers:
--       detachment_supervisor_allowance_audit_id_seq -> tg_dsa_audit()            DEFINER
--       employees_name_audit_id_seq                  -> log_employee_name_change() DEFINER
--       employees_status_audit_id_seq                -> log_employee_status_change() DEFINER
--       ias_blotter_seq                              -> next_ias_blotter_no()      DEFINER
--       storage_cleanup_log_id_seq                   -> cron route, createAdminClient()
--     A DEFINER function runs as its owner, which owns the sequence, so none of
--     these needs the grant.
--
-- ---------------------------------------------------------------------------
-- 🚨 THE ONE EXCEPTION — biometric_scans_id_seq KEEPS `authenticated`
-- ---------------------------------------------------------------------------
-- `app/dashboard/admin/manhour/biometrics/upload/actions.ts:121` inserts scan
-- rows with `supabase`, built at line 29 as `await createClient()` — the
-- cookie-derived client, which runs as `authenticated`, NOT service_role (the
-- `admin` client in that same file is used only for Storage uploads). The column
-- `biometric_scans.id` is `serial`, i.e. a plain `nextval` DEFAULT, and Postgres
-- DOES permission-check the sequence behind a serial column — unlike one behind
-- `GENERATED ... AS IDENTITY`, which it does not.
--
-- So revoking `authenticated` on that one sequence would break the CrossChex
-- biometrics import with `42501 permission denied for sequence
-- biometric_scans_id_seq` the next time an admin uploads a file.
--
-- It is NOT simply left alone. No migration has ever granted that sequence: the
-- privilege exists only because the pre-2026-09-07 default ACL handed it out, and
-- 20260907140000 has since stopped doing that for new objects. Asserting a grant
-- that only a default ACL provides is precisely the positive control that "fails
-- only in the other world" — it would hold on prod and in a from-zero replay
-- today, and break the day a stack starts born-closed (Supabase flips this same
-- default for existing projects on 2026-10-30). So this file REVOKES the whole
-- bundle and RE-GRANTS exactly what the import needs, making the dependency
-- explicit, repo-stated and true regardless of starting state.
--
-- That also NARROWS it: `authenticated` currently holds SELECT, UPDATE, USAGE,
-- and UPDATE on a sequence is `setval`. The import only needs USAGE (nextval);
-- the re-grant is `USAGE, SELECT` and drops setval.
--
-- ---------------------------------------------------------------------------
-- BLAST RADIUS: none intended. service_role is untouched throughout and asserted
-- afterwards on every object. The one grant any running code path depends on is
-- kept and asserted. Both tables are empty and deny-all today, so this is the same
-- "tidiness, not a leak" case 20260908040000 made — with the same reason to ship:
-- TRUNCATE is not gated by RLS, so as it stands the grant says anon may truncate
-- these tables, and only the absence of a TRUNCATE verb in PostgREST keeps that
-- unreachable. Add one policy with an arm true for anon and the grant becomes the
-- exposure it currently only looks like.

BEGIN;

-- (A) The two RLS-on / zero-policy tables.
REVOKE ALL ON TABLE
  public.training_retro_exemptions,
  public.training_retro_warnings
FROM anon, authenticated;

-- (B) Five sequences whose only writers are DEFINER functions or service_role.
REVOKE ALL ON SEQUENCE
  public.detachment_supervisor_allowance_audit_id_seq,
  public.employees_name_audit_id_seq,
  public.employees_status_audit_id_seq,
  public.ias_blotter_seq,
  public.storage_cleanup_log_id_seq
FROM anon, authenticated;

-- The exception. Revoke the inherited bundle from BOTH roles, then re-grant to
-- `authenticated` exactly what the CrossChex import needs — so the dependency is
-- stated by this repo instead of inherited from a default ACL that no longer
-- exists for new objects, and `setval` (UPDATE) is dropped on the way through.
REVOKE ALL ON SEQUENCE public.biometric_scans_id_seq FROM anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.biometric_scans_id_seq TO authenticated;

-- Fail loud rather than ship a no-op — 20260601140000 revoked EXECUTE on 40
-- functions, was entirely correct in this repo, and never took effect on prod.
-- Every arm APPENDS; one exception is raised at the end listing all of them, so a
-- red log is a complete worklist rather than the first item of one.
DO $verify$
DECLARE
  t              text;
  s              text;
  tables         text[] := ARRAY['training_retro_exemptions','training_retro_warnings'];
  seqs_closed    text[] := ARRAY[
    'detachment_supervisor_allowance_audit_id_seq','employees_name_audit_id_seq',
    'employees_status_audit_id_seq','ias_blotter_seq','storage_cleanup_log_id_seq'];
  all_seqs       text[] := seqs_closed || ARRAY['biometric_scans_id_seq'];
  still_open     text := '';
  lost_svc       text := '';
  no_rls         text := '';
  seq_open       text := '';
  seq_anon       text := '';
  seq_lost_svc   text := '';
  problems       text[] := '{}';
BEGIN
  FOREACH t IN ARRAY tables LOOP
    -- ANY privilege, not just SELECT: the residue is the full arwdDxtm bundle, so
    -- a SELECT-only test would pass with TRUNCATE still held — and TRUNCATE is the
    -- one verb RLS does not gate. aclexplode also sees column-level grants that
    -- has_table_privilege would miss.
    IF EXISTS (
      SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = ('public.'||t)::regclass
        AND a.grantee IN ('anon'::regrole, 'authenticated'::regrole)
    ) THEN
      still_open := still_open || ' ' || t;
    END IF;

    -- POSITIVE CONTROL. Without it an assertion that answered false for
    -- everything would be satisfied while proving nothing. Every call site reads
    -- these as service_role, so a false here is an outage.
    IF NOT has_table_privilege('service_role','public.'||t,'select') THEN
      lost_svc := lost_svc || ' ' || t;
    END IF;

    -- The whole "tidiness, not a leak" argument rests on RLS being enabled, so
    -- assert it rather than trust it.
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = t AND c.relkind = 'r'
        AND c.relrowsecurity
    ) THEN
      no_rls := no_rls || ' ' || t;
    END IF;
  END LOOP;

  FOREACH s IN ARRAY seqs_closed LOOP
    IF EXISTS (
      SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = ('public.'||s)::regclass
        AND a.grantee IN ('anon'::regrole, 'authenticated'::regrole)
    ) THEN
      seq_open := seq_open || ' ' || s;
    END IF;
  END LOOP;

  -- anon must be gone from ALL six, including the exception.
  FOREACH s IN ARRAY all_seqs LOOP
    IF EXISTS (
      SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = ('public.'||s)::regclass AND a.grantee = 'anon'::regrole
    ) THEN
      seq_anon := seq_anon || ' ' || s;
    END IF;

    -- service_role drives every cron and admin-client write; losing USAGE here
    -- would break inserts agency-wide.
    IF NOT has_sequence_privilege('service_role','public.'||s,'USAGE') THEN
      seq_lost_svc := seq_lost_svc || ' ' || s;
    END IF;
  END LOOP;

  IF still_open <> '' THEN
    problems := problems || format('anon/authenticated still hold privileges on:%s — REVOKE ... FROM <role> does not clear a PUBLIC grant', still_open);
  END IF;
  IF lost_svc <> '' THEN
    problems := problems || format('service_role lost SELECT on:%s — the revoke was too broad (every call site reads these via createAdminClient)', lost_svc);
  END IF;
  IF no_rls <> '' THEN
    problems := problems || format('RLS is NOT enabled on:%s — the grant was the smaller half of this problem', no_rls);
  END IF;
  IF seq_open <> '' THEN
    problems := problems || format('anon/authenticated still hold privileges on sequence(s):%s', seq_open);
  END IF;
  IF seq_anon <> '' THEN
    problems := problems || format('anon still holds privileges on sequence(s):%s', seq_anon);
  END IF;
  IF seq_lost_svc <> '' THEN
    problems := problems || format('service_role lost USAGE on sequence(s):%s — the revoke was too broad', seq_lost_svc);
  END IF;

  -- 🚨 THE LOAD-BEARING ARM. The CrossChex biometrics import inserts through the
  -- caller's OWN session (authenticated) into a table whose id is `serial`, so it
  -- needs USAGE here. Asserted in the POSITIVE direction on purpose: this is the
  -- grant a future "revoke everything" sweep would take, and losing it breaks
  -- importBiometricExport with 42501 rather than failing any test.
  IF NOT has_sequence_privilege('authenticated','public.biometric_scans_id_seq','USAGE') THEN
    -- format(), not a bare literal: `text[] || 'unknown'` resolves to array||array
    -- and Postgres then parses the message as an array literal, so the block dies
    -- with `malformed array literal` instead of reporting the postcondition.
    -- Caught by verify:sql-arms; every append in this block must stay typed text.
    problems := problems || format('authenticated LOST USAGE on biometric_scans_id_seq — this grant is load-bearing for the CrossChex import (app/dashboard/admin/manhour/biometrics/upload/actions.ts inserts as the session role into a serial-id table); restore it');
  END IF;

  -- ...and the re-grant must be NARROW. UPDATE on a sequence is setval, which the
  -- import does not need and which nothing should hold on a live id sequence.
  IF has_sequence_privilege('authenticated','public.biometric_scans_id_seq','UPDATE') THEN
    problems := problems || format('authenticated still holds UPDATE (setval) on biometric_scans_id_seq — the re-grant should be USAGE, SELECT only');
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'% postcondition(s) failed:\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;

  RAISE NOTICE 'anon/authenticated revoked on % residue tables and % sequences; biometric_scans_id_seq re-granted USAGE, SELECT to authenticated (setval dropped) and asserted; service_role and RLS intact throughout',
    array_length(tables,1), array_length(seqs_closed,1);
END
$verify$;

COMMIT;
