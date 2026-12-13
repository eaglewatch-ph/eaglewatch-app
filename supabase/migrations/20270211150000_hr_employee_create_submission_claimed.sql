-- #3486 (continues eaglewatch-ph/eaglewatch#3486): hr_employee_create_submission_claimed, a yes/no lookup of the create-employee claim table for the CALLER's own submission key.
-- The failure: createEmployee runs its duplicate-name/email and closed-store pre-checks BEFORE it calls hr_create_employee_v3 with the form's submission key. A create that committed but whose reply was
-- lost, then resent as the same form, found its own new employee by name/email and got the "possible duplicate" warning instead of v3's replay of the committed create. public.employee_create_submissions is
-- owner-only (no role can read it, service_role included), so the action cannot look the key up itself: this function answers only "has THIS caller already committed a create under this key".
--   * Additive, read-only: a new function, no table or column change. The previous deploy never calls it.
--   * SECURITY DEFINER, first statement _gm_require('section:human-resources') (the same gate as hr_create_employee_v3: an active admin-tier HR editor; anyone else gets 42501). A NULL key is false.
--   * True only for a claim row with created_by = auth.uid(): another editor's key reads as false (it reveals nothing about their creates; v3 itself refuses that key with 42501 when it is sent).
--   * SET search_path = '' (every name below is schema-qualified); STABLE (reads one row, writes nothing).
-- BACKOUT: DROP FUNCTION public.hr_employee_create_submission_claimed(uuid);  createEmployee then runs its duplicate and closed-store checks as before.
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc); no table rows are counted.
DO $pre_hrcsc$
BEGIN
  IF to_regprocedure('public._gm_require(text, uuid, uuid)') IS NULL OR to_regclass('public.employee_create_submissions') IS NULL THEN
    RAISE EXCEPTION 'hr_employee_create_submission_claimed: _gm_require or employee_create_submissions is missing (20270203150000 not applied)';
  END IF;
END $pre_hrcsc$;

-- admin-tier-ok: hr_employee_create_submission_claimed — the caller is gated by _gm_require('section:human-resources') (an active admin-tier HR editor); the body tests no role.
-- active-gate-ok: hr_employee_create_submission_claimed — the caller gate is _gm_require('section:human-resources') (active + admin tier); the body tests no role.
CREATE OR REPLACE FUNCTION public.hr_employee_create_submission_claimed(p_submission_id uuid)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $fn$
BEGIN
  PERFORM public._gm_require('section:human-resources', NULL, NULL);
  IF p_submission_id IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (SELECT 1 FROM public.employee_create_submissions s
                 WHERE s.submission_id = p_submission_id AND s.created_by = (SELECT auth.uid()));
END
$fn$;
COMMENT ON FUNCTION public.hr_employee_create_submission_claimed(uuid) IS
  'Has the caller already committed a create-employee under this submission key (#3486)? _gm_require(section:human-resources), then true only for a claim row in employee_create_submissions created by auth.uid(); NULL key or another editor''s key is false. Lets createEmployee skip its duplicate and closed-store pre-checks for a resent form so hr_create_employee_v3 can replay the committed create. Read-only.';
REVOKE ALL ON FUNCTION public.hr_employee_create_submission_claimed(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.hr_employee_create_submission_claimed(uuid) TO authenticated;

-- replay-ok: reads the catalog only (ACLs, pg_proc); no table rows are counted.
DO $post_hrcsc$
DECLARE
  v_problems text[] := ARRAY[]::text[];
BEGIN
  IF NOT has_function_privilege('authenticated', 'public.hr_employee_create_submission_claimed(uuid)', 'EXECUTE') THEN v_problems := v_problems || format('authenticated cannot execute hr_employee_create_submission_claimed'); END IF;
  IF has_function_privilege('anon', 'public.hr_employee_create_submission_claimed(uuid)', 'EXECUTE') OR has_function_privilege('public', 'public.hr_employee_create_submission_claimed(uuid)', 'EXECUTE') THEN
    v_problems := v_problems || format('anon / PUBLIC can execute hr_employee_create_submission_claimed');
  END IF;
  IF has_function_privilege('service_role', 'public.hr_employee_create_submission_claimed(uuid)', 'EXECUTE') THEN
    v_problems := v_problems || format('service_role can execute hr_employee_create_submission_claimed');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.hr_employee_create_submission_claimed(uuid)'::regprocedure
                   AND p.prosecdef AND p.provolatile = 's' AND p.proconfig @> ARRAY['search_path=""']) THEN
    v_problems := v_problems || format('hr_employee_create_submission_claimed is not SECURITY DEFINER STABLE with search_path pinned to empty');
  END IF;
  IF array_length(v_problems, 1) IS NOT NULL THEN
    RAISE EXCEPTION E'hr_employee_create_submission_claimed: % postcondition(s) not met:\n  - %', array_length(v_problems, 1), array_to_string(v_problems, E'\n  - ');
  END IF;
END $post_hrcsc$;
