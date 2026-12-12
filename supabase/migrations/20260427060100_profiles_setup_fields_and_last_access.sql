-- Six profile fields collected during the first-login "profile setup" form
-- for users whose Gmail does not match any employees row. Plus two clocks
-- the middleware reads to gate access to the dashboard.
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS guard_code_input          text,
  ADD COLUMN IF NOT EXISTS first_name                text,
  ADD COLUMN IF NOT EXISTS middle_name               text,
  ADD COLUMN IF NOT EXISTS last_name                 text,
  ADD COLUMN IF NOT EXISTS suffix                    text,
  ADD COLUMN IF NOT EXISTS contact_number            text,
  ADD COLUMN IF NOT EXISTS profile_form_submitted_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_accessibility_at     timestamptz;

CREATE OR REPLACE FUNCTION public.bump_last_accessibility()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE public.profiles
     SET last_accessibility_at = NEW.submitted_at
   WHERE id = NEW.submitted_by;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_bump_last_accessibility ON public.accessibility_reports;
CREATE TRIGGER trg_bump_last_accessibility
  AFTER INSERT ON public.accessibility_reports
  FOR EACH ROW EXECUTE FUNCTION public.bump_last_accessibility();
