-- The report number (guard_uirs.uir_ref): generated across every report of the day (#723), and always set by the server for
-- signed-in sessions.
--
-- generate_uir_ref(): 20260514001001 made it SECURITY DEFINER because guard_uirs is row-scoped: run as the inserting guard, its
-- MAX(seq) reads only that guard's reports, so a second guard's first report of a day picks a uir_ref already taken and hits
-- guard_uirs_uir_ref_key. 20260514005000 then replaced the function without SECURITY DEFINER / search_path, so a database
-- rebuilt from the migrations lost both. The body is 20260514005000's except that the trailing number it reads has at most
-- 6 digits (a longer one counts as 0).
--
-- trg_set_uir_ref (BEFORE INSERT) used to run only when uir_ref was NULL. It now also runs for a signed-in ('authenticated')
-- or anonymous ('anon') caller, so the generated number replaces any sent one. The role test sits in WHEN, which is evaluated
-- as the calling role; inside the SECURITY DEFINER body current_user is the function owner.
--
-- trg_guard_uirs_uir_ref_keep (BEFORE UPDATE OF uir_ref, SECURITY INVOKER): the same callers cannot change it; the old value
-- is kept silently (a revision re-saves the row and must not error). Same pattern as guard_uirs_keep_filed_at
-- (20261122110100).
--
-- Trusted writers (service_role, migrations/crons, SECURITY DEFINER functions) keep the value they send, on both paths.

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

CREATE OR REPLACE FUNCTION public.guard_uirs_keep_uir_ref()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    NEW.uir_ref := OLD.uir_ref;
  END IF;
  RETURN NEW;
END;
$$;

-- Trigger functions: the triggers run them whatever the EXECUTE grants say.
REVOKE EXECUTE ON FUNCTION public.generate_uir_ref() FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.generate_uir_ref() TO service_role;
REVOKE ALL ON FUNCTION public.guard_uirs_keep_uir_ref() FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_uirs_keep_uir_ref() TO service_role;

CREATE OR REPLACE TRIGGER trg_set_uir_ref
  BEFORE INSERT ON public.guard_uirs
  FOR EACH ROW
  WHEN (NEW.uir_ref IS NULL OR current_user IN ('authenticated', 'anon'))
  EXECUTE FUNCTION public.generate_uir_ref();

CREATE OR REPLACE TRIGGER trg_guard_uirs_uir_ref_keep
  BEFORE UPDATE OF uir_ref ON public.guard_uirs
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_uirs_keep_uir_ref();
