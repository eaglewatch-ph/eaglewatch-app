-- supabase/migrations/20270307100100_second_start_ignores_history.sql
-- EW #313 (continues the PR #311 / #204 follow-up). Needs 20270219100500 (guard_soundoffs_replace_day) and 20270305100000 (history survives a rebuild) live. Owner decision 2026-12-23: relax the rule.
--
-- WHY. guard_soundoffs_replace_day refused a guard's second own Start with day_already_ended when a nearby cell had ANY dtr_confirmation_audit row, because "the audit rows go with a deleted cell". Since 20270305100000
--   the history survives a rebuild and is re-attached to the rebuilt cell, so that reason no longer holds, and the set of refused guard-days had grown (a cell confirmed once and rebuilt used to lose its rows and pass; it was refused).
--
-- WHAT. One arm is dropped from the refusal: "the cell has any confirmation audit row". The other refusals stay as they were: a cell that is confirmed (confirmed_at / confirmed_by), a cell in a closed payroll period,
--   and every rule of the function that does not name the history (own End inside the 30-minute window, no linked report, staff-filed End, two Ends, the confirmation header, the open-Start recheck).
--   The comment in the body is corrected in the same edit.
--
-- HOW. Patched IN PLACE on the live body (skill eaglewatch-db-changes, hot-function shape): the DO block reads prosrc, skips when the edit is already there, refuses when an anchor is not found exactly once ("nothing changed"),
--   asserts the byte delta, and re-creates the function with its SET lines restated (search_path ''). No whole-body md5 pin.
--
-- ORDER. Can auto-apply after the merge: no app code or file names anything this changes. Old app + new database is safe (the Start is accepted where it used to be refused; nothing else moves). No data is changed.
--
-- ROLLBACK (one transaction): re-run the create or replace function of 20270219100500 section 2 verbatim (it restores the audit-history arm and the old comment).
-- active-gate-ok: guard_soundoffs_replace_day — not a caller gate: a trigger helper reached only from guard_soundoffs_open_start_check, which already judged the caller.
-- replay-ok: the guard reads only objects earlier migrations created.

DO $patch$
DECLARE
  v_src    text;
  v_out    text;
  v_cnt    integer;
  v_old_a  text := $a$      -- soundoff-derived cell without looking at its confirmation (the confirmation audit rows go with the cell). A cell there that is confirmed, sits in a closed payroll period, or has ANY confirmation
      -- audit history (R2-B2: confirmed once and unconfirmed since) is not rewritten by this path: refused (the trash RPC refuses the first two cases).$a$;
  v_new_a  text := $a$      -- soundoff-derived cell without looking at its confirmation. A cell there that is confirmed or sits in a closed payroll period is not rewritten by this path: refused (the trash RPC refuses the same two cases).
      -- Confirmation history alone is no reason (#313): since 20270305100000 it survives the rebuild and is re-attached to the rebuilt cell.$a$;
  v_old_b  text := $a$
                or exists (select 1 from public.dtr_confirmation_audit ca where ca.dtr_entry_id = d.id)$a$;
  v_new_b  text := '';
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = to_regprocedure('public.guard_soundoffs_replace_day(public.guard_soundoffs)');
  IF v_src IS NULL THEN
    RAISE EXCEPTION 'second_start_ignores_history: guard_soundoffs_replace_day is missing (20270219100500); nothing changed';
  END IF;
  IF strpos(v_src, 'dtr_confirmation_audit ca') = 0 AND strpos(v_src, '(#313)') > 0 THEN
    RAISE NOTICE 'second_start_ignores_history: already patched, skipped';
    RETURN;
  END IF;
  v_cnt := (length(v_src) - length(replace(v_src, v_old_a, ''))) / length(v_old_a);
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'second_start_ignores_history: the comment anchor was found % times (expected once): the function changed since this file was written; nothing changed', v_cnt;
  END IF;
  v_cnt := (length(v_src) - length(replace(v_src, v_old_b, ''))) / length(v_old_b);
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'second_start_ignores_history: the audit-history arm was found % times (expected once): the function changed since this file was written; nothing changed', v_cnt;
  END IF;
  v_out := replace(replace(v_src, v_old_a, v_new_a), v_old_b, v_new_b);
  IF length(v_out) <> length(v_src) + (length(v_new_a) - length(v_old_a)) + (length(v_new_b) - length(v_old_b)) THEN
    RAISE EXCEPTION 'second_start_ignores_history: unexpected byte delta (% -> %); nothing changed', length(v_src), length(v_out);
  END IF;
  EXECUTE format($f$create or replace function public.guard_soundoffs_replace_day(p_new public.guard_soundoffs) returns void language plpgsql security definer set search_path = '' as %L$f$, v_out);
END
$patch$;

-- create or replace keeps the grants; stated again so the file is explicit about who may call it (nobody with a session)
REVOKE ALL ON FUNCTION public.guard_soundoffs_replace_day(public.guard_soundoffs) FROM PUBLIC, anon, authenticated;

-- Postconditions: every problem is collected and raised once.
DO $post$
DECLARE
  problems text[] := array[]::text[];
  v_src    text;
  v_def    boolean;
  v_cfg    text[];
BEGIN
  SELECT p.prosrc, p.prosecdef, p.proconfig INTO v_src, v_def, v_cfg FROM pg_proc p WHERE p.oid = 'public.guard_soundoffs_replace_day(public.guard_soundoffs)'::regprocedure;
  IF strpos(v_src, 'dtr_confirmation_audit ca') > 0 THEN
    problems := problems || 'guard_soundoffs_replace_day still refuses on confirmation history'::text;
  END IF;
  IF v_def IS NOT TRUE OR v_cfg IS DISTINCT FROM array['search_path=""'] THEN
    problems := problems || format('guard_soundoffs_replace_day is not SECURITY DEFINER with search_path "" (%s)', v_cfg);
  END IF;
  IF strpos(v_src, 'd.confirmed_at is not null or d.confirmed_by is not null') = 0 OR strpos(v_src, 'pp.status = ''closed''') = 0 OR strpos(v_src, 'end_replace_day_confirm') = 0 OR strpos(v_src, 'day_already_ended') = 0 THEN
    problems := problems || 'guard_soundoffs_replace_day lost the confirmed-cell or closed-period refusal or the confirmation step'::text;
  END IF;
  IF has_function_privilege('public', 'public.guard_soundoffs_replace_day(public.guard_soundoffs)', 'EXECUTE') OR has_function_privilege('anon', 'public.guard_soundoffs_replace_day(public.guard_soundoffs)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.guard_soundoffs_replace_day(public.guard_soundoffs)', 'EXECUTE') THEN
    problems := problems || 'guard_soundoffs_replace_day is executable by PUBLIC, anon or authenticated'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'second_start_ignores_history: % postcondition(s) not met:%', cardinality(problems), chr(10) || '  - ' || array_to_string(problems, chr(10) || '  - ');
  END IF;
END
$post$;
