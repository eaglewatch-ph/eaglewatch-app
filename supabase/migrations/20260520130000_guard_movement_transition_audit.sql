-- supabase/migrations/20260520130000_guard_movement_transition_audit.sql
--
-- Phase 1b: dedicated transition-audit table for guard movements.
--
-- Distinct from `guard_movement_audit` (populated by the trg_guard_movement_audit
-- trigger as row-diff JSONB snapshots). This new table captures the explicit
-- (from_status → to_status) pair every time `transitionMovement` runs, along
-- with the actor + role + reason. It gives the UI a clean "transition
-- timeline" view that the row-diff table can't produce without parsing
-- changed_fields JSONB.
--
-- Shape matches `guard_request_audit` exactly so future shared timeline UI
-- can read both tables with one query shape:
--   id, *_id, from_status (NULL for the initial state), to_status, actor_id
--   (NULL for cron), actor_role, reason, occurred_at.

CREATE TABLE IF NOT EXISTS public.guard_movement_transition_audit (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  movement_id  uuid NOT NULL REFERENCES guard_movement_reports(id) ON DELETE CASCADE,
  from_status  text,
  to_status    text NOT NULL,
  actor_id     uuid REFERENCES profiles(id),
  actor_role   text NOT NULL,
  reason       text,
  occurred_at  timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS guard_movement_transition_audit_movement_idx
  ON guard_movement_transition_audit(movement_id, occurred_at DESC);

ALTER TABLE guard_movement_transition_audit ENABLE ROW LEVEL SECURITY;

-- Admins + supervisors can read the timeline for any movement they can see.
-- RLS for the underlying `guard_movement_reports` already gates which
-- movements are visible; we don't replicate that scope here — anyone with
-- one of those two roles is operator-level and audits are an operator tool.
CREATE POLICY gmta_admin_supervisor_select ON guard_movement_transition_audit
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin','supervisor']::text[]
    )
  );

-- Inserts happen from `transitionMovement` running as the authenticated
-- caller (admin or supervisor) or from a cron RPC via service-role (RLS
-- bypassed). The check matches what we'd accept as actors at the
-- transitionMovement level.
CREATE POLICY gmta_admin_supervisor_insert ON guard_movement_transition_audit
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin','supervisor']::text[]
    )
  );

-- Append-only by design: no UPDATE or DELETE policies. A transition that
-- happened cannot be silently rewritten in audit. Corrections happen by
-- recording a compensating transition.
