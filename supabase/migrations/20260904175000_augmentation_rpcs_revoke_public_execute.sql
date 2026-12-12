-- 20260904175000_augmentation_rpcs_revoke_public_execute.sql
--
-- Security fix (PR0 of docs/superpowers/specs/2026-09-04-supervisor-post-proposals-design.md §0).
--
-- The four augmentation RPCs shipped in 20260717170100_augmentation_rpcs.sql are
-- SECURITY DEFINER (they bypass RLS) and take their actor as a plain argument
-- (p_reviewer / p_actor) — they check neither auth.uid() nor any role. Postgres
-- grants EXECUTE on every new function to PUBLIC by default, and that earlier
-- migration only ADDED a service_role grant; it never revoked the default. So
-- `anon` and `authenticated` could both execute them, which means any holder of
-- the public anon key (it ships in the browser bundle) could
-- POST /rest/v1/rpc/approve_augmentation_report with any pending report id and
-- any reviewer uuid and materialize an idof_entries ledger row.
--
-- The fix is GRANT-ONLY. Every legitimate caller reaches these RPCs through the
-- service role after its own gate:
--   * app/dashboard/admin/daily-reports/augmentation-actions.ts — createAdminClient()
--   * lib/augmentation/autocomplete.ts — the admin client handed down by
--     withCronHealth (app/api/cron/augmentation-autocomplete/route.ts)
-- Do NOT add an auth.uid() check inside these bodies: auth.uid() is NULL under
-- the service role, so it would break exactly those callers and nothing else.
--
-- NOTE for future edits: CREATE OR REPLACE FUNCTION preserves the privileges set
-- here, but DROP FUNCTION + CREATE FUNCTION resets them to the PUBLIC default.
-- If a later migration drops and recreates any of these four, it must repeat the
-- REVOKE/GRANT pair below.

BEGIN;

REVOKE EXECUTE ON FUNCTION public.approve_augmentation_report(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.unapprove_augmentation_report(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.set_augmentation_report_end_date(uuid, date, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.complete_augmentation_report(uuid, uuid, date)
  FROM PUBLIC, anon, authenticated;

-- Re-assert the service_role grant. It already exists from the original
-- migration and REVOKE ... FROM PUBLIC does not touch a role-specific grant, but
-- restating it makes this file self-contained and safe to re-run.
GRANT EXECUTE ON FUNCTION public.approve_augmentation_report(uuid, uuid)          TO service_role;
GRANT EXECUTE ON FUNCTION public.unapprove_augmentation_report(uuid, uuid, text)  TO service_role;
GRANT EXECUTE ON FUNCTION public.set_augmentation_report_end_date(uuid, date, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_augmentation_report(uuid, uuid, date)   TO service_role;

-- Fail loudly rather than silently shipping a no-op: assert the four are closed
-- to anon and authenticated and still open to service_role. Runs on a fresh
-- `supabase db reset` too (the functions are created earlier in the replay), so
-- this needs no prod-only guard.
DO $$
DECLARE
  fn text;
  v_oid oid;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.approve_augmentation_report(uuid, uuid)',
    'public.unapprove_augmentation_report(uuid, uuid, text)',
    'public.set_augmentation_report_end_date(uuid, date, uuid)',
    'public.complete_augmentation_report(uuid, uuid, date)'
  ] LOOP
    v_oid := fn::regprocedure::oid;
    IF has_function_privilege('anon', v_oid, 'execute') THEN
      RAISE EXCEPTION 'anon can still execute %', fn;
    END IF;
    IF has_function_privilege('authenticated', v_oid, 'execute') THEN
      RAISE EXCEPTION 'authenticated can still execute %', fn;
    END IF;
    IF NOT has_function_privilege('service_role', v_oid, 'execute') THEN
      RAISE EXCEPTION 'service_role lost execute on %', fn;
    END IF;
  END LOOP;
END $$;

COMMIT;
