-- 20260520_021200_group_1_followups.sql
-- Consolidated remediation from Group 1 code review.
-- 1. Data-driven upsert_dtr_from_dar trigger (closes RTB-status bug).
-- 2. REVOKE blanket INSERT/UPDATE/DELETE grants on 5 tables (RLS-only writes).
-- 3. Rename detachment_posts_select_scoped -> _select_authenticated.
-- 4. Add updated_at + per-table touch triggers to 3 edit-able tables.
-- 5. COMMENT ON TABLE for 7 new Plan B tables.

-- ============================================================
-- 1. Trigger rewrite: data-driven via dar_status_codes
-- ============================================================
-- Looks up counts_as_present from dar_status_codes at runtime instead of
-- a hardcoded IN list. Closes the RTB-status bug (RTB has
-- counts_as_present=false but was missing from the old list, so it would
-- silently fall through to the present-with-times branch). Forward-
-- compatible: any new status_code added via INSERT into dar_status_codes
-- is automatically classified by its flag.
--
-- The existing AFTER INSERT OR UPDATE trigger registration
-- (upsert_dtr_from_dar_trg ON public.dar_entries) already references
-- this function by name; CREATE OR REPLACE swaps the body in place
-- without needing DROP/CREATE TRIGGER.
CREATE OR REPLACE FUNCTION public.upsert_dtr_from_dar()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_counts_as_present boolean;
  v_prescribed        numeric;
  v_hours             numeric;
BEGIN
  -- Skip drafts.
  IF NEW.draft_or_submitted = 'draft' THEN
    RETURN NEW;
  END IF;

  -- Skip rows with no guard (unmanned posts don't get dtr_entries rows).
  IF NEW.guard_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- Data-driven status branching: look up counts_as_present from dar_status_codes
  -- so new status codes added later are automatically classified.
  SELECT counts_as_present INTO v_counts_as_present
  FROM public.dar_status_codes
  WHERE code = NEW.status_code;

  -- Unknown status (FK should prevent this, but defensive).
  IF v_counts_as_present IS NULL THEN
    RETURN NEW;
  END IF;

  -- Leave branch: any status that doesn't count as present.
  -- 'day_off' also has counts_as_present=false; the CASE picks the right dtr_entries.status.
  -- store_id is intentionally NOT written -- DAR is detachment-scoped, and on UPDATE
  -- Postgres preserves whatever store_id a prior soundoff-sourced row had.
  IF NOT v_counts_as_present THEN
    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, status, hours_worked, source)
    VALUES
      (NEW.guard_id, NEW.detachment_id, NEW.work_date,
       CASE WHEN NEW.status_code = 'day_off' THEN 'day_off' ELSE 'leave' END,
       0, 'dar')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      status         = EXCLUDED.status,
      detachment_id  = EXCLUDED.detachment_id,
      time_in        = NULL,
      time_out       = NULL,
      hours_worked   = 0,
      hours_rendered = NULL,
      is_extension   = false,
      is_undertime   = false,
      source         = 'dar',
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();
    RETURN NEW;
  END IF;

  -- counts_as_present branch (present / AUGMENT / BORROWED).
  -- With time_in + time_out -> compute hours.
  IF NEW.time_in IS NOT NULL AND NEW.time_out IS NOT NULL THEN
    v_hours := ROUND(EXTRACT(EPOCH FROM (NEW.time_out - NEW.time_in)) / 3600.0, 2);
    v_prescribed := public.prescribed_hours_for_shift(NEW.detachment_id, NEW.work_date, NEW.shift);

    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, time_in, time_out, status, shift,
       hours_worked, hours_rendered, is_extension, is_undertime, source)
    VALUES
      (NEW.guard_id, NEW.detachment_id, NEW.work_date, NEW.time_in, NEW.time_out,
       'present', NEW.shift, v_hours, v_hours,
       (v_prescribed IS NOT NULL AND v_hours > v_prescribed),
       (v_prescribed IS NOT NULL AND v_hours < v_prescribed),
       'dar')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in        = EXCLUDED.time_in,
      time_out       = EXCLUDED.time_out,
      status         = 'present',
      detachment_id  = EXCLUDED.detachment_id,
      shift          = EXCLUDED.shift,
      hours_worked   = EXCLUDED.hours_worked,
      hours_rendered = EXCLUDED.hours_rendered,
      is_extension   = EXCLUDED.is_extension,
      is_undertime   = EXCLUDED.is_undertime,
      source         = 'dar',
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();
    RETURN NEW;
  END IF;

  -- Time_in only (mid-shift submit): set time_in but leave hours null.
  IF NEW.time_in IS NOT NULL THEN
    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, time_in, status, shift, source)
    VALUES
      (NEW.guard_id, NEW.detachment_id, NEW.work_date, NEW.time_in,
       'present', NEW.shift, 'dar')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in       = EXCLUDED.time_in,
      detachment_id = EXCLUDED.detachment_id,
      shift         = EXCLUDED.shift,
      source        = 'dar',
      confirmed_by  = NULL,
      confirmed_at  = NULL,
      updated_at    = now();
  END IF;

  RETURN NEW;
END;
$$;

-- ============================================================
-- 2. REVOKE blanket grants (RLS-only writes)
-- ============================================================
-- Aligns with the newer baseline (20260518100000_guard_requests_tables.sql):
-- "GRANT SELECT only; rely on RLS for writes." RLS write policies already
-- gate INSERT/UPDATE/DELETE on these tables to admins. admin_notifications
-- and detachment_roster_snapshots are already correct.
REVOKE INSERT, UPDATE, DELETE ON public.detachment_posts    FROM authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.dar_status_codes    FROM authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.dar_entries         FROM authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.dar_relief_coverage FROM authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.dar_handover_notes  FROM authenticated;

-- ============================================================
-- 3. Rename misleading policy
-- ============================================================
-- detachment_posts_select_scoped has USING (true) -- any authenticated user.
-- Real supervisor-scoped policy lands in Group 10 / Task 39. Rename now
-- so the policy name matches behavior in the meantime.
ALTER POLICY detachment_posts_select_scoped
  ON public.detachment_posts
  RENAME TO detachment_posts_select_authenticated;

-- ============================================================
-- 4. updated_at + per-table touch triggers (3 edit-able tables)
-- ============================================================
-- Admins amend post names, supervisors correct handover notes, admins fix
-- relief-coverage entries -- but the tables only had created_at. Add
-- updated_at with a per-table BEFORE UPDATE touch trigger. Follows the
-- one-function-per-table convention (see dar_entries_touch_updated_at).
ALTER TABLE public.dar_relief_coverage ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE public.dar_handover_notes  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE public.detachment_posts    ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

CREATE OR REPLACE FUNCTION public.dar_relief_coverage_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER dar_relief_coverage_touch_updated_at_trg
  BEFORE UPDATE ON public.dar_relief_coverage
  FOR EACH ROW EXECUTE FUNCTION public.dar_relief_coverage_touch_updated_at();

CREATE OR REPLACE FUNCTION public.dar_handover_notes_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER dar_handover_notes_touch_updated_at_trg
  BEFORE UPDATE ON public.dar_handover_notes
  FOR EACH ROW EXECUTE FUNCTION public.dar_handover_notes_touch_updated_at();

CREATE OR REPLACE FUNCTION public.detachment_posts_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER detachment_posts_touch_updated_at_trg
  BEFORE UPDATE ON public.detachment_posts
  FOR EACH ROW EXECUTE FUNCTION public.detachment_posts_touch_updated_at();

-- ============================================================
-- 5. COMMENT ON TABLE for 7 new Plan B tables
-- ============================================================
COMMENT ON TABLE public.detachment_posts IS
  'Named physical posts per detachment (e.g., Inoza Tower P1-P9). Distinct from idof_entries (authorized headcount).';
COMMENT ON TABLE public.dar_status_codes IS
  'Reference table of DAR cell status codes. Drives label, color, and present/MD-BDO counting.';
COMMENT ON TABLE public.dar_entries IS
  'Daily Attendance Report rows: one per (detachment, work_date, post, shift). Submit propagates to dtr_entries via upsert_dtr_from_dar trigger.';
COMMENT ON TABLE public.dar_relief_coverage IS
  'Per-DAR-entry relief-coverage events. relief_lateness_minutes is GENERATED from arrived vs expected.';
COMMENT ON TABLE public.dar_handover_notes IS
  'Free-text supervisor-to-supervisor handover notes, one per (detachment, work_date, shift).';
COMMENT ON TABLE public.admin_notifications IS
  'Pool-broadcast notifications to the admin user pool (no recipient_id). Distinct from per-user notifications.';
COMMENT ON TABLE public.detachment_roster_snapshots IS
  'Nightly snapshot of (regular_count, reliever_count, equitable_n) per (detachment, date). Drives equitable-day-off violations.';
