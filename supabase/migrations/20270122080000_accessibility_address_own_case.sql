-- 20270122080000_accessibility_address_own_case.sql
--
-- F6 PR 2 (Task 10): the guard's own notice. accessibility_address_own_case(p_user_id, p_employee_id) returns the OPEN address case of the employee whose
-- Accessibility form is shown, plus the address on file now, in ONE statement that also proves the login holds that employee (user_id, or an entry of
-- linked_user_ids: the same rule the submit RPC applies). A login that was moved to another employee, or that is only an alias of a different one, gets no row,
-- never the former guard's case or address. It selects no note column: the supervisor's private note is HR's only.
-- (Plan Rev 4 F4: the employee is the one the page and the action already resolved, so the notice and the locked form follow the form that is shown.)
--
-- ORDER. NOT apply-after-deploy: the guard form calls it from its first request, so it must be live before PR 2's code (owner click before the merge ask).
--
-- VERIFY AFTER APPLYING (read-only):
--   select proname, prosecdef, proconfig, proacl from pg_proc where proname = 'accessibility_address_own_case';
--       -- prosecdef false, proconfig {search_path=""}, proacl postgres + service_role only (no PUBLIC / anon / authenticated)
--   select has_function_privilege('authenticated', 'public.accessibility_address_own_case(uuid, uuid)', 'EXECUTE');   -- false
--
-- ROLLBACK (owner's go only): DROP FUNCTION public.accessibility_address_own_case(uuid, uuid);   Revert PR 2's guard form code first (it calls this function).

CREATE OR REPLACE FUNCTION public.accessibility_address_own_case(p_user_id uuid, p_employee_id uuid)
RETURNS TABLE (opened_at timestamptz, submitted_at timestamptz, flag_reason text, restore_outcome text, street text, barangay text, city text)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $fn$
  SELECT k.opened_at, c.submitted_at, c.flag_reason, k.restore_outcome, e.street, e.barangay, e.city
    FROM public.employees e
    JOIN public.accessibility_address_cases k ON k.employee_id = e.id AND k.status = 'open'
    JOIN public.accessibility_address_checks c ON c.report_id = k.check_id
   WHERE e.id = p_employee_id
     AND p_user_id IS NOT NULL
     AND (e.user_id = p_user_id OR p_user_id = ANY (COALESCE(e.linked_user_ids, '{}'::uuid[])))
$fn$;

COMMENT ON FUNCTION public.accessibility_address_own_case(uuid, uuid) IS
  'F6: the guard''s own open address case and the address on file, for the employee whose form is shown, only when the login holds that employee. Never returns the private note. SECURITY INVOKER, service role only.';

REVOKE ALL ON FUNCTION public.accessibility_address_own_case(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accessibility_address_own_case(uuid, uuid) TO service_role;
