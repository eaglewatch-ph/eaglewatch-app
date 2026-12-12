-- pipeline: apply-after-deploy
-- Resignation records PR 3 (#2607), migration D: the LAST file. It creates the public run that the catalog guard waits for and switches the
-- resignation letter type on. Applied by the pipeline only after the code that calls the run (the cron stage) is live on Production, so the first
-- night after activation already files and reminds; until then the app answers "not installed" and nothing is degraded.
-- Recovery = switch the letter type off: both nightly runs then do nothing; the row guard keeps protecting rows already filed.
--
-- 1. public.resignation_overdue_movement_run(date): the service-role entry of the nightly filing (the body is the internal impl, 20270114100300).
-- 2. The catalog guard (20270108100300 / 20270112100300) now finds both runs, so the type can be switched on, here.

CREATE OR REPLACE FUNCTION public.resignation_overdue_movement_run(p_today date)
RETURNS jsonb
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$ SELECT public._resignation_overdue_movement_impl(p_today) $$;

COMMENT ON FUNCTION public.resignation_overdue_movement_run(date) IS
  'Nightly Resignation filing (#2607 ruling f), public entry for the cron route: files a pending Resignation movement after a live letter''s last day passed, withdraws / cancels its own stale rows, notifies Discipline + Deployment. Service role only. Its existence is what lets the letter type be switched on.';

REVOKE ALL ON FUNCTION public.resignation_overdue_movement_run(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resignation_overdue_movement_run(date) TO service_role;

-- replay-ok: flips only the seeded resignation_letter row (0 rows on a database without it); the guard trigger accepts it now that both runs exist
UPDATE public.document_types SET is_active = true WHERE key = 'resignation_letter' AND NOT is_active;

DO $post$
BEGIN
  IF has_function_privilege('anon', 'public.resignation_overdue_movement_run(date)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.resignation_overdue_movement_run(date)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.resignation_overdue_movement_run(date)', 'EXECUTE') THEN
    RAISE EXCEPTION 'resignation activation: the public run must be EXECUTE for service_role only';
  END IF;
  IF NOT (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=public']
            FROM pg_proc p WHERE p.oid = 'public.resignation_overdue_movement_run(date)'::regprocedure) THEN
    RAISE EXCEPTION 'resignation activation: the public run must be SECURITY DEFINER with a pinned search_path';
  END IF;
  IF to_regprocedure('public.resignation_notice_run(date)') IS NULL OR to_regprocedure('public._resignation_overdue_movement_impl(date)') IS NULL THEN
    RAISE EXCEPTION 'resignation activation: both nightly runs must exist';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.document_types WHERE key = 'resignation_letter' AND is_active) THEN
    RAISE EXCEPTION 'resignation activation: the resignation_letter type must be active after this migration';
  END IF;
END
$post$;
