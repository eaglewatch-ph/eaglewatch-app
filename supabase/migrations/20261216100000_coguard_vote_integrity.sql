-- #2272 + strict vote ordering + request-type immutability + the approval stamp + the stuck-transfer alert state (one migration, applied to prod BEFORE the merge).
--
-- THE HOLE. (#2272) A supervisor who filed a swap / consecutive day-off request could DELETE a co-guard's "disagree" vote row (policy open_request_delete) and
-- INSERT a blank one (filer_seed_insert), so the admin's tally could be falsified; the co-guard list that seeded the rows came from the CALLER (p_coguards).
-- (Ordering) A vote UPDATE checked "the request is open" without a lock, so a vote could commit AFTER an admin's approve / reject / cancel committed
-- (the accepted race of 20261213100000:49-50). (Type) guard_requests.request_type could be changed after filing by an admin-tier caller or a definer
-- (a transfer turned into a swap with no votes, a swap into a leave with stale votes). (Stuck) An approved transfer that the nightly run kept deferring (a
-- guard or store record busy every night) was silent forever.
--
-- WHAT. (1)(2) guard_request_transition / guard_request_file lose every vote write: p_coguards is accepted and IGNORED (same signatures, so the live app and the
-- new app both work). (3) a SECURITY DEFINER trigger on guard_requests derives the co-guards in SQL (the request's store employees minus the subject guard minus
-- the excluded statuses; guards without a login kept) and writes the vote rows: seeded on INSERT of an open swap / consecutive-DO request, re-seeded when its
-- dates / store / subject change while it is open; closed requests are never seeded or re-seeded. A re-seed that discards cast agree / disagree votes
-- writes ONE guard_request_audit row (the caller as actor, the two counts), so a date toggle can no longer erase a vote without trace; the trigger also
-- refuses (42501) a swap / consecutive-DO request whose subject guard is not in the request's store (INSERT, or an UPDATE of the subject / store), so the
-- caller cannot choose the electorate by naming another store. (3b) request_type is immutable for EVERY role. (3c) approved_at
-- (the stuck-transfer episode key) is stamped by a trigger on every path and cleared with an undo-approval. (4) every UPDATE of a vote row (any role, any column)
-- takes the request row FOR SHARE NOWAIT and is skipped when the request is not open; a vote row's request_id / coguard_id are immutable for every role.
-- (5) guard_request_stuck_transfers (state of the stuck episodes, service_role SELECT + UPDATE of the two stamp columns only) + guard_request_stuck_sweep(), and
-- the admin notification kind guard_request.transfer_stuck. (6) the DDL: five triggers, the two vote policies filer_seed_insert / open_request_delete DROPPED,
-- INSERT and DELETE REVOKED from authenticated (a session attempt is 42501). (0) / (7) a pre-check and a postcondition (every problem listed, raised once).
--
-- LOCK ORDER. Vote path = vote row X (the tuple lock taken before BEFORE-row triggers) -> request R FOR SHARE NOWAIT (never waits). Request writers = R (FOR NO KEY
-- UPDATE or an UPDATE) -> (seed trigger) X DELETE -> employees FOR KEY SHARE (the vote FK) -> audit. Every close / revise / approve / materialize writes R, which
-- conflicts with FOR SHARE: (a) a vote-row change holding the share lock makes every R write wait until it commits (the RPC's 5 s lock_timeout bounds it; a vote
-- lasts milliseconds); (b) a vote-row change meeting an uncommitted R write fails at once (55P03, nothing written); (c) a vote statement whose snapshot predates a
-- committed close re-reads R under the lock with a fresh plpgsql statement snapshot: NOT FOUND, the row is skipped. Because the vote path never waits on R while
-- holding X, X->R / R->X cannot cycle. FOR SHARE is attempted only on OPEN rows (the WHERE runs before the lock), so materialize (approved rows) and the FK KEY SHARE
-- locks never meet it. Seed vs the nightly run: the seed's vote INSERT takes FK KEY SHARE on each co-guard's employee row, which waits on the run's guard FOR UPDATE
-- (held to the run's commit); the run locks only APPROVED requests' guards and never waits on an open request or a vote row, so it cannot cycle; the seed's own
-- lock_timeout 5 s bounds a direct PostgREST PATCH. Re-seed vs voter: a vote UPDATE waiting on a row the re-seed deletes holds no request lock; it wakes to 0 rows.
--
-- DEPLOY ORDER. REQUIRED before the new app (the new app omits p_coguards; against the old RPCs it would seed nothing) and SAFE for the live app: lists sent are
-- ignored, both RPC signatures stay, the live code never inserts / deletes votes or writes request_type, its vote UPDATE passes the new trigger (closed -> 0 rows
-- -> "Voting is closed"; busy -> the fixed 55P03 sentence), the old route never calls the sweep. Apply on the owner's go, BEFORE the merge. One transaction: any raise
-- applies nothing. Re-runnable (CREATE OR REPLACE / DROP IF EXISTS / ON CONFLICT DO NOTHING).
--
-- DECIDED VOTE ROWS ARE FROZEN for every role (service_role included): a hand repair of a decided request's votes, or of a request type, must DISABLE the trigger
-- knowingly (ALTER TABLE ... DISABLE TRIGGER guard_request_coguard_votes_open_lock / guard_requests_type_immutable), then re-enable it.
--
-- HAND ROLLBACK (owner-only; REOPENS #2272, the vote race and type mutability, removes the stuck alert): (1) roll the APP back; (2) wait until new-version
-- requests have drained (a few minutes after the rollback is live): an in-flight new filing that reaches the old RPC body would carry no co-guard list and be seeded
-- with nothing; (3) run the SQL restore as ONE script / one transaction: DROP the five triggers (guard_requests_seed_coguard_votes_ins, ..._upd,
-- guard_requests_type_immutable, guard_requests_z_approval_stamp on guard_requests; guard_request_coguard_votes_open_lock on the votes table), DROP the four trigger
-- functions (guard_requests_seed_coguard_votes, guard_requests_type_immutable, guard_requests_approval_stamp, guard_request_coguard_votes_open_lock), DROP FUNCTION
-- guard_request_stuck_sweep(integer) and DROP TABLE guard_request_stuck_transfers; re-run 20261213100000 sections (1) and (2) verbatim; GRANT INSERT, DELETE ON
-- public.guard_request_coguard_votes TO authenticated; recreate open_request_delete (20261213100000:459-470) and filer_seed_insert (20261213100001:107-122); leave the
-- registry row (harmless: the old app never fires it).
--
-- replay-ok: the pre-check below only RAISES when the live catalog is a state this file does not know; on the from-zero replay it sees exactly the 20261213 state.

-- ============================================================================================================
-- (0) Pre-check: refuse to run over a state this file was not written for (nothing is applied on a raise)
-- ============================================================================================================
DO $pre$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_md5    text;
  v_names  text;
  v_cols   text;
  c_pre_transition  constant text := '9c9a83df57a7b94384f41fd368d1dbe7';
  c_pre_file        constant text := 'f9b3f7edd01e1ee6df66924f9f4cc925';
  c_post_transition constant text := '76c3834ffc726b5cc661701ceb1a9327';
  c_post_file       constant text := '5f52a0aa9e3dc490b21d535ebd5eae25';
  t        record;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.guard_request_transition(uuid,text,jsonb,jsonb,jsonb,uuid[])');
  IF v_md5 IS NULL OR v_md5 NOT IN (c_pre_transition, c_post_transition) THEN
    problems := problems || format('guard_request_transition is neither the 20261213100000 body nor this file''s (md5 %s)', coalesce(v_md5, 'missing'))::text;
  END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.guard_request_file(jsonb,uuid[])');
  IF v_md5 IS NULL OR v_md5 NOT IN (c_pre_file, c_post_file) THEN
    problems := problems || format('guard_request_file is neither the 20261213100000 body nor this file''s (md5 %s)', coalesce(v_md5, 'missing'))::text;
  END IF;
  FOR t IN SELECT p.proname, p.prosecdef, p.proconfig FROM pg_proc p
            WHERE p.oid IN (to_regprocedure('public.guard_request_transition(uuid,text,jsonb,jsonb,jsonb,uuid[])'), to_regprocedure('public.guard_request_file(jsonb,uuid[])')) LOOP
    IF t.prosecdef OR NOT (t.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s']) THEN
      problems := problems || format('%s is not SECURITY INVOKER with search_path=public, pg_temp and lock_timeout=5s', t.proname)::text;
    END IF;
  END LOOP;

  SELECT string_agg(polname::text, ',' ORDER BY polname) INTO v_names FROM pg_policy WHERE polrelid = 'public.guard_request_coguard_votes'::regclass;
  IF v_names IS NULL OR v_names NOT IN ('coguard_vote_update,filer_seed_insert,open_request_delete,scoped_read', 'coguard_vote_update,scoped_read') THEN
    problems := problems || format('guard_request_coguard_votes policies are [%s]', coalesce(v_names, ''))::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.guard_request_coguard_votes'::regclass AND polname = 'coguard_vote_update' AND polcmd = 'w'
                    AND pg_get_expr(polqual, polrelid) LIKE '%guard_request_accepts_votes%' AND pg_get_expr(polwithcheck, polrelid) LIKE '%guard_request_accepts_votes%'
                    AND pg_get_expr(polqual, polrelid) LIKE '%linked_user_ids%') THEN
    problems := problems || 'coguard_vote_update is not the 20261213100001 policy (the co-guard match through user_id / linked_user_ids and the open-request helper)'::text;
  END IF;

  SELECT string_agg(t2.tgname::text, ',' ORDER BY t2.tgname) INTO v_names FROM pg_trigger t2
   WHERE t2.tgrelid = 'public.guard_requests'::regclass AND NOT t2.tgisinternal
     AND t2.tgname <> ALL (ARRAY['a_storage_ref_not_retired', 'guard_requests_filer_write_guard', 'guard_requests_seed_coguard_votes_ins', 'guard_requests_seed_coguard_votes_upd',
                                 'guard_requests_type_immutable', 'guard_requests_z_approval_stamp']);
  IF v_names IS NOT NULL THEN problems := problems || format('guard_requests carries unknown trigger(s): %s', v_names)::text; END IF;
  SELECT string_agg(t2.tgname::text, ',' ORDER BY t2.tgname) INTO v_names FROM pg_trigger t2
   WHERE t2.tgrelid = 'public.guard_request_coguard_votes'::regclass AND NOT t2.tgisinternal
     AND t2.tgname <> ALL (ARRAY['guard_request_coguard_votes_update_guard', 'guard_request_coguard_votes_open_lock']);
  IF v_names IS NOT NULL THEN problems := problems || format('guard_request_coguard_votes carries unknown trigger(s): %s', v_names)::text; END IF;

  SELECT string_agg(c.relname::text, ',') INTO v_names FROM pg_class c
   WHERE c.oid IN ('public.guard_requests'::regclass, 'public.guard_request_coguard_votes'::regclass, 'public.guard_request_audit'::regclass, 'public.guard_request_materialize_deferrals'::regclass)
     AND c.relforcerowsecurity;
  IF v_names IS NOT NULL THEN problems := problems || format('FORCE ROW LEVEL SECURITY is on for %s (the definer functions below would be filtered)', v_names)::text; END IF;
  IF (SELECT a.atttypid FROM pg_attribute a WHERE a.attrelid = 'public.employees'::regclass AND a.attname = 'status' AND NOT a.attisdropped) IS DISTINCT FROM 'text'::regtype THEN
    problems := problems || 'employees.status is not text (the seed trigger compares it with a text[])'::text;
  END IF;
  SELECT string_agg(a.attname::text, ',' ORDER BY a.attname) INTO v_cols FROM pg_attribute a
   WHERE a.attrelid = 'public.guard_request_materialize_deferrals'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
  IF v_cols IS DISTINCT FROM 'defer_count,first_deferred_at,last_deferred_at,last_sqlstate,request_id' THEN
    problems := problems || format('guard_request_materialize_deferrals has columns [%s]', coalesce(v_cols, ''))::text;
  END IF;
  IF to_regclass('public.guard_request_stuck_transfers') IS NOT NULL THEN
    SELECT string_agg(a.attname::text, ',' ORDER BY a.attname) INTO v_cols FROM pg_attribute a
     WHERE a.attrelid = 'public.guard_request_stuck_transfers'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
    IF v_cols IS DISTINCT FROM 'admin_notified_at,approved_at,first_night,last_night,night_count,request_id,stuck_at,supervisor_notified_at' THEN
      problems := problems || format('guard_request_stuck_transfers exists with columns [%s]', coalesce(v_cols, ''))::text;
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM public.notification_registry WHERE source = 'admin' AND key = 'guard_request.transfer_stuck'
                AND (label IS DISTINCT FROM 'Transfer request has not started' OR channels IS DISTINCT FROM '{in_app}'::text[])) THEN
    problems := problems || 'notification_registry already has a different guard_request.transfer_stuck row'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'coguard vote integrity pre-check: nothing applied: %', array_to_string(problems, E'\n  - ');
  END IF;
END
$pre$;

-- ============================================================================================================
-- (1) guard_request_transition: the 20261213100000 body minus every vote write (p_coguards is accepted and ignored)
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

  -- 6. the guarded UPDATE (same dynamic-SET shape as gm_revert_request_restoring_guard). The co-guard votes are NOT written here: the seed trigger on
  --    guard_requests re-seeds them inside this statement when the dates / store / subject changed (20261216100000), so a refused audit row below rolls it back too.
  SELECT string_agg(format('%I = n.%I', k, k), ', ') INTO v_set FROM jsonb_object_keys(v_upd) AS k;
  EXECUTE format('UPDATE public.guard_requests g SET %s FROM jsonb_populate_record(NULL::public.guard_requests, $1) n WHERE g.id = $2', v_set)
    USING v_upd, p_request_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'guard_request_transition: not allowed' USING ERRCODE = '42501';
  END IF;

  -- 7. the audit row, from / to taken from the validated transition (never from p_audit), judged by the audit policy
  INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
  VALUES (p_request_id, p_from_status, v_to, v_uid, p_audit->>'actor_role', p_audit->>'reason');

  RETURN jsonb_build_object('status', 'ok');
END
$$;

COMMENT ON FUNCTION public.guard_request_transition(uuid, text, jsonb, jsonb, jsonb, uuid[]) IS
  'Guard Request status write (#2218): in ONE transaction locks the request FOR NO KEY UPDATE, refuses a changed state (conflict request_state), a changed approve / revise snapshot (request_changed) or a moved guard (already_moved: any non-admin cancel, every edge leaving approved), applies an allowlisted UPDATE (*_at = now(), *_by = the caller) and writes the audit row. p_coguards is accepted and IGNORED since 20261216100000: the co-guard votes are seeded and re-seeded by the SQL trigger guard_requests_seed_coguard_votes. SECURITY INVOKER: RLS, the filer write guard and the audit policy stay the authority. lock_timeout 5s.';

REVOKE ALL ON FUNCTION public.guard_request_transition(uuid, text, jsonb, jsonb, jsonb, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.guard_request_transition(uuid, text, jsonb, jsonb, jsonb, uuid[]) TO authenticated, service_role;

-- ============================================================================================================
-- (2) guard_request_file: the 20261213100000 body minus the vote INSERT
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

  -- F1: an explicit column list (never SELECT *), so id / filed_at / created_at defaults fire for every caller (admin tier bypasses the filer trigger).
  -- The co-guard votes are seeded by the AFTER INSERT trigger on guard_requests inside this statement (20261216100000).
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

  RETURN v_row;
END
$$;

COMMENT ON FUNCTION public.guard_request_file(jsonb, uuid[]) IS
  'Guard Request filing (#2218): ONE transaction = the request INSERT (explicit allowlisted columns, so defaults fire) and its null -> pending supervisor audit row. p_coguards is accepted and IGNORED since 20261216100000: the co-guard votes of a swap / consecutive-DO request are seeded by the SQL trigger guard_requests_seed_coguard_votes. Returns the new row''s id, request_type, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, status. SECURITY INVOKER: scoped_insert, the filer write guard and the audit policy judge every row. lock_timeout 5s.';

REVOKE ALL ON FUNCTION public.guard_request_file(jsonb, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.guard_request_file(jsonb, uuid[]) TO authenticated, service_role;

-- ============================================================================================================
-- (3) seed trigger: the database derives the co-guards and writes the vote rows
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.guard_requests_seed_coguard_votes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
  -- the exclusion list of lib/guard-requests/notifications.ts COGUARD_EXCLUDED_STATUSES (parity test: coguard-excluded-parity.test.ts)
  c_excluded constant text[] := ARRAY['dismissed','backout','resigned','awol_permanent','deceased','awol_unverified','awol_confirmed','awol_notice_sent'];
  v_judge    boolean;
  v_agree    integer;
  v_disagree integer;
BEGIN
  -- R1-F1: the store that defines the co-guards must be the SUBJECT GUARD's store, for every role (the filer's only check used to be the server action's).
  -- Judged on INSERT and when the subject / store CHANGES (never on a date-only edit, so an existing row, or a guard moved to another store since filing,
  -- keeps its unrelated edits). The AFTER trigger raises inside the statement: nothing is written.
  v_judge := TG_OP = 'INSERT';
  IF TG_OP = 'UPDATE' THEN
    v_judge := (OLD.subject_guard_id, OLD.detachment_id) IS DISTINCT FROM (NEW.subject_guard_id, NEW.detachment_id);
  END IF;
  IF v_judge AND NEW.request_type IN ('swap_day_off', 'consecutive_day_off')
     AND (SELECT e.detachment_id FROM public.employees e WHERE e.id = NEW.subject_guard_id) IS DISTINCT FROM NEW.detachment_id THEN
    RAISE EXCEPTION 'guard request: the subject guard does not belong to the request''s store' USING ERRCODE = '42501';
  END IF;

  -- only an OPEN swap / consecutive-DO request has co-guards; a closed request is never seeded or re-seeded (its votes are history)
  IF NEW.request_type NOT IN ('swap_day_off', 'consecutive_day_off') OR NEW.status NOT IN ('pending', 'flagged') THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- R1-B1: the re-seed discards every vote; when any agree / disagree was cast, ONE audit row records who did it and how many (counts only). The rows
    -- are counted from the DELETE itself, so no vote can land between the count and the delete. R2-F1: actor_id is the caller (who did it), but
    -- actor_role is always the system label 'cron' (the admin activity view shows "System"): the audit INSERT policy admits no session-written 'cron' row (its
    -- admin branch excludes 'cron', its supervisor branch needs 'supervisor'), so neither the filer nor an admin-tier user can fabricate this row. The
    -- reason prefix matches none of the materialize cron's anchored LIKEs.
    WITH d AS (DELETE FROM public.guard_request_coguard_votes WHERE request_id = NEW.id RETURNING vote)
    SELECT count(*) FILTER (WHERE d.vote = 'agree'), count(*) FILTER (WHERE d.vote = 'disagree') INTO v_agree, v_disagree FROM d;
    IF v_agree + v_disagree > 0 THEN
      INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
      VALUES (NEW.id, NEW.status, NEW.status, auth.uid(),
              'cron',
              format('coguard votes reset: %s agree and %s disagree vote(s) discarded when the request dates, store or subject changed', v_agree, v_disagree));
    END IF;
  END IF;
  INSERT INTO public.guard_request_coguard_votes (request_id, coguard_id, vote)
  SELECT NEW.id, e.id, 'no_response'
    FROM public.employees e
   WHERE e.detachment_id = NEW.detachment_id
     AND e.id <> NEW.subject_guard_id
     AND e.status <> ALL (c_excluded);
  RETURN NULL;
END
$$;

COMMENT ON FUNCTION public.guard_requests_seed_coguard_votes() IS
  'AFTER INSERT / AFTER UPDATE OF start_date, end_date, detachment_id, subject_guard_id trigger on guard_requests (#2272): derives the co-guards of an OPEN swap / consecutive-DO request in SQL (the request store''s employees minus the subject guard minus the excluded statuses; guards without a login kept) and (re-)writes their no_response vote rows; a re-seed that discards cast agree / disagree votes writes ONE guard_request_audit row with the counts (actor_id = the caller, actor_role = the system label ''cron'', which no session can write under the audit INSERT policy, so the row cannot be forged); refuses (42501) a swap / consecutive-DO request whose subject guard is not in the request''s store (INSERT, or an UPDATE of the subject / store). SECURITY DEFINER: sessions have no INSERT / DELETE on the votes table and cannot write a ''cron''-labelled audit row. lock_timeout 5s.';

-- ============================================================================================================
-- (3b) request_type is immutable for EVERY role
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.guard_requests_type_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'guard request: the request type cannot be changed; cancel it and file a new request' USING ERRCODE = '42501';
  RETURN NEW;
END
$$;

COMMENT ON FUNCTION public.guard_requests_type_immutable() IS
  'BEFORE UPDATE OF request_type trigger on guard_requests (#2272): refuses every change of request_type, for EVERY role (admin tier, service_role and definer code included; no writer exists). A deliberate hand repair disables the trigger.';

-- ============================================================================================================
-- (3c) approval stamp = the stuck-transfer episode key
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.guard_requests_approval_stamp()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'approved' THEN NEW.approved_at := now(); END IF;
  ELSIF NEW.status = 'approved' AND OLD.status IS DISTINCT FROM 'approved' THEN
    NEW.approved_at := now();                                    -- every entry into 'approved' is a new episode, whatever the caller sent
  ELSIF OLD.status = 'approved' AND NEW.status = 'pending' THEN
    NEW.approved_at := NULL; NEW.approved_by := NULL;            -- an undo-approval clears both (approved -> cancelled keeps them: history)
  END IF;
  RETURN NEW;
END
$$;

COMMENT ON FUNCTION public.guard_requests_approval_stamp() IS
  'BEFORE INSERT OR UPDATE OF status trigger on guard_requests (#2272), named z_ so it fires AFTER the filer write guard: approved_at (the stuck-transfer episode key) becomes now() on every entry into approved (INSERT with status approved, or an UPDATE from another status) and approved_at / approved_by become NULL on approved -> pending, for every role and path.';

-- ============================================================================================================
-- (4) ordering trigger on the vote rows: every update takes the request FOR SHARE NOWAIT; a closed request's rows are frozen
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.guard_request_coguard_votes_open_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- a vote row cannot be moved to another request / co-guard, for any role (it could be re-pointed at a closed request)
  IF (NEW.request_id, NEW.coguard_id) IS DISTINCT FROM (OLD.request_id, OLD.coguard_id) THEN
    RAISE EXCEPTION 'guard request vote: a vote row cannot be moved to another request or co-guard' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.guard_requests r
   WHERE r.id = OLD.request_id AND r.status IN ('pending', 'flagged') AND r.request_type IN ('swap_day_off', 'consecutive_day_off')
   FOR SHARE OF r NOWAIT;
  IF NOT FOUND THEN
    RETURN NULL;     -- closed: the row is skipped untouched and the UPDATE reports 0 rows
  END IF;
  RETURN NEW;
EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION 'This request is being updated right now: your vote was not saved. Try again in a moment.' USING ERRCODE = '55P03';
END
$$;

COMMENT ON FUNCTION public.guard_request_coguard_votes_open_lock() IS
  'BEFORE UPDATE (no WHEN: every update of a vote row, any role, any column) row trigger on guard_request_coguard_votes (#2272): request_id / coguard_id are immutable; the request row is locked FOR SHARE NOWAIT only while it is an OPEN swap / consecutive-DO request (a held request write fails the vote at once with 55P03; a closed request skips the row: 0 rows). SECURITY DEFINER because a co-guard cannot read or lock guard_requests.';

-- the four trigger functions: executable by nobody (a trigger fires without EXECUTE on its function)
REVOKE ALL ON FUNCTION public.guard_requests_seed_coguard_votes() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_requests_type_immutable() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_requests_approval_stamp() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_request_coguard_votes_open_lock() FROM PUBLIC, anon, authenticated, service_role;

-- ============================================================================================================
-- (5) stuck episodes: state table + sweep + the admin notification kind
-- ============================================================================================================
CREATE TABLE IF NOT EXISTS public.guard_request_stuck_transfers (
  request_id             uuid        PRIMARY KEY REFERENCES public.guard_requests(id) ON DELETE CASCADE,
  approved_at            timestamptz NOT NULL,     -- the episode: the request's approved_at when counting began
  night_count            integer     NOT NULL,
  first_night            date        NOT NULL,
  last_night             date        NOT NULL,
  stuck_at               timestamptz,
  supervisor_notified_at timestamptz,
  admin_notified_at      timestamptz
);

ALTER TABLE public.guard_request_stuck_transfers ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE public.guard_request_stuck_transfers IS
  'One row per approval episode of an approved transfer that the nightly materialize deferred on distinct Asia/Manila nights (written ONLY by guard_request_stuck_sweep). stuck_at = the night count reached the threshold; *_notified_at = delivery stamps the cron route writes. RLS on, no policy; service_role: SELECT + UPDATE of the two stamp columns.';

-- table-grant-ok: guard_request_stuck_transfers: no session role holds any privilege and there is no policy; service_role (the nightly route) may only SELECT it and stamp the two delivery columns, because the stuck state must not be writable by a client or by the route (this repo's default privileges still GRANT ALL on new tables to service_role, 20260907140000:85, so the REVOKE names service_role too).
REVOKE ALL ON public.guard_request_stuck_transfers FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, UPDATE (supervisor_notified_at, admin_notified_at) ON public.guard_request_stuck_transfers TO service_role;

CREATE OR REPLACE FUNCTION public.guard_request_stuck_sweep(p_min_nights integer DEFAULT 7)
RETURNS TABLE (stuck_total integer, pending_total integer, unkeyed_total integer)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Manila')::date;
BEGIN
  IF p_min_nights IS NULL OR p_min_nights < 1 OR p_min_nights > 60 THEN
    RAISE EXCEPTION 'guard_request_stuck_sweep: p_min_nights must be between 1 and 60' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('guard_request_stuck_sweep'));

  -- 1. an episode row survives only while its request is still the same approved, unmaterialized, DUE transfer (same approved_at: an undo + re-approve is a new
  --    episode; a start revised into the future is not due, so not stuck)
  DELETE FROM public.guard_request_stuck_transfers s
   WHERE NOT EXISTS (SELECT 1 FROM public.guard_requests r
                      WHERE r.id = s.request_id AND r.status = 'approved' AND r.request_type = 'transfer' AND r.materialized_movement_id IS NULL
                        AND r.approved_at = s.approved_at AND r.start_date <= v_today);

  -- 2. count the nights of this episode: a NIGHT is the Asia/Manila date of (last_deferred_at + 12 h), so a duplicate run, a late 00:07 run and an early 23:58
  --    run of the same scheduled midnight count once; a deferral older than the approval belongs to an earlier episode and is ignored
  INSERT INTO public.guard_request_stuck_transfers AS st (request_id, approved_at, night_count, first_night, last_night)
  SELECT r.id, r.approved_at, 1, n.night, n.night
    FROM public.guard_request_materialize_deferrals d
    JOIN public.guard_requests r ON r.id = d.request_id
   CROSS JOIN LATERAL (SELECT ((d.last_deferred_at AT TIME ZONE 'Asia/Manila') + interval '12 hours')::date AS night) n
   WHERE r.status = 'approved' AND r.request_type = 'transfer' AND r.materialized_movement_id IS NULL AND r.start_date <= v_today
     AND r.approved_at IS NOT NULL AND d.last_deferred_at >= r.approved_at
  ON CONFLICT (request_id) DO UPDATE
     SET night_count = st.night_count + 1, last_night = EXCLUDED.last_night
   WHERE st.approved_at = EXCLUDED.approved_at AND EXCLUDED.last_night > st.last_night;

  -- 3. rows reaching the threshold: stuck_at, and ONE audit row per episode in the same statement (the prefix matches none of the cron's anchored LIKEs
  --    'materialization blocked:' / 'deferred:' / 'expired:'; a session cannot forge it: the audit policy refuses the reserved wording)
  WITH stamped AS (
    UPDATE public.guard_request_stuck_transfers s SET stuck_at = now()
     WHERE s.night_count >= p_min_nights AND s.stuck_at IS NULL
    RETURNING s.request_id
  )
  INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
  SELECT x.request_id, 'approved', 'approved', NULL, 'cron',
         format('materialization stuck: not applied on %s nightly runs (a guard or store record was busy, or the request changed while the run read it)', p_min_nights)
    FROM stamped x;

  -- 4. counts only: one row, so no API row limit applies
  RETURN QUERY
  SELECT (SELECT count(*)::integer FROM public.guard_request_stuck_transfers s WHERE s.stuck_at IS NOT NULL),
         (SELECT count(*)::integer FROM public.guard_request_stuck_transfers s
           WHERE s.stuck_at IS NOT NULL AND (s.supervisor_notified_at IS NULL OR s.admin_notified_at IS NULL)),
         (SELECT count(*)::integer FROM public.guard_requests r
           WHERE r.status = 'approved' AND r.request_type = 'transfer' AND r.materialized_movement_id IS NULL AND r.start_date <= v_today AND r.approved_at IS NULL
             AND EXISTS (SELECT 1 FROM public.guard_request_materialize_deferrals d WHERE d.request_id = r.id));
END
$$;

COMMENT ON FUNCTION public.guard_request_stuck_sweep(integer) IS
  'Stuck-transfer sweep (#2272), called by the nightly materialize route after cron_materialize_due_requests: counts DISTINCT Asia/Manila nights of deferral per approval episode (approved_at), marks an episode stuck at p_min_nights (default 7) with ONE audit row, deletes the rows of requests that left the stuck state, and returns one row of counts (stuck_total, pending_total = stuck rows with a notice stamp missing, unkeyed_total = approved due transfers with a deferral row and a NULL approved_at: legacy rows it cannot track). SECURITY DEFINER; service_role only. Set-based, no row locks on deferral / request rows.';

REVOKE ALL ON FUNCTION public.guard_request_stuck_sweep(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_request_stuck_sweep(integer) TO service_role;

-- the admin inbox kind (columns / audience copied from the deployment-area admin kind post_proposal_filed, 20260915100200: Deployment admins and managers, in-app)
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, added_on, route_via_registry)
VALUES
  ('admin', 'guard_request.transfer_stuck', 'Transfer request has not started',
   'An approved transfer was not applied on 7 nightly runs (a guard or store record was busy, or the request changed). Open the request and check its activity; it keeps retrying every night.',
   'Deployment', 'high', true, true, '{in_app}', false,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]', '2026-11-17', true)
ON CONFLICT (source, key) DO NOTHING;

-- ============================================================================================================
-- (6) DDL: five triggers, the two vote policies dropped, INSERT / DELETE revoked from authenticated (lock_timeout inside the block)
-- ============================================================================================================
DO $ddl$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  -- >>> arm:triggers-begin
  DROP TRIGGER IF EXISTS guard_requests_seed_coguard_votes_ins ON public.guard_requests;
  CREATE TRIGGER guard_requests_seed_coguard_votes_ins
    AFTER INSERT ON public.guard_requests
    FOR EACH ROW EXECUTE FUNCTION public.guard_requests_seed_coguard_votes();
  DROP TRIGGER IF EXISTS guard_requests_seed_coguard_votes_upd ON public.guard_requests;
  CREATE TRIGGER guard_requests_seed_coguard_votes_upd
    AFTER UPDATE OF start_date, end_date, detachment_id, subject_guard_id ON public.guard_requests
    FOR EACH ROW
    WHEN ((OLD.start_date, OLD.end_date, OLD.detachment_id, OLD.subject_guard_id) IS DISTINCT FROM (NEW.start_date, NEW.end_date, NEW.detachment_id, NEW.subject_guard_id))
    EXECUTE FUNCTION public.guard_requests_seed_coguard_votes();
  DROP TRIGGER IF EXISTS guard_requests_type_immutable ON public.guard_requests;
  CREATE TRIGGER guard_requests_type_immutable
    BEFORE UPDATE OF request_type ON public.guard_requests
    FOR EACH ROW
    WHEN (OLD.request_type IS DISTINCT FROM NEW.request_type)
    EXECUTE FUNCTION public.guard_requests_type_immutable();
  DROP TRIGGER IF EXISTS guard_requests_z_approval_stamp ON public.guard_requests;
  CREATE TRIGGER guard_requests_z_approval_stamp
    BEFORE INSERT OR UPDATE OF status ON public.guard_requests
    FOR EACH ROW EXECUTE FUNCTION public.guard_requests_approval_stamp();
  DROP TRIGGER IF EXISTS guard_request_coguard_votes_open_lock ON public.guard_request_coguard_votes;
  CREATE TRIGGER guard_request_coguard_votes_open_lock
    BEFORE UPDATE ON public.guard_request_coguard_votes
    FOR EACH ROW EXECUTE FUNCTION public.guard_request_coguard_votes_open_lock();
  -- <<< arm:triggers-end

  DROP POLICY IF EXISTS "filer_seed_insert" ON public.guard_request_coguard_votes;
  DROP POLICY IF EXISTS "open_request_delete" ON public.guard_request_coguard_votes;
  REVOKE INSERT, DELETE ON public.guard_request_coguard_votes FROM authenticated;
END
$ddl$;

-- ============================================================================================================
-- (7) Postcondition (every problem listed, raised once)
-- ============================================================================================================
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  f        record;
  v_names  text;
  v_owner  oid;
  v_bad    text;
BEGIN
  FOR f IN
    SELECT p.oid, p.proname, p.prosecdef, p.proconfig, p.prosrc, p.proowner
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proname IN ('guard_request_transition', 'guard_request_file', 'guard_requests_seed_coguard_votes', 'guard_requests_type_immutable',
                         'guard_requests_approval_stamp', 'guard_request_coguard_votes_open_lock', 'guard_request_stuck_sweep')
  LOOP
    IF f.proname IN ('guard_request_transition', 'guard_request_file') THEN
      IF f.prosecdef OR NOT (f.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s']) THEN
        problems := problems || format('%s must be SECURITY INVOKER with search_path=public, pg_temp and lock_timeout=5s', f.proname)::text;
      END IF;
      IF NOT has_function_privilege('authenticated', f.oid, 'EXECUTE') OR NOT has_function_privilege('service_role', f.oid, 'EXECUTE')
         OR has_function_privilege('anon', f.oid, 'EXECUTE') THEN
        problems := problems || format('%s ACL is wrong (authenticated + service_role yes, anon no)', f.proname)::text;
      END IF;
      IF f.prosrc LIKE '%guard_request_coguard_votes%' THEN
        problems := problems || format('%s still touches the votes table', f.proname)::text;
      END IF;
    ELSE
      IF NOT (f.proconfig @> ARRAY['search_path=""']) THEN
        problems := problems || format('%s must pin an empty search_path', f.proname)::text;
      END IF;
      IF f.proname IN ('guard_requests_seed_coguard_votes', 'guard_request_coguard_votes_open_lock', 'guard_request_stuck_sweep') AND NOT f.prosecdef THEN
        problems := problems || format('%s must be SECURITY DEFINER', f.proname)::text;
      END IF;
      IF f.proname IN ('guard_requests_type_immutable', 'guard_requests_approval_stamp') AND f.prosecdef THEN
        problems := problems || format('%s must be SECURITY INVOKER', f.proname)::text;
      END IF;
      IF has_function_privilege('anon', f.oid, 'EXECUTE') OR has_function_privilege('authenticated', f.oid, 'EXECUTE') THEN
        problems := problems || format('%s must not be executable by anon or authenticated', f.proname)::text;
      END IF;
      IF f.proname = 'guard_request_stuck_sweep' AND NOT has_function_privilege('service_role', f.oid, 'EXECUTE') THEN
        problems := problems || 'guard_request_stuck_sweep must be executable by service_role'::text;
      END IF;
      IF f.proname <> 'guard_request_stuck_sweep' AND has_function_privilege('service_role', f.oid, 'EXECUTE') THEN
        problems := problems || format('%s must not be executable by service_role (a trigger needs no EXECUTE)', f.proname)::text;
      END IF;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        AND proname IN ('guard_request_transition', 'guard_request_file', 'guard_requests_seed_coguard_votes', 'guard_requests_type_immutable',
                        'guard_requests_approval_stamp', 'guard_request_coguard_votes_open_lock', 'guard_request_stuck_sweep')) <> 7 THEN
    problems := problems || 'expected exactly the seven functions (an overload exists or one is missing)'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'guard_requests_seed_coguard_votes' AND prosrc LIKE '%c_excluded constant text[] := ARRAY[''dismissed'',''backout'',%') THEN
    problems := problems || 'the seed function lacks its c_excluded line'::text;
  END IF;

  -- owners: each definer function owns / bypasses RLS on every table it writes or locks
  FOR f IN SELECT p.proname, p.proowner FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef
              AND p.proname IN ('guard_requests_seed_coguard_votes', 'guard_request_coguard_votes_open_lock', 'guard_request_stuck_sweep') LOOP
    SELECT string_agg(c.relname::text, ',') INTO v_bad FROM pg_class c
     WHERE c.oid = ANY (CASE f.proname
                          WHEN 'guard_requests_seed_coguard_votes' THEN ARRAY['public.guard_request_coguard_votes'::regclass::oid, 'public.guard_request_audit'::regclass::oid]
                          WHEN 'guard_request_coguard_votes_open_lock' THEN ARRAY['public.guard_requests'::regclass::oid]
                          ELSE ARRAY['public.guard_request_materialize_deferrals'::regclass::oid, 'public.guard_request_stuck_transfers'::regclass::oid,
                                     'public.guard_requests'::regclass::oid, 'public.guard_request_audit'::regclass::oid] END)
       AND (c.relowner <> f.proowner OR c.relforcerowsecurity)
       AND NOT (SELECT rolsuper FROM pg_roles WHERE oid = f.proowner);
    IF v_bad IS NOT NULL THEN
      problems := problems || format('%s is not owned by the owner of (or is filtered by RLS on) %s', f.proname, v_bad)::text;
    END IF;
  END LOOP;

  -- triggers
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_seed_coguard_votes_ins' AND NOT t.tgisinternal
                    AND t.tgenabled = 'O' AND (t.tgtype & 1) <> 0 AND (t.tgtype & 2) = 0 AND (t.tgtype & 4) <> 0 AND t.tgqual IS NULL) THEN
    problems := problems || 'guard_requests_seed_coguard_votes_ins is not an enabled AFTER INSERT row trigger'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_seed_coguard_votes_upd' AND NOT t.tgisinternal
                    AND t.tgenabled = 'O' AND (t.tgtype & 1) <> 0 AND (t.tgtype & 2) = 0 AND (t.tgtype & 16) <> 0 AND t.tgqual IS NOT NULL AND t.tgattr::int2[] <> '{}'::int2[]) THEN
    problems := problems || 'guard_requests_seed_coguard_votes_upd is not an enabled AFTER UPDATE OF ... row trigger with a WHEN'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_type_immutable' AND NOT t.tgisinternal
                    AND t.tgenabled = 'O' AND (t.tgtype & 1) <> 0 AND (t.tgtype & 2) <> 0 AND (t.tgtype & 16) <> 0 AND t.tgqual IS NOT NULL) THEN
    problems := problems || 'guard_requests_type_immutable is not an enabled BEFORE UPDATE row trigger with a WHEN'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_z_approval_stamp' AND NOT t.tgisinternal
                    AND t.tgenabled = 'O' AND (t.tgtype & 1) <> 0 AND (t.tgtype & 2) <> 0 AND (t.tgtype & 4) <> 0 AND (t.tgtype & 16) <> 0 AND t.tgqual IS NULL) THEN
    problems := problems || 'guard_requests_z_approval_stamp is not an enabled BEFORE INSERT OR UPDATE row trigger WITHOUT a WHEN'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_request_coguard_votes'::regclass AND t.tgname = 'guard_request_coguard_votes_open_lock' AND NOT t.tgisinternal
                    AND t.tgenabled = 'O' AND (t.tgtype & 1) <> 0 AND (t.tgtype & 2) <> 0 AND (t.tgtype & 16) <> 0 AND t.tgqual IS NULL) THEN
    problems := problems || 'guard_request_coguard_votes_open_lock is not an enabled BEFORE UPDATE row trigger WITHOUT a WHEN'::text;
  END IF;

  -- policies and privileges
  SELECT string_agg(polname::text, ',' ORDER BY polname) INTO v_names FROM pg_policy WHERE polrelid = 'public.guard_request_coguard_votes'::regclass;
  IF v_names IS DISTINCT FROM 'coguard_vote_update,scoped_read' THEN
    problems := problems || format('guard_request_coguard_votes policies are [%s], expected [coguard_vote_update,scoped_read]', v_names)::text;
  END IF;
  IF has_table_privilege('authenticated', 'public.guard_request_coguard_votes', 'INSERT') OR has_table_privilege('authenticated', 'public.guard_request_coguard_votes', 'DELETE')
     OR NOT has_table_privilege('authenticated', 'public.guard_request_coguard_votes', 'SELECT') OR NOT has_table_privilege('authenticated', 'public.guard_request_coguard_votes', 'UPDATE') THEN
    problems := problems || 'authenticated must hold SELECT + UPDATE (and no INSERT / DELETE) on guard_request_coguard_votes'::text;
  END IF;
  IF has_table_privilege('service_role', 'public.guard_request_stuck_transfers', 'INSERT') OR has_table_privilege('service_role', 'public.guard_request_stuck_transfers', 'DELETE')
     OR has_table_privilege('service_role', 'public.guard_request_stuck_transfers', 'UPDATE') OR has_column_privilege('service_role', 'public.guard_request_stuck_transfers', 'night_count', 'UPDATE')
     OR NOT has_table_privilege('service_role', 'public.guard_request_stuck_transfers', 'SELECT')
     OR NOT has_column_privilege('service_role', 'public.guard_request_stuck_transfers', 'supervisor_notified_at', 'UPDATE')
     OR NOT has_column_privilege('service_role', 'public.guard_request_stuck_transfers', 'admin_notified_at', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.guard_request_stuck_transfers', 'SELECT') OR has_table_privilege('anon', 'public.guard_request_stuck_transfers', 'SELECT') THEN
    problems := problems || 'guard_request_stuck_transfers privileges are wrong (service_role: SELECT + UPDATE of the two stamp columns only; session roles nothing)'::text;
  END IF;
  IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = 'public.guard_request_stuck_transfers'::regclass)
     OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.guard_request_stuck_transfers'::regclass) THEN
    problems := problems || 'guard_request_stuck_transfers must have RLS on and no policy'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.notification_registry WHERE source = 'admin' AND key = 'guard_request.transfer_stuck') THEN
    problems := problems || 'the guard_request.transfer_stuck registry row is missing'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'coguard vote integrity: %', array_to_string(problems, E'\n  - ');
  END IF;
END
$post$;
