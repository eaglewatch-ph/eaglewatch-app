-- Provenance ledger for the "undated exit" half of the backfill worklist.
--
-- 128 terminal employment episodes (all `xls_import`, from the April-2026 paper
-- import) carry an exit date but NO start date. Their tenure-at-exit is
-- therefore unknown, so the Experience page's exit-timing median has to withhold
-- them (see lib/experience/exit-timing.ts). HR can recover the start date from
-- the 201 file — this table records WHICH episodes were dated that way, so the
-- worklist can show a Dated tab and offer Undo.
--
-- Why a side table rather than flipping `source` (the trick the prior-stint half
-- uses to mark its rows):
--   * `source` has a CHECK allow-list, so a new value needs a migration anyway;
--   * 31 of these episodes carry the 2026-05-27 bulk-close PLACEHOLDER end_date,
--     and `is_undated_exit(end_date, source)` keys on source='xls_import'.
--     Flipping their source would make them stop looking like placeholders and
--     resurface as 31 real exits on a single fake day.
-- Keeping `source` untouched means none of the existing experience math changes.
CREATE TABLE public.exit_start_backfills (
  episode_id uuid PRIMARY KEY
    REFERENCES public.employee_employment_episodes(id) ON DELETE CASCADE,
  /** The start date written onto the episode — kept here so Undo knows the
   *  worklist (not some later manual correction) is what put it there. */
  start_date date NOT NULL,
  note text,
  dated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  dated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.exit_start_backfills ENABLE ROW LEVEL SECURITY;

-- Same posture as prior_stint_backfill_skips (20260805180100): admin-only.
CREATE POLICY "exit_start_backfills: admin all"
  ON public.exit_start_backfills
  FOR ALL
  TO authenticated
  USING (
    (SELECT is_active_user())
    AND EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin'::text]
    )
  )
  WITH CHECK (
    (SELECT is_active_user())
    AND EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['admin'::text]
    )
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON public.exit_start_backfills TO authenticated;
GRANT ALL ON public.exit_start_backfills TO service_role;
