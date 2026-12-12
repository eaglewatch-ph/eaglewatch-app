-- 20260520_030100_idof_entries_updated_at.sql
-- Add updated_at + BEFORE UPDATE touch trigger to idof_entries so the DAR
-- page can detect mid-draft IDOF changes via max(updated_at) polling.
-- Mirrors the touch-trigger pattern from PR #24's Group 1 followup
-- (detachment_posts / dar_relief_coverage / dar_handover_notes).

ALTER TABLE public.idof_entries
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

CREATE OR REPLACE FUNCTION public.idof_entries_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER idof_entries_touch_updated_at_trg
  BEFORE UPDATE ON public.idof_entries
  FOR EACH ROW EXECUTE FUNCTION public.idof_entries_touch_updated_at();
