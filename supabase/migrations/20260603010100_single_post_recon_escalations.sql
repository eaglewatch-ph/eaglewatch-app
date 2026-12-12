-- 20260603_010100_single_post_recon_escalations.sql
-- One row per FILED single-post disciplinary case (per guard × flag_code × period).
-- Frozen snapshot of the dates + evidence that backed the case at filing time, so the
-- IAS stays valid even if the underlying sound-off/DTR later changes. Service-role only
-- (mirrors the single-post recon views, which are service-role-only).

CREATE TABLE public.single_post_recon_escalations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id        uuid NOT NULL REFERENCES public.employees(id),
  detachment_id   uuid NOT NULL REFERENCES public.detachments(id),
  flag_code       text NOT NULL CHECK (flag_code IN
                    ('unbacked_dtr','tamper_risk','duplicate_soundoff','day_off_conflict')),
  period_start    date NOT NULL,
  period_end      date NOT NULL,
  work_dates      date[] NOT NULL,
  evidence_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,
  narrative       text NOT NULL,
  ias_id          uuid REFERENCES public.ias_records(id) ON DELETE SET NULL,
  blotter_case_no text,
  filed_by        uuid NOT NULL,
  filed_at        timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Idempotency / dedup: one case per guard × flag_code × period.
CREATE UNIQUE INDEX single_post_recon_escalations_natural_key
  ON public.single_post_recon_escalations (guard_id, flag_code, period_start);

-- Fast lookup for the drilldown "filed this period" strip.
CREATE INDEX single_post_recon_escalations_det_period
  ON public.single_post_recon_escalations (detachment_id, period_start);

-- Service-role-only posture. All access is through createAdminClient(); no
-- authenticated/anon path. RLS enabled with no policy = belt-and-suspenders deny.
ALTER TABLE public.single_post_recon_escalations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.single_post_recon_escalations FROM anon, authenticated;
GRANT ALL ON public.single_post_recon_escalations TO service_role;

COMMENT ON TABLE public.single_post_recon_escalations IS
  'One row per filed single-post disciplinary case. Frozen snapshot linked to ias_records. Service-role only.';
