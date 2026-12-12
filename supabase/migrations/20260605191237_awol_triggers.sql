-- 1) Denormalized notice-sequence on employees (drives the "(Nth)" pill label cheaply).
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS awol_notice_sequence smallint NOT NULL DEFAULT 0;

-- Mirror awol_cases.current_notice_sequence → employees.awol_notice_sequence (open case only).
CREATE OR REPLACE FUNCTION public.awol_sync_notice_sequence()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  UPDATE public.employees
     SET awol_notice_sequence = CASE WHEN NEW.closed_at IS NULL THEN NEW.current_notice_sequence ELSE 0 END
   WHERE id = NEW.employee_id;
  RETURN NEW;
END; $$;
REVOKE EXECUTE ON FUNCTION public.awol_sync_notice_sequence() FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS awol_sync_seq_trg ON public.awol_cases;
CREATE TRIGGER awol_sync_seq_trg
  AFTER INSERT OR UPDATE OF current_notice_sequence, closed_at ON public.awol_cases
  FOR EACH ROW EXECUTE FUNCTION public.awol_sync_notice_sequence();

-- 2) Auto off-ramp: when a guard with an OPEN case leaves the AWOL-pipeline status,
--    close the case. Fires regardless of which path wrote employees.status
--    (submitMovement, createAOLikeMovement, the materialize cron).
CREATE OR REPLACE FUNCTION public.awol_auto_offramp()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_case_id uuid;
  v_outcome text;
BEGIN
  -- Only act on real status changes.
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;

  -- Exclusion set: transitions INTO the AWOL pipeline must NOT close the case
  -- (otherwise confirming AWOL / advancing a notice self-closes it).
  IF NEW.status IN ('awol_unverified','awol_confirmed','awol_notice_sent','awol_permanent') THEN
    RETURN NEW;
  END IF;

  SELECT id INTO v_case_id FROM public.awol_cases
   WHERE employee_id = NEW.id AND closed_at IS NULL
   LIMIT 1;
  IF v_case_id IS NULL THEN RETURN NEW; END IF;

  v_outcome := CASE WHEN NEW.status IN ('on_duty','borrowed') THEN 'returned' ELSE 'cleared' END;

  UPDATE public.awol_cases
     SET closed_at = now(), outcome = v_outcome
   WHERE id = v_case_id;

  -- sequence mirror resets to 0 via the awol_sync_notice_sequence trigger on the case update.
  RETURN NEW;
END; $$;
REVOKE EXECUTE ON FUNCTION public.awol_auto_offramp() FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS awol_auto_offramp_trg ON public.employees;
CREATE TRIGGER awol_auto_offramp_trg
  AFTER UPDATE OF status ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public.awol_auto_offramp();
