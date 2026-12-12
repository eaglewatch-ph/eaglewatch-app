-- supabase/migrations/20261224090000_db_rollbacks_by_role.sql
--
-- Let the hourly "Database rollback ratio" alert name WHO rolled back (issue #2410).
--
-- WHY. The alert (app/api/cron/db-rollback-ratio) has fired in 1-2 hour bursts since
-- 2026-09-16 and each time can only say "N transactions rolled back": pg_stat_database
-- has one cumulative rollback counter for the whole database. Checks on 2026-11-20
-- showed Storage's upload permission probe accounts for the steady ~200-300/hour
-- baseline but NOT the spikes, and that explicit ROLLBACK/ABORT statements explain only
-- part of them. So the cron needs, per hourly sample:
--   * explicit ROLLBACK / ABORT statement counts per database role (from
--     pg_stat_statements), and
--   * the session-abort counters (sessions_abandoned / _fatal / _killed).
-- The alert then shows   xact_rollback delta - sum(explicit ROLLBACK deltas)   as
-- "rollbacks without a ROLLBACK statement" (errored statements / aborted transactions).
--
-- Sibling of public.db_txn_counters() (left untouched): same dual gate, same posture.
--
-- pg_stat_statements is NOT guaranteed to exist: prod has it in schema `extensions`
-- (track=top, track_utility=on), a local stack or CI database may not. A static
-- reference would make this CREATE FUNCTION fail there, so the read is dynamic and
-- guarded by to_regclass(); when it is missing (or unreadable) the function still answers,
-- with statements_available = false and an empty by_role.
--
-- pg_stat_statements is cluster-wide: the read is restricted to the current database's dbid so
-- another database's ROLLBACKs are not subtracted from this database's xact_rollback delta.
-- `statements_dealloc` (pg_stat_statements_info.dealloc) counts evicted entries: an evicted and
-- recreated entry restarts its calls at 0 without changing stats_reset, so the cron declines the
-- per-role comparison when it moves. stats_reset/dealloc are read BEFORE and AFTER the count scan; if
-- either moved in between, the scan straddled an eviction or reset and the sample is reported like an
-- unreadable one (statements_available = false, empty by_role).
-- Measured on prod 2026-11-20 06:17 UTC: pg_stat_statements_info.dealloc = 0 since stats_reset
-- 2026-11-17 12:42 UTC (~66 h), 2,206 of 5,000 entries (pg_stat_statements.max). Eviction is rare, so
-- the breakdown declines on any dealloc change rather than printing understated per-role counts.
--
-- `ROLLBACK TO SAVEPOINT $1` and `ROLLBACK PREPARED $1` do NOT end a transaction, so
-- the pattern below matches only the bare statement (optionally WORK / TRANSACTION /
-- AND [NO] CHAIN, optional semicolon): counting savepoint rollbacks would double-count
-- Storage's upload probe, which issues one of each.

CREATE OR REPLACE FUNCTION public.db_txn_rollback_breakdown()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE
  v_by_role   jsonb := '{}'::jsonb;
  v_reset     timestamptz := NULL;
  v_dealloc   bigint := NULL;
  v_reset0    timestamptz := NULL;
  v_dealloc0  bigint := NULL;
  v_available boolean := false;
  v_abandoned bigint;
  v_fatal     bigint;
  v_killed    bigint;
BEGIN
  -- !! THE coalesce() IS LOAD-BEARING !!  auth.role() reads ONLY the JWT claim
  -- (`request.jwt.claim.role` / `request.jwt.claims`) with no fallback to
  -- current_role, so on a session that carries NO claims — a direct Postgres
  -- connection, a pooled session, psql — it returns NULL. Without the coalesce
  -- the predicate is
  --      NOT ( NULL = 'service_role'  OR  false )  =  NOT NULL  =  NULL
  -- and plpgsql takes `IF NULL THEN` as false, so the RAISE never fires and the
  -- function answers. Measured on prod 2026-09-11 against db_txn_counters. The
  -- is_admin_tier() leg is NULL-safe on its own but is COALESCE'd too, so a NULL
  -- from either leg can only ever mean "refuse".
  IF NOT (
    COALESCE((SELECT auth.role()) = 'service_role', false)
    OR COALESCE((SELECT public.is_admin_tier()), false)
  ) THEN
    RAISE EXCEPTION 'Forbidden: admin or service role required';
  END IF;

  IF to_regclass('extensions.pg_stat_statements') IS NOT NULL THEN
    BEGIN
      IF to_regclass('extensions.pg_stat_statements_info') IS NOT NULL THEN
        EXECUTE 'SELECT stats_reset, dealloc FROM extensions.pg_stat_statements_info' INTO v_reset0, v_dealloc0;
      END IF;

      EXECUTE $q$
        SELECT COALESCE(jsonb_object_agg(rolname, calls), '{}'::jsonb)
        FROM (
          SELECT r.rolname::text AS rolname, sum(s.calls)::bigint AS calls
          FROM extensions.pg_stat_statements s
          JOIN pg_catalog.pg_roles r ON r.oid = s.userid
          WHERE s.dbid = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database())
            AND s.query ~* '^\s*(rollback|abort)(\s+(work|transaction))?(\s+and\s+(no\s+)?chain)?\s*;?\s*$'
          GROUP BY r.rolname
        ) t
      $q$ INTO v_by_role;
      v_available := true;

      IF to_regclass('extensions.pg_stat_statements_info') IS NOT NULL THEN
        EXECUTE 'SELECT stats_reset, dealloc FROM extensions.pg_stat_statements_info' INTO v_reset, v_dealloc;
      END IF;

      -- An eviction or reset between the two reads means the scan may mix pre- and post-eviction counts.
      IF v_reset IS DISTINCT FROM v_reset0 OR v_dealloc IS DISTINCT FROM v_dealloc0 THEN
        v_by_role := '{}'::jsonb;
        v_available := false;
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      v_by_role := '{}'::jsonb;
      v_reset := NULL;
      v_dealloc := NULL;
      v_available := false;
    END;
  END IF;

  SELECT d.sessions_abandoned, d.sessions_fatal, d.sessions_killed
    INTO v_abandoned, v_fatal, v_killed
  FROM pg_stat_database d
  WHERE d.datname = current_database();

  RETURN jsonb_build_object(
    'statements_available', v_available,
    'statements_reset',     v_reset,
    'statements_dealloc',   v_dealloc,
    'by_role',              v_by_role,
    'sessions_abandoned',   v_abandoned,
    'sessions_fatal',       v_fatal,
    'sessions_killed',      v_killed
  );
END;
$function$;

-- Born with EXECUTE to PUBLIC, so the safe state is NOT the default. Same
-- REVOKE/GRANT pair as db_txn_counters; enforced by `npm run lint:definer-grants`.
REVOKE EXECUTE ON FUNCTION public.db_txn_rollback_breakdown() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.db_txn_rollback_breakdown() TO authenticated, service_role;

-- Assert, rather than trust: a missing REVOKE leaves the RPC callable with the anon key.
DO $$
DECLARE
  v_acl text;
BEGIN
  SELECT COALESCE(proacl::text, '(default)') INTO v_acl
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'db_txn_rollback_breakdown';

  IF v_acl IS NULL THEN
    RAISE EXCEPTION 'db_txn_rollback_breakdown is missing after CREATE';
  END IF;
  IF v_acl LIKE '%anon=%' THEN
    RAISE EXCEPTION 'db_txn_rollback_breakdown still grants anon EXECUTE: %', v_acl;
  END IF;
  -- `=X/` with no grantee before it is a grant to PUBLIC.
  IF v_acl LIKE '%{=X/%' OR v_acl LIKE '%,=X/%' THEN
    RAISE EXCEPTION 'db_txn_rollback_breakdown still grants PUBLIC EXECUTE: %', v_acl;
  END IF;
  IF v_acl NOT LIKE '%service_role=X/%' THEN
    RAISE EXCEPTION 'db_txn_rollback_breakdown lost the service_role grant (the cron cannot call it): %', v_acl;
  END IF;
END $$;
