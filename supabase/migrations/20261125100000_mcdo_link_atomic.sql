-- 20261125100000_mcdo_link_atomic.sql
-- McDonald's Stores Reconcile: link a store to a detachment ATOMICALLY (issue #2013; the mirror of #1984's unlink fix).
--
-- linkOne (reconcile/actions.ts) used to do its work in separate PostgREST calls, each its own transaction: link the store (detachment_id +
-- agency), THEN write detachments.store_code, THEN delete the mcdo_detachment_recon row. An unlink (mcdo_unlink_store) landing between
-- the store write and the code write nulled the store link, and the link's late code write then left detachments.store_code SET on a
-- detachment with no store. Bulk-confirm skips a detachment whose store_code is set as "already linked", so that detachment could
-- never be re-linked by a bulk confirm. The old path also checked the target store with a plain read and wrote afterwards, so two
-- editors could both pass the "free store" check, and ignored the errors of its move / code / recon writes.
--
-- public.mcdo_link_store(p_detachment_id, p_client_id, p_store_id) does all of it in ONE transaction and returns jsonb
-- {status, store_id, store_code}: status 'ok' | 'not_mcdo' | 'store_not_found' | 'store_taken'; store_id / store_code only on 'ok'.
--   1. the detachment must belong to p_client_id (plain read, no lock) else 'not_mcdo';
--   2. LOCK the mcdo_stores rows FIRST: the target store and any store currently linked to this detachment, in id order, in one
--      statement (ORDER BY id FOR UPDATE) so two concurrent links that share a store can never take the locks in opposite orders;
--   3. re-verify UNDER the lock (a FOR UPDATE re-checks its WHERE after waiting, so these are the committed, current values):
--      target missing -> 'store_not_found'; target linked to a DIFFERENT detachment -> 'store_taken'; nothing is written on a refusal;
--   4. move semantics: unlink any OTHER store linked to this detachment, then link the target (detachment_id, agency 'Eaglewatch',
--      updated_at), then set detachments.store_code to the target's code, then delete the detachment's mcdo_detachment_recon row
--      (a linked detachment is no longer "intentionally unlinked").
--
-- BEHAVIOUR CHANGE vs the old linkOne: the store that is moved AWAY from this detachment now gets the same treatment as
-- mcdo_unlink_store gives it: detachment_id = NULL, updated_at = now(), and its agency is cleared ONLY where it is still 'Eaglewatch'
-- (the label a link sets), so a manually set agency is kept. The old code left that agency as 'Eaglewatch' on a store nobody was
-- linked to any more.
--
-- LOCK ORDER (the contract with mcdo_unlink_store, which the unlink server actions call): mcdo_stores rows first, then the
-- detachments row, then mcdo_detachment_recon. mcdo_unlink_store takes its one store row and then the detachments row, the same order,
-- so a concurrent link and unlink queue behind one another and cannot deadlock; the unlink then re-verifies its pair under its lock.
-- The prior store is found in the locking statement. A store that became linked to this detachment only while that statement waited
-- is picked up by the unlink-others UPDATE below (a fresh READ COMMITTED snapshot); out-of-order locking is then possible only for
-- that rare second-hop case, and Postgres' deadlock detector (40P01) is the backstop: the whole call fails and nothing is half-written.
--
-- p_client_id is McDonald's client id, passed by the caller (MCDO_CLIENT_ID in lib/mcdo-stores/constants.ts): that id exists on
-- production only (every other database seeds fresh client uuids), so it is a parameter rather than a literal.
--
-- SECURITY INVOKER: the only caller is the server action's service-role client (BYPASSRLS, ALL on all three tables); nothing is exposed
-- to a session role. EXECUTE is revoked from PUBLIC (which reaches anon and authenticated) and granted to service_role only.
-- lock_timeout 5 s: a lock wait past that fails the whole call (55P03), rolled back, never half-applied.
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

  RETURN jsonb_build_object('status', 'ok', 'store_id', p_store_id, 'store_code', v_store_code);
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.mcdo_link_store(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcdo_link_store(uuid, uuid, uuid) TO service_role;

COMMENT ON FUNCTION public.mcdo_link_store(uuid, uuid, uuid) IS
  'Atomic McDonald''s store link (#2013): re-verify the target under a row lock, move any other store off the detachment, link, set detachments.store_code and clear the recon row in one transaction. Locks mcdo_stores (id order) then detachments (mcdo_unlink_store''s order). service_role only.';
