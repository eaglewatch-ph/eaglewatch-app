-- 20261014150000_shift_change_reviews.sql
-- "Reviewed" ledger for the Shift-time changes page (docs/superpowers/specs/2026-10-14-sub-detachments-followups-design.md section 4.1).
-- One row per detachment_shift_audit row an admin has looked at. Additive and inert until the app ships: nothing reads it yet.
-- Shape copied from detachment_grouping_dismissals (20261012120200).
--
-- Sessions may only READ (admin tier). Every write goes through the service role from the mark / undo server actions, AFTER
-- their Clients-edit gate: that restriction lives in TypeScript (lib/admin-rbac/access.ts) and cannot be expressed here, so a
-- write policy would let a Clients-restricted admin mark changes reviewed through PostgREST. A NEW policy gates on the tier
-- helper, never the literal 'admin', and on is_active_user() (owner decision 8: an inactive account with a live token reads nothing).
--
-- No top-level DROP anywhere (the Supabase MCP apply refuses it); the policy is created inside a DO block so a re-run is idempotent.

CREATE TABLE IF NOT EXISTS public.detachment_shift_audit_reviews (
  audit_id    uuid PRIMARY KEY REFERENCES public.detachment_shift_audit(id) ON DELETE CASCADE,
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now()
);

-- The page loader reads "reviews since the start of the date range"; the FK to profiles needs an index for ON DELETE SET NULL.
CREATE INDEX IF NOT EXISTS detachment_shift_audit_reviews_reviewed_at_idx
  ON public.detachment_shift_audit_reviews (reviewed_at);
CREATE INDEX IF NOT EXISTS detachment_shift_audit_reviews_reviewed_by_idx
  ON public.detachment_shift_audit_reviews (reviewed_by);

ALTER TABLE public.detachment_shift_audit_reviews ENABLE ROW LEVEL SECURITY;

-- BEGIN POLICIES
DO $pol$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'detachment_shift_audit_reviews'
      AND policyname = 'shift_audit_reviews: admin tier read'
  ) THEN
    CREATE POLICY "shift_audit_reviews: admin tier read" ON public.detachment_shift_audit_reviews
      FOR SELECT TO authenticated
      USING ((SELECT public.is_active_user()) AND ((SELECT public.is_admin_tier())));
  END IF;
END
$pol$;
-- END POLICIES

GRANT SELECT ON public.detachment_shift_audit_reviews TO authenticated;
GRANT ALL ON public.detachment_shift_audit_reviews TO service_role;
