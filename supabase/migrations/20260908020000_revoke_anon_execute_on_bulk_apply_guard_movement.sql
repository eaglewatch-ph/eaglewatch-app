-- Companion to 20260908010000 in the same sweep: that file cleared anon off the
-- employees TABLE and 18 invoker views; this one clears the single leftover anon
-- EXECUTE grant on public.bulk_apply_guard_movement, the bulk guard-movement RPC
-- behind /dashboard/admin/deployment/guard-movement.
--
-- ---------------------------------------------------------------------------
-- WHY THIS IS DEAD WEIGHT, NOT A LIVE EXPOSURE
-- ---------------------------------------------------------------------------
-- The function is SECURITY INVOKER and its very first statement is:
--
--     v_actor uuid := auth.uid();
--     ...
--     if v_actor is null then raise exception 'not authenticated'; end if;
--
-- so a logged-out caller is already stopped in-body, before a single row is
-- read or written. Measured on production, 8 Sep 2026, inside a rolled-back
-- transaction (four arms, all on one connection):
--
--   [0] anon holds EXECUTE                              -> true
--   [A] anon calls it WITH the grant   (positive control for the negative arm)
--                                       -> P0001 "not authenticated"
--   [B] REVOKE EXECUTE ... FROM PUBLIC, anon; re-GRANT to authenticated,
--       service_role                    -> anon=false authenticated=true
--                                          service_role=true
--   [C] anon calls it WITHOUT the grant -> 42501 "permission denied for
--                                          function bulk_apply_guard_movement"
--   [D] an admin calls it WITHOUT the grant (jwt sub = an admin profile,
--       role authenticated)             -> o_applied = true, o_skip_reason null
--
-- Arm [A] is what makes [C] mean something: it proves the grant was live and
-- reachable, so this file removes a real ACL entry rather than restating a
-- refusal something else was already producing. Arm [D] is the standing
-- assertion that the revoke did not over-reach onto the role that actually
-- calls this RPC. So: the grant was never an exposure, and this is defence in
-- depth — the same reasoning as 20260908010000. If the null-actor guard is ever
-- refactored away, the ACL is what is left.
--
-- ---------------------------------------------------------------------------
-- WHY `FROM PUBLIC` AND NOT JUST `FROM anon`
-- ---------------------------------------------------------------------------
-- The applied ACL on production was
--
--     {=X/postgres,postgres=X/postgres,anon=X/postgres,
--      authenticated=X/postgres,service_role=X/postgres}
--
-- The leading `=X/postgres` is the PUBLIC grant every function is born with —
-- and `REVOKE ... FROM anon` does not touch it, so anon would keep EXECUTE
-- through PUBLIC and the migration would look like it worked while changing
-- nothing. (The same trap is called out by name in 20260908010000's verify
-- block.) Revoking PUBLIC is safe here precisely because authenticated and
-- service_role hold their own EXPLICIT entries; the GRANT below restates them
-- anyway so the file does not depend on that ordering.
--
-- ---------------------------------------------------------------------------
-- SCOPE — WHAT THIS DELIBERATELY DOES NOT DO
-- ---------------------------------------------------------------------------
-- * It stays SECURITY INVOKER. Converting it to DEFINER would delete its real
--   write authorization: the `select ... from public.employees where id = g
--   for update` inside the loop is checked against the employees UPDATE policy
--   (`is_active_user() AND roles @> ['admin']`), so an unprivileged caller locks
--   zero rows and gets o_skip_reason = 'not_found'. RLS, not the body, is the
--   gate. See 20260908000000 (#1077) for the incident that established this.
-- * `authenticated` keeps EXECUTE. It is the role the admin UI calls this RPC
--   as, and the function's nested calls (has_blocking_tag and the rest) run as
--   the INVOKING role, so a revoke here would surface as 42501 in the UI — the
--   exact failure #1077 is repairing.
-- * `service_role` keeps EXECUTE. createAdminClient() paths depend on it.
--
-- BLAST RADIUS: none reachable. No unauthenticated route calls this RPC, and a
-- request carrying a session cookie executes as `authenticated`, not `anon`.

BEGIN;

REVOKE EXECUTE ON FUNCTION
  public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)
  FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
  public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)
  TO authenticated, service_role;

-- Fail loud rather than ship a no-op — same reasoning as 20260908010000. CI's
-- "Replay from zero" job runs this against a real local Supabase, so these
-- assertions are exercised before prod.
DO $verify$
DECLARE
  fn text := 'public.bulk_apply_guard_movement(uuid[],text,date,text,uuid,date)';
BEGIN
  -- THE INVARIANT.
  IF has_function_privilege('anon', fn, 'execute') THEN
    RAISE EXCEPTION
      'anon still holds EXECUTE on % — REVOKE ... FROM anon does not clear the PUBLIC grant every function is born with', fn;
  END IF;

  -- POSITIVE CONTROLS. Without these the check above would also pass if
  -- has_function_privilege simply answered false for everything, or if the
  -- revoke had taken the callers down with it. A false here is an outage
  -- (42501 on bulk guard movement), not a lint.
  IF NOT has_function_privilege('authenticated', fn, 'execute') THEN
    RAISE EXCEPTION
      'authenticated lost EXECUTE on % — the revoke was too broad; this is the role the admin UI calls it as', fn;
  END IF;
  IF NOT has_function_privilege('service_role', fn, 'execute') THEN
    RAISE EXCEPTION
      'service_role lost EXECUTE on % — the revoke was too broad; createAdminClient() paths depend on it', fn;
  END IF;

  -- The revoke is defence in depth ONLY while the function stays INVOKER. As
  -- DEFINER it would run as the owner, the employees UPDATE policy would stop
  -- being the write gate, and this file would be papering over a real hole.
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'bulk_apply_guard_movement'
      AND p.prosecdef
  ) THEN
    RAISE EXCEPTION
      'bulk_apply_guard_movement is SECURITY DEFINER — its write authorization is the employees UPDATE policy reached through SELECT ... FOR UPDATE, and DEFINER deletes it';
  END IF;

  RAISE NOTICE 'anon EXECUTE revoked on %; authenticated and service_role intact', fn;
END
$verify$;

COMMIT;
