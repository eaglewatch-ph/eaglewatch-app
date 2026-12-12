-- One row per FILED arrival-discipline case (chronic failure to confirm arrival),
-- plus a child table that CLAIMS the charged missed Assignment Orders. The
-- UNIQUE(movement_id) child constraint is the dedup teeth: an AO can be claimed by
-- at most one case, so a missed arrival is never double-charged. Frozen snapshot
-- keeps the case valid if the underlying AO/sound-off later changes. Service-role
-- only (mirrors single_post_recon_escalations).

CREATE TABLE public.arrival_discipline_escalations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guard_id          uuid NOT NULL REFERENCES public.employees(id),
  detachment_id     uuid NOT NULL REFERENCES public.detachments(id),
  window_start      date NOT NULL,
  window_end        date NOT NULL,
  missed_count      int  NOT NULL,
  late_count        int  NOT NULL DEFAULT 0,
  narrative         text NOT NULL,
  evidence_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,
  ias_id            uuid REFERENCES public.ias_records(id) ON DELETE SET NULL,
  blotter_case_no   text,
  filed_by          uuid NOT NULL,
  filed_at          timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX arrival_discipline_escalations_guard_idx
  ON public.arrival_discipline_escalations (guard_id);
CREATE INDEX arrival_discipline_escalations_det_filed_idx
  ON public.arrival_discipline_escalations (detachment_id, filed_at DESC);

CREATE TABLE public.arrival_discipline_escalation_dates (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  escalation_id  uuid NOT NULL REFERENCES public.arrival_discipline_escalations(id) ON DELETE CASCADE,
  movement_id    uuid NOT NULL UNIQUE REFERENCES public.guard_movement_reports(id),
  effective_date date NOT NULL,
  shift          text,
  outcome        text NOT NULL CHECK (outcome IN ('missed','late')),
  minutes_late   int
);
CREATE INDEX arrival_discipline_escalation_dates_esc_idx
  ON public.arrival_discipline_escalation_dates (escalation_id);

-- Service-role-only posture. All access via createAdminClient(); RLS enabled with
-- no policy = belt-and-suspenders deny for anon/authenticated.
ALTER TABLE public.arrival_discipline_escalations       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.arrival_discipline_escalation_dates  ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.arrival_discipline_escalations      FROM anon, authenticated;
REVOKE ALL ON public.arrival_discipline_escalation_dates FROM anon, authenticated;
GRANT ALL ON public.arrival_discipline_escalations       TO service_role;
GRANT ALL ON public.arrival_discipline_escalation_dates  TO service_role;

COMMENT ON TABLE public.arrival_discipline_escalations IS
  'One row per filed arrival-discipline (chronic failure-to-report) case. Frozen snapshot linked to ias_records. Service-role only.';
COMMENT ON TABLE public.arrival_discipline_escalation_dates IS
  'Claimed missed Assignment Orders for an arrival-discipline case. UNIQUE(movement_id) prevents double-charging.';
