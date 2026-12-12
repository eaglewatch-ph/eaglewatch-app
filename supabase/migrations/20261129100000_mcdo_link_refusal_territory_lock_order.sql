-- 20261129100000_mcdo_link_refusal_territory_lock_order.sql
-- McDonald's store-link hardening tail of #2074 (design decisions D13 and D1 of docs/superpowers/specs/2026-11-14-mcdo-store-code-sync-design.md):
--   #2077  mcdo_link_store answers 'detachment_taken' instead of failing with a raw 23505 in the save-then-link race (D13);
--   #2078  sa_territory_apply locks the linked mcdo_stores rows BEFORE the detachments, the order of every McDo writer (D1).
-- Two function redefinitions (CREATE OR REPLACE, never DROP + CREATE: a re-created function would be re-granted to anon by the default
-- privileges). Nothing else changes; no table, trigger, index or other function is touched.
--
-- #2077 WHAT / WHY
-- mcdo_save_store moves store S1 onto D2 and has not committed. mcdo_link_store(D2, S3) takes its lock statement and runs its "unlink any other
-- store of D2" UPDATE on READ COMMITTED snapshots that do not see S1 on D2 (uncommitted), then its link UPDATE of S3 waits on the 1:1 partial
-- unique index mcdo_stores_detachment_id_uq and, when the save commits, fails with SQLSTATE 23505. The whole call rolled back (nothing half
-- written) but the caller got a raw database error. Now ALL four writes (unlink-others UPDATE, link UPDATE, detachments UPDATE, recon DELETE)
-- are one BEGIN ... EXCEPTION WHEN unique_violation sub-block, exactly like mcdo_save_store's D8 catch (20261127100000): a violation of
-- mcdo_stores_detachment_id_uq ONLY is answered
--   {status:'detachment_taken', taken_by_code, taken_by_name}     (holder = the store on p_detachment_id other than p_store_id, read from a
--                                                                   fresh snapshot; both are null when it unlinked again meanwhile)
-- and the sub-block rolls every write back, so a refusal writes nothing. Any other unique violation is re-raised. The status table of
-- mcdo_link_store is now 'ok' | 'not_mcdo' | 'store_not_found' | 'store_taken' | 'detachment_taken'. Everything else of the function is the
-- body of 20261125100000 (the four writes only moved one indentation level into the sub-block; SECURITY INVOKER, search_path, lock_timeout 5 s, the lock statement, the refusals).
--
-- #2078 WHAT / WHY
-- sa_territory_apply (20261121110000, step 4) locked detachments FOR NO KEY UPDATE and only then the linked mcdo_stores FOR SHARE. Every McDo
-- writer goes the other way (a store row, then, through the code-sync trigger or its own statement, the detachment row), so an apply and a
-- store write on the SAME store in the same second formed a lock cycle: Postgres' deadlock detector (40P01) or the 5 s lock_timeout aborted one
-- side (apply answered 'busy', a store write failed), each rolling back whole. mcdo_link_store always had this exposure; the #2074 triggers
-- extended it to the Stores save, import recode / delete and Undo. Now step (4) is
--   (4a) the linked mcdo_stores rows FOR SHARE, by id (the ids locked are kept),
--   (4b) the detachments of the proposal FOR NO KEY UPDATE, by id,
--   (4c) a PLAIN read (no lock) of the stores linked to those detachments; if the set differs from (4a) the answer is {ok:false, reason:'busy'}
--        and nothing is written (same pattern as the v_set2 re-check below it): a store linked or unlinked between the two lock statements
--        was not locked. Once the detachment rows are locked no store write can COMMIT a link onto or off them (its store-code sync trigger must
--        update the detachment row, so it waits for this transaction): the set read in (4c) holds until commit.
-- The rest of the function is the body of 20261121110000, line for line (plus the three declarations).
--
-- LOCK GRAPH after this migration (every writer: mcdo_stores rows first, then detachments, then the rest)
--   (0) actor check (plain reads, no lock)  ->  lock_timeout 5s
--   (1) pg_advisory_xact_lock(hashtext('store_group_renumber')), then pg_advisory_xact_lock(hashtext('sa_territory_write'))
--   (2) the proposal row FOR UPDATE
--   (3) employees (source + target SAs) FOR SHARE NOWAIT, ordered by id
--   (4a) mcdo_stores linked to the proposal's detachments FOR SHARE, ordered by id
--   (4b) detachments of the proposal's stores FOR NO KEY UPDATE, ordered by id
--   (4c) plain re-read of the linked store set (busy if it moved)
--   (5) detachment_supervisors rows of those stores FOR UPDATE, ordered by id
-- A store write (mcdo_save_store, mcdo_link_store, mcdo_unlink_store, import recode / delete, Undo) takes its store row, then the detachment
-- row, then mcdo_detachment_recon: the same direction, so an apply and a store write on the same store queue behind one another. The advisory
-- locks stay first for everybody, as before. The remaining waits are bounded by lock_timeout (5 s, 55P03 -> apply answers busy) and the
-- employee rows are still NOWAIT. A restore (docs/runbooks/2026-11-21-sa-territory-restore.sql) takes the same order.
--
-- ROLLBACK = re-run the previous definitions: mcdo_link_store from 20261125100000_mcdo_link_atomic.sql, sa_territory_apply from
-- 20261121110000_sa_territory_apply.sql (CREATE OR REPLACE; the grants are unchanged by either).
--
-- Postconditions (catalog only, replay-safe) at the end: both functions have a pinned search_path; sa_territory_apply is SECURITY DEFINER and
-- mcdo_link_store is not (SECURITY INVOKER, service_role caller); neither is executable by anon or authenticated; both are executable by
-- service_role.

CREATE OR REPLACE FUNCTION public.mcdo_link_store(
  p_detachment_id uuid,
  p_client_id uuid,
  p_store_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_client_id uuid;
  r record;
  v_found boolean := false;
  v_store_code text;
  v_store_det uuid;
  v_cname text;
  v_holder_code text;
  v_holder_name text;
BEGIN
  -- Plain read, no lock: the detachments row is only locked after the store rows (see LOCK ORDER above).
  SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id;
  IF v_client_id IS NULL OR v_client_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('status', 'not_mcdo');
  END IF;

  -- Lock every involved store row, in id order. A FOR loop, not SELECT INTO: INTO fetches one row and would lock only that one.
  FOR r IN
    SELECT s.id, s.store_code, s.detachment_id
      FROM public.mcdo_stores s
     WHERE s.id = p_store_id OR s.detachment_id = p_detachment_id
     ORDER BY s.id
       FOR UPDATE
  LOOP
    IF r.id = p_store_id THEN
      v_found := true;
      v_store_code := r.store_code;
      v_store_det := r.detachment_id;
    END IF;
  END LOOP;

  IF NOT v_found THEN
    RETURN jsonb_build_object('status', 'store_not_found');
  END IF;
  IF v_store_det IS NOT NULL AND v_store_det IS DISTINCT FROM p_detachment_id THEN
    RETURN jsonb_build_object('status', 'store_taken');
  END IF;

  -- D13 (#2077): ALL the writes are one sub-block, so a unique violation on the 1:1 index rolls every one of them back. Another writer that put a
  -- DIFFERENT store on this detachment (mcdo_save_store moving a store onto it, uncommitted) is invisible to the lock statement above and to the
  -- unlink-others UPDATE below (READ COMMITTED snapshots); our link UPDATE then waits on the unique index and fails with 23505 when that writer
  -- commits. mcdo_save_store catches the same violation (D8): so do we, and answer the same refusal.
  BEGIN
  -- Move semantics: unlink any other store of this detachment, like mcdo_unlink_store (flag cleared only where it is still
    -- 'Eaglewatch'). Done before the link so the 1:1 partial unique index on detachment_id is never violated.
    UPDATE public.mcdo_stores
       SET detachment_id = NULL,
           agency = CASE WHEN agency = 'Eaglewatch' THEN NULL ELSE agency END,
           updated_at = now()
     WHERE detachment_id = p_detachment_id AND id <> p_store_id;

    UPDATE public.mcdo_stores
       SET detachment_id = p_detachment_id, agency = 'Eaglewatch', updated_at = now()
     WHERE id = p_store_id;

    -- detachments has no updated_at.
    UPDATE public.detachments SET store_code = v_store_code WHERE id = p_detachment_id;

    DELETE FROM public.mcdo_detachment_recon WHERE detachment_id = p_detachment_id;

  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_cname = CONSTRAINT_NAME;
    IF v_cname IS DISTINCT FROM 'mcdo_stores_detachment_id_uq' THEN
      RAISE;   -- any OTHER unique violation is a real error
    END IF;
    -- Every write above was rolled back with this block. Read who won (a fresh snapshot; they may even have unlinked again, then null).
    SELECT s.store_code, s.store_name INTO v_holder_code, v_holder_name
      FROM public.mcdo_stores s WHERE s.detachment_id = p_detachment_id AND s.id <> p_store_id;
    RETURN jsonb_build_object('status', 'detachment_taken', 'taken_by_code', v_holder_code, 'taken_by_name', v_holder_name);
  END;

  RETURN jsonb_build_object('status', 'ok', 'store_id', p_store_id, 'store_code', v_store_code);
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.mcdo_link_store(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcdo_link_store(uuid, uuid, uuid) TO service_role;

COMMENT ON FUNCTION public.mcdo_link_store(uuid, uuid, uuid) IS
  'Atomic McDonald''s store link (#2013): re-verify the target under a row lock, move any other store off the detachment, link, set detachments.store_code and clear the recon row in one transaction. Answers detachment_taken (writes nothing) when a concurrent save put another store on the detachment (#2077, D13). Locks mcdo_stores (id order) then detachments (mcdo_unlink_store''s order). service_role only.';

-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sa_territory_apply(
  p_actor uuid, p_proposal_id uuid, p_dry_run boolean DEFAULT true, p_expected_diff_hash text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_dry        boolean := coalesce(p_dry_run, true);
  v_client     uuid;
  v_status     text;
  v_result     jsonb;
  v_dets       uuid[];
  v_set        uuid[];
  v_set2       uuid[];
  v_stores     uuid[] := '{}';
  v_stores2    uuid[];
  v_sid        uuid;
  v_refusals   jsonb;
  v_changes    jsonb;
  v_inplace    jsonb;
  v_hash       text;
  v_n_changed  integer;
  v_n_inplace  integer;
  v_before_g   jsonb;
  v_after_g    jsonb;
  v_log_mark   bigint;
  v_runs       jsonb;
  c            record;
  v_old        record;
  v_before     jsonb;
  v_after      jsonb;
  v_new_id     uuid;
BEGIN
  -- (0) Actor first: plain reads, no lock, 42501 like B's functions. Then the lock budget for everything below.
  PERFORM public.sa_territory_require_actor(p_actor);
  PERFORM set_config('lock_timeout', '5s', true);

  BEGIN
    -- (1) advisory locks FIRST (store_group_renumber, the key of move_store_group_branch and the statement triggers)
    PERFORM pg_advisory_xact_lock(hashtext('store_group_renumber'));
    -- (1b) the always-on SA-write lock (trigger zz_sa_territory_write_lock takes it for every other writer of detachment_supervisors)
    PERFORM pg_advisory_xact_lock(hashtext('sa_territory_write'));

    -- (2) the proposal row; freezes the draft rows (every B row function takes only this lock)
    SELECT p.status, p.client_id, p.apply_result INTO v_status, v_client, v_result
      FROM public.sa_territory_proposals p WHERE p.id = p_proposal_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
    END IF;
    IF v_status = 'applied' THEN
      RETURN jsonb_build_object('ok', true, 'status', 'already_applied', 'result', v_result);
    END IF;
    IF v_status = 'discarded' THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'discarded');
    END IF;

    -- (3a) the source + target SA set and the stores
    SELECT coalesce(array_agg(pr.detachment_id ORDER BY pr.detachment_id), '{}') INTO v_dets
      FROM public.sa_territory_proposal_rows pr WHERE pr.proposal_id = p_proposal_id;
    SELECT coalesce(array_agg(x.emp ORDER BY x.emp), '{}') INTO v_set FROM (
      SELECT pr.proposed_employee_id AS emp FROM public.sa_territory_proposal_rows pr
       WHERE pr.proposal_id = p_proposal_id AND pr.proposed_employee_id IS NOT NULL
      UNION
      SELECT ds.employee_id FROM public.detachment_supervisors ds
       WHERE ds.detachment_id = ANY (v_dets) AND ds.position = 'Security Assistant') x;

    -- (3b) employees FOR SHARE NOWAIT by id: a status writer holding the row => 55P03 => busy (we never wait on an employee row)
    PERFORM e.id FROM public.employees e WHERE e.id = ANY (v_set) ORDER BY e.id FOR SHARE NOWAIT;
    -- (4a) linked mcdo_stores FOR SHARE, by id, BEFORE the detachments: the order of every McDo writer (mcdo_stores -> detachments -> recon, D1 /
    --      #2078). The ids actually locked are kept (a FOR loop: SELECT INTO would keep one).
    FOR v_sid IN SELECT m.id FROM public.mcdo_stores m WHERE m.detachment_id = ANY (v_dets) ORDER BY m.id FOR SHARE LOOP
      v_stores := v_stores || v_sid;
    END LOOP;
    -- (4b) detachments FOR NO KEY UPDATE (ordinary assignment inserts only key-share them), by id
    PERFORM d.id FROM public.detachments d WHERE d.id = ANY (v_dets) ORDER BY d.id FOR NO KEY UPDATE;
    -- (4c) a store linked / unlinked between (4a) and (4b) was not locked: re-read the linked set with a PLAIN read (no lock, so no new edge) and give
    --      up if it moved. With the detachment rows locked no store write can COMMIT a link onto or off them (its store-code sync trigger must
    --      update the detachment row, so it waits for this transaction), so this read stays true until commit.
    SELECT coalesce(array_agg(m.id ORDER BY m.id), '{}') INTO v_stores2 FROM public.mcdo_stores m WHERE m.detachment_id = ANY (v_dets);
    IF v_stores2 IS DISTINCT FROM v_stores THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'busy');
    END IF;
    -- (5)  the stores' supervisor rows (every position: the clean-state test reads them) FOR UPDATE by id
    PERFORM ds.id FROM public.detachment_supervisors ds WHERE ds.detachment_id = ANY (v_dets) ORDER BY ds.id FOR UPDATE;

    -- a writer that slipped in between (3a) and (5) changed who the source SAs are: busy, nothing written
    SELECT coalesce(array_agg(x.emp ORDER BY x.emp), '{}') INTO v_set2 FROM (
      SELECT pr.proposed_employee_id AS emp FROM public.sa_territory_proposal_rows pr
       WHERE pr.proposal_id = p_proposal_id AND pr.proposed_employee_id IS NOT NULL
      UNION
      SELECT ds.employee_id FROM public.detachment_supervisors ds
       WHERE ds.detachment_id = ANY (v_dets) AND ds.position = 'Security Assistant') x;
    IF v_set2 IS DISTINCT FROM v_set THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'busy');
    END IF;

    -- (6) revalidate everything, collecting refusals; one diff feeds the dry run, the hash and the real run
    SELECT coalesce(jsonb_agg(jsonb_build_object('detachment_id', q.detachment_id, 'store_name', q.store_name, 'store_code', q.store_code,
                                                 'code', q.code)
                             || CASE WHEN q.code = 'conflict'
                                     THEN jsonb_build_object('current_employee_ids', to_jsonb(q.current_ids), 'base_employee_ids', to_jsonb(q.base_ids))
                                     ELSE '{}'::jsonb END
                             ORDER BY q.detachment_id), '[]'::jsonb)
      INTO v_refusals FROM public.sa_territory_apply_plan(p_proposal_id) q WHERE q.outcome = 'refused';
    IF jsonb_array_length(v_refusals) > 0 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'refused', 'refusals', v_refusals);
    END IF;

    SELECT coalesce(jsonb_agg(jsonb_build_object('detachment_id', q.detachment_id, 'store_name', q.store_name, 'store_code', q.store_code,
                                                 'from_employee_id', q.from_employee_id, 'from_name', q.from_name,
                                                 'to_employee_id', q.to_employee_id, 'to_name', q.to_name) ORDER BY q.detachment_id), '[]'::jsonb),
           md5(coalesce(jsonb_agg(jsonb_build_object('d', q.detachment_id, 'f', q.from_employee_id, 't', q.to_employee_id)
                                  ORDER BY q.detachment_id)::text, '[]'))
      INTO v_changes, v_hash FROM public.sa_territory_apply_plan(p_proposal_id) q WHERE q.outcome = 'change';
    SELECT coalesce(jsonb_agg(jsonb_build_object('detachment_id', q.detachment_id, 'store_name', q.store_name, 'store_code', q.store_code)
                              ORDER BY q.detachment_id), '[]'::jsonb)
      INTO v_inplace FROM public.sa_territory_apply_plan(p_proposal_id) q WHERE q.outcome = 'in_place';
    v_n_changed := jsonb_array_length(v_changes);
    v_n_inplace := jsonb_array_length(v_inplace);

    IF v_dry THEN
      RETURN jsonb_build_object('ok', true, 'dry_run', true, 'diff_hash', v_hash, 'changes', v_changes, 'already_in_place', v_inplace);
    END IF;
    IF p_expected_diff_hash IS DISTINCT FROM v_hash THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'diff_changed', 'diff_hash', v_hash);
    END IF;

    -- (7) real run. Group state BEFORE the first write.
    v_before_g := public.sa_territory_group_snapshot(v_client);
    PERFORM set_config('app.sa_territory_fn', '1', true);

    FOR c IN SELECT (ch ->> 'detachment_id')::uuid AS det_id, ch ->> 'store_name' AS store_name, ch ->> 'store_code' AS store_code,
                    (ch ->> 'from_employee_id')::uuid AS from_id, (ch ->> 'to_employee_id')::uuid AS to_id,
                    ch ->> 'from_name' AS from_name, ch ->> 'to_name' AS to_name
               FROM jsonb_array_elements(v_changes) WITH ORDINALITY AS t(ch, ord) ORDER BY t.ord
    LOOP
      -- the old SA-position row (clean state: at most one): kept verbatim in before_rows, its shift / label inherited
      SELECT ds.id, ds.shift, ds.promotion_order_label INTO v_old
        FROM public.detachment_supervisors ds WHERE ds.detachment_id = c.det_id AND ds.position = 'Security Assistant';
      SELECT coalesce(jsonb_agg(jsonb_build_object('id', ds.id, 'detachment_id', ds.detachment_id, 'employee_id', ds.employee_id,
                                                   'position', ds.position, 'shift', ds.shift,
                                                   'promotion_order_label', ds.promotion_order_label, 'created_at', ds.created_at)
                               ORDER BY ds.id), '[]'::jsonb)
        INTO v_before FROM public.detachment_supervisors ds WHERE ds.detachment_id = c.det_id AND ds.position = 'Security Assistant';

      -- delete the old row FIRST (the SA-uniqueness trigger counts employee_type 'sa' rows), by position only
      DELETE FROM public.detachment_supervisors ds WHERE ds.detachment_id = c.det_id AND ds.position = 'Security Assistant';
      INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position, shift, promotion_order_label)
      VALUES (c.det_id, c.to_id, 'Security Assistant', v_old.shift, v_old.promotion_order_label)
      RETURNING id INTO v_new_id;
      SELECT jsonb_build_array(jsonb_build_object('id', ds.id, 'detachment_id', ds.detachment_id, 'employee_id', ds.employee_id,
                                                  'position', ds.position, 'shift', ds.shift,
                                                  'promotion_order_label', ds.promotion_order_label, 'created_at', ds.created_at))
        INTO v_after FROM public.detachment_supervisors ds WHERE ds.id = v_new_id;

      INSERT INTO public.sa_territory_apply_records
        (proposal_id, detachment_id, store_name, store_code, before_rows, after_rows, before_names, after_names, applied_by)
      VALUES (p_proposal_id, c.det_id, c.store_name, c.store_code, v_before, v_after,
              CASE WHEN c.from_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('id', c.from_id, 'name', c.from_name)) END,
              jsonb_build_array(jsonb_build_object('id', c.to_id, 'name', c.to_name)),
              p_actor);
    END LOOP;

    -- flush the store-group renumbering inside this transaction (0 for a client without gapless_store_groups; it also cleans the
    -- dirty set, so the deferred commit-time flush has nothing left to do). Nothing changed = nothing to renumber.
    v_log_mark := coalesce((SELECT max(l.id) FROM public.store_group_renumber_log l), 0);
    IF v_n_changed > 0 THEN
      PERFORM public.renumber_store_groups(v_client, 'rpc:territory_apply');
    END IF;
    SELECT coalesce(jsonb_agg(DISTINCT l.run_id), '[]'::jsonb) INTO v_runs
      FROM public.store_group_renumber_log l WHERE l.id > v_log_mark AND l.client_id = v_client;
    v_after_g := public.sa_territory_group_snapshot(v_client);

    INSERT INTO public.sa_territory_apply_group_state (proposal_id, client_id, groups_before, groups_after, renumber_run_ids, applied_by)
    VALUES (p_proposal_id, v_client, v_before_g, v_after_g, v_runs, p_actor);

    v_result := jsonb_build_object('stores_changed', v_n_changed, 'stores_already_in_place', v_n_inplace, 'diff_hash', v_hash);
    UPDATE public.sa_territory_proposals
       SET status = 'applied', applied_by = p_actor, applied_at = now(), apply_result = v_result, updated_at = now()
     WHERE id = p_proposal_id;
    PERFORM set_config('app.sa_territory_fn', '', true);

    RETURN jsonb_build_object('ok', true, 'dry_run', false, 'status', 'applied', 'result', v_result);
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'busy');
  END;
END
$fn$;

COMMENT ON FUNCTION public.sa_territory_apply(uuid, uuid, boolean, text) IS
  'Applies (or dry-runs) a draft proposal: lock order advisory -> proposal -> employees NOWAIT -> linked mcdo_stores FOR SHARE -> detachments (busy if the linked store set moved in between) -> supervisor rows, full revalidation, per-store compare-and-set, all-or-nothing, immutable before / after records. mcdo_stores before detachments is the order of every McDo writer (#2078, D1). SECURITY DEFINER, service_role only. See the migration header (20261121110000, and 20261129100000 for the lock order) for the contract.';

REVOKE ALL ON FUNCTION public.sa_territory_apply(uuid, uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sa_territory_apply(uuid, uuid, boolean, text) TO service_role;

-- Postconditions (catalog only, replay-safe): problems accumulate, one raise.
DO $verify_mcdo_link_refusal_territory_lock_order$
DECLARE
  problems text[] := ARRAY[]::text[];
  f text;
  v_cfg text[];
BEGIN
  FOREACH f IN ARRAY ARRAY['public.mcdo_link_store(uuid,uuid,uuid)', 'public.sa_territory_apply(uuid,uuid,boolean,text)']
  LOOP
    SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = f::regprocedure;
    IF v_cfg IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(v_cfg) c WHERE c LIKE 'search_path=%') THEN
      problems := problems || (f || ' has no pinned search_path')::text;
    END IF;
    IF has_function_privilege('anon', f::regprocedure, 'EXECUTE') THEN problems := problems || (f || ' executable by anon')::text; END IF;
    IF has_function_privilege('authenticated', f::regprocedure, 'EXECUTE') THEN problems := problems || (f || ' executable by authenticated')::text; END IF;
    IF NOT has_function_privilege('service_role', f::regprocedure, 'EXECUTE') THEN problems := problems || (f || ' not executable by service_role')::text; END IF;
  END LOOP;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.sa_territory_apply(uuid,uuid,boolean,text)'::regprocedure) THEN
    problems := problems || 'public.sa_territory_apply(uuid,uuid,boolean,text) is not SECURITY DEFINER'::text;
  END IF;
  IF (SELECT prosecdef FROM pg_proc WHERE oid = 'public.mcdo_link_store(uuid,uuid,uuid)'::regprocedure) THEN
    problems := problems || 'public.mcdo_link_store(uuid,uuid,uuid) is SECURITY DEFINER (it must stay SECURITY INVOKER)'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'mcdo_link_refusal_territory_lock_order postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $verify_mcdo_link_refusal_territory_lock_order$;
