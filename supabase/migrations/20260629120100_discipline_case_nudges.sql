-- 20260629120100_discipline_case_nudges.sql
-- History of "Nudge" actions fired from the Discipline Cases workbench on stalled
-- IAS cases. Powers the per-case 12h throttle (canNudge, DISCIPLINE_NUDGE_THROTTLE_HOURS).
-- Admin-owned operational log — distinct from the personal `notifications` rows
-- (recipient-RLS-scoped, so the nudger can't read those back to throttle).
-- Mirrors overdue_supervisor_nudges (20260605210100).

CREATE TABLE public.discipline_case_nudges (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ias_record_id uuid NOT NULL,
  guard_id      uuid,
  detachment_id uuid,
  nudged_by     uuid NOT NULL,
  nudged_at     timestamptz NOT NULL DEFAULT now()
);

-- Latest-nudge-per-case lookups (throttle + display).
CREATE INDEX discipline_case_nudges_ias_idx
  ON public.discipline_case_nudges (ias_record_id, nudged_at DESC);

ALTER TABLE public.discipline_case_nudges ENABLE ROW LEVEL SECURITY;

-- Read: any active admin viewing the workbench (defense-in-depth via is_active_user).
CREATE POLICY discipline_case_nudges_select ON public.discipline_case_nudges
  FOR SELECT TO authenticated USING (public.is_active_user());

-- Writes go ONLY through the service-role server action (nudgeDisciplineCase):
-- no INSERT/UPDATE/DELETE grant to authenticated.
GRANT SELECT ON public.discipline_case_nudges TO authenticated;
GRANT ALL ON public.discipline_case_nudges TO service_role;
