-- ================================================================
-- Sound-off Edit Reason + Forensic Audit History
--
-- 1. Add `edit_reason_code` + `edit_reason_detail` to guard_soundoffs so
--    SA edits made through the new DMC cell card capture *why* the SA
--    changed the guard's submission.
--
-- 2. Add `guard_soundoff_audit` table that snapshots the prior row state
--    on every meaningful UPDATE to guard_soundoffs. Foundation for the
--    "Originally submitted X → edited to Y" diff display in the DMC card,
--    plus RA 10173 compliance: we can answer "what did the guard
--    ORIGINALLY submit before SA touched it?"
--
-- The trigger fires on BEFORE UPDATE so application code can't bypass it
-- — every code path that writes to guard_soundoffs lays down audit rows
-- automatically.
-- ================================================================

ALTER TABLE public.guard_soundoffs
  ADD COLUMN IF NOT EXISTS edit_reason_code   text,
  ADD COLUMN IF NOT EXISTS edit_reason_detail text;

CREATE TABLE IF NOT EXISTS public.guard_soundoff_audit (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  soundoff_id     uuid NOT NULL REFERENCES public.guard_soundoffs(id) ON DELETE CASCADE,
  audited_at      timestamptz NOT NULL DEFAULT now(),

  -- snapshot of the row PRIOR to the update that triggered this audit
  type            text,
  shift           text,
  detachment_id   uuid,
  hours_rendered  numeric,
  edit_reason_code   text,
  edit_reason_detail text,
  last_edited_by  uuid,
  updated_at      timestamptz
);

CREATE INDEX IF NOT EXISTS idx_guard_soundoff_audit_soundoff_id
  ON public.guard_soundoff_audit(soundoff_id, audited_at DESC);

CREATE OR REPLACE FUNCTION public.snapshot_guard_soundoff_pre_update() RETURNS trigger AS $$
BEGIN
  -- Only snapshot when meaningful editable fields actually changed; ignore
  -- bookkeeping-only updates (e.g. setting updated_at without a value change).
  IF OLD.type IS DISTINCT FROM NEW.type
     OR OLD.shift IS DISTINCT FROM NEW.shift
     OR OLD.detachment_id IS DISTINCT FROM NEW.detachment_id
     OR OLD.hours_rendered IS DISTINCT FROM NEW.hours_rendered
  THEN
    INSERT INTO public.guard_soundoff_audit (
      soundoff_id, type, shift, detachment_id, hours_rendered,
      edit_reason_code, edit_reason_detail, last_edited_by, updated_at
    ) VALUES (
      OLD.id, OLD.type, OLD.shift, OLD.detachment_id, OLD.hours_rendered,
      OLD.edit_reason_code, OLD.edit_reason_detail, OLD.last_edited_by, OLD.updated_at
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS trg_snapshot_guard_soundoff_pre_update ON public.guard_soundoffs;
CREATE TRIGGER trg_snapshot_guard_soundoff_pre_update
  BEFORE UPDATE ON public.guard_soundoffs
  FOR EACH ROW EXECUTE FUNCTION public.snapshot_guard_soundoff_pre_update();

-- RLS: staff portal already gates access by role at the route level. Allow
-- authenticated users to SELECT; nothing writes outside the trigger.
ALTER TABLE public.guard_soundoff_audit ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "guard_soundoff_audit: authenticated read" ON public.guard_soundoff_audit;
CREATE POLICY "guard_soundoff_audit: authenticated read"
  ON public.guard_soundoff_audit FOR SELECT TO authenticated
  USING (true);
