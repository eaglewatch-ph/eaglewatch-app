-- pipeline: apply-after-deploy
-- #2900 PR 3, file B (tightening): the movement core and the old revert entry points stop being reachable from a session (#3148 prerequisite).
-- BEFORE: gm_commit_transition and gm_apply_update were SECURITY INVOKER with authenticated EXECUTE and took a caller-built audit / update / employee payload, so any supervisor or admin could write a
-- guard_movement_transition_audit row, or a movement update, of their choosing. gm_commit_revert_checked and the legacy bulk_undo_guard_movement wrapper were session entry points to the same core.
-- NOW (after the PR 3 app is live and calls only gm_review_movement / gm_revert_movement / gm_cancel_loan_safely / gm_return_borrowed / bulk_undo_guard_movement_rows, all DEFINER):
--  1. EXECUTE on gm_commit_transition(jsonb) and gm_apply_update(uuid, text, jsonb) is revoked from PUBLIC, anon, authenticated and service_role: the owner-run (DEFINER) entry points still call them. Owner-only.
--  2. EXECUTE on gm_commit_revert_checked(jsonb) and bulk_undo_guard_movement(uuid[], uuid[]) is revoked from the same roles (replaced by gm_revert_movement; the wrapper had no app caller).
--  3. F2 (plan 3.1): a BEFORE INSERT OR UPDATE trigger on employee_employment_episodes refuses a change of exit_movement_id, or an insert that carries one (R1-B7: a closed episode inserted with a link would be trusted by bulk undo), made by a session role at trigger depth 1. A DEFINER function runs as the owner and passes; the
--     lifecycle trigger that stamps the link on a terminal status change runs nested (depth > 1) and passes, so a session resignation still stamps it.
--  4. A postcondition that accumulates every failure and raises once (it fails closed).
-- ORDER: needs 20270128110000 / 110100 / 110200 live and the PR 3 app deployed (the apply-after-deploy rule). The previous deploy still calls the old names, which is why this file is separate.
-- BACKOUT (owner script, DATABASE FIRST, then revert the app): BEGIN; SET LOCAL lock_timeout = '5s'; GRANT EXECUTE ON FUNCTION public.gm_commit_transition(jsonb), public.gm_apply_update(uuid, text, jsonb) TO authenticated, service_role;
--   GRANT EXECUTE ON FUNCTION public.gm_commit_revert_checked(jsonb), public.bulk_undo_guard_movement(uuid[], uuid[]) TO authenticated; DROP TRIGGER employee_episodes_exit_link_guard ON public.employee_employment_episodes;
--   DROP FUNCTION public.employee_episodes_exit_link_guard(); COMMIT;
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc); it names no production row and holds on a from-zero replay.
DO $pre_gm_core_owner_only$
BEGIN
  IF to_regprocedure('public.gm_revert_movement(jsonb)') IS NULL OR to_regprocedure('public.gm_review_movement(jsonb)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text)') AND p.prosecdef)
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_cancel_loan_safely(jsonb)') AND p.prosecdef) THEN
    RAISE EXCEPTION 'gm_core_owner_only: the DEFINER entry points of PR 3 / PR 2 are not all live; nothing changed';
  END IF;
END
$pre_gm_core_owner_only$;

REVOKE ALL ON FUNCTION public.gm_commit_transition(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.gm_apply_update(uuid, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.gm_commit_revert_checked(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.bulk_undo_guard_movement(uuid[], uuid[]) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.employee_episodes_exit_link_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  -- the link an undo trusts to find the episode of an exit: a session may not set or re-point it directly (depth 1), on an UPDATE or an INSERT; the owner and the nested lifecycle stamp may
  IF pg_trigger_depth() = 1 AND current_user IN ('authenticated', 'anon')
     AND (CASE TG_OP WHEN 'INSERT' THEN NEW.exit_movement_id IS NOT NULL ELSE NEW.exit_movement_id IS DISTINCT FROM OLD.exit_movement_id END) THEN
    RAISE EXCEPTION 'employee_employment_episodes: exit_movement_id is written by the movement and status-change functions only' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION public.employee_episodes_exit_link_guard() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS employee_episodes_exit_link_guard ON public.employee_employment_episodes;
CREATE TRIGGER employee_episodes_exit_link_guard BEFORE INSERT OR UPDATE OF exit_movement_id ON public.employee_employment_episodes
  FOR EACH ROW EXECUTE FUNCTION public.employee_episodes_exit_link_guard();

-- replay-ok: reads the catalog only (pg_proc, pg_trigger, aclexplode); no table rows are counted.
DO $post_gm_core_owner_only$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
BEGIN
  FOR r IN SELECT s.sig, s.fn FROM (VALUES ('gm_commit_transition(jsonb)', 'gm_commit_transition'), ('gm_apply_update(uuid, text, jsonb)', 'gm_apply_update'),
                                    ('gm_commit_revert_checked(jsonb)', 'gm_commit_revert_checked'), ('bulk_undo_guard_movement(uuid[], uuid[])', 'bulk_undo_guard_movement')) AS s(sig, fn) LOOP
    IF to_regprocedure('public.' || r.sig) IS NULL THEN
      problems := problems || format('%s is missing', r.sig);
    ELSE
      IF has_function_privilege('authenticated', to_regprocedure('public.' || r.sig), 'EXECUTE') OR has_function_privilege('anon', to_regprocedure('public.' || r.sig), 'EXECUTE')
         OR has_function_privilege('service_role', to_regprocedure('public.' || r.sig), 'EXECUTE') THEN
        problems := problems || format('%s is still executable by a session role', r.sig);
      END IF;
      IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = to_regprocedure('public.' || r.sig) AND a.grantee = 0) THEN
        problems := problems || format('%s is executable by PUBLIC', r.sig);
      END IF;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('gm_commit_transition', 'gm_apply_update', 'gm_commit_revert_checked', 'bulk_undo_guard_movement')) <> 4 THEN
    problems := problems || format('an overload of the revoked names exists');
  END IF;
  IF NOT has_function_privilege('authenticated', to_regprocedure('public.gm_revert_movement(jsonb)'), 'EXECUTE')
     OR NOT has_function_privilege('authenticated', to_regprocedure('public.gm_review_movement(jsonb)'), 'EXECUTE')
     OR NOT has_function_privilege('authenticated', to_regprocedure('public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text)'), 'EXECUTE') THEN
    problems := problems || format('a DEFINER entry point lost its authenticated EXECUTE');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.employee_employment_episodes'::regclass AND t.tgname = 'employee_episodes_exit_link_guard' AND NOT t.tgisinternal AND t.tgtype & 20 = 20) THEN
    problems := problems || format('the exit-link trigger is missing or does not cover both INSERT and UPDATE');
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'gm_core_owner_only postcondition: % problem(s)\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_gm_core_owner_only$;
