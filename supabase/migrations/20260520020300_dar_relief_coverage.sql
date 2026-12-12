-- 20260520_020300_dar_relief_coverage.sql
-- One DAR entry can have multiple relief-coverage events (separate table).
-- relief_lateness_minutes is GENERATED from arrived vs expected.

CREATE TABLE public.dar_relief_coverage (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dar_entry_id             uuid NOT NULL REFERENCES public.dar_entries(id) ON DELETE CASCADE,
  relief_guard_id          uuid NOT NULL REFERENCES public.employees(id) ON DELETE RESTRICT,
  source_detachment_id     uuid NOT NULL REFERENCES public.detachments(id) ON DELETE RESTRICT,
  source_post_id           uuid REFERENCES public.detachment_posts(id) ON DELETE SET NULL,
  relief_dispatched_at     timestamptz,
  relief_expected_at       timestamptz,
  relief_arrived_at        timestamptz NOT NULL,
  relief_departed_at       timestamptz,
  relief_movement_id       uuid REFERENCES public.guard_movement_reports(id) ON DELETE SET NULL,
  relief_lateness_minutes  int GENERATED ALWAYS AS (
    CASE
      WHEN relief_expected_at IS NULL THEN NULL
      ELSE EXTRACT(EPOCH FROM (relief_arrived_at - relief_expected_at))::int / 60
    END
  ) STORED,
  relief_lateness_reason   text,
  notes                    text,
  created_by               uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at               timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX dar_relief_coverage_entry_idx
  ON public.dar_relief_coverage (dar_entry_id, relief_arrived_at);

ALTER TABLE public.dar_relief_coverage ENABLE ROW LEVEL SECURITY;

CREATE POLICY dar_relief_coverage_select_auth
  ON public.dar_relief_coverage FOR SELECT TO authenticated USING (true);

CREATE POLICY dar_relief_coverage_write_admin
  ON public.dar_relief_coverage FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[]);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.dar_relief_coverage TO authenticated;
