-- pipeline: apply-after-deploy
-- #3383 file B (applied only AFTER the app that calls hr_create_employee_v3 is live: the previous deploy still calls hr_create_employee_v2):
--   REVOKE EXECUTE on hr_create_employee_v2(jsonb, text) from authenticated (the function stays, owner-only: hr_create_employee_v3 calls it as the DEFINER owner). A stale old-app create now
--   fails at the revoked function with nothing written, so no create can bypass the submission key.
-- Precondition (fails closed): both functions exist.
-- Postcondition (fails closed, all problems at once): authenticated, anon and PUBLIC cannot execute v2, and authenticated can execute v3.
-- BACKOUT, DATABASE FIRST (before redeploying the previous app, which needs v2 back):
--   GRANT EXECUTE ON FUNCTION public.hr_create_employee_v2(jsonb, text) TO authenticated;
--   hr_create_employee_v3 may stay.
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc); no table rows are counted.
DO $pre_hrc3b$
BEGIN
  IF to_regprocedure('public.hr_create_employee_v2(jsonb, text)') IS NULL OR to_regprocedure('public.hr_create_employee_v3(jsonb, text, uuid, text, text, uuid)') IS NULL THEN
    RAISE EXCEPTION 'hr_create_employee_v2_retire: hr_create_employee_v2 or hr_create_employee_v3 is missing (20270203150000 not applied)';
  END IF;
END $pre_hrc3b$;

REVOKE EXECUTE ON FUNCTION public.hr_create_employee_v2(jsonb, text) FROM authenticated;

-- replay-ok: reads the catalog only (ACLs); no table rows are counted.
DO $post_hrc3b$
DECLARE
  v_problems text[] := ARRAY[]::text[];
BEGIN
  IF has_function_privilege('authenticated', 'public.hr_create_employee_v2(jsonb, text)', 'EXECUTE') THEN v_problems := v_problems || format('authenticated can still execute hr_create_employee_v2'); END IF;
  IF has_function_privilege('anon', 'public.hr_create_employee_v2(jsonb, text)', 'EXECUTE') OR has_function_privilege('public', 'public.hr_create_employee_v2(jsonb, text)', 'EXECUTE') THEN
    v_problems := v_problems || format('anon / PUBLIC can execute hr_create_employee_v2');
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.hr_create_employee_v3(jsonb, text, uuid, text, text, uuid)', 'EXECUTE') THEN v_problems := v_problems || format('authenticated cannot execute hr_create_employee_v3'); END IF;
  IF array_length(v_problems, 1) IS NOT NULL THEN
    RAISE EXCEPTION E'hr_create_employee_v2_retire: % postcondition(s) failed:\n  - %', array_length(v_problems, 1), array_to_string(v_problems, E'\n  - ');
  END IF;
END $post_hrc3b$;
