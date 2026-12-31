-- The report number (guard_uirs.uir_ref) past 9999 (#762).
--
-- generate_uir_ref() padded the day's next number with lpad(.., 4, '0'), and lpad CUTS a longer string to 4 characters. Once a
-- day held 9999 or more, a filing got a cut number, and the loop can reach only a few different cut ones. Once those were used up,
-- no more reports could be saved for that date: the number has a unique key. The padding is now at least 4 characters and never cuts.
--
-- Otherwise the function is 20270410100000's, with its SECURITY DEFINER, search_path and EXECUTE grants restated. The triggers
-- are unchanged and no stored number is rewritten.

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
    CASE WHEN uir_ref ~ ('^UIR-' || date_str || '-[0-9]{1,6}$')
         THEN substring(uir_ref FROM '[0-9]+$')::int
         ELSE 0
    END
  ), 0) + 1
  INTO seq_num
  FROM public.guard_uirs
  WHERE (incident_date AT TIME ZONE 'Asia/Manila')::date
        = (NEW.incident_date AT TIME ZONE 'Asia/Manila')::date;

  ref_val := 'UIR-' || date_str || '-' || lpad(seq_num::text, GREATEST(4, char_length(seq_num::text)), '0');

  WHILE EXISTS (SELECT 1 FROM public.guard_uirs WHERE uir_ref = ref_val) AND attempts < 100 LOOP
    seq_num := seq_num + 1;
    ref_val := 'UIR-' || date_str || '-' || lpad(seq_num::text, GREATEST(4, char_length(seq_num::text)), '0');
    attempts := attempts + 1;
  END LOOP;

  NEW.uir_ref := ref_val;
  RETURN NEW;
END;
$$;

-- A trigger function: the trigger runs it whatever the EXECUTE grants say.
REVOKE EXECUTE ON FUNCTION public.generate_uir_ref() FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.generate_uir_ref() TO service_role;
