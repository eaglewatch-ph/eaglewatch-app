-- Roll back the New Guard misclassification for guards who had already
-- linked their auth account. Their canonical pre-link status was 'on_duty'
-- (set by the original CSV migration in supabase/seed/roster_employees.sql).
-- Linking auth never modifies employees.status, so any linked guard sitting
-- on 'new_guard' is a regression: we restore them to 'on_duty'.
--
-- Scope is intentionally narrow: only guards who have linked an auth user
-- (user_id IS NOT NULL). Brand-new hires being added through the admin HR
-- form are not yet linked, so they are not touched.
UPDATE public.employees
   SET status = 'on_duty'
 WHERE status = 'new_guard'
   AND user_id IS NOT NULL;
