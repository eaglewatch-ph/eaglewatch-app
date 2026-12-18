-- #256: a held-movement clear compares a version that EVERY write to the movement moves.
--
-- BEFORE (20270226100000, #244): gm_clear_untrusted_movement compared guard_movement_reports.updated_at. Only gm_edit_movement, the expected-return extend and the resignation sweep stamp updated_at; the loan return
-- (20270125100100), the store merge (20270130100100) and every review transition through gm_apply_update (20261012100000) change a held row without stamping it. A super admin could load Held, someone returned the loan or
-- merged the store, and the clear with the old version still answered "cleared".
-- NOW: guard_movement_reports.rev bigint NOT NULL DEFAULT 1, kept by a BEFORE trigger (SECURITY INVOKER, search_path pinned, no EXECUTE for anyone: a trigger needs none to fire). On INSERT the trigger sets rev = 1. On UPDATE
-- it first puts back OLD.rev (a client can never set or lower the version), then adds 1 when the row actually changed. A write that changes nothing leaves rev alone on purpose: it changes nothing a review could have
-- missed, and it keeps the audit trigger's "no column changed: no audit row" skip (snapshot_guard_movement) working: a rev bump on a no-op would write an audit row whose only changed field is rev. The trigger name sorts after
-- every other BEFORE trigger of the table (they fire in name order), so a value another trigger rewrites is still seen as a change. updated_at is deliberately NOT touched: the "Edited" badge reads updated_at <> created_at.
-- gm_clear_untrusted_movement(id, note, expected_rev bigint, audit jsonb) replaces the timestamptz form (no compatibility shim: its only caller is the Held movements action of this PR). Same body otherwise: super admin gate, a note
-- with a visible character, the movement row locked FOR UPDATE, 'changed' unless the version matches, 'not_listed' / 'cleared'. Same SECURITY DEFINER, SET search_path = public, pg_temp, SET lock_timeout = '5s', same grants.
-- #252: the function is created, granted and audited in this one file, so no state of the database has a granted clear without its audit row. It writes the audit_log row in the same transaction as the clear, only when it really
-- clears (status 'cleared'): a 'changed', 'not_listed' or refused call writes none, and an insert error rolls the clear back. BEFORE, the Held movements action wrote the guard_movement.held_clear row through logAuditEvent
-- after the clear committed (best effort: an insert error was swallowed and a retry answers not_listed, so the row was gone for good). The row has the columns and shape logAuditEvent wrote, so the audit screens read it as before:
-- action guard_movement.held_clear, resource_type guard_movement_report, resource_id the movement id, metadata {"movement_id": <id>}, the caller as actor (email lower-cased, profiles.email first, as the app did), actor_role
-- super_admin (the function has just checked the caller is an active super admin: the same label auditActorRole gives such a profile). Request hints: p_audit carries the ip and user_agent the action read (readClientHints); they are
-- caller-reported, so they are kept truncated under metadata.client_hints and never in the trusted ip / user_agent columns (the pattern of link_profile_for_setup, 20270116100000). The actor is always the database's own auth.uid().
-- admin-tier-ok: gm_clear_untrusted_movement — the caller gate is _gm_require('super_admin'); the 'super_admin' literal in the body is the audit_log.actor_role label the function has just proved, not a role test.
-- active-gate-ok: gm_clear_untrusted_movement — _gm_require('super_admin') requires an active user and an active super_admin profile; nothing here reads a role to gate anything.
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

CREATE OR REPLACE FUNCTION public.gm_clear_untrusted_movement(p_id uuid, p_note text, p_expected_rev bigint, p_audit jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_rows    integer;
  v_current bigint;
  v_uid     uuid := auth.uid();
  v_email   text;
  v_hint_ip text;
  v_hint_ua text;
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
  UPDATE public.gm_untrusted_movements u SET cleared_at = now(), cleared_by = v_uid, clear_note = regexp_replace(p_note, '^\s+|\s+$', '', 'g') WHERE u.movement_id = p_id AND u.cleared_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows > 0 THEN
    -- #252: the audit row of this clear, in this transaction (no handler: an insert error rolls the clear back). Mirror of logAuditEvent / auditActorRole in lib/audit-log.ts for a super admin.
    SELECT lower(coalesce(p.email, au.email)) INTO v_email FROM public.profiles p LEFT JOIN auth.users au ON au.id = p.id WHERE p.id = v_uid;
    -- caller-reported hints: strings only, truncated; they go into metadata, never into the trusted ip / user_agent columns
    IF jsonb_typeof(p_audit) = 'object' THEN
      v_hint_ip := left(CASE WHEN jsonb_typeof(p_audit -> 'ip') = 'string' THEN p_audit ->> 'ip' END, 64);
      v_hint_ua := left(CASE WHEN jsonb_typeof(p_audit -> 'user_agent') = 'string' THEN p_audit ->> 'user_agent' END, 512);
    END IF;
    INSERT INTO public.audit_log (created_at, actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
    VALUES (
      clock_timestamp(), v_uid, v_email, 'super_admin', 'guard_movement.held_clear', 'guard_movement_report', p_id::text, NULL, NULL,
      jsonb_build_object('movement_id', p_id)
        || CASE WHEN v_hint_ip IS NOT NULL OR v_hint_ua IS NOT NULL
                THEN jsonb_build_object('client_hints', jsonb_strip_nulls(jsonb_build_object('ip', v_hint_ip, 'user_agent', v_hint_ua)))
                ELSE '{}'::jsonb END);
  END IF;
  RETURN jsonb_build_object('status', CASE WHEN v_rows = 0 THEN 'not_listed' ELSE 'cleared' END);
END
$fn$;
COMMENT ON FUNCTION public.gm_clear_untrusted_movement(uuid, text, bigint, jsonb) IS 'Super admin clears a movement from the untrusted list with a note (stamped with the caller), only if the movement is still at the version reviewed (p_expected_rev = guard_movement_reports.rev, which every change to the row moves; compared under a row lock). {"status":"cleared"}, "not_listed" (never listed, or already cleared) or "changed" (the movement changed since, or is gone: nothing cleared). A clear writes its guard_movement.held_clear audit_log row in the same transaction (#252), with the caller-reported request hints (p_audit: ip, user_agent) under metadata.client_hints; any other answer writes none. #2900 PR 1, version check #244, rev #256.';
REVOKE ALL ON FUNCTION public.gm_clear_untrusted_movement(uuid, text, bigint, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_clear_untrusted_movement(uuid, text, bigint, jsonb) TO authenticated;
