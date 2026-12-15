-- pipeline: apply-after-deploy
-- Drops the contact-only accessibility_contact_differs_list (20270217100200) once the code that calls accessibility_old_site_differences_list (20270218100000) is live: the code
-- deployed before it still calls the old one, so this runs only AFTER the deploy. Safe to replay: a database without it is left alone.
DO $drop$
BEGIN
  DROP FUNCTION IF EXISTS public.accessibility_contact_differs_list(uuid, integer, integer);
END
$drop$;
