-- Undoing a request keeps what a LATER Movements-page entry, or any later recorded status write, still holds (#3291; #3304 and #3211 by the same rule and a proving test).
--
-- BEFORE (20270126100000, #3116): the undo kept the status of a later still-holding REQUEST and the store of a later transfer request only. A Movements-page entry (a vacation / sick-leave / suspension / AWOL entry, a loan, an
-- Assignment Order), or a roster-style status write with no movement, applied after the undone request was ignored: a completed swap cancelled after a later vacation or sick-leave entry, or ANY request undone after
-- such a write, put the guard on duty over it (#3304); a transfer undone after a later Assignment Order moved the guard back to the transfer's home store (#3291).
-- (#3211, a swap-swap shape with a standalone return between, already answers duty on main: the return switches the older swap off, D4; U19 proves it.)
-- NOW (plan 2026-12-09, R13 below; owner decisions D1-D4 of #3116 stay, D2 consumed here; E1 / E2 / E3 2026-12-09, E3: a leave nothing ever backed is restored, not ended): two helpers replaced (1, 2), one function added (3), two commit paths replaced (4, 5), nothing else.
--   1. gm_dayoff_restore_target (replaced, same name / signature / INVOKER / STABLE / search_path / grants): the guard's status is also admitted when it is none of on_duty / permanently out, then
--        W1 the #3115 standalone-swap arm (text unchanged)
--        W2 a status no request can write (sick, discipline, AWOL, pool, loan, ... ) is KEPT when the guard's newest employees_status_audit row recorded it, it is not the undone request's own write (its movement type does
--           not write that status) and, for a duty status (borrowed / issued_assignment_order) on a transfer undo, gm_transfer_undo_keeps_store holds; else NULL (today's duty path through the licence issuer)
--        W3 a LATER standalone entry of the same leave status (vacation / swap / consecutive day-off) in effect today (a swap entry dated today, a consecutive one inside its two days, a vacation entry open-ended, E2)
--           applied after the undone request's movement and the latest (no holder and no other live standalone entry applied after it) keeps that status
--        else the latest still-holding request (text unchanged, D4 inside it unchanged).
--      W2 / W3 change only answers that were NULL on main (W2: the guard's status was not admitted; W3: a qualifying entry already switched every request holder off, D4), plus the named U13a change (a vacation undone
--      while a later standalone swap entry runs today keeps the swap).
--   2. gm_transfer_undo_keeps_store (replaced, same properties): true also when a later standalone Assignment Order set the guard's store (the same standalone definition as the status helper's: no approved request links it,
--      not a request-made movement still carrying that application). A later loan not yet returned does NOT count (limit k).
--   3. gm_leave_still_held (NEW, SQL STABLE SECURITY INVOKER, returns text): which status holds the guard TODAY when a vacation / swap / consecutive day-off snapshot is about to be restored: the status of the latest
--      still-approved request, of any type (a live applied movement covering today), else the status of the latest live standalone Movements-page leave entry, as it was APPLIED (R3-B2, R4-B2, R4-B3), when it is in effect today and no
--      recorded return to duty followed it (R3-B3: a status write no movement made, R4-B1 / R4-F1; the apply-time on-duty write of the movement being reverted or of one cancelled earlier is none, a request undo's own on-duty write is one, R5-B1); else (E3, owner 2026-12-09) a leave NOTHING ever backed (no request-made movement and no Movements-page entry of any leave type, live, cancelled, withdrawn or deleted, applied at or before the movement being reverted was applied, R10-B1 / R11-B1 / R12-B1 / R12-B2: inside the leave period the snapshot captured, since the guard's latest status write of any status that no movement made (no movement audit row of any op shares its time) before the reverted movement's own write, the whole history when none, a backer compared in the guard's write order wherever it wrote a status: a status the roster import wrote) is trusted, the snapshot stands, unless a return to duty was recorded after it (the same pairing; R10-B2: written after the reverted movement's status write in the guard's write order, after its apply time when it wrote none; NOW is the anchor when no movement is named or it has no apply time); a leave that WAS backed and has ended or been undone is NULL as before; NULL = nothing holds the guard; the movement being reverted excluded. The same ownership, ended-day-off and latest rules as the status helper's h / sx; no row cap.
--   4. gm_commit_transition (replaced, body of 20270120131500 plus edits and nothing else: same signature, INVOKER, search_path / lock_timeout, grants): a REVERT patch that would put the guard back on a vacation / swap /
--      consecutive day-off is swapped, under the guard row lock the function already holds and before the closed-store and licence checks, for the status gm_leave_still_held names (the winning holder's), or on_duty when nothing
--      holds the guard (R2-B1, R2-B2, R3-B1). The caller still sends the movement's stored prior_status; step 0d compares THAT with the snapshot, so a patch naming any other status is refused 22023 as before. The commit and the
--      closed-store refusal say restored_status = the status written (R3-B5); the linked back-to-duty request of an Assignment Order cancel with no recorded leave type follows the substitution (R3-B4). After an undo keeps a later
--      sick leave over a vacation, the sick leave's prior_status still names the undone vacation: cancelling it restores the vacation only while something still holds it (R1-B2).
--   5. bulk_undo_guard_movement_rows (replaced, body of 20270128110100 (#2900 PR 3: SECURITY DEFINER, gate _gm_require first) plus one block, same signature / DEFINER / SET clauses / grants): the same swap to on_duty
--      before the closed-store and licence checks (R2-F1), after PR 3's own refusals (prior_store_missing, episode_unproven), which write nothing and decide nothing.
-- R13 (plan v3.2, 2026-12-10; fixes R13-B1 / R13-B2, closes #3377 and #3382): the E3 rule no longer GUESSES whether a leave was backed from transaction-start times. (1) When a movement is applied over a leave, the audit trigger
-- (snapshot_guard_movement, through gm_movement_event_stamp) writes down the guard's write position (status_seq) and the apply verdict (leave_source backed / unbacked, in the guard's write order, a backer matched by leave TYPE: a swap
-- never backs a vacation). (2) Every undo that puts a guard back on a leave writes its own decision (gm_note_leave_restore, owner-only note table keyed by the status row it wrote; callable only from the five undo writers: the PL/pgSQL stack is
-- checked). (3) gm_leave_restore_decision answers (status, why) once under the guard lock: a holder today, else the recorded verdict, else (movements applied before this change) the text of before. New: the barrier (two table locks, ONE
-- transaction, fails closed after ~30 s), the stamp columns and CHECK, the guard index (#3377), the cutover row, gm_leave_restore_note, gm_note_leave_restore, gm_leave_holder_status, gm_movement_leave_verdict, gm_movement_event_stamp,
-- gm_leave_restore_decision. Replaced: snapshot_guard_movement (checked-in text + the stamp calls), gm_leave_still_held (now the status of the decision), gm_commit_transition and bulk_undo_guard_movement_rows (decide once, note after the write).
-- Edited IN PLACE on the live body by one anchored insertion each (a DO block: anchor must appear once, byte delta asserted, the new body passed to format() as an argument): the wrapper gm_revert_request_restoring_guard (one block before its
-- "#3116 R3" line; none of the three substrings #3309 orders is touched) and revert_awol_unverified (one block before its DELETE). Derived bodies are pinned per predecessor below (replay and live agree for both predecessors).
-- NOT replaced (md5 asserted before and after): gm_commit_revert_checked, the licence issuer licence_grant_reversal_request, gm_movement_applied_after, and every function #3309 pins. Every new answer
-- flows through the wrapper's existing branches: a kept status of a non-transfer undo = branch (a) (a no-op write of the status the guard already has), a kept duty status with a kept store = (a) / (c), a transfer with a kept
-- leave and no kept store = (b) (the leave at the home store, closed-store rule included). A DIRECT caller of the status helper (the licence issuer) now gets a non-NULL answer = proceed, no grant, for these cases.
--
-- #2900 PR 3 (#3392, 20270128110000-110300 live 2026-12-10, 130000 after its deploy): the app's movement undo / cancel now runs gm_revert_movement (SECURITY DEFINER), which builds the payload from the locked rows and
-- calls gm_commit_transition as the owner: the reply is the core's, so restored_status and the closed-store refusal's restored_status reach the app unchanged. 20270128130000 makes gm_commit_transition owner-only
-- (no session role keeps EXECUTE): this file keeps it so (REVOKE, no GRANT) and needs that file applied first (section 0 fails closed, nothing changed). bulk_undo_guard_movement_rows is PR 3's DEFINER body (md5 91d43680)
-- plus this change's two blocks. ORDER: after 20270128130000.
-- #2900 PR 4 (#3413, 20270128140000 / 140200, live 2026-12-10): the app's request cancel / undo-approval now runs gm_revert_request_bound (SECURITY DEFINER), which re-implements the wrapper's restore and calls helpers 1 and 2
-- the same way (guard, store and given flag derived from the request), so every answer above flows through its branches (a)-(d) unchanged. It gets the wrapper's note block by the same anchored insertion (the note gate admits
-- its frame); the wrapper keeps its block for its remaining service_role / owner callers. ORDER: after 20270128140200 (it pins the wrapper's undrifted body 2c09e788 and revokes the wrapper from authenticated); the postcondition
-- asserts that revoke, so an apply before it fails closed with nothing changed.
-- KNOWN LIMITS: (a) an OLDER Movements-page status that the undone request overwrote (sick, then a swap approved over it) is not restored: the request's movement records no prior status; duty as today (decision 1);
-- (b) an undo never puts an on-duty guard on leave; (c) a store moved after the request with no movement (an import's store-only change) is not seen: home store as today; (d) W2 needs the status audit:
-- a status unchanged since before 2026-04-27 (the audit's start), or INSERTed, answers duty as today; (e) ledger, fails closed, as #3116 (e): branch (b) with a later non-request leave supersedes the leave's live ledger row;
-- (f) the residual race of #3116 (f) (the issuer reads the helper again on the duty path; any flip fails closed); (g) as #3116 (g); (h) a duty status (borrowed, issued_assignment_order) on a transfer undo is kept only with
-- store evidence, else today's licence-checked duty path; (i) the undone request's own movement hand-edited into another type is undone as today (duty); (j) a Movements-page vacation entry is open-ended: the guard
-- still shows the status and nothing returns it by itself; (k) a TRANSFER undone while the guard is on an unreturned loan behaves as main (the guard goes on duty at the transfer's home store, the loan is not kept):
-- keeping the loan's store would leave the loan's return store (prior_detachment_id) at the cancelled transfer's destination, so the later manual or nightly loan return would put the guard there, and repointing it is a write
-- outside these two helpers (the wrapper stays as it is); a non-transfer undo (a swap, a vacation) still keeps the loan and its store;
-- (l) a later Movements-page entry is judged an Assignment Order by its type when it was applied (the guard_movement_audit apply row, as gm_movement_applied_after finds it), the current type only when no apply row exists:
-- a report retyped afterwards (gm_edit_movement) with no re-apply set no store; (E1) a request posted over an existing Movements-page leave and later undone puts the guard on duty, as today (not restored from the audit).
--
-- (m) an unreturned loan applied after a transfer is NOT kept when the transfer is undone (limit k stands, R1-B1);
-- R13 limits (plan v3.2 section 7):
-- (n) a movement applied BEFORE this migration keeps the text of before the stamps (with R13-B1 / R13-B2's gaps) until it is applied again; a leave restored by that text carries an undecided note, so a movement filed over it also
-- gets the text of before; new applies and new restores are exact;
-- (o) two undos in ONE transaction that restore the same status row with different reasons (a bulk undo of two rows of one guard) leave that row's note undecided: a later cancel over that leave gets the text of before;
-- (p) an APPLY written outside the locked functions is stamped without the guard lock: service_role, owner SQL, or an admin-tier Deployment editor's raw API insert / delete of a movement (no app path; that editor can already write
-- the status itself): it can make a roster leave read "backed";
-- (q) #3378 as before: a caller who cannot read guard_movement_audit (a supervisor through effectiveRestoreStatus) sees no stamp and gets the text of before (display only; commits are admin-tier or service_role, which read the stamps);
-- (r) an undo call already running the OLD function body when this migration commits (it waited at the barrier) finishes with the rule of before and writes no note: its restored row is judged like a roster write; one call, inside a
-- sub-second window;
-- (s) a leave written back by hand (an admin edit of the status, owner SQL) has no note and is judged like a roster write (unbacked): the owner's E3 rule;
-- (t) (as before this change, #3402) an undo that puts a guard back on duty because the undone movement was filed while the guard was on duty counts as "a return to duty" for an OLDER movement filed over a roster leave
-- (roster vacation, Assignment Order, sick leave filed by mistake and cancelled, Assignment Order cancelled: on duty where the vacation would be owed); rare, not fixed here.
-- ONE transaction (the barrier's two table locks are held to the end). Applied verbatim after the owner's merge (auto-apply). The post-apply check is read-only: the postcondition's md5 list (the new functions gm_leave_holder_status,
-- gm_movement_leave_verdict, gm_movement_event_stamp, gm_leave_restore_decision, gm_note_leave_restore; the replaced gm_leave_still_held, snapshot_guard_movement, gm_commit_transition, bulk_undo_guard_movement_rows; the two derived
-- bodies, the wrapper and revert_awol_unverified, per predecessor), the two audit columns and their CHECK, the guard index, the cutover row, the note table (RLS on, no policy), and no session grant on the new tables or on
-- gm_movement_event_stamp; DEFINER for snapshot_guard_movement, gm_note_leave_restore, revert_awol_unverified, gm_revert_request_bound and bulk_undo_guard_movement_rows, INVOKER for the rest (gm_commit_transition owner-only); counts only, no repair. Rollback: the owner script beside the plan notes (md5-guarded: restores
-- every replaced body, removes the two inserted blocks from the wrapper and revert_awol_unverified, drops the new functions, the two new tables, the index and the two audit columns; the same barrier first).
SET LOCAL lock_timeout = '2s';

-- 0. THE BARRIER (R13, N4 / F5). Every movement writer holds ROW EXCLUSIVE on guard_movement_reports from its first movement write until it commits, and the audit trigger runs inside that write. SHARE conflicts with ROW EXCLUSIVE, so once
-- this block holds it no transaction has an uncommitted movement write: no old snapshot_guard_movement() call is running or pending. Any later writer blocks at its first movement write and, after our commit, runs the NEW trigger body
-- (plpgsql re-reads a function's catalog row at every call). The audit table is taken NOWAIT, inside the same sub-block: a transaction that read the audit table (a decision) and then wants a movement write would deadlock with a
-- waiting lock, so on failure the sub-block's rollback releases BOTH locks and the loop retries (~30 s of clock time, 0.1 s apart), then gives up with nothing changed. ONE transaction is required: the cutover step below asserts from pg_locks that
-- this backend still holds both (an applier running the file statement by statement would have dropped them and the cutover claim would be void).
-- replay-ok: takes two table locks of this schema and waits for them; it names no production row and holds on a from-zero replay.
DO $barrier_undo_keeps_movement_holders$
DECLARE
  v_deadline timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
  LOOP
    BEGIN
      LOCK TABLE public.guard_movement_reports IN SHARE MODE;
      LOCK TABLE public.guard_movement_audit IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      NULL;   -- the sub-block's rollback released both locks: wait a moment and try again
    END;
    IF clock_timestamp() > v_deadline THEN
      RAISE EXCEPTION 'undo_keeps_movement_holders: could not take the movement and audit table locks within 30 s (nothing changed), try again when no movement write is running' USING ERRCODE = '55P03';
    END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
END
$barrier_undo_keeps_movement_holders$;
SET LOCAL lock_timeout = '5s';

-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_undo_keeps_movement_holders$
DECLARE
  v_md5 text;
BEGIN
  IF to_regprocedure('public.gm_dayoff_restore_target(uuid,uuid,uuid,boolean)') IS NULL THEN RAISE EXCEPTION 'undo_keeps_movement_holders: the status helper is missing (nothing changed)'; END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_dayoff_restore_target(uuid,uuid,uuid,boolean)');
  IF v_md5 NOT IN ('e221b340e3731bb6fd9eba95016a0b63', '82110f38ae13985cd27570df8679d5cd') THEN RAISE EXCEPTION 'undo_keeps_movement_holders: the status helper is not the 20270126100000 body (md5 %), nothing was touched', v_md5; END IF;
  IF to_regprocedure('public.gm_transfer_undo_keeps_store(uuid,uuid)') IS NULL THEN RAISE EXCEPTION 'undo_keeps_movement_holders: the store helper is missing (nothing changed)'; END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_transfer_undo_keeps_store(uuid,uuid)');
  IF v_md5 NOT IN ('13ea2252c3af889f92528bfdf78b1f30', 'f3cbdb4c06eb5908a8b59499fa6c2cb6') THEN RAISE EXCEPTION 'undo_keeps_movement_holders: the store helper is not the 20270126100000 body (md5 %), nothing was touched', v_md5; END IF;
  IF to_regprocedure('public.gm_commit_transition(jsonb)') IS NULL THEN RAISE EXCEPTION 'undo_keeps_movement_holders: gm_commit_transition is missing (nothing changed)'; END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_commit_transition(jsonb)');
  IF v_md5 NOT IN ('b928d52290f30c9d0079b2e43a1374af', '684d4866deb96384d49fe99c6bc0da22'/*@md5 gm_commit_transition*/) THEN RAISE EXCEPTION 'undo_keeps_movement_holders: gm_commit_transition is not the 20270120131500 body (md5 %), nothing was touched', v_md5; END IF;
  IF to_regprocedure('public.bulk_undo_guard_movement_rows(uuid[],uuid[],boolean,text)') IS NULL THEN RAISE EXCEPTION 'undo_keeps_movement_holders: bulk_undo_guard_movement_rows is missing (nothing changed)'; END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.bulk_undo_guard_movement_rows(uuid[],uuid[],boolean,text)');
  IF v_md5 NOT IN ('91d436800d554efb4cc242340b4b642a', 'a0ac0ccf3dd50f732bf3f724e985c148'/*@md5 bulk_undo*/) THEN RAISE EXCEPTION 'undo_keeps_movement_holders: bulk_undo_guard_movement_rows is not the 20270128110100 body (md5 %), nothing was touched', v_md5; END IF;
  IF has_function_privilege('authenticated', 'public.gm_commit_transition(jsonb)', 'EXECUTE') OR has_function_privilege('service_role', 'public.gm_commit_transition(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'undo_keeps_movement_holders: gm_commit_transition is still executable by a session role: apply 20270128130000 (#2900 PR 3 file B) first; nothing was touched';
  END IF;
  IF to_regprocedure('public.gm_commit_revert_checked(jsonb)') IS NULL THEN RAISE EXCEPTION 'undo_keeps_movement_holders: gm_commit_revert_checked is missing (nothing changed)'; END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_commit_revert_checked(jsonb)');
  IF v_md5 <> '7172234a6b39a48736e55dda6396f4c5' THEN RAISE EXCEPTION 'undo_keeps_movement_holders: gm_commit_revert_checked is not the 20270117100800 body (md5 %): this change relies on it staying as it is', v_md5; END IF;
  IF to_regprocedure('public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)') IS NULL THEN RAISE EXCEPTION 'undo_keeps_movement_holders: the wrapper is missing (nothing changed)'; END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)');
  IF v_md5 NOT IN ('2c09e788867b93c5eea8afd563ac5c3d', 'd1c0aead289cb0546dd2f32afe4f4c1f'/*@md5 wrapper_derived*/) THEN RAISE EXCEPTION 'undo_keeps_movement_holders: the wrapper is neither the 20270126100000 body nor that body with this change''s one inserted block (md5 %), nothing was touched', v_md5; END IF;
  IF to_regprocedure('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)') IS NULL THEN RAISE EXCEPTION 'undo_keeps_movement_holders: gm_revert_request_bound (#2900 PR 4) is missing (nothing changed)'; END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)');
  IF v_md5 NOT IN ('20aae300ff911c995d9e211ef539d381', '505283a604b120d6e7d3d09796f0bcb9'/*@md5 bound_derived*/) THEN RAISE EXCEPTION 'undo_keeps_movement_holders: gm_revert_request_bound is neither the 20270128140000 body nor that body with this change''s one inserted block (md5 %), nothing was touched', v_md5; END IF;
  IF to_regprocedure('public.licence_grant_reversal_request(uuid,uuid,uuid,boolean,boolean,text,text)') IS NULL THEN RAISE EXCEPTION 'undo_keeps_movement_holders: the issuer is missing (nothing changed)'; END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.licence_grant_reversal_request(uuid,uuid,uuid,boolean,boolean,text,text)');
  IF v_md5 <> '054413a328a85c8851698a75695eb260' THEN RAISE EXCEPTION 'undo_keeps_movement_holders: the licence issuer is not the 20270117100800 body (md5 %): this change relies on it staying as it is', v_md5; END IF;
  IF to_regprocedure('public.gm_movement_applied_after(uuid,uuid)') IS NULL THEN RAISE EXCEPTION 'undo_keeps_movement_holders: gm_movement_applied_after is missing (nothing changed)'; END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.gm_movement_applied_after(uuid,uuid)');
  IF v_md5 <> '7fd8a12f0a28db74bec3b25861ed1f3f' THEN RAISE EXCEPTION 'undo_keeps_movement_holders: gm_movement_applied_after is not the 20270126100000 body (md5 %)', v_md5; END IF;
  -- R13: the audit trigger body (replay d87ab45d... = the checked-in 20260513000000 text; live 1629611e... = the same minus two comment lines; or this change's) and the AWOL revert (replay and live agree: b7058f0f..., or that body with this change's one inserted block)
  IF to_regprocedure('public.snapshot_guard_movement()') IS NULL THEN RAISE EXCEPTION 'undo_keeps_movement_holders: snapshot_guard_movement is missing (nothing changed)'; END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.snapshot_guard_movement()');
  IF v_md5 NOT IN ('d87ab45dedf27df141331f07118bee10', '1629611eb5e8adb186aa74ae78342250', 'dc5b9fff2e98a6c5739760dba07739a4'/*@md5 snapshot_guard_movement*/) THEN RAISE EXCEPTION 'undo_keeps_movement_holders: snapshot_guard_movement is not a known body (md5 %), nothing was touched', v_md5; END IF;
  IF to_regprocedure('public.revert_awol_unverified(uuid)') IS NULL THEN RAISE EXCEPTION 'undo_keeps_movement_holders: revert_awol_unverified is missing (nothing changed)'; END IF;
  SELECT md5(p.prosrc) INTO v_md5 FROM pg_proc p WHERE p.oid = to_regprocedure('public.revert_awol_unverified(uuid)');
  IF v_md5 NOT IN ('b7058f0ffc09fd5eec5c06465766fe4f', '56e92bb4555ff2aaccc61952ae6c437f'/*@md5 awol_derived*/) THEN RAISE EXCEPTION 'undo_keeps_movement_holders: revert_awol_unverified is neither the 20261227100100 body nor that body with this change''s one inserted block (md5 %), nothing was touched', v_md5; END IF;
END
$guard_undo_keeps_movement_holders$;

-- replay-ok: reads only this schema's audit table and holds on a from-zero replay (0 rows); it names no production row.
-- R23-B1/B2: the applied-type lookups below pick the latest apply row by applied_seq, then changed_at; two apply rows of one movement with no applied_seq and one changed_at (written by one transaction before the stamp trigger of
-- 20270109100240_movement_apply_seq.sql) cannot be ordered (guard_movement_audit keeps only the transaction-start changed_at and a random id). None exist (live count 0 on 2026-12-10); refuse to run if one ever does.
DO $tie_undo_keeps_movement_holders$
DECLARE
  v_ties bigint;
BEGIN
  SELECT count(*) INTO v_ties FROM (
    SELECT au.movement_id, au.changed_at FROM public.guard_movement_audit au
    WHERE  ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
            OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))
    AND    au.new_row->>'applied_seq' IS NULL
    GROUP  BY au.movement_id, au.changed_at HAVING count(*) > 1) t;
  IF v_ties > 0 THEN RAISE EXCEPTION 'undo_keeps_movement_holders: % movement(s) have two or more apply audit rows without applied_seq sharing one changed_at (their order cannot be recovered), nothing was touched', v_ties; END IF;
END
$tie_undo_keeps_movement_holders$;

-- 1. R13 stamps on the audit table: every APPLY event of a movement records the guard's write position (status_seq: max employees_status_audit.id at the event, 0 when none) and, over a leave, the apply verdict (leave_source).
-- No default, nullable: a metadata-only ALTER, every existing row NULL = legacy (applied before this change).
ALTER TABLE public.guard_movement_audit ADD COLUMN IF NOT EXISTS status_seq bigint, ADD COLUMN IF NOT EXISTS leave_source text;
DO $add_leave_source_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.guard_movement_audit'::regclass AND conname = 'guard_movement_audit_leave_source_check') THEN
    ALTER TABLE public.guard_movement_audit ADD CONSTRAINT guard_movement_audit_leave_source_check CHECK (leave_source IN ('backed', 'unbacked'));
  END IF;
END
$add_leave_source_check$;
COMMENT ON COLUMN public.guard_movement_audit.status_seq IS 'R13 (#3291): on an APPLY event, the guard''s max employees_status_audit.id when the movement was applied (0 = none); NULL = not an APPLY event, or applied before this column existed (legacy).';
COMMENT ON COLUMN public.guard_movement_audit.leave_source IS 'R13 (#3291): on an APPLY event over a leave (prior_status), whether anything but the roster backed that leave when the movement was applied: backed / unbacked; NULL = not over a leave, undecided, or legacy. Written only by snapshot_guard_movement() through gm_movement_event_stamp().';

-- 2. The guard index (#3377): every guard lookup in the readers below uses exactly this expression.
CREATE INDEX IF NOT EXISTS idx_guard_movement_audit_guard ON public.guard_movement_audit ((COALESCE(new_row, old_row) ->> 'guard_id'), changed_at);

-- 3. The cutover: the highest status-audit id drawn when the new trigger body starts to stamp (owner-only, one row). A leave stint whose write is at or below it began before the stamps existed.
-- table-grant-ok: gm_leave_source_cutover — owner-only: read by the SECURITY DEFINER audit trigger path only (RLS on, no policy, no session grant).
CREATE TABLE IF NOT EXISTS public.gm_leave_source_cutover (
  singleton       boolean PRIMARY KEY DEFAULT true CONSTRAINT gm_leave_source_cutover_singleton_check CHECK (singleton),
  status_audit_id bigint NOT NULL,
  recorded_at     timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.gm_leave_source_cutover ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.gm_leave_source_cutover FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.gm_leave_source_cutover IS 'R13 (#3291): one row, the highest employees_status_audit id drawn when snapshot_guard_movement() started to stamp APPLY events (ids drawn by uncommitted writers included, so a stint can only be over-counted as legacy). Owner-only.';
-- replay-ok: asserts this transaction's own table locks and records a sequence position of this schema; it names no production row and holds on a from-zero replay.
DO $record_cutover$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation' AND l.relation = 'public.guard_movement_reports'::regclass AND l.mode = 'ShareLock' AND l.granted)
     OR NOT EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation' AND l.relation = 'public.guard_movement_audit'::regclass AND l.mode = 'AccessExclusiveLock' AND l.granted) THEN
    RAISE EXCEPTION 'undo_keeps_movement_holders: this backend does not hold the barrier locks: the file must run as ONE transaction (nothing changed beyond this transaction)' USING ERRCODE = '55000';
  END IF;
  INSERT INTO public.gm_leave_source_cutover (status_audit_id)
  SELECT CASE WHEN q.is_called THEN q.last_value ELSE 0 END FROM public.employees_status_audit_id_seq q
  ON CONFLICT DO NOTHING;
END
$record_cutover$;

-- 4. The restore notes: an undo that puts a guard back on a leave writes down WHY it chose that leave, keyed by the exact status-audit row it wrote. No foreign key: a note survives the deletion of the request and of the movement.
-- table-grant-ok: gm_leave_restore_note — owner-only: written by gm_note_leave_restore() (SECURITY DEFINER) and read by the SECURITY DEFINER audit trigger path only (RLS on, no policy, no session grant).
CREATE TABLE IF NOT EXISTS public.gm_leave_restore_note (
  status_audit_id bigint PRIMARY KEY,
  guard_id        uuid NOT NULL,
  leave           text NOT NULL CONSTRAINT gm_leave_restore_note_leave_check CHECK (leave IN ('on_vacation_leave', 'swap_day_off', 'consecutive_day_off')),
  source          text CONSTRAINT gm_leave_restore_note_source_check CHECK (source IN ('backed', 'unbacked')),
  movement_id     uuid,
  writer          text NOT NULL CONSTRAINT gm_leave_restore_note_writer_check CHECK (writer IN ('commit_transition', 'bulk_undo', 'request_undo', 'awol_revert')),
  noted_at        timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.gm_leave_restore_note ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.gm_leave_restore_note FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.gm_leave_restore_note IS 'R13 (#3291): one row per leave an undo wrote back: the employees_status_audit row it wrote, the leave, why it chose it (source backed = a request or entry held it; unbacked = nothing ever backed it; NULL = undecided), the movement or request movement involved (no foreign key) and which of the four writers noted it. Owner-only.';

CREATE OR REPLACE FUNCTION public.gm_note_leave_restore(p_guard_id uuid, p_status text, p_source text, p_movement_id uuid, p_writer text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_ctx   text;
  v_lines text[];
  v_id    bigint;
  v_new   text;
  v_at    timestamptz;
BEGIN
  -- a source or writer outside the CHECK sets is a bug in a writer: raise (the only raise)
  IF p_source IS NOT NULL AND p_source NOT IN ('backed', 'unbacked') THEN
    RAISE EXCEPTION 'gm_note_leave_restore: source must be backed, unbacked or NULL' USING ERRCODE = '22023';
  END IF;
  IF p_writer IS NULL OR p_writer NOT IN ('commit_transition', 'bulk_undo', 'request_undo', 'awol_revert') THEN
    RAISE EXCEPTION 'gm_note_leave_restore: unknown writer' USING ERRCODE = '22023';
  END IF;
  -- (0) caller gate (F2): only the five writers' own PERFORM (gm_revert_request_bound's frame carries the schema: its search_path is ''). The stack is built by the server, never by an argument or a row a caller controls: line 1 is this function, line 2 the SQL statement the PERFORM runs,
  -- line 3 the calling function. A direct /rpc/ call, a GraphQL mutation (one request can chain several mutations in ONE transaction) or any other function has a different line 3: nothing is written.
  GET DIAGNOSTICS v_ctx = PG_CONTEXT;
  v_lines := string_to_array(v_ctx, E'\n');
  IF v_lines[2] IS NULL OR v_lines[2] !~ '^SQL statement "SELECT public\.gm_note_leave_restore\(' OR v_lines[3] IS NULL
     OR v_lines[3] !~ '^PL/pgSQL function (gm_commit_transition\(jsonb\)|bulk_undo_guard_movement_rows\(uuid\[\],uuid\[\],boolean,text\)|gm_revert_request_restoring_guard\(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid\)|public\.gm_revert_request_bound\(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid\)|revert_awol_unverified\(uuid\)) line [0-9]+ at PERFORM$' THEN
    RETURN NULL;
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('on_vacation_leave', 'swap_day_off', 'consecutive_day_off') THEN
    RETURN NULL;
  END IF;
  -- (a) the guard's latest status write must be THIS transaction's (now() is the transaction start, shared by subtransactions) and (b) must have written p_status: a no-op write makes no row, so no note
  SELECT s.id, s.new_status, s.changed_at INTO v_id, v_new, v_at
    FROM public.employees_status_audit s WHERE s.employee_id = p_guard_id ORDER BY s.id DESC LIMIT 1;
  IF v_id IS NULL OR v_at IS DISTINCT FROM now() OR v_new IS DISTINCT FROM p_status THEN
    RETURN NULL;
  END IF;
  -- two undos of one transaction landing on the same row with different reasons: undecided (limit o)
  INSERT INTO public.gm_leave_restore_note AS n (status_audit_id, guard_id, leave, source, movement_id, writer)
  VALUES (v_id, p_guard_id, p_status, p_source, p_movement_id, p_writer)
  ON CONFLICT (status_audit_id) DO UPDATE SET source = CASE WHEN n.source IS NOT DISTINCT FROM EXCLUDED.source THEN n.source END;
  RETURN v_id;
END
$function$;

REVOKE ALL ON FUNCTION public.gm_note_leave_restore(uuid, text, text, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_note_leave_restore(uuid, text, text, uuid, text) TO authenticated, service_role;
COMMENT ON FUNCTION public.gm_note_leave_restore(uuid, text, text, uuid, text) IS 'R13 (#3291): an undo that has just put a guard back on a vacation / swap / consecutive day-off notes why (backed = a holder holds it, unbacked = nothing ever backed it, NULL = undecided) against the status-audit row it wrote. Writes only when called by one of the five undo writers (gm_commit_transition, bulk_undo_guard_movement_rows, gm_revert_request_restoring_guard, gm_revert_request_bound, revert_awol_unverified: the PL/pgSQL call stack is checked) and the guard''s latest status write is this transaction''s and wrote that status; else returns NULL and writes nothing. SECURITY DEFINER (the note table is owner-only), search_path pinned.';


CREATE OR REPLACE FUNCTION public.gm_dayoff_restore_target(p_guard_id uuid, p_request_id uuid, p_restore_det uuid, p_restore_det_given boolean)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH b AS (
    SELECT e.id AS gid, s.id AS sid, s.request_type AS stype, s.materialized_movement_id AS smid, e.status AS est, sm.movement_type AS smtype
    FROM   public.employees e
    JOIN   public.guard_requests s ON s.id = p_request_id AND s.subject_guard_id = e.id
    LEFT   JOIN public.guard_movement_reports sm ON sm.id = s.materialized_movement_id
    WHERE  e.id = p_guard_id
    AND    (e.status IN ('swap_day_off', 'consecutive_day_off', 'on_vacation_leave') OR (e.status <> 'on_duty' AND NOT public.is_permanent_out_status(e.status)))   -- #3291: a status no request writes is admitted too (W2)
    AND    CASE WHEN s.request_type = 'transfer' THEN COALESCE(p_restore_det_given, false) AND p_restore_det IS NOT DISTINCT FROM s.detachment_id
                ELSE NOT COALESCE(p_restore_det_given, false) OR p_restore_det IS NOT DISTINCT FROM e.detachment_id END
  ), h AS (
    SELECT nm.id AS mid,
           CASE n.request_type WHEN 'vacation_leave' THEN 'on_vacation_leave' WHEN 'consecutive_day_off' THEN 'consecutive_day_off' WHEN 'swap_day_off' THEN 'swap_day_off' END AS st
    FROM   b
    JOIN   public.guard_requests n ON n.subject_guard_id = b.gid AND n.id <> b.sid AND n.status = 'approved'
    JOIN   public.guard_movement_reports nm ON nm.id = n.materialized_movement_id
    WHERE  nm.id IS DISTINCT FROM b.smid AND nm.guard_id = b.gid AND nm.applied_to_status AND nm.review_status NOT IN ('cancelled', 'withdrawn')
    AND    CASE n.request_type
             WHEN 'vacation_leave'       THEN n.start_date <= public.licence_posting_today() AND n.end_date >= public.licence_posting_today()
             WHEN 'consecutive_day_off'  THEN n.start_date <= public.licence_posting_today() AND n.start_date + 1 >= public.licence_posting_today()
             WHEN 'swap_day_off'         THEN nm.effective_date <= public.licence_posting_today() AND nm.effective_date > public.licence_posting_today() - 1
             WHEN 'transfer'             THEN true
             ELSE false END
    AND    NOT EXISTS (
                   SELECT 1 FROM public.guard_movement_reports x
                   CROSS JOIN LATERAL (SELECT COALESCE((SELECT au.new_row->>'movement_type' FROM public.guard_movement_audit au   -- R19-B1: the type the entry was APPLIED as (its latest apply row, applied_seq order), the current type only when no apply row exists
                          WHERE au.movement_id = x.id
                          AND   ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                                 OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))
                          -- The 3rd term only orders legacy apply rows (no applied_seq) written in one transaction. Live data 2026-12-10: 3,757 legacy apply rows, 0 movements with two of them in one transaction.
                          -- Such a tie cannot exist on a database this migration runs on (the precondition near the top refuses one) and no new one can be created (the stamp trigger of 20270109100240_movement_apply_seq.sql
                          -- gives every apply an applied_seq; guard_movement_audit has no session write path). So the terms below only order rows that cannot occur, and are kept deterministic: the movement type is mapped
                          -- to the status it writes, and a tie resolves toward the guard's CURRENT status, so it can only make the undo KEEP the status the guard already has.
                          ORDER BY (au.new_row->>'applied_seq')::bigint DESC NULLS LAST, au.changed_at DESC, (CASE au.new_row->>'movement_type' WHEN 'assignment_order' THEN 'on_duty' WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE au.new_row->>'movement_type' END = (SELECT e.status FROM public.employees e WHERE e.id = x.guard_id)) DESC NULLS LAST, au.id LIMIT 1), x.movement_type) AS mt) t
                   WHERE  x.guard_id = b.gid AND x.applied_to_status AND x.review_status NOT IN ('cancelled', 'withdrawn') AND x.duplicate_of IS NULL
                   AND    x.id IS DISTINCT FROM b.smid
                   AND    NOT (t.mt = 'swap_day_off' AND x.effective_date < public.licence_posting_today())                                -- v2.2a: an ENDED standalone day-off entry owns nothing, so it switches nothing off (#3115 R3-B1)
                   AND    NOT (t.mt = 'consecutive_day_off' AND x.effective_date + 1 < public.licence_posting_today())
                   AND    NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id AND o.status = 'approved')
                   AND    (NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id)
                           OR EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS DISTINCT FROM x.applied_seq))
                   AND    NOT EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS NOT DISTINCT FROM x.applied_seq)
                   AND    public.gm_movement_applied_after(x.id, nm.id))
  ), sx AS (
    -- #3291: the guard's live standalone entries (D4's "x": Movements-page entries no approved request holds), the undone request's own movement excluded, an ENDED standalone day-off entry skipped (v2.2a)
    SELECT x.id, t.mt AS mtype, x.effective_date AS eff
    FROM   b
    JOIN   public.guard_movement_reports x ON x.guard_id = b.gid
    CROSS JOIN LATERAL (SELECT COALESCE((SELECT au.new_row->>'movement_type' FROM public.guard_movement_audit au   -- R19-B1: the type the entry was APPLIED as (its latest apply row, applied_seq order), the current type only when no apply row exists
                          WHERE au.movement_id = x.id
                          AND   ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                                 OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))
                          ORDER BY (au.new_row->>'applied_seq')::bigint DESC NULLS LAST, au.changed_at DESC, (CASE au.new_row->>'movement_type' WHEN 'assignment_order' THEN 'on_duty' WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE au.new_row->>'movement_type' END = (SELECT e.status FROM public.employees e WHERE e.id = x.guard_id)) DESC NULLS LAST, au.id LIMIT 1), x.movement_type) AS mt) t
    WHERE  x.applied_to_status AND x.review_status NOT IN ('cancelled', 'withdrawn') AND x.duplicate_of IS NULL
    AND    x.id IS DISTINCT FROM b.smid
    AND    NOT (t.mt = 'swap_day_off' AND x.effective_date < public.licence_posting_today())                                -- v2.2a: an ENDED standalone day-off entry owns nothing, so it switches nothing off (#3115 R3-B1)
    AND    NOT (t.mt = 'consecutive_day_off' AND x.effective_date + 1 < public.licence_posting_today())
    AND    NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id AND o.status = 'approved')
    AND    (NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id)
        OR EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS DISTINCT FROM x.applied_seq))
    AND    NOT EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS NOT DISTINCT FROM x.applied_seq)
  )
  SELECT CASE
           WHEN b.est = 'swap_day_off' AND b.stype IN ('swap_day_off', 'consecutive_day_off') AND EXISTS (
                   SELECT 1 FROM public.guard_movement_reports smv
                   CROSS JOIN LATERAL (SELECT COALESCE((SELECT au.new_row->>'movement_type' FROM public.guard_movement_audit au   -- R19-B1: the type the entry was APPLIED as (its latest apply row, applied_seq order), the current type only when no apply row exists
                          WHERE au.movement_id = smv.id
                          AND   ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                                 OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))
                          ORDER BY (au.new_row->>'applied_seq')::bigint DESC NULLS LAST, au.changed_at DESC, (CASE au.new_row->>'movement_type' WHEN 'assignment_order' THEN 'on_duty' WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE au.new_row->>'movement_type' END = (SELECT e.status FROM public.employees e WHERE e.id = smv.guard_id)) DESC NULLS LAST, au.id LIMIT 1), smv.movement_type) AS mt) ts
                   WHERE  smv.guard_id = b.gid AND smv.applied_to_status AND smv.review_status NOT IN ('cancelled', 'withdrawn') AND smv.duplicate_of IS NULL
                   AND    smv.id IS DISTINCT FROM b.smid
                   AND    ts.mt = 'swap_day_off' AND smv.effective_date <= public.licence_posting_today() AND smv.effective_date > public.licence_posting_today() - 1
                   AND    NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = smv.id AND o.status = 'approved')
                   AND    (NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = smv.id)
                           OR EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = smv.id AND k.applied_seq IS DISTINCT FROM smv.applied_seq))
                   AND    NOT EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = smv.id AND k.applied_seq IS NOT DISTINCT FROM smv.applied_seq)
                   AND    public.gm_movement_applied_after(smv.id, b.smid)
                   AND    NOT EXISTS (SELECT 1 FROM h WHERE public.gm_movement_applied_after(h.mid, smv.id))   -- R1-B1: a holder applied after the standalone swap is the latest, so the swap does not win
                   AND    NOT EXISTS (
                   SELECT 1 FROM public.guard_movement_reports x
                   CROSS JOIN LATERAL (SELECT COALESCE((SELECT au.new_row->>'movement_type' FROM public.guard_movement_audit au   -- R19-B1: the type the entry was APPLIED as (its latest apply row, applied_seq order), the current type only when no apply row exists
                          WHERE au.movement_id = x.id
                          AND   ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                                 OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))
                          ORDER BY (au.new_row->>'applied_seq')::bigint DESC NULLS LAST, au.changed_at DESC, (CASE au.new_row->>'movement_type' WHEN 'assignment_order' THEN 'on_duty' WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE au.new_row->>'movement_type' END = (SELECT e.status FROM public.employees e WHERE e.id = x.guard_id)) DESC NULLS LAST, au.id LIMIT 1), x.movement_type) AS mt) t
                   WHERE  x.guard_id = b.gid AND x.applied_to_status AND x.review_status NOT IN ('cancelled', 'withdrawn') AND x.duplicate_of IS NULL
                   AND    x.id IS DISTINCT FROM b.smid
                   AND    NOT (t.mt = 'swap_day_off' AND x.effective_date < public.licence_posting_today())                                -- v2.2a: an ENDED standalone day-off entry owns nothing, so it switches nothing off (#3115 R3-B1)
                   AND    NOT (t.mt = 'consecutive_day_off' AND x.effective_date + 1 < public.licence_posting_today())
                   AND    x.id <> smv.id
                   AND    NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id AND o.status = 'approved')
                   AND    (NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id)
                           OR EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS DISTINCT FROM x.applied_seq))
                   AND    NOT EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS NOT DISTINCT FROM x.applied_seq)                                                                   -- R2-B1: the same D4 switch-off the holders get: a later live standalone entry (a return to duty) ends the swap
                   AND    public.gm_movement_applied_after(x.id, smv.id)))
           THEN 'swap_day_off'
           -- W2 (#3304): a status no request can write (sick, discipline, AWOL, pool, loan ...): a LATER writer owns it, so the undo keeps it. Never falls to the request holders below.
           WHEN b.est NOT IN ('swap_day_off', 'consecutive_day_off', 'on_vacation_leave') THEN
             CASE WHEN (SELECT a.new_status FROM public.employees_status_audit a WHERE a.employee_id = b.gid ORDER BY a.id DESC LIMIT 1) = b.est                                   -- a recorded write set it
                       AND CASE b.smtype WHEN 'assignment_order' THEN 'on_duty' WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE b.smtype END IS DISTINCT FROM b.est                     -- not the undone request's own write (limit i)
                       AND (b.est NOT IN ('borrowed', 'issued_assignment_order') OR b.stype IS DISTINCT FROM 'transfer' OR public.gm_transfer_undo_keeps_store(b.gid, b.sid))    -- a duty status on a transfer undo needs store evidence
                  THEN b.est END
           -- W3 (#3291): a LATER Movements-page entry of the same leave status, in effect today and the latest: nothing newer ended it (no later holder, no later live standalone entry)
           WHEN EXISTS (
                   SELECT 1 FROM sx x
                   WHERE  x.mtype = b.est
                   AND    CASE b.est WHEN 'swap_day_off' THEN x.eff <= public.licence_posting_today() AND x.eff > public.licence_posting_today() - 1
                                     WHEN 'consecutive_day_off' THEN x.eff <= public.licence_posting_today() AND x.eff + 1 >= public.licence_posting_today()
                                     ELSE true END                                                                                                                                  -- a vacation entry is open-ended: nothing returns the guard by itself (E2)
                   AND    public.gm_movement_applied_after(x.id, b.smid)
                   AND    NOT EXISTS (SELECT 1 FROM h WHERE public.gm_movement_applied_after(h.mid, x.id))
                   AND    NOT EXISTS (SELECT 1 FROM sx y WHERE y.id <> x.id AND public.gm_movement_applied_after(y.id, x.id)))
           THEN b.est
           ELSE (SELECT h.st FROM h WHERE NOT EXISTS (SELECT 1 FROM h h2 WHERE h2.mid <> h.mid AND public.gm_movement_applied_after(h2.mid, h.mid)) LIMIT 1)
         END
  FROM   b;
$function$;

REVOKE ALL ON FUNCTION public.gm_dayoff_restore_target(uuid, uuid, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_dayoff_restore_target(uuid, uuid, uuid, boolean) TO authenticated, service_role;
COMMENT ON FUNCTION public.gm_dayoff_restore_target(uuid, uuid, uuid, boolean) IS 'Where the undo of a vacation, swap, consecutive day-off or transfer sends a guard who is not on duty (#2795, #2964, #3115, #3116, #3124, #3291, #3304): a standalone swap applied after an undone swap / consecutive day-off keeps swap_day_off (#3115); a status no request can write (sick, discipline, AWOL, pool, loan ...) that a later recorded write set is kept (W2); a later Movements-page entry of the same leave status, in effect today and the latest, is kept (W3); else the status of the LATEST still-holding other request of the guard (approved, its movement live and applied; vacation / consecutive covers today, swap runs today by its movement, a transfer always and then duty = NULL), a holder being switched off by a Movements-page entry applied after it. NULL = nothing newer holds the guard: the undo goes on duty. A transfer must name its own home store with the flag on. SECURITY INVOKER, STABLE: read by gm_revert_request_restoring_guard and licence_grant_reversal_request.';

CREATE OR REPLACE FUNCTION public.gm_transfer_undo_keeps_store(p_guard_id uuid, p_request_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM   public.guard_requests s
    JOIN   public.guard_requests n ON n.subject_guard_id = s.subject_guard_id AND n.id <> s.id AND n.request_type = 'transfer' AND n.status = 'approved'
    JOIN   public.guard_movement_reports nm ON nm.id = n.materialized_movement_id
    WHERE  s.id = p_request_id AND s.subject_guard_id = p_guard_id AND s.request_type = 'transfer'
    AND    nm.guard_id = p_guard_id AND nm.applied_to_status AND nm.review_status NOT IN ('cancelled', 'withdrawn')
    AND    nm.id IS DISTINCT FROM s.materialized_movement_id
    AND    public.gm_movement_applied_after(nm.id, s.materialized_movement_id)
  ) OR EXISTS (
    -- #3291: a later standalone Movements-page Assignment Order set the guard's store after this transfer (an unreturned loan is NOT counted: its return store would stay at this transfer's destination, limit k)
    SELECT 1
    FROM   public.guard_requests s
    JOIN   public.guard_movement_reports x ON x.guard_id = s.subject_guard_id
    WHERE  s.id = p_request_id AND s.subject_guard_id = p_guard_id AND s.request_type = 'transfer'
    AND    x.applied_to_status AND x.review_status NOT IN ('cancelled', 'withdrawn') AND x.duplicate_of IS NULL
    AND    x.id IS DISTINCT FROM s.materialized_movement_id
    AND    COALESCE((SELECT au.new_row->>'movement_type' FROM public.guard_movement_audit au                                  -- R1-B3: the entry's type at its apply event (a report retyped later, with no re-apply, set no store);
                     WHERE  au.movement_id = x.id                                                                       --        the CURRENT type only when no apply audit row exists (a row older than the audit)
                     AND    ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                             OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))
                     ORDER  BY (au.new_row->>'applied_seq')::bigint DESC NULLS LAST, au.changed_at DESC, (CASE au.new_row->>'movement_type' WHEN 'assignment_order' THEN 'on_duty' WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE au.new_row->>'movement_type' END = (SELECT e.status FROM public.employees e WHERE e.id = x.guard_id)) DESC NULLS LAST, au.id LIMIT 1), x.movement_type) = 'assignment_order'
    AND    NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id AND o.status = 'approved')
    AND    (NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id)
        OR EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS DISTINCT FROM x.applied_seq))
    AND    NOT EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS NOT DISTINCT FROM x.applied_seq)
    AND    public.gm_movement_applied_after(x.id, s.materialized_movement_id));
$function$;

REVOKE ALL ON FUNCTION public.gm_transfer_undo_keeps_store(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_transfer_undo_keeps_store(uuid, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION public.gm_transfer_undo_keeps_store(uuid, uuid) IS 'True when the request is a transfer of the guard and a later placement superseded it (#3116, #3291): another transfer of the guard is approved, its movement live and applied after this one, or a later standalone Movements-page Assignment Order was applied after it; the undo then keeps the guard store (a loan not yet returned does not count: its return store stays the transfer destination). SECURITY INVOKER, STABLE.';


CREATE OR REPLACE FUNCTION public.gm_leave_holder_status(p_guard_id uuid, p_exclude_movement uuid)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH h AS (
    -- a request that still holds the guard (gm_dayoff_restore_target's h, same text): approved, its movement live and applied (not the excluded one), covering today, and not switched off by a LATER standalone
    -- Movements-page entry (D4; the excluded movement is the one being reverted, it switches nothing off)
    SELECT nm.id AS mid,
           CASE n.request_type WHEN 'vacation_leave' THEN 'on_vacation_leave' WHEN 'consecutive_day_off' THEN 'consecutive_day_off' WHEN 'swap_day_off' THEN 'swap_day_off' END AS st
    FROM   public.guard_requests n
    JOIN   public.guard_movement_reports nm ON nm.id = n.materialized_movement_id
    WHERE  n.subject_guard_id = p_guard_id AND n.status = 'approved'
    AND    nm.id IS DISTINCT FROM p_exclude_movement AND nm.guard_id = p_guard_id AND nm.applied_to_status AND nm.review_status NOT IN ('cancelled', 'withdrawn')
    AND    CASE n.request_type
             WHEN 'vacation_leave'       THEN n.start_date <= public.licence_posting_today() AND n.end_date >= public.licence_posting_today()
             WHEN 'consecutive_day_off'  THEN n.start_date <= public.licence_posting_today() AND n.start_date + 1 >= public.licence_posting_today()
             WHEN 'swap_day_off'         THEN nm.effective_date <= public.licence_posting_today() AND nm.effective_date > public.licence_posting_today() - 1
             WHEN 'transfer'             THEN true
             ELSE false END
    AND    NOT EXISTS (
                   SELECT 1 FROM public.guard_movement_reports x
                   CROSS  JOIN LATERAL (SELECT COALESCE((SELECT au.new_row->>'movement_type' FROM public.guard_movement_audit au                    -- R4-B3: the type the entry was APPLIED as (as sx below), the current type only when no apply row exists
                                                           WHERE  au.movement_id = x.id
                                                           AND    ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                                                                   OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))
                                                           ORDER  BY (au.new_row->>'applied_seq')::bigint DESC NULLS LAST, au.changed_at DESC, (CASE au.new_row->>'movement_type' WHEN 'assignment_order' THEN 'on_duty' WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE au.new_row->>'movement_type' END = (SELECT e.status FROM public.employees e WHERE e.id = x.guard_id)) DESC NULLS LAST, au.id LIMIT 1), x.movement_type) AS mt) t
                   WHERE  x.guard_id = p_guard_id AND x.applied_to_status AND x.review_status NOT IN ('cancelled', 'withdrawn') AND x.duplicate_of IS NULL
                   AND    x.id IS DISTINCT FROM p_exclude_movement
                   AND    NOT (t.mt = 'swap_day_off' AND x.effective_date < public.licence_posting_today())                                           -- v2.2a: an ENDED standalone day-off entry owns nothing, so it switches nothing off (#3115 R3-B1)
                   AND    NOT (t.mt = 'consecutive_day_off' AND x.effective_date + 1 < public.licence_posting_today())
                   AND    NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id AND o.status = 'approved')
                   AND    (NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id)
                           OR EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS DISTINCT FROM x.applied_seq))
                   AND    NOT EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS NOT DISTINCT FROM x.applied_seq)
                   AND    public.gm_movement_applied_after(x.id, nm.id))
  ), sx AS (
    -- the guard's live standalone entries (gm_dayoff_restore_target's sx): Movements-page entries no approved request holds and no request-made movement still carries, an ENDED standalone day-off entry skipped.
    -- R3-B2: an entry is judged by the type it was APPLIED as (its latest apply row in guard_movement_audit, as gm_transfer_undo_keeps_store does), the current type only when no apply row exists: a report retyped
    -- afterwards (gm_edit_movement, no re-apply) still holds what it applied. ap = when it was applied (its latest apply row, else reviewed_at, else created_at), read by R3-B3 below. R15-B2: "latest" = the highest applied_seq (write order: changed_at is a transaction's START, so a re-apply by a transaction that began earlier sorts below the first apply), changed_at only for rows applied before the seq existed.
    SELECT x.id, COALESCE(a.amt, x.movement_type) AS mtype, x.effective_date AS eff, COALESCE(a.aat, x.reviewed_at, x.created_at) AS ap, a.asq
    FROM   public.guard_movement_reports x
    CROSS  JOIN LATERAL (
             SELECT (SELECT au.new_row->>'movement_type' FROM public.guard_movement_audit au
                      WHERE au.movement_id = x.id
                      AND   ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                             OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))
                      ORDER BY (au.new_row->>'applied_seq')::bigint DESC NULLS LAST, au.changed_at DESC, (CASE au.new_row->>'movement_type' WHEN 'assignment_order' THEN 'on_duty' WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE au.new_row->>'movement_type' END = (SELECT e.status FROM public.employees e WHERE e.id = x.guard_id)) DESC NULLS LAST, au.id LIMIT 1) AS amt,
                    (SELECT au.changed_at FROM public.guard_movement_audit au
                      WHERE au.movement_id = x.id
                      AND   ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                             OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))
                      ORDER BY (au.new_row->>'applied_seq')::bigint DESC NULLS LAST, au.changed_at DESC, (CASE au.new_row->>'movement_type' WHEN 'assignment_order' THEN 'on_duty' WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE au.new_row->>'movement_type' END = (SELECT e.status FROM public.employees e WHERE e.id = x.guard_id)) DESC NULLS LAST, au.id LIMIT 1) AS aat,
                    (SELECT au.status_seq FROM public.guard_movement_audit au                                                                           -- R14-B2: the guard's write position at that apply (NULL = applied before the stamps existed)
                      WHERE au.movement_id = x.id
                      AND   ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                             OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))
                      ORDER BY (au.new_row->>'applied_seq')::bigint DESC NULLS LAST, au.changed_at DESC, (CASE au.new_row->>'movement_type' WHEN 'assignment_order' THEN 'on_duty' WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE au.new_row->>'movement_type' END = (SELECT e.status FROM public.employees e WHERE e.id = x.guard_id)) DESC NULLS LAST, au.id LIMIT 1) AS asq) a
    WHERE  x.guard_id = p_guard_id
    AND    x.applied_to_status AND x.review_status NOT IN ('cancelled', 'withdrawn') AND x.duplicate_of IS NULL
    AND    x.id IS DISTINCT FROM p_exclude_movement
    AND    NOT (COALESCE(a.amt, x.movement_type) = 'swap_day_off' AND x.effective_date < public.licence_posting_today())
    AND    NOT (COALESCE(a.amt, x.movement_type) = 'consecutive_day_off' AND x.effective_date + 1 < public.licence_posting_today())
    AND    NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id AND o.status = 'approved')
    AND    (NOT EXISTS (SELECT 1 FROM public.guard_requests o WHERE o.materialized_movement_id = x.id)
        OR EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS DISTINCT FROM x.applied_seq))
    AND    NOT EXISTS (SELECT 1 FROM public.guard_request_materialized_movements k WHERE k.movement_id = x.id AND k.applied_seq IS NOT DISTINCT FROM x.applied_seq)
  )
  SELECT COALESCE(
             -- (1) the status of the LATEST still-holding request holder, whatever its type (R3-B1: an ended swap snapshot over a vacation request that still covers today restores the vacation)
             (SELECT h.st FROM h WHERE h.st IS NOT NULL AND NOT EXISTS (SELECT 1 FROM h h2 WHERE h2.mid <> h.mid AND public.gm_movement_applied_after(h2.mid, h.mid)) LIMIT 1),
             -- (2) the status of the LATEST live standalone leave entry, whatever its type, when it is in effect today: no holder and no other live standalone entry applied after it (W3's rule). R4-B2: its OWN status, not the
             --     snapshot's (an ended swap snapshot over an open vacation entry restores the vacation, the standalone twin of R3-B1)
             (SELECT x.mtype
                FROM sx x
               WHERE x.mtype IN ('on_vacation_leave', 'swap_day_off', 'consecutive_day_off')
               AND   CASE x.mtype WHEN 'swap_day_off' THEN x.eff <= public.licence_posting_today() AND x.eff > public.licence_posting_today() - 1
                                  WHEN 'consecutive_day_off' THEN x.eff <= public.licence_posting_today() AND x.eff + 1 >= public.licence_posting_today()
                                  ELSE true END                                                                                                  -- a vacation entry is open-ended: nothing returns the guard by itself (E2)
               AND   NOT EXISTS (SELECT 1 FROM h WHERE public.gm_movement_applied_after(h.mid, x.id))
               AND   NOT EXISTS (SELECT 1 FROM sx y WHERE y.id <> x.id AND public.gm_movement_applied_after(y.id, x.id))
               AND   NOT EXISTS (SELECT 1 FROM public.employees_status_audit sa                                                                    -- R3-B3: a recorded return to duty after the entry was applied ends it (R14-B2: by the guard's write order, sa.id after the apply's status_seq; the time stands for an entry applied before the stamps). R4-B1 / R4-F1: only a write NO movement made
                                  WHERE sa.employee_id = p_guard_id AND sa.new_status = 'on_duty' AND CASE WHEN x.asq IS NOT NULL THEN sa.id > x.asq ELSE sa.changed_at > x.ap END                          -- (a roster import has no movement): a movement's status write shares its changed_at, the transaction time, with that
                                  AND   NOT EXISTS (SELECT 1 FROM public.guard_movement_audit mau                                                  -- movement's APPLY audit row (the pairing the stats readers use), whether the movement is the one being reverted, was cancelled
                                                     WHERE mau.changed_at = sa.changed_at AND COALESCE(mau.new_row, mau.old_row)->>'guard_id' = p_guard_id::text  -- earlier or deleted: its apply-time write is no return to duty. R5-B1: only the APPLY row counts, not the DELETE row
                                                     AND   ((mau.op = 'insert' AND mau.new_row->>'applied_to_status' = 'true')                                       -- a request undo logs for the movement it deletes: its on_duty write is a real return to duty (E1)
                                                            OR (mau.op = 'update' AND mau.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND mau.new_row->>'applied_to_status' = 'true'))))
               LIMIT 1)
  );
$function$;

REVOKE ALL ON FUNCTION public.gm_leave_holder_status(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_leave_holder_status(uuid, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION public.gm_leave_holder_status(uuid, uuid) IS 'R13 (#3291): the status of the leave that holds the guard TODAY (arms (1) and (2) of the former gm_leave_still_held, moved here verbatim): the status of the latest still-approved request with a live applied movement covering today, whatever its type (not switched off by a later standalone Movements-page entry, D4), else the status of the latest live standalone leave entry, as it was applied, in effect today with no recorded return to duty after it (R3-B3 / R4-B1 / R5-B1; R14-B2: judged by the guard''s write order, the apply time only for an entry applied before the stamps existed); NULL = nothing holds the guard. The movement named is excluded. SECURITY INVOKER, STABLE.';

CREATE OR REPLACE FUNCTION public.gm_movement_leave_verdict(p_movement_id uuid, OUT leave_source text, OUT status_seq bigint)
 RETURNS record
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- the movement's latest stamped APPLY event (numeric applied_seq order, N7): the verdict recorded when it was applied over its prior leave, and the guard's write position then
  SELECT au.leave_source, au.status_seq
  FROM   public.guard_movement_audit au
  WHERE  au.movement_id = p_movement_id AND au.status_seq IS NOT NULL
  AND    ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
          OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))
  ORDER  BY (au.new_row->>'applied_seq')::bigint DESC NULLS LAST, au.id DESC
  LIMIT  1;
$function$;

REVOKE ALL ON FUNCTION public.gm_movement_leave_verdict(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_movement_leave_verdict(uuid) TO authenticated, service_role;
COMMENT ON FUNCTION public.gm_movement_leave_verdict(uuid) IS 'R13 (#3291): the verdict (leave_source backed / unbacked / NULL) and the guard write position (status_seq) recorded on the movement''s latest stamped APPLY event; NULL when the movement has none (applied before the stamps existed). SECURITY INVOKER, STABLE.';

CREATE OR REPLACE FUNCTION public.gm_movement_event_stamp(p_op text, p_old jsonb, p_new jsonb, OUT o_status_seq bigint, OUT o_leave_source text)
 RETURNS record
 LANGUAGE plpgsql
 VOLATILE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_guard  uuid;
  v_mid    uuid;
  v_leave  text;
  v_wid    bigint;
  v_b      bigint;
  v_cut    bigint;
  v_found  boolean;
  v_note   text;
BEGIN
  o_status_seq := NULL;
  o_leave_source := NULL;
  -- only an APPLY event is stamped: exactly the readers' definition (an insert already applied, or an update that turns applied_to_status on)
  IF NOT ((p_op = 'insert' AND p_new->>'applied_to_status' = 'true')
          OR (p_op = 'update' AND p_old->>'applied_to_status' IS DISTINCT FROM 'true' AND p_new->>'applied_to_status' = 'true')) THEN
    RETURN;
  END IF;
  v_guard := (p_new->>'guard_id')::uuid;
  v_mid   := (p_new->>'id')::uuid;
  -- the guard's write position: every apply path holds the guard's employees row lock when it writes the movement, so this reads every committed status write of the guard and no concurrent one exists
  SELECT COALESCE(max(s.id), 0) INTO o_status_seq FROM public.employees_status_audit s WHERE s.employee_id = v_guard;
  v_leave := p_new->>'prior_status';
  IF v_guard IS NULL OR v_leave IS NULL OR v_leave NOT IN ('on_vacation_leave', 'swap_day_off', 'consecutive_day_off') THEN
    RETURN;
  END IF;
  -- 1. W: the write that began the current stint of the leave (the highest status-audit row of the guard that wrote it, at or below this event's position); B: the guard's write just before it (0 when none)
  SELECT s.id INTO v_wid FROM public.employees_status_audit s
   WHERE s.employee_id = v_guard AND s.new_status = v_leave AND s.id <= o_status_seq ORDER BY s.id DESC LIMIT 1;
  v_b := CASE WHEN v_wid IS NULL THEN 0
              ELSE (SELECT COALESCE(max(s.id), 0) FROM public.employees_status_audit s WHERE s.employee_id = v_guard AND s.id < v_wid) END;
  -- 2. backed: another stamped APPLY event of the guard, applied as THIS leave type (a swap never backs a vacation), at or after the write before the stint began
  IF EXISTS (SELECT 1 FROM public.guard_movement_audit x
              WHERE COALESCE(x.new_row, x.old_row)->>'guard_id' = v_guard::text
              AND   x.movement_id IS DISTINCT FROM v_mid AND x.status_seq IS NOT NULL AND x.status_seq >= v_b
              AND   x.new_row->>'movement_type' = v_leave
              AND   ((x.op = 'insert' AND x.new_row->>'applied_to_status' = 'true')
                     OR (x.op = 'update' AND x.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND x.new_row->>'applied_to_status' = 'true'))
              -- R14-B1: an APPLY event its movement no longer stands behind (cancelled / withdrawn / un-applied / re-applied / deleted) backs nothing; a revert that came after THIS event's filing is not in the table yet.
              -- R16-B2: judged by the movement's CURRENT row, not by an old revert row: it backs while it is live with the application this event made (a cancelled entry revived as the same application keeps its applied_seq and writes no new apply event)
              AND   EXISTS (SELECT 1 FROM public.guard_movement_reports m
                             WHERE m.id = x.movement_id AND m.applied_to_status AND m.review_status NOT IN ('cancelled', 'withdrawn')
                             AND   m.applied_seq IS NOT DISTINCT FROM (x.new_row->>'applied_seq')::bigint)) THEN
    o_leave_source := 'backed';
    RETURN;
  END IF;
  -- 3. backed: a request or entry holds THIS leave today
  IF public.gm_leave_holder_status(v_guard, v_mid) IS NOT DISTINCT FROM v_leave THEN
    o_leave_source := 'backed';
    RETURN;
  END IF;
  -- 4. the note an undo wrote when it put the guard back on this stint's leave (its own decision; NULL = undecided)
  IF v_wid IS NOT NULL THEN
    SELECT true, n.source INTO v_found, v_note FROM public.gm_leave_restore_note n WHERE n.status_audit_id = v_wid;
    IF COALESCE(v_found, false) THEN
      o_leave_source := v_note;
      RETURN;
    END IF;
  END IF;
  -- 5. legacy: the stint began before the stamps existed (or has no write on file) and an unstamped APPLY event of this leave type lies in the guard's past: its order is unknown, so no verdict
  SELECT COALESCE(c.status_audit_id, 9223372036854775807) INTO v_cut FROM public.gm_leave_source_cutover c WHERE c.singleton;
  v_cut := COALESCE(v_cut, 9223372036854775807);
  IF (v_wid IS NULL OR v_wid <= v_cut)
     AND EXISTS (SELECT 1 FROM public.guard_movement_audit x
                  WHERE COALESCE(x.new_row, x.old_row)->>'guard_id' = v_guard::text
                  AND   x.movement_id IS DISTINCT FROM v_mid AND x.status_seq IS NULL
                  AND   x.new_row->>'movement_type' = v_leave
                  AND   ((x.op = 'insert' AND x.new_row->>'applied_to_status' = 'true')
                         OR (x.op = 'update' AND x.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND x.new_row->>'applied_to_status' = 'true'))) THEN
    RETURN;
  END IF;
  -- 6. a roster / HR / hand write that no movement made and no undo restored
  o_leave_source := 'unbacked';
END
$function$;

REVOKE ALL ON FUNCTION public.gm_movement_event_stamp(text, jsonb, jsonb) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.gm_movement_event_stamp(text, jsonb, jsonb) IS 'R13 (#3291): the two stamps of a guard_movement_audit row: for an APPLY event (an insert already applied, or an update that turns applied_to_status on) the guard''s write position (max employees_status_audit.id, 0 when none) and, when prior_status is a vacation / swap / consecutive day-off, the apply verdict (backed: another movement of that leave type was applied inside the stint and not since reverted (R14-B1), or a request or entry holds it, or an undo noted it backed; unbacked: a roster / HR / hand write nothing backed; NULL: undecided or legacy); two NULLs for any other event. Called only by snapshot_guard_movement(), which runs as the owner under the guard row lock the apply paths hold. SECURITY INVOKER, VOLATILE, not callable by a session role.';

CREATE OR REPLACE FUNCTION public.gm_leave_restore_decision(p_guard_id uuid, p_status text, p_exclude_movement uuid, OUT status text, OUT source text)
 RETURNS record
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH a AS (
    -- v3.1 arm (3): A = the reverted movement's latest stamped APPLY event over THIS leave (numeric applied_seq order); its verdict was recorded when the movement was applied, in the guard's write order
    SELECT au.leave_source AS src, au.status_seq AS sseq
    FROM   public.guard_movement_audit au
    WHERE  p_exclude_movement IS NOT NULL AND au.movement_id = p_exclude_movement AND au.status_seq IS NOT NULL
    AND    ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
            OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))
    AND    au.new_row->>'prior_status' = p_status
    ORDER  BY (au.new_row->>'applied_seq')::bigint DESC NULLS LAST, au.id DESC
    LIMIT  1
  ), hold AS (
    -- (1)/(2): a request or a live standalone entry still holds a leave today (gm_leave_holder_status)
    SELECT public.gm_leave_holder_status(p_guard_id, p_exclude_movement) AS st
  ), anc AS (
    -- E3 (owner 2026-12-09), read by arm (3): when the movement being reverted was applied (its latest apply row in guard_movement_audit, else its reviewed_at / created_at, else NOW when no movement is named or it has no row)
    SELECT COALESCE(
             (SELECT au.changed_at FROM public.guard_movement_audit au
               WHERE au.movement_id = p_exclude_movement
               AND   ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                      OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))
               ORDER BY (au.new_row->>'applied_seq')::bigint DESC NULLS LAST, au.changed_at DESC, au.id DESC LIMIT 1),
             (SELECT COALESCE(e.reviewed_at, e.created_at) FROM public.guard_movement_reports e WHERE e.id = p_exclude_movement),
             now()) AS at
  ), sw AS (
    -- R10-B2: the reverted movement's own status write (the guard's employees_status_audit row sharing its apply time, the pairing used above; the latest when several do). Arm (3) compares in the guard's WRITE order
    -- (employees_status_audit.id: the trigger draws it under the guard row lock), since changed_at is a transaction's START: one that began earlier can write later. NULL when no write shares it: the time comparison stands
    SELECT max(s.id) AS id FROM public.employees_status_audit s WHERE s.employee_id = p_guard_id AND s.changed_at = (SELECT anc.at FROM anc)
  ), per AS (
    -- R10-B1 / R11-B1 / R12-B1: the start of the leave period the snapshot captured: the guard's latest status write before the reverted movement's write (by id; at or before its apply time when sw is NULL), of ANY status, that NO
    -- movement made: no guard_movement_audit row of this guard, of ANY op, shares its changed_at (a roster import has no movement; a request undo logs the movement it deletes, so its write is none either, E1 / R5-B1). An earlier
    -- revert restoring a leave writes it back with the movement's own update / delete audit row beside it, so it is NOT a boundary (R11-B1: the restore comes long after the leave began). No row = the whole history, as before
    SELECT s.id, s.changed_at AS at FROM public.employees_status_audit s
    WHERE  s.employee_id = p_guard_id
    AND    CASE WHEN (SELECT sw.id FROM sw) IS NOT NULL THEN s.id < (SELECT sw.id FROM sw) ELSE s.changed_at <= (SELECT anc.at FROM anc) END
    AND    NOT EXISTS (SELECT 1 FROM public.guard_movement_audit mau
                        WHERE mau.changed_at = s.changed_at AND COALESCE(mau.new_row, mau.old_row)->>'guard_id' = p_guard_id::text)
    ORDER  BY s.id DESC LIMIT 1
  )
  , m AS (
    SELECT CASE WHEN p_status IS NULL OR p_status NOT IN ('on_vacation_leave', 'swap_day_off', 'consecutive_day_off') THEN 'plain'   -- not a leave a request or an entry holds: nothing to decide, the snapshot stands
                WHEN (SELECT hold.st FROM hold) IS NOT NULL THEN 'holder'
                WHEN (SELECT a.src FROM a) = 'backed' THEN 'backed'       -- the leave was backed when the movement was applied and nothing holds it now: on duty
                WHEN (SELECT a.src FROM a) = 'unbacked' THEN 'unbacked'
                ELSE 'legacy' END AS mode                                 -- no stamped A, an undecided verdict, or no movement named: the text of before the stamps
  )
  , rt AS (
    -- a return to duty after A, in the guard's write order (employees_status_audit.id above A's position) that is NOT an apply's own write (N2): a stamped APPLY event of the guard shares its time, sits right after it
    -- in the guard's write order (its position is the row just before) and sets on_duty by its type (an Assignment Order); the roster's on-duty write and a cron catch-up's return never match (F6: by structure, not by time)
    SELECT CASE WHEN (SELECT m.mode FROM m) = 'unbacked' THEN EXISTS (
             SELECT 1 FROM public.employees_status_audit sa
              WHERE sa.employee_id = p_guard_id AND sa.new_status = 'on_duty' AND sa.id > (SELECT a.sseq FROM a)
              AND   NOT EXISTS (SELECT 1 FROM public.guard_movement_audit e
                                 WHERE COALESCE(e.new_row, e.old_row)->>'guard_id' = p_guard_id::text AND e.status_seq IS NOT NULL
                                 AND   ((e.op = 'insert' AND e.new_row->>'applied_to_status' = 'true')
            OR (e.op = 'update' AND e.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND e.new_row->>'applied_to_status' = 'true'))
                                 AND   e.changed_at = sa.changed_at
                                 AND   e.status_seq = (SELECT COALESCE(max(pv.id), 0) FROM public.employees_status_audit pv WHERE pv.employee_id = p_guard_id AND pv.id < sa.id)
                                 AND   sa.new_status = CASE e.new_row->>'movement_type' WHEN 'assignment_order' THEN 'on_duty' WHEN 'on_duty_borrowed' THEN 'borrowed' WHEN 'request_back_to_duty' THEN NULL ELSE e.new_row->>'movement_type' END))
           END AS back
  )
  SELECT CASE m.mode
           WHEN 'plain'    THEN p_status
           WHEN 'holder'   THEN (SELECT hold.st FROM hold)
           WHEN 'backed'   THEN NULL
           WHEN 'unbacked' THEN CASE WHEN (SELECT rt.back FROM rt) THEN NULL ELSE p_status END
           ELSE
             -- (3) E3 (owner 2026-12-09): a leave that NOTHING ever backed (a status the roster import wrote: no request-made movement and no Movements-page entry of any leave type, live, cancelled, withdrawn or deleted,
             --     in guard_movement_audit with an apply row at or before the one being reverted was applied, R10-B1 / R11-B1 / R12-B1 / R12-B2: only inside the leave period the snapshot captured, since the guard's latest status write no
             --     movement made (of any status) before the reverted movement's own write, the whole history when none; a backer is inside it when the guard's own status write sharing its time is after that boundary write in the
             --     guard's write order (employees_status_audit.id; changed_at is a transaction's START, so a roster transaction that began before a swap can write after it), by time only when the backer wrote no status) is trusted: the snapshot stands, unless a return to duty was recorded after that (an on-duty write no movement made, the same R3-B3 / R4-B1 / R5-B1 pairing as
             --     arm (2); R10-B2: written after the reverted movement's status write in the guard's write order, after its apply time when it wrote none). A leave that WAS backed and has since ended or been undone reaches here with a backer and yields NULL (on duty), as before.
             (SELECT p_status
                WHERE NOT EXISTS (SELECT 1 FROM public.guard_movement_audit bau
                                   WHERE COALESCE(bau.new_row, bau.old_row)->>'guard_id' = p_guard_id::text AND bau.movement_id IS DISTINCT FROM p_exclude_movement
                                   AND   bau.changed_at <= (SELECT anc.at FROM anc)
                                   AND   CASE WHEN NOT EXISTS (SELECT 1 FROM per) THEN true
                                              WHEN EXISTS (SELECT 1 FROM public.employees_status_audit bs WHERE bs.employee_id = p_guard_id AND bs.changed_at = bau.changed_at)
                                              THEN (SELECT max(bs.id) FROM public.employees_status_audit bs WHERE bs.employee_id = p_guard_id AND bs.changed_at = bau.changed_at) > (SELECT per.id FROM per)
                                              ELSE bau.changed_at >= (SELECT per.at FROM per) END
                                   AND   bau.new_row->>'movement_type' IN ('on_vacation_leave', 'swap_day_off', 'consecutive_day_off')
                                   AND   ((bau.op = 'insert' AND bau.new_row->>'applied_to_status' = 'true')
                                          OR (bau.op = 'update' AND bau.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND bau.new_row->>'applied_to_status' = 'true')))
                AND   NOT EXISTS (SELECT 1 FROM public.employees_status_audit sa
                                   WHERE sa.employee_id = p_guard_id AND sa.new_status = 'on_duty'
                                   AND   CASE WHEN (SELECT sw.id FROM sw) IS NOT NULL THEN sa.id > (SELECT sw.id FROM sw) ELSE sa.changed_at > (SELECT anc.at FROM anc) END
                                   AND   NOT EXISTS (SELECT 1 FROM public.guard_movement_audit mau
                                                      WHERE mau.changed_at = sa.changed_at AND COALESCE(mau.new_row, mau.old_row)->>'guard_id' = p_guard_id::text
                                                      AND   ((mau.op = 'insert' AND mau.new_row->>'applied_to_status' = 'true')
                                                             OR (mau.op = 'update' AND mau.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND mau.new_row->>'applied_to_status' = 'true')))))
           END AS status,
         CASE m.mode
           WHEN 'holder'   THEN 'backed'
           WHEN 'unbacked' THEN CASE WHEN (SELECT rt.back FROM rt) THEN NULL ELSE 'unbacked' END
         END AS source
  FROM   m;
$function$;

REVOKE ALL ON FUNCTION public.gm_leave_restore_decision(uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_leave_restore_decision(uuid, text, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION public.gm_leave_restore_decision(uuid, text, uuid) IS 'R13 (#3291): ONE decision for a revert that would put the guard back on a vacation / swap / consecutive day-off: (status to write, why). A holder today (a request or a live standalone entry, gm_leave_holder_status) wins: (holder, backed). Else the verdict recorded when the reverted movement was applied over that leave (guard_movement_audit.leave_source, the guard write order, no transaction-start time): backed = the leave was backed and nothing holds it now = (NULL, NULL) = on duty; unbacked = (leave, unbacked) unless a return to duty that is not an apply''s own write came after it, then (NULL, NULL). No stamped verdict (applied before this change, undecided, no movement named) = the E3 rule of before the stamps (source NULL). Any other status: (status, NULL). The caller writes the status and carries the source to gm_note_leave_restore. SECURITY INVOKER, STABLE.';

CREATE OR REPLACE FUNCTION public.gm_leave_still_held(p_guard_id uuid, p_status text, p_exclude_movement uuid)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT d.status FROM public.gm_leave_restore_decision(p_guard_id, p_status, p_exclude_movement) d;
$function$;

REVOKE ALL ON FUNCTION public.gm_leave_still_held(uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_leave_still_held(uuid, text, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION public.gm_leave_still_held(uuid, text, uuid) IS 'The status that still holds the guard today when a revert would put a leave back (#3291, R13): the status part of gm_leave_restore_decision (see its comment: a holder today, else the verdict recorded when the reverted movement was applied, else the E3 rule of before the stamps); NULL = nothing holds the guard (the caller writes on_duty); any other status comes back unchanged. The movement being reverted is excluded. Read by effectiveRestoreStatus; gm_commit_transition and bulk_undo_guard_movement_rows call gm_leave_restore_decision once under the guard row lock and keep its source for the note. SECURITY INVOKER, STABLE.';

-- R13: the audit trigger function, from the checked-in text (20260513000000; the live body is that text minus two comment lines, behaviour identical) plus the stamp calls: an APPLY event (an insert already applied, an update that turns
-- applied_to_status on) records the guard's write position and the apply verdict beside its row. Same SECURITY DEFINER / SET search_path / owner / ACL (restated below). The DELETE branch writes NULL stamps. Runs as the owner, so the
-- stamp reads employees_status_audit, the notes and the cutover without RLS (the build checks none of those tables is FORCE RLS).
CREATE OR REPLACE FUNCTION public.snapshot_guard_movement()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_old jsonb;
  v_new jsonb;
  v_keys text[];
  v_diff text[];
  v_key text;
  v_seq bigint;
  v_src text;
BEGIN
  IF (TG_OP = 'INSERT') THEN
    v_new := to_jsonb(NEW);
    SELECT st.o_status_seq, st.o_leave_source INTO v_seq, v_src FROM public.gm_movement_event_stamp('insert', NULL, v_new) st;
    INSERT INTO public.guard_movement_audit (movement_id, op, changed_by, new_row, status_seq, leave_source)
    VALUES (NEW.id, 'insert', auth.uid(), v_new, v_seq, v_src);
    RETURN NEW;

  ELSIF (TG_OP = 'UPDATE') THEN
    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);
    -- Compute changed keys: keys whose value differs between old and new.
    v_keys := ARRAY(SELECT jsonb_object_keys(v_new));
    v_diff := ARRAY[]::text[];
    FOREACH v_key IN ARRAY v_keys LOOP
      IF (v_old -> v_key) IS DISTINCT FROM (v_new -> v_key) THEN
        v_diff := v_diff || v_key;
      END IF;
    END LOOP;
    -- Skip writes where no column actually changed (e.g. touch-only).
    IF cardinality(v_diff) > 0 THEN
      SELECT st.o_status_seq, st.o_leave_source INTO v_seq, v_src FROM public.gm_movement_event_stamp('update', v_old, v_new) st;
      INSERT INTO public.guard_movement_audit
        (movement_id, op, changed_by, old_row, new_row, changed_fields, status_seq, leave_source)
      VALUES
        (NEW.id, 'update', auth.uid(), v_old, v_new, v_diff, v_seq, v_src);
    END IF;
    RETURN NEW;

  ELSIF (TG_OP = 'DELETE') THEN
    v_old := to_jsonb(OLD);
    INSERT INTO public.guard_movement_audit (movement_id, op, changed_by, old_row)
    VALUES (OLD.id, 'delete', auth.uid(), v_old);
    RETURN OLD;
  END IF;

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.snapshot_guard_movement() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.snapshot_guard_movement() TO service_role;

CREATE OR REPLACE FUNCTION public.gm_commit_transition(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_allowed_employee constant text[] := ARRAY['id', 'status', 'detachment_id', 'expected_status', 'expected_detachment_id',
                                         'unassign_if_store_closed', 'licence_override_reason', 'check_only'];
  v_allowed_audit constant text[] := ARRAY['from_status', 'to_status', 'actor_id', 'actor_role', 'reason'];
  v_id      uuid;
  v_from    text;
  v_emp     jsonb;
  v_linked  jsonb;
  v_audit   jsonb;
  v_laudit  jsonb;
  v_lid     uuid;
  v_chk     record;
  v_key     text;
  v_rows    integer;
  v_cur_status text;
  v_cur_det    uuid;
  v_link_result text := NULL;
  v_to         text;
  v_unassign   boolean := false;
  v_conf       jsonb;
  v_unassigned uuid := NULL;      -- the closed store the guard was unassigned from (flag honored)
  v_reverting  boolean := false;
  v_lreason    text;
  v_lstate     text;
  v_ldate      date;
  v_lres       text;
  v_lover      boolean := false;
  v_fstatus    text;
  v_fdet       uuid;
  v_mguard     uuid;
  v_mtype      text;
  v_mapplied   boolean;
  v_mprior     text;
  v_mpriordet  uuid;
  v_mdet       uuid;
  v_mborrow    uuid;
  v_preapplied boolean;
  v_prefound   boolean := false;
  v_prestatus  text;
  v_preprior   text;
  v_prepriordet uuid;
  v_check_only boolean := false;
  v_orig_status text := NULL;   -- #3291: the leave the revert patch named, when it was swapped (nothing holds that leave any more)
  v_won         text;           -- #3291: the status the decision answered (the winning holder's; NULL = nothing holds the guard, on_duty is written)
  v_wsrc        text;           -- R13: why (backed / unbacked / NULL = undecided), carried from the decision to the note after the write
  v_wnote       boolean := false;   -- R13: a leave decision was made (the note is written when the status written is a leave)
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'gm_commit_transition: payload must be a JSON object' USING ERRCODE = '22023';
  END IF;

  v_id     := (p->>'id')::uuid;
  v_from   := p->>'from';
  v_emp    := CASE WHEN jsonb_typeof(p->'employee') = 'object' THEN p->'employee' END;
  v_linked := CASE WHEN jsonb_typeof(p->'linked') = 'object' THEN p->'linked' END;
  v_audit  := p->'audit';
  v_laudit := v_linked->'audit';
  v_lid    := (v_linked->>'id')::uuid;

  IF v_id IS NULL OR v_from IS NULL OR jsonb_typeof(p->'update') IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_audit) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'gm_commit_transition: id, from, update and audit are required' USING ERRCODE = '22023';
  END IF;
  IF v_emp IS NOT NULL AND (v_emp->>'id') IS NULL THEN
    RAISE EXCEPTION 'gm_commit_transition: employee.id is required' USING ERRCODE = '22023';
  END IF;
  IF v_linked IS NOT NULL THEN
    IF v_lid IS NULL OR jsonb_typeof(v_linked->'update') IS DISTINCT FROM 'object'
       OR jsonb_typeof(v_laudit) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'gm_commit_transition: linked needs id, update and audit' USING ERRCODE = '22023';
    END IF;
    IF v_lid = v_id THEN
      RAISE EXCEPTION 'gm_commit_transition: linked movement cannot be the movement itself' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- Employee / audit key allowlists (the movement `update` allowlist lives in gm_apply_update), checked before any write.
  FOR v_chk IN
    SELECT * FROM (VALUES
      ('employee key', v_emp,    v_allowed_employee),
      ('audit key',    v_audit,  v_allowed_audit),
      ('audit key',    v_laudit, v_allowed_audit)
    ) AS t(what, obj, allowed) WHERE obj IS NOT NULL
  LOOP
    SELECT k INTO v_key FROM jsonb_object_keys(v_chk.obj) AS k WHERE k <> ALL (v_chk.allowed) LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'gm_commit_transition: % "%" is not allowed', v_chk.what, v_key USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- ---- R2-B1: check_only = lock the guard and compare its status, write nothing to the guard --------------------------------------
  -- For a transition that carries no employee patch (the queue's "close request, guard already on duty" cancel of an approved back-to-duty
  -- request) but whose caller decided on the guard's status. The employee object may then hold ONLY id + expected_status (anything else,
  -- or no expected_status, is refused here, before any write): step 0 takes the row lock and runs the compare, steps 0b / 0c and the
  -- step-2 employees UPDATE / licence ledger note are skipped. Junk in the flag is 22P02, also before any write.
  IF v_emp IS NOT NULL THEN
    v_check_only := COALESCE((v_emp->>'check_only')::boolean, false);
    IF v_check_only THEN
      SELECT k INTO v_key FROM jsonb_object_keys(v_emp) AS k WHERE k NOT IN ('id', 'expected_status', 'check_only') LIMIT 1;
      IF FOUND OR NOT (v_emp ? 'expected_status') THEN
        RAISE EXCEPTION 'gm_commit_transition: check_only takes only id and expected_status' USING ERRCODE = '22023';
      END IF;
      -- R7-B1: v_to is never set in this mode, so steps 1b / 1c and the applied-flag rule do not run; the flag is therefore legal on ONE edge only,
      -- the shortcut's approved_back_to_duty -> cancelled (the only edge the app sends). Any other edge could carry applied_to_status and commit as applied.
      IF v_from IS DISTINCT FROM 'approved_back_to_duty' OR p->'update'->>'review_status' IS DISTINCT FROM 'cancelled' THEN
        RAISE EXCEPTION 'gm_commit_transition: check_only is only for approved_back_to_duty -> cancelled' USING ERRCODE = '22023';
      END IF;
      -- R8-B1: the shortcut's cancel never carries a linked walk-back (that is only an assignment-order cancel); refuse one here, before any write,
      -- so the compare-only call cannot also reopen another guard's completed back-to-duty request through step 3.
      IF v_linked IS NOT NULL THEN
        RAISE EXCEPTION 'gm_commit_transition: check_only takes no linked walk-back' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;

  -- ---- R4-B2: a linked back-to-duty walk-back the caller may not write must fail the WHOLE call, before the parent is written --------
  -- "gmv: rbtd update needs deployment edit" filters a back-to-duty row out of an admin-tier caller's UPDATE when they lack the Deployment edit
  -- right; step 3 below reads that 0-row result as linked = 'not_found' and returns 'committed', leaving the parent order cancelled while the
  -- request still points at it. So: a linked row that exists as a back-to-duty request in the state step 3 would update, and a caller the policy
  -- will refuse -> raise 42501 here (nothing written, the transaction rolls back). A link that really does not exist stays 'not_found'.
  IF v_linked IS NOT NULL AND public.is_admin_tier() AND NOT public.can_edit_deployment_section()
     AND EXISTS (SELECT 1 FROM public.guard_movement_reports r
                  WHERE r.id = v_lid AND r.movement_type = 'request_back_to_duty' AND r.review_status = 'back_to_duty') THEN
    RAISE EXCEPTION 'gm_commit_transition: changing a back-to-duty request needs Deployment edit access' USING ERRCODE = '42501';
  END IF;
  -- ---- R11-B1: the refusal does not depend on the caller-supplied link --------------------------------------------------------------
  -- The app looks the link up before calling, and the editor links the completed request to the order (resulting_movement_id) only after filing it, so a caller can send
  -- linked = null, or a wrong id, while a request in the database already points at the order. For an admin-tier caller without Deployment edit the database decides:
  -- on a transition that undoes the order (target cancelled / pending / withdrawn: every reverting edge ends in one of them) or that carries a linked walk-back, a
  -- back_to_duty request pointing at this order that is not the supplied linked id (any, when none is supplied) raises 42501 (nothing written). Plain read, no lock.
  IF public.is_admin_tier() AND NOT public.can_edit_deployment_section()
     AND (v_linked IS NOT NULL OR p->'update'->>'review_status' IN ('cancelled', 'pending', 'withdrawn'))
     AND EXISTS (SELECT 1 FROM public.guard_movement_reports r
                  WHERE r.resulting_movement_id = v_id AND r.movement_type = 'request_back_to_duty' AND r.review_status = 'back_to_duty'
                    AND r.id IS DISTINCT FROM v_lid) THEN
    RAISE EXCEPTION 'gm_commit_transition: changing a back-to-duty request needs Deployment edit access' USING ERRCODE = '42501';
  END IF;

  -- ---- 0. the guard's row lock FIRST (employees -> movement -> linked), then the stale-guard compares ----------------------
  -- For EVERY payload with an employee patch (apply and revert), so a concurrent apply / return and a revert of the same movement
  -- lock in the same order. The compares run only for the keys PRESENT (a revert patch carries none); nothing is written yet.
  IF v_emp IS NOT NULL THEN
    SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det
      FROM public.employees e WHERE e.id = (v_emp->>'id')::uuid FOR UPDATE;
    IF NOT FOUND THEN
      -- Missing guard OR an RLS refusal (FOR UPDATE needs the caller's UPDATE policy): nothing was written.
      RAISE EXCEPTION 'gm_commit_transition: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
    IF (v_emp ? 'expected_status' AND v_cur_status IS DISTINCT FROM (v_emp->>'expected_status'))
       OR (v_emp ? 'expected_detachment_id' AND v_cur_det IS DISTINCT FROM (v_emp->>'expected_detachment_id')::uuid) THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'guard_status',
                                'current_status', v_cur_status, 'current_detachment_id', v_cur_det);   -- nothing was written
    END IF;

    -- check_only (R4-B1): the status compare above judged the guard the payload NAMES; bind that guard to the request under lock. Lock the
    -- movement now (employees -> movement, the same order as everywhere), and require it to be a back-to-duty request FOR THAT guard: the
    -- step-1 UPDATE matches only id + review_status, so a request whose guard a Deployment editor corrected after the app's read would
    -- otherwise be cancelled on the strength of the OLD guard's status. A mismatch (or a row the caller cannot lock) is the plain conflict,
    -- nothing written, the same answer as a lost optimistic lock.
    IF v_check_only THEN
      PERFORM 1 FROM public.guard_movement_reports r
        WHERE r.id = v_id AND r.guard_id = (v_emp->>'id')::uuid AND r.movement_type = 'request_back_to_duty'
        FOR UPDATE;
      IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'conflict');   -- nothing was written
      END IF;
    END IF;

    -- check_only (R2-B1): the compare above is the whole job; 0b / 0c judge a patch that this call does not carry.
    IF NOT v_check_only THEN
      -- ---- 0b. closed-store guard (#1778): would this patch NEWLY put a working guard on a terminated store? --------------------
      -- Under the guard's row lock, before anything is written. The flag is parsed here (22P02 on junk, before any write) and honored
      -- ONLY on a reverting transition (the isRevertingTransition edges); on anything else the refusal stands.
      v_unassign := COALESCE((v_emp->>'unassign_if_store_closed')::boolean, false);
      v_to := p->'update'->>'review_status';
      -- COALESCE: an update without review_status (a notes-only edit) leaves v_to NULL, the IN list then answers NULL, and a NULL here
      -- would make `IF NOT v_unassign` below skip the refusal (fail OPEN). No target status is never a reverting transition.
      v_reverting := COALESCE((v_from, v_to) IN (
        ('acknowledged', 'cancelled'), ('acknowledged', 'pending'),
        ('flagged', 'pending'), ('flagged', 'cancelled'), ('flagged', 'withdrawn'),
        ('deployed', 'cancelled'), ('borrowed', 'cancelled')), false);
      v_unassign := v_unassign AND v_reverting;
      -- #3291 (R2-B1, R2-B2, R2-F1): a revert that would put the guard back on a vacation / swap / consecutive day-off restores it only while a request or a Movements-page entry STILL holds it.
      -- An undo of the request keeps a later sick leave (or any later entry), so that entry's prior_status can name a leave nothing holds any more. Decided HERE, under the guard's row lock taken
      -- above (a request undone meanwhile is seen: its undo locks the same row first), BEFORE 0b / 0c judge the final status (on_duty is a posting: the closed-store and licence checks must see it).
      -- The caller still sends the movement's stored prior_status; step 0d below compares THAT (v_orig_status) with the snapshot, so a patch naming any other status is refused as before.
      -- R3-B1: the answer is the WINNING holder's status (a still-approved vacation request over an ended swap snapshot restores the vacation), on_duty only when nothing holds the guard.
      IF v_reverting AND v_emp ? 'status' AND (v_emp->>'status') IN ('on_vacation_leave', 'swap_day_off', 'consecutive_day_off') THEN
        SELECT d.status, d.source INTO v_won, v_wsrc FROM public.gm_leave_restore_decision((v_emp->>'id')::uuid, v_emp->>'status', v_id) d;   -- R13: ONE decision, its source kept for the note
        v_wnote := true;
        IF v_won IS DISTINCT FROM (v_emp->>'status') THEN
          v_orig_status := v_emp->>'status';
          v_emp := jsonb_set(v_emp, '{status}', to_jsonb(COALESCE(v_won, 'on_duty')));
          -- R3-B4 / R4-B4: a linked back-to-duty request with no recorded leave type (NULL, an empty string or only space / tab / line-break characters, which the edit RPC can store) takes the guard's status after the revert as its prior_status (the caller computed it from the patch it sent): follow the substitution
          IF v_linked IS NOT NULL AND v_linked->'update'->>'prior_status' = v_orig_status
             AND EXISTS (SELECT 1 FROM public.guard_movement_reports r WHERE r.id = v_lid AND NULLIF(btrim(r.rbtd_leave_type, E' \t\n\r\f\x0B'), '') IS NULL) THEN
            v_linked := jsonb_set(v_linked, '{update,prior_status}', to_jsonb(COALESCE(v_won, 'on_duty')));
          END IF;
        END IF;
      END IF;
      v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det,
        CASE WHEN v_emp ? 'status' THEN v_emp->>'status' ELSE v_cur_status END,
        CASE WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid ELSE v_cur_det END);
      IF v_conf IS NOT NULL THEN
        IF NOT v_unassign THEN
          RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf
                 || CASE WHEN v_orig_status IS NOT NULL THEN jsonb_build_object('restored_status', v_emp->>'status') ELSE '{}'::jsonb END;   -- nothing was written; R3-B5: the status the confirm would restore
        END IF;
        v_unassigned := (v_conf->>'detachment_id')::uuid;   -- confirmed: restore the status, leave the guard without a store
      END IF;

      -- ---- 0c. expired-licence duty block (plan 2026-11-17). The FINAL tuple is known here (after the closed-store handling), nothing is written yet.
      -- A reverting edge is a reversal: the issuer checks the provenance ledger (never this movement row, which an admin can write) and, with no
      -- provenance, lets a Deployment editor complete it with a reason. Any other edge that posts the guard is judged like a fresh filing.
      v_lreason := btrim(v_emp->>'licence_override_reason');
      v_fstatus := CASE WHEN v_emp ? 'status' THEN v_emp->>'status' ELSE v_cur_status END;
      v_fdet    := CASE WHEN v_unassigned IS NOT NULL THEN NULL
                        WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid ELSE v_cur_det END;
      IF v_reverting THEN
        v_lres := public.licence_grant_reversal(v_id, NULL, (v_emp->>'id')::uuid, v_fstatus, v_fdet, v_lreason, 'gm_commit_transition');
        IF v_lres = 'refused' THEN
          SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state((v_emp->>'id')::uuid, public.licence_posting_today()) s;
          RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_unprovable', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());   -- nothing was written
        END IF;
        v_lover := v_lres = 'override';
      ELSIF public.licence_is_posting(v_cur_status, v_cur_det, v_fstatus, v_fdet, false) THEN
        SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state((v_emp->>'id')::uuid, public.licence_posting_today()) s;
        IF public.licence_posting_mode() = 'report' OR v_lstate IN ('expired', 'missing') THEN
          v_lres := public.licence_grant_override((v_emp->>'id')::uuid, v_fstatus, v_fdet, v_lreason, 'gm_commit_transition');
        END IF;
        IF v_lstate IN ('expired', 'missing') THEN
          IF v_lres = 'override' THEN
            v_lover := true;
          ELSIF public.licence_posting_mode() = 'enforce' THEN
            SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state((v_emp->>'id')::uuid, public.licence_posting_today()) s;
            RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_blocked', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());   -- nothing was written
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  -- ---- 0d. (R6-B2 / R7-B1 / R7-B3) a REVERT patch is only for a movement that was APPLIED, and restores exactly what the movement stored -----------------
  -- Read BEFORE step 1: a legitimate undo (-> pending) clears applied_to_status / prior_* in the same update, so only the pre-update row says whether the movement ever changed the
  -- guard and what it stored. The movement row is locked here BY ID, after the guard's employees row (the lock order is unchanged): a filter on review_status inside the locking read
  -- would skip a row whose status differs without waiting for its lock, and a concurrent unapplied re-acknowledgement could commit before step 1 (READ COMMITTED) and let the patch
  -- through. A locked row whose status is not `from` (or no visible row: missing, or hidden by RLS) answers 'conflict', as gm_commit_revert_checked does. The app builds a revert patch
  -- only for an applied movement with a prior_status, and its patch is that prior_status (+ prior_detachment_id for an assignment_order / loan, planEmployeePatch).
  IF v_emp IS NOT NULL AND v_reverting THEN
    SELECT true, r.review_status, r.applied_to_status, r.prior_status, r.prior_detachment_id, r.movement_type
      INTO v_prefound, v_prestatus, v_preapplied, v_preprior, v_prepriordet, v_mtype
      FROM public.guard_movement_reports r WHERE r.id = v_id FOR UPDATE;
    IF NOT COALESCE(v_prefound, false) OR v_prestatus IS DISTINCT FROM v_from THEN
      RETURN jsonb_build_object('status', 'conflict');   -- nothing was written
    END IF;
    IF v_preapplied IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'gm_commit_transition: a revert employee patch needs a movement that was applied' USING ERRCODE = '22023';
    END IF;
    -- (R7-B3) the patch restores the snapshot, nothing else: a status other than prior_status, or a store other than prior_detachment_id, is refused. A record-only confirm sends
    -- neither key and is not affected.
    IF (v_emp ? 'status' AND COALESCE(v_orig_status, v_emp->>'status') IS DISTINCT FROM v_preprior)   -- #3291: the status the caller sent, before a not-held leave became on_duty
       OR (v_emp ? 'detachment_id' AND (v_emp->>'detachment_id')::uuid IS DISTINCT FROM v_prepriordet) THEN
      RAISE EXCEPTION 'gm_commit_transition: a revert employee patch must restore the movement''s stored prior state' USING ERRCODE = '22023';
    END IF;
    -- (R8-B3) an assignment_order / loan revert restores the status AND the store together (planEmployeePatch always sends both, the store null when the guard had none): one without
    -- the other is a half restore (the status back, the guard stranded at the destination, or the reverse). (R8-B4) every other type moved no store, so a revert naming one (equal to
    -- the stored prior store, which the app snapshots for every type) would pull the guard back from a store they were reassigned to since.
    IF v_mtype IN ('assignment_order', 'on_duty_borrowed') THEN
      IF (v_emp ? 'status') IS DISTINCT FROM (v_emp ? 'detachment_id') THEN
        RAISE EXCEPTION 'gm_commit_transition: an assignment or loan revert patch restores the status and the store together' USING ERRCODE = '22023';
      END IF;
    ELSIF v_emp ? 'detachment_id' THEN
      RAISE EXCEPTION 'gm_commit_transition: a revert of a status-only movement may not name a store' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- ---- 1. the guarded (optimistic-lock) UPDATE of the movement ---------------------------------------------------------
  IF public.gm_apply_update(v_id, v_from, p->'update') = 0 THEN
    RETURN jsonb_build_object('status', 'conflict');   -- nothing else was written
  END IF;

  -- ---- 1b. (R4-B1 / R4-B2, #2834) an APPLYING transition writes only the movement's OWN guard, and only the status its type sets -------------
  -- The employee patch is prepared by the caller from a read of the movement; the movement UPDATE above locked the row, and neither guard_id nor movement_type
  -- is updatable, so what is read here is what the patch must match. A movement re-assigned to another guard, or re-typed, since the patch was prepared is refused (22023,
  -- everything above rolls back). The type -> status map is statusForMovement (lib/movements/status-transitions.ts) and _movement_target_status (owner-only, so inlined here):
  -- assignment_order -> on_duty, on_duty_borrowed -> borrowed, request_back_to_duty -> no status (a patch with a status is refused), every other type is its own status.
  -- Reverting edges (pending / needs_review cannot be among them) carry a saved prior_status, never the type's: they are not judged here.
  IF v_emp IS NOT NULL AND v_from IN ('pending', 'needs_review') AND v_to IN ('acknowledged', 'flagged', 'borrowed') THEN
    SELECT r.guard_id, r.movement_type, r.applied_to_status, r.prior_status, r.prior_detachment_id, r.detachment_id, r.borrowed_to_detachment_id
      INTO v_mguard, v_mtype, v_mapplied, v_mprior, v_mpriordet, v_mdet, v_mborrow FROM public.guard_movement_reports r WHERE r.id = v_id;
    IF v_mguard IS DISTINCT FROM (v_emp->>'id')::uuid THEN
      RAISE EXCEPTION 'gm_commit_transition: the employee patch is for another guard than the movement''s' USING ERRCODE = '22023';
    END IF;
    IF v_emp ? 'status' AND (v_emp->>'status') IS DISTINCT FROM (CASE v_mtype
         WHEN 'request_back_to_duty' THEN NULL
         WHEN 'assignment_order'     THEN 'on_duty'
         WHEN 'on_duty_borrowed'     THEN 'borrowed'
         ELSE v_mtype END) THEN   -- parenthesised: the plpgsql IF scanner would otherwise end the condition at the first THEN
      RAISE EXCEPTION 'gm_commit_transition: the employee status is not the one this movement type sets' USING ERRCODE = '22023';
    END IF;
    -- (R8-B1) the patch must WRITE the movement's status: a patch with only the guard's id passed the checks above (no status key to compare) and the employee UPDATE kept the status,
    -- so the movement recorded an apply that changed nothing. request_back_to_duty has no target status, so any applying patch for it is refused here or by the compare above.
    IF (v_emp->>'status') IS NULL THEN
      RAISE EXCEPTION 'gm_commit_transition: an applying employee patch must carry the status the movement sets' USING ERRCODE = '22023';
    END IF;
    -- (R9-B4) ... and the movement's STORE, for the two types that move one: an assignment_order with a destination and a loan with a borrowed-to store. The destination compare below runs only
    -- when the key is present and the employee UPDATE keeps the store when it is absent, so a patch {id, status: on_duty} for a guard already on duty elsewhere recorded an apply that left the
    -- guard at the old store. planEmployeePatch always sends detachment_id for these two (status-only types never do).
    IF NOT (v_emp ? 'detachment_id')
       AND ((v_mtype = 'assignment_order' AND v_mdet IS NOT NULL) OR (v_mtype = 'on_duty_borrowed' AND v_mborrow IS NOT NULL)) THEN
      RAISE EXCEPTION 'gm_commit_transition: an applying assignment or loan patch must carry the movement''s store' USING ERRCODE = '22023';
    END IF;
    -- (R5-B1) the row as the step-1 UPDATE left it: an applying patch is only for a movement that records it applied (the app sets applied_to_status = true in the same update);
    -- otherwise a later cancel reads the false flag and restores nothing, leaving the guard on the applied status.
    IF v_mapplied IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'gm_commit_transition: an applying employee patch needs the movement marked applied' USING ERRCODE = '22023';
    END IF;
    -- (R6-B1) ... and a snapshot the cancel can restore: the app stores prior_status / prior_detachment_id from the same read it sends as expected_*, which step 0 compared
    -- with the locked guard row (v_cur_*). An omitted or different prior made planEmployeePatch return no revert patch (status) or null the store (assignment_order, loan).
    IF v_mprior IS DISTINCT FROM v_cur_status
       OR (v_mtype IN ('assignment_order', 'on_duty_borrowed') AND v_mpriordet IS DISTINCT FROM v_cur_det) THEN
      RAISE EXCEPTION 'gm_commit_transition: an applying employee patch needs the movement''s prior state to be the guard''s current one' USING ERRCODE = '22023';
    END IF;
    -- (R7-B4) only an assignment_order and a loan move the store, and only to the movement's own (planEmployeePatch: detachment_id / borrowed_to_detachment_id); the cancel restores
    -- the store for those two types alone, so any other store key would leave the guard where the undo never puts them back.
    IF v_emp ? 'detachment_id' AND (v_mtype NOT IN ('assignment_order', 'on_duty_borrowed')
       OR (v_emp->>'detachment_id')::uuid IS DISTINCT FROM (CASE v_mtype WHEN 'assignment_order' THEN v_mdet ELSE v_mborrow END)) THEN
      RAISE EXCEPTION 'gm_commit_transition: an applying employee patch may only move the guard to the movement''s own store' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- (R7-B2) the applied flag records that THIS call changed the guard: an applying update that sets it with no employee patch would claim a change that never happened (and let a
  -- later cancel's patch through). The app sets the flag only together with the patch (planEmployeePatch builds one whenever statusForMovement is set). After step 1, so a stale `from`
  -- still answers 'conflict'; raising rolls the step-1 UPDATE back.
  IF v_emp IS NULL AND COALESCE(v_from IN ('pending', 'needs_review') AND p->'update'->>'review_status' IN ('acknowledged', 'flagged', 'borrowed'), false)
     AND COALESCE((p->'update'->>'applied_to_status')::boolean, false) THEN
    RAISE EXCEPTION 'gm_commit_transition: an update that marks the movement applied needs the employee patch' USING ERRCODE = '22023';
  END IF;

  -- (R8-B2) the snapshot the cancel trusts (applied_to_status, prior_status, prior_detachment_id) is SET only by the call that applies the guard: any other edge, an edit of an acknowledged
  -- movement included, may not set it, or a later cancel would write a status the movement never applied. CLEARING (false / null) is not refused: the duplicate park sends
  -- applied_to_status = false, an undo to pending clears all three. The one other legitimate setter is the request_back_to_duty approval (-> approved_back_to_duty), which stores
  -- prior_status only (the leave the guard returns from; no flag, so no cancel restore reads it). The direct table / gm_apply_update grant path is outside this RPC.
  IF NOT COALESCE(v_from IN ('pending', 'needs_review') AND p->'update'->>'review_status' IN ('acknowledged', 'flagged', 'borrowed'), false)
     AND (COALESCE((p->'update'->>'applied_to_status')::boolean, false)
          OR (p->'update' ? 'prior_detachment_id' AND jsonb_typeof(p->'update'->'prior_detachment_id') <> 'null')
          OR (p->'update' ? 'prior_status' AND jsonb_typeof(p->'update'->'prior_status') <> 'null'
              AND COALESCE(p->'update'->>'review_status', '') IS DISTINCT FROM 'approved_back_to_duty')) THEN
    RAISE EXCEPTION 'gm_commit_transition: only the call that applies the guard may set the movement''s applied flag or prior state' USING ERRCODE = '22023';
  END IF;

  -- ---- 1b'. (R5-B2) a REVERTING transition writes only the movement's OWN guard ---------------------------------------------------------------
  -- v_reverting comes from the status pair alone, so a revert patch naming another guard was written. guard_id of an applied movement is write-once (trg_guard_movement_reports_snapshot_guard, R10-B3), so the row read here is the one the patch must match.
  IF v_emp IS NOT NULL AND v_reverting THEN
    SELECT r.guard_id INTO v_mguard FROM public.guard_movement_reports r WHERE r.id = v_id;
    IF v_mguard IS DISTINCT FROM (v_emp->>'id')::uuid THEN
      RAISE EXCEPTION 'gm_commit_transition: the employee patch is for another guard than the movement''s' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- ---- 1c. (#2885) an employee patch is only for an edge that APPLIES or REVERTS a movement ---------------------------------------------------
  -- Step 1b judges the applying edges and step 0 computed v_reverting; any other edge (a notes-only update with no review_status, pending -> needs_review, pending -> cancelled ...)
  -- used to reach step 2 and write whatever patch the payload carried: another guard's, with no apply witness and, for a service-role call with no user, no ledger note
  -- (system:unnoted). The app builds a patch only for an applying or a reverting plan (planEmployeePatch), so nothing legitimate is refused. After the step-1 UPDATE so a stale
  -- `from` still answers 'conflict'; raising here rolls that UPDATE back (22023, nothing written). It only refuses: no write was added.
  -- COALESCE: a notes-only update leaves v_to NULL, so the applying test answers NULL and NOT NULL would skip the refusal (fail OPEN).
  -- check_only (R2-B1) is exempt: its employee object is a status compare, not a patch (step 0 allowed only id + expected_status and skipped 0b, so v_reverting is false), and
  -- the cancel it guards is neither an applying nor a reverting edge.
  IF v_emp IS NOT NULL AND NOT v_check_only AND NOT v_reverting
     AND NOT COALESCE(v_from IN ('pending', 'needs_review') AND v_to IN ('acknowledged', 'flagged', 'borrowed'), false) THEN
    RAISE EXCEPTION 'gm_commit_transition: an employee patch is only for an edge that applies or reverts a movement' USING ERRCODE = '22023';
  END IF;

  -- ---- 2. the employee flip / revert (the row is already locked by step 0; any failure here rolls step 1 back) --------------
  -- check_only: nothing to write (no employees UPDATE, no licence ledger note).
  IF v_emp IS NOT NULL AND NOT v_check_only THEN
    -- NB: this UPDATE always lists detachment_id in SET (unchanged value when the key is absent), so any future
    -- `UPDATE OF detachment_id` trigger on employees would fire on every status-only transition. None exists today.
    IF NOT v_reverting THEN
      PERFORM public.licence_note_applied_op(v_id, NULL, (v_emp->>'id')::uuid);   -- provenance ledger: which operation made the change
    END IF;
    UPDATE public.employees e SET
      status        = CASE WHEN v_emp ? 'status'        THEN v_emp->>'status'                   ELSE e.status END,
      detachment_id = CASE WHEN v_unassigned IS NOT NULL      THEN NULL
                           WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid    ELSE e.detachment_id END
    WHERE e.id = (v_emp->>'id')::uuid;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      -- Missing guard OR an RLS refusal (a 0-row UPDATE never says which): either way the transition must not half-apply.
      RAISE EXCEPTION 'gm_commit_transition: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
    -- R13: the leave the revert wrote back carries its own reason, tied to the status row it just wrote (the helper checks the caller and the write)
    IF v_wnote AND v_reverting AND (v_emp->>'status') IN ('on_vacation_leave', 'swap_day_off', 'consecutive_day_off') THEN
      PERFORM public.gm_note_leave_restore((v_emp->>'id')::uuid, v_emp->>'status', v_wsrc, v_id, 'commit_transition');
    END IF;
  END IF;

  -- ---- 3. the linked RBTD walk-back (AO cancel): 0 rows is a result, not an error --------------------------------------
  IF v_linked IS NOT NULL THEN
    IF public.gm_apply_update(v_lid, 'back_to_duty', v_linked->'update') = 0 THEN
      -- R10-B1: the precheck above reads the linked row unlocked, so an editor can move it to back_to_duty after that check. For a caller the
      -- policy refuses (admin tier without Deployment edit), a 0-row result for a row that still exists as a back-to-duty request is that refusal,
      -- not a missing link: raise (rolls the parent back). A plain read, no lock (an RLS-filtered FOR UPDATE would skip the row).
      IF public.is_admin_tier() AND NOT public.can_edit_deployment_section() AND EXISTS (SELECT 1 FROM public.guard_movement_reports r WHERE r.id = v_lid AND r.movement_type = 'request_back_to_duty') THEN
        RAISE EXCEPTION 'gm_commit_transition: changing a back-to-duty request needs Deployment edit access' USING ERRCODE = '42501';
      END IF;
      v_link_result := 'not_found';
    ELSE
      v_link_result := 'updated';
      INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
      VALUES (v_lid, v_laudit->>'from_status', v_laudit->>'to_status', (v_laudit->>'actor_id')::uuid,
              v_laudit->>'actor_role', v_laudit->>'reason');
    END IF;
  END IF;

  -- ---- 4. the parent's transition-audit row, same transaction ----------------------------------------------------------
  INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
  VALUES (v_id, v_audit->>'from_status', v_audit->>'to_status', (v_audit->>'actor_id')::uuid,
          v_audit->>'actor_role',
          CASE WHEN v_lover AND v_reverting THEN concat_ws(' ', v_audit->>'reason', 'Licence override: ' || v_lreason) ELSE v_audit->>'reason' END);
  IF v_lover AND NOT v_reverting THEN
    UPDATE public.guard_movement_reports SET licence_override_reason = v_lreason, licence_override_by = auth.uid(), licence_override_at = now() WHERE id = v_id;   -- display only (D7)
    INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (v_id, v_audit->>'from_status', v_audit->>'to_status', (v_audit->>'actor_id')::uuid, v_audit->>'actor_role', 'Licence override: ' || v_lreason);
  END IF;

  RETURN jsonb_build_object('status', 'committed', 'linked', v_link_result)
         || CASE WHEN v_unassigned IS NOT NULL THEN jsonb_build_object('store_closed_unassigned', v_unassigned) ELSE '{}'::jsonb END
         || CASE WHEN v_orig_status IS NOT NULL THEN jsonb_build_object('restored_status', v_emp->>'status') ELSE '{}'::jsonb END;   -- #3291: the status the revert really wrote
END
$function$;

REVOKE ALL ON FUNCTION public.gm_commit_transition(jsonb) FROM PUBLIC, anon, authenticated, service_role;   -- owner-only since 20270128130000 (#2900 PR 3): the DEFINER entry points call it

-- admin-tier-ok: bulk_undo_guard_movement_rows — the tier gate is _gm_require (#2900 PR 3).
CREATE OR REPLACE FUNCTION public.bulk_undo_guard_movement_rows(p_movement_ids uuid[], p_episode_ids uuid[], p_unassign_if_store_closed boolean DEFAULT false, p_licence_override_reason text DEFAULT NULL::text)
 RETURNS TABLE(o_movement_id uuid, o_undone boolean, o_skip_reason text, o_unassigned boolean, o_closed_store_id uuid, o_guard_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
declare
  v_actor uuid := auth.uid();
  i int;
  v_mid uuid;
  v_epi uuid;
  v_guard uuid;
  v_prior_status text;
  v_prior_det uuid;
  v_mtype text;
  v_locked uuid[];
  v_stores uuid[];
  v_prev_lt text;
  v_cur_status text;
  v_cur_det uuid;
  v_conf jsonb;
  v_unassign boolean := coalesce(p_unassign_if_store_closed, false);
  v_lres text;
  v_fdet uuid;
  v_target text;
  v_adet uuid;
  v_bdet uuid;
  v_rev timestamptz;
  v_created timestamptz;
  v_applied_at timestamptz;
  v_seq bigint;
  v_moved boolean;
  v_won text;
  v_wsrc text;
  v_wnote boolean;
  v_eff date;
  v_cand int;
  v_nlinked int;
  v_rows int;
begin
  perform public._gm_require('deployment_edit');   -- the gate: first, before any lock (a non-editor is 42501, not a silent not_undoable)

  -- #1713: lock every guard this call can touch, in id order, BEFORE any movement row (the employee-then-movement order of every other writer).
  select array_agg(e.id order by e.id) into v_locked
    from (select e.id from public.employees e
           where e.id in (select r.guard_id from public.guard_movement_reports r where r.id = any(p_movement_ids))
           order by e.id for update) e;

  -- 3b-1: then the old stores the per-row check can lock, in id order (guard -> store -> movement, as every writer). The prior store of an
  -- assignment order is the one that would be restored; a guard who is permanently out and still names a store is the legacy arm of the check.
  -- Bounded to 5s for this one statement (restored right after): a store held by a termination in flight fails the whole call with 55P03.
  select array_agg(distinct s.det) into v_stores
    from (select r.prior_detachment_id as det
            from public.guard_movement_reports r
           where r.id = any(p_movement_ids) and r.movement_type = 'assignment_order' and r.review_status = 'acknowledged'
             and r.applied_to_status = true and r.prior_status is not null and r.prior_detachment_id is not null
          union
          select e.detachment_id
            from public.employees e
           where e.id in (select r.guard_id from public.guard_movement_reports r
                           where r.id = any(p_movement_ids) and r.review_status = 'acknowledged' and r.applied_to_status = true and r.prior_status is not null)
             and e.detachment_id is not null and public.is_permanent_out_status(e.status)) s;
  if cardinality(v_stores) > 0 then
    v_prev_lt := current_setting('lock_timeout');
    perform set_config('lock_timeout', '5s', true);
    perform 1 from public.detachments d where d.id = any(v_stores) order by d.id for share;
    perform set_config('lock_timeout', v_prev_lt, true);
  end if;

  for i in 1 .. coalesce(array_length(p_movement_ids, 1), 0) loop
    v_mid := p_movement_ids[i];
    v_epi := null;   -- the caller's episode ids are ignored (plan 3.1): the episode is proven from the stored link below
    o_movement_id := v_mid; o_undone := false; o_skip_reason := null; o_unassigned := false; o_closed_store_id := null; o_guard_id := null;
    v_wsrc := null; v_wnote := false;

    select r.guard_id, r.prior_status, r.prior_detachment_id, r.movement_type, r.detachment_id, r.borrowed_to_detachment_id, r.reviewed_at, r.created_at, r.applied_seq, r.effective_date
      into v_guard, v_prior_status, v_prior_det, v_mtype, v_adet, v_bdet, v_rev, v_created, v_seq, v_eff
      from public.guard_movement_reports r
     where r.id = v_mid and r.review_status = 'acknowledged' and r.applied_to_status = true
     for update;
    if not found then
      o_skip_reason := 'not_undoable';
      return next; continue;
    end if;
    o_guard_id := v_guard;   -- the movement row is deleted below, so the caller's audit trail needs the guard from here (R1-F2)

    -- plan 3.6: a row held in gm_untrusted_movements is not undone until a super admin clears it; nothing is written for it
    if exists (select 1 from public.gm_untrusted_movements u where u.movement_id = v_mid and u.cleared_at is null) then
      o_skip_reason := 'provenance_unverified';
      return next; continue;
    end if;
    -- R1-B9: a completed back-to-duty request links to this order: only the single undo / cancel (gm_revert_movement) walks it back, so bulk undo leaves both rows as they are
    if exists (select 1 from public.guard_movement_reports q where q.resulting_movement_id = v_mid and q.review_status = 'back_to_duty' and q.movement_type = 'request_back_to_duty') then o_skip_reason := 'linked_request'; return next; continue; end if;

    -- A guard that was not locked above (edited between the read and this lock) is refused: never lock an employee after a movement.
    if v_guard is not null and v_guard <> all(coalesce(v_locked, '{}')) then
      raise exception using errcode = '55000', message = 'bulk undo: movement changed during the call, reload and try again';
    end if;

    -- #1752: skip a row whose guard has moved on. The guard is locked (above), so these reads are stable; nothing is written for a skipped row, and the
    -- check runs BEFORE the closed-store, licence, episode and delete steps. Three reasons, mirroring lib/movements/status-transitions.ts:
    --   (1) the guard no longer shows the state THIS movement left (appliedStateOf: status, plus the store for an assignment order / a loan);
    --   (2) the record was edited after it was applied (appliedStateEvidence 'edited': a post-apply update of movement_type / guard_id, or, ONLY for an
    --       assignment order / a loan, of detachment_id / borrowed_to_detachment_id, or an apply-time snapshot that differs from the row now in those
    --       fields; a status-only type never moved the store, so a store edit proves nothing there, #2685; only audit rows at or after the latest apply event count);
    --   (3) a newer live movement of the same guard exists (newerLiveMovement: applied, not cancelled / withdrawn, applied_seq higher when both carry it, else applied later; ties by created_at, id).
    if v_guard is not null then
      select e.status, e.detachment_id into v_cur_status, v_cur_det from public.employees e where e.id = v_guard;
      -- this movement's application time: its latest apply event on file, else reviewed_at, else created_at (R1-B3)
      select coalesce(max(au.changed_at), v_rev, v_created) into v_applied_at
        from public.guard_movement_audit au
       where au.movement_id = v_mid
         and ((au.op = 'insert' and au.new_row->>'applied_to_status' = 'true')
              or (au.op = 'update' and au.old_row->>'applied_to_status' is distinct from 'true' and au.new_row->>'applied_to_status' = 'true'));
      v_target := case v_mtype when 'request_back_to_duty' then null when 'assignment_order' then 'on_duty' when 'on_duty_borrowed' then 'borrowed' else v_mtype end;
      v_moved := (v_target is not null and v_cur_status is distinct from v_target)
              or (v_mtype = 'assignment_order' and v_cur_det is distinct from v_adet)
              or (v_mtype = 'on_duty_borrowed' and v_cur_det is distinct from coalesce(v_bdet, v_prior_det));
      if not v_moved then
        with a as (
          select au.op, au.changed_fields,
                 au.old_row->>'applied_to_status' as old_applied, au.new_row->>'applied_to_status' as new_applied,
                 au.new_row->>'movement_type' as n_type, au.new_row->>'detachment_id' as n_det, au.new_row->>'borrowed_to_detachment_id' as n_bor, au.new_row->>'guard_id' as n_guard,
                 row_number() over (order by au.changed_at, case au.op when 'insert' then 0 when 'update' then 1 else 2 end, au.id) as rn
            from public.guard_movement_audit au where au.movement_id = v_mid),
        k as (
          select max(a.rn) as rn from a
           where (a.op = 'insert' and a.new_applied = 'true') or (a.op = 'update' and a.old_applied is distinct from 'true' and a.new_applied = 'true'))
        select exists (select 1 from a, k where a.rn >= k.rn and a.op = 'update' and a.old_applied = 'true'
                          and (a.changed_fields && array['movement_type', 'guard_id']
                               or (v_mtype in ('assignment_order', 'on_duty_borrowed') and a.changed_fields && array['detachment_id', 'borrowed_to_detachment_id'])))
            or exists (select 1 from a, k where a.rn = k.rn
                          and (a.n_type is distinct from v_mtype
                               or (v_mtype in ('assignment_order', 'on_duty_borrowed') and (a.n_det is distinct from v_adet::text or a.n_bor is distinct from v_bdet::text))
                               or a.n_guard is distinct from v_guard::text))
          into v_moved;
      end if;
      if not v_moved then
        select exists (select 1 from public.guard_movement_reports o
                        where o.guard_id = v_guard and o.id <> v_mid and o.applied_to_status = true
                          and o.review_status not in ('cancelled', 'withdrawn')
                          and (case when o.applied_seq is not null and v_seq is not null then o.applied_seq > v_seq   -- R2-B2: both carry the apply order: it decides
                               when o.applied_seq is not null or v_seq is not null then o.applied_seq is not null   -- #2703: exactly one is stamped: the stamped application followed the unstamped one
                               else (coalesce((select max(au.changed_at) from public.guard_movement_audit au
                                          where au.movement_id = o.id
                                            and ((au.op = 'insert' and au.new_row->>'applied_to_status' = 'true')
                                                 or (au.op = 'update' and au.old_row->>'applied_to_status' is distinct from 'true' and au.new_row->>'applied_to_status' = 'true'))),
                                        o.reviewed_at, o.created_at) > v_applied_at
                               or (coalesce((select max(au.changed_at) from public.guard_movement_audit au
                                              where au.movement_id = o.id
                                                and ((au.op = 'insert' and au.new_row->>'applied_to_status' = 'true')
                                                     or (au.op = 'update' and au.old_row->>'applied_to_status' is distinct from 'true' and au.new_row->>'applied_to_status' = 'true'))),
                                            o.reviewed_at, o.created_at) = v_applied_at
                                   and (o.created_at > v_created or (o.created_at = v_created and o.id > v_mid)))) end))
          into v_moved;
      end if;
      if v_moved then
        o_skip_reason := 'guard_moved';
        return next; continue;
      end if;
    end if;

    -- plan 3.5: a NULL prior store of an assignment order / loan is restored only when its own audit proves it was NULL at apply time (not an FK SET NULL after a store was deleted)
    if v_prior_status is not null and v_mtype in ('assignment_order', 'on_duty_borrowed') and v_prior_det is null and not public._gm_prior_store_ok(v_mid) then
      o_skip_reason := 'prior_store_missing';
      return next; continue;
    end if;

    -- plan 3.1 episode rule, BEFORE the closed-store / licence steps and with nothing written for a refused row. An exit closes an episode: the stored link counts only with the consistency half
    -- (this guard, exit_reason = the type, a dated end within 45 days of the movement, no second episode linked to it); with no link, only the backfill's two-direction match counts (exactly one
    -- unlinked closed candidate of this guard, and this movement the only candidate for it). Candidates that exist but are not proven: episode_unproven. No candidate at all: no repair.
    if public.is_permanent_out_status(v_mtype) then
      select count(*) into v_nlinked from public.employee_employment_episodes e where e.exit_movement_id = v_mid;
      if v_nlinked > 0 then
        select (array_agg(e.id))[1] into v_epi from public.employee_employment_episodes e
         where e.exit_movement_id = v_mid and e.employee_id = v_guard and e.exit_reason = v_mtype and e.end_date is not null
           and not coalesce(public.is_undated_exit(e.end_date, e.source), true) and abs(e.end_date - v_eff) <= 45;
        if v_nlinked <> 1 or v_epi is null then
          o_skip_reason := 'episode_unproven';
          return next; continue;
        end if;
      else
        select count(*), (array_agg(c.id))[1] into v_cand, v_epi from (select e.id from public.employee_employment_episodes e
         where e.employee_id = v_guard and e.exit_movement_id is null and e.exit_reason = v_mtype and e.end_date is not null
           and not coalesce(public.is_undated_exit(e.end_date, e.source), true) and abs(e.end_date - v_eff) <= 45 order by e.id for update) c;   -- R3-B3: the candidate is locked BEFORE the two-way proof below, so no edit can slip between the proof and the reopen
        if v_cand = 1 then perform 1 from public.guard_movement_reports o where o.guard_id = v_guard and o.id <> v_mid order by o.id for update; end if;   -- R4-B2 / R5-B1: lock ALL the guard's other movements (no type or date filter: a type edit cannot slip past) before the 45-day check reads them; only a single candidate gets that far
        if v_cand > 1 or (v_cand = 1 and exists (select 1 from public.guard_movement_reports o, public.employee_employment_episodes x
                                                   where x.id = v_epi and o.guard_id = v_guard and o.id <> v_mid and o.movement_type = v_mtype
                                                     and o.review_status not in ('cancelled', 'withdrawn', 'needs_review') and abs(o.effective_date - x.end_date) <= 45)) then
          o_skip_reason := 'episode_unproven';
          return next; continue;
        end if;
        if v_cand = 0 then v_epi := null; end if;
      end if;
    end if;

    -- #3291 (R2-F1): a snapshot that names a vacation / swap / consecutive day-off is restored only while a request or a Movements-page entry still holds it, else the guard goes on duty (the same rule
    -- as the single cancel in gm_commit_transition). The guard row is locked above, so the answer is stable. Decided before the closed-store and licence checks: on_duty is a posting.
    if v_guard is not null and v_prior_status in ('on_vacation_leave', 'swap_day_off', 'consecutive_day_off') then
      select d.status, d.source into v_won, v_wsrc from public.gm_leave_restore_decision(v_guard, v_prior_status, v_mid) d;   -- R3-B1: the winning holder's status, on_duty when nothing holds the guard; R13: ONE decision, its source kept for the note
      v_wnote := true;
      if v_won is distinct from v_prior_status then v_prior_status := coalesce(v_won, 'on_duty'); end if;
    end if;

    -- Would restoring prior_status (and, for an assignment order, the prior store) NEWLY put the guard on a terminated store?
    v_conf := null;
    if v_prior_status is not null then
      select e.status, e.detachment_id into v_cur_status, v_cur_det from public.employees e where e.id = v_guard;
      v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, v_prior_status,
                                                case when v_mtype = 'assignment_order' then v_prior_det else v_cur_det end);
    end if;
    if v_conf is not null then
      o_closed_store_id := (v_conf->>'detachment_id')::uuid;
      if not v_unassign then
        -- nothing is changed for this row: no employee write, no episode repair, no movement delete
        o_skip_reason := 'store_closed';
        return next; continue;
      end if;
      o_unassigned := true;
    end if;

    -- expired-licence duty block: the restore is a reversal, proven from the provenance ledger only (never from the movement row). A blocked person
    -- with no provenance and no valid batch reason is skipped (nothing written for the row), never an error for the batch.
    if v_prior_status is not null then
      v_fdet := case when o_unassigned then null when v_mtype = 'assignment_order' then v_prior_det else v_cur_det end;
      v_lres := public.licence_grant_reversal(v_mid, null, v_guard, v_prior_status, v_fdet, p_licence_override_reason, 'bulk_undo_guard_movement_rows');
      if v_lres = 'refused' then
        o_unassigned := false;
        o_skip_reason := 'licence_blocked';
        return next; continue;
      end if;
    end if;

    if v_prior_status is not null then
      if o_unassigned then
        update public.employees set status = v_prior_status, detachment_id = null where id = v_guard;
      elsif v_mtype = 'assignment_order' then
        update public.employees set status = v_prior_status, detachment_id = v_prior_det where id = v_guard;
      else
        update public.employees set status = v_prior_status where id = v_guard;
      end if;
    end if;

    -- R13: the leave written back carries its own reason, tied to the status row just written (before the movement delete below)
    if v_wnote and v_prior_status in ('on_vacation_leave', 'swap_day_off', 'consecutive_day_off') then
      perform public.gm_note_leave_restore(v_guard, v_prior_status, v_wsrc, v_mid, 'bulk_undo');
    end if;

    if v_epi is not null then
      delete from public.employee_employment_episodes
       where employee_id = v_guard and exit_reason is null;
      update public.employee_employment_episodes
         set exit_reason = null, end_date = null, detachment_id = null, position = null,
             exit_sub_reason = null, exit_movement_id = null
       where id = v_epi and employee_id = v_guard and exit_reason = v_mtype and end_date is not null and not coalesce(public.is_undated_exit(end_date, source), true) and abs(end_date - v_eff) <= 45 and exit_movement_id is not distinct from (case when v_nlinked > 0 then v_mid end);   -- R2-B2: the proof's predicates again, the episode having been read unlocked
      get diagnostics v_rows = row_count;
      if v_rows <> 1 then raise exception 'bulk undo: the episode to reopen is gone' using errcode = 'P0002'; end if;   -- R1-B8 / R2-B2: an episode deleted or edited meanwhile rolls the whole undo back, never a restored guard with no open episode
    end if;

    delete from public.guard_movement_reports where id = v_mid;
    get diagnostics v_rows = row_count;
    if v_rows <> 1 then   -- the whole undo rolls back: never report an undo whose movement row is still there
      raise exception 'bulk undo: the movement row was not deleted' using errcode = 'P0002';
    end if;
    o_undone := true;
    return next;
  end loop;
end;
$function$;

REVOKE ALL ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text) FROM PUBLIC, anon;   -- as 20270128110100: authenticated and service_role keep EXECUTE
GRANT EXECUTE ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text) TO authenticated;


-- R13: the wrapper and revert_awol_unverified by ANCHORED INSERTION on the body that is in the catalog (skill: shared-function rewrite rule), one DO block each: read prosrc; the inserted text already present = NOTICE and skip (a re-run);
-- the anchor absent or repeated = RAISE (the function was edited since: regenerate, do not force); the byte delta must equal the insertion; the new body is passed to format() as an ARGUMENT (it holds %s / %I: #3309 needs SET %s intact),
-- every SET restated (proconfig is replaced, not merged). Grants and the comment survive CREATE OR REPLACE.
-- replay-ok: edits the body of a function this repo's own migrations define by an anchored insertion; it names no production row and holds on a from-zero replay.
DO $replace_wrapper_undo_keeps_movement_holders$
DECLARE
  v_oid    oid := to_regprocedure('public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)');
  v_src    text;
  v_new    text;
  v_anchor constant text := '    -- #3116 R3: the reply names the status';
  v_ins    constant text := $ins$    -- #3291 (R13): the undo writes down why it put the guard back on this leave (a request still holds it: backed). Before the request UPDATE, its audit row and the savepointed delete: kept when the delete is absorbed (FK), rolled back only with the restore
    IF v_dst IS NOT NULL AND v_reply->>'status' = 'restored' THEN
      PERFORM public.gm_note_leave_restore(p_guard_id, v_dst, 'backed', p_expected_movement_id, 'request_undo');
    END IF;
$ins$;
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_oid;
  IF position(v_ins IN v_src) > 0 THEN
    RAISE NOTICE 'undo_keeps_movement_holders: the wrapper already holds the note block, skipping';
    RETURN;
  END IF;
  IF (length(v_src) - length(replace(v_src, v_anchor, ''))) <> length(v_anchor) THEN
    RAISE EXCEPTION 'undo_keeps_movement_holders: the wrapper anchor is absent or appears more than once (the body was edited since this file was written), nothing was touched';
  END IF;
  v_new := replace(v_src, v_anchor, v_ins || v_anchor);
  IF length(v_new) - length(v_src) <> length(v_ins) THEN
    RAISE EXCEPTION 'undo_keeps_movement_holders: the wrapper byte delta is not the inserted block';
  END IF;
  EXECUTE format('CREATE OR REPLACE FUNCTION public.gm_revert_request_restoring_guard(%s) RETURNS %s LANGUAGE plpgsql SET search_path TO ''public'', ''pg_temp'' SET lock_timeout TO ''5s'' AS %L',
                 pg_get_function_arguments(v_oid), pg_get_function_result(v_oid), v_new);
END
$replace_wrapper_undo_keeps_movement_holders$;

-- #2900 PR 4's request undo (the app's path since #3413) gets the same note block, inside its restore branch (a dead linked movement restores nothing, v_dst stays NULL), before the request UPDATE, its audit row and the
-- delete: kept when the delete is absorbed (FK), rolled back with the restore on GM001. SECURITY DEFINER and both SETs restated (proconfig is replaced, not merged); grants and the comment survive.
-- replay-ok: edits the body of a function this repo's own migrations define by an anchored insertion; it names no production row and holds on a from-zero replay.
DO $replace_bound_undo_keeps_movement_holders$
DECLARE
  v_oid    oid := to_regprocedure('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)');
  v_src    text;
  v_new    text;
  v_anchor constant text := $anc$    IF v_dst IS NULL AND v_reply->>'status' = 'restored' THEN v_reply := v_reply || jsonb_build_object('restored_status', 'on_duty'); END IF;$anc$;
  v_ins    constant text := $ins$    -- #3291 (R13): the undo writes down why it put the guard back on this leave (a request still holds it: backed), as the wrapper does
    IF v_dst IS NOT NULL AND v_reply->>'status' = 'restored' THEN
      PERFORM public.gm_note_leave_restore(v_req.subject_guard_id, v_dst, 'backed', v_mid, 'request_undo');
    END IF;
$ins$;
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_oid;
  IF position(v_ins IN v_src) > 0 THEN
    RAISE NOTICE 'undo_keeps_movement_holders: gm_revert_request_bound already holds the note block, skipping';
    RETURN;
  END IF;
  IF (length(v_src) - length(replace(v_src, v_anchor, ''))) <> length(v_anchor) THEN
    RAISE EXCEPTION 'undo_keeps_movement_holders: the gm_revert_request_bound anchor is absent or appears more than once (the body was edited since this file was written), nothing was touched';
  END IF;
  v_new := replace(v_src, v_anchor, v_ins || v_anchor);
  IF length(v_new) - length(v_src) <> length(v_ins) THEN
    RAISE EXCEPTION 'undo_keeps_movement_holders: the gm_revert_request_bound byte delta is not the inserted block';
  END IF;
  EXECUTE format('CREATE OR REPLACE FUNCTION public.gm_revert_request_bound(%s) RETURNS %s LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '''' SET lock_timeout TO ''5s'' AS %L',
                 pg_get_function_arguments(v_oid), pg_get_function_result(v_oid), v_new);
END
$replace_bound_undo_keeps_movement_holders$;
REVOKE ALL ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;   -- as 20270128140000: authenticated only
GRANT EXECUTE ON FUNCTION public.gm_revert_request_bound(uuid, text, jsonb, jsonb, boolean, text, uuid, uuid) TO authenticated;

-- replay-ok: edits the body of a function this repo's own migrations define by an anchored insertion; it names no production row and holds on a from-zero replay.
DO $replace_awol_undo_keeps_movement_holders$
DECLARE
  v_oid    oid := to_regprocedure('public.revert_awol_unverified(uuid)');
  v_src    text;
  v_new    text;
  v_anchor constant text := '  DELETE FROM guard_movement_reports WHERE id = p_movement_id;';
  v_ins    constant text := $ins$  -- #3291 (R13): a leave the AWOL's prior status names was just written back: note why (a holder holds it today, else the verdict recorded when the AWOL was applied over it; NULL for a legacy AWOL)
  IF v_mv.prior_status IN ('on_vacation_leave', 'swap_day_off', 'consecutive_day_off') THEN
    PERFORM public.gm_note_leave_restore(v_mv.guard_id, v_mv.prior_status, CASE WHEN public.gm_leave_holder_status(v_mv.guard_id, p_movement_id) = v_mv.prior_status THEN 'backed' ELSE (public.gm_movement_leave_verdict(p_movement_id)).leave_source END, p_movement_id, 'awol_revert');
  END IF;

$ins$;
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_oid;
  IF position(v_ins IN v_src) > 0 THEN
    RAISE NOTICE 'undo_keeps_movement_holders: revert_awol_unverified already holds the note block, skipping';
    RETURN;
  END IF;
  IF (length(v_src) - length(replace(v_src, v_anchor, ''))) <> length(v_anchor) THEN
    RAISE EXCEPTION 'undo_keeps_movement_holders: the revert_awol_unverified anchor is absent or appears more than once (the body was edited since this file was written), nothing was touched';
  END IF;
  v_new := replace(v_src, v_anchor, v_ins || v_anchor);
  IF length(v_new) - length(v_src) <> length(v_ins) THEN
    RAISE EXCEPTION 'undo_keeps_movement_holders: the revert_awol_unverified byte delta is not the inserted block';
  END IF;
  EXECUTE format('CREATE OR REPLACE FUNCTION public.revert_awol_unverified(%s) RETURNS %s LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''public'' AS %L',
                 pg_get_function_arguments(v_oid), pg_get_function_result(v_oid), v_new);
END
$replace_awol_undo_keeps_movement_holders$;
-- the ACL survives CREATE OR REPLACE; restated so the shape stays visible (service_role only, as since 20260907100000)
REVOKE ALL ON FUNCTION public.revert_awol_unverified(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.revert_awol_unverified(uuid) TO service_role;

-- Postconditions: accumulate (typed appends), raise ONCE with the whole worklist.
DO $post_undo_keeps_movement_holders$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
  f text;
BEGIN
  FOR f IN SELECT unnest(ARRAY['gm_dayoff_restore_target', 'gm_transfer_undo_keeps_store', 'gm_leave_still_held', 'gm_leave_holder_status', 'gm_leave_restore_decision', 'gm_movement_leave_verdict', 'gm_movement_event_stamp', 'gm_note_leave_restore',
                               'snapshot_guard_movement', 'gm_commit_transition', 'bulk_undo_guard_movement_rows', 'gm_commit_revert_checked', 'gm_revert_request_restoring_guard', 'gm_revert_request_bound', 'revert_awol_unverified', 'licence_grant_reversal_request', 'gm_movement_applied_after']) LOOP
    IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = f) <> 1 THEN problems := problems || format('%s is missing or overloaded', f); END IF;
  END LOOP;
  IF cardinality(problems) = 0 THEN
    -- body pins (the unchanged ones prove this file touched nothing else)
    FOR r IN SELECT * FROM (VALUES
      ('public.gm_dayoff_restore_target(uuid,uuid,uuid,boolean)', '82110f38ae13985cd27570df8679d5cd'),
      ('public.gm_transfer_undo_keeps_store(uuid,uuid)', 'f3cbdb4c06eb5908a8b59499fa6c2cb6'),
      ('public.gm_leave_still_held(uuid,text,uuid)', 'c8861c59f4d6cd044579891ef92d54a5'/*@md5 gm_leave_still_held*/),
      ('public.gm_leave_holder_status(uuid,uuid)', '801e4bf7514348b29b43b66b9d0838e0'/*@md5 gm_leave_holder_status*/),
      ('public.gm_leave_restore_decision(uuid,text,uuid)', '96fbaa40c6b36f0d138f8dc8cc0a4898'/*@md5 gm_leave_restore_decision*/),
      ('public.gm_movement_leave_verdict(uuid)', 'cc9755eb1b50b820f96b3b45efe3f9f4'/*@md5 gm_movement_leave_verdict*/),
      ('public.gm_movement_event_stamp(text,jsonb,jsonb)', '03e9795f1d6ea14f3f8b2df44534177c'/*@md5 gm_movement_event_stamp*/),
      ('public.gm_note_leave_restore(uuid,text,text,uuid,text)', 'c6f802aceb2615bf87237e1f7a33f6ed'/*@md5 gm_note_leave_restore*/),
      ('public.snapshot_guard_movement()', 'dc5b9fff2e98a6c5739760dba07739a4'/*@md5 snapshot_guard_movement*/),
      ('public.gm_commit_transition(jsonb)', '684d4866deb96384d49fe99c6bc0da22'/*@md5 gm_commit_transition*/),
      ('public.bulk_undo_guard_movement_rows(uuid[],uuid[],boolean,text)', 'a0ac0ccf3dd50f732bf3f724e985c148'/*@md5 bulk_undo*/),
      ('public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)', 'd1c0aead289cb0546dd2f32afe4f4c1f'/*@md5 wrapper_derived*/),
      ('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)', '505283a604b120d6e7d3d09796f0bcb9'/*@md5 bound_derived*/),
      ('public.revert_awol_unverified(uuid)', '56e92bb4555ff2aaccc61952ae6c437f'/*@md5 awol_derived*/),
      ('public.gm_commit_revert_checked(jsonb)', '7172234a6b39a48736e55dda6396f4c5'),
      ('public.licence_grant_reversal_request(uuid,uuid,uuid,boolean,boolean,text,text)', '054413a328a85c8851698a75695eb260'),
      ('public.gm_movement_applied_after(uuid,uuid)', '7fd8a12f0a28db74bec3b25861ed1f3f')) AS t(sig, want)
    LOOP
      IF md5((SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure(r.sig))) IS DISTINCT FROM r.want THEN problems := problems || format('%s body is not the expected one', r.sig); END IF;
    END LOOP;
    -- properties and grants: security, SET clauses, EXECUTE for anon / authenticated / service_role, none for PUBLIC
    FOR r IN SELECT p.oid, v.sig, v.definer, v.cfg, v.auth_ok, v.svc_ok, p.prosecdef, p.proconfig
               FROM (VALUES
                 ('public.gm_dayoff_restore_target(uuid,uuid,uuid,boolean)', false, ARRAY['search_path=public, pg_temp'], true, true),
                 ('public.gm_transfer_undo_keeps_store(uuid,uuid)', false, ARRAY['search_path=public, pg_temp'], true, true),
                 ('public.gm_leave_still_held(uuid,text,uuid)', false, ARRAY['search_path=public, pg_temp'], true, true),
                 ('public.gm_leave_holder_status(uuid,uuid)', false, ARRAY['search_path=public, pg_temp'], true, true),
                 ('public.gm_leave_restore_decision(uuid,text,uuid)', false, ARRAY['search_path=public, pg_temp'], true, true),
                 ('public.gm_movement_leave_verdict(uuid)', false, ARRAY['search_path=public, pg_temp'], true, true),
                 ('public.gm_movement_event_stamp(text,jsonb,jsonb)', false, ARRAY['search_path=public, pg_temp'], false, false),
                 ('public.gm_note_leave_restore(uuid,text,text,uuid,text)', true, ARRAY['search_path=public, pg_temp'], true, true),
                 ('public.snapshot_guard_movement()', true, ARRAY['search_path=public'], false, true),
                 ('public.revert_awol_unverified(uuid)', true, ARRAY['search_path=public'], false, true),
                 ('public.gm_commit_transition(jsonb)', false, ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'], false, false),   -- owner-only (20270128130000)
                 ('public.bulk_undo_guard_movement_rows(uuid[],uuid[],boolean,text)', true, ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'], true, true),   -- DEFINER since 20270128110100
                 ('public.gm_revert_request_restoring_guard(uuid,text,jsonb,jsonb,uuid,uuid,boolean,boolean,text,uuid)', false, ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'], false, true),   -- authenticated revoked by 20270128140200
                 ('public.gm_revert_request_bound(uuid,text,jsonb,jsonb,boolean,text,uuid,uuid)', true, ARRAY['search_path=""', 'lock_timeout=5s'], true, false))
               AS v(sig, definer, cfg, auth_ok, svc_ok) JOIN pg_proc p ON p.oid = to_regprocedure(v.sig)
    LOOP
      IF r.prosecdef IS DISTINCT FROM r.definer THEN problems := problems || format('%s has the wrong security mode', r.sig); END IF;
      IF r.proconfig IS NULL OR NOT (r.proconfig @> r.cfg) THEN problems := problems || format('%s lost a SET clause', r.sig); END IF;
      IF has_function_privilege('anon', r.oid, 'EXECUTE') THEN problems := problems || format('%s is executable by anon', r.sig); END IF;
      IF has_function_privilege('authenticated', r.oid, 'EXECUTE') IS DISTINCT FROM r.auth_ok THEN problems := problems || format('%s authenticated EXECUTE is not %s', r.sig, r.auth_ok); END IF;
      IF has_function_privilege('service_role', r.oid, 'EXECUTE') IS DISTINCT FROM r.svc_ok THEN problems := problems || format('%s service_role EXECUTE is not %s', r.sig, r.svc_ok); END IF;
      IF EXISTS (SELECT 1 FROM pg_proc p2, aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a WHERE p2.oid = r.oid AND a.grantee = 0) THEN problems := problems || format('%s is executable by PUBLIC', r.sig); END IF;
    END LOOP;
    -- the tables and columns
    IF (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = 'public.guard_movement_audit'::regclass AND NOT a.attisdropped AND NOT a.attnotnull
         AND ((a.attname = 'status_seq' AND a.atttypid = 'bigint'::regtype) OR (a.attname = 'leave_source' AND a.atttypid = 'text'::regtype))) <> 2 THEN problems := problems || format('guard_movement_audit.status_seq / leave_source are not two nullable columns of the right types'); END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.guard_movement_audit'::regclass AND conname = 'guard_movement_audit_leave_source_check' AND contype = 'c') THEN problems := problems || format('the leave_source CHECK is missing'); END IF;
    IF NOT has_column_privilege('authenticated', 'public.guard_movement_audit', 'status_seq', 'SELECT') OR NOT has_column_privilege('authenticated', 'public.guard_movement_audit', 'leave_source', 'SELECT') THEN problems := problems || format('authenticated cannot read the new audit columns'); END IF;
    IF (SELECT pg_get_indexdef(i.indexrelid) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'idx_guard_movement_audit_guard' AND i.indrelid = 'public.guard_movement_audit'::regclass) IS DISTINCT FROM
       'CREATE INDEX idx_guard_movement_audit_guard ON public.guard_movement_audit USING btree (((COALESCE(new_row, old_row) ->> ''guard_id''::text)), changed_at)' THEN problems := problems || format('the guard index is missing or differs'); END IF;
    IF (SELECT count(*) FROM public.gm_leave_source_cutover) <> 1 THEN problems := problems || format('the cutover table does not hold exactly one row'); END IF;
    FOR r IN SELECT c.oid, c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN ('gm_leave_restore_note', 'gm_leave_source_cutover') LOOP
      IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = r.oid) THEN problems := problems || format('%s has no RLS', r.relname); END IF;
      IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = r.oid) THEN problems := problems || format('%s has a policy', r.relname); END IF;
      IF has_table_privilege('anon', r.oid, 'SELECT, INSERT, UPDATE, DELETE') OR has_table_privilege('authenticated', r.oid, 'SELECT, INSERT, UPDATE, DELETE') OR has_table_privilege('service_role', r.oid, 'SELECT, INSERT, UPDATE, DELETE')
         OR has_any_column_privilege('anon', r.oid, 'SELECT, INSERT, UPDATE') OR has_any_column_privilege('authenticated', r.oid, 'SELECT, INSERT, UPDATE') OR has_any_column_privilege('service_role', r.oid, 'SELECT, INSERT, UPDATE') THEN problems := problems || format('%s is reachable by a session role', r.relname); END IF;
    END LOOP;
    IF (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.gm_leave_restore_note'::regclass AND contype = 'c') <> 3 OR (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.gm_leave_restore_note'::regclass AND contype = 'p') <> 1 THEN problems := problems || format('the note table lost its primary key or CHECKs'); END IF;
    IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid IN ('public.employees'::regclass, 'public.employees_status_audit'::regclass, 'public.guard_movement_audit'::regclass, 'public.guard_movement_reports'::regclass, 'public.guard_requests'::regclass,
                                                       'public.gm_leave_restore_note'::regclass, 'public.gm_leave_source_cutover'::regclass) AND c.relforcerowsecurity) THEN problems := problems || format('a table the audit trigger reads as its owner has FORCE RLS'); END IF;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'undo_keeps_movement_holders: % postcondition(s) failed:\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_undo_keeps_movement_holders$;
