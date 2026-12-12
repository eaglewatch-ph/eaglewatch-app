-- Skip ledger for the prior-stint backfill worklist: "201 file checked, no
-- usable dates". Side table so the episodes table stays untouched; unskip =
-- delete the row. Admin-only (same posture as the episodes admin-write policy).
CREATE TABLE public.prior_stint_backfill_skips (
  episode_id uuid PRIMARY KEY
    REFERENCES public.employee_employment_episodes(id) ON DELETE CASCADE,
  note text,
  skipped_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  skipped_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.prior_stint_backfill_skips ENABLE ROW LEVEL SECURITY;

CREATE POLICY "prior_stint_skips: admin all"
  ON public.prior_stint_backfill_skips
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

GRANT SELECT, INSERT, UPDATE, DELETE ON public.prior_stint_backfill_skips TO authenticated;
GRANT ALL ON public.prior_stint_backfill_skips TO service_role;
