-- pipeline: apply-after-deploy
-- Drops the three-argument accessibility_address_supervisor_list (20270120120200) once the code that calls the six-argument one (20270124120200) is live: the code
-- deployed before it still calls the three-argument form, so this runs only AFTER the deploy. Safe to replay: a database without it is left alone.
DO $drop$
BEGIN
  DROP FUNCTION IF EXISTS public.accessibility_address_supervisor_list(uuid, text, uuid);
END
$drop$;
