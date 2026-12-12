-- Repair: restore security_invoker on v_uir_shortfall_daily.
--
-- 20260906090000_guard_uirs_client_id.sql rebuilt this view with a plain
-- CREATE OR REPLACE VIEW to append `client_id`. CREATE OR REPLACE RESETS every
-- reloption the statement does not restate, so the view silently reverted to
-- DEFINER semantics — the third time this class has bitten this exact view
-- (see 20260807130000_security_invoker_views_revalidated.sql for the first
-- two). That migration has already been applied to production, so fixing the
-- statement in place is not enough: databases that ran the broken version need
-- this repair. (20260906090000 now restates the option, so a from-zero replay
-- reaches this migration already correct and it is a harmless no-op.)
--
-- Impact while definer was live, measured on prod under impersonated real
-- users (set local role authenticated + request.jwt.claims), inside a rolled-
-- back transaction:
--   plain guard    definer 19904 rows  ->  invoker    37 rows  (own rows only)
--   supervisor+SA  definer 19904 rows  ->  invoker 19904 rows  (unchanged)
-- anon never held SELECT, so the exposure was to authenticated callers only —
-- but every guard has a login, so any of them could read the whole company's
-- sound-off / UIR compliance data straight from PostgREST. The supervisor+SA
-- arm is the positive control: legitimate readers are unaffected by the flip.
--
-- ALTER VIEW ... SET rather than CREATE OR REPLACE, so the definition itself
-- cannot drift — that is the exact failure mode being repaired.

ALTER VIEW public.v_uir_shortfall_daily SET (security_invoker = true);

-- Reassert the grants alongside the flag (REVOKE ALL also clears the inert
-- write bits the default public-schema grant hands out).
REVOKE ALL ON public.v_uir_shortfall_daily FROM anon;
GRANT SELECT ON public.v_uir_shortfall_daily TO authenticated, service_role;
