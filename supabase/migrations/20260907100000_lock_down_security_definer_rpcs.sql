-- 20260907100000_lock_down_security_definer_rpcs.sql
--
-- Follow-up to 20260904175000_augmentation_rpcs_revoke_public_execute.sql (PR
-- #1043). That migration closed four augmentation RPCs; the audit behind it
-- (docs/ship-reports/2026-09-04-rpc-grants-audit-review.html) found 35 more
-- SECURITY DEFINER functions in `public` that bypass RLS, carry no identity
-- check in their bodies, and are reachable by `anon` (the key that ships in the
-- browser bundle), by `authenticated`, or by both. This closes 29 of them.
--
-- WHY THEY ARE OPEN AT ALL. This database carries a pg_default_acl entry that
-- GRANTs EXECUTE to anon and authenticated on every new function in `public`
-- the moment it is created. The safe state is therefore not the default: every
-- SECURITY DEFINER function has to be locked down by hand. Two of the functions
-- below (fit_guard_signals, training_gate_incomplete_counts) additionally carry
-- an explicit PUBLIC grant in their ACL, which is why every REVOKE here names
-- PUBLIC as well as the two roles.
--
-- The fix is GRANT-ONLY. Do NOT add an auth.uid() check inside any of these
-- bodies: auth.uid() is NULL under the service role, so it would break exactly
-- the legitimate callers and nothing else.
--
-- ---------------------------------------------------------------------------
-- GROUP A — 22 functions: revoke from PUBLIC, anon AND authenticated.
--
-- Every caller reaches these through the service role (createAdminClient(), the
-- admin client withCronHealth hands its route, or a SUPABASE_SERVICE_ROLE_KEY
-- script), or nothing in the app calls them at all. Verified call site by call
-- site rather than taken from the audit:
--
--   apply_awol_unverified          lib/movements/awol-sweep.ts:222      (createAdminClient)
--   revert_awol_unverified         no call site — operator runs it by hand
--   recompute_dtr_flags            lib/dtr-actions.ts:350/428/513       (createAdminClient)
--   consume_rate_limit             lib/rate-limit/check.ts:16           (createAdminClient)
--   compute_demand_snapshot        app/.../deployment/demand/actions.ts:25 (createAdminClient)
--   compute_deployment_stats       lib/deployment-stats/rollup.ts:190   (withCronHealth admin client)
--   audit_log_stats                app/.../audit-log/StoragePanel.tsx:13 (createAdminClient)
--   list_oversized_photos          scripts/storage-cleanup/recompress.mjs:41 (service key)
--   compute_dar_roster_snapshot,   cron_dar_check_deadlines,
--   cron_return_due_borrowed,      snapshot_kpis_for_today,
--   prune_cron_run_details,        rate_limit_buckets_cleanup           (pg_cron, runs as postgres)
--   snapshot_kpis_for_date,        refresh_consecutive_streaks,
--   rewrite_storage_array_refs,    _audit_previous_guard_codes_drift    (no call site)
--   compute_gds_without_dayoff,    duty_streak_is_bounded,
--   duty_streak_start_evidence                                          (SQL-internal helpers)
--   rls_auto_enable                                                     (event trigger)
--
-- The SQL-internal helpers are safe to close because every in-database caller
-- (compute_deployment_stats, get_consecutive_streaks, close_stale_leave_returns,
-- trg_recompute_dtr_flags, link_profile_via_guard_code, duty_streak_start_evidence)
-- is itself SECURITY DEFINER owned by `postgres`, so the effective user inside
-- them is the functions' own owner and no role EXECUTE check applies. The only
-- SECURITY INVOKER view over them, v_dtr_duty_streak_current, is already closed
-- to anon and authenticated at the table level.
--
-- GROUP B — 7 functions: revoke from PUBLIC and anon ONLY; authenticated stays.
--
-- These are reached from admin pages through the *user's* client
-- (lib/supabase/server createClient()), so revoking `authenticated` breaks real
-- screens. Closing `anon` is free and is the whole of the public-key exposure.
-- Note that 20260601140000_advisor_function_hardening.sql tried to revoke
-- `authenticated` from recalc_deviations_for_detachment; had that migration
-- actually taken effect on production it would have broken the Manpower
-- Deviation duty-gaps action (app/.../manpower-deviation/duty-gaps-actions.ts:842).
-- Leaving `authenticated` here is deliberate, not an oversight.
--
-- What remains after this migration: those 7, plus the 5 already closed to anon
-- (admin_orphaned_auth_users, map_heat_activity, get_current_duty_streaks,
-- get_consecutive_streaks, get_idof_headcount_actuals), are still callable
-- directly by any account with a real login, bypassing the admin gate on the
-- page. That is a design decision (identity check in the body vs. moving those
-- callers onto the service key), tracked separately — it is not a grant fix.
--
-- NOTE for future edits: CREATE OR REPLACE FUNCTION preserves the privileges set
-- here, but DROP FUNCTION + CREATE FUNCTION resets them to the PUBLIC default.
-- Any later migration that drops and recreates one of these must repeat its
-- REVOKE/GRANT pair.

BEGIN;

-- ---------------------------------------------------------------------------
-- GROUP A — service_role only.
-- ---------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION public._audit_previous_guard_codes_drift()            FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.apply_awol_unverified(uuid, uuid)             FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.audit_log_stats()                             FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.compute_dar_roster_snapshot(date)             FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.compute_demand_snapshot(date)                 FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.compute_deployment_stats(date)                FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.compute_gds_without_dayoff(date, integer)     FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.consume_rate_limit(text, integer, integer)    FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.cron_dar_check_deadlines()                    FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.cron_return_due_borrowed()                    FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.duty_streak_is_bounded(uuid, date)            FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.duty_streak_start_evidence(uuid, date, uuid)  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.list_oversized_photos(bigint)                 FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.prune_cron_run_details()                      FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.rate_limit_buckets_cleanup()                  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.recompute_dtr_flags(uuid, date)               FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.refresh_consecutive_streaks()                 FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.revert_awol_unverified(uuid)                  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.rewrite_storage_array_refs(text, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.rls_auto_enable()                             FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.snapshot_kpis_for_date(date)                  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.snapshot_kpis_for_today()                     FROM PUBLIC, anon, authenticated;

-- Re-assert service_role. REVOKE ... FROM PUBLIC does not touch a role-specific
-- grant, but restating it makes this file self-contained and safe to re-run.
GRANT EXECUTE ON FUNCTION public._audit_previous_guard_codes_drift()            TO service_role;
GRANT EXECUTE ON FUNCTION public.apply_awol_unverified(uuid, uuid)             TO service_role;
GRANT EXECUTE ON FUNCTION public.audit_log_stats()                             TO service_role;
GRANT EXECUTE ON FUNCTION public.compute_dar_roster_snapshot(date)             TO service_role;
GRANT EXECUTE ON FUNCTION public.compute_demand_snapshot(date)                 TO service_role;
GRANT EXECUTE ON FUNCTION public.compute_deployment_stats(date)                TO service_role;
GRANT EXECUTE ON FUNCTION public.compute_gds_without_dayoff(date, integer)     TO service_role;
GRANT EXECUTE ON FUNCTION public.consume_rate_limit(text, integer, integer)    TO service_role;
GRANT EXECUTE ON FUNCTION public.cron_dar_check_deadlines()                    TO service_role;
GRANT EXECUTE ON FUNCTION public.cron_return_due_borrowed()                    TO service_role;
GRANT EXECUTE ON FUNCTION public.duty_streak_is_bounded(uuid, date)            TO service_role;
GRANT EXECUTE ON FUNCTION public.duty_streak_start_evidence(uuid, date, uuid)  TO service_role;
GRANT EXECUTE ON FUNCTION public.list_oversized_photos(bigint)                 TO service_role;
GRANT EXECUTE ON FUNCTION public.prune_cron_run_details()                      TO service_role;
GRANT EXECUTE ON FUNCTION public.rate_limit_buckets_cleanup()                  TO service_role;
GRANT EXECUTE ON FUNCTION public.recompute_dtr_flags(uuid, date)               TO service_role;
GRANT EXECUTE ON FUNCTION public.refresh_consecutive_streaks()                 TO service_role;
GRANT EXECUTE ON FUNCTION public.revert_awol_unverified(uuid)                  TO service_role;
GRANT EXECUTE ON FUNCTION public.rewrite_storage_array_refs(text, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.rls_auto_enable()                             TO service_role;
GRANT EXECUTE ON FUNCTION public.snapshot_kpis_for_date(date)                  TO service_role;
GRANT EXECUTE ON FUNCTION public.snapshot_kpis_for_today()                     TO service_role;

-- ---------------------------------------------------------------------------
-- GROUP B — anon closed, authenticated kept (admin pages call these as the user).
-- ---------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION public.recalc_deviations_for_detachment(uuid, date, date) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.detachment_dependents(uuid)                   FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.fit_guard_signals(uuid[])                     FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.training_gate_incomplete_counts()             FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.workforce_lens_live_counts(integer, boolean)  FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.workforce_lens_history(date, date)            FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.workforce_rtb_stale_counts(integer)           FROM PUBLIC, anon;

-- Re-assert authenticated explicitly. Two of these carried their access via an
-- ACL PUBLIC entry as well as a role grant; revoking PUBLIC above must not be
-- allowed to take the admin pages down with it.
GRANT EXECUTE ON FUNCTION public.recalc_deviations_for_detachment(uuid, date, date) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.detachment_dependents(uuid)                   TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fit_guard_signals(uuid[])                     TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.training_gate_incomplete_counts()             TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.workforce_lens_live_counts(integer, boolean)  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.workforce_lens_history(date, date)            TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.workforce_rtb_stale_counts(integer)           TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Fail loudly rather than silently shipping a no-op. 20260601140000 is the
-- cautionary tale: merged, correct in the repo, and inert on production for
-- three months with nothing to say so.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  fn    text;
  v_oid oid;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public._audit_previous_guard_codes_drift()',
    'public.apply_awol_unverified(uuid, uuid)',
    'public.audit_log_stats()',
    'public.compute_dar_roster_snapshot(date)',
    'public.compute_demand_snapshot(date)',
    'public.compute_deployment_stats(date)',
    'public.compute_gds_without_dayoff(date, integer)',
    'public.consume_rate_limit(text, integer, integer)',
    'public.cron_dar_check_deadlines()',
    'public.cron_return_due_borrowed()',
    'public.duty_streak_is_bounded(uuid, date)',
    'public.duty_streak_start_evidence(uuid, date, uuid)',
    'public.list_oversized_photos(bigint)',
    'public.prune_cron_run_details()',
    'public.rate_limit_buckets_cleanup()',
    'public.recompute_dtr_flags(uuid, date)',
    'public.refresh_consecutive_streaks()',
    'public.revert_awol_unverified(uuid)',
    'public.rewrite_storage_array_refs(text, text, text, text)',
    'public.rls_auto_enable()',
    'public.snapshot_kpis_for_date(date)',
    'public.snapshot_kpis_for_today()'
  ] LOOP
    v_oid := fn::regprocedure::oid;
    IF has_function_privilege('anon', v_oid, 'execute') THEN
      RAISE EXCEPTION 'group A: anon can still execute %', fn;
    END IF;
    IF has_function_privilege('authenticated', v_oid, 'execute') THEN
      RAISE EXCEPTION 'group A: authenticated can still execute %', fn;
    END IF;
    IF NOT has_function_privilege('service_role', v_oid, 'execute') THEN
      RAISE EXCEPTION 'group A: service_role lost execute on %', fn;
    END IF;
  END LOOP;

  FOREACH fn IN ARRAY ARRAY[
    'public.recalc_deviations_for_detachment(uuid, date, date)',
    'public.detachment_dependents(uuid)',
    'public.fit_guard_signals(uuid[])',
    'public.training_gate_incomplete_counts()',
    'public.workforce_lens_live_counts(integer, boolean)',
    'public.workforce_lens_history(date, date)',
    'public.workforce_rtb_stale_counts(integer)'
  ] LOOP
    v_oid := fn::regprocedure::oid;
    IF has_function_privilege('anon', v_oid, 'execute') THEN
      RAISE EXCEPTION 'group B: anon can still execute %', fn;
    END IF;
    -- Asserted in the POSITIVE direction on purpose: the admin pages call these
    -- as the logged-in user, so losing this grant is the failure mode here.
    IF NOT has_function_privilege('authenticated', v_oid, 'execute') THEN
      RAISE EXCEPTION 'group B: authenticated LOST execute on % — admin page will break', fn;
    END IF;
    IF NOT has_function_privilege('service_role', v_oid, 'execute') THEN
      RAISE EXCEPTION 'group B: service_role lost execute on %', fn;
    END IF;
  END LOOP;
END $$;

COMMIT;
