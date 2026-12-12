-- Undoing a vacation, a swap / consecutive day-off or a transfer keeps what a NEWER request still holds today (#3116, and #3124: a late-posted consecutive day-off hides a newer swap).
--
-- BEFORE: gm_dayoff_restore_target (20270124100000) knew only swap / consecutive requests. Undoing a vacation while a newer vacation covers today, a swap while a later vacation holds the guard, a vacation or
-- transfer while a newer swap runs, or a transfer older than a newer transfer put the guard on duty (or back at the old store) over a request that is still approved and applied.
-- NOW (plan v2.2, owner decisions D1-D4 2026-12-08): the guard keeps the status of the LATEST still-holding other request of the guard, in the order the linked movements were applied (gm_movement_applied_after, the
-- #2703 order), and the store a newer approved transfer set. A holder: vacation / consecutive covering today, a swap whose movement runs today, a transfer (duty); a Movements-page entry applied after a holder switches
-- it off (D4), except an ENDED standalone day-off entry (a swap before today, a consecutive day-off whose second day is before today), which owns nothing (#3115 R3-B1). Requests only (D2): other Movements-page entries as holders are #3291.
--   1. gm_movement_applied_after (NEW)   2. gm_dayoff_restore_target (replaced: status)   3. gm_transfer_undo_keeps_store (NEW: store)
--   4. gm_revert_request_restoring_guard (replaced): the guard is locked FIRST, ONE statement reads the status and the store decision, the licence issuer (NOT replaced, md5 asserted) is called on the duty path only
--      with the decided store; branches a-d. The three statements an open sibling PR strpos-checks keep their text and order.
--
-- KNOWN LIMITS: (a) a Movements-page entry applied after a holder switches it off (duty) and never becomes a holder itself (#3291); (b) an undo never puts an on-duty guard on leave; (c) Movements-page entries of any kind
-- other than #3115's standalone swap (and that one for a vacation / transfer undo): #3291; (d) a holder whose movement was edited by hand into another type is judged by its request type; (e) ledger, fails closed:
-- a store move while on leave supersedes the leave's live ledger row (a later return to duty of an expired-licence guard then needs the override), and a kept holder may own no ledger row of its own;
-- (f) residual race, fails closed: ANY unlocked change of the status helper's inputs between the decision and the issuer's own read on the duty path can only produce a refusal or an EWL01, never a leave written after a
-- duty judgement; (g) chained out-of-order transfer undo: the undo of T1 keeps C, a later undo of T2 restores T2's home B (same as before).
--
-- ONE transaction. Applied verbatim after the owner's merge (auto-apply); afterwards read-only: md5(prosrc) of the four bodies equal the values in the postcondition, prosecdef false, EXECUTE grants, the issuer md5 unchanged;
-- counts only, no repair: guards on duty today with an approved materialized vacation covering today; guards whose store differs from their latest live approved transfer. Rollback: owner script beside the plan notes.
SET LOCAL lock_timeout = '5s';


-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_undo_leave_keeps_newer$
DECLARE
  v_md5 text;
BEGIN
  IF to_regprocedure('public.gm_dayoff_restore_target(uuid,uuid,uuid,boolean)') IS NULL THEN RAISE EXCEPTION 'undo_leave_keeps_newer: the status helper is missing (nothing changed)'; END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_dayoff_restore_target(uuid,uuid,uuid,boolean)');
  IF v_md5 NOT IN ('19ef86d806a1bf2dc1579d50fb06f187', 'e221b340e3731bb6fd9eba95016a0b63') THEN RAISE EXCEPTION 'undo_leave_keeps_newer: the status helper is not the 20270124100000 body (md5 %), nothing was touched', v_md5; END IF;
  IF to_regprocedure('public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)') IS NULL THEN RAISE EXCEPTION 'undo_leave_keeps_newer: the wrapper is missing (nothing changed)'; END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)');
  IF v_md5 NOT IN ('cd05227d85937a5aa7d4d0f2f1f47cfa', '2c09e788867b93c5eea8afd563ac5c3d') THEN RAISE EXCEPTION 'undo_leave_keeps_newer: the wrapper is not the 20270122110300 body (md5 %), nothing was touched', v_md5; END IF;
  IF to_regprocedure('public.licence_grant_reversal_request(uuid,uuid,uuid,boolean,boolean,text,text)') IS NULL THEN RAISE EXCEPTION 'undo_leave_keeps_newer: the issuer is missing (nothing changed)'; END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.licence_grant_reversal_request(uuid,uuid,uuid,boolean,boolean,text,text)');
  IF v_md5 <> '054413a328a85c8851698a75695eb260' THEN RAISE EXCEPTION 'undo_leave_keeps_newer: the licence issuer is not the 20270117100800 body (md5 %): this change relies on it staying as it is', v_md5; END IF;
  IF to_regprocedure('public.gm_movement_applied_after(uuid,uuid)') IS NOT NULL AND (SELECT md5(prosrc) FROM pg_proc WHERE oid = to_regprocedure('public.gm_movement_applied_after(uuid,uuid)')) <> '7fd8a12f0a28db74bec3b25861ed1f3f' THEN RAISE EXCEPTION 'undo_leave_keeps_newer: gm_movement_applied_after exists with another body'; END IF;
  IF to_regprocedure('public.gm_transfer_undo_keeps_store(uuid,uuid)') IS NOT NULL AND (SELECT md5(prosrc) FROM pg_proc WHERE oid = to_regprocedure('public.gm_transfer_undo_keeps_store(uuid,uuid)')) <> '13ea2252c3af889f92528bfdf78b1f30' THEN RAISE EXCEPTION 'undo_leave_keeps_newer: gm_transfer_undo_keeps_store exists with another body'; END IF;
END
$guard_undo_leave_keeps_newer$;

CREATE OR REPLACE FUNCTION public.gm_movement_applied_after(p_a uuid, p_b uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE
           WHEN am.id IS NULL THEN false
           WHEN bm.id IS NULL THEN true
           WHEN am.applied_seq IS NOT NULL AND bm.applied_seq IS NOT NULL THEN am.applied_seq > bm.applied_seq
           WHEN am.applied_seq IS NOT NULL OR bm.applied_seq IS NOT NULL THEN am.applied_seq IS NOT NULL   -- #2703: exactly one is stamped: the stamped application followed the unstamped one
           ELSE aa.t > ba.t OR (aa.t = ba.t AND (am.created_at > bm.created_at OR (am.created_at = bm.created_at AND am.id > bm.id)))
         END
  FROM   (SELECT 1) one
  LEFT   JOIN public.guard_movement_reports am ON am.id = p_a
  LEFT   JOIN public.guard_movement_reports bm ON bm.id = p_b
  LEFT   JOIN LATERAL (
           SELECT COALESCE((SELECT max(au.changed_at) FROM public.guard_movement_audit au
                             WHERE au.movement_id = am.id
                               AND ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                                    OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))),
                           am.reviewed_at, am.created_at) AS t) aa ON true
  LEFT   JOIN LATERAL (
           SELECT COALESCE((SELECT max(au.changed_at) FROM public.guard_movement_audit au
                             WHERE au.movement_id = bm.id
                               AND ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                                    OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))),
                           bm.reviewed_at, bm.created_at) AS t) ba ON true;
$function$;

REVOKE ALL ON FUNCTION public.gm_movement_applied_after(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_movement_applied_after(uuid, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION public.gm_movement_applied_after(uuid, uuid) IS 'True when movement a was applied after movement b (#3116): the canonical #2703 order: both stamped, applied_seq; exactly one stamped, the stamped one; neither, the latest apply event in guard_movement_audit (insert applied, or update not-applied to applied), else reviewed_at, else created_at, ties created_at then id. b missing: true; a missing: false. SECURITY INVOKER, STABLE.';

CREATE OR REPLACE FUNCTION public.gm_dayoff_restore_target(p_guard_id uuid, p_request_id uuid, p_restore_det uuid, p_restore_det_given boolean)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH b AS (
    SELECT e.id AS gid, s.id AS sid, s.request_type AS stype, s.materialized_movement_id AS smid, e.status AS est
    FROM   public.employees e
    JOIN   public.guard_requests s ON s.id = p_request_id AND s.subject_guard_id = e.id
    WHERE  e.id = p_guard_id
    AND    e.status IN ('swap_day_off', 'consecutive_day_off', 'on_vacation_leave')
    AND    CASE WHEN s.request_type = 'transfer' THEN COALESCE(p_restore_det_given, false) AND p_restore_det IS NOT DISTINCT FROM s.detachment_id
                ELSE NOT COALESCE(p_restore_det_given, false) OR p_restore_det IS NOT DISTINCT FROM e.detachment_id END
  ), h AS (
    SELECT nm.id AS mid,
           CASE n.request_type WHEN 'vacation_leave' THEN 'on_vacation_leave' WHEN 'consecutive_day_off' THEN 'consecutive_day_off' WHEN 'swap_day_off' THEN 'swap_day_off' END AS st
    FROM   b
    JOIN   public.guard_requests n ON n.subject_guard_id = b.gid AND n.id <> b.sid AND n.status = 'approved'
    JOIN   public.guard_movement_reports nm ON nm.id = n.materialized_movement_id
    WHERE  nm.id IS DISTINCT FROM b.smid AND nm.guard_id = b.gid AND nm.applied_to_status AND nm.review_status NOT IN ('cancelled', 'withdrawn')
    AND    CASE n.request_type
             WHEN 'vacation_leave'       THEN n.start_date <= public.licence_posting_today() AND n.end_date >= public.licence_posting_today()
             WHEN 'consecutive_day_off'  THEN n.start_date <= public.licence_posting_today() AND n.start_date + 1 >= public.licence_posting_today()
             WHEN 'swap_day_off'         THEN nm.effective_date <= public.licence_posting_today() AND nm.effective_date > public.licence_posting_today() - 1
             WHEN 'transfer'             THEN true
             ELSE false END
    AND    NOT EXISTS (
                   SELECT 1 FROM public.guard_movement_reports x
                   WHERE  x.guard_id = b.gid AND x.applied_to_status AND x.review_status NOT IN ('cancelled', 'withdrawn') AND x.duplicate_of IS NULL
                   AND    x.id IS DISTINCT FROM b.smid
                   AND    NOT (x.movement_type = 'swap_day_off' AND x.effective_date < public.licence_posting_today())                                -- v2.2a: an ENDED standalone day-off entry owns nothing, so it switches nothing off (#3115 R3-B1)
                   AND    NOT (x.movement_type = 'consecutive_day_off' AND x.effective_date + 1 < public.licence_posting_today())
                   AND    NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id AND o.status = 'approved')
                   AND    (NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id)
                           OR EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS DISTINCT FROM x.applied_seq))
                   AND    NOT EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS NOT DISTINCT FROM x.applied_seq)
                   AND    public.gm_movement_applied_after(x.id, nm.id))
  )
  SELECT CASE
           WHEN b.est = 'swap_day_off' AND b.stype IN ('swap_day_off', 'consecutive_day_off') AND EXISTS (
                   SELECT 1 FROM public.guard_movement_reports smv
                   WHERE  smv.guard_id = b.gid AND smv.applied_to_status AND smv.review_status NOT IN ('cancelled', 'withdrawn') AND smv.duplicate_of IS NULL
                   AND    smv.id IS DISTINCT FROM b.smid
                   AND    smv.movement_type = 'swap_day_off' AND smv.effective_date <= public.licence_posting_today() AND smv.effective_date > public.licence_posting_today() - 1
                   AND    NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = smv.id AND o.status = 'approved')
                   AND    (NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = smv.id)
                           OR EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = smv.id AND k.applied_seq IS DISTINCT FROM smv.applied_seq))
                   AND    NOT EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = smv.id AND k.applied_seq IS NOT DISTINCT FROM smv.applied_seq)
                   AND    public.gm_movement_applied_after(smv.id, b.smid)
                   AND    NOT EXISTS (SELECT 1 FROM h WHERE public.gm_movement_applied_after(h.mid, smv.id))   -- R1-B1: a holder applied after the standalone swap is the latest, so the swap does not win
                   AND    NOT EXISTS (
                   SELECT 1 FROM public.guard_movement_reports x
                   WHERE  x.guard_id = b.gid AND x.applied_to_status AND x.review_status NOT IN ('cancelled', 'withdrawn') AND x.duplicate_of IS NULL
                   AND    x.id IS DISTINCT FROM b.smid
                   AND    NOT (x.movement_type = 'swap_day_off' AND x.effective_date < public.licence_posting_today())                                -- v2.2a: an ENDED standalone day-off entry owns nothing, so it switches nothing off (#3115 R3-B1)
                   AND    NOT (x.movement_type = 'consecutive_day_off' AND x.effective_date + 1 < public.licence_posting_today())
                   AND    x.id <> smv.id
                   AND    NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id AND o.status = 'approved')
                   AND    (NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id)
                           OR EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS DISTINCT FROM x.applied_seq))
                   AND    NOT EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS NOT DISTINCT FROM x.applied_seq)                                                                   -- R2-B1: the same D4 switch-off the holders get: a later live standalone entry (a return to duty) ends the swap
                   AND    public.gm_movement_applied_after(x.id, smv.id)))
           THEN 'swap_day_off'
           ELSE (SELECT h.st FROM h WHERE NOT EXISTS (SELECT 1 FROM h h2 WHERE h2.mid <> h.mid AND public.gm_movement_applied_after(h2.mid, h.mid)) LIMIT 1)
         END
  FROM   b;
$function$;

REVOKE ALL ON FUNCTION public.gm_dayoff_restore_target(uuid, uuid, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_dayoff_restore_target(uuid, uuid, uuid, boolean) TO authenticated, service_role;
COMMENT ON FUNCTION public.gm_dayoff_restore_target(uuid, uuid, uuid, boolean) IS 'Where the undo of a vacation, swap, consecutive day-off or transfer sends a guard who is on leave (#2795, #2964, #3115, #3116, #3124): the status of the LATEST still-holding other request of the guard (approved, its movement live and applied; vacation / consecutive covers today, swap runs today by its movement, a transfer always and then duty = NULL), a holder being switched off by a Movements-page entry applied after it; a standalone swap movement applied after an undone swap / consecutive day-off keeps swap_day_off (#3115). NULL = no holder: the undo goes on duty. A transfer must name its own home store with the flag on. SECURITY INVOKER, STABLE: read by gm_revert_request_restoring_guard and licence_grant_reversal_request.';

CREATE OR REPLACE FUNCTION public.gm_transfer_undo_keeps_store(p_guard_id uuid, p_request_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM   public.guard_requests s
    JOIN   public.guard_requests n ON n.subject_guard_id = s.subject_guard_id AND n.id <> s.id AND n.request_type = 'transfer' AND n.status = 'approved'
    JOIN   public.guard_movement_reports nm ON nm.id = n.materialized_movement_id
    WHERE  s.id = p_request_id AND s.subject_guard_id = p_guard_id AND s.request_type = 'transfer'
    AND    nm.guard_id = p_guard_id AND nm.applied_to_status AND nm.review_status NOT IN ('cancelled', 'withdrawn')
    AND    nm.id IS DISTINCT FROM s.materialized_movement_id
    AND    public.gm_movement_applied_after(nm.id, s.materialized_movement_id));
$function$;

REVOKE ALL ON FUNCTION public.gm_transfer_undo_keeps_store(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_transfer_undo_keeps_store(uuid, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION public.gm_transfer_undo_keeps_store(uuid, uuid) IS 'True when the request is a transfer of the guard and another transfer of the guard is approved, its movement live and applied after this one (#3116): a later transfer superseded this placement, so the undo keeps the guard store. SECURITY INVOKER, STABLE.';

CREATE OR REPLACE FUNCTION public.gm_revert_request_restoring_guard(p_request_id uuid, p_from_status text, p_update jsonb, p_audit jsonb, p_guard_id uuid, p_restore_det uuid, p_restore_det_given boolean, p_unassign_if_store_closed boolean DEFAULT false, p_licence_override_reason text DEFAULT NULL, p_expected_movement_id uuid DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_to    text;
  v_key   text;
  v_set   text;
  v_rows  integer;
  v_reply jsonb;
  v_mid   uuid;
  v_kept  boolean := false;
  v_lres  text;
  v_lstate text;
  v_ldate date;
  v_dst   text;
  v_bypass boolean;
  v_req   record;
  v_arole text;
  v_cs    text;
  v_cd    uuid;
  v_keep  boolean := false;
  v_conf  jsonb;
  v_unas  uuid;
BEGIN
  -- #2900 PR 0: restoring a guard and deleting the movement is a Deployment edit (the helper includes the admin tier). Before anything is read or written.
  IF NOT public.can_edit_admin_section('deployment') THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: Deployment edit access required' USING ERRCODE = '42501';
  END IF;
  IF p_request_id IS NULL OR p_from_status IS NULL OR p_guard_id IS NULL THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: request, from status and guard are required' USING ERRCODE = '22023';
  END IF;
  IF p_update IS NULL OR jsonb_typeof(p_update) <> 'object' OR p_audit IS NULL OR jsonb_typeof(p_audit) <> 'object' THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: update and audit must be JSON objects' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_update) AS k
   WHERE k <> ALL (ARRAY['status', 'approved_at', 'approved_by', 'cancelled_at', 'cancelled_by', 'cancelled_actor_role']) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: column "%" is not updatable', v_key USING ERRCODE = '22023';
  END IF;
  v_to := p_update->>'status';
  IF NOT COALESCE((p_from_status, v_to) IN (('pending', 'cancelled'), ('flagged', 'cancelled'), ('approved', 'cancelled'), ('approved', 'pending')), false) THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: % -> % is not a reverting transition', p_from_status, v_to USING ERRCODE = '22023';
  END IF;
  -- #2647 (B): a service key bypasses employee / request RLS, so a session that names a user must BE an active admin before anything is written, and the audit actor must be that
  -- user (the audit policy's actor_id = auth.uid(), restated). The Deployment-edit gate above already refused every caller that is not an active admin-tier editor, a named key included. The system is an allowlist (#2647 PR A R2-B1: claims alone never make the system): the owner roles, or service_role with
  -- no user sub and claims that are absent or say service_role. A signed-in caller (authenticated) is judged by employee RLS and the audit policy as before; an ordinary filer's cancel
  -- stays on guard_request_transition (no employee write).
  v_bypass := current_user <> 'authenticated'
              AND NOT (current_user IN ('postgres', 'supabase_admin')
                       OR (current_user = 'service_role' AND auth.uid() IS NULL
                           AND (nullif(current_setting('request.jwt.claims', true), '') IS NULL
                                OR coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '') = 'service_role')));
  IF v_bypass
     AND (NOT ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()))
          OR (p_audit->>'actor_id') IS DISTINCT FROM auth.uid()::text) THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: not allowed' USING ERRCODE = '42501';
  END IF;
  -- R1-B2: the guard (and for a transfer the store) the caller names must be the request's own: the app always sends the request's subject_guard_id and, for a transfer, its detachment_id.
  -- R2-B1: the flag is the request's own too (actions.ts sends it on for a transfer only, with no store otherwise): a transfer restored with the flag off would keep the guard at the host and still lose
  -- its movement, a non-transfer with the flag on would move the guard to an unrelated store.
  -- A plain read, no lock: the employee-first lock order below is deliberate. A request this caller cannot see is left to the request UPDATE below (no row: conflict request_state).
  SELECT r.subject_guard_id, r.request_type, r.detachment_id, r.filing_supervisor_id INTO v_req FROM public.guard_requests r WHERE r.id = p_request_id;
  IF FOUND AND (v_req.subject_guard_id IS DISTINCT FROM p_guard_id
                OR p_restore_det_given IS DISTINCT FROM (v_req.request_type = 'transfer')
                OR (v_req.request_type = 'transfer' AND p_restore_det IS DISTINCT FROM v_req.detachment_id)
                OR (v_req.request_type <> 'transfer' AND p_restore_det IS NOT NULL)) THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: the guard and store must be the request''s own' USING ERRCODE = '22023';
  END IF;
  -- R1-B8: a caller that bypasses RLS gets the audit insert policy restated before anything is written (the policy judges an authenticated caller on the insert itself): no cron role, no reserved
  -- materialization wording, an admin row (the caller is an admin: checked above) or a supervisor row of the request's own filer (to_status is pending | cancelled, the request's status after its UPDATE)
  v_arole := p_audit->>'actor_role';
  IF v_bypass
     AND (coalesce(p_audit->>'reason', '') ~* '^\s*materiali[sz]ation\M'
          OR NOT ((v_arole IS NOT NULL AND v_arole NOT IN ('supervisor', 'cron'))
                  OR (v_arole = 'supervisor' AND v_to IN ('pending', 'cancelled') AND v_req.filing_supervisor_id IS NOT DISTINCT FROM auth.uid()))) THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: not allowed' USING ERRCODE = '42501';
  END IF;
  SELECT string_agg(format('%I = n.%I', k, k), ', ') INTO v_set FROM jsonb_object_keys(p_update) AS k;

  BEGIN
    -- #3116: ONE decision, read once under the guard lock and never again in this body. The guard row is locked first (the issuer below locks the same row: re-entrant, the lock order is unchanged).
    -- The status answer and the "a newer transfer keeps the store" answer come out of ONE statement (one snapshot). The issuer is reached only when the decision is duty, with the decided store.
    SELECT e.status, e.detachment_id INTO v_cs, v_cd FROM public.employees e WHERE e.id = p_guard_id FOR UPDATE;
    IF FOUND THEN
      SELECT public.gm_dayoff_restore_target(p_guard_id, p_request_id, p_restore_det, p_restore_det_given),
             (v_req.request_type IS NOT DISTINCT FROM 'transfer' AND public.gm_transfer_undo_keeps_store(p_guard_id, p_request_id))
        INTO v_dst, v_keep;
    END IF;
    -- expired-licence duty block: only the duty path is a posting (a leave write never is). The issuer derives the FINAL tuple exactly as the writers below do; a kept store is the guard's current one.
    -- Refused: nothing written, the request keeps its status.
    IF v_dst IS NULL THEN
      v_lres := public.licence_grant_reversal_request(p_request_id, p_guard_id, CASE WHEN v_keep THEN NULL ELSE p_restore_det END, CASE WHEN v_keep THEN false ELSE p_restore_det_given END, p_unassign_if_store_closed, p_licence_override_reason, 'gm_revert_request_restoring_guard');
      IF v_lres = 'refused' THEN
        SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(p_guard_id, public.licence_posting_today()) s;
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_unprovable', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());
      END IF;
    END IF;
    IF v_dst IS NOT NULL AND (v_req.request_type IS DISTINCT FROM 'transfer' OR v_keep) THEN
      -- (a) a leave status of a still-holding request: only the status is written (a leave never moves the store; a newer transfer's store is kept)
      UPDATE public.employees e SET status = v_dst WHERE e.id = p_guard_id;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows = 0 THEN
        RAISE EXCEPTION 'gm_revert_request_restoring_guard: the guard record was not updated' USING ERRCODE = 'P0002';
      END IF;
      v_reply := jsonb_build_object('status', 'restored', 'restored_status', v_dst);
    ELSIF v_dst IS NOT NULL THEN
      -- (b) a transfer undone while a still-holding leave covers today and no newer transfer exists: the guard keeps the leave and goes back to the request's home store (the closed-store rule of the inner function)
      v_conf := public.gm_closed_store_conflict(v_cs, v_cd, v_dst, p_restore_det);
      IF v_conf IS NOT NULL AND NOT COALESCE(p_unassign_if_store_closed, false) THEN
        v_reply := jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing written
      ELSE
        v_unas := CASE WHEN v_conf IS NOT NULL THEN (v_conf->>'detachment_id')::uuid END;
        UPDATE public.employees e SET status = v_dst, detachment_id = CASE WHEN v_unas IS NOT NULL THEN NULL ELSE p_restore_det END WHERE e.id = p_guard_id;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows = 0 THEN
          RAISE EXCEPTION 'gm_revert_request_restoring_guard: the guard record was not updated' USING ERRCODE = 'P0002';
        END IF;
        v_reply := jsonb_build_object('status', 'restored', 'restored_status', v_dst)
                   || CASE WHEN v_unas IS NOT NULL THEN jsonb_build_object('store_closed_unassigned', v_unas) ELSE '{}'::jsonb END;
      END IF;
    ELSIF v_keep THEN
      -- (c) duty, a newer transfer keeps the store: the inner function with the guard's own store
      v_reply := public.gm_restore_guard_after_request_revert(p_guard_id, NULL, false, p_unassign_if_store_closed);
    ELSE
      -- (d) as before
      v_reply := public.gm_restore_guard_after_request_revert(p_guard_id, p_restore_det, p_restore_det_given, p_unassign_if_store_closed);
    END IF;
    -- #3116 R3: the reply names the status the undo wrote, so a caller never re-reads it after the commit. (a) and (b) carry v_dst; the inner duty restore (c) / (d) always writes on_duty.
    IF v_dst IS NULL AND v_reply->>'status' = 'restored' THEN
      v_reply := v_reply || jsonb_build_object('restored_status', 'on_duty');
    END IF;
    -- COALESCE: a NULL reply or status must fail CLOSED (return it, change nothing); a bare NOT IN would be NULL and fall through (R2-F4)
    IF COALESCE(v_reply->>'status', '') NOT IN ('restored', 'guard_out') THEN
      RETURN v_reply;   -- refused (store_closed): nothing was written, the request keeps its status
    END IF;

    -- R2-B2 / R2-B3: the UPDATE also holds what the unlocked read above validated: the request's own guard and store (an editor's correction in between matches no row) and, as the app takes this path for
    -- linked requests only, the movement link; no row raises GM001 below, which rolls the restore back (the employee lock was taken first, the order is unchanged)
    -- R3-B1: the link must be the movement the caller read (p_expected_movement_id; a NULL matches no row): a cancel -> re-approve -> re-post in between links a NEW movement, which this restore must not delete
    -- R3-B2: the filer the supervisor-role check above judged (an editor changing it in between matches no row)
    EXECUTE format(
      'UPDATE public.guard_requests r SET %s FROM jsonb_populate_record(NULL::public.guard_requests, $1) n WHERE r.id = $2 AND r.status = $3 AND r.subject_guard_id = $4 AND r.detachment_id = $5 AND r.materialized_movement_id = $6 AND r.filing_supervisor_id IS NOT DISTINCT FROM $7', v_set)
      USING p_update, p_request_id, p_from_status, v_req.subject_guard_id, v_req.detachment_id, p_expected_movement_id, v_req.filing_supervisor_id;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_revert_request_restoring_guard: the request is not in the expected state' USING ERRCODE = 'GM001';
    END IF;

    INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (p_request_id, p_from_status, v_to, (p_audit->>'actor_id')::uuid, p_audit->>'actor_role',
            CASE WHEN v_lres = 'override' THEN concat_ws(' ', p_audit->>'reason', 'Licence override: ' || btrim(p_licence_override_reason)) ELSE p_audit->>'reason' END);

    -- X1: the guard really was restored, so the movement the request had materialized goes too, and the request forgets it, in this same
    -- transaction. A guard_out reply keeps both (the movement is the record of what happened to a guard who is no longer active). Under the caller's
    -- RLS (the Deployment editor's); a failing delete raises out of the call and rolls the restore and the request change back with it.
    IF v_reply->>'status' = 'restored' THEN
      v_mid := p_expected_movement_id;   -- R3-B1: the UPDATE above matched this link under the request's lock, so it is still the request's own
      IF v_mid IS NOT NULL THEN
        -- R1-F1: only a foreign_key_violation (an AWOL case or an arrival escalation still points at the movement) is absorbed, and only for this
        -- delete (the sub-block's implicit savepoint): the movement is kept, the revert commits, the reply says so. Anything else still rolls back all.
        v_rows := 0;
        BEGIN
          DELETE FROM public.guard_movement_reports m WHERE m.id = v_mid;
          GET DIAGNOSTICS v_rows = ROW_COUNT;
        EXCEPTION WHEN foreign_key_violation THEN
          v_kept := true;
        END;
        -- #2900 PR 0: the delete is filtered by the caller's DELETE policy; no row removed and not kept on a foreign key means the movement is still there: raise (rolls the guard restore, the request update and the audit row back)
        IF v_rows = 0 AND NOT v_kept THEN
          RAISE EXCEPTION 'gm_revert_request_restoring_guard: the movement record was not deleted' USING ERRCODE = 'P0002';
        END IF;
        IF NOT v_kept OR v_to = 'pending' THEN
          UPDATE public.guard_requests r SET materialized_movement_id = NULL WHERE r.id = p_request_id AND r.materialized_movement_id IS NOT NULL;
        END IF;
        IF v_kept THEN
          v_reply := v_reply || jsonb_build_object('movement_kept', v_mid);
        ELSIF v_rows > 0 THEN
          v_reply := v_reply || jsonb_build_object('movement_deleted', v_mid);
        END IF;
      END IF;
    END IF;

    RETURN v_reply;
  EXCEPTION WHEN SQLSTATE 'GM001' THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_state');   -- the block's writes (the restore) were rolled back
  END;
END$function$;

REVOKE ALL ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text, uuid) TO service_role, authenticated;
COMMENT ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text, uuid) IS 'Guard Request cancel / undo-approval (#1778, #2647, #3122, #3116): in ONE transaction restores the guard, applies the request guarded status UPDATE and its audit row, and deletes the request materialized movement. One decision under the guard lock: the status a still-holding newer request keeps (gm_dayoff_restore_target) and whether a newer transfer keeps the store (gm_transfer_undo_keeps_store); the licence issuer is reached on the duty path only. SECURITY INVOKER.';


DO $post_undo_leave_keeps_newer$
DECLARE
  v_bad text := '';
  r record;
  v_src text;
  f text;
BEGIN
  FOR f IN SELECT unnest(ARRAY['gm_movement_applied_after', 'gm_dayoff_restore_target', 'gm_transfer_undo_keeps_store', 'gm_revert_request_restoring_guard']) LOOP
    IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = f) <> 1 THEN v_bad := v_bad || f || ' is missing or overloaded; '; END IF;
  END LOOP;
  IF v_bad = '' THEN
    IF md5((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.gm_movement_applied_after(uuid,uuid)'))) <> '7fd8a12f0a28db74bec3b25861ed1f3f' THEN v_bad := v_bad || 'applied_after body; '; END IF;
    IF md5((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.gm_dayoff_restore_target(uuid,uuid,uuid,boolean)'))) <> 'e221b340e3731bb6fd9eba95016a0b63' THEN v_bad := v_bad || 'status helper body; '; END IF;
    IF md5((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.gm_transfer_undo_keeps_store(uuid,uuid)'))) <> '13ea2252c3af889f92528bfdf78b1f30' THEN v_bad := v_bad || 'keeps_store body; '; END IF;
    SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)');
    IF md5(v_src) <> '2c09e788867b93c5eea8afd563ac5c3d' THEN v_bad := v_bad || 'wrapper body; '; END IF;
    IF NOT (strpos(v_src, 'FOR UPDATE') > 0 AND strpos(v_src, 'FOR UPDATE') < strpos(v_src, 'gm_dayoff_restore_target(')
            AND (length(v_src) - length(replace(v_src, 'gm_dayoff_restore_target(', ''))) / length('gm_dayoff_restore_target(') = 1
            AND (length(v_src) - length(replace(v_src, 'gm_transfer_undo_keeps_store(', ''))) / length('gm_transfer_undo_keeps_store(') = 1
            AND strpos(v_src, 'licence_grant_reversal_request(') > strpos(v_src, 'gm_transfer_undo_keeps_store(')
            AND strpos(v_src, 'UPDATE public.employees e SET status = v_dst') < strpos(v_src, 'UPDATE public.guard_requests r SET %s')
            AND strpos(v_src, 'UPDATE public.guard_requests r SET %s') < strpos(v_src, 'DELETE FROM public.guard_movement_reports m WHERE m.id = v_mid')) THEN
      v_bad := v_bad || 'wrapper text order; ';
    END IF;
    FOR r IN SELECT p.proname, p.prosecdef, p.proconfig, p.oid FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
             AND p.proname IN ('gm_movement_applied_after', 'gm_dayoff_restore_target', 'gm_transfer_undo_keeps_store', 'gm_revert_request_restoring_guard') LOOP
      IF r.prosecdef THEN v_bad := v_bad || r.proname || ' is SECURITY DEFINER; '; END IF;
      IF NOT (r.proconfig @> ARRAY['search_path=public, pg_temp']) THEN v_bad := v_bad || r.proname || ' lost its search_path; '; END IF;
      IF has_function_privilege('anon', r.oid, 'EXECUTE') OR NOT has_function_privilege('authenticated', r.oid, 'EXECUTE') OR NOT has_function_privilege('service_role', r.oid, 'EXECUTE') THEN v_bad := v_bad || r.proname || ' grants; '; END IF;
      IF EXISTS (SELECT 1 FROM pg_proc p2, aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a WHERE p2.oid = r.oid AND a.grantee = 0) THEN v_bad := v_bad || r.proname || ' executable by PUBLIC; '; END IF;
    END LOOP;
    IF NOT (SELECT proconfig @> ARRAY['lock_timeout=5s'] FROM pg_proc WHERE oid = to_regprocedure('public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)')) THEN v_bad := v_bad || 'wrapper lost lock_timeout; '; END IF;
    IF md5((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('public.licence_grant_reversal_request(uuid,uuid,uuid,boolean,boolean,text,text)'))) <> '054413a328a85c8851698a75695eb260' THEN v_bad := v_bad || 'the issuer changed; '; END IF;
  END IF;
  IF v_bad <> '' THEN RAISE EXCEPTION 'undo_leave_keeps_newer postcondition failed: %', v_bad; END IF;
END
$post_undo_leave_keeps_newer$;
