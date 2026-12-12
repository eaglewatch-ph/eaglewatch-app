-- 20260520_021100_detachment_roster_snapshots.sql
-- Nightly snapshot of (regular_count, reliever_count, equitable_n)
-- per (detachment, date). Drives the equitable_day_off_violation
-- check that lands in P3 (Biometrics + IAS) but is precomputed here.

CREATE TABLE public.detachment_roster_snapshots (
  detachment_id   uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  snapshot_date   date NOT NULL,
  regular_count   int  NOT NULL,
  reliever_count  int  NOT NULL,
  equitable_n     int  NOT NULL,            -- floor(regular_count / NULLIF(reliever_count,0))
  computed_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (detachment_id, snapshot_date)
);

CREATE INDEX detachment_roster_snapshots_date_idx
  ON public.detachment_roster_snapshots (snapshot_date);

ALTER TABLE public.detachment_roster_snapshots ENABLE ROW LEVEL SECURITY;

CREATE POLICY drs_select_auth
  ON public.detachment_roster_snapshots FOR SELECT TO authenticated USING (true);
CREATE POLICY drs_write_admin
  ON public.detachment_roster_snapshots FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = (select auth.uid())) @> ARRAY['admin']::text[]);

GRANT SELECT ON public.detachment_roster_snapshots TO authenticated;
