-- 20260605210000_overdue_supervisor_nudges.sql
-- History of "Nudge supervisor" actions fired from the Out Guards tracker's
-- Overdue · AWOL Unverified rows. Powers the "Last nudged Xh ago" line and the
-- per-movement throttle (canNudge, NUDGE_THROTTLE_HOURS). Admin-owned operational
-- log — distinct from supervisor_notifications (which is recipient-RLS-scoped, so
-- the admin nudger can't read it back).

CREATE TABLE public.overdue_supervisor_nudges (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  movement_id   uuid NOT NULL,
  guard_id      uuid,
  detachment_id uuid,
  nudged_by     uuid NOT NULL,
  nudged_at     timestamptz NOT NULL DEFAULT now()
);

-- Latest-nudge-per-movement lookups (throttle + display).
CREATE INDEX overdue_supervisor_nudges_movement_idx
  ON public.overdue_supervisor_nudges (movement_id, nudged_at DESC);

ALTER TABLE public.overdue_supervisor_nudges ENABLE ROW LEVEL SECURITY;

-- Read: any active admin viewing the tracker (defense-in-depth via is_active_user).
CREATE POLICY overdue_nudges_select ON public.overdue_supervisor_nudges
  FOR SELECT TO authenticated USING (public.is_active_user());

-- Writes go ONLY through the service-role server action (nudgeOverdueSupervisor):
-- no INSERT/UPDATE/DELETE grant to authenticated.
GRANT SELECT ON public.overdue_supervisor_nudges TO authenticated;
GRANT ALL ON public.overdue_supervisor_nudges TO service_role;
