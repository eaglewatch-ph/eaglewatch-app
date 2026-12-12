-- An approved guard request whose movement is in force can no longer be deleted (#3254).
--
-- BEFORE: guard_requests_named_delete_guard() (20270122110300, #2647 PR B) let a Deployment editor delete a request that was still approved and whose movement was still applied. The movement then keeps
-- its record row (guard_request_materialized_movements, applied_seq matching) with the request gone, so gm_dayoff_restore_target never counts it as the guard's swap: cancelling the guard's consecutive day-off
-- sent the guard on duty although the swap still covered today. 20270124100000_newer_swap_keeps_status.sql:33-34 recorded this as "KNOWN LIMIT (a) ... refusing such deletes is #3254": THIS FILE CLOSES IT.
-- NOW: the one function is replaced (same signature, trigger, SECURITY INVOKER, empty search_path, system allowlist, admin check and R1-B4 unchanged) with one more refusal after R1-B4 (so a restricted admin
-- still gets the R1-B4 message): a request that is 'approved' and links a movement is refused (42501) UNLESS the movement is visibly not live (not applied, or review_status cancelled / withdrawn: the terms
-- gm_dayoff_restore_target uses). Written as "refuse unless visibly not live": a movement RLS hides still refuses (fails closed); a non-null link means the row exists (the FK nulls the link when the
-- movement is deleted). Cancelled and pending requests whose movement was kept stay deletable. The system (owner roles: FK cascades, the detachment merge; service_role with no sub) is still allowed first.
-- No screen offers this delete; no application change. The trigger binding is untouched (CREATE OR REPLACE keeps it).
-- R1-B2: the refusal reads the linked movement UNDER A ROW LOCK (FOR SHARE, which conflicts with a concurrent review_status UPDATE): an editor's uncommitted cancelled -> acknowledged change makes the
-- delete wait, and it then judges the committed state (a plain read saw the old 'cancelled' and let the delete through). The lock order is request (taken by the delete itself) then movement, the order
-- of gm_revert_request_restoring_guard (employee, request, movement) and gm_delete_movement; the delete guard takes no employee lock, so it is a subsequence of that order and adds no new cycle with them.
-- R1-B1: the refusal is only as good as the link it reads, and a Deployment editor may clear or replace materialized_movement_id on a still-approved request (guard_requests_filer_write_guard
-- returns early for the editor, 20270122110300:180). A second small function, guard_requests_live_link_guard() (BEFORE UPDATE OF materialized_movement_id, SECURITY INVOKER, empty search_path), refuses
-- that clear / replace for a non-system caller while the request stays 'approved' and its CURRENT movement is not visibly dead (same predicate, same FOR SHARE lock). The filer guard is NOT redefined.
-- Paths that keep working: materialize setting the link from NULL (OLD link NULL); the FK ON DELETE SET NULL (runs as the table owner: the system allowlist; the request is already cancelled / pending);
-- gm_revert_request_restoring_guard, gm_delete_movement and the undo wrappers (their request UPDATE changes the status ALONE; the link is cleared by a LATER statement, when OLD.status is no longer 'approved');
-- the owner / service roles (materialize_one_request and the cron materializers are owner-run SECURITY DEFINER).
-- R2-B2: the test is OLD.status = 'approved' whatever NEW.status is: one UPDATE that un-approves AND clears / replaces the link is refused too. A status change ALONE (the "bare un-approve" residual of
-- 20270124100000:34-36, the link kept) stays allowed and is not judged here.
-- R2-B1: the other half of the race. A movement UPDATE queued behind the request delete (which holds FOR SHARE on the movement) never rechecked who owns the movement, so after the delete committed it could
-- revive the swap (review_status cancelled / withdrawn -> live, the SAME application: applied_seq unchanged, so the record still matches and gm_dayoff_restore_target skips it). A third small function,
-- guard_movement_reports_revive_guard() (BEFORE UPDATE OF review_status, applied_to_status on guard_movement_reports, SECURITY INVOKER, empty search_path), refuses that revival for a non-system caller when the
-- movement has a request-origin record with its current applied_seq and no APPROVED request links it any more. It reads the request with a plain read (no lock): the movement row is already locked by the
-- UPDATE, the delete side's FOR SHARE on the movement conflicts with it, so after the delete commits the revival re-reads and finds no request; no movement -> request lock is taken, so the request -> movement
-- order is not inverted. A movement applied AGAIN from not-applied gets a new applied_seq (an independent application, as 20270122110300's T27 pins) and is not judged.
-- R3-B2: that plain read uses the transaction snapshot, so a REPEATABLE READ / SERIALIZABLE editor transaction that read the approved request earlier still sees it after another session deleted and committed. The
-- revive guard therefore refuses (P0001 movement_revive_isolation, the way 20270121130000 refuses movement_insert_isolation; never 40001: PostgREST retries that forever) a revive of such a movement unless the transaction is
-- READ COMMITTED. PostgREST and every function here run read committed; nothing in the repo sets a higher level.
--
-- LIVE ORDER. Database objects only, no application dependency. Claude applies the merged bytes after the owner's merge (owner 2026-12-03; never supabase db push). Afterwards, read-only: md5(prosrc) of the
-- function equals the md5 in section 0 below and the md5 of guard_requests_live_link_guard and of guard_movement_reports_revive_guard equal the ones in section 3 (the migration asserts all three itself); the triggers guard_requests_named_delete_guard and
-- guard_requests_live_link_guard on guard_requests and guard_movement_reports_revive_guard on guard_movement_reports are enabled ('O'); has_function_privilege is false for PUBLIC / anon / authenticated and true for service_role.
--
-- BACKOUT (owner script, one transaction): assert md5(prosrc) is this file's, CREATE OR REPLACE the 20270122110300 body (lines 357-383 of that file) and its COMMENT verbatim, assert md5
-- 97469b5116bfa5db12273ed6d774956d; DROP TRIGGER guard_requests_live_link_guard ON public.guard_requests; DROP FUNCTION public.guard_requests_live_link_guard(); DROP TRIGGER guard_movement_reports_revive_guard ON public.guard_movement_reports; DROP FUNCTION public.guard_movement_reports_revive_guard(). Nothing else changes.
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, unless the function is exactly the body this migration was written against (or the body this file
-- writes: a re-run) and gm_revert_request_restoring_guard (the cancel path the refusal tells the caller to use) is the body its rules were written against.
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_request_delete_live_guard$
DECLARE
  r record;
  v_md5 text;
  v_n int;
BEGIN
  -- (name, md5 before, md5 after): the replaced one differs, the relied-on one is pinned (before = after)
  FOR r IN SELECT * FROM (VALUES
    ('guard_requests_named_delete_guard',  '97469b5116bfa5db12273ed6d774956d', 'fa9c00ebd565c50d71e24d8f5e216c9f'),
    ('gm_revert_request_restoring_guard',  'cd05227d85937a5aa7d4d0f2f1f47cfa', 'cd05227d85937a5aa7d4d0f2f1f47cfa')
  ) AS t(fname, old_md5, new_md5)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'request_delete_live_guard: % is missing or overloaded (nothing changed)', r.fname;
    END IF;
    IF v_md5 IS DISTINCT FROM r.old_md5 AND v_md5 IS DISTINCT FROM r.new_md5 THEN
      RAISE EXCEPTION 'request_delete_live_guard: % is not the body this migration was written against (md5 %): something else changed it, nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;
END
$guard_request_delete_live_guard$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. the delete guard: the 20270122110300 body + the live-movement refusal after R1-B4 (#3254)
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
  v_m      record;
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
  -- #3254: an approved request whose movement is in force stays: deleting it leaves the movement applied with a record but no request, so gm_dayoff_restore_target stops counting it as the guard's swap.
  -- "Refuse unless the movement is visibly not live" (not applied, or cancelled / withdrawn, as gm_dayoff_restore_target reads it): a movement the caller cannot see still refuses.
  -- R1-B2: the movement is read under FOR SHARE (it conflicts with a concurrent review_status UPDATE, so an uncommitted cancelled -> acknowledged change makes this wait) and judged on the row as
  -- committed by then. The lock takes no WHERE on the state: a filter would skip the changed row instead of returning it. No row (hidden from the caller by RLS; FOR SHARE also applies the UPDATE
  -- policy) is "not visibly dead", so it refuses.
  IF OLD.status = 'approved' AND OLD.materialized_movement_id IS NOT NULL THEN
    SELECT m.applied_to_status, m.review_status INTO v_m
      FROM public.guard_movement_reports m WHERE m.id = OLD.materialized_movement_id FOR SHARE;
    IF NOT FOUND OR NOT coalesce(NOT v_m.applied_to_status OR v_m.review_status IN ('cancelled', 'withdrawn'), false) THEN
      RAISE EXCEPTION 'guard request: an approved request whose movement is in force cannot be deleted; cancel or undo it first' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN OLD;
END
$fn$;

COMMENT ON FUNCTION public.guard_requests_named_delete_guard() IS
  'BEFORE DELETE row guard on guard_requests (#2647 PR B, #3254). System (owner roles, FK cascades; service_role with no sub and absent or service_role claims): allowed. Any other caller must be an active admin: restates admin_delete for a service key naming a user, which bypasses RLS; a request that links a posted movement is deleted only by a Deployment editor (42501); an approved request whose movement is in force (applied and not cancelled / withdrawn, or not visible to the caller) is never deleted (42501): cancel or undo it first. SECURITY INVOKER, search_path empty.';

REVOKE ALL ON FUNCTION public.guard_requests_named_delete_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_requests_named_delete_guard() TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. the live link stays on an approved request (R1-B1): a clear or replace of materialized_movement_id is refused while the request is approved and its current movement is in force
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_requests_live_link_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
DECLARE
  v_uid    uuid := (SELECT auth.uid());
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
  v_m      record;
BEGIN
  -- setting the link (OLD NULL: the materializers) or leaving it as it is: not this guard's business
  IF OLD.materialized_movement_id IS NULL OR NEW.materialized_movement_id IS NOT DISTINCT FROM OLD.materialized_movement_id THEN
    RETURN NEW;
  END IF;
  -- the same system allowlist as the delete guard (owner roles: the FK ON DELETE SET NULL and the owner-run materializers; service_role with no sub)
  IF current_user IN ('postgres', 'supabase_admin')
     OR (current_user = 'service_role' AND v_uid IS NULL AND (v_claims IS NULL OR coalesce(v_claims::json ->> 'role', '') = 'service_role')) THEN
    RETURN NEW;
  END IF;
  -- R2-B2: judged on the OLD status alone: the cancel / undo wrappers change the status in their own statement and clear the link in a later one, so they never reach here with an approved OLD row
  IF OLD.status = 'approved' THEN
    -- the same lock and the same "visibly dead" test as the delete guard (R1-B2); the lock order is request (this UPDATE holds it) then movement
    SELECT m.applied_to_status, m.review_status INTO v_m
      FROM public.guard_movement_reports m WHERE m.id = OLD.materialized_movement_id FOR SHARE;
    IF NOT FOUND OR NOT coalesce(NOT v_m.applied_to_status OR v_m.review_status IN ('cancelled', 'withdrawn'), false) THEN
      RAISE EXCEPTION 'guard request: the movement link of an approved request whose movement is in force cannot be cleared or replaced; cancel or undo it first' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

COMMENT ON FUNCTION public.guard_requests_live_link_guard() IS
  'BEFORE UPDATE OF materialized_movement_id row guard on guard_requests (#3254 R1-B1). System (owner roles, FK ON DELETE SET NULL, materializers; service_role with no sub and absent or service_role claims): allowed. Any other caller may not clear or replace the link of a request that is approved while its current movement is in force (applied and not cancelled / withdrawn, or not visible to the caller): 42501. The movement is read under FOR SHARE. SECURITY INVOKER, search_path empty.';

REVOKE ALL ON FUNCTION public.guard_requests_live_link_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_requests_live_link_guard() TO service_role;

CREATE OR REPLACE TRIGGER guard_requests_live_link_guard
  BEFORE UPDATE OF materialized_movement_id ON public.guard_requests
  FOR EACH ROW EXECUTE FUNCTION public.guard_requests_live_link_guard();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2b. a request-made movement is not revived once no approved request holds it (R2-B1)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_movement_reports_revive_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
DECLARE
  v_uid    uuid := (SELECT auth.uid());
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
BEGIN
  -- only a REVIVAL of the same application: applied and cancelled / withdrawn before, applied and neither now (applied again from not-applied is stamped a new applied_seq: an independent application)
  IF NOT (OLD.applied_to_status IS TRUE AND OLD.review_status IN ('cancelled', 'withdrawn')
          AND NEW.applied_to_status IS TRUE AND coalesce(NEW.review_status NOT IN ('cancelled', 'withdrawn'), false)) THEN
    RETURN NEW;
  END IF;
  -- the same system allowlist as the two guards above
  IF current_user IN ('postgres', 'supabase_admin')
     OR (current_user = 'service_role' AND v_uid IS NULL AND (v_claims IS NULL OR coalesce(v_claims::json ->> 'role', '') = 'service_role')) THEN
    RETURN NEW;
  END IF;
  -- made for a request (the record, with this application) and no approved request links it any more: reviving it would leave a live swap that gm_dayoff_restore_target never counts
  IF EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = OLD.id AND k.applied_seq IS NOT DISTINCT FROM OLD.applied_seq) THEN
    -- R3-B2: the read of the requests below is a plain read, so it only sees a delete that committed after the snapshot under READ COMMITTED (the way 20270121130000 refuses movement_insert_isolation)
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'movement_revive_isolation: Applying a movement made for a request again needs a READ COMMITTED transaction.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.guard_requests r WHERE r.materialized_movement_id = OLD.id AND r.status = 'approved') THEN
      RAISE EXCEPTION 'guard movement: a movement made for a request that no approved request holds any more cannot be applied again; file a new movement instead' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

COMMENT ON FUNCTION public.guard_movement_reports_revive_guard() IS
  'BEFORE UPDATE OF review_status, applied_to_status row guard on guard_movement_reports (#3254 R2-B1). System (owner roles; service_role with no sub and absent or service_role claims): allowed. Any other caller may not revive (cancelled / withdrawn -> live, applied throughout) a movement that has a guard_request_materialized_movements record with its current applied_seq while no approved request links it: 42501, and in any transaction that is not READ COMMITTED (#3254 R3-B2): P0001 movement_revive_isolation. Plain read of the requests, no lock. SECURITY INVOKER, search_path empty.';

REVOKE ALL ON FUNCTION public.guard_movement_reports_revive_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_movement_reports_revive_guard() TO service_role;

CREATE OR REPLACE TRIGGER guard_movement_reports_revive_guard
  BEFORE UPDATE OF review_status, applied_to_status ON public.guard_movement_reports
  FOR EACH ROW EXECUTE FUNCTION public.guard_movement_reports_revive_guard();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. postcondition (R1-F1): the three bodies are the pinned ones, the three triggers are enabled BEFORE UPDATE / BEFORE DELETE row triggers, EXECUTE is closed to PUBLIC / anon / authenticated
-- ---------------------------------------------------------------------------------------------------------------------------------
-- replay-ok: asserts what this file just wrote (functions, triggers, privileges); it names no production row.
DO $guard_request_delete_live_guard_post$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
  v_md5 text;
  v_n int;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('guard_requests_named_delete_guard',   'fa9c00ebd565c50d71e24d8f5e216c9f', 'guard_requests_named_delete_guard',   'BEFORE DELETE', 'guard_requests'),
    ('guard_requests_live_link_guard',      'fd241eb8cded5ac00066884123fd31b2', 'guard_requests_live_link_guard',      'BEFORE UPDATE', 'guard_requests'),
    ('guard_movement_reports_revive_guard', '0273d2a7fce3af063a8d5fb0ab237895', 'guard_movement_reports_revive_guard', 'BEFORE UPDATE', 'guard_movement_reports')
  ) AS t(fname, want_md5, trg, kind, tbl)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 THEN
      problems := problems || format('%s is missing or overloaded', r.fname);
      CONTINUE;
    END IF;
    IF v_md5 IS DISTINCT FROM r.want_md5 THEN
      problems := problems || format('%s md5 is %s, not the pinned %s', r.fname, v_md5, r.want_md5);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = format('public.%I()', r.fname)::regprocedure AND (p.prosecdef OR p.proconfig IS DISTINCT FROM ARRAY['search_path=""'])) THEN
      problems := problems || format('%s is not SECURITY INVOKER with an empty search_path', r.fname);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
                    WHERE t.tgrelid = format('public.%I', r.tbl)::regclass AND t.tgname = r.trg AND p.proname = r.fname AND t.tgenabled = 'O'
                      AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2
                      AND ((r.kind = 'BEFORE DELETE' AND (t.tgtype & 8) = 8 AND (t.tgtype & 16) = 0) OR (r.kind = 'BEFORE UPDATE' AND (t.tgtype & 16) = 16 AND (t.tgtype & 8) = 0))) THEN
      problems := problems || format('trigger %s on %s is missing, disabled or not a %s row trigger', r.trg, r.tbl, r.kind);
    END IF;
    IF has_function_privilege('anon', format('public.%I()', r.fname)::regprocedure, 'EXECUTE')
       OR has_function_privilege('authenticated', format('public.%I()', r.fname)::regprocedure, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = format('public.%I()', r.fname)::regprocedure AND a.grantee = 0) THEN
      problems := problems || format('%s is executable by PUBLIC, anon or authenticated', r.fname);
    END IF;
    IF NOT has_function_privilege('service_role', format('public.%I()', r.fname)::regprocedure, 'EXECUTE') THEN
      problems := problems || format('%s lost its service_role EXECUTE', r.fname);
    END IF;
  END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'request_delete_live_guard: % postcondition(s) failed:\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$guard_request_delete_live_guard_post$;
