-- generate_uir_ref() must count every report of the day, not only the filing guard's own (#723).
--
-- 20260514001001 made it SECURITY DEFINER because guard_uirs is row-scoped: run as the inserting guard, its MAX(seq) reads only
-- that guard's reports, so a second guard's first report of a day picks a uir_ref already taken and hits guard_uirs_uir_ref_key.
-- 20260514005000 then replaced the function without SECURITY DEFINER / search_path, so a database rebuilt from the migrations
-- lost both. Production already is exactly what follows (checked read-only), so this is a no-op there.
--
-- The body is 20260514005000's, byte for byte. A trigger function: the trigger runs it whatever the EXECUTE grants say, and
-- its wiring (trg_set_uir_ref) is untouched.

CREATE OR REPLACE FUNCTION public.generate_uir_ref()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  date_str text;
  seq_num int;
  ref_val text;
  attempts int := 0;
BEGIN
  date_str := to_char(NEW.incident_date AT TIME ZONE 'Asia/Manila', 'YYYYMMDD');

  PERFORM pg_advisory_xact_lock(hashtext('guard_uirs_seq_' || date_str));

  SELECT COALESCE(MAX(
    CASE WHEN uir_ref ~ ('^UIR-' || date_str || '-[0-9]+$')
         THEN substring(uir_ref FROM '[0-9]+$')::int
         ELSE 0
    END
  ), 0) + 1
  INTO seq_num
  FROM public.guard_uirs
  WHERE (incident_date AT TIME ZONE 'Asia/Manila')::date
        = (NEW.incident_date AT TIME ZONE 'Asia/Manila')::date;

  ref_val := 'UIR-' || date_str || '-' || lpad(seq_num::text, 4, '0');

  WHILE EXISTS (SELECT 1 FROM public.guard_uirs WHERE uir_ref = ref_val) AND attempts < 100 LOOP
    seq_num := seq_num + 1;
    ref_val := 'UIR-' || date_str || '-' || lpad(seq_num::text, 4, '0');
    attempts := attempts + 1;
  END LOOP;

  NEW.uir_ref := ref_val;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.generate_uir_ref() FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.generate_uir_ref() TO service_role;
