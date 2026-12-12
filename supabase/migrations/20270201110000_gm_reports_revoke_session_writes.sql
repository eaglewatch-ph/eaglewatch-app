-- pipeline: apply-after-deploy
-- #2900 PR 8, the REVOKE (file B of the lockdown, the last file): a session role (authenticated, anon) can no longer write public.guard_movement_reports.
--   WHAT: authenticated keeps SELECT only ("gmv: read scoped" still decides which rows); anon has nothing (hard rule h30); service_role and the owner keep everything (cron, sweeps, IAS correction, the
--   SECURITY DEFINER entry points). Every session write already goes through a gated DEFINER entry point (PR 1-7), so after this file a direct INSERT / UPDATE / DELETE is a 42501 for everyone, a
--   Deployment editor and a super admin included.
--   WHY: until now a Deployment editor kept the table grant plus the permissive policies (authorised, the status quo for that role). That left #2900 open: any direct write skips the entry points'
--   derived facts, locks and audit rules. The policies are KEPT on purpose (inert without the privilege, precedent 20261020100101): a rollback is one GRANT and behaviour returns exactly.
-- ORDER: applied only after the app of every earlier lockdown PR is live (apply-after-deploy) and every earlier file B is live (PR 3 file B 20270128130000, PR 4 files 20270128140000-140200 (140100 materialize_actor_role included), PR 5 20270128120000,
--   PR 6 20270128150000, PR 7 20270128100100 + 20270128100400). The precondition below fails closed, listing every problem, when one is not.
-- CUTOVER (3.6): inside this transaction, under SET LOCAL lock_timeout '5s' and LOCK TABLE ... SHARE ROW EXCLUSIVE (no writer can slip a row between the scan and the revoke; a writer holding a conflicting lock
--   makes THIS file fail closed and change nothing: the owner gives a new go to re-run it, never wait behind a long writer that would queue every movement write), the owner-only function _gm_cutover_untrusted_scan() lists in
--   gm_untrusted_movements the two shapes that only a forged insert could leave behind: an applied new_guard for a guard that has an earlier movement or was created over a day before the row (judged on the insert audit events, which a session cannot write, never on created_at; a row with no insert event, or more than one, under its id is a candidate; a sibling inserted in the same transaction counts as earlier), and EVERY applied
--   on_duty_borrowed (a coverage row is no exemption: dar_relief_coverage is still session-writable, so a link cannot prove who filed the loan). Only rows whose applying audit event (the insert, or the update that set
--   applied_to_status) is on or after 2026-12-10 00:00 PHT are judged (earlier history was judged against write-time role history by triage 3.6, 0 candidates), and inside the window EVERY such row whose applying
--   event has an actor is listed, whoever the actor is (Deployment editor and super admin included): rights at write time cannot be proven (the settings screen logs a role change best-effort after committing it and
--   profiles keeps no role history), so by owner decision 4 (2026-12-07, fail closed) a super admin clears a legitimate row with gm_clear_untrusted_movement; a refused undo costs one click, an undo of a forged row
--   rewrites a guard's status. An event with no actor (service, cron, import) is the legitimate class and is not listed. Expected live result: the applied loans / qualifying new_guard rows a person approved since
--   2026-12-10 00:00 PHT, and any row whose id, guard, type or applied flag a person changed in the window (its applying event is then under the old id, or is the old one; such a row is judged a candidate whatever its insert events say) (0 on 2026-12-10: the last live movement was 2026-12-03); the function stays as the tested, idempotent record of the rule.
-- ALSO: gm_admin_insert_allowed is restated without its HR new_guard branch (the branch admits nothing after the 15-minute window of the legacy-create cutoff, 20270128100400; it is dead code and PR 7's
--   restatement note said PR 8 drops it). The restated body is the live one (md5 pinned below, the cutoff literal masked) minus that branch; every other branch, setting and grant is unchanged.
-- ROLLBACK (one statement, owner script; policies are kept, so behaviour returns exactly): GRANT INSERT, UPDATE, DELETE ON public.guard_movement_reports TO authenticated;
--   It re-opens #2900 only; it restores no entry point, body or earlier grant (those roll back with their own PR). The helper restatement needs no rollback: the dropped HR branch already admits nothing.
-- md5 PIN (md5(prosrc)) of gm_admin_insert_allowed: before 4a1c966f3098acca2d16d0a4b2efc8b9 (cutoff literal masked to '@', the regexp in the prelude) -> after ced914458b6843ec7d8ef7e5ebcc344e.
-- One explicit transaction (precedent 20260922120000): the Supabase CLI adds none, and LOCK TABLE, SET LOCAL and the fail-closed postcondition all need one.
BEGIN;

SET LOCAL lock_timeout = '5s';

-- ---- 0. precondition: fails closed, every problem at once, and changes nothing ----------------------------------------------------------------------
-- replay-ok: reads the catalog only (pg_proc, ACLs, pg_policy, pg_class); it names no table row and holds on a from-zero replay.
DO $pre_gmrev$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
  v_sig text;
  v_oid oid;
  v_n int;
  v_md5 text;
  v_ok boolean;
BEGIN
  -- the scan below must see rows committed before the table lock is granted: a REPEATABLE READ / SERIALIZABLE transaction would have fixed its snapshot here, before the LOCK, and miss them
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    problems := problems || format('the transaction is %s, not read committed (the cutover scan needs a snapshot taken after the table lock)', current_setting('transaction_isolation'));
  END IF;
  -- the owner-only cores and old entry points: no session role may still execute them (PUBLIC counts: has_function_privilege folds it in)
  FOREACH v_sig IN ARRAY ARRAY[
    'public.gm_commit_transition(jsonb)',
    'public.gm_apply_update(uuid, text, jsonb)',
    'public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text, uuid)',
    'public.hr_create_employee(jsonb, text)']::text[]
  LOOP
    v_oid := to_regprocedure(v_sig)::oid;
    IF v_oid IS NULL THEN
      problems := problems || format('%s is missing (an earlier #2900 migration is not applied)', v_sig);
    ELSIF has_function_privilege('authenticated', v_oid, 'EXECUTE') OR has_function_privilege('anon', v_oid, 'EXECUTE') THEN
      problems := problems || format('%s is still executable by a session role (its file B is not applied)', v_sig);
    END IF;
  END LOOP;
  -- the entry points every session write goes through
  FOREACH v_sig IN ARRAY ARRAY[
    'public.gm_submit_movement(jsonb)',
    'public.gm_review_movement(jsonb)',
    'public.gm_edit_movement(uuid, jsonb)',
    'public.gm_revert_movement(jsonb)',
    'public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid)',
    'public.hr_create_employee_v2(jsonb, text)']::text[]
  LOOP
    IF to_regprocedure(v_sig) IS NULL THEN
      problems := problems || format('%s is missing (an earlier #2900 migration is not applied)', v_sig);
    END IF;
  END LOOP;
  -- PR 4's 20270128140100: materialize_one_request derives the audit actor role itself (it no longer trusts the caller-supplied p_actor_role)
  SELECT count(*), bool_and(p.prosrc LIKE '%r.filing_supervisor_id = auth.uid() THEN ''supervisor''%' AND p.prosrc NOT LIKE '%auth.uid(), p_actor_role%')
    INTO v_n, v_ok
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'materialize_one_request';
  IF v_n <> 1 OR NOT COALESCE(v_ok, false) THEN
    problems := problems || 'materialize_one_request is missing or still trusts the caller-supplied actor role (20270128140100 is not applied)'::text;
  END IF;
  -- no function a session can execute is INVOKER while it writes the table or locks it (INVOKER = the session's own privileges, which this file removes; a lock FOR UPDATE / SHARE needs UPDATE)
  FOR r IN
    SELECT p.oid::regprocedure::text AS sig
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f', 'p') AND NOT p.prosecdef
       AND (has_function_privilege('authenticated', p.oid, 'EXECUTE') OR has_function_privilege('anon', p.oid, 'EXECUTE'))
       AND (p.prosrc ~* '(insert\s+into|update|delete\s+from|merge\s+into|truncate(\s+table)?(\s+only)?)\s+(public\.)?guard_movement_reports\M'
            OR p.prosrc ~* 'lock\s+table\s+(only\s+)?(public\.)?guard_movement_reports\M'
            OR p.prosrc ~* 'guard_movement_reports\M[^;]*\mfor\s+(no\s+key\s+)?(update|share)\M')
     ORDER BY 1
  LOOP
    problems := problems || format('%s is session-executable SECURITY INVOKER and writes or locks guard_movement_reports', r.sig);
  END LOOP;
  -- the helper this file restates must be the body it was written against (or its own result: a re-run)
  SELECT count(*), max(md5(regexp_replace(p.prosrc, 'e\.created_at < ''[^'']+''::timestamptz', 'e.created_at < ''@''::timestamptz')))
    INTO v_n, v_md5
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_admin_insert_allowed';
  IF v_n <> 1 OR v_md5 NOT IN ('4a1c966f3098acca2d16d0a4b2efc8b9', 'ced914458b6843ec7d8ef7e5ebcc344e') THEN
    problems := problems || format('gm_admin_insert_allowed is missing, overloaded or not the body this file was written against (count %s, masked md5 %s)', v_n, v_md5);
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'gm_reports_revoke_session_writes: % precondition(s) failed; nothing was changed:\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$pre_gmrev$;

-- ---- 1. the cutover scan: owner-only, deterministic, idempotent --------------------------------------------------------------------------------------
-- listed_by stays NULL (the system lists, no person).
-- WINDOW: only rows whose applying event is at or after c_window are judged. The history before it was judged against the write-time role history by triage 3.6 (2026-12-10, 0 candidates). Inside the window no
--   actor is trusted (owner decision 4, fail closed): the rights an actor holds now say nothing sure about the rights they held at write time, so every shape-(a) / shape-(b) row a person made applied, or rekeyed, is listed.
CREATE OR REPLACE FUNCTION public._gm_cutover_untrusted_scan()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_n integer;
  c_window constant timestamptz := '2026-12-10 00:00:00+08';
BEGIN
  WITH ins AS (
    -- when each row was really inserted: the changed_at of its insert audit event (the trigger writes it with now(); a session cannot write the audit table, but it CAN write created_at: the born-state gate leaves an
    -- admin-tier session's created_at untouched)
    SELECT a.movement_id, min(a.changed_at) AS at, count(*) AS n
      FROM public.guard_movement_audit a
     WHERE a.op = 'insert'
     GROUP BY a.movement_id
  ), candidates AS (
    -- (a) an applied new_guard for a guard that already has an earlier movement, or whose employee row is over a day older than the movement; "earlier" is judged on the insert audit events, never on created_at.
    --   A row with no insert event under its current id (its id was changed, or it predates the audit) cannot be placed in time: it is a candidate (fail closed); so is a guard's other movement with none (it counts as earlier).
    --   (R4-B1) So is a row whose id has MORE than one insert event (a deleted movement's id was reused; the audit outlives the row, and min() would date the row to the deleted one): ambiguous, fail closed.
    --   (R4-B2) "Earlier" is <=: the audit trigger stamps now(), constant inside one transaction, so a sibling inserted in the same transaction ties and must count.
    --   (R5-B1/R5-F1) So is a row with an update event under its current id that changed its id, guard_id or movement_type: the insert events under that id then belong to a different row or a different shape (a row retyped
    --   to new_guard weeks after an insert the day its employee was created; a row rekeyed onto a deleted movement's id, whose single insert event is the deleted row's), so its age cannot be judged on them: fail closed.
    --   (R6-B1) So is a row with an update event under its current id that changed applied_to_status: a pending new_guard a person applied in the window may be the guard's only movement, born the day its employee
    --   was created (one insert event, no sibling), so no other test flags it, and the outer filter below only reads candidates. A reviewer-approved pending new_guard is therefore held too: deliberate fail closed
    --   (owner decision 4); a super admin clears a legitimate one.
    --   The outer filter below still lists only a row a person changed in the window, or applied in it.
    SELECT m.id, 'cutover_shape_new_guard'::text AS reason
      FROM public.guard_movement_reports m
      LEFT JOIN ins mi ON mi.movement_id = m.id
     WHERE m.movement_type = 'new_guard' AND m.applied_to_status IS TRUE
       AND (
         mi.at IS NULL OR mi.n > 1
         OR EXISTS (SELECT 1 FROM public.guard_movement_audit u
                     WHERE u.movement_id = m.id AND u.op = 'update'
                       AND (u.old_row ->> 'id', u.old_row ->> 'guard_id', u.old_row ->> 'movement_type', u.old_row ->> 'applied_to_status')
                           IS DISTINCT FROM (u.new_row ->> 'id', u.new_row ->> 'guard_id', u.new_row ->> 'movement_type', u.new_row ->> 'applied_to_status'))
         OR EXISTS (SELECT 1 FROM public.guard_movement_reports o LEFT JOIN ins oi ON oi.movement_id = o.id
                     WHERE o.guard_id = m.guard_id AND o.id <> m.id AND COALESCE(oi.at, '-infinity'::timestamptz) <= mi.at)
         OR EXISTS (SELECT 1 FROM public.employees e WHERE e.id = m.guard_id AND e.created_at < mi.at - interval '1 day')
       )
    UNION ALL
    -- (b) every applied loan; a dar_relief_coverage row is no exemption (the table is session-writable, the link can be set after the fact)
    SELECT m.id, 'cutover_shape_relief_loan'::text
      FROM public.guard_movement_reports m
     WHERE m.movement_type = 'on_duty_borrowed' AND m.applied_to_status IS TRUE
  )
  INSERT INTO public.gm_untrusted_movements (movement_id, reason, listed_by)
  SELECT c.id, c.reason, NULL::uuid
    FROM candidates c
   WHERE EXISTS (
     -- the audit event that made the row APPLIED: the insert event when the row was born applied, else the latest update that set applied_to_status (a supervisor's pending loan approved through
     -- gm_review_movement is judged by the reviewer's event). Listed when that event is inside the window and has an actor, whoever it is (owner decision 4, fail closed); an event with no actor
     -- (service, cron, import) is the legitimate class.
     SELECT 1
       FROM (SELECT a.changed_by, a.changed_at
               FROM public.guard_movement_audit a
              WHERE a.movement_id = c.id
                AND ((a.op = 'insert' AND a.new_row ->> 'applied_to_status' = 'true')
                     OR (a.op = 'update' AND a.new_row ->> 'applied_to_status' = 'true' AND a.old_row ->> 'applied_to_status' IS DISTINCT FROM 'true'))
              ORDER BY a.changed_at DESC, a.id DESC
              LIMIT 1) ap
      WHERE ap.changed_by IS NOT NULL
        AND ap.changed_at >= c_window
   )
   -- (R3-B1) a row whose id a person changed in the window: the audit trigger logs that update under the NEW id while the applying event stays under the old one, so the applying event above cannot be found.
   --   (R4 security review) The same holds when a person changed its guard_id, movement_type or applied_to_status in the window: the applying event stays the old (maybe actorless) one while the row now has the
   --   shape. Listed whatever the applying event says (fail closed; a super admin clears a legitimate one).
   OR EXISTS (
     SELECT 1 FROM public.guard_movement_audit a
      WHERE a.movement_id = c.id AND a.op = 'update'
        AND (a.old_row ->> 'id', a.old_row ->> 'guard_id', a.old_row ->> 'movement_type', a.old_row ->> 'applied_to_status')
            IS DISTINCT FROM (a.new_row ->> 'id', a.new_row ->> 'guard_id', a.new_row ->> 'movement_type', a.new_row ->> 'applied_to_status')
        AND a.changed_by IS NOT NULL AND a.changed_at >= c_window
   )
   ORDER BY c.id
  ON CONFLICT (movement_id) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END
$fn$;
COMMENT ON FUNCTION public._gm_cutover_untrusted_scan() IS
  'Cutover scan of #2900 PR 8: lists in gm_untrusted_movements (reason cutover_shape_new_guard / cutover_shape_relief_loan, listed_by NULL) an applied new_guard for a guard with an earlier movement or an employee row over a day older, and every applied on_duty_borrowed (a coverage row exempts nothing; "earlier" and "over a day older" are judged on the insert audit events, not created_at, and a row with no insert event, or with more than one under its id, is a candidate, and so is a row whose id, guard, type or applied flag an update changed (a reviewer-approved pending new_guard is held too: deliberate fail closed), since the insert events under its current id may then belong to another row or shape; a sibling inserted in the same transaction counts as earlier), when the audit event that made the row applied is on or after 2026-12-10 PHT and has an actor, whoever it is, or when a person changed the row id, guard, type or applied flag in that window: rights at write time cannot be proven (best-effort role audit, no profile history), so by owner decision 4 (fail closed) a super admin clears a legitimate row with gm_clear_untrusted_movement. An event with no actor (service, cron, import) is not listed. Idempotent (ON CONFLICT DO NOTHING); returns the number of rows newly listed. Owner only.';
REVOKE ALL ON FUNCTION public._gm_cutover_untrusted_scan() FROM PUBLIC, anon, authenticated, service_role;

-- ---- 2. the lock, the scan, the revoke: one transaction, no gap ---------------------------------------------------------------------------------------
-- SET LOCAL lock_timeout '5s' above applies: a writer holding a conflicting lock makes this file fail closed (change nothing); a failed apply is never retried automatically (docs/agent-guide/schema.md), the owner gives a new go to re-run it.
LOCK TABLE public.guard_movement_reports IN SHARE ROW EXCLUSIVE MODE;

DO $scan_gmrev$
DECLARE
  v_n integer := public._gm_cutover_untrusted_scan();
BEGIN
  RAISE NOTICE 'gm_reports_revoke_session_writes: % movement(s) newly listed in gm_untrusted_movements by the cutover scan', v_n;
END
$scan_gmrev$;

REVOKE ALL ON TABLE public.guard_movement_reports FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.guard_movement_reports TO authenticated;

-- a column-level ACL survives a table-level REVOKE in some states: clear any that is left for the three grantees
-- replay-ok: reads the catalog only (pg_attribute.attacl); it names no table row.
DO $cols_gmrev$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT a.attname
      FROM pg_attribute a
     WHERE a.attrelid = 'public.guard_movement_reports'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
     ORDER BY a.attnum
  LOOP
    EXECUTE format('REVOKE ALL (%I) ON TABLE public.guard_movement_reports FROM PUBLIC, anon, authenticated', r.attname);
  END LOOP;
END
$cols_gmrev$;

-- ---- 3. gm_admin_insert_allowed without the HR new_guard branch ---------------------------------------------------------------------------------------
-- Restated from the live body (20270128120000 section 6, masked md5 4a1c966f3098acca2d16d0a4b2efc8b9): the HR branch is gone; nothing else changed (the Deployment editor branch with the blocking-tag refusal,
-- the pending / needs_review branch, the non-admin-tier pass, search_path '', lock_timeout 5s, VOLATILE, SECURITY DEFINER, EXECUTE for authenticated only). The cutoff literal (created_at < '...') was used by
-- the HR branch only, so the restated body carries none. Top-level function DDL on purpose (the definer-grant and plan-cache-pin guards read it).
CREATE OR REPLACE FUNCTION public.gm_admin_insert_allowed(
  p_guard_id uuid, p_detachment_id uuid, p_movement_type text, p_review_status text, p_applied_to_status boolean,
  p_prior_status text, p_prior_detachment_id uuid, p_submitted_by uuid, p_reviewer_id uuid, p_effective_date date, p_borrowed_to_detachment_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $fn$
BEGIN
  -- outside the admin tier: unchanged (the born-state trigger governs a supervisor's insert)
  IF NOT COALESCE((SELECT public.is_admin_tier()), false) THEN
    RETURN true;
  END IF;
  -- a Deployment editor keeps direct writes (authorised; the status quo for that role)
  IF public.can_edit_admin_section('deployment') THEN
    -- (R1-B1, #3285) the filing core refuses an assignment order for a guard with an unresolved blocking tag; a direct insert of an APPLIED one must not be a way around it (fail closed on NULL)
    IF p_movement_type = 'assignment_order' AND p_applied_to_status IS TRUE THEN
      -- (R2-B2) lock the guard row, then read its tags: HR flips blocks_assignment_orders without the employee lock, and a tag insert never rewrites the employee row
      IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'movement_insert_isolation: Filing this movement needs a READ COMMITTED transaction.';
      END IF;
      PERFORM 1 FROM public.employees e WHERE e.id = p_guard_id FOR UPDATE;
      PERFORM 1 FROM public.non_conforming_tags t WHERE t.employee_id = p_guard_id FOR SHARE;
      IF COALESCE(public.has_blocking_tag(p_guard_id), true) THEN
        RETURN false;
      END IF;
    END IF;
    RETURN true;
  END IF;
  -- born unapplied and awaiting review: what a supervisor may already file
  IF p_applied_to_status IS NOT TRUE AND p_review_status IN ('pending', 'needs_review') THEN
    RETURN true;
  END IF;
  -- (the HR new-guard shape is gone: hr_create_employee_v2 is DEFINER and files the movement itself, and the legacy-create cutoff of 20270128100400 has long expired; the Manhour relief shape went with #2900 PR 5)
  RETURN false;
END
$fn$;
COMMENT ON FUNCTION public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid) IS
  'WITH CHECK of "gmv: admin insert needs deployment edit or narrowed shape" (#2900 PR 0, PR 5, PR 7, PR 8): true outside the admin tier, for a Deployment editor (except an applied assignment order for a guard with a blocking tag, #3285), and for a row born unapplied as pending / needs_review. The HR new_guard shape and the Manhour relief shape are gone (their writers are DEFINER entry points). Inert once the table grant is revoked (PR 8), kept as defence in depth if the grant ever returns. VOLATILE: the Deployment editor applied-assignment-order check refuses a non-READ COMMITTED transaction (P0001), locks the guard row, then reads its tags FOR SHARE. SECURITY DEFINER, EXECUTE authenticated only.';
REVOKE ALL ON FUNCTION public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid) TO authenticated;

-- ---- 3b. the two guard_requests row guards that lock the linked movement FOR SHARE as the SESSION --------------------------------------------------------
-- guard_requests_named_delete_guard (BEFORE DELETE) and guard_requests_live_link_guard (BEFORE UPDATE OF materialized_movement_id) are SECURITY INVOKER trigger functions: a session's delete of an approved
-- request runs `SELECT ... FROM guard_movement_reports ... FOR SHARE` with the SESSION's privileges, and a row lock needs UPDATE on the table, which the revoke above removes (the admin would get "permission
-- denied" instead of the guard's own answer, and could never delete an approved request whose movement is not in force). Their state read now goes through _gm_link_movement_state: SECURITY DEFINER, the same
-- FOR SHARE lock taken as the owner, and answering only a caller who can edit Deployment (the old restrictive UPDATE policy's "FOR SHARE also applies the UPDATE policy": a hidden row = no row = refuse).
-- Everything else in the two functions (system allowlist, admin check, R1-B4, the visibly-dead test, SET clauses, grants) is the live body, edited in place (anchor asserted, byte delta asserted).
CREATE OR REPLACE FUNCTION public._gm_link_movement_state(p_id uuid)
RETURNS TABLE (applied_to_status boolean, review_status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
  IF NOT COALESCE((SELECT public.can_edit_admin_section('deployment')), false) THEN
    RETURN;
  END IF;
  RETURN QUERY SELECT m.applied_to_status, m.review_status FROM public.guard_movement_reports m WHERE m.id = p_id FOR SHARE;
END
$fn$;
COMMENT ON FUNCTION public._gm_link_movement_state(uuid) IS
  'State read of a request''s linked movement for the guard_requests row guards (#2900 PR 8): the movement''s applied_to_status and review_status, read FOR SHARE as the owner (a session has no UPDATE privilege on guard_movement_reports after the revoke). Answers nothing unless the caller can edit Deployment. SECURITY DEFINER.';
REVOKE ALL ON FUNCTION public._gm_link_movement_state(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._gm_link_movement_state(uuid) TO authenticated, service_role;

-- replay-ok: edits two function bodies read from the catalog; no table rows are read or counted.
DO $guards_gmrev$
DECLARE
  r record;
  v_n int := 0;
  v_new text;
  c_old constant text := 'FROM public.guard_movement_reports m WHERE m.id = OLD.materialized_movement_id FOR SHARE;';
  c_new constant text := 'FROM public._gm_link_movement_state(OLD.materialized_movement_id) m;';
BEGIN
  FOR r IN SELECT p.oid, p.proname, p.prosrc FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('guard_requests_named_delete_guard', 'guard_requests_live_link_guard') ORDER BY p.proname
  LOOP
    v_n := v_n + 1;
    IF position(c_new IN r.prosrc) > 0 AND position(c_old IN r.prosrc) = 0 THEN
      CONTINUE;   -- already restated (a re-run)
    END IF;
    IF (length(r.prosrc) - length(replace(r.prosrc, c_old, ''))) <> length(c_old) THEN
      RAISE EXCEPTION 'gm_reports_revoke_session_writes: % no longer carries the movement FOR SHARE read exactly once (edited since this file was written); nothing was changed', r.proname;
    END IF;
    v_new := replace(pg_get_functiondef(r.oid), c_old, c_new);
    EXECUTE v_new;   -- CREATE OR REPLACE with the live header, SET clauses and body; the ACL is kept
  END LOOP;
  IF v_n <> 2 THEN
    RAISE EXCEPTION 'gm_reports_revoke_session_writes: expected the two guard_requests row guards, found %; nothing was changed', v_n;
  END IF;
END
$guards_gmrev$;

-- ---- 4. postcondition: the effect, not the ledger; every defect accumulated, raised once ---------------------------------------------------------------
-- replay-ok: reads the catalog only (pg_class, pg_attribute, pg_policy, pg_proc, ACLs); it names no table row and holds on a from-zero replay.
DO $post_gmrev$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
  v_priv text;
  v_n int;
  v_rel oid := 'public.guard_movement_reports'::regclass;
  v_helper regprocedure := 'public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)'::regprocedure;
  v_scan regprocedure := 'public._gm_cutover_untrusted_scan()'::regprocedure;
  v_cfg text[];
BEGIN
  -- authenticated: SELECT yes; every write-side privilege no (table level; REFERENCES and TRIGGER included)
  IF NOT has_table_privilege('authenticated', v_rel, 'SELECT') THEN
    problems := problems || 'authenticated lost SELECT on guard_movement_reports'::text;
  END IF;
  FOREACH v_priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']::text[] LOOP
    IF has_table_privilege('authenticated', v_rel, v_priv) THEN
      problems := problems || format('authenticated still has %s on guard_movement_reports', v_priv);
    END IF;
  END LOOP;
  -- anon: nothing at all
  FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']::text[] LOOP
    IF has_table_privilege('anon', v_rel, v_priv) THEN
      problems := problems || format('anon still has %s on guard_movement_reports', v_priv);
    END IF;
  END LOOP;
  -- service_role keeps everything (cron, sweeps, IAS correction)
  FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']::text[] LOOP
    IF NOT has_table_privilege('service_role', v_rel, v_priv) THEN
      problems := problems || format('service_role lost %s on guard_movement_reports', v_priv);
    END IF;
  END LOOP;
  -- column ACLs for anon / authenticated / PUBLIC (grantee 0 = PUBLIC): none
  SELECT count(*) INTO v_n
    FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) x
   WHERE a.attrelid = v_rel AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
     AND (x.grantee = 0 OR x.grantee = 'anon'::regrole::oid OR x.grantee = 'authenticated'::regrole::oid);
  IF v_n > 0 THEN
    problems := problems || format('%s column-level ACL entr(ies) for anon / authenticated / PUBLIC remain on guard_movement_reports', v_n);
  END IF;
  -- effective column privileges too (has_column_privilege follows role membership, which the ACL read above does not): an inherited column grant is still a direct write
  SELECT count(*) INTO v_n
    FROM pg_attribute a
   WHERE a.attrelid = v_rel AND a.attnum > 0 AND NOT a.attisdropped
     AND (EXISTS (SELECT 1 FROM unnest(ARRAY['INSERT', 'UPDATE', 'REFERENCES']::text[]) p WHERE has_column_privilege('authenticated', v_rel, a.attname, p))
          OR EXISTS (SELECT 1 FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']::text[]) p WHERE has_column_privilege('anon', v_rel, a.attname, p)));
  IF v_n > 0 THEN
    problems := problems || format('%s column(s) of guard_movement_reports still carry an effective write privilege for authenticated (or any privilege for anon)', v_n);
  END IF;
  -- a PUBLIC entry in the table ACL would reach anon and authenticated
  SELECT count(*) INTO v_n FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x WHERE c.oid = v_rel AND x.grantee = 0;
  IF v_n > 0 THEN
    problems := problems || 'the table ACL of guard_movement_reports has a PUBLIC entry'::text;
  END IF;
  -- RLS stays on; the 11 policies are kept on purpose (inert without the privilege)
  IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = v_rel) THEN
    problems := problems || 'row level security is off on guard_movement_reports'::text;
  END IF;
  SELECT count(*) INTO v_n FROM pg_policy p WHERE p.polrelid = v_rel;
  IF v_n <> 11 THEN
    problems := problems || format('guard_movement_reports has %s polic(ies), expected the 11 kept on purpose', v_n);
  END IF;
  -- the scan function: owner only
  IF has_function_privilege('authenticated', v_scan, 'EXECUTE') OR has_function_privilege('anon', v_scan, 'EXECUTE') OR has_function_privilege('service_role', v_scan, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_scan AND x.grantee = 0) THEN
    problems := problems || '_gm_cutover_untrusted_scan is executable by a non-owner'::text;
  END IF;
  -- the helper: restated, config intact, no new_guard branch, EXECUTE for authenticated only
  SELECT p.proconfig INTO v_cfg FROM pg_proc p WHERE p.oid = v_helper;
  IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = v_helper) OR (SELECT p.provolatile FROM pg_proc p WHERE p.oid = v_helper) <> 'v'
     OR NOT (v_cfg @> ARRAY['search_path=""', 'lock_timeout=5s']::text[]) OR cardinality(v_cfg) <> 2 THEN
    problems := problems || format('gm_admin_insert_allowed lost its settings (SECURITY DEFINER, VOLATILE, search_path "", lock_timeout 5s); config is %s', v_cfg);
  END IF;
  IF (SELECT p.prosrc FROM pg_proc p WHERE p.oid = v_helper) ~* 'new_guard' THEN
    problems := problems || 'gm_admin_insert_allowed still names the new_guard branch'::text;
  END IF;
  IF NOT has_function_privilege('authenticated', v_helper, 'EXECUTE') OR has_function_privilege('anon', v_helper, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_helper AND x.grantee = 0) THEN
    problems := problems || 'gm_admin_insert_allowed has not the ACL authenticated yes, anon / PUBLIC no'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('guard_requests_named_delete_guard', 'guard_requests_live_link_guard')
              AND (p.prosrc ~* 'guard_movement_reports' OR p.prosrc NOT LIKE '%_gm_link_movement_state(OLD.materialized_movement_id)%')) THEN
    problems := problems || 'a guard_requests row guard still locks guard_movement_reports as the session (or lost the _gm_link_movement_state read)'::text;
  END IF;
  IF has_function_privilege('anon', 'public._gm_link_movement_state(uuid)', 'EXECUTE') OR NOT has_function_privilege('authenticated', 'public._gm_link_movement_state(uuid)', 'EXECUTE') THEN
    problems := problems || '_gm_link_movement_state has not the ACL authenticated yes, anon no'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'gm_reports_revoke_session_writes: % postcondition(s) failed:\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_gmrev$;

COMMIT;
