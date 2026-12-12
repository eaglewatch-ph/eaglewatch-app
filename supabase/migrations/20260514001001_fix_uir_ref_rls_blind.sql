-- generate_uir_ref() runs as the inserting guard, and guard_uirs has
-- a per-user "read scoped" RLS policy — so the trigger's MAX(seq) SELECT
-- only saw the caller's own UIRs. With one UIR already on a given day
-- (filed by Guard A), Guard B's trigger saw zero rows, picked seq 0001,
-- and hit the unique constraint on uir_ref. SG Diaz hit this even after
-- the earlier race-condition fix because the issue is RLS, not racing.
--
-- Switch the trigger to SECURITY DEFINER so the SELECT reads the full
-- table; the advisory lock + MAX-based seq + bump loop remain.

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
