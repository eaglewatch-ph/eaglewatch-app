-- supabase/migrations/20270111100100_db_rollback_breakdown_replication.sql
--
-- Stop the hourly "Database rollback ratio" alert from firing on Realtime's replication
-- walsender (issue #2410). Additive change to public.db_txn_rollback_breakdown(): two new keys,
-- every existing key and the gate unchanged.
--
-- WHY. Diagnosed live 2026-11-28. Supabase Realtime keeps a logical-replication walsender
-- connected (pg_stat_activity.backend_type = 'walsender', datname = this database, application_name
-- 'realtime_replication_connection'). Logical decoding ends every decoded transaction with an abort,
-- and on PG 17 the walsender flushes those counts into pg_stat_database.xact_rollback only when it
-- EXITS. A session that ran for hours therefore dumps hours of rollbacks into ONE hourly window and
-- the cron reports a "rollback ratio" of ~40% that is not a failure of anything. While the session is
-- connected rollbacks barely move (+5 per 827 xids). The tally is at most the number of xids consumed
-- while the session was connected.
--
-- So the cron needs, per sample:
--   * xmax: pg_snapshot_xmax(pg_current_snapshot()) as text (it is xid8). The xid counter at the
--     sample, so the cron can bound a session's tally by (xmax when it ended - xmax when it started).
--   * walsenders: a jsonb array ({pid, backend_start, application_name}, ordered by pid, '[]' when
--     none) of this database's walsenders, so the cron can see when one ends. Without
--     pg_read_all_stats, another role's walsender row has backend_type NULL as well (it sits in the
--     same permission block as backend_start), so the filter below drops it and the list is [] there.
--     Prod's function owner is expected to hold pg_monitor; after applying, call the RPC and confirm
--     it lists the Realtime walsender, rather than only checking prosrc.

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
  v_walsenders jsonb;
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

  -- Realtime's replication connection(s) on THIS database. Needs pg_read_all_stats for another role's
  -- sessions: without it their backend_type is NULL too, so no row matches and this is [].
  SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'pid',              a.pid,
               'backend_start',    a.backend_start,
               'application_name', a.application_name
             ) ORDER BY a.pid
           ),
           '[]'::jsonb)
    INTO v_walsenders
  FROM pg_stat_activity a
  WHERE a.backend_type = 'walsender'
    AND a.datname = current_database();

  RETURN jsonb_build_object(
    'statements_available', v_available,
    'statements_reset',     v_reset,
    'statements_dealloc',   v_dealloc,
    'by_role',              v_by_role,
    'sessions_abandoned',   v_abandoned,
    'sessions_fatal',       v_fatal,
    'sessions_killed',      v_killed,
    'xmax',                 pg_snapshot_xmax(pg_current_snapshot())::text,
    'walsenders',           v_walsenders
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
