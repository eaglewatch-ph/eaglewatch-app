-- Read-only twin of the writer-guard gate in auto_close_ended_detachment (issue #1893, follow-up of #1773 R14-F1).
--
-- WHY. The Anomalies card and the drill page need to know whether the nightly auto-close would be held `writer_guard_missing` (the
-- closed-store check of #1803/#1830 missing or not wired into both movement writers). They learned it by calling the REAL close
-- function with a nil store id. While the guard is missing that call answers before any lock, but in the normal steady state the call
-- passes the gate and takes pg_advisory_xact_lock(hashtext('store_group_renumber')) (shared with set_detachment_status and every
-- store-group renumber), so a page render could wait up to the function's 5 s lock_timeout behind a renumber. A page render must never
-- enter the mutating RPC.
--
-- WHAT. public.detachment_auto_close_writer_guard_ready() carries EXACTLY the gate predicate of 20261111230000 (the three facts:
-- gm_closed_store_conflict(text,uuid,text,uuid,boolean) exists AND the prosrc of gm_commit_transition(jsonb) and of gm_file_movement(jsonb)
-- both reference it; a missing writer = not ready) and answers boolean. It takes no lock and writes nothing: it only reads pg_proc.
-- auto_close_ended_detachment is NOT redefined here (its inline gate stays as is; a parity test pins both shapes together).
--
-- ROLLBACK. DROP FUNCTION public.detachment_auto_close_writer_guard_ready(); the card's probe (lib/detachments/auto-close-readiness.ts)
-- then fails closed ("ready to close", not "closes automatically tonight") until the function is back.

CREATE OR REPLACE FUNCTION public.detachment_auto_close_writer_guard_ready()
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT to_regprocedure('public.gm_closed_store_conflict(text,uuid,text,uuid,boolean)') IS NOT NULL
     AND to_regprocedure('public.gm_commit_transition(jsonb)') IS NOT NULL
     AND to_regprocedure('public.gm_file_movement(jsonb)') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_proc p
                     WHERE p.oid IN (to_regprocedure('public.gm_commit_transition(jsonb)')::oid, to_regprocedure('public.gm_file_movement(jsonb)')::oid)
                       AND p.prosrc NOT LIKE '%gm_closed_store_conflict%')
$$;
COMMENT ON FUNCTION public.detachment_auto_close_writer_guard_ready() IS
  'Read-only twin of the writer-guard gate in auto_close_ended_detachment (hold key writer_guard_missing): true only when gm_closed_store_conflict exists and both gm_commit_transition(jsonb) and gm_file_movement(jsonb) reference it. Takes no lock, writes nothing; the Anomalies card asks this instead of calling the close function. A future replacement of auto_close_ended_detachment should call this function for its gate so the two cannot drift.';
REVOKE ALL ON FUNCTION public.detachment_auto_close_writer_guard_ready() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.detachment_auto_close_writer_guard_ready() TO service_role;

-- ── Postcondition: accumulate every defect, raise once ──────────────────────────────────────────────────
DO $$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_fn regprocedure := to_regprocedure('public.detachment_auto_close_writer_guard_ready()');
  v_cfg text[];
  v_gate boolean;
BEGIN
  IF v_fn IS NULL THEN
    problems := problems || format('function detachment_auto_close_writer_guard_ready() is missing');
  ELSE
    SELECT p.proconfig INTO v_cfg FROM pg_proc p WHERE p.oid = v_fn::oid;
    IF (SELECT prosecdef FROM pg_proc WHERE oid = v_fn::oid) THEN problems := problems || format('detachment_auto_close_writer_guard_ready must be SECURITY INVOKER'); END IF;
    IF (SELECT provolatile FROM pg_proc WHERE oid = v_fn::oid) <> 's' THEN problems := problems || format('detachment_auto_close_writer_guard_ready must be STABLE'); END IF;
    IF v_cfg IS NULL OR NOT (v_cfg @> ARRAY['search_path=public, pg_temp']) THEN
      problems := problems || format('detachment_auto_close_writer_guard_ready search_path is not pinned (%s)', coalesce(array_to_string(v_cfg, ','), 'none'));
    END IF;
    IF has_function_privilege('anon', v_fn, 'EXECUTE') THEN problems := problems || format('anon can EXECUTE detachment_auto_close_writer_guard_ready'); END IF;
    IF has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN problems := problems || format('authenticated can EXECUTE detachment_auto_close_writer_guard_ready'); END IF;
    IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN problems := problems || format('service_role cannot EXECUTE detachment_auto_close_writer_guard_ready'); END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = v_fn::oid AND a.grantee = 0) THEN
      problems := problems || format('PUBLIC can EXECUTE detachment_auto_close_writer_guard_ready');
    END IF;
    -- The answer must equal the close function's gate, recomputed here from the same three facts (on a replay, #1803's 20261111210000 is
    -- installed before this migration, so this is true; on a database where the guard is not installed it must be false, not an error).
    v_gate := to_regprocedure('public.gm_closed_store_conflict(text,uuid,text,uuid,boolean)') IS NOT NULL
      AND to_regprocedure('public.gm_commit_transition(jsonb)') IS NOT NULL
      AND to_regprocedure('public.gm_file_movement(jsonb)') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM pg_proc p
                      WHERE p.oid IN (to_regprocedure('public.gm_commit_transition(jsonb)')::oid, to_regprocedure('public.gm_file_movement(jsonb)')::oid)
                        AND p.prosrc NOT LIKE '%gm_closed_store_conflict%');
    IF public.detachment_auto_close_writer_guard_ready() IS DISTINCT FROM v_gate THEN
      problems := problems || format('detachment_auto_close_writer_guard_ready() answered %s but the gate facts say %s', public.detachment_auto_close_writer_guard_ready(), v_gate);
    END IF;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'detachment_auto_close_writer_guard_ready: % postcondition(s) failed:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END $$;
