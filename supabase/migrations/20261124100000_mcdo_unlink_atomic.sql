-- 20261124100000_mcdo_unlink_atomic.sql
-- McDonald's Stores Reconcile: unlink a store from a detachment ATOMICALLY (issue #1984).
--
-- The two unlink server actions (unlinkStorePair, unlinkDetachment) used to do their work in separate PostgREST calls: unlink the
-- store, clear the Eaglewatch agency flag, null detachments.store_code. Each call is its own transaction, so editor B could re-link the
-- SAME detachment to the SAME store between editor A's unlink and A's code clear, and A then nulled the store_code B had just written
-- (store linked, detachment.store_code null). unlinkDetachment was worse: it cleared the flag BEFORE the unlink, ignored that write's
-- error, and nulled the code unconditionally.
--
-- public.mcdo_unlink_store(p_detachment_id, p_client_id, p_store_id default null) does all three writes in ONE transaction:
--   pair mode       (p_store_id given)  : the exact pair the confirmation showed; refuses ('not_linked') when that store is no longer
--                                         linked to that detachment (another editor moved it) and changes nothing;
--   detachment mode (p_store_id null)   : unlinks whichever store is linked to the detachment ('not_linked' when none, nothing changed).
-- Returns jsonb {status, store_id, store_code}: status 'ok' | 'not_mcdo' | 'not_linked'; store_id / store_code only on 'ok'.
--
-- LOCK ORDER (the contract with linkOne in app/dashboard/reports/securityassistant/mcdonalds/stores/reconcile/actions.ts, whose writes
-- go mcdo_stores THEN detachments): this function locks the mcdo_stores row FOR UPDATE first and only then touches the detachments row,
-- the same order, so a concurrent link waits for the whole unlink and the two cannot deadlock. The pair is verified UNDER that lock (a
-- FOR UPDATE re-checks its WHERE after waiting), so a store another editor moved while we waited is never unlinked.
--   * the unlink write is detachment_id = null, updated_at = now(), and agency is cleared ONLY where it is still 'Eaglewatch'
--     (EAGLEWATCH_AGENCY in lib/mcdo-stores/constants.ts: the label the link set), so a manually set agency is kept;
--   * detachments.store_code is nulled ONLY where it still equals that store's code, so a different code is kept.
--
-- p_client_id is McDonald's client id, passed by the caller (MCDO_CLIENT_ID in lib/mcdo-stores/constants.ts): that id exists on production
-- only (every other database seeds fresh client uuids), so it is a parameter rather than a literal.
--
-- SECURITY INVOKER: the only caller is the server action's service-role client (BYPASSRLS, ALL on both tables); nothing is exposed to a
-- session role. EXECUTE is revoked from PUBLIC (which reaches anon and authenticated) and granted to service_role only.
CREATE OR REPLACE FUNCTION public.mcdo_unlink_store(
  p_detachment_id uuid,
  p_client_id uuid,
  p_store_id uuid DEFAULT NULL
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
BEGIN
  -- Plain read, no lock: the detachments row is only locked after the store row (see LOCK ORDER above).
  SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id;
  IF v_client_id IS NULL OR v_client_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('status', 'not_mcdo');
  END IF;

  -- The store row, locked FIRST. Pair mode names the store; detachment mode finds it through the 1:1 partial unique index.
  -- Either way the WHERE is re-checked after any wait, so a store moved meanwhile matches nothing.
  SELECT s.id, s.store_code INTO v_store_id, v_store_code
    FROM public.mcdo_stores s
   WHERE s.detachment_id = p_detachment_id
     AND (p_store_id IS NULL OR s.id = p_store_id)
   FOR UPDATE;
  IF v_store_id IS NULL THEN
    RETURN jsonb_build_object('status', 'not_linked');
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

REVOKE EXECUTE ON FUNCTION public.mcdo_unlink_store(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcdo_unlink_store(uuid, uuid, uuid) TO service_role;

COMMENT ON FUNCTION public.mcdo_unlink_store(uuid, uuid, uuid) IS
  'Atomic McDonald''s store unlink (#1984): unlink + clear the Eaglewatch agency flag + clear the matching detachments.store_code in one transaction. Locks mcdo_stores then detachments (linkOne''s order). service_role only.';
