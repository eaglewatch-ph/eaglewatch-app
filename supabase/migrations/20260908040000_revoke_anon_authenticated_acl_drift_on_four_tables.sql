-- Third companion to 20260907140000 (pg_default_acl Phase 3), and the result of
-- a SWEEP rather than a hunch.
--
-- ---------------------------------------------------------------------------
-- HOW THESE WERE FOUND
-- ---------------------------------------------------------------------------
-- 20260908010000 fixed one instance of a class: three views whose own
-- migrations explicitly REVOKE a role, but which carry that role's grant on
-- production anyway. Rather than assume it was the only instance, every
-- migration was replayed in order to derive, per (relation, role), the LAST
-- explicit GRANT/REVOKE this repo issues — 61 (relation, role) pairs that the
-- repo revokes and never re-grants — and that intent was diffed against
-- production's live `pg_class.relacl`.
--
-- Result: the three views 20260908010000 already handles, plus exactly these
-- four TABLES. Everything else agreed. (Two more, `_backup_terminal_det_cleanup_
-- employees` / `_episodes`, are in the intent list but no longer exist on prod,
-- so there is nothing to revoke.)
--
-- ---------------------------------------------------------------------------
-- WHAT THE REPO SAYS vs WHAT PROD HAS (read from pg_class.relacl, 2026-09-08)
-- ---------------------------------------------------------------------------
--   20260528030000_rate_limit_buckets_schema.sql
--     `revoke all on public.rate_limit_buckets from anon, authenticated;`
--   20260603160100_arrival_discipline_escalations.sql
--     revokes both roles on arrival_discipline_escalations and
--     arrival_discipline_escalation_dates
--   20260603010100_single_post_recon_escalations.sql
--     revokes both roles on single_post_recon_escalations
--
--   Prod holds, for BOTH anon and authenticated, on all four:
--     DELETE, INSERT, MAINTAIN, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE
--   i.e. the full pre-2026-09-07 public-schema default. No migration in this
--   repo issued it; it is the same default-privilege drift 20260908010000
--   documents on its three views.
--
-- ---------------------------------------------------------------------------
-- WHY IT IS TIDINESS, NOT A LEAK — AND WHY IT SHIPS ANYWAY
-- ---------------------------------------------------------------------------
-- All four have RLS ENABLED with ZERO policies, which is deny-all for every
-- non-superuser, non-BYPASSRLS role. So anon and authenticated read and write
-- zero rows today, and `rate_limit_buckets` (126 rows) is the only one that is
-- even non-empty. Every application call site goes through createAdminClient()
-- — `lib/deployment-soundoff/escalations.ts` says so in its own header ("RLS
-- default-deny, so these go through createAdminClient") — and
-- `rate_limit_buckets` has no TS reader at all; it is written by
-- `rate_limit_buckets_cleanup()`, whose EXECUTE is already service_role-only.
--
-- It ships for the same reason 20260908010000 does: the GRANT is a standing
-- dependency on RLS being right, and "RLS says no" is not the whole story.
-- TRUNCATE is NOT gated by RLS at all, so the grant as it stands says anon may
-- truncate a live rate-limiting table; only the absence of a TRUNCATE verb in
-- PostgREST keeps that unreachable. One policy added to any of these four with
-- an arm that is true for anon, and the grant becomes the exposure it currently
-- only looks like.
--
-- BLAST RADIUS: none. Verified call-site by call-site (all createAdminClient),
-- and service_role is untouched below and asserted afterwards.

BEGIN;

REVOKE ALL ON TABLE
  public.arrival_discipline_escalation_dates,
  public.arrival_discipline_escalations,
  public.rate_limit_buckets,
  public.single_post_recon_escalations
FROM anon, authenticated;

-- Fail loud rather than ship a no-op — 20260601140000 revoked EXECUTE on 40
-- functions, was entirely correct in this repo, and never took effect on prod.
-- Every arm APPENDS; one exception is raised at the end listing all of them, so
-- a red CI log is a complete worklist rather than the first item of one.
DO $verify$
DECLARE
  t          text;
  tables     text[] := ARRAY[
    'arrival_discipline_escalation_dates','arrival_discipline_escalations',
    'rate_limit_buckets','single_post_recon_escalations'];
  still_open text := '';
  lost_svc   text := '';
  no_rls     text := '';
  problems   text[] := '{}';
BEGIN
  FOREACH t IN ARRAY tables LOOP
    -- ANY privilege, not just SELECT: the drifted grant is the full arwdDxtm
    -- bundle, so a SELECT-only test would pass with TRUNCATE still held — and
    -- TRUNCATE is the one verb RLS does not gate. aclexplode also sees
    -- column-level grants that has_table_privilege would miss.
    IF EXISTS (
      SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = ('public.'||t)::regclass
        AND a.grantee IN ('anon'::regrole, 'authenticated'::regrole)
    ) THEN
      still_open := still_open || ' ' || t;
    END IF;

    -- POSITIVE CONTROL. Without it, a `has_table_privilege` that answered false
    -- for everything would satisfy the assertion above while proving nothing.
    -- Every call site reads these as service_role, so a false here is an outage.
    IF NOT has_table_privilege('service_role','public.'||t,'select') THEN
      lost_svc := lost_svc || ' ' || t;
    END IF;

    -- The whole "tidiness, not a leak" argument rests on RLS being enabled, so
    -- assert it rather than trust it. If one of these ever loses RLS, the
    -- finding is bigger than the grant.
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = t AND c.relkind = 'r'
        AND c.relrowsecurity
    ) THEN
      no_rls := no_rls || ' ' || t;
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

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'% postcondition(s) failed:\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;

  RAISE NOTICE 'anon and authenticated revoked on % drifted tables; service_role and RLS intact on all', array_length(tables,1);
END
$verify$;

COMMIT;
