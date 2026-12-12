-- supabase/migrations/20260911150000_db_txn_counters_and_rollback_alert.sql
--
-- Make the transaction rollback ratio visible, and alertable.
--
-- WHY. From 2026-09-04 to 2026-09-10, 98.5% of every transaction on production
-- was a rolled-back one — 304,582,966 rollbacks against 4,763,627 commits — for
-- SIX DAYS, and nothing said so. It was found because somebody went looking at a
-- CPU graph. The ratio is one cheap number and it was screaming the whole time.
-- See docs/ship-reports/2026-09-11-dar-conflict-storm-audit-review.html.
--
-- This migration adds the two things an hourly cron needs:
--   1. a way to READ the counters (PostgREST cannot select from pg_catalog), and
--   2. the notification_registry row that lets the alert actually be delivered —
--      notifyAdmins() returns early when the row is missing or disabled, so
--      without it the cron would run forever and page nobody.
--
-- Sizing, measured on prod 2026-09-11 rather than guessed: normal operation is
-- 280 rollbacks against 15,785 commits over 83 minutes (1.74%, ~200/hour). The
-- thresholds live in lib/db-health/rollback-ratio.ts with tests; this migration
-- is only the plumbing.

-- ── 1. The counters ─────────────────────────────────────────────────────────
--
-- pg_stat_database lives in pg_catalog, which PostgREST does not expose, so the
-- cron needs an RPC. Shaped deliberately after public.get_cron_job_meta — the
-- same dual gate (service_role for the cron, admin for a future dashboard card),
-- the same "fail closed with an explicit RAISE" posture, and a pinned
-- search_path. SECURITY DEFINER is required: `authenticated` cannot read
-- pg_stat_database's per-database row on its own.
--
-- Returns a single row for THIS database. stats_reset is included because the
-- counters are cumulative and a reset makes any delta across it meaningless —
-- the caller compares it and declines to alert rather than inventing a spike.
CREATE OR REPLACE FUNCTION public.db_txn_counters()
RETURNS TABLE(commits bigint, rollbacks bigint, stats_reset timestamp with time zone)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $function$
BEGIN
  -- !! THE coalesce() IS LOAD-BEARING !!  auth.role() reads ONLY the JWT claim
  -- (`request.jwt.claim.role` / `request.jwt.claims`) with no fallback to
  -- current_role, so on a session that carries NO claims — a direct Postgres
  -- connection, a pooled session, psql — it returns NULL. Without the coalesce
  -- the predicate is
  --      NOT ( NULL = 'service_role'  OR  false )  =  NOT NULL  =  NULL
  -- and plpgsql takes `IF NULL THEN` as false, so the RAISE never fires and the
  -- function answers. Measured on prod 2026-09-11: the un-coalesced form (copied
  -- from get_cron_job_meta, which still has it) returned counters to a
  -- claimless session. EXISTS never yields NULL, so only the first leg needs it.
  IF NOT (
    COALESCE((SELECT auth.role()) = 'service_role', false)
    OR EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = (SELECT auth.uid())
        AND roles @> ARRAY['admin']::text[]
    )
  ) THEN
    RAISE EXCEPTION 'Forbidden: admin or service role required';
  END IF;

  RETURN QUERY
  SELECT d.xact_commit, d.xact_rollback, d.stats_reset
  FROM pg_stat_database d
  WHERE d.datname = current_database();
END;
$function$;

-- A new function in public is born with EXECUTE to PUBLIC (acldefault grants it,
-- and the default-privileges revoke cannot remove a PUBLIC grant), so the safe
-- state is NOT the default. Same REVOKE/GRANT pair every SECURITY DEFINER RPC
-- here carries; enforced by `npm run lint:definer-grants`.
REVOKE EXECUTE ON FUNCTION public.db_txn_counters() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.db_txn_counters() TO authenticated, service_role;

-- ── 2. The notification kind ────────────────────────────────────────────────
--
-- Copied from 20260701100000_cron_health_alerts.sql. `enabled` is deliberately
-- NOT overwritten by the DO UPDATE: re-applying this migration must never
-- silently un-kill a notification an admin muted on purpose.
--
-- severity 'critical': the one thing this alert says is "the database is mostly
-- failing", and the incident it exists for ran for six days unnoticed.
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'db.rollback_ratio_alert',
   'Database rollback ratio',
   'Fires when rolled-back transactions cross 20% of all transactions in the sampling window (over a 500-rollback floor), or exceed 50,000 outright. Normal is under 2%. The 2026-09-04 incident sat at 98.5% for six days with nothing watching.',
   'System', 'critical', true, true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb,
   true, current_date)
ON CONFLICT (source, key) DO UPDATE SET
  label = EXCLUDED.label,
  description = EXCLUDED.description,
  topic = EXCLUDED.topic,
  severity = EXCLUDED.severity,
  action_required = EXCLUDED.action_required,
  channels = EXCLUDED.channels,
  mandatory = EXCLUDED.mandatory,
  audience = EXCLUDED.audience,
  route_via_registry = EXCLUDED.route_via_registry;
  -- NB: `enabled` intentionally NOT overwritten — preserves a manual kill.

-- ── 3. Assert, rather than trust ────────────────────────────────────────────
--
-- Both halves of this migration fail SILENTLY if they don't take: a missing
-- REVOKE leaves the RPC callable with the anon key that ships in the browser
-- bundle, and a missing registry row makes notifyAdmins a no-op forever. Neither
-- produces an error at the call site. Holds on a from-zero replay too — both
-- objects are created above — so there is no prod-keyed row to skip and this
-- needs no replay guard.
DO $$
DECLARE
  v_acl text;
BEGIN
  SELECT COALESCE(proacl::text, '(default)') INTO v_acl
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'db_txn_counters';

  IF v_acl IS NULL THEN
    RAISE EXCEPTION 'db_txn_counters is missing after CREATE';
  END IF;
  IF v_acl LIKE '%anon=%' THEN
    RAISE EXCEPTION 'db_txn_counters still grants anon EXECUTE: %', v_acl;
  END IF;
  -- `=X/` with no grantee before it is a grant to PUBLIC.
  IF v_acl LIKE '%{=X/%' OR v_acl LIKE '%,=X/%' THEN
    RAISE EXCEPTION 'db_txn_counters still grants PUBLIC EXECUTE: %', v_acl;
  END IF;
  IF v_acl NOT LIKE '%service_role=X/%' THEN
    RAISE EXCEPTION 'db_txn_counters lost the service_role grant (the cron cannot call it): %', v_acl;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.notification_registry
    WHERE source = 'admin' AND key = 'db.rollback_ratio_alert'
  ) THEN
    RAISE EXCEPTION 'notification_registry row for db.rollback_ratio_alert is missing — notifyAdmins would no-op forever';
  END IF;

  RAISE NOTICE 'db_txn_counters ACL verified: %; notification_registry row present', v_acl;
END $$;
