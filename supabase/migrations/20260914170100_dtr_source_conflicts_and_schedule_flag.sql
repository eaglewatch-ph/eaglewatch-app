-- Two detection substrates the DAR has been missing. Spec §5.5 and §5.9.
-- Columns and the store only; 20260914170200 rewrites the two propagation
-- functions that fill them.
--
-- §5.9 — a prefilled schedule can become payroll with nothing marking it.
--   build-roster.ts stamps `time_prefilled` on a roster cell whose time came
--   from the site's duty window rather than from a person, and the admin matrix
--   greys it. But the flag lives only in the browser: DarRowInput has no such
--   field, so it dies at the server boundary on BOTH write paths, and the
--   supervisor's own card never rendered it at all. A DAR filed without
--   touching a single time field therefore produces dtr_entries rows holding
--   exactly the prescribed hours, indistinguishable from an observation. Proven
--   again on prod on 2026-09-14: a smoke that touched only the guard picker
--   still wrote time_in 07:00 / time_out 19:00 on every row.
--   The flag is DERIVED SERVER-SIDE (see submit-core.ts) rather than trusted
--   from the client, so it cannot be forged and it also catches a supervisor
--   who typed the schedule by hand.
--
-- §5.5 — the DAR and sound-offs overwrite each other with no record.
--   dar_apply_entry_to_dtr does a bare ON CONFLICT DO UPDATE that inspects
--   neither the existing `source` nor `manually_edited_at`, so a DAR silently
--   replaces a guard's device evidence AND an admin's deliberate manual
--   correction, stamping source='dar' over both. apply_soundoff_to_dtr reverses
--   it later. In every direction the values that were there are simply gone —
--   which is also why PR2's orphan cleanup could not tell a row the DAR created
--   from one it had overwritten. This table keeps them.

-- ── §5.9 columns ────────────────────────────────────────────────────────────
ALTER TABLE public.dar_entries
  ADD COLUMN IF NOT EXISTS time_from_schedule boolean NOT NULL DEFAULT false;

ALTER TABLE public.dtr_entries
  ADD COLUMN IF NOT EXISTS time_from_schedule boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.dar_entries.time_from_schedule IS
  'True when this row''s time_in/time_out equal the post''s prescribed window '
  'for the shift — i.e. the schedule, not an observation. Derived server-side '
  'at every write, never taken from the client.';
COMMENT ON COLUMN public.dtr_entries.time_from_schedule IS
  'Carried from dar_entries.time_from_schedule by dar_apply_entry_to_dtr. '
  'Always false on a sound-off row, which is device evidence.';

-- ── §5.5 marker on the cell itself, for filtering without a join ────────────
ALTER TABLE public.dtr_entries
  ADD COLUMN IF NOT EXISTS source_conflict_at timestamptz;

COMMENT ON COLUMN public.dtr_entries.source_conflict_at IS
  'Last time a write from one source landed on a cell another source owned. '
  'Details — including the values that were overwritten — in dtr_source_conflicts.';

-- ── §5.5 the store ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.dtr_source_conflicts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  work_date date NOT NULL,
  detachment_id uuid REFERENCES public.detachments(id) ON DELETE SET NULL,

  from_source text NOT NULL,
  to_source   text NOT NULL,
  -- 'overwritten' — the incoming write won and the prior values below are the
  --                 only remaining copy.
  -- 'kept_prior'  — the incoming write was refused because the cell carried a
  --                 manual correction; the DTR row is unchanged and the `new_*`
  --                 columns record what the DAR wanted it to be.
  resolution text NOT NULL CHECK (resolution IN ('overwritten', 'kept_prior')),
  was_manually_edited boolean NOT NULL DEFAULT false,

  prior_time_in timestamptz,
  prior_time_out timestamptz,
  prior_hours_worked numeric,
  prior_status text,
  prior_updated_at timestamptz,

  new_time_in timestamptz,
  new_time_out timestamptz,
  new_hours_worked numeric,
  new_status text,

  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_dtr_source_conflicts_guard_date
  ON public.dtr_source_conflicts (guard_id, work_date);
CREATE INDEX IF NOT EXISTS idx_dtr_source_conflicts_det_date
  ON public.dtr_source_conflicts (detachment_id, work_date);
CREATE INDEX IF NOT EXISTS idx_dtr_source_conflicts_created
  ON public.dtr_source_conflicts (created_at DESC);
-- The rows an admin has to act on: a refused write is a live disagreement
-- between a supervisor and whoever corrected the cell.
CREATE INDEX IF NOT EXISTS idx_dtr_source_conflicts_kept_prior
  ON public.dtr_source_conflicts (created_at DESC)
  WHERE resolution = 'kept_prior';

ALTER TABLE public.dtr_source_conflicts ENABLE ROW LEVEL SECURITY;

-- Read-only for admins, mirroring dar_escalations_admin_all's shape but
-- narrowed to SELECT: every row here is written by a SECURITY DEFINER trigger,
-- so nothing legitimate inserts through PostgREST and an INSERT policy would
-- only be a way to forge an audit record.
DROP POLICY IF EXISTS dtr_source_conflicts_admin_read ON public.dtr_source_conflicts;
CREATE POLICY dtr_source_conflicts_admin_read
  ON public.dtr_source_conflicts
  FOR SELECT
  TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = (SELECT auth.uid())
        AND profiles.roles @> ARRAY['admin'::text]
    )
  );

-- New relations are born closed since 2026-09-07. SELECT only for
-- authenticated (the one policy above admits them); no anon.
GRANT SELECT ON public.dtr_source_conflicts TO authenticated;
GRANT ALL ON public.dtr_source_conflicts TO service_role;

COMMENT ON TABLE public.dtr_source_conflicts IS
  'One row per DAR<->sound-off source flip on a dtr_entries cell, holding the '
  'values that were overwritten. Written only by dar_apply_entry_to_dtr and '
  'apply_soundoff_to_dtr (both SECURITY DEFINER); read-only for admins.';

-- ── The recorder ────────────────────────────────────────────────────────────
-- Takes the prior dtr_entries row as a composite, the way
-- dar_apply_entry_to_dtr(d dar_entries) already does, so a caller cannot
-- mismatch the columns.
CREATE OR REPLACE FUNCTION public.dtr_record_source_conflict(
  p_prior public.dtr_entries,
  p_to_source text,
  p_resolution text,
  p_new_time_in timestamptz,
  p_new_time_out timestamptz,
  p_new_hours numeric,
  p_new_status text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $$
BEGIN
  INSERT INTO public.dtr_source_conflicts (
    guard_id, work_date, detachment_id,
    from_source, to_source, resolution, was_manually_edited,
    prior_time_in, prior_time_out, prior_hours_worked, prior_status, prior_updated_at,
    new_time_in, new_time_out, new_hours_worked, new_status
  ) VALUES (
    p_prior.guard_id, p_prior.work_date, p_prior.detachment_id,
    p_prior.source, p_to_source, p_resolution, p_prior.manually_edited_at IS NOT NULL,
    p_prior.time_in, p_prior.time_out, p_prior.hours_worked, p_prior.status, p_prior.updated_at,
    p_new_time_in, p_new_time_out, p_new_hours, p_new_status
  );

  -- Mark the cell. Only source_conflict_at is touched, which is deliberately
  -- NOT in trg_dtr_recompute_flags' UPDATE OF column list, so this cannot
  -- re-enter the flag recomputation.
  UPDATE public.dtr_entries
     SET source_conflict_at = now()
   WHERE guard_id = p_prior.guard_id
     AND work_date = p_prior.work_date;
END;
$$;

REVOKE ALL ON FUNCTION public.dtr_record_source_conflict(
  public.dtr_entries, text, text, timestamptz, timestamptz, numeric, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.dtr_record_source_conflict(
  public.dtr_entries, text, text, timestamptz, timestamptz, numeric, text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.dtr_record_source_conflict(
  public.dtr_entries, text, text, timestamptz, timestamptz, numeric, text)
  FROM PUBLIC, anon, authenticated;
