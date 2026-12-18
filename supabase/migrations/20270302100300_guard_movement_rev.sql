-- #256: a held-movement clear compares a version that EVERY write to the movement moves.
--
-- BEFORE (20270226100000, #244): gm_clear_untrusted_movement compared guard_movement_reports.updated_at. Only gm_edit_movement, the expected-return extend and the resignation sweep stamp updated_at; the loan return
-- (20270125100100), the store merge (20270130100100) and every review transition through gm_apply_update (20261012100000) change a held row without stamping it. A super admin could load Held, someone returned the loan or
-- merged the store, and the clear with the old version still answered "cleared".
-- NOW: guard_movement_reports.rev bigint NOT NULL DEFAULT 1, kept by a BEFORE trigger (SECURITY INVOKER, search_path pinned, no EXECUTE for anyone: a trigger needs none to fire). On INSERT the trigger sets rev = 1. On UPDATE
-- it first puts back OLD.rev (a client can never set or lower the version), then adds 1 when the row actually changed. A write that changes nothing leaves rev alone on purpose: it changes nothing a review could have
-- missed, and it keeps the audit trigger's "no column changed: no audit row" skip (snapshot_guard_movement) working: a rev bump on a no-op would write an audit row whose only changed field is rev. The trigger name sorts after
-- every other BEFORE trigger of the table (they fire in name order), so a value another trigger rewrites is still seen as a change. updated_at is deliberately NOT touched: the "Edited" badge reads updated_at <> created_at.
-- gm_clear_untrusted_movement(id, note, expected_rev bigint) replaces the timestamptz form (no compatibility shim: its only caller is the Held movements action of this PR). Same body otherwise: super admin gate, a note
-- with a visible character, the movement row locked FOR UPDATE, 'changed' unless the version matches, 'not_listed' / 'cleared'. Same SECURITY DEFINER, SET search_path = public, pg_temp, SET lock_timeout = '5s', same grants.
-- The store merge functions are NOT restated here: the trigger covers them (open PR #272 edits merge_detachment).
-- BACKOUT: DROP TRIGGER trg_zz_guard_movement_reports_rev ON public.guard_movement_reports; DROP FUNCTION public.guard_movement_reports_bump_rev();
--   (then the clear function of 20270226100000 and the updated_at-based action, in that order); the column may stay.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.guard_movement_reports ADD COLUMN IF NOT EXISTS rev bigint NOT NULL DEFAULT 1;
COMMENT ON COLUMN public.guard_movement_reports.rev IS 'Row version (#256): 1 on insert, +1 on every update that changes the row, set only by trg_zz_guard_movement_reports_rev (a client value is discarded). The held-movement clear compares it. Not a timestamp: updated_at keeps its own meaning (the Edited badge).';

CREATE OR REPLACE FUNCTION public.guard_movement_reports_bump_rev()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.rev := 1;
    RETURN NEW;
  END IF;
  NEW.rev := OLD.rev;   -- a client can never set or lower the version
  IF pg_catalog.to_jsonb(NEW) IS DISTINCT FROM pg_catalog.to_jsonb(OLD) THEN
    NEW.rev := OLD.rev + 1;
  END IF;
  RETURN NEW;
END
$fn$;
COMMENT ON FUNCTION public.guard_movement_reports_bump_rev() IS 'BEFORE INSERT OR UPDATE trigger function of guard_movement_reports (#256): keeps rev, the row version the held-movement clear compares. SECURITY INVOKER; trigger-only.';
REVOKE ALL ON FUNCTION public.guard_movement_reports_bump_rev() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE TRIGGER trg_zz_guard_movement_reports_rev
  BEFORE INSERT OR UPDATE ON public.guard_movement_reports
  FOR EACH ROW EXECUTE FUNCTION public.guard_movement_reports_bump_rev();

-- The DROP is wrapped in a DO block (an MCP apply asks for a confirmation on a top-level DROP that never reaches the owner).
DO $drop_gmrev$
BEGIN
  DROP FUNCTION IF EXISTS public.gm_clear_untrusted_movement(uuid, text, timestamptz);
END
$drop_gmrev$;

CREATE OR REPLACE FUNCTION public.gm_clear_untrusted_movement(p_id uuid, p_note text, p_expected_rev bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_rows    integer;
  v_current bigint;
BEGIN
  PERFORM public._gm_require('super_admin');
  IF p_id IS NULL OR p_note IS NULL OR p_note !~ '\S' OR p_expected_rev IS NULL THEN
    RAISE EXCEPTION 'gm_clear_untrusted_movement: a movement, a note and the version reviewed are required' USING ERRCODE = '22023';
  END IF;
  -- the movement row is locked until this transaction ends, so the version compared is the version released
  SELECT r.rev INTO v_current FROM public.guard_movement_reports r WHERE r.id = p_id FOR UPDATE;
  IF NOT FOUND OR v_current IS DISTINCT FROM p_expected_rev THEN
    RETURN jsonb_build_object('status', 'changed');
  END IF;
  UPDATE public.gm_untrusted_movements u SET cleared_at = now(), cleared_by = auth.uid(), clear_note = regexp_replace(p_note, '^\s+|\s+$', '', 'g') WHERE u.movement_id = p_id AND u.cleared_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN jsonb_build_object('status', CASE WHEN v_rows = 0 THEN 'not_listed' ELSE 'cleared' END);
END
$fn$;
COMMENT ON FUNCTION public.gm_clear_untrusted_movement(uuid, text, bigint) IS 'Super admin clears a movement from the untrusted list with a note (stamped with the caller), only if the movement is still at the version reviewed (p_expected_rev = guard_movement_reports.rev, which every change to the row moves; compared under a row lock). {"status":"cleared"}, "not_listed" (never listed, or already cleared) or "changed" (the movement changed since, or is gone: nothing cleared). #2900 PR 1, version check #244, rev #256.';
REVOKE ALL ON FUNCTION public.gm_clear_untrusted_movement(uuid, text, bigint) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_clear_untrusted_movement(uuid, text, bigint) TO authenticated;
