-- ================================================================
-- DTR Confirmation Audit Log
--
-- Records every confirm/unconfirm transition on dtr_entries so we
-- can answer "who confirmed (or unconfirmed) this DTR cell, and
-- when?" beyond the single-snapshot `confirmed_by` / `confirmed_at`
-- columns (which only retain the LATEST state).
--
-- Triggered AFTER UPDATE on dtr_entries when `confirmed_at` flips
-- between NULL and non-NULL. Captures all four caller paths in
-- `lib/dtr-actions.ts` automatically (confirmDtrEntries,
-- unconfirmDtrEntries, confirmDtrEntry, unconfirmDtrEntry) plus
-- any system-side resets (e.g. soundoff arrival re-opening a cell
-- via upsert_dtr_from_soundoff).
--
-- Actor:
--   - For confirms, NEW.confirmed_by is the actor (set by app code).
--   - For unconfirms NEW.confirmed_by is NULL by definition, so we
--     use auth.uid() to capture the user issuing the unconfirm.
--     System resets via SECURITY DEFINER triggers may yield a NULL
--     actor — that's expected and meaningful (= "system reset").
-- ================================================================

CREATE TABLE IF NOT EXISTS public.dtr_confirmation_audit (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dtr_entry_id    uuid NOT NULL REFERENCES public.dtr_entries(id) ON DELETE CASCADE,

  -- denormalized for reporting (so audit rows survive even before
  -- the FK or detachment is read; matches the soundoff_audit shape).
  detachment_id   uuid,
  work_date       date NOT NULL,

  action          text NOT NULL CHECK (action IN ('confirmed', 'unconfirmed')),
  actor_id        uuid,
  audited_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_dtr_confirmation_audit_entry
  ON public.dtr_confirmation_audit(dtr_entry_id, audited_at DESC);

CREATE INDEX IF NOT EXISTS idx_dtr_confirmation_audit_detachment_date
  ON public.dtr_confirmation_audit(detachment_id, work_date);

CREATE OR REPLACE FUNCTION public.snapshot_dtr_confirmation() RETURNS trigger AS $$
BEGIN
  IF OLD.confirmed_at IS NULL AND NEW.confirmed_at IS NOT NULL THEN
    INSERT INTO public.dtr_confirmation_audit (
      dtr_entry_id, detachment_id, work_date, action, actor_id
    ) VALUES (
      NEW.id, NEW.detachment_id, NEW.work_date, 'confirmed', NEW.confirmed_by
    );
  ELSIF OLD.confirmed_at IS NOT NULL AND NEW.confirmed_at IS NULL THEN
    INSERT INTO public.dtr_confirmation_audit (
      dtr_entry_id, detachment_id, work_date, action, actor_id
    ) VALUES (
      NEW.id, NEW.detachment_id, NEW.work_date, 'unconfirmed', auth.uid()
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS trg_snapshot_dtr_confirmation ON public.dtr_entries;
CREATE TRIGGER trg_snapshot_dtr_confirmation
  AFTER UPDATE OF confirmed_at ON public.dtr_entries
  FOR EACH ROW
  WHEN (OLD.confirmed_at IS DISTINCT FROM NEW.confirmed_at)
  EXECUTE FUNCTION public.snapshot_dtr_confirmation();

-- RLS: routes already gate by role at the request level. Allow any
-- authenticated user to read; nothing writes outside the trigger.
ALTER TABLE public.dtr_confirmation_audit ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "dtr_confirmation_audit: authenticated read" ON public.dtr_confirmation_audit;
CREATE POLICY "dtr_confirmation_audit: authenticated read"
  ON public.dtr_confirmation_audit FOR SELECT TO authenticated
  USING (true);
