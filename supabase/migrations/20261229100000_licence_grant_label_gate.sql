-- Expired security licence: duty block, follow-up to 20261227100000 (issue #2431).
-- WHY. licence_grant_override is SECURITY DEFINER and granted to authenticated. In report mode its `label` INSERT ran for ANY signed-in caller, so a
-- guard account calling the RPC in a loop could grow the owner-only licence_posting_grants table (a label authorises nothing: it is bound to its own
-- transaction id; the cost was table growth only). The label row is now written only for a no-session caller (cron / service) or an active admin-tier
-- user; every wired caller is one of those. Anyone else still gets 'label' back (no raise, no row), exactly as before for the return value.
-- Restated WHOLE from 20261227100000 (same LANGUAGE / VOLATILE / SECURITY DEFINER / search_path / ACL); only the report-mode IF changed.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.licence_grant_override(p_employee_id uuid, p_new_status text, p_new_det uuid, p_reason text, p_path text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor  uuid := (SELECT auth.uid());
  v_reason text := btrim(p_reason);
BEGIN
  IF p_employee_id IS NULL OR p_path IS NULL THEN
    RETURN 'label';
  END IF;
  IF v_actor IS NOT NULL AND v_reason IS NOT NULL AND char_length(v_reason) BETWEEN 1 AND 500 AND public.licence_override_actor_ok(v_actor) THEN
    INSERT INTO public.licence_posting_grants (kind, employee_id, new_status, new_detachment_id, path, actor_id, reason)
    VALUES ('override', p_employee_id, p_new_status, p_new_det, p_path, v_actor, v_reason);
    RETURN 'override';
  END IF;
  IF public.licence_posting_mode() = 'report'
     AND (((SELECT auth.uid()) IS NULL
           -- "No session" means cron / service only, never an `authenticated` session whose claims lack a sub (R1-B2). Same service-role test as
           -- 20261219100400 (auth.role() claim OR the SET ROLE value); a claim-less postgres / cron session has neither claim nor an API role.
           AND COALESCE((SELECT auth.role()) = 'service_role' OR current_setting('role', true) = 'service_role'
                        OR ((SELECT auth.role()) IS NULL AND COALESCE(current_setting('role', true), 'none') NOT IN ('authenticated', 'anon')), false))
          OR COALESCE(public.is_active_user() AND public.is_admin_tier(), false)) THEN
    INSERT INTO public.licence_posting_grants (kind, employee_id, new_status, new_detachment_id, path)
    VALUES ('label', p_employee_id, p_new_status, p_new_det, p_path);
  END IF;
  RETURN 'label';
END
$$;

REVOKE ALL ON FUNCTION public.licence_grant_override(uuid, text, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.licence_grant_override(uuid, text, uuid, text, text) TO authenticated, service_role;
