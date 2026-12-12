-- SUPERSEDED by 20261224100400_audit_impersonation_deny_all.sql: the policies this file creates are dropped there and both
-- tables are deny-all for session roles (service role only). The address literal that
-- stood in the policy text was replaced by a placeholder when it left the public code.
-- ================================================================
-- Super Admin impersonation audit log.
--
-- The Super Admin (a single named account) can mint a real session for
-- any other user from /dashboard/admin/settings → Super Admin tab.
-- This table records each impersonation start/stop so we have a
-- compliance trail. The actual session swap happens in app code via
-- a forged Supabase JWT — RLS then enforces the target user's scope
-- exactly as if they had logged in themselves.
--
-- Only the super-admin email can read/write this table; regular
-- admins are blocked at the RLS layer (defense in depth on top of
-- the app-level isSuperAdminEmail() gate).
-- ================================================================

CREATE TABLE IF NOT EXISTS public.admin_impersonations (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  impersonator_id uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  target_user_id  uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  started_at      timestamptz NOT NULL DEFAULT now(),
  ended_at        timestamptz
);

-- Open-impersonation lookup: one query per request to render the banner.
CREATE INDEX IF NOT EXISTS idx_admin_imp_open
  ON public.admin_impersonations(impersonator_id)
  WHERE ended_at IS NULL;

ALTER TABLE public.admin_impersonations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "admin_impersonations: super-admin all" ON public.admin_impersonations;
CREATE POLICY "admin_impersonations: super-admin all"
  ON public.admin_impersonations FOR ALL TO authenticated
  USING ((SELECT email FROM auth.users WHERE id = auth.uid()) = 'super-admin-address-removed')
  WITH CHECK ((SELECT email FROM auth.users WHERE id = auth.uid()) = 'super-admin-address-removed');
