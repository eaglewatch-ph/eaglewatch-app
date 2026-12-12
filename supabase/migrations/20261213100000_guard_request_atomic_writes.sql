-- #2218 + #2216 (part 1 of 2, ADDITIVE): atomic guard-request writes, the co-guard vote guards, the filer's D1 refusal.
-- Part 2 is 20261213100001_guard_request_write_policies.sql (the TIGHTENING: audit re-bind + the vote INSERT / UPDATE policies). THIS file is
-- harmless to the code live today and is applied to prod BEFORE the PR merges; part 2 is applied AFTER the merged code is deployed and drained.
--
-- THE HOLE. (#2218) Every session write that changes a guard request was TWO calls: the status / dates UPDATE, then a separate audit INSERT (and,
-- for filing and the revise, a separate vote DELETE / INSERT whose result nobody read). An admin transition could land between the two (the reason
-- #2214 R1-B1 removed the audit policy's current-status binding), an approve carried no proof of the dates / reason the admin saw (a filer edit
-- landing after the admin opened the page was approved unseen), and a revise decided "dates changed" on an unlocked read. (#2216) The co-guard
-- vote table has no DELETE policy (the revise's vote DELETE removed 0 rows silently, so the re-seed was a no-op and a stale co-guard kept their
-- row) and its INSERT / UPDATE policies admit any active user on any row and column (anyone could vote for someone else, rewrite a vote's
-- request_id / coguard_id, or seed rows for a request that is not theirs). (D1, owner 2026-11-17) A non-admin filer's cancel of a request whose
-- guard was already moved committed the status and then silently failed to put the guard back (the movement / employee writes hit admin-only
-- policies); they must go to an admin.
--
-- WHAT (this file). (1) guard_request_transition: ONE call = lock the request row FOR NO KEY UPDATE, check the expected state (status, and for an
-- approve / a revise the dates + reason the caller saw), apply an allowlisted UPDATE, write the audit row, apply the co-guard re-seed decided
-- from the LOCKED row. (2) guard_request_file: filing = request + null -> pending audit row + vote seed in one transaction. (3) helper
-- guard_request_accepts_votes (SECURITY DEFINER: a co-guard cannot read guard_requests). (4) trigger guard_request_coguard_votes_update_guard (a
-- session caller may change only vote / voted_at, and voted_at becomes now()). (5) the filer write guard's D1 change: EVERY non-admin
-- -> cancelled is refused while OLD.materialized_movement_id IS NOT NULL, whatever the source status (R2-3: a guard_out undo-approval leaves a
-- linked PENDING row). (6) the DELETE policy open_request_delete on the votes: it belongs HERE, not in part 2, because the new RPC re-seed deletes
-- votes: with the code deployed and part 2 not yet applied, no DELETE policy would leave the old rows in place and the re-insert would hit the
-- unique key (23505) and refuse every revise that changes dates. It only gives the filer / an admin the delete that the old revise code already
-- tried and that silently did nothing; it is bounded to OPEN swap / consecutive-DO requests, so decided requests keep their vote history.
-- Both RPCs are SECURITY INVOKER: RLS, the filer write guard and the audit policy stay the authority; nothing here widens what a session may write.
--
-- WHO STILL WRITES. createRequest -> guard_request_file; transitionStatus (approve / flag / un-flag / cancel without a restore) and the filer's
-- revise / edit in place -> guard_request_transition; cancel / undo-approval of a MATERIALIZED request -> gm_revert_request_restoring_guard
-- (unchanged, 20261128100000 (4)); materialize_one_request / cron_materialize_due_requests / bulk and AWOL paths are SECURITY DEFINER or
-- service_role and are untouched. voteOnRequest updates only vote (the trigger forces voted_at).
--
-- D1 / F2 SEMANTICS. Triggers cannot see "who is the filer vs an admin" for the restore path, so the RPC answers {"status":"conflict","reason":
-- "already_moved"} (nothing written) (a) for a non-admin caller (current_user = authenticated and not admin tier, the filer write guard's own
-- test) whose edge is -> cancelled while the locked row has a materialized movement, ANY source status, and (b) for ANY caller on every edge
-- LEAVING approved (-> cancelled, -> pending) while the locked row has one: the restore RPC above is the only path for those rows, because it
-- restores the guard and removes the movement with the status change. The filer write guard (trigger) enforces (a) again for a direct UPDATE.
--
-- LOCK ORDER (F3). transition / file: request row FOR NO KEY UPDATE -> (re-seed / seed) the co-guard employees rows FOR KEY SHARE (the vote
-- FK) -> audit insert (FK KEY SHARE on the request row, already ours). No cycle: the re-seed / seed only ever touches PENDING / FLAGGED
-- requests and never the request's subject guard (the filter drops it), while the guard-first writers (materialize_one_request, the restore RPC,
-- bulk apply / undo, cron) reach only approved requests or take the guard row and then the request of THEIR OWN subject. FOR KEY SHARE on
-- employees conflicts only with FOR UPDATE; none of them holds a co-guard's row FOR UPDATE while waiting for a request row, with ONE narrow
-- exception below. Bulk-undo link clear (F3 build step, checked 11-17): bulk_undo_guard_movement_rows locks its guards FOR UPDATE, deletes the
-- movement and the FK action (ON DELETE SET NULL, run as the table owner, so the filer write guard does not act) clears
-- guard_requests.materialized_movement_id. It CAN reach a pending / flagged request, but only one that still carries a link left by a guard_out
-- undo-approval (a request that was never approved has no link, and an approved one is not touched by the re-seed). A cycle needs a bulk batch
-- that holds a CO-guard of that very request FOR UPDATE while an RPC call on that request holds the request lock: Postgres then raises 40P01 to
-- one side (the app maps it, and 55P03 from lock_timeout, to the "busy, try again" sentence); nothing is written by the loser. Accepted.
-- Vote vs. closing transition (accepted, best-effort): a vote UPDATE checks the open state without a lock, so a vote racing an approve / cancel
-- can land in the same instant after it. It cannot change a decision already taken; a lock there would make every vote contend with materialize.
--
-- LOCKS: functions first (no table lock). The DDL block takes brief ACCESS EXCLUSIVE locks on guard_request_coguard_votes (trigger + policy):
-- set_config('lock_timeout','5s') INSIDE the block, so on a timeout it applied NOTHING. Re-runnable (CREATE OR REPLACE / DROP IF EXISTS). No data change.
--
-- DEPLOY ORDER. Apply this file on the owner's go BEFORE the PR merges; it is backward compatible with the code live today: the old two-call paths
-- still pass (their audit rows follow their own status write), the old revise vote DELETE now works for the filer, the old vote UPDATE only
-- changes vote (the trigger forces voted_at to now(), which the old code also writes). The only old-code effect: a filer's cancel of an
-- already-moved guard now gets the trigger's constant refusal instead of a silent half-cancel (D1, intended). Part 2 is applied after the merged
-- code is live and old in-flight calls are drained. Code rollback keeps working against this schema; the functions stay installed.
--
-- STALE COMMENT (not fixed here): 20260518101800:21-25 says the notifications INSERT policy stays open; notifications_guard_user_columns
-- (20261012100100) and the later policy changes superseded it.
--
-- HAND ROLLBACK (only on the owner's say-so; revert part 2 FIRST if it was applied, and the app before this file):
--   DROP POLICY IF EXISTS "open_request_delete" ON public.guard_request_coguard_votes;
--   DROP TRIGGER IF EXISTS guard_request_coguard_votes_update_guard ON public.guard_request_coguard_votes;
--   DROP FUNCTION IF EXISTS public.guard_request_coguard_votes_update_guard();
--   DROP FUNCTION IF EXISTS public.guard_request_accepts_votes(uuid);
--   DROP FUNCTION IF EXISTS public.guard_request_file(jsonb, uuid[]);
--   DROP FUNCTION IF EXISTS public.guard_request_transition(uuid, text, jsonb, jsonb, jsonb, uuid[]);
--   and re-run the guard_requests_filer_write_guard() body of 20261208100000 (without the OLD.materialized_movement_id clause).

-- ============================================================================================================
-- (1) guard_request_transition
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.guard_request_transition(
  p_request_id uuid,
  p_from_status text,
  p_update jsonb,
  p_audit jsonb,
  p_expected jsonb DEFAULT '{}'::jsonb,
  p_coguards uuid[] DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_uid     uuid := auth.uid();
  v_to      text;
  v_upd     jsonb;
  v_exp     jsonb;
  v_key     text;
  v_allowed text[] := ARRAY['status'];
  v_revise  boolean;
  v_snap    boolean;
  v_set     text;
  v_rows    integer;
  v_new_s   date;
  v_new_e   date;
  v_reseed  boolean := false;
  r         public.guard_requests%ROWTYPE;
BEGIN
  -- 1. arguments
  IF p_request_id IS NULL OR p_from_status IS NULL THEN
    RAISE EXCEPTION 'guard_request_transition: request and from status are required' USING ERRCODE = '22023';
  END IF;
  IF p_update IS NULL OR jsonb_typeof(p_update) <> 'object' OR p_audit IS NULL OR jsonb_typeof(p_audit) <> 'object'
     OR (p_expected IS NOT NULL AND jsonb_typeof(p_expected) <> 'object') THEN
    RAISE EXCEPTION 'guard_request_transition: update, audit and expected must be JSON objects' USING ERRCODE = '22023';
  END IF;
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'guard_request_transition: not signed in' USING ERRCODE = '42501';
  END IF;
  v_exp := COALESCE(p_expected, '{}'::jsonb);
  v_upd := p_update;
  v_to  := COALESCE(p_update->>'status', p_from_status);

  -- edge allowlist: the TS ALLOWED table plus pending -> pending (the filer's edit in place)
  IF NOT COALESCE((p_from_status, v_to) IN (('pending', 'approved'), ('pending', 'flagged'), ('pending', 'cancelled'), ('flagged', 'pending'),
                                            ('flagged', 'cancelled'), ('approved', 'pending'), ('approved', 'cancelled'), ('pending', 'pending')), false) THEN
    RAISE EXCEPTION 'guard_request_transition: % -> % is not a transition', p_from_status, v_to USING ERRCODE = '22023';
  END IF;
  v_revise := p_update ?| ARRAY['start_date', 'end_date', 'reason'];

  -- 2. key allowlist per edge
  IF v_to = 'approved' THEN v_allowed := v_allowed || ARRAY['approved_at', 'approved_by', 'admin_assigned_detachment_id']; END IF;
  IF v_to = 'flagged'  THEN v_allowed := v_allowed || ARRAY['flagged_at', 'flagged_by', 'admin_note']; END IF;
  IF v_to = 'cancelled' THEN v_allowed := v_allowed || ARRAY['cancelled_at', 'cancelled_by', 'cancelled_actor_role']; END IF;
  IF p_from_status = 'approved' AND v_to = 'pending' THEN
    v_allowed := v_allowed || ARRAY['approved_at', 'approved_by'];
    IF COALESCE(jsonb_typeof(p_update->'approved_at'), 'null') <> 'null' OR COALESCE(jsonb_typeof(p_update->'approved_by'), 'null') <> 'null' THEN
      RAISE EXCEPTION 'guard_request_transition: an undo-approval clears the approval fields' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF p_from_status = 'flagged' AND v_to = 'pending' THEN
    v_allowed := v_allowed || ARRAY['flagged_at', 'flagged_by', 'start_date', 'end_date', 'reason'];
    IF COALESCE(jsonb_typeof(p_update->'flagged_at'), 'null') <> 'null' OR COALESCE(jsonb_typeof(p_update->'flagged_by'), 'null') <> 'null' THEN
      RAISE EXCEPTION 'guard_request_transition: an un-flag clears the flag fields' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF p_from_status = 'pending' AND v_to = 'pending' THEN
    v_allowed := v_allowed || ARRAY['start_date', 'end_date', 'reason'];
    IF NOT v_revise THEN
      RAISE EXCEPTION 'guard_request_transition: an edit in place must carry start_date, end_date or reason' USING ERRCODE = '22023';
    END IF;
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_update) AS k WHERE k <> ALL (v_allowed) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'guard_request_transition: column "%" is not updatable on % -> %', v_key, p_from_status, v_to USING ERRCODE = '22023';
  END IF;
  -- server-owned values: every present, non-null *_at is now() and *_by is the caller (F5), whatever the caller sent
  FOREACH v_key IN ARRAY ARRAY['approved_at', 'flagged_at', 'cancelled_at'] LOOP
    IF COALESCE(jsonb_typeof(v_upd->v_key), 'null') <> 'null' THEN v_upd := jsonb_set(v_upd, ARRAY[v_key], to_jsonb(now())); END IF;
  END LOOP;
  FOREACH v_key IN ARRAY ARRAY['approved_by', 'flagged_by', 'cancelled_by'] LOOP
    IF COALESCE(jsonb_typeof(v_upd->v_key), 'null') <> 'null' THEN v_upd := jsonb_set(v_upd, ARRAY[v_key], to_jsonb(v_uid)); END IF;
  END LOOP;

  -- 3. expected snapshot: required on the approve edge and whenever the update carries dates / reason (a revise); a status-only un-flag needs none
  SELECT k INTO v_key FROM jsonb_object_keys(v_exp) AS k WHERE k <> ALL (ARRAY['start_date', 'end_date', 'reason', 'materialized_movement_id']) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'guard_request_transition: expected key "%" is not allowed', v_key USING ERRCODE = '22023';
  END IF;
  v_snap := v_to = 'approved' OR v_revise;
  IF v_snap AND NOT (v_exp ?& ARRAY['start_date', 'end_date', 'reason']) THEN
    RAISE EXCEPTION 'guard_request_transition: this transition needs the expected start_date, end_date and reason' USING ERRCODE = '22023';
  END IF;
  IF p_coguards IS NOT NULL AND NOT v_revise THEN
    RAISE EXCEPTION 'guard_request_transition: co-guards belong to a revise only' USING ERRCODE = '22023';
  END IF;

  -- 4. lock the request (RLS: a caller who can neither see nor update it gets not_found)
  SELECT * INTO r FROM public.guard_requests g WHERE g.id = p_request_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'not_found');
  END IF;

  -- 5. under the lock: state, then the caller's snapshot, then D1 / F2
  IF r.status <> p_from_status THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_state');
  END IF;
  IF (v_exp ? 'start_date' AND (v_exp->>'start_date')::date IS DISTINCT FROM r.start_date)
     OR (v_exp ? 'end_date' AND (v_exp->>'end_date')::date IS DISTINCT FROM r.end_date)
     OR (v_exp ? 'reason' AND NULLIF(v_exp->>'reason', '') IS DISTINCT FROM NULLIF(r.reason, ''))
     OR (v_exp ? 'materialized_movement_id' AND (v_exp->>'materialized_movement_id')::uuid IS DISTINCT FROM r.materialized_movement_id) THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_changed');
  END IF;
  IF r.materialized_movement_id IS NOT NULL
     AND ((v_to = 'cancelled' AND current_user = 'authenticated' AND NOT (SELECT public.is_admin_tier()))
          OR (p_from_status = 'approved' AND v_to IN ('cancelled', 'pending'))) THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'already_moved');
  END IF;

  -- 6. re-seed decision, from the LOCKED row
  IF v_revise AND r.request_type IN ('swap_day_off', 'consecutive_day_off') THEN
    v_new_s := CASE WHEN p_update ? 'start_date' THEN (p_update->>'start_date')::date ELSE r.start_date END;
    v_new_e := CASE WHEN p_update ? 'end_date' THEN (p_update->>'end_date')::date ELSE r.end_date END;
    v_reseed := (v_new_s, v_new_e) IS DISTINCT FROM (r.start_date, r.end_date);
    IF v_reseed AND p_coguards IS NULL THEN
      RAISE EXCEPTION 'guard_request_transition: the dates changed, so the co-guard list is required' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- 7. the guarded UPDATE (same dynamic-SET shape as gm_revert_request_restoring_guard)
  SELECT string_agg(format('%I = n.%I', k, k), ', ') INTO v_set FROM jsonb_object_keys(v_upd) AS k;
  EXECUTE format('UPDATE public.guard_requests g SET %s FROM jsonb_populate_record(NULL::public.guard_requests, $1) n WHERE g.id = $2', v_set)
    USING v_upd, p_request_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'guard_request_transition: not allowed' USING ERRCODE = '42501';
  END IF;

  IF v_reseed THEN
    DELETE FROM public.guard_request_coguard_votes v WHERE v.request_id = p_request_id;
    -- F4: ids that are no longer at the request's store, or the subject guard, are dropped (the policy refuses a forged direct insert)
    INSERT INTO public.guard_request_coguard_votes (request_id, coguard_id, vote)
    SELECT p_request_id, e.id, 'no_response'
      FROM public.employees e
     WHERE e.id = ANY (p_coguards) AND e.detachment_id = r.detachment_id AND e.id <> r.subject_guard_id;
  END IF;

  -- 8. the audit row, from / to taken from the validated transition (never from p_audit), judged by the audit policy
  INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
  VALUES (p_request_id, p_from_status, v_to, v_uid, p_audit->>'actor_role', p_audit->>'reason');

  RETURN jsonb_build_object('status', 'ok');
END
$$;

COMMENT ON FUNCTION public.guard_request_transition(uuid, text, jsonb, jsonb, jsonb, uuid[]) IS
  'Guard Request status write (#2218): in ONE transaction locks the request FOR NO KEY UPDATE, refuses a changed state (conflict request_state), a changed approve / revise snapshot (request_changed) or a moved guard (already_moved: any non-admin cancel, every edge leaving approved), applies an allowlisted UPDATE (*_at = now(), *_by = the caller), re-seeds the co-guard votes when a revise changed the dates, and writes the audit row. SECURITY INVOKER: RLS, the filer write guard and the audit policy stay the authority. lock_timeout 5s.';

REVOKE ALL ON FUNCTION public.guard_request_transition(uuid, text, jsonb, jsonb, jsonb, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.guard_request_transition(uuid, text, jsonb, jsonb, jsonb, uuid[]) TO authenticated, service_role;

-- ============================================================================================================
-- (2) guard_request_file
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.guard_request_file(p_request jsonb, p_coguards uuid[] DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_uid  uuid := auth.uid();
  v_key  text;
  v_cols text;
  v_row  jsonb;
  v_id   uuid;
BEGIN
  IF p_request IS NULL OR jsonb_typeof(p_request) <> 'object' THEN
    RAISE EXCEPTION 'guard_request_file: the request must be a JSON object' USING ERRCODE = '22023';
  END IF;
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'guard_request_file: not signed in' USING ERRCODE = '42501';
  END IF;
  -- the createRequest column set (id is generated, never the caller's)
  SELECT k INTO v_key FROM jsonb_object_keys(p_request) AS k
   WHERE k <> ALL (ARRAY['request_type', 'status', 'subject_guard_id', 'filing_supervisor_id', 'detachment_id', 'start_date', 'end_date',
                         'date_submitted', 'reason', 'location_during_leave', 'request_letter_url', 'proof_ticket_url', 'guard_address_changed',
                         'guard_new_address', 'guard_performance_rating', 'unused_recruit_benefit', 'supervisor_recommendation',
                         'supervisor_reason', 'supervisor_remarks']) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'guard_request_file: column "%" is not fileable', v_key USING ERRCODE = '22023';
  END IF;
  SELECT string_agg(format('%I', k), ', ') INTO v_cols FROM jsonb_object_keys(p_request) AS k;
  IF v_cols IS NULL THEN
    RAISE EXCEPTION 'guard_request_file: empty request' USING ERRCODE = '22023';
  END IF;

  -- F1: an explicit column list (never SELECT *), so id / filed_at / created_at defaults fire for every caller (admin tier bypasses the filer trigger)
  EXECUTE format(
    'INSERT INTO public.guard_requests (%1$s) SELECT %1$s FROM jsonb_populate_record(NULL::public.guard_requests, $1) n
     RETURNING jsonb_build_object(''id'', id, ''request_type'', request_type, ''subject_guard_id'', subject_guard_id,
       ''filing_supervisor_id'', filing_supervisor_id, ''detachment_id'', detachment_id, ''start_date'', start_date, ''end_date'', end_date, ''status'', status)', v_cols)
    INTO v_row USING p_request;
  IF v_row->>'status' IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'guard request: a new request must be pending' USING ERRCODE = '42501';
  END IF;
  v_id := (v_row->>'id')::uuid;

  -- supervisor label for every filer, admin-tier filers included (what createRequest has always written)
  INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
  VALUES (v_id, NULL, 'pending', v_uid, 'supervisor', NULL);

  IF p_coguards IS NOT NULL AND v_row->>'request_type' IN ('swap_day_off', 'consecutive_day_off') THEN
    INSERT INTO public.guard_request_coguard_votes (request_id, coguard_id, vote)
    SELECT v_id, e.id, 'no_response'
      FROM public.employees e
     WHERE e.id = ANY (p_coguards)
       AND e.detachment_id = (v_row->>'detachment_id')::uuid
       AND e.id <> (v_row->>'subject_guard_id')::uuid;
  END IF;

  RETURN v_row;
END
$$;

COMMENT ON FUNCTION public.guard_request_file(jsonb, uuid[]) IS
  'Guard Request filing (#2218): ONE transaction = the request INSERT (explicit allowlisted columns, so defaults fire), its null -> pending supervisor audit row and, for swap / consecutive-DO, the no_response vote seed (ids filtered to the request''s store, never the subject guard). Returns the new row''s id, request_type, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, status. SECURITY INVOKER: scoped_insert, the filer write guard and the audit policy judge every row. lock_timeout 5s.';

REVOKE ALL ON FUNCTION public.guard_request_file(jsonb, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.guard_request_file(jsonb, uuid[]) TO authenticated, service_role;

-- ============================================================================================================
-- (3) guard_request_accepts_votes (helper for the vote policies)
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.guard_request_accepts_votes(p_request_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM public.guard_requests r
                  WHERE r.id = p_request_id
                    AND r.status IN ('pending', 'flagged')
                    AND r.request_type IN ('swap_day_off', 'consecutive_day_off'))
$$;

COMMENT ON FUNCTION public.guard_request_accepts_votes(uuid) IS
  'True when the request is an OPEN (pending / flagged) swap or consecutive-DO request. SECURITY DEFINER because a co-guard cannot read guard_requests; it leaks only an open / closed bit for a known uuid. Used by the co-guard vote policies.';

REVOKE ALL ON FUNCTION public.guard_request_accepts_votes(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.guard_request_accepts_votes(uuid) TO authenticated, service_role;

-- ============================================================================================================
-- (4) votes column trigger (invariant #17: an INVOKER guard keys on current_user)
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.guard_request_coguard_votes_update_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  -- SECURITY DEFINER functions (current_user = their owner), service_role and postgres are not subject to this guard
  IF current_user IS DISTINCT FROM 'authenticated' THEN RETURN NEW; END IF;
  IF (to_jsonb(NEW) - 'vote' - 'voted_at') IS DISTINCT FROM (to_jsonb(OLD) - 'vote' - 'voted_at') THEN
    RAISE EXCEPTION 'co-guard vote: only the vote can be changed' USING ERRCODE = '42501';
  END IF;
  NEW.voted_at := now();
  RETURN NEW;
END
$$;

COMMENT ON FUNCTION public.guard_request_coguard_votes_update_guard() IS
  'BEFORE UPDATE guard on guard_request_coguard_votes (#2216): a signed-in session caller (current_user = authenticated) may change only vote (and voted_at, which is forced to now()); every other column must equal OLD. Definer functions, service_role and postgres are untouched.';

REVOKE ALL ON FUNCTION public.guard_request_coguard_votes_update_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_request_coguard_votes_update_guard() TO service_role;

-- ============================================================================================================
-- (5) the filer write guard (20261208100000) with ONE change: D1 / R2-3
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.guard_requests_filer_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
DECLARE
  -- the only columns a non-admin filer may change on UPDATE (an allowlist: a column added later is protected by default)
  c_free  constant text[] := ARRAY['start_date', 'end_date', 'reason', 'status', 'flagged_at', 'flagged_by', 'cancelled_at', 'cancelled_by', 'cancelled_actor_role'];
  -- INSERT allowlist: the columns createRequest writes (lib/guard-requests/actions.ts) + id; every other column must be NULL (or, for the two
  -- defaulted timestamps below, is overwritten). Columns added later are refused until listed here. The lists are written 3 times in
  -- 20261208100000 (this function, the precondition, the postcondition) and once more in this file's postcondition: keep the copies in step.
  c_ins_free constant text[] := ARRAY['id', 'request_type', 'status', 'subject_guard_id', 'filing_supervisor_id', 'detachment_id', 'start_date', 'end_date',
                                      'date_submitted', 'reason', 'location_during_leave', 'request_letter_url', 'proof_ticket_url', 'guard_address_changed',
                                      'guard_new_address', 'guard_performance_rating', 'unused_recruit_benefit', 'supervisor_recommendation',
                                      'supervisor_reason', 'supervisor_remarks'];
  -- defaulted timestamps: not the caller's to choose, forced to now() below
  c_ins_now  constant text[] := ARRAY['filed_at', 'created_at'];
  c_msg   constant text := 'guard request: this change is reserved for an administrator';
  v_uid   uuid;
BEGIN
  -- SECURITY DEFINER functions (current_user = their owner), service_role and postgres are not subject to this guard (invariant #17)
  IF current_user IS DISTINCT FROM 'authenticated' THEN RETURN NEW; END IF;
  IF (SELECT public.is_admin_tier()) THEN RETURN NEW; END IF;
  v_uid := (SELECT auth.uid());

  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'pending'
       OR EXISTS (SELECT 1 FROM jsonb_each(to_jsonb(NEW) - c_ins_free - c_ins_now) AS e WHERE e.value <> 'null'::jsonb) THEN
      RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
    END IF;
    NEW.filed_at   := now();
    NEW.created_at := now();
    RETURN NEW;
  END IF;

  -- UPDATE: every column outside the allowlist must be exactly as it was
  IF (to_jsonb(NEW) - c_free) IS DISTINCT FROM (to_jsonb(OLD) - c_free) THEN
    RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status = 'flagged' AND NEW.status = 'pending' THEN
      -- resubmit: the flag is wiped, nothing about a cancel changes
      IF NEW.flagged_at IS NOT NULL OR NEW.flagged_by IS NOT NULL
         OR (NEW.cancelled_at, NEW.cancelled_by, NEW.cancelled_actor_role) IS DISTINCT FROM (OLD.cancelled_at, OLD.cancelled_by, OLD.cancelled_actor_role) THEN
        RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
      END IF;
    ELSIF NEW.status = 'cancelled' AND OLD.status IN ('pending', 'flagged', 'approved') THEN
      -- the filer's own cancel: stamped with the caller and the supervisor role; the flag fields are left alone.
      -- D1 / R2-3 (owner 2026-11-17): refused while the request still carries a materialized movement, whatever the source status (a guard_out
      -- undo-approval leaves a linked PENDING row): the guard must be put back by an administrator's cancel (restore RPC).
      IF NEW.cancelled_at IS NULL OR NEW.cancelled_by IS DISTINCT FROM v_uid OR NEW.cancelled_actor_role IS DISTINCT FROM 'supervisor'
         OR (NEW.flagged_at, NEW.flagged_by) IS DISTINCT FROM (OLD.flagged_at, OLD.flagged_by)
         OR OLD.materialized_movement_id IS NOT NULL THEN
        RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
    END IF;
  ELSIF (NEW.flagged_at, NEW.flagged_by, NEW.cancelled_at, NEW.cancelled_by, NEW.cancelled_actor_role)
        IS DISTINCT FROM (OLD.flagged_at, OLD.flagged_by, OLD.cancelled_at, OLD.cancelled_by, OLD.cancelled_actor_role) THEN
    -- no status change: the flag / cancel stamps cannot move on their own
    RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
  END IF;

  -- dates and reason are the filer's to edit only while the request is still open
  IF (NEW.start_date, NEW.end_date, NEW.reason) IS DISTINCT FROM (OLD.start_date, OLD.end_date, OLD.reason)
     AND OLD.status NOT IN ('pending', 'flagged') THEN
    RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END
$fn$;

COMMENT ON FUNCTION public.guard_requests_filer_write_guard() IS
  'BEFORE INSERT OR UPDATE guard on guard_requests (#2166 addendum A, D1 #2218): a signed-in non-admin-tier caller (current_user = authenticated) may only file a pending request (the columns the createRequest action writes only; filed_at and created_at are forced to now()) and only edit dates / reason, resubmit a flagged request or cancel a request that has NO materialized movement (a moved guard is put back by an administrator); approval, admin and materialization columns are admin / definer only. SECURITY INVOKER, search_path empty; definer functions, service_role and postgres are untouched.';

REVOKE ALL ON FUNCTION public.guard_requests_filer_write_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_requests_filer_write_guard() TO service_role;

-- ============================================================================================================
-- (6) DDL block: votes trigger + DELETE policy (lock_timeout inside the block)
-- ============================================================================================================
DO $ddl$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  DROP TRIGGER IF EXISTS guard_request_coguard_votes_update_guard ON public.guard_request_coguard_votes;
  CREATE TRIGGER guard_request_coguard_votes_update_guard
    BEFORE UPDATE ON public.guard_request_coguard_votes
    FOR EACH ROW EXECUTE FUNCTION public.guard_request_coguard_votes_update_guard();

  -- DELETE: the filer of the request or an admin-tier user, and only while the request is open (the open condition sits OUTSIDE the OR, so an
  -- admin cannot wipe the vote history of a decided request either)
  DROP POLICY IF EXISTS "open_request_delete" ON public.guard_request_coguard_votes;
  CREATE POLICY "open_request_delete" ON public.guard_request_coguard_votes
    FOR DELETE TO authenticated
    USING (
      (SELECT public.is_active_user())
      AND public.guard_request_accepts_votes(request_id)
      AND (
        (SELECT public.is_admin_tier())
        OR EXISTS (SELECT 1 FROM public.guard_requests r
                    WHERE r.id = guard_request_coguard_votes.request_id
                      AND r.filing_supervisor_id = (SELECT auth.uid()))
      )
    );
END
$ddl$;

-- ============================================================================================================
-- Postcondition
-- ============================================================================================================
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_cols   text;
  f        record;
BEGIN
  FOR f IN
    SELECT p.oid, p.proname, p.prosecdef, p.proconfig, p.proacl, p.prosrc
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proname IN ('guard_request_transition', 'guard_request_file', 'guard_request_accepts_votes',
                         'guard_request_coguard_votes_update_guard', 'guard_requests_filer_write_guard')
  LOOP
    IF f.proname IN ('guard_request_transition', 'guard_request_file') THEN
      IF f.prosecdef THEN problems := problems || format('%s must be SECURITY INVOKER', f.proname)::text; END IF;
      IF NOT (f.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s']) THEN
        problems := problems || format('%s must carry search_path=public, pg_temp and lock_timeout=5s', f.proname)::text;
      END IF;
      IF NOT has_function_privilege('authenticated', f.oid, 'EXECUTE') OR NOT has_function_privilege('service_role', f.oid, 'EXECUTE')
         OR has_function_privilege('anon', f.oid, 'EXECUTE') THEN
        problems := problems || format('%s ACL is wrong (authenticated + service_role yes, anon no)', f.proname)::text;
      END IF;
    ELSIF f.proname = 'guard_request_accepts_votes' THEN
      IF NOT f.prosecdef OR NOT (f.proconfig @> ARRAY['search_path=""']) THEN
        problems := problems || 'guard_request_accepts_votes must be SECURITY DEFINER with an empty search_path'::text;
      END IF;
      IF NOT has_function_privilege('authenticated', f.oid, 'EXECUTE') OR has_function_privilege('anon', f.oid, 'EXECUTE') THEN
        problems := problems || 'guard_request_accepts_votes ACL is wrong'::text;
      END IF;
    ELSE
      IF f.prosecdef OR NOT (f.proconfig @> ARRAY['search_path=""']) THEN
        problems := problems || format('%s must be SECURITY INVOKER with an empty search_path', f.proname)::text;
      END IF;
      IF has_function_privilege('authenticated', f.oid, 'EXECUTE') OR has_function_privilege('anon', f.oid, 'EXECUTE') THEN
        problems := problems || format('%s must not be executable by session roles', f.proname)::text;
      END IF;
    END IF;
    IF f.proname = 'guard_requests_filer_write_guard' AND position('OLD.materialized_movement_id IS NOT NULL' IN f.prosrc) = 0 THEN
      problems := problems || 'guard_requests_filer_write_guard lacks the D1 clause'::text;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        AND proname IN ('guard_request_transition', 'guard_request_file', 'guard_request_accepts_votes',
                        'guard_request_coguard_votes_update_guard', 'guard_requests_filer_write_guard')) <> 5 THEN
    problems := problems || 'expected exactly the five functions (an overload exists or one is missing)'::text;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_request_coguard_votes'::regclass
                    AND t.tgname = 'guard_request_coguard_votes_update_guard' AND NOT t.tgisinternal
                    AND (t.tgtype & 1) <> 0 AND (t.tgtype & 2) <> 0 AND (t.tgtype & 16) <> 0 AND t.tgenabled = 'O') THEN
    problems := problems || 'guard_request_coguard_votes_update_guard is not an enabled BEFORE UPDATE row trigger'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_filer_write_guard'
                    AND NOT t.tgisinternal AND (t.tgtype & 1) <> 0 AND (t.tgtype & 2) <> 0 AND (t.tgtype & 4) <> 0 AND (t.tgtype & 16) <> 0 AND t.tgenabled = 'O') THEN
    problems := problems || 'guard_requests_filer_write_guard is not an enabled BEFORE INSERT OR UPDATE row trigger'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.guard_request_coguard_votes'::regclass AND polname = 'open_request_delete'
                    AND polcmd = 'd' AND polqual IS NOT NULL) THEN
    problems := problems || 'open_request_delete is not a DELETE policy with a USING'::text;
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.guard_request_coguard_votes', 'DELETE') THEN
    problems := problems || 'authenticated lacks DELETE on guard_request_coguard_votes (the policy would be unreachable)'::text;
  END IF;

  -- the filer INSERT guard refuses a row when a column outside its INSERT lists carries a default (same check as 20261208100000)
  SELECT string_agg(a.attname::text, ',' ORDER BY a.attnum) INTO v_cols
    FROM pg_attribute a
   WHERE a.attrelid = 'public.guard_requests'::regclass
     AND a.attnum > 0 AND NOT a.attisdropped
     AND (a.atthasdef OR a.attidentity <> '' OR a.attgenerated <> '')
     AND a.attname::text <> ALL (ARRAY['id', 'request_type', 'status', 'subject_guard_id', 'filing_supervisor_id', 'detachment_id', 'start_date', 'end_date',
                                       'date_submitted', 'reason', 'location_during_leave', 'request_letter_url', 'proof_ticket_url', 'guard_address_changed',
                                       'guard_new_address', 'guard_performance_rating', 'unused_recruit_benefit', 'supervisor_recommendation',
                                       'supervisor_reason', 'supervisor_remarks',
                                       'filed_at', 'created_at']);
  IF v_cols IS NOT NULL THEN
    problems := problems || format('guard_requests has defaulted columns [%s] outside the filer INSERT allowlist', v_cols)::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'guard_request atomic writes: %', array_to_string(problems, '; ');
  END IF;
END
$post$;
