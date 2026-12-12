-- #2647 (PR B): the database enforces who may approve, flag, edit and delete a guard request and its posting inputs. A request needs a Deployment editor to be approved or flagged.
--
-- WHAT WAS WRONG. An admin barred from Deployment write (or with no classification) could, through guard_request_transition or a plain table UPDATE, approve a request, flag or un-flag it,
-- INSERT one already approved, re-point an approved request's guard / store / dates, and supply, replace or erase the movement link (also by deleting the movement itself). The nightly
-- cron then posts what that caller approved. The app gates approve / flag / un-flag on Deployment edit; the database did not. A service key that names a user (R4-1: it is that user)
-- bypasses RLS entirely, so it could also cancel or undo as anyone, write the guard's employee row through the restore RPC, and delete any request or linked movement.
--
-- WHAT THIS DOES (four objects; the rules are #2647 section 10.2):
--   (1) guard_requests_filer_write_guard (BEFORE INSERT OR UPDATE, INVOKER; body 20261221100000 + the rules below). A service key naming a user is judged as that user, and its
--       scoped_insert / scoped_update RLS is restated. The Deployment editor keeps today's admin behaviour. A RESTRICTED admin (admin tier, not an editor; a session or a named key) may
--       INSERT only a pending request with the createRequest columns; may UPDATE only start_date / end_date / reason / the status stamps, along the edges: cancel (pending | flagged |
--       approved -> cancelled), undo approval (approved -> pending), and resubmit one's OWN flagged request (flagged -> pending); dates / reason only on a request they filed while it is
--       pending / flagged; the cancel stamps the caller (cancelled_at set, cancelled_by = the caller) and is refused while the request still links its movement (the restore RPC, which removes the
--       movement, is a Deployment editor's: 20270121130000); the movement link cannot be changed at all. The INSERT gets the server's filed_at / created_at.
--       Refusals: 42501 'guard request: this change needs Deployment edit access'. A caller that is not `authenticated` and names no active user is refused before the filer rules. The non-admin filer rules are unchanged.
--   (2) guard_movement_reports_linked_request_guard (NEW, BEFORE DELETE, INVOKER): a caller who cannot edit Deployment cannot delete a movement a request links, whatever the request's status
--       (it would drop the posting proof through the FK clear); the editor's delete, the restore RPC's included, is unchanged. The RESTRICTIVE policy "gmv: rbtd delete needs deployment edit"
--       is restated for callers that bypass RLS, and so is "gmv: admin delete needs deployment edit" (every movement type, linked or not): a named restricted admin deletes no movement.
--   (3) guard_requests_named_delete_guard (NEW, BEFORE DELETE, INVOKER): only an active admin deletes a request, and one that links a posted movement only a Deployment editor; admin_delete
--       (RLS) already says the first for authenticated, service_role bypasses it.
--   (4) gm_revert_request_restoring_guard: the 20270121130000 body (#3151: the first statement refuses unless the caller can edit Deployment, 42501; the movement delete is row-counted, P0002) plus
--       an entry check: a service key naming a user must be an active admin and the audit actor must be that user, before the guard, the request or the audit is written; the guard (and for a
--       transfer the store) must be the request's own; a caller that bypasses RLS gets the audit insert policy restated; and the request UPDATE binds the movement link the caller read
--       (p_expected_movement_id), the request's own guard / store and its filer, so a cancel -> re-approve -> re-post in between cannot delete a NEW movement. Only a Deployment editor (a session
--       or a service key naming one) gets past the gate: a restricted admin no longer cancels or undoes a request whose movement exists (owner decision 2026-12-07, #3151 stands), so (1) and (2)
--       need no evidence that the RPC is at work and the transaction-local marker of the earlier drafts is gone.
-- "System" in these triggers is an ALLOWLIST (#2647 PR A R2-B1: claims alone never make the system): the owner roles postgres / supabase_admin (a definer function, the FK clear and migrations
-- run as the owner), or service_role with no user sub and claims that are absent or say service_role. A named service key is service_role WITH a sub. Everything else (authenticated, a
-- service_role session whose claims say another role, any other role) goes through the session rules, so with no uid it is judged a non-admin.
-- Residuals (stated in the plan, accepted): a bare un-approve of a linked request leaves a pending linked row with the guard not restored (a pending linked row is then cancelled by the transition
-- RPC as before). It does not let a request be posted without an editor's approval.
--
-- No policy changes (no snapshot regeneration). The app already gates approve / flag / un-flag on Deployment edit; only direct table / RPC callers lose access.
-- APPLICATION CHANGE THAT SHIPS WITH THIS FILE: commitWithRestore (lib/guard-requests/status-transitions.ts) now calls the TEN-argument gm_revert_request_restoring_guard and always sends
-- p_expected_movement_id, and this migration drops the nine-argument form. So this migration and that app change go out together: the new app needs this migration (an admin cancel / undo of a
-- posted request fails against the old nine-argument function).
--
-- BACKOUT (owner script, ONE transaction, md5-guarded; run as the migration role). REVERT THE APP CHANGE FIRST, or in the same release: the backout recreates only the nine-argument
-- gm_revert_request_restoring_guard and drops the ten-argument one, so while an app that sends p_expected_movement_id is still deployed every admin cancel / undo of a posted request fails.
-- Nothing else depends on the new objects:
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DO $backout_guard_request_write_rules$ BEGIN
--     IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'guard_requests_filer_write_guard') <> 1
--        OR (SELECT md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'guard_requests_filer_write_guard') <> '6cf37894485eb2afb97d1bab24a34a0e'
--        OR (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_revert_request_restoring_guard') <> 1
--        OR (SELECT md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_revert_request_restoring_guard') <> 'cd05227d85937a5aa7d4d0f2f1f47cfa' THEN
--       RAISE EXCEPTION 'backout: the write guard or the restore RPC is not the body of 20270122110300 (nothing changed)';
--     END IF;
--   END $backout_guard_request_write_rules$;
--   DROP TRIGGER guard_movement_reports_linked_request_guard ON public.guard_movement_reports;
--   DROP TRIGGER guard_requests_named_delete_guard ON public.guard_requests;
--   DROP FUNCTION public.guard_movement_reports_linked_request_guard();
--   DROP FUNCTION public.guard_requests_named_delete_guard();
--   DROP FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text, uuid);
--   -- then, verbatim: from 20261221100000_guard_request_filing_scope.sql section (1) (the line CREATE OR REPLACE FUNCTION public.guard_requests_filer_write_guard() through its closing $fn$;,
--   -- then its COMMENT ON FUNCTION, REVOKE ALL ... FROM PUBLIC, anon, authenticated; GRANT EXECUTE ... TO service_role); and from 20270121130000_movement_write_containment.sql section 4 (the
--   -- CREATE OR REPLACE FUNCTION public.gm_revert_request_restoring_guard through its closing $function$;, then its REVOKE ALL ... FROM PUBLIC, anon, authenticated,
--   -- service_role; GRANT EXECUTE ... TO service_role, authenticated).
--   DO $backout_check$ BEGIN
--     IF (SELECT md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'guard_requests_filer_write_guard') <> '8f855d324fdb4278edc18fad19ff5099'
--        OR (SELECT md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_revert_request_restoring_guard') <> '0023a48c24b2118db2d8f8e4c20cd598'
--        OR NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_filer_write_guard' AND t.tgenabled = 'O'
--                         AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2 AND (t.tgtype & 4) = 4 AND (t.tgtype & 16) = 16)
--        OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ('guard_movement_reports_linked_request_guard', 'guard_requests_named_delete_guard'))
--        OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgname IN ('guard_movement_reports_linked_request_guard', 'guard_requests_named_delete_guard'))
--        OR has_function_privilege('anon', 'public.guard_requests_filer_write_guard()', 'EXECUTE') OR has_function_privilege('authenticated', 'public.guard_requests_filer_write_guard()', 'EXECUTE')
--        OR NOT has_function_privilege('service_role', 'public.guard_requests_filer_write_guard()', 'EXECUTE')
--        OR has_function_privilege('anon', 'public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text)', 'EXECUTE')
--        OR NOT has_function_privilege('authenticated', 'public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text)', 'EXECUTE')
--        OR NOT has_function_privilege('service_role', 'public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text)', 'EXECUTE') THEN
--       RAISE EXCEPTION 'backout check failed: roll back and look';
--     END IF;
--   END $backout_check$;
--   COMMIT;
-- (The md5 guard makes a wrong or half-pasted body abort; the old bodies are not repeated here so they cannot drift from the files they come from.)
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, unless every replaced function is exactly the body this migration was written
-- against (or the body this file writes: a re-run) and every function it relies on without replacing is the body the rules were written against.
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_guard_request_write_rules$
DECLARE
  r record;
  v_md5 text;
  v_n int;
BEGIN
  -- (name, md5 before, md5 after): the replaced ones differ, the relied-on ones are pinned (before = after). The two NEW functions have no predecessor: absent, or this file's body (a re-run).
  FOR r IN SELECT * FROM (VALUES
    ('guard_requests_filer_write_guard',            '8f855d324fdb4278edc18fad19ff5099', '6cf37894485eb2afb97d1bab24a34a0e'),
    ('gm_revert_request_restoring_guard',           '0023a48c24b2118db2d8f8e4c20cd598', 'cd05227d85937a5aa7d4d0f2f1f47cfa'),
    ('guard_movement_reports_linked_request_guard', NULL,              'a6d7a601092ce6a8347e251b5c30695a'),
    ('guard_requests_named_delete_guard',           NULL,              '97469b5116bfa5db12273ed6d774956d'),
    ('licence_override_actor_ok',                   '8d7b546864d8376f6085e1e23a98bcd8', '8d7b546864d8376f6085e1e23a98bcd8'),
    ('licence_can_override',                        '3f71fe9cc31a9f0e7215564349611f67', '3f71fe9cc31a9f0e7215564349611f67'),
    ('guard_request_transition',                    'c3bb0e29bade2edc748c81743ea2d5cd', 'c3bb0e29bade2edc748c81743ea2d5cd'),
    ('gm_restore_guard_after_request_revert',       '1aa40b812db23088f925341d1a0aca8d', '1aa40b812db23088f925341d1a0aca8d'),
    ('licence_grant_reversal_request',              '054413a328a85c8851698a75695eb260', '054413a328a85c8851698a75695eb260'),
    ('materialize_one_request',                     '6e917b04fd943ca0db4ce7ea32f6c6f9', '6e917b04fd943ca0db4ce7ea32f6c6f9')
  ) AS t(fname, old_md5, new_md5)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n > 1 OR (v_n = 0 AND r.old_md5 IS NOT NULL) THEN
      RAISE EXCEPTION 'guard_request_write_rules: % is missing or overloaded (nothing changed)', r.fname;
    END IF;
    IF v_n = 1 AND v_md5 IS DISTINCT FROM r.old_md5 AND v_md5 IS DISTINCT FROM r.new_md5 THEN
      RAISE EXCEPTION 'guard_request_write_rules: % is not the body this migration was written against (md5 %): something else changed it, nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;
END
$guard_guard_request_write_rules$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. the write guard: the 20261221100000 body + the Deployment-edit rules and the named-session restatement (#2647)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_requests_filer_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
DECLARE
  -- the only columns a non-admin filer may change on UPDATE (an allowlist: a column added later is protected by default)
  c_free  constant text[] := ARRAY['start_date', 'end_date', 'reason', 'status', 'flagged_at', 'flagged_by', 'cancelled_at', 'cancelled_by', 'cancelled_actor_role'];
  -- #2647: the only columns a RESTRICTED admin (admin tier, not a Deployment editor) may change on UPDATE: the filer's set plus the approval stamps and the movement link, each judged below
  c_res_free constant text[] := ARRAY['start_date', 'end_date', 'reason', 'status', 'flagged_at', 'flagged_by', 'cancelled_at', 'cancelled_by', 'cancelled_actor_role', 'approved_at', 'approved_by', 'materialized_movement_id'];
  -- INSERT allowlist: the columns createRequest writes (lib/guard-requests/actions.ts) + id; every other column must be NULL (or, for the two
  -- defaulted timestamps below, is overwritten). Columns added later are refused until listed here. The lists are written 3 times in
  -- 20261208100000 (this function, the precondition, the postcondition), once more in 20261213100000 (this function and its postcondition) and in this file's
  -- postcondition: keep the copies in step.
  c_ins_free constant text[] := ARRAY['id', 'request_type', 'status', 'subject_guard_id', 'filing_supervisor_id', 'detachment_id', 'start_date', 'end_date',
                                      'date_submitted', 'reason', 'location_during_leave', 'request_letter_url', 'proof_ticket_url', 'guard_address_changed',
                                      'guard_new_address', 'guard_performance_rating', 'unused_recruit_benefit', 'supervisor_recommendation',
                                      'supervisor_reason', 'supervisor_remarks'];
  -- defaulted timestamps: not the caller's to choose, forced to now() below
  c_ins_now  constant text[] := ARRAY['filed_at', 'created_at'];
  c_msg   constant text := 'guard request: this change is reserved for an administrator';
  c_msg_dep constant text := 'guard request: this change needs Deployment edit access';
  v_uid   uuid := (SELECT auth.uid());
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
  v_named boolean;
  v_filer boolean;
BEGIN
  -- #2647 R4-1: a service key that names a user (service_role WITH a sub) is that user.
  v_named := current_user = 'service_role' AND v_uid IS NOT NULL;
  -- #2647 PR A R2-B1: "system" is an allowlist, never "everything that is not authenticated" and never the claims alone: the owner roles (a SECURITY DEFINER function, the FK clear and
  -- migrations run as the owner), or service_role with no user sub and claims that are absent or say service_role. Everything else is a session caller, judged below.
  IF current_user IN ('postgres', 'supabase_admin')
     OR (current_user = 'service_role' AND v_uid IS NULL AND (v_claims IS NULL OR coalesce(v_claims::json ->> 'role', '') = 'service_role')) THEN
    RETURN NEW;
  END IF;
  -- FREEZE (owner 2026-11-19): for every session caller, admin tier included, before the admin return below: a closed swap / consecutive-DO request keeps its dates,
  -- store and guard (the seed trigger skips closed requests, so the co-guard votes would go stale across an undo of the approval); undo the approval first
  -- R1-B1: the freeze also holds when the UPDATE itself CLOSES the request (NEW.status not open): the seed trigger returns for a closed NEW row before judging the
  -- store, so one UPDATE (status = approved + a new store / dates / guard) followed by a status-only undo would reopen the request with the old electorate.
  IF TG_OP = 'UPDATE' AND (OLD.status NOT IN ('pending', 'flagged') OR NEW.status NOT IN ('pending', 'flagged'))
     AND OLD.request_type IN ('swap_day_off', 'consecutive_day_off')
     AND (NEW.start_date, NEW.end_date, NEW.detachment_id, NEW.subject_guard_id) IS DISTINCT FROM (OLD.start_date, OLD.end_date, OLD.detachment_id, OLD.subject_guard_id) THEN
    RAISE EXCEPTION 'guard request: undo the approval before changing the dates, store or guard of an approved swap / consecutive day-off' USING ERRCODE = '42501';
  END IF;
  -- R1-F1: the seed trigger no longer judges a closed request's store (#2321), so a SESSION caller (admin tier included) may not INSERT an already closed swap /
  -- consecutive-DO request either: it would sit at a store its guard is not in and reopen (status-only undo) with no electorate. The app always inserts pending
  -- (guard_request_file); service_role / postgres / definer writers (returned above) still insert history.
  IF TG_OP = 'INSERT' AND NEW.status NOT IN ('pending', 'flagged') AND NEW.request_type IN ('swap_day_off', 'consecutive_day_off') THEN
    RAISE EXCEPTION 'guard request: a swap / consecutive day-off request is filed pending; it cannot be inserted already closed' USING ERRCODE = '42501';
  END IF;
  -- #2647: service_role bypasses RLS, so a named session gets the two policies restated: scoped_insert (active, files in its own name) and scoped_update (active; admin tier or the
  -- filer, and the filer column stays the caller's). It then falls through to the SAME rules as an authenticated caller.
  -- R1-B3: a caller that is not `authenticated` (so RLS never judged it) and names no active user (a service_role session whose claims say another role and carry no sub) is refused
  -- here, before the filer rules: those rules tie a write to the filer only through RLS, which that caller bypasses.
  IF (current_user <> 'authenticated' AND (v_uid IS NULL OR NOT (SELECT public.is_active_user())))
     OR (v_named AND ((TG_OP = 'INSERT' AND NEW.filing_supervisor_id IS DISTINCT FROM v_uid)
                      OR (TG_OP = 'UPDATE' AND NOT ((SELECT public.is_admin_tier()) OR (OLD.filing_supervisor_id = v_uid AND NEW.filing_supervisor_id = v_uid))))) THEN
    RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
  END IF;
  IF (SELECT public.is_admin_tier()) THEN
    -- the Deployment editor keeps today's admin behaviour
    IF (SELECT public.licence_can_override()) THEN RETURN NEW; END IF;
    -- RESTRICTED admin (admin tier, cannot edit Deployment): only what the app lets any admin do
    IF TG_OP = 'INSERT' THEN
      -- a pending self-filed request with the createRequest columns; approved / flagged / cancelled status, approval, admin and flag / cancel columns, the movement link and any later column are refused
      IF NEW.status IS DISTINCT FROM 'pending'
         OR EXISTS (SELECT 1 FROM jsonb_each(to_jsonb(NEW) - c_ins_free - c_ins_now) AS e WHERE e.value <> 'null'::jsonb) THEN
        RAISE EXCEPTION '%', c_msg_dep USING ERRCODE = '42501';
      END IF;
      -- R1-B9: the two defaulted timestamps are the server's, as for the filer below (the editor's own insert keeps what it names, as before)
      NEW.filed_at   := now();
      NEW.created_at := now();
      RETURN NEW;
    END IF;
    v_filer := OLD.filing_supervisor_id = v_uid;
    -- every column outside the allowlist exactly as it was (filing_supervisor_id, subject_guard_id, detachment_id, request_type, admin_* and any later column)
    IF (to_jsonb(NEW) - c_res_free) IS DISTINCT FROM (to_jsonb(OLD) - c_res_free) THEN
      RAISE EXCEPTION '%', c_msg_dep USING ERRCODE = '42501';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      -- the edges a restricted admin may take: (a) cancel, flag and approval stamps unchanged; (b) undo an approval: approved_at / approved_by are NOT judged (guard_requests_z_approval_stamp
      -- nulls both after this trigger, so an undo that omits the two keys still carries the old values here and must pass like the editor's identical call); (c) the original filer
      -- resubmits their own flagged request. Everything else (pending | flagged -> approved, pending -> flagged, any move out of cancelled, un-flag of another user's request) is refused.
      -- R1-B7: the cancel is stamped with the caller (cancelled_at set, cancelled_by = the caller, as the filer branch below; R2-B5: IS NOT DISTINCT FROM, a NULL cancelled_by must not make the test NULL and pass).
      -- R1-B1 / R2-B4: a request that still links its movement is not cancelled by a restricted admin, whatever its status (an approval undone by a status-only write leaves a linked PENDING row):
      -- that cancel puts the guard back and removes the movement (the restore RPC), which is a Deployment editor's (20270121130000, owner decision 2026-12-07).
      IF NOT ( (NEW.status = 'cancelled' AND OLD.status IN ('pending', 'flagged', 'approved')
                AND NEW.cancelled_at IS NOT NULL AND NEW.cancelled_by IS NOT DISTINCT FROM v_uid
                AND OLD.materialized_movement_id IS NULL
                AND (NEW.flagged_at, NEW.flagged_by, NEW.approved_at, NEW.approved_by) IS NOT DISTINCT FROM (OLD.flagged_at, OLD.flagged_by, OLD.approved_at, OLD.approved_by))
            OR (OLD.status = 'approved' AND NEW.status = 'pending'
                AND (NEW.flagged_at, NEW.flagged_by, NEW.cancelled_at, NEW.cancelled_by, NEW.cancelled_actor_role) IS NOT DISTINCT FROM (OLD.flagged_at, OLD.flagged_by, OLD.cancelled_at, OLD.cancelled_by, OLD.cancelled_actor_role))
            OR (OLD.status = 'flagged' AND NEW.status = 'pending' AND v_filer AND NEW.flagged_at IS NULL AND NEW.flagged_by IS NULL
                AND (NEW.approved_at, NEW.approved_by, NEW.cancelled_at, NEW.cancelled_by, NEW.cancelled_actor_role) IS NOT DISTINCT FROM (OLD.approved_at, OLD.approved_by, OLD.cancelled_at, OLD.cancelled_by, OLD.cancelled_actor_role)) ) THEN
        RAISE EXCEPTION '%', c_msg_dep USING ERRCODE = '42501';
      END IF;
    ELSIF (NEW.flagged_at, NEW.flagged_by, NEW.cancelled_at, NEW.cancelled_by, NEW.cancelled_actor_role, NEW.approved_at, NEW.approved_by)
          IS DISTINCT FROM (OLD.flagged_at, OLD.flagged_by, OLD.cancelled_at, OLD.cancelled_by, OLD.cancelled_actor_role, OLD.approved_at, OLD.approved_by) THEN
      -- no status change: the flag / cancel / approval stamps cannot move on their own
      RAISE EXCEPTION '%', c_msg_dep USING ERRCODE = '42501';
    END IF;
    -- dates and reason: only on a request the caller filed, while it is open (the app's reviseRequest is filer-only)
    IF (NEW.start_date, NEW.end_date, NEW.reason) IS DISTINCT FROM (OLD.start_date, OLD.end_date, OLD.reason)
       AND NOT (v_filer AND OLD.status IN ('pending', 'flagged') AND NEW.status IN ('pending', 'flagged')) THEN
      RAISE EXCEPTION '%', c_msg_dep USING ERRCODE = '42501';
    END IF;
    -- the movement link: never set, never replaced, never cleared (clearing it is the restore RPC's kept-movement undo, a Deployment editor's)
    IF NEW.materialized_movement_id IS DISTINCT FROM OLD.materialized_movement_id THEN
      RAISE EXCEPTION '%', c_msg_dep USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'pending'
       OR EXISTS (SELECT 1 FROM jsonb_each(to_jsonb(NEW) - c_ins_free - c_ins_now) AS e WHERE e.value <> 'null'::jsonb) THEN
      RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
    END IF;
    -- #2312: the database holds the scope check the server action had alone (lib/guard-requests/actions.ts submitGuardRequest, non-admins): the caller must be a
    -- supervisor of the request's store (an employee row of theirs, matched through user_id OR linked_user_ids, with a detachment_supervisors row for
    -- NEW.detachment_id) AND the subject guard must belong to that store. Admin tier (is_admin_tier(), above) files anywhere. Both tables are readable by every
    -- active user (policies "authenticated read"), so this INVOKER function sees what it needs; no definer helper.
    IF NOT EXISTS (SELECT 1 FROM public.detachment_supervisors ds JOIN public.employees se ON se.id = ds.employee_id
                    WHERE ds.detachment_id = NEW.detachment_id AND (se.user_id = v_uid OR v_uid = ANY (se.linked_user_ids)))
       OR (SELECT g.detachment_id FROM public.employees g WHERE g.id = NEW.subject_guard_id) IS DISTINCT FROM NEW.detachment_id THEN
      RAISE EXCEPTION 'guard request: you can only file for a guard at a store you supervise' USING ERRCODE = '42501';
    END IF;
    NEW.filed_at   := now();
    NEW.created_at := now();
    RETURN NEW;
  END IF;

  -- UPDATE: every column outside the allowlist must be exactly as it was
  IF (to_jsonb(NEW) - c_free) IS DISTINCT FROM (to_jsonb(OLD) - c_free) THEN
    RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status = 'flagged' AND NEW.status = 'pending' THEN
      -- resubmit: the flag is wiped, nothing about a cancel changes
      IF NEW.flagged_at IS NOT NULL OR NEW.flagged_by IS NOT NULL
         OR (NEW.cancelled_at, NEW.cancelled_by, NEW.cancelled_actor_role) IS DISTINCT FROM (OLD.cancelled_at, OLD.cancelled_by, OLD.cancelled_actor_role) THEN
        RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
      END IF;
    ELSIF NEW.status = 'cancelled' AND OLD.status IN ('pending', 'flagged', 'approved') THEN
      -- the filer's own cancel: stamped with the caller and the supervisor role; the flag fields are left alone.
      -- D1 / R2-3 (owner 2026-11-17): refused while the request still carries a materialized movement, whatever the source status (a guard_out
      -- undo-approval leaves a linked PENDING row): the guard must be put back by an administrator's cancel (restore RPC).
      IF NEW.cancelled_at IS NULL OR NEW.cancelled_by IS DISTINCT FROM v_uid OR NEW.cancelled_actor_role IS DISTINCT FROM 'supervisor'
         OR (NEW.flagged_at, NEW.flagged_by) IS DISTINCT FROM (OLD.flagged_at, OLD.flagged_by)
         OR OLD.materialized_movement_id IS NOT NULL THEN
        RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
    END IF;
  ELSIF (NEW.flagged_at, NEW.flagged_by, NEW.cancelled_at, NEW.cancelled_by, NEW.cancelled_actor_role)
        IS DISTINCT FROM (OLD.flagged_at, OLD.flagged_by, OLD.cancelled_at, OLD.cancelled_by, OLD.cancelled_actor_role) THEN
    -- no status change: the flag / cancel stamps cannot move on their own
    RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
  END IF;

  -- dates and reason are the filer's to edit only while the request is still open
  IF (NEW.start_date, NEW.end_date, NEW.reason) IS DISTINCT FROM (OLD.start_date, OLD.end_date, OLD.reason)
     AND OLD.status NOT IN ('pending', 'flagged') THEN
    RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END
$fn$;

COMMENT ON FUNCTION public.guard_requests_filer_write_guard() IS
  'BEFORE INSERT OR UPDATE guard on guard_requests (#2166 addendum A, D1 #2218, #2312, #2647 PR B). System (the owner roles; service_role with no sub and absent or service_role claims): untouched. A service key that names a user is that user: scoped_insert / scoped_update restated (active; files in its own name; admin tier or the filer). Deployment editor (admin tier + licence_can_override()): as before. RESTRICTED admin (admin tier, not an editor): INSERT pending only with the createRequest columns; UPDATE only start_date / end_date / reason / status stamps, along cancel, undo-approval and the filer''s own resubmit; dates / reason only on a request they filed while open; the cancel stamps the caller and a request that links a movement is not cancelled (the restore RPC is a Deployment editor''s); the movement link cannot change; INSERT gets the server''s filed_at / created_at (42501 ''guard request: this change needs Deployment edit access''). A caller that is not authenticated and names no active user is refused before the filer rules. Non-admin filer: may only file a pending request for a store they supervise (user_id or linked_user_ids), edit dates / reason, resubmit a flagged request or cancel a request with NO materialized movement. FREEZE (owner 2026-11-19) and R1-F1 bind every session caller. SECURITY INVOKER, search_path empty.';

REVOKE ALL ON FUNCTION public.guard_requests_filer_write_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_requests_filer_write_guard() TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. a movement a request links can only be deleted by a Deployment editor, or by the cancel / undo of its request (NEW)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_movement_reports_linked_request_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
DECLARE
  v_uid    uuid := (SELECT auth.uid());
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
BEGIN
  -- #2647 PR A R2-B1: system = the owner roles (this also covers the FK clear itself, which runs as the table owner), or service_role with no user sub and absent / service_role claims
  IF current_user IN ('postgres', 'supabase_admin')
     OR (current_user = 'service_role' AND v_uid IS NULL AND (v_claims IS NULL OR coalesce(v_claims::json ->> 'role', '') = 'service_role')) THEN
    RETURN OLD;
  END IF;
  -- "gmv: admin delete" restated for every caller that bypasses RLS (a service key naming a user, or any non-authenticated role): active AND admin tier
  IF NOT ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier())) THEN
    RAISE EXCEPTION 'guard movement: not allowed' USING ERRCODE = '42501';
  END IF;
  -- R1-B6: "gmv: rbtd delete needs deployment edit" (RESTRICTIVE, authenticated) restated for a caller that bypasses RLS: a back-to-duty request is deleted only by a Deployment editor
  IF OLD.movement_type = 'request_back_to_duty' AND NOT (SELECT public.can_edit_deployment_section()) THEN
    RAISE EXCEPTION 'guard movement: a back-to-duty request can only be deleted by a Deployment editor' USING ERRCODE = '42501';
  END IF;
  -- a caller who cannot edit Deployment: a movement posted for a request is its proof of posting; deleting it (the FK then clears the link as the owner and drops the proof) is refused.
  -- The restore RPC deletes it only for a Deployment editor (its first statement, 20270121130000), so no restore evidence is accepted here (owner decision 2026-12-07)
  IF NOT (SELECT public.licence_can_override())
     AND EXISTS (SELECT 1 FROM public.guard_requests gr WHERE gr.materialized_movement_id = OLD.id) THEN
    RAISE EXCEPTION 'guard movement: a movement posted for a guard request can only be deleted by a Deployment editor, or by the cancel / undo of its request' USING ERRCODE = '42501';
  END IF;
  -- R7-B1: "gmv: admin delete needs deployment edit" (RESTRICTIVE, authenticated) covers EVERY movement type, so it is restated for a caller that bypasses RLS whatever the type and the link:
  -- a named restricted admin does not delete an ordinary unlinked movement either. (The two narrower refusals above stay: they carry the message the callers and the tests pin.)
  IF NOT (SELECT public.can_edit_deployment_section()) THEN
    RAISE EXCEPTION 'guard movement: a movement can only be deleted by a Deployment editor' USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END
$fn$;

COMMENT ON FUNCTION public.guard_movement_reports_linked_request_guard() IS
  'BEFORE DELETE row guard on guard_movement_reports (#2647 PR B). System (owner roles, the FK clear; service_role with no sub and absent or service_role claims): allowed. Any other caller must be an active admin (restates "gmv: admin delete" for a service key naming a user). A caller who cannot edit Deployment cannot delete a movement a guard request links (42501): the restore RPC that removes it is a Deployment editors. A back-to-duty request movement is deleted only by a Deployment editor (restates "gmv: rbtd delete needs deployment edit"), and so is every other movement (restates "gmv: admin delete needs deployment edit", R7-B1). SECURITY INVOKER, search_path empty.';

REVOKE ALL ON FUNCTION public.guard_movement_reports_linked_request_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_movement_reports_linked_request_guard() TO service_role;

-- replay-ok: DDL on the table this repo's own migrations define; no rows are read.
DO $mk_trg_movement$
BEGIN
  DROP TRIGGER IF EXISTS guard_movement_reports_linked_request_guard ON public.guard_movement_reports;
  CREATE TRIGGER guard_movement_reports_linked_request_guard
    BEFORE DELETE ON public.guard_movement_reports
    FOR EACH ROW EXECUTE FUNCTION public.guard_movement_reports_linked_request_guard();
END
$mk_trg_movement$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. only an active admin deletes a request, whoever the session is (NEW)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_requests_named_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
DECLARE
  v_uid    uuid := (SELECT auth.uid());
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
BEGIN
  -- #2647 PR A R2-B1: the same system allowlist (the FK cascades from employees / detachments run as the owner)
  IF current_user IN ('postgres', 'supabase_admin')
     OR (current_user = 'service_role' AND v_uid IS NULL AND (v_claims IS NULL OR coalesce(v_claims::json ->> 'role', '') = 'service_role')) THEN
    RETURN OLD;
  END IF;
  -- admin_delete (RLS: active admin) already limits authenticated; service_role bypasses it, so a service key naming a supervisor could delete ANY request and cascade to its audit rows,
  -- co-guard votes, comments and posting proof. Restated for every caller that is not the system.
  IF NOT ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier())) THEN
    RAISE EXCEPTION 'guard request: not allowed' USING ERRCODE = '42501';
  END IF;
  -- R1-B4: a request that links a posted movement (its proof of posting; the delete would cascade to the posting row) is deleted only by a Deployment editor
  IF OLD.materialized_movement_id IS NOT NULL AND NOT (SELECT public.licence_can_override()) THEN
    RAISE EXCEPTION 'guard request: a request that links a posted movement can only be deleted by a Deployment editor' USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END
$fn$;

COMMENT ON FUNCTION public.guard_requests_named_delete_guard() IS
  'BEFORE DELETE row guard on guard_requests (#2647 PR B). System (owner roles, FK cascades; service_role with no sub and absent or service_role claims): allowed. Any other caller must be an active admin: restates admin_delete for a service key naming a user, which bypasses RLS; a request that links a posted movement is deleted only by a Deployment editor (42501). SECURITY INVOKER, search_path empty.';

REVOKE ALL ON FUNCTION public.guard_requests_named_delete_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_requests_named_delete_guard() TO service_role;

-- replay-ok: DDL on the table this repo's own migrations define; no rows are read.
DO $mk_trg_delete$
BEGIN
  DROP TRIGGER IF EXISTS guard_requests_named_delete_guard ON public.guard_requests;
  CREATE TRIGGER guard_requests_named_delete_guard
    BEFORE DELETE ON public.guard_requests
    FOR EACH ROW EXECUTE FUNCTION public.guard_requests_named_delete_guard();
END
$mk_trg_delete$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. gm_revert_request_restoring_guard: the 20270121130000 body (#3151: Deployment-edit gate first, row-counted movement delete) + the entry check and the request / movement binding (#2647)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_revert_request_restoring_guard(p_request_id uuid, p_from_status text, p_update jsonb, p_audit jsonb, p_guard_id uuid, p_restore_det uuid, p_restore_det_given boolean, p_unassign_if_store_closed boolean DEFAULT false, p_licence_override_reason text DEFAULT NULL, p_expected_movement_id uuid DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_to    text;
  v_key   text;
  v_set   text;
  v_rows  integer;
  v_reply jsonb;
  v_mid   uuid;
  v_kept  boolean := false;
  v_lres  text;
  v_lstate text;
  v_ldate date;
  v_dst   text;
  v_bypass boolean;
  v_req   record;
  v_arole text;
BEGIN
  -- #2900 PR 0: restoring a guard and deleting the movement is a Deployment edit (the helper includes the admin tier). Before anything is read or written.
  IF NOT public.can_edit_admin_section('deployment') THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: Deployment edit access required' USING ERRCODE = '42501';
  END IF;
  IF p_request_id IS NULL OR p_from_status IS NULL OR p_guard_id IS NULL THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: request, from status and guard are required' USING ERRCODE = '22023';
  END IF;
  IF p_update IS NULL OR jsonb_typeof(p_update) <> 'object' OR p_audit IS NULL OR jsonb_typeof(p_audit) <> 'object' THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: update and audit must be JSON objects' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_update) AS k
   WHERE k <> ALL (ARRAY['status', 'approved_at', 'approved_by', 'cancelled_at', 'cancelled_by', 'cancelled_actor_role']) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: column "%" is not updatable', v_key USING ERRCODE = '22023';
  END IF;
  v_to := p_update->>'status';
  IF NOT COALESCE((p_from_status, v_to) IN (('pending', 'cancelled'), ('flagged', 'cancelled'), ('approved', 'cancelled'), ('approved', 'pending')), false) THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: % -> % is not a reverting transition', p_from_status, v_to USING ERRCODE = '22023';
  END IF;
  -- #2647 (B): a service key bypasses employee / request RLS, so a session that names a user must BE an active admin before anything is written, and the audit actor must be that
  -- user (the audit policy's actor_id = auth.uid(), restated). The Deployment-edit gate above already refused every caller that is not an active admin-tier editor, a named key included. The system is an allowlist (#2647 PR A R2-B1: claims alone never make the system): the owner roles, or service_role with
  -- no user sub and claims that are absent or say service_role. A signed-in caller (authenticated) is judged by employee RLS and the audit policy as before; an ordinary filer's cancel
  -- stays on guard_request_transition (no employee write).
  v_bypass := current_user <> 'authenticated'
              AND NOT (current_user IN ('postgres', 'supabase_admin')
                       OR (current_user = 'service_role' AND auth.uid() IS NULL
                           AND (nullif(current_setting('request.jwt.claims', true), '') IS NULL
                                OR coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '') = 'service_role')));
  IF v_bypass
     AND (NOT ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()))
          OR (p_audit->>'actor_id') IS DISTINCT FROM auth.uid()::text) THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: not allowed' USING ERRCODE = '42501';
  END IF;
  -- R1-B2: the guard (and for a transfer the store) the caller names must be the request's own: the app always sends the request's subject_guard_id and, for a transfer, its detachment_id.
  -- R2-B1: the flag is the request's own too (actions.ts sends it on for a transfer only, with no store otherwise): a transfer restored with the flag off would keep the guard at the host and still lose
  -- its movement, a non-transfer with the flag on would move the guard to an unrelated store.
  -- A plain read, no lock: the employee-first lock order below is deliberate. A request this caller cannot see is left to the request UPDATE below (no row: conflict request_state).
  SELECT r.subject_guard_id, r.request_type, r.detachment_id, r.filing_supervisor_id INTO v_req FROM public.guard_requests r WHERE r.id = p_request_id;
  IF FOUND AND (v_req.subject_guard_id IS DISTINCT FROM p_guard_id
                OR p_restore_det_given IS DISTINCT FROM (v_req.request_type = 'transfer')
                OR (v_req.request_type = 'transfer' AND p_restore_det IS DISTINCT FROM v_req.detachment_id)
                OR (v_req.request_type <> 'transfer' AND p_restore_det IS NOT NULL)) THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: the guard and store must be the request''s own' USING ERRCODE = '22023';
  END IF;
  -- R1-B8: a caller that bypasses RLS gets the audit insert policy restated before anything is written (the policy judges an authenticated caller on the insert itself): no cron role, no reserved
  -- materialization wording, an admin row (the caller is an admin: checked above) or a supervisor row of the request's own filer (to_status is pending | cancelled, the request's status after its UPDATE)
  v_arole := p_audit->>'actor_role';
  IF v_bypass
     AND (coalesce(p_audit->>'reason', '') ~* '^\s*materiali[sz]ation\M'
          OR NOT ((v_arole IS NOT NULL AND v_arole NOT IN ('supervisor', 'cron'))
                  OR (v_arole = 'supervisor' AND v_to IN ('pending', 'cancelled') AND v_req.filing_supervisor_id IS NOT DISTINCT FROM auth.uid()))) THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: not allowed' USING ERRCODE = '42501';
  END IF;
  SELECT string_agg(format('%I = n.%I', k, k), ', ') INTO v_set FROM jsonb_object_keys(p_update) AS k;

  BEGIN
    -- expired-licence duty block: the restore is a reversal, proven from the provenance ledger only; the issuer derives the FINAL tuple exactly as the
    -- inner function does (the inner function is unchanged and gets no grant). Refused: nothing written, the request keeps its status.
    v_lres := public.licence_grant_reversal_request(p_request_id, p_guard_id, p_restore_det, p_restore_det_given, p_unassign_if_store_closed, p_licence_override_reason, 'gm_revert_request_restoring_guard');
    IF v_lres = 'refused' THEN
      SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(p_guard_id, public.licence_posting_today()) s;
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_unprovable', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());
    END IF;
    -- #2795 (owner rule 2026-12-01): undoing a swap gives the guard back to a still-approved consecutive day-off that covers today, not to duty. The guard row is locked
    -- first, the order of the inner function; a missing or RLS-hidden row leaves the answer to the inner function (P0002). Only the status is written: a day-off never moves the store.
    PERFORM 1 FROM public.employees e WHERE e.id = p_guard_id FOR UPDATE;
    IF FOUND THEN
      v_dst := public.gm_dayoff_restore_target(p_guard_id, p_request_id, p_restore_det, p_restore_det_given);
    END IF;
    IF v_dst IS NOT NULL THEN
      UPDATE public.employees e SET status = v_dst WHERE e.id = p_guard_id;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows = 0 THEN
        RAISE EXCEPTION 'gm_revert_request_restoring_guard: the guard record was not updated' USING ERRCODE = 'P0002';
      END IF;
      v_reply := jsonb_build_object('status', 'restored');
    ELSE
      v_reply := public.gm_restore_guard_after_request_revert(p_guard_id, p_restore_det, p_restore_det_given, p_unassign_if_store_closed);
    END IF;
    -- COALESCE: a NULL reply or status must fail CLOSED (return it, change nothing); a bare NOT IN would be NULL and fall through (R2-F4)
    IF COALESCE(v_reply->>'status', '') NOT IN ('restored', 'guard_out') THEN
      RETURN v_reply;   -- refused (store_closed): nothing was written, the request keeps its status
    END IF;

    -- R2-B2 / R2-B3: the UPDATE also holds what the unlocked read above validated: the request's own guard and store (an editor's correction in between matches no row) and, as the app takes this path for
    -- linked requests only, the movement link; no row raises GM001 below, which rolls the restore back (the employee lock was taken first, the order is unchanged)
    -- R3-B1: the link must be the movement the caller read (p_expected_movement_id; a NULL matches no row): a cancel -> re-approve -> re-post in between links a NEW movement, which this restore must not delete
    -- R3-B2: the filer the supervisor-role check above judged (an editor changing it in between matches no row)
    EXECUTE format(
      'UPDATE public.guard_requests r SET %s FROM jsonb_populate_record(NULL::public.guard_requests, $1) n WHERE r.id = $2 AND r.status = $3 AND r.subject_guard_id = $4 AND r.detachment_id = $5 AND r.materialized_movement_id = $6 AND r.filing_supervisor_id IS NOT DISTINCT FROM $7', v_set)
      USING p_update, p_request_id, p_from_status, v_req.subject_guard_id, v_req.detachment_id, p_expected_movement_id, v_req.filing_supervisor_id;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_revert_request_restoring_guard: the request is not in the expected state' USING ERRCODE = 'GM001';
    END IF;

    INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (p_request_id, p_from_status, v_to, (p_audit->>'actor_id')::uuid, p_audit->>'actor_role',
            CASE WHEN v_lres = 'override' THEN concat_ws(' ', p_audit->>'reason', 'Licence override: ' || btrim(p_licence_override_reason)) ELSE p_audit->>'reason' END);

    -- X1: the guard really was restored, so the movement the request had materialized goes too, and the request forgets it, in this same
    -- transaction. A guard_out reply keeps both (the movement is the record of what happened to a guard who is no longer active). Under the caller's
    -- RLS (the Deployment editor's); a failing delete raises out of the call and rolls the restore and the request change back with it.
    IF v_reply->>'status' = 'restored' THEN
      v_mid := p_expected_movement_id;   -- R3-B1: the UPDATE above matched this link under the request's lock, so it is still the request's own
      IF v_mid IS NOT NULL THEN
        -- R1-F1: only a foreign_key_violation (an AWOL case or an arrival escalation still points at the movement) is absorbed, and only for this
        -- delete (the sub-block's implicit savepoint): the movement is kept, the revert commits, the reply says so. Anything else still rolls back all.
        v_rows := 0;
        BEGIN
          DELETE FROM public.guard_movement_reports m WHERE m.id = v_mid;
          GET DIAGNOSTICS v_rows = ROW_COUNT;
        EXCEPTION WHEN foreign_key_violation THEN
          v_kept := true;
        END;
        -- #2900 PR 0: the delete is filtered by the caller's DELETE policy; no row removed and not kept on a foreign key means the movement is still there: raise (rolls the guard restore, the request update and the audit row back)
        IF v_rows = 0 AND NOT v_kept THEN
          RAISE EXCEPTION 'gm_revert_request_restoring_guard: the movement record was not deleted' USING ERRCODE = 'P0002';
        END IF;
        IF NOT v_kept OR v_to = 'pending' THEN
          UPDATE public.guard_requests r SET materialized_movement_id = NULL WHERE r.id = p_request_id AND r.materialized_movement_id IS NOT NULL;
        END IF;
        IF v_kept THEN
          v_reply := v_reply || jsonb_build_object('movement_kept', v_mid);
        ELSIF v_rows > 0 THEN
          v_reply := v_reply || jsonb_build_object('movement_deleted', v_mid);
        END IF;
      END IF;
    END IF;

    RETURN v_reply;
  EXCEPTION WHEN SQLSTATE 'GM001' THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_state');   -- the block's writes (the restore) were rolled back
  END;
END
$function$;

-- R3-B1: the nine-argument form (section 0 proved it is the body this file was written against) must not stay callable beside the new one: a caller of it would skip the movement binding
DO $drop_old_restore_guard_request_write_rules$
BEGIN
  IF to_regprocedure('public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text)') IS NOT NULL THEN
    DROP FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text);
  END IF;
END
$drop_old_restore_guard_request_write_rules$;

REVOKE ALL ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text, uuid) TO service_role, authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. postcondition: the effect, or everything rolls back
-- ---------------------------------------------------------------------------------------------------------------------------------
-- replay-ok: reads the catalog only (pg_proc, pg_trigger, aclexplode); no table rows are counted.
DO $post_guard_request_write_rules$
DECLARE
  v_bad text := '';
  v_src text;
  r record;
BEGIN
  -- the three trigger functions: INVOKER, search_path empty, executable by service_role only (a trigger fires without EXECUTE on its function)
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proname, p.proconfig, p.proacl, p.prosecdef, p.prosrc FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('guard_requests_filer_write_guard', 'guard_movement_reports_linked_request_guard', 'guard_requests_named_delete_guard') LOOP
    IF r.prosecdef THEN v_bad := v_bad || r.sig || ' is SECURITY DEFINER; '; END IF;
    IF r.proconfig IS DISTINCT FROM ARRAY['search_path=""']::text[] THEN v_bad := v_bad || r.sig || ' does not carry exactly search_path = empty; '; END IF;
    IF r.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated'))) THEN
      v_bad := v_bad || r.sig || ' is executable by PUBLIC, anon or authenticated; ';
    END IF;
    IF NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' lost its service_role EXECUTE; '; END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        AND proname IN ('guard_requests_filer_write_guard', 'guard_movement_reports_linked_request_guard', 'guard_requests_named_delete_guard')) <> 3 THEN
    v_bad := v_bad || 'a trigger function is missing or overloaded; ';
  END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'guard_requests_filer_write_guard';
  IF v_src NOT LIKE '%#2647%' OR v_src NOT LIKE '%licence_can_override%' OR v_src NOT LIKE '%c_res_free%' OR v_src NOT LIKE '%v_named%' THEN v_bad := v_bad || 'guard_requests_filer_write_guard is not the new body; '; END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'guard_movement_reports_linked_request_guard';
  IF v_src NOT LIKE '%licence_can_override%' OR v_src NOT LIKE '%can_edit_deployment_section%' THEN v_bad := v_bad || 'guard_movement_reports_linked_request_guard is not the new body; '; END IF;
  -- the three triggers: present, enabled, row-level, the right timing and events
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
                  WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_filer_write_guard' AND p.proname = 'guard_requests_filer_write_guard' AND t.tgenabled = 'O'
                    AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2 AND (t.tgtype & 4) = 4 AND (t.tgtype & 16) = 16 AND (t.tgtype & 8) = 0) THEN
    v_bad := v_bad || 'the write guard trigger is not an enabled BEFORE INSERT OR UPDATE row trigger; ';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
                  WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND t.tgname = 'guard_movement_reports_linked_request_guard' AND p.proname = 'guard_movement_reports_linked_request_guard'
                    AND t.tgenabled = 'O' AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2 AND (t.tgtype & 8) = 8 AND (t.tgtype & 4) = 0 AND (t.tgtype & 16) = 0) THEN
    v_bad := v_bad || 'the movement delete trigger is not an enabled BEFORE DELETE row trigger; ';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
                  WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_named_delete_guard' AND p.proname = 'guard_requests_named_delete_guard'
                    AND t.tgenabled = 'O' AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2 AND (t.tgtype & 8) = 8 AND (t.tgtype & 4) = 0 AND (t.tgtype & 16) = 0) THEN
    v_bad := v_bad || 'the request delete trigger is not an enabled BEFORE DELETE row trigger; ';
  END IF;
  -- the restore RPC: one overload, INVOKER, the 5 s lock timeout kept, authenticated + service_role only, the entry check sits before the first write
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_revert_request_restoring_guard') <> 1 THEN
    v_bad := v_bad || 'gm_revert_request_restoring_guard is missing or overloaded; ';
  ELSE
    SELECT p.prosrc, p.prosecdef, p.proconfig, p.proacl INTO r FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_revert_request_restoring_guard';
    IF r.prosecdef THEN v_bad := v_bad || 'gm_revert_request_restoring_guard is SECURITY DEFINER; '; END IF;
    IF NOT (r.proconfig @> ARRAY['lock_timeout=5s'] AND r.proconfig @> ARRAY['search_path=public, pg_temp']) THEN v_bad := v_bad || 'gm_revert_request_restoring_guard lost its search_path / lock_timeout; '; END IF;
    IF position('#2647' IN r.prosrc) = 0 OR position('#2647' IN r.prosrc) > position('licence_grant_reversal_request(' IN r.prosrc) THEN v_bad := v_bad || 'the entry check is missing or after the first write; '; END IF;
    IF position('R3-B1' IN r.prosrc) = 0 OR position('R3-B2' IN r.prosrc) = 0 THEN v_bad := v_bad || 'the movement / filer binding is missing; '; END IF;
    IF position('R1-B2' IN r.prosrc) = 0 OR position('R1-B2' IN r.prosrc) > position('licence_grant_reversal_request(' IN r.prosrc) THEN v_bad := v_bad || 'the guard / store binding is missing, or after the first write; '; END IF;
    IF position('can_edit_admin_section(''deployment'')' IN r.prosrc) = 0 OR position('can_edit_admin_section(''deployment'')' IN r.prosrc) > position('#2647' IN r.prosrc)
       OR position('the movement record was not deleted' IN r.prosrc) = 0 OR position('restore_request_id' IN r.prosrc) > 0 THEN
      v_bad := v_bad || 'the Deployment-edit gate is missing or not first, the movement delete is not row-counted, or the retired restore marker is still set; ';
    END IF;
    IF r.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname = 'anon')) THEN
      v_bad := v_bad || 'gm_revert_request_restoring_guard is executable by PUBLIC or anon; ';
    END IF;
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)', 'EXECUTE') THEN
    v_bad := v_bad || 'gm_revert_request_restoring_guard lost its authenticated / service_role EXECUTE; ';
  END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'guard_request_write_rules postcondition failed: %', v_bad;
  END IF;
END
$post_guard_request_write_rules$;
