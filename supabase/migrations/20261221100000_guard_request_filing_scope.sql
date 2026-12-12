-- #2312 + #2321 (follow-ups of #2310): the database scope check on filing, and the store-match rule judging only OPEN requests.
--
-- (1) #2312. guard_requests "scoped_insert" only checks filing_supervisor_id = auth.uid(), and the filer write guard's INSERT branch (20261213100000) only
-- checked the column set and status. The supervisor-scope checks lived in the server action alone (lib/guard-requests/actions.ts submitGuardRequest), so through
-- the guard_request_file RPC or a direct PostgREST INSERT any active user could file a pending request for any guard at any store (and, since 20261216100000,
-- the seed trigger then wrote vote rows for every employee of the named store). guard_requests_filer_write_guard() (SECURITY INVOKER, so it covers the RPC,
-- which is INVOKER too, and a direct INSERT) now also refuses (42501) an INSERT by a session caller unless BOTH hold: (a) the caller has an employee row
-- (user_id = auth.uid() OR auth.uid() = ANY(linked_user_ids), the match the action uses) with a detachment_supervisors row for NEW.detachment_id, and (b) the
-- subject guard's employees.detachment_id = NEW.detachment_id. Admin tier (is_admin_tier(): admin, super_admin, department_manager, status active; the same
-- set as the action's access.isAdmin = isAdminRole(active roles)) is returned before the check, as are service_role, postgres and DEFINER code. The RLS policy
-- is NOT changed (no snapshot change). Both tables are readable by every active user, so the INVOKER function needs no definer helper.
-- The function body is the 20261213100000 one plus that block; the "keep the copies in step" INSERT allowlist (c_ins_free, c_ins_now) is unchanged.
--
-- (2) #2321. guard_requests_seed_coguard_votes() (20261216100000) judged "the subject guard belongs to the request's store" BEFORE its "only an OPEN request" return, so
-- it fired on an INSERT in any status and on any UPDATE of subject_guard_id / detachment_id of a closed swap / consecutive-DO request: a store merge or duplicate-
-- employee repair that re-points historical requests would abort on the first old request whose guard had since moved. The check now sits AFTER that return, so
-- it judges only an open (pending / flagged) request, the only kind with an electorate. An open request is judged exactly as before. Closed requests are no longer
-- judged on INSERT either (a service_role / postgres / definer INSERT of an already approved / cancelled swap is history; the filer guard refuses a closed
-- swap / consecutive-DO INSERT by every session caller, admin tier included: see R1-F1 in (3)). The co-guard exclusion list line (c_excluded, parity test coguard-excluded-parity.test.ts) is unchanged; the test now reads THIS file.
--
-- (3) FREEZE (owner 2026-11-19). The same function also refuses (42501) an UPDATE that changes start_date, end_date, detachment_id or subject_guard_id on a swap_day_off /
-- consecutive_day_off request whose status is not pending / flagged, for EVERY session caller INCLUDING admin tier (the check sits before the is_admin_tier() return,
-- after the current_user return). The seed trigger skips a closed request, so an admin who changed such a request and then undid the approval (approved -> pending)
-- would leave the co-guard votes keyed to the old dates / store / guard. No screen does this (reviseRequest edits only pending / flagged); undo the approval first.
-- R1-B1: the same refusal applies when the UPDATE itself closes the request (NEW.status not pending / flagged), so one UPDATE that approves AND re-points cannot slip past the
-- seed trigger's closed-request return. R1-F1: a session INSERT (admin tier included) of an already closed swap / consecutive-DO request is refused (42501) for the same
-- reason; the app always files pending, and service_role / postgres / definer writers still insert history.
-- service_role, postgres and DEFINER code (cron, hand repairs, store merges per #2321) are not session callers and stay free; so do other request types.
--
-- HAND REPAIR ESCAPE HATCH. These guards refuse a hand repair on purpose, for every role (service_role and postgres included); a deliberate repair must DISABLE the
-- trigger(s) it meets knowingly (ALTER TABLE ... DISABLE TRIGGER <name>), run the repair, and re-enable them in the same script. By the table:
--   guard_requests:                guard_requests_type_immutable          request_type changes (every role);
--                                  guard_requests_seed_coguard_votes_ins  re-seeds / judges an INSERT of an open swap / consecutive-DO request;
--                                  guard_requests_seed_coguard_votes_upd  re-seeds (DELETES every vote row of the request, writes one audit row if any agree / disagree
--                                                                         was cast) and judges the store match when start_date, end_date, detachment_id or subject_guard_id
--                                                                         changes on an OPEN swap / consecutive-DO request; a CLOSED request is not touched by it
--                                                                         since #2321 (re-pointing a closed request's store or guard needs NO trigger disabled for it);
--                                  guard_requests_z_approval_stamp        approved_at / approved_by (stamped on entry into approved, cleared on approved -> pending);
--                                  guard_requests_filer_write_guard       session callers only (never blocks postgres / service_role; named for completeness);
--   guard_request_coguard_votes:   guard_request_coguard_votes_open_lock  every UPDATE of a vote row of a CLOSED request is skipped (0 rows) and request_id /
--                                                                         coguard_id are immutable: DECIDED VOTE ROWS ARE FROZEN;
--                                  guard_request_coguard_votes_update_guard  session callers only (named for completeness).
-- A repair that re-points an OPEN request's store or subject must disable BOTH seed triggers (_ins and _upd) and re-create its vote rows by hand (the trigger's
-- INSERT ... SELECT of the request store's employees minus the subject guard minus the excluded statuses), or run it as a plain UPDATE and accept the re-seed.
--
-- DEPLOY ORDER. Pure function replacements (no table, policy or grant change): the filing scope check is the only behaviour change for the live app, and the
-- live app already refuses the same cases before it reaches the database, so a request the app files today (a supervisor of the store, a guard of the store)
-- still files. Apply on the owner's go. One transaction: any raise applies nothing. Re-runnable (CREATE OR REPLACE; the pre-check accepts both the old and the new body).
--
-- HAND ROLLBACK: re-run the guard_requests_filer_write_guard() body of 20261213100000 section (5) and the guard_requests_seed_coguard_votes() body of 20261216100000
-- section (3) verbatim (and the REVOKEs below).
--
-- replay-ok: the pre-check below only RAISES when the live catalog is a state this file does not know; on the from-zero replay it sees exactly the 20261213 / 20261216 bodies.

-- ============================================================================================================
-- (0) Pre-check: refuse to run over a state this file was not written for (nothing is applied on a raise)
-- ============================================================================================================
DO $pre$
DECLARE
  problems text[] := ARRAY[]::text[];
  f        record;
  c_old_guard constant text := '20102bfb4d4a881aba79d48b0b8effe4';
  c_old_seed  constant text := 'c197e16e7d7e121ce82740eb251e172b';
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  FOR f IN SELECT p.proname, md5(p.prosrc) AS m, p.prosrc FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('guard_requests_filer_write_guard', 'guard_requests_seed_coguard_votes') LOOP
    IF f.proname = 'guard_requests_filer_write_guard' AND f.m <> c_old_guard AND position('#2312' IN f.prosrc) = 0 THEN
      problems := problems || format('guard_requests_filer_write_guard is neither the 20261213100000 body nor this file''s (md5 %s)', f.m)::text;
    END IF;
    IF f.proname = 'guard_requests_seed_coguard_votes' AND f.m <> c_old_seed AND position('#2321' IN f.prosrc) = 0 THEN
      problems := problems || format('guard_requests_seed_coguard_votes is neither the 20261216100000 body nor this file''s (md5 %s)', f.m)::text;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'guard_requests_filer_write_guard') <> 1
     OR (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'guard_requests_seed_coguard_votes') <> 1 THEN
    problems := problems || 'expected exactly one guard_requests_filer_write_guard and one guard_requests_seed_coguard_votes (an overload exists or one is missing)'::text;
  END IF;

  -- the columns the new check reads
  IF (SELECT a.atttypid FROM pg_attribute a WHERE a.attrelid = 'public.employees'::regclass AND a.attname = 'linked_user_ids' AND NOT a.attisdropped) IS DISTINCT FROM 'uuid[]'::regtype THEN
    problems := problems || 'employees.linked_user_ids is not uuid[]'::text;
  END IF;
  IF (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = 'public.detachment_supervisors'::regclass AND a.attname IN ('employee_id', 'detachment_id') AND NOT a.attisdropped) <> 2 THEN
    problems := problems || 'detachment_supervisors lacks employee_id / detachment_id'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'guard request filing scope pre-check: nothing applied: %', array_to_string(problems, E'\n  - ');
  END IF;
END
$pre$;

-- ============================================================================================================
-- (1) the filer write guard: the 20261213100000 body + the filing scope check (#2312)
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.guard_requests_filer_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
DECLARE
  -- the only columns a non-admin filer may change on UPDATE (an allowlist: a column added later is protected by default)
  c_free  constant text[] := ARRAY['start_date', 'end_date', 'reason', 'status', 'flagged_at', 'flagged_by', 'cancelled_at', 'cancelled_by', 'cancelled_actor_role'];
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
  v_uid   uuid;
BEGIN
  -- SECURITY DEFINER functions (current_user = their owner), service_role and postgres are not subject to this guard (invariant #17)
  IF current_user IS DISTINCT FROM 'authenticated' THEN RETURN NEW; END IF;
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
  IF (SELECT public.is_admin_tier()) THEN RETURN NEW; END IF;
  v_uid := (SELECT auth.uid());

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
  'BEFORE INSERT OR UPDATE guard on guard_requests (#2166 addendum A, D1 #2218, #2312): a signed-in non-admin-tier caller (current_user = authenticated) may only file a pending request (the columns the createRequest action writes only; filed_at and created_at are forced to now()) for a store they supervise (an employee row of theirs, through user_id or linked_user_ids, with a detachment_supervisors row for the request''s store) and a guard who belongs to that store (42501 otherwise: through guard_request_file and a direct INSERT alike), and only edit dates / reason, resubmit a flagged request or cancel a request that has NO materialized movement (a moved guard is put back by an administrator); approval, admin and materialization columns are admin / definer only. FREEZE (owner 2026-11-19): for every signed-in caller, admin tier included, an UPDATE of start_date, end_date, detachment_id or subject_guard_id on a swap_day_off / consecutive_day_off request that is not pending / flagged, or that sets such a status in the same UPDATE, is refused (42501; undo the approval first, the seed trigger skips closed requests); a session INSERT of an already closed swap / consecutive-DO request is refused too (R1-F1). SECURITY INVOKER, search_path empty; definer functions, service_role and postgres are untouched.';

REVOKE ALL ON FUNCTION public.guard_requests_filer_write_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_requests_filer_write_guard() TO service_role;

-- ============================================================================================================
-- (2) the seed trigger: the 20261216100000 body, the store-match check moved after the "open request only" return (#2321)
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.guard_requests_seed_coguard_votes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
  -- the exclusion list of lib/guard-requests/notifications.ts COGUARD_EXCLUDED_STATUSES (parity test: coguard-excluded-parity.test.ts)
  c_excluded constant text[] := ARRAY['dismissed','backout','resigned','awol_permanent','deceased','awol_unverified','awol_confirmed','awol_notice_sent'];
  v_judge    boolean;
  v_agree    integer;
  v_disagree integer;
BEGIN
  -- only an OPEN swap / consecutive-DO request has co-guards; a closed request is never seeded, re-seeded or judged (its votes are history)
  IF NEW.request_type NOT IN ('swap_day_off', 'consecutive_day_off') OR NEW.status NOT IN ('pending', 'flagged') THEN
    RETURN NULL;
  END IF;
  -- R1-F1: the store that defines the co-guards must be the SUBJECT GUARD's store, for every role (the filer's only check used to be the server action's).
  -- Judged on INSERT and when the subject / store CHANGES (never on a date-only edit, so an existing row, or a guard moved to another store since filing,
  -- keeps its unrelated edits). The AFTER trigger raises inside the statement: nothing is written. #2321: judged ONLY for an OPEN request (pending / flagged: the
  -- only ones that have an electorate), AFTER the closed-request return above, so a hand repair or a store merge that re-points a closed (approved / cancelled)
  -- swap / consecutive-DO request to another store or guard no longer aborts on a guard who has since moved.
  v_judge := TG_OP = 'INSERT';
  IF TG_OP = 'UPDATE' THEN
    v_judge := (OLD.subject_guard_id, OLD.detachment_id) IS DISTINCT FROM (NEW.subject_guard_id, NEW.detachment_id);
  END IF;
  IF v_judge AND NEW.request_type IN ('swap_day_off', 'consecutive_day_off')
     AND (SELECT e.detachment_id FROM public.employees e WHERE e.id = NEW.subject_guard_id) IS DISTINCT FROM NEW.detachment_id THEN
    RAISE EXCEPTION 'guard request: the subject guard does not belong to the request''s store' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- R1-B1: the re-seed discards every vote; when any agree / disagree was cast, ONE audit row records who did it and how many (counts only). The rows
    -- are counted from the DELETE itself, so no vote can land between the count and the delete. R2-F1: actor_id is the caller (who did it), but
    -- actor_role is always the system label 'cron' (the admin activity view shows "System"): the audit INSERT policy admits no session-written 'cron' row (its
    -- admin branch excludes 'cron', its supervisor branch needs 'supervisor'), so neither the filer nor an admin-tier user can fabricate this row. The
    -- reason prefix matches none of the materialize cron's anchored LIKEs.
    WITH d AS (DELETE FROM public.guard_request_coguard_votes WHERE request_id = NEW.id RETURNING vote)
    SELECT count(*) FILTER (WHERE d.vote = 'agree'), count(*) FILTER (WHERE d.vote = 'disagree') INTO v_agree, v_disagree FROM d;
    IF v_agree + v_disagree > 0 THEN
      INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
      VALUES (NEW.id, NEW.status, NEW.status, auth.uid(),
              'cron',
              format('coguard votes reset: %s agree and %s disagree vote(s) discarded when the request dates, store or subject changed', v_agree, v_disagree));
    END IF;
  END IF;
  INSERT INTO public.guard_request_coguard_votes (request_id, coguard_id, vote)
  SELECT NEW.id, e.id, 'no_response'
    FROM public.employees e
   WHERE e.detachment_id = NEW.detachment_id
     AND e.id <> NEW.subject_guard_id
     AND e.status <> ALL (c_excluded);
  RETURN NULL;
END
$$;

COMMENT ON FUNCTION public.guard_requests_seed_coguard_votes() IS
  'AFTER INSERT / AFTER UPDATE OF start_date, end_date, detachment_id, subject_guard_id trigger on guard_requests (#2272, #2321): derives the co-guards of an OPEN swap / consecutive-DO request in SQL (the request store''s employees minus the subject guard minus the excluded statuses; guards without a login kept) and (re-)writes their no_response vote rows; a re-seed that discards cast agree / disagree votes writes ONE guard_request_audit row with the counts (actor_id = the caller, actor_role = the system label ''cron'', which no session can write under the audit INSERT policy, so the row cannot be forged); refuses (42501) an OPEN swap / consecutive-DO request whose subject guard is not in the request''s store (INSERT, or an UPDATE of the subject / store); a closed request is never seeded, re-seeded or judged. SECURITY DEFINER: sessions have no INSERT / DELETE on the votes table and cannot write a ''cron''-labelled audit row. lock_timeout 5s.';

REVOKE ALL ON FUNCTION public.guard_requests_seed_coguard_votes() FROM PUBLIC, anon, authenticated, service_role;

-- ============================================================================================================
-- (3) Postcondition (every problem listed, raised once)
-- ============================================================================================================
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  f        record;
  v_bad    text;
BEGIN
  FOR f IN SELECT p.oid, p.proname, p.prosecdef, p.proconfig, p.prosrc, p.proowner FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('guard_requests_filer_write_guard', 'guard_requests_seed_coguard_votes') LOOP
    IF NOT (f.proconfig @> ARRAY['search_path=""']) THEN
      problems := problems || format('%s must pin an empty search_path', f.proname)::text;
    END IF;
    IF has_function_privilege('anon', f.oid, 'EXECUTE') OR has_function_privilege('authenticated', f.oid, 'EXECUTE') THEN
      problems := problems || format('%s must not be executable by anon or authenticated', f.proname)::text;
    END IF;
    IF f.proname = 'guard_requests_filer_write_guard' THEN
      IF f.prosecdef THEN problems := problems || 'guard_requests_filer_write_guard must be SECURITY INVOKER'::text; END IF;
      IF NOT has_function_privilege('service_role', f.oid, 'EXECUTE') THEN problems := problems || 'guard_requests_filer_write_guard must stay executable by service_role'::text; END IF;
      IF position('OLD.materialized_movement_id IS NOT NULL' IN f.prosrc) = 0 THEN problems := problems || 'guard_requests_filer_write_guard lost the D1 clause'::text; END IF;
      IF position('jsonb_each(to_jsonb(NEW) - c_ins_free - c_ins_now)' IN f.prosrc) = 0
         OR position('''supervisor_reason'', ''supervisor_remarks'']' IN f.prosrc) = 0 THEN
        problems := problems || 'guard_requests_filer_write_guard lost its INSERT allowlist'::text;
      END IF;
      IF position('detachment_supervisors' IN f.prosrc) = 0 OR position('se.user_id = v_uid OR v_uid = ANY (se.linked_user_ids)' IN f.prosrc) = 0
         OR position('#2312' IN f.prosrc) = 0 THEN
        problems := problems || 'guard_requests_filer_write_guard lacks the filing scope check'::text;
      END IF;
      IF position('undo the approval before changing' IN f.prosrc) = 0
         OR position('undo the approval before changing' IN f.prosrc) > position('SELECT public.is_admin_tier()' IN f.prosrc) THEN
        problems := problems || 'guard_requests_filer_write_guard lost the freeze clause (or it sits after the admin return)'::text;
      END IF;
      -- the scope check sits inside the INSERT branch: before the forced timestamps
      IF position('#2312' IN f.prosrc) > position('NEW.filed_at   := now();' IN f.prosrc) THEN
        problems := problems || 'the scope check must come before the INSERT branch returns'::text;
      END IF;
    ELSE
      IF NOT f.prosecdef THEN problems := problems || 'guard_requests_seed_coguard_votes must be SECURITY DEFINER'::text; END IF;
      IF has_function_privilege('service_role', f.oid, 'EXECUTE') THEN problems := problems || 'guard_requests_seed_coguard_votes must not be executable by service_role'::text; END IF;
      IF f.prosrc NOT LIKE '%c_excluded constant text[] := ARRAY[''dismissed'',''backout'',%' THEN problems := problems || 'the seed function lacks its c_excluded line'::text; END IF;
      IF position('#2321' IN f.prosrc) = 0
         OR position('IS DISTINCT FROM NEW.detachment_id THEN' IN f.prosrc) < position('NEW.status NOT IN (''pending'', ''flagged'') THEN' IN f.prosrc) THEN
        problems := problems || 'the store-match check must come AFTER the closed-request return'::text;
      END IF;
      SELECT string_agg(c.relname::text, ',') INTO v_bad FROM pg_class c
       WHERE c.oid IN ('public.guard_request_coguard_votes'::regclass, 'public.guard_request_audit'::regclass)
         AND (c.relowner <> f.proowner OR c.relforcerowsecurity) AND NOT (SELECT rolsuper FROM pg_roles WHERE oid = f.proowner);
      IF v_bad IS NOT NULL THEN problems := problems || format('guard_requests_seed_coguard_votes is not owned by the owner of (or is filtered by RLS on) %s', v_bad)::text; END IF;
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_filer_write_guard'
                    AND NOT t.tgisinternal AND (t.tgtype & 1) <> 0 AND (t.tgtype & 2) <> 0 AND (t.tgtype & 4) <> 0 AND (t.tgtype & 16) <> 0 AND t.tgenabled = 'O') THEN
    problems := problems || 'guard_requests_filer_write_guard is not an enabled BEFORE INSERT OR UPDATE row trigger'::text;
  END IF;
  IF (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname IN ('guard_requests_seed_coguard_votes_ins', 'guard_requests_seed_coguard_votes_upd')
         AND NOT t.tgisinternal AND t.tgenabled = 'O') <> 2 THEN
    problems := problems || 'the two seed triggers are not both enabled'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'guard request filing scope: %', array_to_string(problems, E'\n  - ');
  END IF;
END
$post$;
