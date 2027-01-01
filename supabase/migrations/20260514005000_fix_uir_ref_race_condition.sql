-- Fix race / collision in generate_uir_ref().
--
-- Two bugs:
-- 1. Concurrent inserts both ran the EXISTS check before either committed,
--    so they both picked the same sequence number. A guard's submission hit
--    "duplicate key value violates unique constraint guard_uirs_uir_ref_key".
-- 2. COUNT(*) + 1 doesn't reflect the highest existing sequence — if any
--    UIR was deleted, the next generator could collide with a still-present
--    higher seq. Switching to MAX of the parsed sequence numbers.
--
-- Per-day pg_advisory_xact_lock serialises concurrent generators for the
-- same date; the lock auto-releases at end of transaction.

CREATE OR REPLACE FUNCTION public.generate_uir_ref()
RETURNS trigger LANGUAGE plpgsql AS $$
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
