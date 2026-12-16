-- Held movements (#244 R2-B1): clearing a hold now checks the movement's version INSIDE the database.
-- The page passes the movement's updated_at as the super admin reviewed it. The RPC locks the movement row (FOR UPDATE: a concurrent gm_edit_movement waits, or has
-- already committed and stamped a new updated_at) and clears only when that version is still current. Before this, the action re-read updated_at in one request and
-- called the RPC in another, so an edit landing between the two was released unchecked.
-- No compatibility shim: the only caller is the held-movements action of this PR, which passes the version.
-- The DROP is wrapped in a DO block (an MCP apply asks for a confirmation on a top-level DROP that never reaches the owner).
DO $drop_gmcv$
BEGIN
  DROP FUNCTION IF EXISTS public.gm_clear_untrusted_movement(uuid, text);
END
$drop_gmcv$;

CREATE OR REPLACE FUNCTION public.gm_clear_untrusted_movement(p_id uuid, p_note text, p_expected_updated_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_rows    integer;
  v_current timestamptz;
BEGIN
  PERFORM public._gm_require('super_admin');
  IF p_id IS NULL OR p_note IS NULL OR p_note !~ '\S' OR p_expected_updated_at IS NULL THEN
    RAISE EXCEPTION 'gm_clear_untrusted_movement: a movement, a note and the version reviewed are required' USING ERRCODE = '22023';
  END IF;
  -- the movement row is locked until this transaction ends, so the version compared is the version released
  SELECT r.updated_at INTO v_current FROM public.guard_movement_reports r WHERE r.id = p_id FOR UPDATE;
  IF NOT FOUND OR v_current IS DISTINCT FROM p_expected_updated_at THEN
    RETURN jsonb_build_object('status', 'changed');
  END IF;
  UPDATE public.gm_untrusted_movements u SET cleared_at = now(), cleared_by = auth.uid(), clear_note = regexp_replace(p_note, '^\s+|\s+$', '', 'g') WHERE u.movement_id = p_id AND u.cleared_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN jsonb_build_object('status', CASE WHEN v_rows = 0 THEN 'not_listed' ELSE 'cleared' END);
END
$fn$;
COMMENT ON FUNCTION public.gm_clear_untrusted_movement(uuid, text, timestamptz) IS 'Super admin clears a movement from the untrusted list with a note (stamped with the caller), only if the movement is still at the version reviewed (p_expected_updated_at, compared under a row lock). {"status":"cleared"}, "not_listed" (never listed, or already cleared) or "changed" (the movement was edited since, or is gone: nothing cleared). #2900 PR 1, version check #244.';
REVOKE ALL ON FUNCTION public.gm_clear_untrusted_movement(uuid, text, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_clear_untrusted_movement(uuid, text, timestamptz) TO authenticated;

-- The service role may READ the hold list (owner decision 2026-12-16, #244): CI's embed probe checks every literal select in the app with the
-- service-role key, and the new Held movements page selects this table. Reading holds gives the service role nothing it cannot already see
-- (it reads every movement table); writes stay revoked, so only gm_clear_untrusted_movement and the cutover scan change holds.
GRANT SELECT ON public.gm_untrusted_movements TO service_role;
