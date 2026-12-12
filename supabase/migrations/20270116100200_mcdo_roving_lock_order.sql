-- 20270116100200_mcdo_roving_lock_order.sql
-- McDo roving: lock-order deadlocks between the store RPCs (issues #2529 #2549 #2550 #2551 #2552). One transaction (set local lock_timeout below).
--
-- WHAT WAS WRONG (all four are two sessions taking the same rows in opposite orders; Postgres kills one with 40P01):
--   #2529  mcdo_unlink_store (restore mode) key-shared the listed stores AFTER its own store row, in list order: two compensating unlinks of crossed
--          pairs (post P lists B, post Q lists A; link A onto P, B onto Q) each held one store and wanted the other.
--   #2550  the rollback runbook's step (c) restore and step (a) pick-restore locked posts / guard rows without the store rows first.
--   #2551  mcdo_save_store re-decided the linked post's reports twice (before and after the recon DELETE): input_rev + 2 and a duplicate sweep event.
--          The first pass existed only to take every send lock before the DELETE's trigger took them; a lock-only helper does that without a write.
--   #2552  mcdo_link_store took the detachments row of the target post only AFTER its store UPDATEs, while mcdo_save_store takes the post first (after the
--          store rows): link and save each held the other's unique-index entry or post row. The link now takes the post right after the store rows.
--   (import undo) mcdo_delete_stores deleted its ids in scan order; two concurrent calls, or a call against a link / save, crossed on the store rows, and
--          the delete trigger then took each linked post in scan order, not id order.
--
-- WHAT CHANGES (same signatures and security modes; mcdo_delete_stores changes language sql -> plpgsql with the same args, return type and SET clauses; grants restated):
--   1. NEW mcdo_lock_send_rows(uuid[]): the (G share, S update) pair of invalidate_mcdo_sends' send rows, ascending, with no write, event or marker.
--   2. mcdo_save_store (20270108100600 body): the first invalidate_mcdo_sends before the recon DELETE becomes mcdo_lock_send_rows (#2551); a link re-reads the
--      target's client under the post lock and answers not_mcdo when it was reassigned while the call waited (nothing written).
--   3. mcdo_link_store (20261228100200 body): locks the post FOR NO KEY UPDATE right after the store rows, re-checks its client (not_mcdo), refuses a store that
--      appeared on the post after the store loop (detachment_taken), and unlinks only stores it locked (#2552).
--   4. mcdo_unlink_store (20261228100200 body): restore mode locks {the store} U {the listed stores} in ONE ascending loop (#2529); every mode locks the post
--      FOR NO KEY UPDATE and re-checks its client (not_mcdo, nothing written) before the token check and any write.
--   5. mcdo_delete_stores: all ids FOR UPDATE ascending in one statement, then the linked posts FOR NO KEY UPDATE ascending, then the DELETE limited to the locked
--      set. lock_timeout 5s (the post wait was bounded at 5s inside the delete trigger before; the new pre-lock stays bounded the same way).
--
-- LOCK ORDER after this file (names: MS mcdo_stores rows, IX(d) the index entry of mcdo_stores_detachment_id_uq, D detachments, RC recon row, R roving list,
-- G guard_uirs, S uir_mcdo_sends, C chain marks): MS -> D -> RC -> R -> G -> S -> C, ascending id inside each table, (G, S) as per-report pairs.
--   save   : MS{store, holder} asc -> D(v_posts) asc -> [link: client re-check] -> IX(final post) -> G(all reports of v_posts) share asc -> [link: S via
--            mcdo_lock_send_rows asc] -> RC delete (trigger: R, G, invalidate) -> invalidate (held) -> C flush.
--   link   : MS{store, stores on the post} asc -> D(post) -> IX(post) -> RC / R -> trigger (R, G share asc, invalidate, C).
--   unlink : restore mode MS{store U listed} asc -> D(post) -> RC insert (trigger: G, S, C) -> R insert; other modes MS(store) -> D(post).
--   delete : MS(ids) asc -> D(linked posts) asc -> DELETE (the trigger only re-takes held posts).
-- The exclusion argument per edge is in the plan; the residual cycles this file does NOT remove are listed next.
--
-- RESIDUALS (a victim gets 40P01; the app retries once a keep (fields-only) store save and the token-mode unlink RPC; a link or unlink store save and mcdo_link_store get one attempt):
--   E1   (#2549) the recon trigger re-scans a post's reports and can find one filed or approved after the report set the save read: keep-save retry / same-moment message.
--   E1b  the restore helper's re-scan inside the unlink restore after the chain marks were flushed: covered by the token-unlink retry.
--   E2   a mcdo_stores writer adding an index entry (a link) before it holds the post: none known among these RPCs.
--   E3   (#2840) a site (stores) move: the resync trigger locks reports before the zz trigger asks for the destination post FOR SHARE; a store save holding that
--        post wants those reports. NOT covered when the site update is the victim.
--   E4   (#2866) external store-row writers outside these RPCs (the import's stamping and closure update chunks of store ids with no ordered pre-lock): no
--        index entry, but they can meet a multi-store RPC in reverse store order.
--
-- ORDER: either order with the app deploy; normal post-merge apply. (The app change only adds a retry on 40P01 and friendlier messages.)
-- ROLLBACK: docs/runbooks/2027-01-16-mcdo-roving-lock-order-rollback.sql (GENERATED by scripts/mcdo-form/gen-mcdo-pause-hold-undone-rollback.mjs). Run it BEFORE
-- docs/runbooks/2026-12-28-mcdo-roving-rollback.sql if that one is ever needed (and before the 2027-01-08 / 2027-01-12 rollbacks: it refuses otherwise).

set local lock_timeout = '5s';

-- 1. The lock-only helper. invalidate_mcdo_sends takes, per send row (state <> 'not_eligible') of the given reports ascending by uir_id, the report row FOR SHARE
--    and then (inside mcdo_apply_state_rules) the send row FOR UPDATE. mcdo_save_store used to call it twice around its recon DELETE only to take those locks
--    before the DELETE's trigger took them; this takes exactly those two locks and writes nothing (no input_rev bump, no event, no chain mark). SECURITY DEFINER:
--    service_role holds SELECT only on uir_mcdo_sends and FOR UPDATE needs UPDATE; it can already do more through invalidate_mcdo_sends. NULL or empty = 0 rows
--    (never "every send").
create or replace function public.mcdo_lock_send_rows(p_uir_ids uuid[]) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $fn$
declare
  rec  record;
  v_n  integer := 0;
begin
  if p_uir_ids is null or cardinality(p_uir_ids) = 0 then return 0; end if;
  for rec in
    select s.uir_id from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
      left join public.stores st on st.id = g.store_id
     where s.state <> 'not_eligible'
       and s.uir_id = any (p_uir_ids)
     order by s.uir_id
  loop
    perform 1 from public.guard_uirs g where g.id = rec.uir_id for share;
    perform 1 from public.uir_mcdo_sends s where s.uir_id = rec.uir_id for update;
    if found then v_n := v_n + 1; end if;
  end loop;
  return v_n;
end
$fn$;
revoke all on function public.mcdo_lock_send_rows(uuid[]) from public, anon, authenticated;
grant execute on function public.mcdo_lock_send_rows(uuid[]) to service_role;
comment on function public.mcdo_lock_send_rows(uuid[]) is
  'Takes the (guard_uirs FOR SHARE, uir_mcdo_sends FOR UPDATE) lock pair of every non-not_eligible send row of the given reports, ascending by uir_id, exactly as invalidate_mcdo_sends does, and writes nothing (20270116100200, #2551). Returns the number of send rows locked; NULL or empty = 0. SECURITY DEFINER (service_role may only read the send rows), service_role only.';

-- 2. mcdo_save_store: the 20270108100600 body plus two marked edits (same signature, SECURITY INVOKER, search_path and lock_timeout; grants restated below):
--    (a) a link re-reads the target's client_id right after the posts are locked (the lock makes the statement see a reassignment committed during the wait): a
--        post that left the McDo client answers not_mcdo with nothing written;
--    (b) the invalidate_mcdo_sends call before the recon DELETE is mcdo_lock_send_rows (#2551): same locks, no second re-decision.
CREATE OR REPLACE FUNCTION public.mcdo_save_store(
  p_store_id uuid,
  p_client_id uuid,
  p_fields jsonb,
  p_link text,
  p_detachment_id uuid,
  p_editor uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_fields jsonb := coalesce(p_fields, '{}'::jsonb);
  v_client_id uuid;
  r record;
  v_found boolean := false;
  v_cur_det uuid;
  v_cur_agency text;
  v_holder boolean := false;
  v_holder_code text;
  v_holder_name text;
  v_eff text;
  v_new_agency text;
  v_agency_changed boolean;
  v_final_det uuid;
  v_cname text;
  v_posts uuid[];
  v_uirs uuid[];
  v_opened boolean := coalesce(current_setting('app.mcdo_dirty_batch', true), '') <> 'on';
BEGIN
  IF p_link IS NULL OR p_link NOT IN ('keep', 'link', 'unlink') OR (p_link = 'link' AND p_detachment_id IS NULL) THEN
    RETURN jsonb_build_object('status', 'bad_input');
  END IF;

  IF p_link = 'link' THEN
    -- Plain read, no lock: the detachments row is only locked (by the store trigger) after the store rows.
    SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id;
    IF v_client_id IS NULL OR v_client_id IS DISTINCT FROM p_client_id THEN
      RETURN jsonb_build_object('status', 'not_mcdo');
    END IF;
  END IF;

  -- Lock the edited store and (link only) the store currently on the target, in id order, in ONE statement (a FOR loop: SELECT INTO would
  -- lock only the first row).
  FOR r IN
    SELECT s.id, s.store_code, s.store_name, s.detachment_id, s.agency
      FROM public.mcdo_stores s
     WHERE s.id = p_store_id OR (p_link = 'link' AND s.detachment_id = p_detachment_id)
     ORDER BY s.id
       FOR UPDATE
  LOOP
    IF r.id = p_store_id THEN
      v_found := true;
      v_cur_det := r.detachment_id;
      v_cur_agency := r.agency;
    ELSE
      v_holder := true;
      v_holder_code := r.store_code;
      v_holder_name := r.store_name;
    END IF;
  END LOOP;

  IF NOT v_found THEN
    RETURN jsonb_build_object('status', 'store_not_found');
  END IF;
  IF v_holder THEN
    RETURN jsonb_build_object('status', 'detachment_taken', 'taken_by_code', v_holder_code, 'taken_by_name', v_holder_name);
  END IF;

  -- A link to the detachment the store is already on is a fields-only save.
  v_eff := CASE WHEN p_link = 'link' AND v_cur_det IS NOT DISTINCT FROM p_detachment_id THEN 'keep' ELSE p_link END;

  v_new_agency := CASE
    WHEN v_fields ? 'agency' THEN v_fields ->> 'agency'
    WHEN v_eff = 'link' THEN 'Eaglewatch'
    WHEN v_eff = 'unlink' THEN CASE WHEN v_cur_agency = 'Eaglewatch' THEN NULL ELSE v_cur_agency END
    ELSE v_cur_agency
  END;
  v_agency_changed := NOT (v_fields ? 'agency') AND v_eff IN ('link', 'unlink') AND v_new_agency IS DISTINCT FROM v_cur_agency;
  v_final_det := CASE v_eff WHEN 'link' THEN p_detachment_id WHEN 'unlink' THEN NULL ELSE v_cur_det END;

  -- R4-B2: the posts this save can change a payload for (the one the store left, the one it is on, every roving post that LISTS it: the sender resolves a picked
  -- store by id), locked ascending FOR NO KEY UPDATE (the mode mcdo_edit_roving_store takes) BEFORE the store write and before any report is read. A site move
  -- onto one of them (the move trigger shares the destination post's row) then either committed before the report read below or waits for this save and
  -- re-decides afterwards, so no report slips out of the in-transaction re-check. The list read is race-free: mcdo_edit_roving_store key-shares the store row this
  -- call holds FOR UPDATE. The store write's trigger takes the same two rows again (same mode, no wait).
  SELECT coalesce(array_agg(DISTINCT t.x), '{}'::uuid[]) INTO v_posts
    FROM (SELECT v_cur_det AS x UNION SELECT v_final_det UNION SELECT l.detachment_id FROM public.mcdo_roving_stores l WHERE l.mcdo_store_id = p_store_id) t
   WHERE t.x IS NOT NULL;
  PERFORM 1 FROM public.detachments d WHERE d.id = ANY (v_posts) ORDER BY d.id FOR NO KEY UPDATE;

  -- #2552 (F3): the plain read at the top is stale once this call waited for the post: a client change committed meanwhile is only seen by a statement that runs
  -- AFTER the lock (a fresh READ COMMITTED snapshot), and mcdo_change_classification / the reassignment take the same post lock. A target that left the McDo client
  -- answers not_mcdo; nothing has been written yet (the store write is below).
  IF p_link = 'link' AND (SELECT d.client_id FROM public.detachments d WHERE d.id = p_detachment_id) IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('status', 'not_mcdo');
  END IF;

  -- ONE store write; its trigger moves the copies. Another writer that put a DIFFERENT store on a free target between our read and our
  -- lock cannot be seen by the lock statement (a free detachment has no row to lock), so the 1:1 index is the arbiter (D8). The franchise
  -- refusal is raised from this same sub-block, after the store UPDATE, so the store write is rolled back with it.
  BEGIN
    UPDATE public.mcdo_stores SET
      store_name      = CASE WHEN v_fields ? 'store_name'  THEN v_fields ->> 'store_name'  ELSE store_name  END,
      region          = CASE WHEN v_fields ? 'region'      THEN v_fields ->> 'region'      ELSE region      END,
      pc              = CASE WHEN v_fields ? 'pc'          THEN v_fields ->> 'pc'          ELSE pc          END,
      om_name         = CASE WHEN v_fields ? 'om_name'     THEN v_fields ->> 'om_name'     ELSE om_name     END,
      om_phone        = CASE WHEN v_fields ? 'om_phone'    THEN v_fields ->> 'om_phone'    ELSE om_phone    END,
      om_email        = CASE WHEN v_fields ? 'om_email'    THEN v_fields ->> 'om_email'    ELSE om_email    END,
      oc_name         = CASE WHEN v_fields ? 'oc_name'     THEN v_fields ->> 'oc_name'     ELSE oc_name     END,
      oc_phone        = CASE WHEN v_fields ? 'oc_phone'    THEN v_fields ->> 'oc_phone'    ELSE oc_phone    END,
      oc_email        = CASE WHEN v_fields ? 'oc_email'    THEN v_fields ->> 'oc_email'    ELSE oc_email    END,
      rgm_name        = CASE WHEN v_fields ? 'rgm_name'    THEN v_fields ->> 'rgm_name'    ELSE rgm_name    END,
      rgm_contact     = CASE WHEN v_fields ? 'rgm_contact' THEN v_fields ->> 'rgm_contact' ELSE rgm_contact END,
      rgm_email       = CASE WHEN v_fields ? 'rgm_email'   THEN v_fields ->> 'rgm_email'   ELSE rgm_email   END,
      agency          = v_new_agency,
      detachment_id   = v_final_det,
      manually_edited = true,
      edited_by       = p_editor,
      edited_at       = now(),
      updated_at      = now()
    WHERE id = p_store_id;

    -- The store UPDATE's code-sync trigger holds the detachments row lock, so a classification committed while this call waited is seen here (a fresh READ
    -- COMMITTED snapshot per statement) and one committing later waits on that lock. A real link to a franchise post is refused: a franchise decision is never
    -- erased by a link. The private exception rolls the store write (and the trigger's copies) back with this block.
    IF v_eff = 'link' AND EXISTS (SELECT 1 FROM public.mcdo_detachment_recon rc
                                   WHERE rc.detachment_id = p_detachment_id AND rc.classification = 'franchise') THEN
      RAISE EXCEPTION 'mcdo_save_store: post is franchise';
    END IF;
  EXCEPTION
  WHEN raise_exception THEN
    -- Only this block's own refusal is answered; any other raise_exception (a trigger's) is a real error. Nothing was written.
    IF SQLERRM IS DISTINCT FROM 'mcdo_save_store: post is franchise' THEN
      RAISE;
    END IF;
    RETURN jsonb_build_object('status', 'classified');
  WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_cname = CONSTRAINT_NAME;
    IF v_cname IS DISTINCT FROM 'mcdo_stores_detachment_id_uq' THEN
      RAISE;   -- any OTHER unique index (mcdo_stores_code_name_uq on a store_name patch) is a real error
    END IF;
    -- The update was rolled back with this block. Read who won (a fresh snapshot; they may even have unlinked again, then null).
    SELECT s.store_code, s.store_name INTO v_holder_code, v_holder_name
      FROM public.mcdo_stores s WHERE s.detachment_id = p_detachment_id AND s.id <> p_store_id;
    RETURN jsonb_build_object('status', 'detachment_taken', 'taken_by_code', v_holder_code, 'taken_by_name', v_holder_name);
  END;

  -- R3-B1: the posts above are re-decided IN THIS TRANSACTION. The app used to do it after the commit, and a worker that had already read the old store could
  -- pass begin_attempt in between (it compares the send row's own stored hash). Lock order: the store rows, then the detachments above, then G (every report of
  -- those posts, ascending, FOR SHARE), then S, then the chain marks LAST. R4-B1: a real link deletes the recon row, and the delete's trigger re-decides the
  -- linked post (S of that post, chain marks). Left alone that takes S of the linked post before S of the other posts (this call's own invalidation), against the
  -- ascending order the mapping save takes them in. This function cannot lock send rows itself (service_role only reads them), so a link first runs the whole set
  -- through mcdo_lock_send_rows (#2551): every (G share, S update) pair is taken there, ascending, WITHOUT a write, so the trigger's later pass and the final
  -- invalidate_mcdo_sends find them already held and this call re-decides each report exactly once (it used to be twice: input_rev + 2, a duplicate sweep event).
  -- The final pass after the delete sees the recon row gone. The chain marks are queued under one open batch and flushed once, after the last S lock.
  SELECT coalesce(array_agg(q.id ORDER BY q.id), '{}'::uuid[]) INTO v_uirs
    FROM (SELECT g.id FROM public.guard_uirs g LEFT JOIN public.stores st ON st.id = g.store_id
           WHERE coalesce(g.detachment_id, st.detachment_id) = ANY (v_posts) ORDER BY g.id FOR SHARE OF g) q;

  IF v_opened THEN
    PERFORM set_config('app.mcdo_dirty_batch', 'on', true);
    PERFORM set_config('app.mcdo_dirty_queue', '[]', true);
  END IF;

  -- #2524: name the store being edited for every re-decision below, the recon delete's trigger pass included (transaction-local; cleared before the answer).
  PERFORM set_config('app.mcdo_store_edit', p_store_id::text, true);

  -- A real link retires the "intentionally unlinked" classification (a no-op link, v_eff = keep, leaves it). A franchise row never gets here (refused above).
  IF v_eff = 'link' THEN
    PERFORM public.mcdo_lock_send_rows(p_uir_ids => v_uirs);
    DELETE FROM public.mcdo_detachment_recon WHERE detachment_id = p_detachment_id;
  END IF;

  PERFORM public.invalidate_mcdo_sends(p_uir_ids => v_uirs, p_reason => 'store_edited');
  PERFORM set_config('app.mcdo_store_edit', '', true);
  IF v_opened THEN PERFORM public.mcdo_chain_dirty_flush(); END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'agency', v_new_agency,
    'detachment_id', v_final_det,
    'prior_detachment_id', v_cur_det,
    'agency_changed', v_agency_changed
  );
END
$fn$;

-- 3. mcdo_link_store: the 20261228100200 body plus the marked edits (same signature, SECURITY INVOKER, search_path and lock_timeout; grants restated below).
--    #2552: the post row is locked right after the store rows (the order mcdo_save_store takes them in), not by the store UPDATEs. READ COMMITTED: once that
--    lock wait ends the next statement has a FRESH snapshot, so (1) the post's client is re-read in the lock statement (not_mcdo, nothing written), (2) a store that
--    reached the post after the store loop (a concurrent save's link) is not in v_locked and answers detachment_taken, and (3) the move below unlinks only the
--    stores this call locked, never one it did not.
create or replace function public.mcdo_link_store(
  p_detachment_id uuid,
  p_client_id uuid,
  p_store_id uuid,
  p_expect_unclassified boolean DEFAULT false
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
  v_link_token timestamptz;
  v_holder_code text;
  v_holder_name text;
  v_prior_cls text;
  v_prior_note text;
  v_prior_by uuid;
  v_prior_at timestamptz;
  v_prior_recon jsonb;
  v_list jsonb;
  v_locked uuid[] := '{}'::uuid[];
BEGIN
  -- Plain read, no lock: the detachments row is only locked after the store rows (see LOCK ORDER above).
  SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id;
  IF v_client_id IS NULL OR v_client_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('status', 'not_mcdo');
  END IF;

  -- Lock every involved store row, in id order. A FOR loop, not SELECT INTO: INTO fetches one row and would lock only that one. The locked ids are kept (v_locked).
  FOR r IN
    SELECT s.id, s.store_code, s.detachment_id
      FROM public.mcdo_stores s
     WHERE s.id = p_store_id OR s.detachment_id = p_detachment_id
     ORDER BY s.id
       FOR UPDATE
  LOOP
    v_locked := array_append(v_locked, r.id);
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

  -- #2552: the post row, FOR NO KEY UPDATE (the mode mcdo_save_store, the unlink and mcdo_change_classification take), BEFORE the store writes. The client is read in
  -- this same statement, so a reassignment committed while this call waited is seen (nothing has been written yet).
  SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;
  IF v_client_id IS NULL OR v_client_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('status', 'not_mcdo');
  END IF;
  -- A store on the post that the store loop did not lock reached it after that loop (a concurrent save's link, committed during the wait above). Moving it would
  -- silently undo that link: answer the same refusal the unique index gives. A holder the store loop DID see (in v_locked) is still the intended move.
  SELECT s.store_code, s.store_name INTO v_holder_code, v_holder_name
    FROM public.mcdo_stores s WHERE s.detachment_id = p_detachment_id AND s.id <> ALL (v_locked) LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('status', 'detachment_taken', 'taken_by_code', v_holder_code, 'taken_by_name', v_holder_name);
  END IF;

  -- D13 (#2077): ALL the writes are one sub-block, so a unique violation on the 1:1 index rolls every one of them back. Another writer that put a
  -- DIFFERENT store on this detachment without the post lock (a writer outside these RPCs, E2) is invisible to the lock statement above and to the
  -- unlink-others UPDATE below (READ COMMITTED snapshots); our link UPDATE then waits on the unique index and fails with 23505 when that writer
  -- commits. mcdo_save_store catches the same violation (D8): so do we, and answer the same refusal. (mcdo_save_store itself holds the post first now, so it
  -- meets this call on the post lock above.) The classified refusal (p_expect_unclassified) is raised from the same sub-block, after the detachments UPDATE, so
  -- it adds no lock wait before the unique-index wait above.
  BEGIN
  -- Move semantics: unlink any other store of this detachment, like mcdo_unlink_store (flag cleared only where it is still
    -- 'Eaglewatch'). Done before the link so the 1:1 partial unique index on detachment_id is never violated. Only stores this call locked (v_locked).
    UPDATE public.mcdo_stores
       SET detachment_id = NULL,
           agency = CASE WHEN agency = 'Eaglewatch' THEN NULL ELSE agency END,
           updated_at = now()
     WHERE detachment_id = p_detachment_id AND id <> p_store_id AND id = ANY (v_locked);

    UPDATE public.mcdo_stores
       SET detachment_id = p_detachment_id, agency = 'Eaglewatch', updated_at = now()
     WHERE id = p_store_id;

    -- detachments has no updated_at.
    UPDATE public.detachments SET store_code = v_store_code WHERE id = p_detachment_id;

    -- The post lock above is held, so a classification committed while this call waited is seen here (READ COMMITTED takes a fresh snapshot per statement) and one
    -- committing later waits on that lock. Refused: any classification when the caller expects an unclassified post (queue links), and
    -- a franchise post whatever the flag says (a franchise decision is never erased by a link). The private exception rolls every write of this block back.
    IF EXISTS (SELECT 1 FROM public.mcdo_detachment_recon rc
                WHERE rc.detachment_id = p_detachment_id AND (p_expect_unclassified OR rc.classification = 'franchise')) THEN
      RAISE EXCEPTION 'mcdo_link_store: post already classified';
    END IF;

    -- The recon row this link replaces is captured by the DELETE itself (RETURNING), under the locks this call already holds, so no read made earlier by
    -- the app can differ from what was deleted. A franchise row never reaches this DELETE (refused above), so the franchise trigger (trg_mcdo_recon_franchise_reset)
    -- does not fire on it; the DELETE is still the block's last lock-taking statement (F7).
    -- B1 (20261228100200): the recon DELETE of a roving post fires the trigger that deletes its store list, so the list is captured here first, under the
    -- detachments lock this call already holds (a list edit takes it too), and handed back in prior_recon.roving_stores for the compensating unlink.
    SELECT coalesce(jsonb_agg(jsonb_build_object('store', l.mcdo_store_id, 'created_by', l.created_by, 'created_at', l.created_at) ORDER BY l.mcdo_store_id), '[]'::jsonb)
      INTO v_list FROM public.mcdo_roving_stores l WHERE l.detachment_id = p_detachment_id;
    DELETE FROM public.mcdo_detachment_recon WHERE detachment_id = p_detachment_id
    RETURNING classification, note, reviewed_by, reviewed_at INTO v_prior_cls, v_prior_note, v_prior_by, v_prior_at;

  EXCEPTION
  WHEN raise_exception THEN
    -- Only this block's own refusal is answered; any other raise_exception (a trigger's) is a real error. Every write above was rolled back with the block:
    -- the post's recon row (any classification) is untouched.
    IF SQLERRM IS DISTINCT FROM 'mcdo_link_store: post already classified' THEN
      RAISE;
    END IF;
    RETURN jsonb_build_object('status', 'classified');
  WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_cname = CONSTRAINT_NAME;
    IF v_cname IS DISTINCT FROM 'mcdo_stores_detachment_id_uq' THEN
      RAISE;   -- any OTHER unique violation is a real error
    END IF;
    -- Every write above was rolled back with this block. Read who won (a fresh snapshot; they may even have unlinked again, then null).
    SELECT s.store_code, s.store_name INTO v_holder_code, v_holder_name
      FROM public.mcdo_stores s WHERE s.detachment_id = p_detachment_id AND s.id <> p_store_id;
    RETURN jsonb_build_object('status', 'detachment_taken', 'taken_by_code', v_holder_code, 'taken_by_name', v_holder_name);
  END;

  -- v_store_det is the store's link as read UNDER the row lock above: null when this call linked it, p_detachment_id when it was already linked
  -- to this detachment (a repeat or a concurrent identical link). The caller undoes a link only when this call made it (prior is null).
  -- link_token: the store row's updated_at after every write above (an after-trigger may have touched the row), read under the row lock still held, so it is
  -- the value this call left. mcdo_unlink_store(.., p_expected_updated_at) undoes only while the row still carries it.
  SELECT s.updated_at INTO v_link_token FROM public.mcdo_stores s WHERE s.id = p_store_id;
  -- prior_recon: null when the post had no recon row, else {classification, note, reviewed_by, reviewed_at}: what the closed-store compensation hands back to
  -- mcdo_unlink_store(.., p_restore_recon) so a refused link does not erase the post's earlier classification (a franchise row is never deleted by a link).
  v_prior_recon := CASE WHEN v_prior_cls IS NULL THEN NULL
                        ELSE jsonb_build_object('classification', v_prior_cls, 'note', v_prior_note, 'reviewed_by', v_prior_by, 'reviewed_at', v_prior_at)
                             || CASE WHEN v_prior_cls = 'roving' THEN jsonb_build_object('roving_stores', v_list) ELSE '{}'::jsonb END END;
  RETURN jsonb_build_object('status', 'ok', 'store_id', p_store_id, 'store_code', v_store_code, 'prior_detachment_id', v_store_det, 'link_token', v_link_token, 'prior_recon', v_prior_recon);
END
$fn$;

-- 4. mcdo_unlink_store: the 20261228100200 body plus the marked edits (same signature, SECURITY INVOKER, search_path and lock_timeout; grants restated below).
--    #2529: restore mode (a roving post's list comes back) locks {this store} U {the listed stores} in ONE ascending loop: this call's store FOR UPDATE, the others FOR
--    KEY SHARE. It used to lock its own store first and the listed stores after, in list order: two compensating unlinks of crossed pairs (post P lists B and links A,
--    post Q lists A and links B) each held one store and wanted the other. The union is used ONLY when the restore will actually bring a list back (the guard below,
--    the same one the restore uses): jsonb_array_elements raises on a non-array, where that input has always unlinked normally.
--    #2552 (F3): in EVERY mode the post row is then locked FOR NO KEY UPDATE and its client re-read in that statement, before the token check and any write: a post
--    reassigned to another client while this call waited answers not_mcdo with nothing written (the old plain read at the top is stale after a wait).
create or replace function public.mcdo_unlink_store(
  p_detachment_id uuid,
  p_client_id uuid,
  p_store_id uuid DEFAULT NULL,
  p_expected_updated_at timestamptz DEFAULT NULL,
  p_restore_recon jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_client_id uuid;
  v_store_id uuid;
  v_store_code text;
  v_updated_at timestamptz;
  v_restored integer;
  v_union boolean := false;
  v_row record;
BEGIN
  IF p_expected_updated_at IS NOT NULL AND p_store_id IS NULL THEN
    RETURN jsonb_build_object('status', 'bad_input');
  END IF;
  -- p_restore_recon is the token undo's compensation only (pair mode + token): without both it is refused and nothing is written.
  IF p_restore_recon IS NOT NULL AND (p_expected_updated_at IS NULL OR p_store_id IS NULL OR jsonb_typeof(p_restore_recon) <> 'object') THEN
    RETURN jsonb_build_object('status', 'bad_input');
  END IF;

  -- Plain read, no lock: the detachments row is only locked after the store row (see LOCK ORDER in 20261124100000).
  SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id;
  IF v_client_id IS NULL OR v_client_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('status', 'not_mcdo');
  END IF;

  -- The store row(s), locked FIRST. Pair mode names the store; detachment mode finds it through the 1:1 partial unique index.
  -- Either way the WHERE is re-checked after any wait, so a store moved meanwhile matches nothing (and updated_at is the value after that wait).
  v_union := p_restore_recon IS NOT NULL AND p_restore_recon ->> 'classification' = 'roving' AND jsonb_typeof(p_restore_recon -> 'roving_stores') = 'array';
  IF v_union THEN
    -- B1 / #2529: a restored ROVING row brings its store list back (prior_recon.roving_stores). This call's own store and the listed stores are locked in ONE ascending
    -- loop (own store FOR UPDATE, the others FOR KEY SHARE), so a concurrent unlink / link / save that needs two of them meets this call in the same order.
    FOR v_row IN
      SELECT x.id FROM (SELECT p_store_id AS id
                         UNION SELECT (e ->> 'store')::uuid FROM jsonb_array_elements(p_restore_recon -> 'roving_stores') e) x
       WHERE x.id IS NOT NULL ORDER BY x.id
    LOOP
      IF v_row.id = p_store_id THEN
        SELECT s.id, s.store_code, s.updated_at INTO v_store_id, v_store_code, v_updated_at
          FROM public.mcdo_stores s WHERE s.id = p_store_id AND s.detachment_id = p_detachment_id FOR UPDATE;
      ELSE
        PERFORM 1 FROM public.mcdo_stores s WHERE s.id = v_row.id FOR KEY SHARE;
      END IF;
    END LOOP;
  ELSE
    SELECT s.id, s.store_code, s.updated_at INTO v_store_id, v_store_code, v_updated_at
      FROM public.mcdo_stores s
     WHERE s.detachment_id = p_detachment_id
       AND (p_store_id IS NULL OR s.id = p_store_id)
     FOR UPDATE;
  END IF;
  IF v_store_id IS NULL THEN
    RETURN jsonb_build_object('status', 'not_linked');
  END IF;

  -- #2552 (F3): the post row after the store row(s), the client re-read in the SAME statement (a fresh snapshot after the wait). Nothing has been written yet.
  SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;
  IF v_client_id IS NULL OR v_client_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('status', 'not_mcdo');
  END IF;

  -- The guard: the pair is linked but the row was written since the caller's link (unlinked and linked again by someone else, or edited): not ours to undo.
  IF p_expected_updated_at IS NOT NULL AND v_updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN jsonb_build_object('status', 'changed');
  END IF;

  -- Unlink + drop the Eaglewatch flag the link set (never any other agency). The row is locked, so reading agency here is race-free.
  UPDATE public.mcdo_stores
     SET detachment_id = NULL,
         agency = CASE WHEN agency = 'Eaglewatch' THEN NULL ELSE agency END,
         updated_at = now()
   WHERE id = v_store_id;

  -- detachments has no updated_at. Only the code this store set; a different (or already null) code is left alone.
  UPDATE public.detachments SET store_code = NULL
   WHERE id = p_detachment_id AND store_code = v_store_code;

  -- Restore the recon row the refused link deleted (mcdo_link_store's prior_recon), in THIS transaction. The post lock was taken above (and is re-taken here, a
  -- no-op: FOR NO KEY UPDATE, the strength mcdo_change_classification holds) BEFORE the insert (F7). Order stays mcdo_stores -> detachments -> (trigger) guard_uirs
  -- -> sends. The insert fires trg_mcdo_recon_franchise_reset, so a restored
  -- franchise row resets the post's unlocked sends here. An invalid classification raises (23514) and the whole undo rolls back with it. ON CONFLICT DO
  -- NOTHING: a row that already exists is a newer decision and is kept.
  IF p_restore_recon IS NOT NULL THEN
    PERFORM 1 FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;
    -- R3-B2: a restored roving row takes the post's reports' G locks (ascending, FOR SHARE) here, BEFORE the recon insert: the insert's trigger flushes and locks
    -- the chain markers (C), and the list helper's own G pre-lock would otherwise come after C (a pending report's approval holds G and waits for that marker).
    -- The helper and the trigger then only re-acquire locks already held.
    IF v_union THEN
      PERFORM 1 FROM public.guard_uirs g LEFT JOIN public.stores st ON st.id = g.store_id
       WHERE coalesce(g.detachment_id, st.detachment_id) = p_detachment_id ORDER BY g.id FOR SHARE OF g;
    END IF;
    INSERT INTO public.mcdo_detachment_recon (detachment_id, classification, note, reviewed_by, reviewed_at)
    VALUES (p_detachment_id, p_restore_recon ->> 'classification', p_restore_recon ->> 'note',
            nullif(p_restore_recon ->> 'reviewed_by', '')::uuid, coalesce(nullif(p_restore_recon ->> 'reviewed_at', '')::timestamptz, now()))
    ON CONFLICT (detachment_id) DO NOTHING;
    -- the list goes in AFTER the roving recon row (R2-B4: the helper refuses a post that is not roving); it re-decides the post's reports itself
    IF v_union THEN
      v_restored := public.mcdo_restore_roving_list(p_detachment_id, p_client_id, p_restore_recon -> 'roving_stores');
      -- R3-B3: 0 is right when a newer decision holds the post (no roving row, or a list already there) or every listed store is gone; it is a LOST list when the
      -- post is still roving with no list while a listed store exists. That answers an error (the whole undo rolls back), never ok with the list gone.
      IF v_restored = 0
         AND EXISTS (SELECT 1 FROM public.mcdo_detachment_recon r WHERE r.detachment_id = p_detachment_id AND r.classification = 'roving')
         AND NOT EXISTS (SELECT 1 FROM public.mcdo_roving_stores l WHERE l.detachment_id = p_detachment_id)
         AND EXISTS (SELECT 1 FROM public.mcdo_stores s WHERE s.id IN (SELECT (e ->> 'store')::uuid FROM jsonb_array_elements(p_restore_recon -> 'roving_stores') e)) THEN
        RAISE EXCEPTION 'mcdo unlink: the roving store list could not be restored' USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object('status', 'ok', 'store_id', v_store_id, 'store_code', v_store_code);
END
$fn$;

-- 5. mcdo_delete_stores (the import undo): language sql -> plpgsql, same arguments, return type and SET clauses (SECURITY INVOKER: it deletes exactly what
--    service_role may already delete). The one unordered DELETE took the store rows in scan order, and its per-row delete trigger then took each linked post in scan
--    order too, so two concurrent deletes (or a delete against a link / unlink / save) could cross on the store rows or on two posts. Now: (1) every id FOR UPDATE
--    ascending in one statement, (2) the posts those stores are linked to FOR NO KEY UPDATE ascending (the trigger's per-row post writes then only re-take held rows,
--    whatever the scan order), (3) the DELETE limited to the stores locked in (1). Each store is held FOR UPDATE, so no writer can link or unlink it between (2) and (3)
--    and the post set cannot change. The two RESTRICT foreign keys (roving list, report pick) still refuse the whole statement (23503): all or nothing.
--    lock_timeout 5s: the post wait was bounded at 5s inside the delete trigger (mcdo_link_store's SET) only for the link, so the delete's own waits were unbounded
--    before; the new pre-locks must not wait forever.
create or replace function public.mcdo_delete_stores(p_ids uuid[]) returns integer
language plpgsql volatile security invoker
set search_path = public, pg_temp
set lock_timeout = '5s'
as $fn$
declare
  v_ids uuid[];
  v_n   integer;
begin
  select coalesce(array_agg(q.id order by q.id), '{}'::uuid[]) into v_ids
    from (select s.id from public.mcdo_stores s where s.id = any (p_ids) order by s.id for update) q;
  perform 1 from (select d.id from public.detachments d
                   where d.id in (select s.detachment_id from public.mcdo_stores s where s.id = any (v_ids) and s.detachment_id is not null)
                   order by d.id for no key update) x;
  delete from public.mcdo_stores where id = any (v_ids);
  get diagnostics v_n = row_count;
  return v_n;
end
$fn$;
revoke all on function public.mcdo_delete_stores(uuid[]) from public, anon, authenticated;
grant execute on function public.mcdo_delete_stores(uuid[]) to service_role;
comment on function public.mcdo_delete_stores(uuid[]) is
  'The import undo''s store delete (20261228100200, R2-B2; lock order 20270116100200): every id in ONE statement, so a RESTRICT reference (roving list, report pick) refuses all of them. The stores are locked FOR UPDATE ascending, then the posts they are linked to FOR NO KEY UPDATE ascending, then deleted. SECURITY INVOKER, lock_timeout 5s, service_role only.';

-- 6. Grants restated on every function of this file (CREATE OR REPLACE keeps them; the replaced bodies are checked below).
revoke all on function public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid) from public, anon, authenticated;
revoke all on function public.mcdo_link_store(uuid, uuid, uuid, boolean) from public, anon, authenticated;
revoke all on function public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid) to service_role;
grant execute on function public.mcdo_link_store(uuid, uuid, uuid, boolean) to service_role;
grant execute on function public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz, jsonb) to service_role;

-- 7. Postconditions (catalog only, replay-safe): one function by each name, the security modes, the SET pins, the grants, the new bodies live.
do $mig$
declare
  v_help oid := to_regprocedure('public.mcdo_lock_send_rows(uuid[])');
  v_save oid := to_regprocedure('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid)');
  v_link oid := to_regprocedure('public.mcdo_link_store(uuid,uuid,uuid,boolean)');
  v_unl  oid := to_regprocedure('public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)');
  v_del  oid := to_regprocedure('public.mcdo_delete_stores(uuid[])');
  v_oid  oid;
  v_src  text;
begin
  if v_help is null or v_save is null or v_link is null or v_unl is null or v_del is null then
    raise exception 'mcdo roving lock order postconditions failed: a function is missing' using errcode = 'P0001';
  end if;
  if (select count(*) from pg_proc where pronamespace = 'public'::regnamespace
        and proname in ('mcdo_lock_send_rows', 'mcdo_save_store', 'mcdo_link_store', 'mcdo_unlink_store', 'mcdo_delete_stores')) <> 5 then
    raise exception 'mcdo roving lock order postconditions failed: an overload exists' using errcode = 'P0001';
  end if;
  if not exists (select 1 from pg_proc where oid = v_help and prosecdef)
     or exists (select 1 from pg_proc where oid in (v_save, v_link, v_unl, v_del) and prosecdef) then
    raise exception 'mcdo roving lock order postconditions failed: security mode' using errcode = 'P0001';
  end if;
  foreach v_oid in array array[v_save, v_link, v_unl] loop
    if not exists (select 1 from pg_proc p, unnest(p.proconfig) c where p.oid = v_oid and c = 'lock_timeout=5s') then
      raise exception 'mcdo roving lock order postconditions failed: lock_timeout lost' using errcode = 'P0001';
    end if;
  end loop;
  if not exists (select 1 from pg_proc p, unnest(p.proconfig) c where p.oid = v_del and c = 'lock_timeout=5s') then
    raise exception 'mcdo roving lock order postconditions failed: mcdo_delete_stores lock_timeout' using errcode = 'P0001';
  end if;
  foreach v_oid in array array[v_help, v_save, v_link, v_unl, v_del] loop
    if not exists (select 1 from pg_proc p, unnest(p.proconfig) c where p.oid = v_oid and c = 'search_path=public, pg_temp')
       or has_function_privilege('anon', v_oid, 'execute') or has_function_privilege('authenticated', v_oid, 'execute')
       or exists (select 1 from pg_proc q, aclexplode(q.proacl) a where q.oid = v_oid and a.grantee = 0)
       or not has_function_privilege('service_role', v_oid, 'execute') then
      raise exception 'mcdo roving lock order postconditions failed: grants or search_path' using errcode = 'P0001';
    end if;
  end loop;
  -- body markers: the helper replaces the first invalidate of the save (exactly one invalidate_mcdo_sends( left, the store-edit marker kept)
  select prosrc into v_src from pg_proc where oid = v_save;
  if position('mcdo_lock_send_rows(' in v_src) = 0 or position('app.mcdo_store_edit' in v_src) = 0
     or (length(v_src) - length(replace(v_src, 'invalidate_mcdo_sends(', ''))) / length('invalidate_mcdo_sends(') <> 1
     or position('mcdo_lock_send_rows(' in v_src) > position('DELETE FROM public.mcdo_detachment_recon' in v_src) then
    raise exception 'mcdo roving lock order postconditions failed: mcdo_save_store body' using errcode = 'P0001';
  end if;
  -- link: the post lock sits between the store loop and the first store write, and the move is limited to the locked set
  select prosrc into v_src from pg_proc where oid = v_link;
  if position('v_locked' in v_src) = 0
     or position('FOR NO KEY UPDATE' in v_src) = 0
     or position('FOR NO KEY UPDATE' in v_src) > position('SET detachment_id = p_detachment_id' in v_src)
     or position('FOR UPDATE' in v_src) > position('FOR NO KEY UPDATE' in v_src) then
    raise exception 'mcdo roving lock order postconditions failed: mcdo_link_store body' using errcode = 'P0001';
  end if;
  -- unlink: the union loop and the client check before the first store write
  select prosrc into v_src from pg_proc where oid = v_unl;
  if position('SELECT p_store_id AS id' in v_src) = 0
     or position('FOR NO KEY UPDATE' in v_src) = 0
     or position('FOR NO KEY UPDATE' in v_src) > position('UPDATE public.mcdo_stores' in v_src) then
    raise exception 'mcdo roving lock order postconditions failed: mcdo_unlink_store body' using errcode = 'P0001';
  end if;
  -- delete: plpgsql, stores FOR UPDATE, then the posts FOR NO KEY UPDATE, both before the DELETE
  select prosrc into v_src from pg_proc where oid = v_del;
  if not exists (select 1 from pg_proc p join pg_language l on l.oid = p.prolang where p.oid = v_del and l.lanname = 'plpgsql')
     or position('for update' in v_src) = 0
     or position('for no key update' in v_src) < position('for update' in v_src)
     or position('delete from public.mcdo_stores' in v_src) < position('for no key update' in v_src) then
    raise exception 'mcdo roving lock order postconditions failed: mcdo_delete_stores body' using errcode = 'P0001';
  end if;
end
$mig$;
