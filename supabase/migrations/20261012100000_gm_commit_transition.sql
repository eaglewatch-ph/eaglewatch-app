-- Guard Movement transitions commit ALL-OR-NOTHING (store-shift follow-ups 4, Task 1).
--
-- PURPOSE. `transitionMovement` (lib/movements/status-transitions.ts) used to commit up to four times through the cookie
-- client: the optimistic-lock UPDATE of guard_movement_reports, the employees flip / revert, the AO-cancel walk-back of the
-- linked RBTD (a recursive transition) and the guard_movement_transition_audit insert. A failure after the first write left
-- the row moved (applied_to_status = true) with the employee unchanged. gm_commit_transition does all of it in ONE call =
-- ONE transaction:
--   1. guarded UPDATE of the movement row (WHERE id AND review_status = p.from). 0 rows => {"status":"conflict"} and NO
--      other write. Only allowlisted columns may be set (gm_updatable_columns(); anything else => 22023).
--   2. optional employees patch (status / detachment_id, only the keys present; JSON null is a real null). 0 rows or an
--      error RAISEs, which rolls step 1 back.
--   3. optional linked RBTD walk-back (back_to_duty -> approved_back_to_duty on AO cancel): same allowlisted UPDATE, guarded
--      by review_status = 'back_to_duty'. 0 rows is NOT an error: linked = 'not_found', and its OWN audit row is written
--      only when the update hit a row.
--   4. the parent's guard_movement_transition_audit row, in the same transaction (no longer best-effort).
-- Returns {"status":"committed","linked":"updated"|"not_found"|null}.
--
-- Payload `p`: {id, from, update:{<column>:<value>}, employee:{id,status?,detachment_id?}|null,
--               linked:{id, update:{...}, audit:{...}}|null, audit:{from_status,to_status,actor_id,actor_role,reason}}.
--
-- HELPERS (both SECURITY INVOKER, same grants as the RPC):
--   gm_updatable_columns()   the column allowlist: exactly the keys the `update` object built in transitionMovement can
--                            carry. Its TS copy is GM_UPDATABLE_COLUMNS in lib/movements/status-transitions.ts; a vitest
--                            pins every branch to the TS copy and the SQL arm pins the TS copy to this function.
--   gm_apply_update(id,from,u) the guarded UPDATE for one movement row, built from the keys PRESENT in `u`
--                            (absent key = column kept, JSON null = column cleared) via jsonb_populate_record.
--
-- WHY SECURITY INVOKER. It keeps today's permissions exactly: every statement runs as the signed-in caller, so the same RLS
-- that judged the cookie-client writes judges these, and the caller gains no privilege. (A DEFINER version would have
-- moved the write authorization out of RLS into this body.) Callable by authenticated + service_role only.
--
-- ROLLBACK:  DROP FUNCTION IF EXISTS public.gm_commit_transition(jsonb);
--            DROP FUNCTION IF EXISTS public.gm_apply_update(uuid, text, jsonb);
--            DROP FUNCTION IF EXISTS public.gm_updatable_columns();
--            (then revert lib/movements/status-transitions.ts to the multi-step writes.)

CREATE OR REPLACE FUNCTION public.gm_updatable_columns()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT ARRAY[
    'review_status', 'reviewer_id', 'reviewed_at', 'applied_to_status', 'duplicate_of', 'reviewer_notes',
    'prior_status', 'prior_detachment_id', 'cancelled_at', 'cancelled_by', 'cancel_reason',
    'withdrawn_at', 'withdrawn_by', 'withdrawn_reason', 'resulting_movement_id'
  ]::text[]
$$;

CREATE OR REPLACE FUNCTION public.gm_apply_update(p_id uuid, p_from text, p_update jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_key  text;
  v_set  text;
  v_rows integer;
BEGIN
  IF p_update IS NULL OR jsonb_typeof(p_update) <> 'object' OR p_update = '{}'::jsonb THEN
    RAISE EXCEPTION 'gm_apply_update: update must be a non-empty JSON object' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_update) AS k WHERE k <> ALL (public.gm_updatable_columns()) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_apply_update: column "%" is not updatable', v_key USING ERRCODE = '22023';
  END IF;
  -- Only keys present are written; jsonb_populate_record casts each value to the column's type (JSON null => NULL).
  SELECT string_agg(format('%I = n.%I', k, k), ', ') INTO v_set FROM jsonb_object_keys(p_update) AS k;
  EXECUTE format(
    'UPDATE public.guard_movement_reports r SET %s FROM jsonb_populate_record(NULL::public.guard_movement_reports, $1) n '
    'WHERE r.id = $2 AND r.review_status = $3', v_set)
    USING p_update, p_id, p_from;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END
$$;

CREATE OR REPLACE FUNCTION public.gm_commit_transition(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_allowed_employee constant text[] := ARRAY['id', 'status', 'detachment_id'];
  v_allowed_audit constant text[] := ARRAY['from_status', 'to_status', 'actor_id', 'actor_role', 'reason'];
  v_id      uuid;
  v_from    text;
  v_emp     jsonb;
  v_linked  jsonb;
  v_audit   jsonb;
  v_laudit  jsonb;
  v_lid     uuid;
  v_chk     record;
  v_key     text;
  v_rows    integer;
  v_link_result text := NULL;
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'gm_commit_transition: payload must be a JSON object' USING ERRCODE = '22023';
  END IF;

  v_id     := (p->>'id')::uuid;
  v_from   := p->>'from';
  v_emp    := CASE WHEN jsonb_typeof(p->'employee') = 'object' THEN p->'employee' END;
  v_linked := CASE WHEN jsonb_typeof(p->'linked') = 'object' THEN p->'linked' END;
  v_audit  := p->'audit';
  v_laudit := v_linked->'audit';
  v_lid    := (v_linked->>'id')::uuid;

  IF v_id IS NULL OR v_from IS NULL OR jsonb_typeof(p->'update') IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_audit) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'gm_commit_transition: id, from, update and audit are required' USING ERRCODE = '22023';
  END IF;
  IF v_emp IS NOT NULL AND (v_emp->>'id') IS NULL THEN
    RAISE EXCEPTION 'gm_commit_transition: employee.id is required' USING ERRCODE = '22023';
  END IF;
  IF v_linked IS NOT NULL THEN
    IF v_lid IS NULL OR jsonb_typeof(v_linked->'update') IS DISTINCT FROM 'object'
       OR jsonb_typeof(v_laudit) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'gm_commit_transition: linked needs id, update and audit' USING ERRCODE = '22023';
    END IF;
    IF v_lid = v_id THEN
      RAISE EXCEPTION 'gm_commit_transition: linked movement cannot be the movement itself' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- Employee / audit key allowlists (the movement `update` allowlist lives in gm_apply_update), checked before any write.
  FOR v_chk IN
    SELECT * FROM (VALUES
      ('employee key', v_emp,    v_allowed_employee),
      ('audit key',    v_audit,  v_allowed_audit),
      ('audit key',    v_laudit, v_allowed_audit)
    ) AS t(what, obj, allowed) WHERE obj IS NOT NULL
  LOOP
    SELECT k INTO v_key FROM jsonb_object_keys(v_chk.obj) AS k WHERE k <> ALL (v_chk.allowed) LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'gm_commit_transition: % "%" is not allowed', v_chk.what, v_key USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- ---- 1. the guarded (optimistic-lock) UPDATE of the movement ---------------------------------------------------------
  IF public.gm_apply_update(v_id, v_from, p->'update') = 0 THEN
    RETURN jsonb_build_object('status', 'conflict');   -- nothing else was written
  END IF;

  -- ---- 2. the employee flip / revert (any failure here rolls step 1 back) ----------------------------------------------
  IF v_emp IS NOT NULL THEN
    -- NB: this UPDATE always lists detachment_id in SET (unchanged value when the key is absent), so any future
    -- `UPDATE OF detachment_id` trigger on employees would fire on every status-only transition. None exists today.
    UPDATE public.employees e SET
      status        = CASE WHEN v_emp ? 'status'        THEN v_emp->>'status'                   ELSE e.status END,
      detachment_id = CASE WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid    ELSE e.detachment_id END
    WHERE e.id = (v_emp->>'id')::uuid;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      -- Missing guard OR an RLS refusal (a 0-row UPDATE never says which): either way the transition must not half-apply.
      RAISE EXCEPTION 'gm_commit_transition: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  -- ---- 3. the linked RBTD walk-back (AO cancel): 0 rows is a result, not an error --------------------------------------
  IF v_linked IS NOT NULL THEN
    IF public.gm_apply_update(v_lid, 'back_to_duty', v_linked->'update') = 0 THEN
      v_link_result := 'not_found';
    ELSE
      v_link_result := 'updated';
      INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
      VALUES (v_lid, v_laudit->>'from_status', v_laudit->>'to_status', (v_laudit->>'actor_id')::uuid,
              v_laudit->>'actor_role', v_laudit->>'reason');
    END IF;
  END IF;

  -- ---- 4. the parent's transition-audit row, same transaction ----------------------------------------------------------
  INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
  VALUES (v_id, v_audit->>'from_status', v_audit->>'to_status', (v_audit->>'actor_id')::uuid,
          v_audit->>'actor_role', v_audit->>'reason');

  RETURN jsonb_build_object('status', 'committed', 'linked', v_link_result);
END
$$;

REVOKE ALL ON FUNCTION public.gm_updatable_columns() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_updatable_columns() TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.gm_apply_update(uuid, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_apply_update(uuid, text, jsonb) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.gm_commit_transition(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_commit_transition(jsonb) TO authenticated, service_role;
