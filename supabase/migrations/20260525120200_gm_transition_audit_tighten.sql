-- supabase/migrations/20260525120200_gm_transition_audit_tighten.sql
--
-- Tighten RLS on guard_movement_transition_audit (the append-only
-- transition-pair history, distinct from the row-diff guard_movement_audit).
--
-- The original INSERT policy let any admin/supervisor write any row,
-- including rows attributing the transition to a DIFFERENT actor_id.
-- A leaked supervisor session could forge audit entries that look like
-- they came from an admin.
--
-- Tightening:
--   1. INSERT must satisfy `actor_id = auth.uid()` OR `actor_id IS NULL`
--      (the NULL case is the cron RPC writing as service-role, which
--      already bypasses RLS — but we keep the check shape symmetrical
--      for clarity).
--   2. UPDATE / DELETE explicitly denied via policies (today they're
--      denied by absence, but explicit policies document intent and
--      survive future ALTER TABLE … FORCE RLS toggles).

-- 1. Replace the INSERT policy with the actor-bound variant.
DROP POLICY IF EXISTS gmta_admin_supervisor_insert ON public.guard_movement_transition_audit;

CREATE POLICY gmta_admin_supervisor_insert ON public.guard_movement_transition_audit
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin','supervisor']::text[]
    )
    AND (actor_id IS NULL OR actor_id = (SELECT auth.uid()))
  );

-- 2. Explicit deny on UPDATE — never rewrite history.
DROP POLICY IF EXISTS gmta_no_update ON public.guard_movement_transition_audit;
CREATE POLICY gmta_no_update ON public.guard_movement_transition_audit
  FOR UPDATE TO authenticated
  USING (false)
  WITH CHECK (false);

-- 3. Explicit deny on DELETE — never erase history.
DROP POLICY IF EXISTS gmta_no_delete ON public.guard_movement_transition_audit;
CREATE POLICY gmta_no_delete ON public.guard_movement_transition_audit
  FOR DELETE TO authenticated
  USING (false);
