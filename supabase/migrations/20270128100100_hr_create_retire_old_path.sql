-- pipeline: apply-after-deploy
-- #2900 PR 7, file B (applied only AFTER the app that calls hr_create_employee_v2 is live: the previous deploy still calls hr_create_employee and writes its own new_guard row):
--   REVOKE EXECUTE on the old INVOKER hr_create_employee(jsonb, text) from authenticated (the function stays, owner-only). A new old-app request now fails at the revoked function with nothing written.
--   Its own transaction on purpose (R3-B1): file C, 20270128100400, narrows gm_admin_insert_allowed with a created_at cutoff and must sample that cutoff only AFTER this revoke has committed, so that
--   every legacy call that passed its EXECUTE check began before the cutoff and its in-flight new_guard insert still passes. Apply this file first, file C after it.
-- Precondition (fails closed): both functions exist.
-- Postcondition (fails closed, all problems at once): authenticated has no EXECUTE on the old function (and neither do anon / PUBLIC), and v2 is callable by authenticated.
-- BACKOUT, DATABASE FIRST (before redeploying the previous app, which needs the old function back; undo file C first, see its header):
--   GRANT EXECUTE ON FUNCTION public.hr_create_employee(jsonb, text) TO authenticated;
--   hr_create_employee_v2 may stay.
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc); no table rows are counted.
DO $pre_hrc2b$
BEGIN
  IF to_regprocedure('public.hr_create_employee_v2(jsonb, text)') IS NULL OR to_regprocedure('public.hr_create_employee(jsonb, text)') IS NULL THEN
    RAISE EXCEPTION 'hr_create_retire_old_path: hr_create_employee_v2 or hr_create_employee is missing (20270128100000 not applied)';
  END IF;
END $pre_hrc2b$;

REVOKE EXECUTE ON FUNCTION public.hr_create_employee(jsonb, text) FROM authenticated;

-- replay-ok: reads the catalog only (ACLs); no table rows are counted.
DO $post_hrc2b$
DECLARE
  v_problems text[] := ARRAY[]::text[];
BEGIN
  IF has_function_privilege('authenticated', 'public.hr_create_employee(jsonb, text)', 'EXECUTE') THEN v_problems := v_problems || format('authenticated can still execute hr_create_employee'); END IF;
  IF has_function_privilege('anon', 'public.hr_create_employee(jsonb, text)', 'EXECUTE') OR has_function_privilege('public', 'public.hr_create_employee(jsonb, text)', 'EXECUTE') THEN
    v_problems := v_problems || format('anon / PUBLIC can execute hr_create_employee');
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.hr_create_employee_v2(jsonb, text)', 'EXECUTE') THEN v_problems := v_problems || format('authenticated cannot execute hr_create_employee_v2'); END IF;
  IF array_length(v_problems, 1) IS NOT NULL THEN
    RAISE EXCEPTION E'hr_create_retire_old_path: % postcondition(s) failed:\n  - %', array_length(v_problems, 1), array_to_string(v_problems, E'\n  - ');
  END IF;
END $post_hrc2b$;
