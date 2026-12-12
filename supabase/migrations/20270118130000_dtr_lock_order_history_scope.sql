-- supabase/migrations/20270118130000_dtr_lock_order_history_scope.sql
-- EW #2968, PR 1a ("lock order + history privacy"). No pay behaviour changes here: this PR fixes a deadlock that already exists on main and a history leak that already exists on
-- main, and closes a direct table read; PR 1b (the closed-pay hold) builds on it and PR 2 is the screen. Plan: ~/claude-notes/plans/2026-12-04-ew-2968-dar-closed-pay-plan.md (Rev 6).
--
-- PROBLEMS (all three exist today):
--  1. DEADLOCK (R1 / Rev 4 P1-2). Every DTR cell INSERT takes the guard-day advisory lock first (dar_claim_lock, via dtr_entries_hand_insert_lock_trg, #2923), then the cell row. Two writers
--     took them the other way round: rederive_dtr_cell (a sound-off soft delete) DELETEs the cell and only then replays the sound-offs (INSERT -> guard-day lock), and resolve_dtr_conflict
--     (the DMC resolver) locks the DAR line and the cell, then UPDATEs the line whose nested apply wants the guard-day lock. Against a DAR writer that holds the guard-day lock and waits for the
--     cell row, each pair is a cycle: 40P01 and one whole transaction lost. rederive_dtr_cell now takes the guard-day lock FIRST; resolve_dtr_conflict takes it right after the DAR line lock
--     and before the cell lock. A third writer closes the same cycle from inside the DAR apply (R1-B1): a claim-unchanged DAR save takes no guard-day lock in its trigger, and
--     dar_apply_entry_to_dtr marked the prior cell (the source-conflict UPDATE) before its upsert asked for the lock: the apply now takes the guard-day lock before it reads the prior cell.
--  2. HISTORY LEAK (R3 / Rev 6 P2-D). dtr_confirmation_audit and sa_coverup_reviews are readable by whoever can read the parent cell, as the cell is NOW. A cell that moves site (today's open-period
--     overwrite of a sound-off cell by another site's DAR line; PR 1b's Count at B; merge_detachment) hands the new site's staff the old site's confirmation actor / timestamps and pay-review
--     notes (the #2763 rule, 20270117100700: the old site's history is never handed to the new site). The two read policies now also test the SITE THE HISTORY ROW WAS RECORDED AT (the new
--     recorded_detachment_id on both tables; the audit row's displayed detachment_id is never read by a policy and never rewritten), and a non-admin reads a row only when: the parent cell is visible AND (it is the reader's own row, OR the cell is still at the
--     recorded site, OR the recorded site is in the reader's scope, OR the recorded site is covered by a window that contains the cell's date). Head SAs (scope = A and B) and the guard's own
--     row keep their history across a move; B's staff do not see A's. The admin tier is unchanged.
--  3. DIRECT READ (Rev 4 P1-5). `authenticated` held SELECT on dtr_source_conflicts behind an admin-tier policy, so any admin-tier user could read the table without the Manhour section gate.
--     SELECT is revoked (the policy stays, inert, for the RLS-batch restore runbook); PR 1b's gated RPCs are the only readers. No app code reads the table with a session client.
--
-- WHAT THIS FILE DOES (checklist order):
--   * md5 pre-checks of the six restated bodies (section 0), then SET LOCAL lock_timeout = '5s'. The functions are restated first (DDL, no table lock); then ONE DO block takes a SHARE ROW EXCLUSIVE lock on dtr_entries and, under it,
--     adds the two stamp columns, sets the audit stamp where it is provable (below) and swaps in the new snapshot_dtr_confirmation body (R2-B5: no cell writer can land an audit row the UPDATE would mis-stamp, or stamp the new site before the
--     new body is live; the lock covers all of it on EVERY apply path: the Supabase CLI adds no BEGIN / COMMIT around a file, so a DO block is the one transaction there, and an apply that sends the file as one transaction holds
--     it to the commit; readers are not blocked; taken BEFORE any other table lock of this file, so a cascading cell delete cannot cross it).
--   * rederive_dtr_cell: L3 first. resolve_dtr_conflict: L3 after the line lock. dar_apply_entry_to_dtr: L3 before the prior cell is read. snapshot_dtr_confirmation: the 'unconfirmed' row is stamped (both columns) with OLD's site (the apply clears confirmed_* in the
--     SAME UPDATE that moves the cell, so NEW.detachment_id is the NEW site: that row closes A's confirmation and belongs to A; B's own history starts with B's own confirm, stamped B as today).
--     sa_coverup_reviews_guard_worked_cell: stamps recorded_detachment_id on INSERT (a payload value is ignored) and keeps OLD on UPDATE (an edit never moves a review to the new site) unless
--     merge_detachment sets ew.review_site_relabel. merge_detachment: moves the cells FIRST, then re-points the stamps src -> dst (R1-B5 / B6), then deletes src.
--   * the locked DO block: sa_coverup_reviews.recorded_detachment_id and dtr_confirmation_audit.recorded_detachment_id (no FKs; the review column is NULL on every existing row, the audit column only where provable; detachment_id, which the admin audit log and its CSV show, is never touched), the new snapshot body (all before the review trigger is replaced), the two read policies.
--   * REVOKE SELECT ON dtr_source_conflicts FROM authenticated; the "side tables follow the parent" comments; lib/dmc/placeholder-history-inventory.json seenBy (service).
--   * postconditions (catalog proof), then the ROLLBACK block below.
--
-- LOCK ORDER (the whole picture, lowest first; `*` = re-entry, no new wait; leaf writes (audit_log, admin_notifications, notifications, dtr_confirmation_audit inserts) wait on nothing):
--   L0 sound-off per-SA, then per-guard advisory locks · L1 `dtr_resolve:` site-date advisory lock (the two resolvers only, one key or two ascending) · L2 `dar_entries` row(s)
--   L3 guard-day advisory `dar_claim:` (two keys ascending) · L4 clash row · L5 #2923's holder line, NOWAIT · L6 this guard-day's cell (FOR UPDATE / FOR SHARE / write)
--   L6+ other guards' cells at (NEW site, d), locked by the flag-recompute trigger after the write · L7 `detachments FOR SHARE` sorted, then pay-membership SHARED · L8 the open hold row (1b)
--    #  path                                         sequence
--    1  DAR save, claim changes                      L2 -> [peek L2(A)] -> L3 (1-2 keys) -> [move: L4 -> L5 -> L6 -> L7] -> apply: L3* -> L6 -> L7 -> L8 -> [overwrite: L6+ (B,d)]
--    2  DAR save, claim unchanged                    L2 -> apply: L3 (THIS PR: first, before the prior cell is read) -> L6 (conflict record) -> L7 -> L8 -> [L6+]
--    3  DAR delete                                   L2 -> L3 (predelete) -> reconcile: [exception => return] / branch 1 apply(other) as #2 with L3* / branch 2: L6 delete -> #10 with L3*
--    4  DAR release by update                        L2 -> L3 (sync) -> reconcile as #3 -> apply(NEW): L3* -> L6 -> L7 -> L8 -> [L6+]
--    5  #2923 move                                   as #1, then L6+ (B,d) after B's write
--    6  resolver (1b)                                read hold -> L1 (A,d),(B,d) asc -> L2 -> L3 -> L6 -> L7 (A,B) -> L8 -> Keep: UPDATE line / Count: apply -> L6+ (B,d) -> audit + notice
--    7  DMC resolve_dtr_conflict (THIS PR)           L1 -> L2 -> L3 (new) -> L6 -> UPDATE line (L2* L3*) -> apply: L3* L6* -> [cell at another site: L7 -> L8] -> L6+ (B,d)
--    8  sound-off start / end / day-off              [L0] -> L3 (INSERT trigger) -> L6 -> L6+ (site,d) [Day-Off leaving a post: + L6+ (old post,d)]
--    9  sound-off refused on a DAR-owned day        [L0] -> L6
--   10  rederive_dtr_cell (THIS PR)                  [L0] -> L3 (new, first) -> L6 delete -> replay as #8 (L3*) -> [1b tail: L7 (B) -> apply insert at B under L3 -> L6+ (B,d)]
--   11  rebuild over two dates / neighbourhood       [L0] -> per date: L3(d) -> L6(d) -> L6+
--   12  hand insert / hand edit / admin delete       L3 -> L6 -> L6+ / L6 -> L6+ / L6 (then recompute_dtr_flags in its own transaction)
--   13  review save (setCoverupReview upsert)        L6 FOR SHARE (the review trigger: a BEFORE INSERT row trigger fires before the conflict arbitration) -> review row
--   14  bulk confirm (lib/dtr-actions.ts)            L6 on many cells in scan order, no L3; no L6+ (confirmed_* is not in the flag trigger's column list); snapshot insert
--   15  merge_detachment (THIS PR)                   L0 per guard ascending -> detachments(src) FOR UPDATE -> cells UPDATE (L6 on many, each then L6+ (dst,d)) -> review rows -> audit stamps -> sound-offs UPDATE (its rebuild: L3 -> L6*, residual (c))
--   16  period write                                 pay-membership EXCLUSIVE -> payroll_periods
--   17  1b rollback                                  pay-membership EXCLUSIVE -> dtr_source_conflicts SHARE ROW EXCLUSIVE
--   18  1a rollback (below)                          function and policy DDL under lock_timeout (refuses while 1b is live)
--   Why there is no cycle: L8 is only taken under L3 for the same guard-day and after L7, so no cycle passes through a hold; L1 is taken only by the two resolvers and before L2; every listed path climbs
--   from L0 to L8 (#15's sound-off rebuild apart: residual (c)) and re-entries never wait; a missing cell is covered because every cell INSERT takes L3 and rederive takes L3 before its DELETE; reviews:
--   #13 takes the cell (SHARE) and then the review row, and #15 takes the cells before the review rows, so neither waits on the other the other way round (R1-B6). The stamp race (R1-B5): #15 holds
--   every moved cell before it re-points the stamps, so a confirmation or a first review landing after the move stamps dst, and one that landed before it is re-pointed by the stamp UPDATEs.
-- RESIDUALS (liveness only: 40P01 aborts ONE whole transaction and changes no data; DAR writers retry once, PR 2's resolver says "try again"; not filed as issues):
--   (a) L6+: two writers at the same site-date whose recompute UPDATEs cross (since migration 022): includes Count at B against a sound-off that moves another guard into B, and #14 against a
--       multi-row #1/#2. The two resolvers avoid it among themselves through L1.
--   (b) #11 (a rebuild over two dates) against a two-key guard-day sync of the same guard over the same two dates.
--   (c) #15 against a DAR writer that holds L6 and waits at L7 on detachments(src); and #15's sound-off UPDATE, whose rebuild takes L3 AFTER the merge holds the cells (the order main's merge already had:
--       its replay INSERT took the lock after the cell), against a claim-changing DAR save that holds L3 and waits for a cell the merge holds (R1-F2). merge_detachment is a manual service-role tool that
--       already says "run it again".
--   Related, NOT fixed here (outside #2968): the flag trigger recomputes only NEW's site on a move, so the OLD site's flags (for example duplicate_soundoff) stay stale after any cross-site overwrite
--   or #2923 move: filed as #3014.
--
-- LEGACY HISTORY (OWNER DECISION 2026-12-04: no inferred site for legacy history; R3-B1, R3-B2, R3-B3, R3-F1). Rows written before this migration get NO site worked out from timestamps. Every such rule (the cell's updated_at against
--   the review's noted_at or the row's audited_at; pairing an 'unconfirmed' row with an earlier 'confirmed' one; rewriting a deleted-site stamp to the cell's current site) was shown to hand one site's history to another when two writes
--   share a transaction clock, a DAR transaction commits after a review it started before, or noted_at is reset by a later edit, and the cell's own history (a DAR line rewritten in place, a merge) leaves no trace to prove otherwise.
--   Reviews: sa_coverup_reviews.recorded_detachment_id is NULL on every row that exists today (no backfill statement). New reviews are stamped by the trigger; an edit of an old review keeps NULL.
--   Audit rows: the displayed dtr_confirmation_audit.detachment_id (the admin audit log page and its CSV show it as the site name) is NEVER rewritten (R4-B1). The policies read the NEW recorded_detachment_id instead, set
--   only where the old trigger wrote the site at the event and it is provably that event's site: a 'confirmed' row naming a site that still exists (the confirm writers change nothing but confirmed_by / confirmed_at,
--   so NEW.detachment_id at that UPDATE is the confirmed site, and nothing rewrote it since). It stays NULL on every other legacy row: every 'unconfirmed' row (the old trigger stamped it with the site the cell had just moved TO,
--   or the cell's then-current site: the row cannot say which), and a 'confirmed' row naming a site that no longer exists (merged away before this migration). A NULL recorded_detachment_id matches no site arm of the policies:
--   such a row is readable by the admin tier and by the cell's own guard (the policies' own-row arm), not by site staff; so the cost is that site staff no longer read a legacy 'unconfirmed' row or a merged-away site's legacy
--   confirmation. Rows written from here on are stamped exactly (both columns).
--   ROLLBACK WINDOW (R7-B1): the rollback keeps merge_detachment (the body of section 6, below), so a merge A -> B while rolled back still re-points both recorded_detachment_id stamps and the audit detachment_id
--   from A to B, and the re-apply has nothing to repair: every non-NULL stamp already names a live site. (The pre-1a merge_detachment would leave the stamps on the deleted A, with no record of where they went.)
--
-- PRE-CHECK ON PRODUCTION (read-only: supabase db query --read-only --remote=<ref>; the DO block in section 0 refuses anything else, "nothing changed"):
--   select p.oid::regprocedure, md5(p.prosrc) from pg_proc p where p.pronamespace = 'public'::regnamespace
--      and p.proname in ('rederive_dtr_cell','resolve_dtr_conflict','snapshot_dtr_confirmation','sa_coverup_reviews_guard_worked_cell','merge_detachment','dar_apply_entry_to_dtr') order by 1;
--      -- rederive_dtr_cell 550ef4b50daf06ddbba02e4229674bbb · resolve_dtr_conflict 520ed3f738c0eb186bf746c9e917a8fc · snapshot_dtr_confirmation cd9ced8bcf7d7af4143797a9c7b92486
--      -- sa_coverup_reviews_guard_worked_cell 679ca9863a84662db088a9610c071f14 · merge_detachment d937076e1edfc025cfb304357cb18cec · dar_apply_entry_to_dtr c10063e56eacb128630718da19cf7165  (a stack that has main's migrations and nothing newer)
--   select tablename, policyname, cmd from pg_policies where schemaname = 'public' and tablename in ('dtr_confirmation_audit','sa_coverup_reviews','dtr_source_conflicts') order by 1, 2;
--      -- dtr_confirmation_audit: "dtr_confirmation_audit: authenticated read" · sa_coverup_reviews: sa_coverup_reviews_admin_write (ALL), sa_coverup_reviews_read · dtr_source_conflicts: dtr_source_conflicts_admin_read
--   -- audit rows whose recorded_detachment_id stays NULL (counts go in the PR body; detachment_id is untouched on every row): every 'unconfirmed' row, and a 'confirmed' row naming a site that no longer exists:
--   select count(*) filter (where a.action = 'unconfirmed' and a.detachment_id is not null) as unconfirmed_not_stamped,
--          count(*) filter (where a.action = 'confirmed' and a.detachment_id is not null and not exists (select 1 from public.detachments d where d.id = a.detachment_id)) as confirmed_deleted_site_not_stamped,
--          count(*) filter (where a.action = 'confirmed' and a.detachment_id is not null and exists (select 1 from public.detachments d where d.id = a.detachment_id)) as confirmed_stamped,
--          count(*) filter (where a.detachment_id is null) as no_site_at_all
--     from public.dtr_confirmation_audit a;
--   -- reviews: every existing row is NULL-stamped (no site-based read) after this migration:
--   select count(*) from public.sa_coverup_reviews;
--
-- ROLLBACK (ONE transaction. Rolling 1a back REOPENS the history leak and the rederive / DMC-resolver deadlock above. 1a cannot roll back alone while 1b is live: 1b's apply and rederive assume
--   rederive takes L3 first (the pre-1a rederive would bring the cycle back), 1b's rederive carries the P1-B tail, and Count at B relies on these policies so that A's history is not handed to B.)
--   begin;
--   set local lock_timeout = '5s';
--   do $rb$ begin
--     if to_regprocedure('public.dar__hold_closed_cell(public.dtr_entries, public.dar_entries, numeric, text, uuid)') is not null then raise exception 'roll back 1b first'; end if;
--   end $rb$;
--   -- 1. re-run the CREATE OR REPLACE statements of the pre-1a bodies, verbatim, each with the REVOKE / GRANT lines under it in its own migration (merge_detachment is NOT restored: see "Kept on purpose"):
--   --      rederive_dtr_cell            20261008190000_dar_source_of_truth.sql          (md5 550ef4b50daf06ddbba02e4229674bbb)
--   --      resolve_dtr_conflict         20261008190000_dar_source_of_truth.sql          (md5 520ed3f738c0eb186bf746c9e917a8fc)
--   --      snapshot_dtr_confirmation    20260506100000_dtr_confirmation_audit.sql       (md5 cd9ced8bcf7d7af4143797a9c7b92486)
--   --      sa_coverup_reviews_guard_worked_cell  20270117100700_dayoff_replaces_cell_scope.sql (md5 679ca9863a84662db088a9610c071f14)
--   --      dar_apply_entry_to_dtr       20270101140000_dtr_hours_overflow_clamp.sql     (md5 c10063e56eacb128630718da19cf7165)
--   -- 2. the two read policies back to "parent visible" (20261201100100 section 3):
--   alter policy "dtr_confirmation_audit: authenticated read" on public.dtr_confirmation_audit
--     using ((select public.is_active_user()) and ((select public.is_admin_tier()) or exists (select 1 from public.dtr_entries p where p.id = dtr_confirmation_audit.dtr_entry_id)));
--   alter policy "sa_coverup_reviews_read" on public.sa_coverup_reviews
--     using ((select public.is_active_user()) and ((select public.is_admin_tier()) or exists (select 1 from public.dtr_entries p where p.id = sa_coverup_reviews.dtr_entry_id)));
--   -- 3. the table read:
--   grant select on public.dtr_source_conflicts to authenticated;
--   commit;
--   Kept on purpose: BOTH recorded_detachment_id columns (dtr_confirmation_audit and sa_coverup_reviews) and merge_detachment as THIS file restates it (section 6; R7-B1). The stamps the new trigger wrote
--   for 'unconfirmed' audit rows cannot be rebuilt (the forward block below stamps only 'confirmed' rows), so dropping the column would lose them for good (R5-B1). Keeping them costs nothing: the restored pre-1a policies
--   test only that the parent cell is visible and read no stamp, the restored snapshot body does not write it, and no other reader uses it (20270117100700 only tests that an audit row EXISTS).
--   Why merge_detachment stays: the pre-1a body (20270117100600) knows neither stamp, so a merge A -> B in the rollback window would leave both stamps on the deleted A with no record of where they went, and B's staff
--   could never read that history again. The section 6 body differs from 20270117100600 ONLY by the stamp re-point statements (the review UPDATE under ew.review_site_relabel, the two audit UPDATEs); it reads and writes only
--   objects the rollback keeps (the two columns), the restored pre-1a review trigger neither sets the flag nor touches recorded_detachment_id, and no restored trigger sits on dtr_confirmation_audit, so a merge in the window
--   re-points both stamps and the audit detachment_id to B exactly as it does before the rollback. The re-apply therefore has nothing to repair: the forward block only fills NULL stamps ('confirmed' rows written
--   while rolled back carry none) and keeps every other stamp already there, so a later roll-forward is safe. merge_detachment's md5 is the second accepted value of its section 0 check, so the re-apply is not refused.
--   sa_coverup_reviews has no displayed site column. This migration rewrote no dtr_confirmation_audit.detachment_id of an existing row (R4-B1). There is no review stamp to restore: the migration wrote none for existing rows.

set local lock_timeout = '5s';

-- 0. Guard: restate the six functions only over the bodies this file was written against, and only when both policies are the ones section 3 rewrites.
do $pre$
declare
  v_fn   record;
  v_md5  text;
  v_n    int;
begin
  for v_fn in
    select * from (values
      ('rederive_dtr_cell',                     '550ef4b50daf06ddbba02e4229674bbb', null),
      ('resolve_dtr_conflict',                  '520ed3f738c0eb186bf746c9e917a8fc', null),
      ('snapshot_dtr_confirmation',             'cd9ced8bcf7d7af4143797a9c7b92486', null),
      ('sa_coverup_reviews_guard_worked_cell',  '679ca9863a84662db088a9610c071f14', null),
      -- merge_detachment: the pre-1a body, or this file's own body (md5 6a8281471d52c771ca0a9f2b3954cab0: a re-apply after the rollback, which keeps it; R7-B1)
      ('merge_detachment',                      'd937076e1edfc025cfb304357cb18cec', '6a8281471d52c771ca0a9f2b3954cab0'),
      ('dar_apply_entry_to_dtr',                'c10063e56eacb128630718da19cf7165', null)) as t(name, want, want_again)
  loop
    select count(*), max(md5(p.prosrc)) into v_n, v_md5 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = v_fn.name;
    if v_n <> 1 or (v_md5 is distinct from v_fn.want and v_md5 is distinct from v_fn.want_again) then
      raise exception 'dtr_lock_order: % is missing, overloaded or not the body this migration was written against (md5 %, expected %): nothing changed', v_fn.name, v_md5, v_fn.want;
    end if;
  end loop;
  if (select count(*) from pg_policies where schemaname = 'public'
       and (tablename, policyname) in (('dtr_confirmation_audit', 'dtr_confirmation_audit: authenticated read'), ('sa_coverup_reviews', 'sa_coverup_reviews_read'))) <> 2 then
    raise exception 'dtr_lock_order: a history read policy is missing or renamed: nothing changed';
  end if;
end
$pre$;

-- 1. rederive_dtr_cell: 20261008190000 verbatim except the guard-day lock first (marked #2968).
CREATE OR REPLACE FUNCTION public.rederive_dtr_cell(p_guard_id uuid, p_work_date date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_manual timestamptz;
  v_status text;
  r RECORD;
BEGIN
  IF p_work_date IS NULL THEN RETURN; END IF;

  -- #2968 (lock order, L3 first): the guard-day lock BEFORE the cell is read or removed, the order every cell INSERT takes it (guard-day, then cell).
  -- Without it this function held the cell row and only then asked for the lock in its replay, against a DAR writer that held the lock and waited for the row: 40P01.
  PERFORM public.dar_claim_lock(p_guard_id, p_work_date);

  SELECT manually_edited_at, status INTO v_manual, v_status
    FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date;
  IF v_manual IS NOT NULL OR v_status IN ('leave', 'absent') THEN RETURN; END IF;

  DELETE FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date
     AND source = 'soundoff' AND manually_edited_at IS NULL
     AND NOT public.dar_owns_hours(detachment_id, work_date);

  FOR r IN
    SELECT g.guard_id, g.store_id, g.detachment_id, g.shift, g.type,
           g.submitted_at, g.hours_rendered
      FROM public.guard_soundoffs g
     WHERE g.guard_id = p_guard_id
       AND g.deleted_at IS NULL
       AND public.soundoff_work_date(g.guard_id, g.type, g.submitted_at) = p_work_date
     ORDER BY g.submitted_at ASC
  LOOP
    PERFORM public.apply_soundoff_to_dtr(
      r.guard_id, r.store_id, r.detachment_id, r.shift, r.type,
      r.submitted_at, r.hours_rendered);
  END LOOP;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.rederive_dtr_cell(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.rederive_dtr_cell(uuid, date) TO service_role;

-- 2. resolve_dtr_conflict: 20261008190000 verbatim except the guard-day lock right after the DAR-line lock (marked #2968).
CREATE OR REPLACE FUNCTION public.resolve_dtr_conflict(
  p_guard_id uuid, p_work_date date, p_detachment_id uuid, p_dar_entry_id uuid,
  p_choice text, p_actor uuid, p_expected jsonb, p_note text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $function$
DECLARE
  v_n       integer;
  v_dar     public.dar_entries%ROWTYPE;
  v_cell    public.dtr_entries%ROWTYPE;
  v_s       record;
  v_present boolean;
  v_id      uuid;
BEGIN
  IF p_choice IS NULL OR p_choice NOT IN ('keep_dar', 'use_soundoff') THEN
    RAISE EXCEPTION 'Unknown choice: %', p_choice USING ERRCODE = '22023';
  END IF;
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'An actor is required.' USING ERRCODE = '22023';
  END IF;
  IF p_guard_id IS NULL OR p_work_date IS NULL OR p_detachment_id IS NULL THEN
    RAISE EXCEPTION 'A guard, a date and a site are required.' USING ERRCODE = '22023';
  END IF;

  -- Serialise every resolve at this (site, date) BEFORE taking any row lock.
  -- trg_dtr_recompute_flags re-flags EVERY cell at (site, date), so two resolves
  -- for different guards would otherwise lock-cycle (Decision 16). A forged site
  -- only takes a lock it then fails on (42501 below).
  PERFORM pg_advisory_xact_lock(
    hashtextextended('dtr_resolve:' || p_detachment_id::text || ':' || p_work_date::text, 0));

  PERFORM 1 FROM public.dar_entries e
   WHERE e.guard_id = p_guard_id AND e.work_date = p_work_date
     AND e.draft_or_submitted <> 'draft'
     AND public.dar_code_propagates_to_dtr(e.status_code)
   FOR UPDATE;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n = 0 THEN
    RAISE EXCEPTION 'There is no submitted DAR entry for this guard on this date.' USING ERRCODE = 'P0001';
  ELSIF v_n > 1 THEN
    RAISE EXCEPTION 'This guard is on % DAR entries for this date. Fix it in the DAR first.', v_n USING ERRCODE = 'P0001';
  END IF;

  -- #2968 (lock order, L3 after the line lock): the guard-day lock, ahead of the cell lock below. The UPDATE of the line further down runs the DAR trigger, whose
  -- nested apply takes this lock on its way to the cell; a sound-off rebuild takes it first, then the cell. Taking it here keeps one order: line, guard-day, cell.
  PERFORM public.dar_claim_lock(p_guard_id, p_work_date);

  SELECT * INTO v_dar FROM public.dar_entries e
   WHERE e.guard_id = p_guard_id AND e.work_date = p_work_date
     AND e.draft_or_submitted <> 'draft'
     AND public.dar_code_propagates_to_dtr(e.status_code);

  IF v_dar.detachment_id IS DISTINCT FROM p_detachment_id THEN
    RAISE EXCEPTION 'This DAR entry belongs to another site.' USING ERRCODE = '42501';
  END IF;
  IF v_dar.id IS DISTINCT FROM p_dar_entry_id THEN
    RAISE EXCEPTION 'This cell changed while you were looking.' USING ERRCODE = 'EWT01';
  END IF;
  IF NOT public.dar_owns_hours(v_dar.detachment_id, p_work_date) THEN
    RAISE EXCEPTION 'This site does not take hours from the DAR on this date.' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_cell FROM public.dtr_entries
   WHERE guard_id = p_guard_id AND work_date = p_work_date
   FOR UPDATE;
  -- A DAR claim at an owned date always has a cell; none means it moved under us.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This cell changed while you were looking.' USING ERRCODE = 'EWT01';
  END IF;

  SELECT * INTO v_s
    FROM public.soundoff_sessions_for(ARRAY[v_dar.detachment_id], p_work_date, p_work_date) x
   WHERE x.guard_id = p_guard_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'There is no sound-off for this guard on this date.' USING ERRCODE = 'P0001';
  END IF;

  IF (p_expected->>'cell_updated_at')::timestamptz IS DISTINCT FROM v_cell.updated_at
     OR (p_expected->>'start_at')::timestamptz IS DISTINCT FROM v_s.start_at
     OR (p_expected->>'end_at')::timestamptz   IS DISTINCT FROM v_s.end_at
     OR COALESCE((p_expected->>'is_day_off')::boolean, false) IS DISTINCT FROM v_s.is_day_off
     OR (p_expected->>'hours')::numeric IS DISTINCT FROM v_s.hours_rendered THEN
    RAISE EXCEPTION 'This cell changed while you were looking.' USING ERRCODE = 'EWT01';
  END IF;

  IF p_choice = 'use_soundoff' THEN
    IF NOT v_s.is_day_off AND (v_s.start_at IS NULL OR v_s.end_at IS NULL) THEN
      RAISE EXCEPTION 'The sound-off is incomplete (it needs both a start and an end).' USING ERRCODE = 'P0001';
    END IF;
    IF NOT v_s.is_day_off AND v_s.end_at <= v_s.start_at THEN
      RAISE EXCEPTION 'These sound-offs don''t make a valid shift (the end is not after the start). Keep the DAR or edit it in the DAR.' USING ERRCODE = 'P0001';
    END IF;
    -- Hand-corrected cells keep their hours (owner decision 2026-10-07); the DMC
    -- never offers a conflict on them, this is the backstop (Decision 23).
    IF v_cell.manually_edited_at IS NOT NULL THEN
      RAISE EXCEPTION 'This cell was corrected by hand and keeps its hours.' USING ERRCODE = 'P0001';
    END IF;
    SELECT c.counts_as_present INTO v_present FROM public.dar_status_codes c WHERE c.code = v_dar.status_code;
    UPDATE public.dar_entries SET
      status_code = CASE WHEN v_s.is_day_off THEN 'day_off'
                         WHEN v_present IS TRUE THEN dar_entries.status_code
                         ELSE 'present' END,
      time_in            = CASE WHEN v_s.is_day_off THEN NULL ELSE v_s.start_at END,
      time_out           = CASE WHEN v_s.is_day_off THEN NULL ELSE v_s.end_at END,
      time_from_schedule = false,
      updated_by_user_id = p_actor,
      draft_or_submitted = CASE WHEN dar_entries.draft_or_submitted IN ('submitted', 'amended')
                                THEN 'amended' ELSE dar_entries.draft_or_submitted END
    WHERE dar_entries.id = v_dar.id;
  END IF;

  -- Detector, not a lock: a second claim that COMMITTED before this statement
  -- (the duplicate-guard rule is app-side, not a DB constraint) is refused
  -- here rather than resolving half a picture. A claim that commits after
  -- this recount is not prevented; the next page load shows the cell as the
  -- blocked "on 2 DAR entries" view, and resolve refuses it from then on.
  SELECT count(*) INTO v_n FROM public.dar_entries e
   WHERE e.guard_id = p_guard_id AND e.work_date = p_work_date
     AND e.draft_or_submitted <> 'draft'
     AND public.dar_code_propagates_to_dtr(e.status_code);
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'This guard is now on % DAR entries for this date. Fix it in the DAR first.', v_n USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.dtr_conflict_resolutions
    (guard_id, work_date, detachment_id, dar_entry_id, choice, note,
     dar_snapshot, soundoff_snapshot, resolved_by)
  VALUES
    (p_guard_id, p_work_date, v_dar.detachment_id, v_dar.id, p_choice, NULLIF(btrim(p_note), ''),
     jsonb_build_object('status', v_cell.status, 'time_in', v_cell.time_in, 'time_out', v_cell.time_out,
                        'hours', COALESCE(v_cell.hours_rendered, v_cell.hours_worked)),
     jsonb_build_object('kind', CASE WHEN v_s.is_day_off THEN 'day_off' ELSE 'session' END,
                        'start_at', v_s.start_at, 'end_at', v_s.end_at, 'hours', v_s.hours_rendered),
     p_actor)
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('resolution_id', v_id, 'dar_entry_id', v_dar.id);
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.resolve_dtr_conflict(uuid, date, uuid, uuid, text, uuid, jsonb, text) TO service_role;

-- 2b. dar_apply_entry_to_dtr: 20270101140000 verbatim except the guard-day lock before the prior cell is read (marked #2968 R1-B1), then the same service_role-only grant.
CREATE OR REPLACE FUNCTION public.dar_apply_entry_to_dtr(d dar_entries)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_counts_as_present boolean;
  v_dtr_status        text;
  v_propagates        boolean;
  v_prescribed        numeric;
  v_hours             numeric;
  v_duty_end          timestamptz;
  v_prior             public.dtr_entries;
  v_new_status        text;
BEGIN
  IF d.guard_id IS NULL OR d.draft_or_submitted = 'draft' THEN
    RETURN;
  END IF;

  SELECT counts_as_present, dtr_status, propagates_to_dtr
    INTO v_counts_as_present, v_dtr_status, v_propagates
  FROM public.dar_status_codes
  WHERE code = d.status_code;

  -- BORROWED: the guard is at another detachment today and THAT site's DAR owns
  -- their dtr_entries row. Writing anything here would overwrite real hours with
  -- this site's guess. Also the unknown-code path (no row -> NULL).
  IF v_propagates IS NULL OR NOT v_propagates THEN
    RETURN;
  END IF;

  IF v_counts_as_present IS NULL THEN
    RETURN;
  END IF;

  -- A present row with no time in writes nothing (see the final branch), so it
  -- must not raise a conflict either — a write that never happens cannot have
  -- overwritten anything. performDarSubmit refuses this shape by name anyway.
  IF v_counts_as_present AND d.time_in IS NULL THEN
    RETURN;
  END IF;

  -- What this row is about to assert, so a conflict record can state both sides.
  IF NOT v_counts_as_present THEN
    v_hours := 0;
    v_new_status := v_dtr_status;
  ELSE
    v_new_status := 'present';
    IF d.time_out IS NOT NULL THEN
      v_hours := ROUND(EXTRACT(EPOCH FROM (d.time_out - d.time_in)) / 3600.0, 2);
      -- Past numeric(5,2) the span is unstorable: leave it uncredited (NULL), never the column maximum.
      IF v_hours > 999.99 THEN v_hours := NULL; END IF;
    ELSE
      v_hours := NULL;
    END IF;
  END IF;

  -- #2968 R1-B1 (lock order, L3 before the cell): the guard-day lock BEFORE the prior cell is read or marked. A claim-UNCHANGED DAR save (a line that only adds times) takes no guard-day lock
  -- in its trigger, and the source-conflict record below UPDATEs the cell row (L6) before the upsert's INSERT trigger asks for the lock; a sound-off rebuild takes the lock first, then the
  -- cell: a cycle (40P01). Re-entry on a claim-changing save, which already holds it, waits on nothing.
  PERFORM public.dar_claim_lock(d.guard_id, d.work_date);

  SELECT * INTO v_prior
  FROM public.dtr_entries
  WHERE guard_id = d.guard_id AND work_date = d.work_date;

  IF FOUND THEN
    -- A deliberate human correction, with a reason code and an editor. The DAR
    -- does not get to erase it silently; record what it wanted instead.
    IF v_prior.manually_edited_at IS NOT NULL THEN
      PERFORM public.dtr_record_source_conflict(
        v_prior, 'dar', 'kept_prior', d.time_in, d.time_out, v_hours, v_new_status);
      RETURN;
    END IF;

    IF v_prior.source IS DISTINCT FROM 'dar' THEN
      PERFORM public.dtr_record_source_conflict(
        v_prior, 'dar', 'overwritten', d.time_in, d.time_out, v_hours, v_new_status);
    END IF;
  END IF;

  IF NOT v_counts_as_present THEN
    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, status, hours_worked, source, time_from_schedule)
    VALUES
      (d.guard_id, d.detachment_id, d.work_date,
       v_dtr_status,
       0, 'dar', false)
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      status             = EXCLUDED.status,
      detachment_id      = EXCLUDED.detachment_id,
      time_in            = NULL,
      time_out           = NULL,
      hours_worked       = 0,
      hours_rendered     = NULL,
      is_extension       = false,
      is_undertime       = false,
      source             = 'dar',
      time_from_schedule = false,
      confirmed_by       = CASE WHEN public.dtr_entries.source = 'dar'
                                 AND public.dtr_entries.status IS NOT DISTINCT FROM EXCLUDED.status
                                 AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                                 AND public.dtr_entries.time_in IS NULL
                                 AND public.dtr_entries.time_out IS NULL
                                 AND public.dtr_entries.hours_worked IS NOT DISTINCT FROM 0
                                 AND public.dtr_entries.hours_rendered IS NULL
                            THEN public.dtr_entries.confirmed_by ELSE NULL END,
      confirmed_at       = CASE WHEN public.dtr_entries.source = 'dar'
                                 AND public.dtr_entries.status IS NOT DISTINCT FROM EXCLUDED.status
                                 AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                                 AND public.dtr_entries.time_in IS NULL
                                 AND public.dtr_entries.time_out IS NULL
                                 AND public.dtr_entries.hours_worked IS NOT DISTINCT FROM 0
                                 AND public.dtr_entries.hours_rendered IS NULL
                            THEN public.dtr_entries.confirmed_at ELSE NULL END,
      updated_at         = now();
    RETURN;
  END IF;

  IF d.time_in IS NOT NULL AND d.time_out IS NOT NULL THEN
    v_prescribed := public.prescribed_hours_for_shift(d.detachment_id, d.work_date, d.shift);
    v_duty_end   := public.duty_end_for_shift(d.detachment_id, d.work_date, d.shift);

    INSERT INTO public.dtr_entries
      (guard_id, detachment_id, work_date, time_in, time_out, status, shift,
       hours_worked, hours_rendered, is_extension, is_undertime, source,
       time_from_schedule)
    VALUES
      (d.guard_id, d.detachment_id, d.work_date, d.time_in, d.time_out,
       'present', d.shift, v_hours, v_hours,
       public.dtr_is_extension(v_hours, v_prescribed, d.time_in, d.time_out, v_duty_end),
       COALESCE(v_prescribed IS NOT NULL AND v_hours < v_prescribed, false),
       'dar', d.time_from_schedule)
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in            = EXCLUDED.time_in,
      time_out           = EXCLUDED.time_out,
      status             = 'present',
      detachment_id      = EXCLUDED.detachment_id,
      shift              = EXCLUDED.shift,
      hours_worked       = EXCLUDED.hours_worked,
      hours_rendered     = EXCLUDED.hours_rendered,
      is_extension       = EXCLUDED.is_extension,
      is_undertime       = EXCLUDED.is_undertime,
      source             = 'dar',
      time_from_schedule = EXCLUDED.time_from_schedule,
      confirmed_by       = CASE WHEN public.dtr_entries.source = 'dar'
                                 AND public.dtr_entries.status = 'present'
                                 AND public.dtr_entries.time_in  IS NOT DISTINCT FROM EXCLUDED.time_in
                                 AND public.dtr_entries.time_out IS NOT DISTINCT FROM EXCLUDED.time_out
                                 AND public.dtr_entries.shift    IS NOT DISTINCT FROM EXCLUDED.shift
                                 AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                                 AND public.dtr_entries.hours_worked  IS NOT DISTINCT FROM EXCLUDED.hours_worked
                                 AND public.dtr_entries.hours_rendered IS NOT DISTINCT FROM EXCLUDED.hours_rendered
                            THEN public.dtr_entries.confirmed_by ELSE NULL END,
      confirmed_at       = CASE WHEN public.dtr_entries.source = 'dar'
                                 AND public.dtr_entries.status = 'present'
                                 AND public.dtr_entries.time_in  IS NOT DISTINCT FROM EXCLUDED.time_in
                                 AND public.dtr_entries.time_out IS NOT DISTINCT FROM EXCLUDED.time_out
                                 AND public.dtr_entries.shift    IS NOT DISTINCT FROM EXCLUDED.shift
                                 AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                                 AND public.dtr_entries.hours_worked  IS NOT DISTINCT FROM EXCLUDED.hours_worked
                                 AND public.dtr_entries.hours_rendered IS NOT DISTINCT FROM EXCLUDED.hours_rendered
                            THEN public.dtr_entries.confirmed_at ELSE NULL END,
      updated_at         = now();
    RETURN;
  END IF;

  -- time_in only (a DAR filed mid-shift).
  INSERT INTO public.dtr_entries
    (guard_id, detachment_id, work_date, time_in, status, shift, source,
     time_from_schedule)
  VALUES
    (d.guard_id, d.detachment_id, d.work_date, d.time_in,
     'present', d.shift, 'dar', d.time_from_schedule)
  ON CONFLICT (guard_id, work_date) DO UPDATE SET
    time_in            = EXCLUDED.time_in,
    detachment_id      = EXCLUDED.detachment_id,
    shift              = EXCLUDED.shift,
    -- At a DAR-owned date the DAR asserts the guard is present. At a non-owned
    -- date keep the live behaviour: this branch never touched status (a leave or
    -- day_off cell stays so — Decision 20).
    status             = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN 'present' ELSE public.dtr_entries.status END,
    -- At a DAR-owned date the DAR is the whole truth for the cell: a start-only
    -- DAR clears the earlier out/hours. At a non-owned date the old merge stays
    -- on every submission (a mid-shift DAR keeps a sound-off out-time). Not keyed
    -- on source: after the first merge the cell is source='dar' too.
    time_out           = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN NULL ELSE public.dtr_entries.time_out END,
    hours_worked       = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN NULL ELSE public.dtr_entries.hours_worked END,
    hours_rendered     = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN NULL ELSE public.dtr_entries.hours_rendered END,
    is_extension       = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN false ELSE public.dtr_entries.is_extension END,
    is_undertime       = CASE WHEN public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date)
                              THEN false ELSE public.dtr_entries.is_undertime END,
    source             = 'dar',
    time_from_schedule = EXCLUDED.time_from_schedule,
    -- Unchanged = same start/shift/site AND nothing this write clears: at an
    -- owned date the out-time is cleared, so the old one must already be NULL;
    -- at a non-owned date the merged out/hours are kept, so they cannot change.
    confirmed_by       = CASE WHEN public.dtr_entries.source = 'dar'
                               AND public.dtr_entries.status = 'present'
                               AND public.dtr_entries.time_in IS NOT DISTINCT FROM EXCLUDED.time_in
                               AND (public.dtr_entries.time_out IS NULL
                                    OR NOT public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date))
                               AND public.dtr_entries.shift IS NOT DISTINCT FROM EXCLUDED.shift
                               AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                          THEN public.dtr_entries.confirmed_by ELSE NULL END,
    confirmed_at       = CASE WHEN public.dtr_entries.source = 'dar'
                               AND public.dtr_entries.status = 'present'
                               AND public.dtr_entries.time_in IS NOT DISTINCT FROM EXCLUDED.time_in
                               AND (public.dtr_entries.time_out IS NULL
                                    OR NOT public.dar_owns_hours(EXCLUDED.detachment_id, EXCLUDED.work_date))
                               AND public.dtr_entries.shift IS NOT DISTINCT FROM EXCLUDED.shift
                               AND public.dtr_entries.detachment_id IS NOT DISTINCT FROM EXCLUDED.detachment_id
                          THEN public.dtr_entries.confirmed_at ELSE NULL END,
    updated_at         = now();
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.dar_apply_entry_to_dtr(d dar_entries) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dar_apply_entry_to_dtr(d dar_entries) TO service_role;

-- 3. The history stamps, in ONE DO block (R2-B5): the lock on dtr_entries and everything it must cover share a single transaction on every apply path. The Supabase CLI adds no BEGIN / COMMIT around
-- a migration file, so a lock taken in its own statement would be released before the UPDATE ran (the pattern of 20270115100300: ONE DO block = one transaction on every apply path); a file sent as one transaction
-- holds it to the commit. SHARE ROW EXCLUSIVE blocks INSERT / UPDATE / DELETE (and itself), not reads; it is the FIRST table lock of this file, so a cascading cell delete (cell, then its review row) never meets the
-- ALTER TABLE lock below (the column adds are inside the block for that reason).
-- Why the snapshot function is replaced INSIDE the block, after the audit UPDATE: the UPDATE copies the legacy 'confirmed' stamp into recorded_detachment_id, and it must see only rows the OLD trigger wrote (a row the NEW trigger
-- wrote carries its own exact stamp already). With the lock held no cell writer can fire either trigger, so every audit row the UPDATE sees was written by the old trigger, and the new body goes live in the same transaction (a function
-- swapped BEFORE the lock would leave a window in which a new row is read as legacy; AFTER the block, a window in which a move still stamps the new site, and a row written then has no recorded stamp). The old review trigger stays the live one until section 5 (it leaves the new column alone).
-- OWNER DECISION 12-04 (R3-B1, R3-B2, R3-B3, R3-F1): old history rows get NO inferred site for READ ACCESS. Every timestamp-based guess (cell updated_at against noted_at / audited_at, pairing an unconfirmation with an earlier confirmation,
-- rewriting a deleted-site stamp) was shown to hand one site's history to another in some interleaving, so none remains. Reviews: the new column is NULL for every pre-existing row (no UPDATE at all): no site-based read; an edit keeps
-- NULL (section 5). Audit rows: recorded_detachment_id is set only where the old trigger wrote the site at the event and it is provably that event's site (below); every other legacy row keeps it NULL. R4-B1: the displayed
-- dtr_confirmation_audit.detachment_id (admin audit log page + CSV export) is never overwritten: the read policies read recorded_detachment_id, so fail-closed access costs no audit data.
DO $backfill$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  LOCK TABLE public.dtr_entries IN SHARE ROW EXCLUSIVE MODE;

  -- sa_coverup_reviews.recorded_detachment_id: the site the review was written at (no FK, like the audit stamps: a site can be merged away). NULL on every row that exists today.
  ALTER TABLE public.sa_coverup_reviews ADD COLUMN IF NOT EXISTS recorded_detachment_id uuid;
  COMMENT ON COLUMN public.sa_coverup_reviews.recorded_detachment_id IS
    '#2968: the site the review was written at (the cell''s detachment when it was saved). Set by the sa_coverup_reviews_guard_worked_cell trigger, never by the writer; an edit keeps it; only merge_detachment re-points it. NULL = unknown (a review written before the column existed): no site-based read; readable by the admin tier and by the cell''s own guard. The read policy hides the review from a new site''s staff once the cell has moved.';

  -- dtr_confirmation_audit.recorded_detachment_id (R4-B1): the stamp the read policy trusts, kept apart from the displayed detachment_id (the admin audit log and its CSV show that one as the site name; it is never rewritten here).
  ALTER TABLE public.dtr_confirmation_audit ADD COLUMN IF NOT EXISTS recorded_detachment_id uuid;
  COMMENT ON COLUMN public.dtr_confirmation_audit.recorded_detachment_id IS
    '#2968: the site the confirmation or unconfirmation belongs to, as the read policy trusts it (no FK: a site can be merged away). Set by snapshot_dtr_confirmation, re-pointed only by merge_detachment. NULL = not provable (a legacy ''unconfirmed'' row, or a confirmation naming a site that no longer existed): no site-based read; readable by the admin tier and by the cell''s own guard. detachment_id is the displayed value and is never read by a policy.';

  -- Audit rows written before this migration. The old trigger (20260506100000, AFTER UPDATE OF confirmed_at) stamped NEW.detachment_id, the cell's site at the moment of the UPDATE, on BOTH transitions:
  --   * 'confirmed' (confirmed_at NULL -> value): the only writers that set confirmed_at to a value (lib/dtr-actions.ts, bulk and single confirm) write confirmed_by / confirmed_at and nothing else, so the cell
  --     did not move in that UPDATE and NEW.detachment_id IS the site that was confirmed. Nothing has rewritten the stamp since (merge_detachment re-pointed no audit row before this file). recorded_detachment_id := that site,
  --     unless it names a site that no longer exists (a merged-away site: nothing proves where the history belongs now): left NULL.
  --   * 'unconfirmed' (value -> NULL): the same UPDATE can move the cell (the DAR apply clears confirmed_* while it writes the new site), so the stamp is the site the cell had just moved TO, or its then-current site
  --     when nothing moved; nothing in the row tells the two apart. recorded_detachment_id stays NULL, always.
  -- Fail closed on the READ stamp only: NULL = no site-based read (the admin tier and the cell's own guard still read the row). detachment_id is not written by this statement: the admin audit log page and its CSV show it (R4-B1).
  UPDATE public.dtr_confirmation_audit a
     SET recorded_detachment_id = a.detachment_id
   WHERE a.recorded_detachment_id IS NULL
     AND a.action = 'confirmed' AND a.detachment_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = a.detachment_id);

  -- 4. snapshot_dtr_confirmation: 20260506100000 verbatim except the 'unconfirmed' row carries OLD's site (marked #2968). When the site does not change nothing changes. Replaced here, under the lock, after the UPDATE above.
  EXECUTE $snap$
CREATE OR REPLACE FUNCTION public.snapshot_dtr_confirmation() RETURNS trigger AS $$
BEGIN
  IF OLD.confirmed_at IS NULL AND NEW.confirmed_at IS NOT NULL THEN
    -- #2968 R4-B1: recorded_detachment_id is the stamp the read policy trusts, detachment_id the displayed value; both are the site at the event.
    INSERT INTO public.dtr_confirmation_audit (
      dtr_entry_id, detachment_id, recorded_detachment_id, work_date, action, actor_id
    ) VALUES (
      NEW.id, NEW.detachment_id, NEW.detachment_id, NEW.work_date, 'confirmed', NEW.confirmed_by
    );
  ELSIF OLD.confirmed_at IS NOT NULL AND NEW.confirmed_at IS NULL THEN
    -- #2968: the apply clears confirmed_* in the SAME UPDATE that moves a cell to another site, so NEW.detachment_id is the new site. This row closes the OLD site's confirmation:
    -- it belongs to the site that was confirmed. The new site's own history starts with its own confirm (stamped with its site, above).
    INSERT INTO public.dtr_confirmation_audit (
      dtr_entry_id, detachment_id, recorded_detachment_id, work_date, action, actor_id
    ) VALUES (
      NEW.id, OLD.detachment_id, OLD.detachment_id, NEW.work_date, 'unconfirmed', auth.uid()
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
  $snap$;
END
$backfill$;
-- end of backfills

-- 5. The review trigger function: 20270117100700 verbatim plus the stamp (marked #2968). Same SECURITY DEFINER / search_path / grants; the trigger itself is unchanged.
CREATE OR REPLACE FUNCTION public.sa_coverup_reviews_guard_worked_cell()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_status text;
  v_det    uuid;
  v_store  uuid;
BEGIN
  SELECT d.status, d.detachment_id, d.store_id INTO v_status, v_det, v_store FROM public.dtr_entries d WHERE d.id = NEW.dtr_entry_id FOR SHARE;
  IF FOUND THEN
    -- R3-B1: the cell moved (or moved and came back to a worked status) since the admin opened it
    IF NEW.reviewed_scope IS NOT NULL
       AND NEW.reviewed_scope IS DISTINCT FROM COALESCE(v_det::text, '') || '|' || COALESCE(v_store::text, '') THEN
      RAISE EXCEPTION 'sa_coverup_review_cell_changed' USING ERRCODE = 'P0001',
        DETAIL = 'The duty this review belongs to is no longer at the site it was opened at.';
    END IF;
    -- An EXISTING review stays editable (setCoverupReview upserts, so this trigger runs on an edit too): its cell is history-bearing, so the Day-Off kept its old site and the edit leaks nothing.
    -- Only a NEW review on a cell that is no longer worked is refused.
    IF v_status IS DISTINCT FROM 'present'
       AND NOT EXISTS (SELECT 1 FROM public.sa_coverup_reviews r WHERE r.dtr_entry_id = NEW.dtr_entry_id) THEN
      RAISE EXCEPTION 'sa_coverup_review_cell_changed' USING ERRCODE = 'P0001',
        DETAIL = 'The duty this review belongs to is no longer a worked cover-up.';
    END IF;
  END IF;
  -- #2968: the site the review was written at. A new review takes the cell's site (a payload value is ignored); an edit keeps the stored site, so a review never follows its cell to a new site
  -- (the #2763 rule: the old site's history is never handed to the new site). Only merge_detachment re-points it, announcing the move in ew.review_site_relabel as '<old>><new>'.
  IF TG_OP = 'INSERT' THEN
    NEW.recorded_detachment_id := v_det;
  ELSIF COALESCE(current_setting('ew.review_site_relabel', true), '')
        IS DISTINCT FROM COALESCE(OLD.recorded_detachment_id::text, '') || '>' || COALESCE(NEW.recorded_detachment_id::text, '') THEN
    NEW.recorded_detachment_id := OLD.recorded_detachment_id;
  END IF;
  NEW.reviewed_scope := NULL;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.sa_coverup_reviews_guard_worked_cell() FROM PUBLIC, anon, authenticated;

-- 6. merge_detachment: 20270117100600 verbatim plus the stamp re-point, placed after the cells move (marked #2968), then the same service_role-only grant.
create or replace function public.merge_detachment(src uuid, dst uuid)
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'extensions', 'pg_temp'
as $function$
declare
  v_guards uuid[] := '{}';
  v_g      uuid;
begin
  -- #2857 R1-B1: a NULL makes `src = dst` NULL (the guard is skipped) and the notice FK allows NULL: refuse before any lock or move
  if src is null or dst is null then raise exception 'src and dst must not be null'; end if;
  if src = dst then raise exception 'src and dst are equal'; end if;

  -- #2573: the guard locks first (ascending, the key every locked writer takes), then the moves below are restricted to that locked set
  for v_g in
    select x.g from (select guard_id as g from guard_soundoffs where detachment_id = src
                     union select guard_id from dtr_entries where detachment_id = src) x order by x.g
  loop
    perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_g::text, 0));
    v_guards := v_guards || v_g;
  end loop;
  -- #2573 R1-B1: hold the src row too, from here to the DELETE (after the guard locks: a filer holding a guard lock then waits on this row, never the reverse)
  PERFORM 1 FROM detachments WHERE id = src FOR UPDATE;

  UPDATE augmentation_reports    SET detachment_id = dst WHERE detachment_id = src;
  -- branch_guard_slots has UNIQUE(detachment_id, slot_number): drop conflicts first
  DELETE FROM branch_guard_slots WHERE detachment_id = src
    AND slot_number IN (SELECT slot_number FROM branch_guard_slots WHERE detachment_id = dst);
  UPDATE branch_guard_slots      SET detachment_id = dst WHERE detachment_id = src;
  -- detachment_supervisors has UNIQUE(detachment_id, employee_id): drop conflicts first
  DELETE FROM detachment_supervisors WHERE detachment_id = src
    AND employee_id IN (SELECT employee_id FROM detachment_supervisors WHERE detachment_id = dst);
  UPDATE detachment_supervisors  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dtr_entries             SET detachment_id = dst WHERE detachment_id = src AND guard_id = ANY (v_guards);
  -- #2968: the history stamps follow the cells to dst (src is deleted below, so a stamp left on it would hide the history from the merged site for good). AFTER the cells move (R1-B5 / B6): the cells
  -- are held first, so a confirmation or a first review that lands from here on stamps dst, and one that landed earlier is re-pointed here; and the review writer's order (the cell, then the review row:
  -- its BEFORE INSERT trigger runs before the upsert's conflict arbitration) is the merge's order too. The flag lets the review trigger accept the re-point (it keeps every other UPDATE's stamp).
  PERFORM set_config('ew.review_site_relabel', src::text || '>' || dst::text, true);
  UPDATE sa_coverup_reviews SET recorded_detachment_id = dst WHERE recorded_detachment_id = src;
  PERFORM set_config('ew.review_site_relabel', '', true);
  UPDATE dtr_confirmation_audit SET recorded_detachment_id = dst WHERE recorded_detachment_id = src;
  UPDATE dtr_confirmation_audit SET detachment_id = dst WHERE detachment_id = src;
  UPDATE duty_extensions         SET detachment_id = dst WHERE detachment_id = src;
  UPDATE employees               SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_movement_reports  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_slot_history      SET detachment_id = dst WHERE detachment_id = src;
  -- the relabel flag: the one-store trigger maps src -> dst in its BEFORE set, so this move never makes a legacy pair "new"
  PERFORM set_config('ew.one_store_relabel', src::text || '>' || dst::text, true);
  UPDATE guard_soundoffs         SET detachment_id = dst WHERE detachment_id = src AND guard_id = ANY (v_guards);
  PERFORM set_config('ew.one_store_relabel', '', true);
  IF EXISTS (SELECT 1 FROM guard_soundoffs WHERE detachment_id = src) OR EXISTS (SELECT 1 FROM dtr_entries WHERE detachment_id = src) THEN
    RAISE EXCEPTION 'New filings arrived at this store during the merge — run it again.';
  END IF;
  UPDATE idof_entries            SET detachment_id = dst WHERE detachment_id = src;
  -- #2857: a notice that names the store (resignation / overdue-movement / licence notices) moves with it; its FK has no delete action
  UPDATE notifications           SET related_detachment_id = dst WHERE related_detachment_id = src;
  UPDATE sa_inspections_det      SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_other_activities     SET detachment_id = dst WHERE detachment_id = src;
  UPDATE stores                  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE temp_out_guards         SET detachment_id = dst WHERE detachment_id = src;
  UPDATE undertime_reports       SET detachment_id = dst WHERE detachment_id = src;
  UPDATE unmanned_post_reviews   SET detachment_id = dst WHERE detachment_id = src;

  DELETE FROM detachments WHERE id = src;
END $function$;
REVOKE EXECUTE ON FUNCTION public.merge_detachment(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.merge_detachment(uuid, uuid) TO service_role;

-- 7. The two read policies (side tables follow the parent, AND the history's own site; ALTER POLICY keeps name, command and roles, so nothing is dropped). Admin arm first; every helper an InitPlan with
--    the ::uuid[] cast (the 20261201100100 rule). The same-site arm is a NON-NULL equality (R1-B4): a NULL stamp, or a no-post cell (NULL site), matches no arm, so two different store-only sites never read each other's history; only the guard's own row, an admin, or a scope / coverage match reads it.
ALTER POLICY "dtr_confirmation_audit: authenticated read" ON public.dtr_confirmation_audit
  USING (
    (select public.is_active_user()) and (
      (select public.is_admin_tier())
      or exists (
        select 1 from public.dtr_entries p
         where p.id = dtr_confirmation_audit.dtr_entry_id and (
               p.guard_id = any ((select public.viewer_employee_ids())::uuid[])
            or p.detachment_id = dtr_confirmation_audit.recorded_detachment_id
            or dtr_confirmation_audit.recorded_detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
            or (dtr_confirmation_audit.recorded_detachment_id = any ((select public.viewer_coverage_detachment_ids())::uuid[])
                and exists (
                  select 1
                    from unnest(
                      (select public.viewer_coverage_window_detachments())::uuid[],
                      (select public.viewer_coverage_window_froms())::date[],
                      (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
                   where w.d = dtr_confirmation_audit.recorded_detachment_id and p.work_date between w.f and w.u))))
    )
  );
ALTER POLICY "sa_coverup_reviews_read" ON public.sa_coverup_reviews
  USING (
    (select public.is_active_user()) and (
      (select public.is_admin_tier())
      or exists (
        select 1 from public.dtr_entries p
         where p.id = sa_coverup_reviews.dtr_entry_id and (
               p.guard_id = any ((select public.viewer_employee_ids())::uuid[])
            or p.detachment_id = sa_coverup_reviews.recorded_detachment_id
            or sa_coverup_reviews.recorded_detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
            or (sa_coverup_reviews.recorded_detachment_id = any ((select public.viewer_coverage_detachment_ids())::uuid[])
                and exists (
                  select 1
                    from unnest(
                      (select public.viewer_coverage_window_detachments())::uuid[],
                      (select public.viewer_coverage_window_froms())::date[],
                      (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
                   where w.d = sa_coverup_reviews.recorded_detachment_id and p.work_date between w.f and w.u))))
    )
  );
COMMENT ON POLICY "dtr_confirmation_audit: authenticated read" ON public.dtr_confirmation_audit IS
  '#2968: side tables follow the parent. Non-admins read a row when the parent cell is visible (its own RLS) AND the reader owns the cell, OR the cell is still at the recorded site (recorded_detachment_id, a real site: a NULL stamp or a no-post cell never matches), OR the recorded site is in the reader''s scope / coverage window. A NULL stamp (legacy rows) is readable by the admin tier and the cell''s own guard only. A cell that moved site does not hand its old site''s history to the new site. The displayed detachment_id is never read here.';
COMMENT ON POLICY "sa_coverup_reviews_read" ON public.sa_coverup_reviews IS
  '#2968: side tables follow the parent. Same rule as the confirmation audit, keyed on recorded_detachment_id: the new site''s staff never read the review of a cell that moved away from the site it was written at.';

-- 8. dtr_source_conflicts is read through gated RPCs only (PR 1b), never as a table: matches dar_claim_clashes. The policy stays (inert), as the RLS-batch restore runbook expects.
REVOKE SELECT ON public.dtr_source_conflicts FROM authenticated;

-- 9. Postconditions: the catalog proves what this migration promises.
do $post$
declare
  v_problems text[] := '{}';
  v_src      text;
  v_t        text;
begin
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.rederive_dtr_cell(uuid,date)'::regprocedure;
  if strpos(v_src, 'dar_claim_lock') = 0 or strpos(v_src, 'dar_claim_lock') > strpos(v_src, 'DELETE FROM public.dtr_entries')
     or strpos(v_src, 'dar_claim_lock') > strpos(v_src, 'SELECT manually_edited_at') then
    v_problems := array_append(v_problems, 'rederive_dtr_cell does not take the guard-day lock before it reads / deletes the cell');
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.resolve_dtr_conflict(uuid,date,uuid,uuid,text,uuid,jsonb,text)'::regprocedure;
  if strpos(v_src, 'dar_claim_lock') = 0 or strpos(v_src, 'dar_claim_lock') < strpos(v_src, 'FOR UPDATE')
     or strpos(v_src, 'dar_claim_lock') > strpos(v_src, 'SELECT * INTO v_cell') then
    v_problems := array_append(v_problems, 'resolve_dtr_conflict does not take the guard-day lock after the DAR-line lock and before the cell lock');
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.dar_apply_entry_to_dtr(public.dar_entries)'::regprocedure;
  if strpos(v_src, 'dar_claim_lock') = 0 or strpos(v_src, 'dar_claim_lock') > strpos(v_src, 'SELECT * INTO v_prior') then
    v_problems := array_append(v_problems, 'dar_apply_entry_to_dtr does not take the guard-day lock before it reads the prior cell');
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.snapshot_dtr_confirmation()'::regprocedure;
  if v_src not like '%OLD.detachment_id, OLD.detachment_id, NEW.work_date, ''unconfirmed'', auth.uid()%' or v_src not like '%NEW.detachment_id, NEW.detachment_id, NEW.work_date, ''confirmed'', NEW.confirmed_by%' then
    v_problems := array_append(v_problems, 'snapshot_dtr_confirmation does not stamp unconfirmed with OLD''s site (and confirmed with NEW''s) in both detachment_id and recorded_detachment_id');
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.sa_coverup_reviews_guard_worked_cell()'::regprocedure;
  if v_src not like '%NEW.recorded_detachment_id := v_det%' or v_src not like '%NEW.recorded_detachment_id := OLD.recorded_detachment_id%' or v_src not like '%ew.review_site_relabel%' then
    v_problems := array_append(v_problems, 'the review trigger does not stamp recorded_detachment_id (insert) / keep it (update)');
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.sa_coverup_reviews'::regclass and t.tgname = 'sa_coverup_reviews_guard_worked_cell' and t.tgenabled = 'O' and not t.tgisinternal) then
    v_problems := array_append(v_problems, 'trigger sa_coverup_reviews_guard_worked_cell is missing or disabled');
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure;
  if strpos(v_src, 'ew.review_site_relabel') = 0 or strpos(v_src, 'UPDATE dtr_confirmation_audit SET detachment_id = dst') = 0
     or strpos(v_src, 'UPDATE dtr_confirmation_audit SET recorded_detachment_id = dst') = 0
     or strpos(v_src, 'ew.review_site_relabel') < strpos(v_src, 'UPDATE dtr_entries')
     or strpos(v_src, 'UPDATE dtr_confirmation_audit SET detachment_id = dst') < strpos(v_src, 'UPDATE dtr_entries')
     or strpos(v_src, 'UPDATE dtr_confirmation_audit SET recorded_detachment_id = dst') < strpos(v_src, 'UPDATE dtr_entries') then
    v_problems := array_append(v_problems, 'merge_detachment does not move the cells before it re-points the history stamps');
  end if;
  for v_t in select unnest(array['public.rederive_dtr_cell(uuid,date)', 'public.resolve_dtr_conflict(uuid,date,uuid,uuid,text,uuid,jsonb,text)', 'public.snapshot_dtr_confirmation()',
                                 'public.sa_coverup_reviews_guard_worked_cell()', 'public.merge_detachment(uuid,uuid)', 'public.dar_apply_entry_to_dtr(public.dar_entries)']) loop
    if has_function_privilege('authenticated', v_t, 'EXECUTE') or has_function_privilege('anon', v_t, 'EXECUTE') then
      v_problems := array_append(v_problems, format('%s is executable by a session role', v_t));
    end if;
  end loop;
  if not has_function_privilege('service_role', 'public.rederive_dtr_cell(uuid,date)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.resolve_dtr_conflict(uuid,date,uuid,uuid,text,uuid,jsonb,text)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.merge_detachment(uuid,uuid)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.dar_apply_entry_to_dtr(public.dar_entries)', 'EXECUTE') then
    v_problems := array_append(v_problems, 'a restated function lost its service_role grant');
  end if;
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'sa_coverup_reviews' and column_name = 'recorded_detachment_id') then
    v_problems := array_append(v_problems, 'sa_coverup_reviews.recorded_detachment_id is missing');
  end if;
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'dtr_confirmation_audit' and column_name = 'recorded_detachment_id') then
    v_problems := array_append(v_problems, 'dtr_confirmation_audit.recorded_detachment_id is missing');
  end if;
  if (select count(*) from pg_policies where schemaname = 'public' and tablename = 'dtr_confirmation_audit' and policyname = 'dtr_confirmation_audit: authenticated read' and cmd = 'SELECT'
         and qual like '%is_admin_tier%' and qual like '%viewer_employee_ids%' and qual like '%viewer_scope_detachment_ids%' and qual like '%viewer_coverage_window_froms%'
         and qual like '%dtr_confirmation_audit.recorded_detachment_id%' and qual not like '%dtr_confirmation_audit.detachment_id%' and qual not like '%IS NOT DISTINCT FROM%') <> 1 then
    v_problems := array_append(v_problems, 'the dtr_confirmation_audit read policy is not the history-scope policy');
  end if;
  if (select count(*) from pg_policies where schemaname = 'public' and tablename = 'sa_coverup_reviews' and policyname = 'sa_coverup_reviews_read' and cmd = 'SELECT'
         and qual like '%is_admin_tier%' and qual like '%viewer_employee_ids%' and qual like '%viewer_scope_detachment_ids%' and qual like '%viewer_coverage_window_froms%'
         and qual like '%sa_coverup_reviews.recorded_detachment_id%' and qual not like '%IS NOT DISTINCT FROM%') <> 1 then
    v_problems := array_append(v_problems, 'the sa_coverup_reviews read policy is not the history-scope policy');
  end if;
  if has_table_privilege('authenticated', 'public.dtr_source_conflicts', 'SELECT') or has_table_privilege('anon', 'public.dtr_source_conflicts', 'SELECT') then
    v_problems := array_append(v_problems, 'a session role can still SELECT dtr_source_conflicts');
  end if;
  if not has_table_privilege('service_role', 'public.dtr_source_conflicts', 'SELECT') then
    v_problems := array_append(v_problems, 'service_role lost SELECT on dtr_source_conflicts');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'dtr_lock_order postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
