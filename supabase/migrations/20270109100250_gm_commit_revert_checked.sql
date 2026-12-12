-- 20270109100250_gm_commit_revert_checked.sql
--
-- An admin's REAL revert re-checks "is there a newer live movement?" inside the commit's own transaction (#1752, review round 1, R1-B1).
--
-- WHY. The single cancel / withdraw / back-to-pending reads the movement's history and the guard's newer movements in TypeScript, then sends
-- gm_commit_transition in a SEPARATE request. gm_commit_transition compares only the guard's status and store under the guard's row lock, so a newer
-- movement committed between the two requests that leaves the guard in the same state (a second order to the same store, a second sick leave) is not
-- seen, and the old movement's revert then writes its prior state over a live newer one. The check has to run under the guard's lock, in the same
-- transaction as the commit.
--
-- WHAT THIS FILE DOES. public.gm_commit_revert_checked(p jsonb) RETURNS jsonb, NEW, following gm_cancel_loan_safely (20261118120100): it does not restate
-- gm_commit_transition. Steps, in lock order (guard employees row, then movement rows):
--   1. actor gate: auth.uid() IS NOT NULL AND is_active_user() AND is_admin_tier(), else 42501;
--   2. the payload must name a movement id (p->>'id') and a guard (p->'employee'->>'id'), else 22023;
--   3. lock the guard's employees row FOR UPDATE (P0002 when missing / RLS-hidden: the same answer gm_commit_transition gives);
--   3b. (round 2, R2-B1) lock the MOVEMENT row FOR UPDATE (lock order: guard employees row, then movement rows) and, when the plan carries
--      p.expected_movement (movement_type, detachment_id, borrowed_to_detachment_id, guard_id) (the record the app's history check and plan were built
--      from), compare it with the locked row: any difference answers status conflict, reason record_edited, current_status and
--      current_detachment_id, and writes nothing (the app maps it to its record-edited stop). A report edit can no longer land between the app's read
--      and this commit unseen;
--   4. read the locked movement. When it is applied, look for a NEWER LIVE movement of the same guard: another row of the guard with
--      applied_to_status, review_status not cancelled / withdrawn, applied later. (R2-B2) When BOTH rows carry applied_seq (20270109100240, taken at
--      row-write time under the guard's lock) the higher one was applied later. Otherwise a movement's application time is its latest apply event in
--      guard_movement_audit (an insert with applied_to_status true, or an update taking it false -> true), else reviewed_at, else created_at; ties by
--      created_at then id. (changed_at is the START of the writing transaction, so overlapping applications can be stamped backwards: why the sequence.) This is the SAME rule as bulk_undo_guard_movement_rows (20270109100300) and newerLiveMovement in
--      lib/movements/status-transitions.ts. A hit returns  "status":"conflict","reason":"newer_movement","newer_type","newer_date",
--      "current_status","current_detachment_id"} and writes nothing (fixed keys, no database text);
--   5. otherwise RETURN public.gm_commit_transition(p) in the same transaction (its own locks are re-entrant); every reply passes through unchanged.
-- Only the TypeScript revert of an admin (a real revert, not the record-only retry, not the loan safe cancel) calls it. SECURITY INVOKER (RLS judges
-- every read and write; the wrapper adds no privilege), SET search_path = public, pg_temp, lock_timeout 5s, REVOKE ALL FROM PUBLIC, anon, authenticated,
-- service_role; GRANT EXECUTE TO authenticated.
--
-- LIVE ORDER. Apply BEFORE the merge, together with 20270109100200 and 20270109100240, which must come first: this function reads applied_seq (owner go; dry run first inside begin; ... rollback;; never supabase db push): the
-- new application calls this function for every admin revert, so it must exist from the first request. Old application against the new function:
-- nothing calls it, nothing changes. Effect checks (never the ledger): one overload of gm_commit_revert_checked, prosecdef false, provolatile v,
-- proconfig  search_path=public, pg_temp, lock_timeout=5s , EXECUTE for authenticated only (no anon / service_role / PUBLIC entry in proacl).
-- ROLLBACK (revert the application commit FIRST): DROP FUNCTION IF EXISTS public.gm_commit_revert_checked(jsonb);
--
-- replay-ok: the closing DO block reads only pg_catalog entries this migration has just created; it holds on a from-zero replay exactly as on production.

CREATE OR REPLACE FUNCTION public.gm_commit_revert_checked(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_mid        uuid;
  v_guard      uuid;
  v_created    timestamptz;
  v_seq        bigint;
  v_rev        timestamptz;
  v_applied    boolean;
  v_at         timestamptz;
  v_cur_status text;
  v_cur_det    uuid;
  v_ntype      text;
  v_ndate      date;
  v_mtype      text;
  v_mdet       uuid;
  v_mborrow    uuid;
  v_mguard     uuid;
  v_exp        jsonb := p->'expected_movement';
BEGIN
  IF auth.uid() IS NULL OR NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION 'gm_commit_revert_checked: not authorized' USING ERRCODE = '42501';
  END IF;
  IF p IS NULL OR jsonb_typeof(p) IS DISTINCT FROM 'object' OR jsonb_typeof(p->'employee') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'gm_commit_revert_checked: the payload must be a commit plan with an employee object' USING ERRCODE = '22023';
  END IF;
  v_mid := (p->>'id')::uuid;
  v_guard := (p->'employee'->>'id')::uuid;
  IF v_mid IS NULL OR v_guard IS NULL THEN
    RAISE EXCEPTION 'gm_commit_revert_checked: the payload must name a movement and a guard' USING ERRCODE = '22023';
  END IF;

  -- lock order: the guard's employees row first, then the movement rows (gm_commit_transition's own order)
  SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gm_commit_revert_checked: the guard record was not updated' USING ERRCODE = 'P0002';
  END IF;

  -- R2-B1 lock order: the movement row is locked AFTER the guard's employees row. A report edit that committed after the app read the record is seen
  -- here: the plan was built from the tuple in p.expected_movement, and a locked row that differs means the record was edited (nothing is written).
  SELECT r.created_at, r.reviewed_at, r.applied_to_status, r.movement_type, r.detachment_id, r.borrowed_to_detachment_id, r.guard_id, r.applied_seq
    INTO v_created, v_rev, v_applied, v_mtype, v_mdet, v_mborrow, v_mguard, v_seq
    FROM public.guard_movement_reports r WHERE r.id = v_mid FOR UPDATE;
  IF FOUND AND jsonb_typeof(v_exp) = 'object'
     AND (v_mtype IS DISTINCT FROM (v_exp->>'movement_type')
          OR v_mdet::text IS DISTINCT FROM (v_exp->>'detachment_id')
          OR v_mborrow::text IS DISTINCT FROM (v_exp->>'borrowed_to_detachment_id')
          OR v_mguard::text IS DISTINCT FROM (v_exp->>'guard_id')
          -- R3-B1: the apply order of the application the plan was built from. A report sent back to pending, moved elsewhere and acknowledged again
          -- leaves every field above unchanged but takes a new applied_seq (a legacy NULL that was re-applied is caught too: IS DISTINCT FROM).
          -- R4-B1: the key must be present (a plan without it skipped this comparison: fail closed); an explicit JSON null still matches a NULL row.
          OR NOT (v_exp ? 'applied_seq')
          OR v_seq::text IS DISTINCT FROM (v_exp->>'applied_seq')) THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'record_edited', 'current_status', v_cur_status, 'current_detachment_id', v_cur_det);   -- nothing was written
  END IF;
  IF FOUND AND v_applied IS TRUE AND v_created IS NOT NULL THEN
    SELECT coalesce(max(au.changed_at), v_rev, v_created) INTO v_at
      FROM public.guard_movement_audit au
     WHERE au.movement_id = v_mid
       AND ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
            OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'));
    SELECT o.movement_type, o.effective_date INTO v_ntype, v_ndate
      FROM public.guard_movement_reports o
      CROSS JOIN LATERAL (
        SELECT coalesce((SELECT max(au.changed_at) FROM public.guard_movement_audit au
                          WHERE au.movement_id = o.id
                            AND ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                                 OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))),
                        o.reviewed_at, o.created_at) AS t) a
     WHERE o.guard_id = v_guard AND o.id <> v_mid AND o.applied_to_status = true
       AND o.review_status NOT IN ('cancelled', 'withdrawn')
       AND (CASE WHEN o.applied_seq IS NOT NULL AND v_seq IS NOT NULL THEN o.applied_seq > v_seq   -- R2-B2: both carry the apply order: it decides
               ELSE a.t > v_at OR (a.t = v_at AND (o.created_at > v_created OR (o.created_at = v_created AND o.id > v_mid))) END)
     ORDER BY o.applied_seq DESC NULLS LAST, a.t DESC, o.created_at DESC, o.id DESC
     LIMIT 1;
    IF FOUND THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'newer_movement', 'newer_type', v_ntype, 'newer_date', v_ndate,
                                'current_status', v_cur_status, 'current_detachment_id', v_cur_det);   -- nothing was written
    END IF;
  END IF;

  RETURN public.gm_commit_transition(p);
END
$$;

COMMENT ON FUNCTION public.gm_commit_revert_checked(jsonb) IS
  'An admin''s real revert (#1752, R1-B1): locks the guard employees row, re-checks under that lock that no NEWER LIVE movement of the guard was applied after this one (applied_seq when both rows carry it, else the latest apply event in guard_movement_audit, else reviewed_at, else created_at; ties by created_at then id), and only then returns gm_commit_transition(p) in the same transaction. A newer movement ->  "status":"conflict","reason":"newer_movement",... , nothing written. SECURITY INVOKER, lock_timeout 5s, EXECUTE for authenticated only.';

REVOKE ALL ON FUNCTION public.gm_commit_revert_checked(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_commit_revert_checked(jsonb) TO authenticated;

-- replay-ok: reads the catalog only (pg_proc, aclexplode); no table rows are counted.
DO $verify_commit_revert_checked$
DECLARE
  v_fn constant regprocedure := 'public.gm_commit_revert_checked(jsonb)'::regprocedure;
  problems text[] := ARRAY[]::text[];
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'gm_commit_revert_checked' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    problems := problems || 'gm_commit_revert_checked has more than one overload'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn
               AND NOT (NOT p.prosecdef AND p.provolatile = 'v' AND p.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'])) THEN
    problems := problems || 'not SECURITY INVOKER VOLATILE with search_path=public, pg_temp and lock_timeout=5s'::text;
  END IF;
  IF NOT has_function_privilege('authenticated', v_fn, 'EXECUTE') OR has_function_privilege('service_role', v_fn, 'EXECUTE')
     OR has_function_privilege('anon', v_fn, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_fn AND x.grantee = 0) THEN
    problems := problems || 'not EXECUTE-able by authenticated only'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'gm_commit_revert_checked postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_commit_revert_checked$;
