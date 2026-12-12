-- 20261216120000_mcdo_link_store_undo_guard.sql
-- mcdo_link_store reports which detachment the store was linked to BEFORE this call (additive key `prior_detachment_id`, the same key and meaning as
-- mcdo_save_store's answer, 20261127100000). Why: the Reconcile link action re-checks a closed store AFTER linking and undoes the link when the
-- re-check refuses; it may undo only a link THIS call made. mcdo_link_store answers a plain 'ok' for a pair that was already linked (an earlier
-- request, or a concurrent identical one), so no read made before the call can tell the two apart: two requests that both read the store unlinked
-- would each think the link was theirs, and the later one could delete the other's successful link. Only the linking transaction knows: it reads the
-- store row under FOR UPDATE, so `prior_detachment_id` is null when this call linked the store and equals p_detachment_id when it was already linked.
--
-- The same undo must also not delete a NEWER link. Between the recheck and the undo another editor can unlink the pair, correct the closing date and link the
-- SAME pair again; a pair-only unlink would delete that successful link. So mcdo_link_store's 'ok' answer also carries `link_token`: the store row's
-- updated_at AFTER this call's writes (read under the row lock, so it is exactly the value this call left), and mcdo_unlink_store takes an optional
-- `p_expected_updated_at`: when given, it unlinks only if the pair is still linked AND the store row's updated_at still equals that token (any later write to
-- the row, a re-link included, moved it), else answers 'changed' and writes nothing. Only the closed-store compensation passes it; the Undo button and the
-- Linked-tab unlink call the function without it, exactly as before.
--
-- Two function changes. (1) mcdo_link_store: CREATE OR REPLACE (never DROP + CREATE: a re-created function would be re-granted to anon by the default
-- privileges); the body is 20261129100000's, line for line, apart from the two extra keys of the 'ok' answer; signature, SECURITY INVOKER, search_path,
-- lock_timeout 5 s, comment (extended) and grants are unchanged. (2) mcdo_unlink_store: a 4th defaulted parameter would leave the old 3-argument function
-- beside it and make every 3-argument call ambiguous, so the 3-argument one is DROPPED and the 4-argument one created, with the same SET clauses and
-- SECURITY INVOKER; its EXECUTE is REVOKEd from PUBLIC, anon, authenticated and GRANTed to service_role on the NEW signature (a fresh function is
-- otherwise open to the default privileges). 3-argument calls (the arms, the app's Undo) keep resolving to it through the default. Every existing key of every
-- answer is unchanged, so the currently deployed app (which ignores the new keys) keeps working between this migration and the deploy; the new app treats an
-- answer WITHOUT link_token / prior_detachment_id (this migration not applied yet) as "ownership unknown" and never undoes a link.
--
-- DEPLOY (owner go only; never `supabase db push`): dry run on prod inside `begin; <this file>; rollback;` first.
-- ROLLBACK = docs/runbooks/2026-12-16-mcdo-link-store-undo-guard-rollback.sql (re-creates the 20261129100000 mcdo_link_store, drops the 4-argument
-- mcdo_unlink_store and re-creates the 20261124100000 3-argument one with its grants).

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
  v_link_token timestamptz;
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

  -- v_store_det is the store's link as read UNDER the row lock above: null when this call linked it, p_detachment_id when it was already linked
  -- to this detachment (a repeat or a concurrent identical link). The caller undoes a link only when this call made it (prior is null).
  -- link_token: the store row's updated_at after every write above (an after-trigger may have touched the row), read under the row lock still held, so it is
  -- the value this call left. mcdo_unlink_store(.., p_expected_updated_at) undoes only while the row still carries it.
  SELECT s.updated_at INTO v_link_token FROM public.mcdo_stores s WHERE s.id = p_store_id;
  RETURN jsonb_build_object('status', 'ok', 'store_id', p_store_id, 'store_code', v_store_code, 'prior_detachment_id', v_store_det, 'link_token', v_link_token);
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.mcdo_link_store(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcdo_link_store(uuid, uuid, uuid) TO service_role;

COMMENT ON FUNCTION public.mcdo_link_store(uuid, uuid, uuid) IS
  'Atomic McDonald''s store link (#2013): re-verify the target under a row lock, move any other store off the detachment, link, set detachments.store_code and clear the recon row in one transaction. Answers detachment_taken (writes nothing) when a concurrent save put another store on the detachment (#2077, D13). The ok answer carries prior_detachment_id (the store''s link before this call: null = this call linked it) and link_token (the store row''s updated_at after this call''s writes, for mcdo_unlink_store''s p_expected_updated_at). Locks mcdo_stores (id order) then detachments (mcdo_unlink_store''s order). service_role only.';

-- mcdo_unlink_store: 20261124100000's body plus the optional p_expected_updated_at guard (see the header). Pair mode only: a token without a store is refused
-- ('bad_input', nothing written), because detachment mode names no pair whose link could be told apart from a newer one.
DROP FUNCTION public.mcdo_unlink_store(uuid, uuid, uuid);

CREATE FUNCTION public.mcdo_unlink_store(
  p_detachment_id uuid,
  p_client_id uuid,
  p_store_id uuid DEFAULT NULL,
  p_expected_updated_at timestamptz DEFAULT NULL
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
BEGIN
  IF p_expected_updated_at IS NOT NULL AND p_store_id IS NULL THEN
    RETURN jsonb_build_object('status', 'bad_input');
  END IF;

  -- Plain read, no lock: the detachments row is only locked after the store row (see LOCK ORDER in 20261124100000).
  SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id;
  IF v_client_id IS NULL OR v_client_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('status', 'not_mcdo');
  END IF;

  -- The store row, locked FIRST. Pair mode names the store; detachment mode finds it through the 1:1 partial unique index.
  -- Either way the WHERE is re-checked after any wait, so a store moved meanwhile matches nothing (and updated_at is the value after that wait).
  SELECT s.id, s.store_code, s.updated_at INTO v_store_id, v_store_code, v_updated_at
    FROM public.mcdo_stores s
   WHERE s.detachment_id = p_detachment_id
     AND (p_store_id IS NULL OR s.id = p_store_id)
   FOR UPDATE;
  IF v_store_id IS NULL THEN
    RETURN jsonb_build_object('status', 'not_linked');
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

  RETURN jsonb_build_object('status', 'ok', 'store_id', v_store_id, 'store_code', v_store_code);
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz) TO service_role;

COMMENT ON FUNCTION public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz) IS
  'Atomic McDonald''s store unlink (#1984): unlink + clear the Eaglewatch agency flag + clear the matching detachments.store_code in one transaction. Locks mcdo_stores then detachments (linkOne''s order). Optional p_expected_updated_at (pair mode only; with no store: bad_input): unlinks only while the store row''s updated_at still equals it (mcdo_link_store''s link_token), else answers changed and writes nothing. service_role only.';

-- Postconditions (catalog only, replay-safe).
DO $verify_mcdo_link_store_undo_guard$
DECLARE
  problems text[] := ARRAY[]::text[];
  f constant regprocedure := 'public.mcdo_link_store(uuid,uuid,uuid)'::regprocedure;
  v_cfg text[];
  u constant regprocedure := 'public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz)'::regprocedure;
  v_ucfg text[];
BEGIN
  SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = f;
  IF v_cfg IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(v_cfg) c WHERE c LIKE 'search_path=%') THEN problems := problems || 'no pinned search_path'::text; END IF;
  IF v_cfg IS NULL OR NOT ('lock_timeout=5s' = ANY (v_cfg)) THEN problems := problems || 'lock_timeout 5s is not pinned'::text; END IF;
  IF (SELECT prosecdef FROM pg_proc WHERE oid = f) THEN problems := problems || 'SECURITY DEFINER (it must stay SECURITY INVOKER)'::text; END IF;
  IF has_function_privilege('anon', f, 'EXECUTE') THEN problems := problems || 'executable by anon'::text; END IF;
  IF has_function_privilege('authenticated', f, 'EXECUTE') THEN problems := problems || 'executable by authenticated'::text; END IF;
  IF NOT has_function_privilege('service_role', f, 'EXECUTE') THEN problems := problems || 'not executable by service_role'::text; END IF;
  IF position('prior_detachment_id' IN (SELECT prosrc FROM pg_proc WHERE oid = f)) = 0 THEN problems := problems || 'the body does not answer prior_detachment_id'::text; END IF;
  IF position('link_token' IN (SELECT prosrc FROM pg_proc WHERE oid = f)) = 0 THEN problems := problems || 'the body does not answer link_token'::text; END IF;
  -- mcdo_unlink_store: exactly one overload (the 3-argument one is gone), pinned, INVOKER, service_role only, guard present.
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'mcdo_unlink_store' AND pronamespace = 'public'::regnamespace) <> 1 THEN problems := problems || 'mcdo_unlink_store does not have exactly one overload'::text; END IF;
  IF to_regprocedure('public.mcdo_unlink_store(uuid,uuid,uuid)') IS NOT NULL THEN problems := problems || 'the 3-argument mcdo_unlink_store still exists'::text; END IF;
  SELECT proconfig INTO v_ucfg FROM pg_proc WHERE oid = u;
  IF v_ucfg IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(v_ucfg) c WHERE c LIKE 'search_path=%') THEN problems := problems || 'mcdo_unlink_store: no pinned search_path'::text; END IF;
  IF v_ucfg IS NULL OR NOT ('lock_timeout=5s' = ANY (v_ucfg)) THEN problems := problems || 'mcdo_unlink_store: lock_timeout 5s is not pinned'::text; END IF;
  IF (SELECT prosecdef FROM pg_proc WHERE oid = u) THEN problems := problems || 'mcdo_unlink_store is SECURITY DEFINER (it must stay SECURITY INVOKER)'::text; END IF;
  IF has_function_privilege('anon', u, 'EXECUTE') THEN problems := problems || 'mcdo_unlink_store executable by anon'::text; END IF;
  IF has_function_privilege('authenticated', u, 'EXECUTE') THEN problems := problems || 'mcdo_unlink_store executable by authenticated'::text; END IF;
  IF NOT has_function_privilege('service_role', u, 'EXECUTE') THEN problems := problems || 'mcdo_unlink_store not executable by service_role'::text; END IF;
  IF position('p_expected_updated_at' IN (SELECT prosrc FROM pg_proc WHERE oid = u)) = 0 THEN problems := problems || 'mcdo_unlink_store lacks the p_expected_updated_at guard'::text; END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'mcdo_link_store_undo_guard postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END $verify_mcdo_link_store_undo_guard$;
