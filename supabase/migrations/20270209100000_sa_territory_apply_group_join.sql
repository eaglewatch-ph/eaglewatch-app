-- A territory apply joins a moved store to the group its new SA already has (issue #3474, follow-up of #3447).
--
-- BEFORE: sa_territory_apply reassigned the SA rows and then renumbered the client once. A store moved to SA Y whose OTHER stores all sit in
-- group 3 stayed ungrouped (store_group NULL), or stayed a stray of its old SA's group (the renumber gives a stray its own NEW number), while
-- the Supervisors tab (20270203090000, store_groups_join_new_sa) would have put it in group 3. Applying a map by hand-adding the same SAs one
-- store at a time grouped them; applying it as a proposal did not. 20270203090000 left the apply out on purpose; this is the approved follow-up.
-- NOW: after the assignment loop and BEFORE the renumber, ONE set-based step (the rule of store_groups_join_new_sa, computed for all changed
-- stores together instead of calling it per store; round 1 R1-B1 / R1-F1):
--   * one scan of the client's active (operational / single_post) stores computes store_group_sa_key once per store; "changed" = the stores of
--     this proposal's change list, "kept" = every other active store;
--   * for each SA key (a real employee, not 'unassigned' / 'raw:%'), the DESTINATION is the one group G that the SA's KEPT stores with a group
--     sit in, when they sit in exactly one group;
--   * every changed store now under that SA (and whose previous SA, the plan's from employee, is not that SA) that is not in G moves to G.
--     One store_group_renumber_log row each (kind 'branch', trigger_source 'sa_post_join', old / new group), in one statement.
-- The destination never counts the stores the proposal itself moved, so two stores moved together from group 7 to an SA whose kept store is in
-- group 3 both join 3 (counting the incoming stores made each see groups 3 and 7 and nothing joined), and the result does not depend on the
-- order of anything. When the SA KEPT no grouped store, or its kept stores span two or more groups, nothing joins: the changed stores keep their
-- groups and the renumber that follows decides, exactly as before this migration (it is order-independent: it buckets by (old group, SA)).
-- The renumber-log watermark is taken BEFORE the step, so the join log rows fall inside renumber_run_ids; groups_after is snapshotted after the
-- step and the renumber, so the audit row records them. The renumber keeps a joined store in its group (a plain store_group change, the same
-- one the Supervisors tab makes). A client without gapless_store_groups, an inactive store and a dry run change nothing here.
-- PERMISSION + PREVIEW (round 1 R1-B2, R1-B3): the joins change groups, which the Manpower move allows only with Master Lists edit, so they run only
-- when the ACTOR holds it (sa_territory_actor_can_edit_groups(p_actor), the rule of canEditSection for an explicit actor); without it nothing joins
-- and the renumber behaves as before. The joins are planned ONCE, before any write, in the dry run too: the preview payload carries them
-- ('joins': detachment_id, from_group, to_group) and the diff hash covers them (unchanged when there are none), so a group edited between preview
-- and confirm answers diff_changed and the admin re-confirms. The real run applies exactly the planned joins.
-- Everything else is the body of 20261129100000 line for line: the lock order (advisory locks -> proposal -> employees NOWAIT -> linked
-- mcdo_stores -> detachments -> supervisor rows), the revalidation, the hash gate, the records. The step relies on the 'store_group_renumber'
-- lock held since step (1); the rows it updates are changed stores, locked FOR NO KEY UPDATE in step (4b). One scan, not one per store, because
-- it runs under the two advisory locks and the 8 s service_role statement cap.
-- Actor: the log rows carry auth.uid(), which is NULL under service_role (the only caller), like the renumber that follows; the person is on
-- sa_territory_apply_records / sa_territory_apply_group_state (applied_by = p_actor). store_groups_join_new_sa is not touched.
-- Restore runbook (docs/runbooks/2026-11-21-sa-territory-restore.sql): works on the recorded before / after branches per store, so a joined
-- store (before: no group or its old group, after: the joined group) is a changed store like any the renumber moved; no change needed.
--
-- sa_territory_apply keeps its signature, SECURITY DEFINER, SET search_path = public, pg_temp, and its grants (restated below: REVOKE from
-- PUBLIC / anon / authenticated, EXECUTE for service_role). CREATE OR REPLACE, no DROP.
--
-- ROLLBACK: restore the body of 20261129100000_mcdo_link_refusal_territory_lock_order.sql with CREATE OR REPLACE (grants unchanged).
-- Groups already joined stay where they are.

-- May the ACTOR edit store groups? The Manpower move needs Master Lists edit (resolveCanEditGroups -> canEditSection(access, 'master-lists')); the
-- apply runs as service_role with an explicit actor, where can_edit_admin_section (auth.uid()) cannot answer, so this is its rule for p_actor:
-- an active super_admin / department_manager, or an admin with one classification that has no 'all' / 'write' restriction on master-lists.
-- Internal: EXECUTE revoked from every session role (only sa_territory_apply, same owner, calls it).
CREATE OR REPLACE FUNCTION public.sa_territory_actor_can_edit_groups(p_actor uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
  SELECT coalesce(EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = p_actor AND p.status = 'active' AND public.has_admin_tier_role(p.roles)
       AND (p.roles && ARRAY['super_admin', 'department_manager']::text[]
            OR EXISTS (SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                        WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                           WHERE r.classification = cls.c AND r.section_key = 'master-lists' AND r.restricted_action IN ('all', 'write'))))
  ), false)
$fn$;
REVOKE ALL ON FUNCTION public.sa_territory_actor_can_edit_groups(uuid) FROM PUBLIC, anon, authenticated, service_role;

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
  v_joins      jsonb := '[]'::jsonb;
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

    -- (6b) the planned store-group joins (#3474), read from the state BEFORE any write, so the preview, its hash and the real run agree. Only when
    --      the ACTOR may edit store groups (Master Lists edit: sa_territory_actor_can_edit_groups); otherwise nothing joins and the renumber
    --      behaves as before. The destination of an SA = the one group its KEPT stores (active, grouped, not in this change list) sit in; a changed
    --      store's new SA key is the proposed employee. One scan, the SA key of a kept store computed once. A SA that kept no grouped store, or kept
    --      stores in 2+ groups, yields nothing (the renumber decides, order-independently).
    IF v_n_changed > 0 AND public.sa_territory_actor_can_edit_groups(p_actor) THEN
      WITH ch AS (
        SELECT (x ->> 'detachment_id')::uuid AS id, (x ->> 'from_employee_id')::uuid AS from_id, (x ->> 'to_employee_id')::uuid AS to_id
          FROM jsonb_array_elements(v_changes) x
      ), keyed AS MATERIALIZED (
        SELECT d.id, d.store_group, ch.id IS NOT NULL AS moved, ch.from_id,
               CASE WHEN ch.id IS NOT NULL THEN ch.to_id::text ELSE public.store_group_sa_key(d.id) END AS k
          FROM public.detachments d JOIN public.clients cl ON cl.id = d.client_id AND cl.gapless_store_groups
          LEFT JOIN ch ON ch.id = d.id
         WHERE d.client_id = v_client AND d.status IN ('operational', 'single_post')
      ), dest AS (
        SELECT k, min(store_group) AS g FROM keyed
         WHERE NOT moved AND store_group IS NOT NULL AND k <> 'unassigned' AND k NOT LIKE 'raw:%'
         GROUP BY k HAVING count(DISTINCT store_group) = 1
      ), mv AS (
        SELECT m.id, m.store_group AS old_g, dest.g AS new_g FROM keyed m JOIN dest ON dest.k = m.k
         WHERE m.moved AND m.store_group IS DISTINCT FROM dest.g AND m.k IS DISTINCT FROM m.from_id::text
      )
      SELECT coalesce(jsonb_agg(jsonb_build_object('detachment_id', mv.id, 'from_group', mv.old_g, 'to_group', mv.new_g) ORDER BY mv.id), '[]'::jsonb)
        INTO v_joins FROM mv;
      -- a join changes what the admin confirms: it is part of the hash (an unchanged hash when there is none, so a plan without joins is as before)
      IF jsonb_array_length(v_joins) > 0 THEN v_hash := md5(v_hash || v_joins::text); END IF;
    END IF;

    IF v_dry THEN
      RETURN jsonb_build_object('ok', true, 'dry_run', true, 'diff_hash', v_hash, 'changes', v_changes, 'already_in_place', v_inplace, 'joins', v_joins);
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

    -- the renumber-log watermark FIRST, so the join log rows below fall inside renumber_run_ids
    v_log_mark := coalesce((SELECT max(l.id) FROM public.store_group_renumber_log l), 0);

    -- the planned joins (computed once, before any write, shown in the preview and covered by its hash: v_joins) are applied here, one statement
    IF jsonb_array_length(v_joins) > 0 THEN
      WITH j AS (
        SELECT (x ->> 'detachment_id')::uuid AS id, (x ->> 'from_group')::int AS old_g, (x ->> 'to_group')::int AS new_g FROM jsonb_array_elements(v_joins) x
      ), upd AS (
        UPDATE public.detachments d SET store_group = j.new_g FROM j WHERE d.id = j.id RETURNING d.id
      )
      INSERT INTO public.store_group_renumber_log (run_id, client_id, detachment_id, kind, old_group, new_group, trigger_source, actor)
      SELECT gen_random_uuid(), v_client, j.id, 'branch', j.old_g, j.new_g, 'sa_post_join', auth.uid() FROM j JOIN upd ON upd.id = j.id;
    END IF;

    -- flush the store-group renumbering inside this transaction (0 for a client without gapless_store_groups; it also cleans the
    -- dirty set, so the deferred commit-time flush has nothing left to do). Nothing changed = nothing to renumber.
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
  'Applies (or dry-runs) a draft proposal: lock order advisory -> proposal -> employees NOWAIT -> linked mcdo_stores FOR SHARE -> detachments (busy if the linked store set moved in between) -> supervisor rows, full revalidation, per-store compare-and-set, all-or-nothing, immutable before / after records. mcdo_stores before detachments is the order of every McDo writer (#2078, D1). A changed store then joins the one group its new SA kept (planned set-based from the SA''s kept stores only, only when the actor may edit Master Lists groups, carried in the preview and its hash; #3474) before the one renumber. SECURITY DEFINER, service_role only. See the migration headers (20261121110000; 20261129100000 for the lock order; 20270209100000 for the group join) for the contract.';

REVOKE ALL ON FUNCTION public.sa_territory_apply(uuid, uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sa_territory_apply(uuid, uuid, boolean, text) TO service_role;

-- Postconditions (catalog only, replay-safe): problems accumulate, one raise.
DO $verify_sa_territory_apply_group_join$
DECLARE
  problems text[] := ARRAY[]::text[];
  f text := 'public.sa_territory_apply(uuid,uuid,boolean,text)';
  v_cfg text[];
BEGIN
  SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = f::regprocedure;
  IF v_cfg IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(v_cfg) c WHERE c LIKE 'search_path=%') THEN
    problems := problems || (f || ' has no pinned search_path')::text;
  END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = f::regprocedure) THEN
    problems := problems || (f || ' is not SECURITY DEFINER')::text;
  END IF;
  IF has_function_privilege('anon', f::regprocedure, 'EXECUTE') THEN problems := problems || (f || ' executable by anon')::text; END IF;
  IF has_function_privilege('authenticated', f::regprocedure, 'EXECUTE') THEN problems := problems || (f || ' executable by authenticated')::text; END IF;
  IF NOT has_function_privilege('service_role', f::regprocedure, 'EXECUTE') THEN problems := problems || (f || ' not executable by service_role')::text; END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'sa_territory_apply_group_join postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $verify_sa_territory_apply_group_join$;
