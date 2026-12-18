-- #252: a successful held-movement clear can no longer miss its audit event.
--
-- BEFORE: the Held movements action called gm_clear_untrusted_movement, the clear committed, and only then did the action write the guard_movement.held_clear audit row through logAuditEvent (best effort: it swallows an
-- insert failure and the action still answered success). When that insert did not land, the row was gone for good: a retry answers not_listed and never audits.
-- NOW: gm_clear_untrusted_movement writes the audit_log row in the same transaction as the clear, only when it really clears (status 'cleared'): a 'changed', 'not_listed' or refused call writes none, and an insert
-- failure rolls the clear back. The row has the columns and shape logAuditEvent wrote, so the audit screens read it as before: action guard_movement.held_clear, resource_type guard_movement_report,
-- resource_id the movement id, metadata {"movement_id": <id>}, the caller as actor (email lower-cased, profiles.email first, as the app did), actor_role super_admin (the function has just checked the caller is an active super
-- admin: the same label auditActorRole gives such a profile). ip and user_agent stay NULL: the database cannot see the request headers (the same as the other rows written inside a function). The action no longer writes the row.
-- Same body otherwise as 20270302100300 (the version check on rev, the note rule, the lock), same SECURITY DEFINER, SET search_path = public, pg_temp, SET lock_timeout = '5s', same grants (REVOKE PUBLIC, EXECUTE for authenticated).
-- admin-tier-ok: gm_clear_untrusted_movement — the caller gate is _gm_require('super_admin'); the 'super_admin' literal in the body is the audit_log.actor_role label the function has just proved, not a role test.
-- active-gate-ok: gm_clear_untrusted_movement — _gm_require('super_admin') requires an active user and an active super_admin profile; nothing here reads a role to gate anything.
SET LOCAL lock_timeout = '5s';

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
  v_uid     uuid := auth.uid();
  v_email   text;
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
  IF v_rows > 0 THEN
    -- #252: the audit row of this clear, in this transaction (no handler: an insert error rolls the clear back). Mirror of logAuditEvent / auditActorRole in lib/audit-log.ts for a super admin.
    SELECT lower(coalesce(p.email, au.email)) INTO v_email FROM public.profiles p LEFT JOIN auth.users au ON au.id = p.id WHERE p.id = v_uid;
    INSERT INTO public.audit_log (created_at, actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
    VALUES (clock_timestamp(), v_uid, v_email, 'super_admin', 'guard_movement.held_clear', 'guard_movement_report', p_id::text, NULL, NULL, jsonb_build_object('movement_id', p_id));
  END IF;
  RETURN jsonb_build_object('status', CASE WHEN v_rows = 0 THEN 'not_listed' ELSE 'cleared' END);
END
$fn$;
COMMENT ON FUNCTION public.gm_clear_untrusted_movement(uuid, text, bigint) IS 'Super admin clears a movement from the untrusted list with a note (stamped with the caller), only if the movement is still at the version reviewed (p_expected_rev = guard_movement_reports.rev, which every change to the row moves; compared under a row lock). {"status":"cleared"}, "not_listed" (never listed, or already cleared) or "changed" (the movement changed since, or is gone: nothing cleared). A clear writes its guard_movement.held_clear audit_log row in the same transaction (#252); any other answer writes none. #2900 PR 1, version check #244, rev #256.';
REVOKE ALL ON FUNCTION public.gm_clear_untrusted_movement(uuid, text, bigint) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_clear_untrusted_movement(uuid, text, bigint) TO authenticated;
