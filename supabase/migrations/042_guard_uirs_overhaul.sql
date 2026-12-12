-- -------------------------------------------------------
-- 042: Guard UIR overhaul
--   - Status model: pending / for_revision / rejected / approved
--   - Revision tracking columns
--   - Human-readable uir_ref with auto-gen trigger
--   - Guard resubmit RLS policy
-- -------------------------------------------------------

-- A. Update review_status CHECK constraint
-- First migrate any existing 'reviewed' rows to 'pending' (safest rollback)
ALTER TABLE public.guard_uirs DROP CONSTRAINT IF EXISTS guard_uirs_review_status_check;
UPDATE public.guard_uirs SET review_status = 'pending' WHERE review_status = 'reviewed';
ALTER TABLE public.guard_uirs
  ADD CONSTRAINT guard_uirs_review_status_check
  CHECK (review_status IN ('pending','for_revision','rejected','approved'));

-- B. New revision + rejection tracking columns
ALTER TABLE public.guard_uirs
  ADD COLUMN IF NOT EXISTS revision_count   int         NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS revised_at       timestamptz,
  ADD COLUMN IF NOT EXISTS rejected_by      uuid        REFERENCES auth.users(id),
  ADD COLUMN IF NOT EXISTS rejected_at      timestamptz,
  ADD COLUMN IF NOT EXISTS rejection_reason text;

-- C. Human-readable UIR ref: UIR-YYYYMMDD-NNNN
ALTER TABLE public.guard_uirs
  ADD COLUMN IF NOT EXISTS uir_ref text UNIQUE;

-- Function to generate uir_ref: UIR-YYYYMMDD-<zero-padded seq>
-- Mirrors the pattern used for sa_critical_incidents.incident_ref
DROP FUNCTION IF EXISTS public.generate_uir_ref() CASCADE;
CREATE OR REPLACE FUNCTION public.generate_uir_ref()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  date_str  text;
  seq_num   int;
  ref_val   text;
BEGIN
  date_str := to_char(NEW.incident_date AT TIME ZONE 'Asia/Manila', 'YYYYMMDD');
  SELECT COUNT(*) + 1
    INTO seq_num
    FROM public.guard_uirs
   WHERE (incident_date AT TIME ZONE 'Asia/Manila')::date
         = (NEW.incident_date AT TIME ZONE 'Asia/Manila')::date;
  ref_val := 'UIR-' || date_str || '-' || lpad(seq_num::text, 4, '0');
  -- Uniqueness fallback: append random suffix if collision
  WHILE EXISTS (SELECT 1 FROM public.guard_uirs WHERE uir_ref = ref_val) LOOP
    ref_val := 'UIR-' || date_str || '-' || lpad(seq_num::text, 4, '0') || '-' || substr(md5(random()::text), 1, 4);
  END LOOP;
  NEW.uir_ref := ref_val;
  RETURN NEW;
END;
$$;

-- Attach trigger (fires BEFORE INSERT so uir_ref is set before the row lands)
DROP TRIGGER IF EXISTS trg_set_uir_ref ON public.guard_uirs;
CREATE TRIGGER trg_set_uir_ref
  BEFORE INSERT ON public.guard_uirs
  FOR EACH ROW
  WHEN (NEW.uir_ref IS NULL)
  EXECUTE FUNCTION public.generate_uir_ref();

-- Guards intentionally cannot update 'pending' rows after submission (locked until SA review).
-- Only 'for_revision' rows are editable by guards (via the resubmit policy below).

-- D. Guard resubmit RLS policy
-- Guards may only UPDATE rows they own AND that are currently 'for_revision'.
-- The WITH CHECK ensures the status flips back to 'pending' (not any arbitrary value).
DROP POLICY IF EXISTS "guard_uirs: guard resubmit" ON public.guard_uirs;
CREATE POLICY "guard_uirs: guard resubmit"
  ON public.guard_uirs FOR UPDATE TO authenticated
  USING (
    submitted_by = auth.uid()
    AND review_status = 'for_revision'
  )
  WITH CHECK (
    submitted_by = auth.uid()
    AND review_status = 'pending'
  );
