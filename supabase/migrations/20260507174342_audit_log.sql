-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- SUPERSEDED by 20261224100400_audit_impersonation_deny_all.sql: the policies this file creates are dropped there and both
-- tables are deny-all for session roles (service role only). The address literal that
-- stood in the policy text was replaced by a placeholder when it left the public code.
-- Unified, app-wide audit log for staff actions and sensitive-data access.
-- Forward-looking: existing per-table audits (dtr_confirmation_audit,
-- employees_status_audit, admin_impersonations) keep running for DB-level
-- transitions. This table captures app-level intent + actor + IP + UA.

CREATE TABLE public.audit_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at    timestamptz NOT NULL DEFAULT now(),
  actor_id      uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  actor_email   text,
  actor_role    text NOT NULL DEFAULT 'system'
                CHECK (actor_role IN ('super_admin','admin','supervisor','sa','guard','system','anonymous')),
  action        text NOT NULL,
  resource_type text,
  resource_id   text,
  ip            text,
  user_agent    text,
  metadata      jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX idx_audit_log_created_at    ON public.audit_log (created_at DESC);
CREATE INDEX idx_audit_log_actor_created ON public.audit_log (actor_id, created_at DESC);
CREATE INDEX idx_audit_log_action_prefix ON public.audit_log (action varchar_pattern_ops);
CREATE INDEX idx_audit_log_resource      ON public.audit_log (resource_type, resource_id);
CREATE INDEX idx_audit_log_metadata_gin  ON public.audit_log USING gin (metadata);

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;

CREATE POLICY "audit_log: super-admin read" ON public.audit_log
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM auth.users u
    WHERE u.id = auth.uid() AND lower(u.email) = 'super-admin-address-removed'
  ));

CREATE POLICY "audit_log: super-admin delete" ON public.audit_log
  FOR DELETE TO authenticated
  USING (EXISTS (
    SELECT 1 FROM auth.users u
    WHERE u.id = auth.uid() AND lower(u.email) = 'super-admin-address-removed'
  ));

-- No INSERT/UPDATE policies. Writes go through the service-role admin
-- client (lib/supabase/admin.ts) so they bypass RLS.

CREATE OR REPLACE FUNCTION public.audit_log_stats()
RETURNS TABLE (row_count bigint, table_bytes bigint, last_30d_count bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT
    (SELECT count(*) FROM public.audit_log),
    pg_total_relation_size('public.audit_log'),
    (SELECT count(*) FROM public.audit_log WHERE created_at >= now() - interval '30 days');
$$;
REVOKE ALL ON FUNCTION public.audit_log_stats() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.audit_log_stats() TO authenticated;
