-- pipeline: apply-after-deploy
-- Drops the 3-argument accessibility_old_site_differences_list (20270218100000) once the code that calls the 4-argument one (20270219100000) is live: the code deployed before it still calls the
-- 3-argument one, so this runs only AFTER the deploy. Safe to replay: a database without it is left alone.
DO $drop$
BEGIN
  DROP FUNCTION IF EXISTS public.accessibility_old_site_differences_list(uuid, integer, integer);
END
$drop$;
