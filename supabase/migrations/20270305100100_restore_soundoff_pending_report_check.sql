-- supabase/migrations/20270305100100_restore_soundoff_pending_report_check.sql
-- EW #187. Needs 20270219100500 (the own-record call in restore_guard_soundoff_locked) live.
--
-- WHY. Trash (trash_guard_soundoff_locked) refuses with end_report_pending when the End at the first later live Start / End instant has a pending report: removing a Start or End re-anchors that End.
--   Restore does the same re-anchoring the other way round and checked nothing. Sequence with Start S, End X, End L (L has a pending report, anchored on its own date because X closes S): (1) staff trash S,
--   (2) staff trash X (an orphan now: allowed), (3) a super admin restores S: L now hangs on S's date while its pending report keeps L's own work date and prescribed hours.
--
-- WHAT. restore_guard_soundoff_locked: after the own-record check and before the UPDATE that clears deleted_at, a restored Start or End reads the first LATER live Start / End instant of the guard
--   (deleted_at is null, submitted_at after the restored row's, earliest first), keeps only the Ends that restoring would really re-anchor (the #180 orphan-End predicate trash carries,
--   20270222100000: a restored Start always re-anchors them; a restored End only when it closes a still-open live Start and no live Start sits at its own instant), locks those End rows FOR UPDATE (order by id)
--   and THEN locks the duty_extensions / undertime_reports of those Ends (order by id, for update), and answers {status: 'end_report_pending'} when one is pending; nothing is restored. Only the first later
--   instant (as trash reads it); the restored row's own reports are not judged. A later instant that is a Start, or no later instant, or an orphan End that cannot move the later End, changes nothing.
--   The End lock comes first because a report insert takes FOR SHARE on its End (guard_report_follows_soundoff_post): the FOR UPDATE waits for an insert in flight, so its report is visible to the scan below.
--
-- HOW. Patched IN PLACE on the live body (skill eaglewatch-db-changes, hot-function shape): the DO block reads prosrc, skips with a notice when the edit is already there, refuses when the own-record call it follows
--   is missing or the anchor is not found exactly once, and re-creates the function with its head restated (SECURITY INVOKER, search_path = ''). No whole-body md5 pin. Grants re-asserted: service_role only.
--   The new locals live in a nested declare ... begin ... end block, so the function's own DECLARE is not touched.
--
-- ORDER. Free: the new app code maps end_report_pending to fixed copy; the old app against this database reads the unknown status as the generic failure (fails closed).
--
-- ROLLBACK (one transaction): re-run the create or replace function of restore_guard_soundoff_locked from 20261223100000 section 4 plus the own-record call 20270219100500 section 3 adds, verbatim.
-- replay-ok: the guard reads only objects earlier migrations created.

DO $patch$
DECLARE
  v_sig    text := 'public.restore_guard_soundoff_locked(uuid, uuid, text, text)';
  v_head   text := $h$public.restore_guard_soundoff_locked(p_actor uuid, p_id uuid, p_ip text, p_user_agent text) returns jsonb language plpgsql security invoker set search_path = ''$h$;
  v_mark   text := 'end_report_pending';
  v_anchor text := $a$update public.guard_soundoffs s set deleted_at = null, deleted_by = null where s.id = p_id and s.deleted_at is not null;$a$;
  v_new    text := $n$-- #187: restoring a Start or End re-anchors the End at the first later live Start / End instant, as trashing one does (trash_guard_soundoff_locked): a pending report on that End is decided first.
  declare
    v_type    text;
    v_at      timestamptz;
    v_next_at timestamptz;
    v_ends    uuid[];
  begin
    select s.type, s.submitted_at into v_type, v_at from public.guard_soundoffs s where s.id = p_id;
    if v_type in ('start', 'end') then
      select o.submitted_at into v_next_at
        from public.guard_soundoffs o
       where o.guard_id = v_guard and o.deleted_at is null and o.type in ('start', 'end') and o.submitted_at > v_at
       order by o.submitted_at limit 1;
      select array_agg(o.id order by o.id) into v_ends
        from public.guard_soundoffs o
       where v_next_at is not null and o.guard_id = v_guard and o.deleted_at is null and o.type = 'end' and o.submitted_at = v_next_at
         -- #180 orphan End (as trash_guard_soundoff_locked): the later End is re-anchored only by a Start, or by an End that has a still-open live Start before it and no live Start at its own instant
         and (v_type = 'start' or (
               not exists (select 1 from public.guard_soundoffs t
                            where t.guard_id = v_guard and t.deleted_at is null and t.type = 'start' and t.submitted_at = v_at and t.id <> p_id)
               and exists (select 1 from public.guard_soundoffs q
                            where q.guard_id = v_guard and q.deleted_at is null and q.type = 'start' and q.submitted_at < v_at
                              and not exists (select 1 from public.guard_soundoffs e
                                               where e.guard_id = v_guard and e.deleted_at is null and e.type = 'end' and e.id <> p_id
                                                 and e.submitted_at > q.submitted_at and e.submitted_at <= v_at))));
      if v_ends is not null then
        -- lock the End rows first: a report insert in flight holds FOR SHARE on its End, so this waits for it and the scans below see its report
        perform 1 from public.guard_soundoffs o where o.id = any (v_ends) order by o.id for update;
        perform 1 from public.duty_extensions e where e.soundoff_id = any (v_ends) order by e.id for update;
        perform 1 from public.undertime_reports u where u.soundoff_id = any (v_ends) order by u.id for update;
        if exists (select 1 from public.duty_extensions e where e.soundoff_id = any (v_ends) and e.review_status = 'pending')
           or exists (select 1 from public.undertime_reports u where u.soundoff_id = any (v_ends) and u.review_status = 'pending') then
          return jsonb_build_object('status', 'end_report_pending');
        end if;
      end if;
    end if;
  end;
  update public.guard_soundoffs s set deleted_at = null, deleted_by = null where s.id = p_id and s.deleted_at is not null;$n$;
  v_src    text;
  v_cnt    integer;
  v_out    text;
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig);
  IF v_src IS NULL THEN
    RAISE EXCEPTION 'restore_soundoff_pending_report_check: % is missing; nothing changed', v_sig;
  END IF;
  IF strpos(v_src, v_mark) > 0 THEN
    RAISE NOTICE 'restore_soundoff_pending_report_check: % already patched, skipped', v_sig;
  ELSE
    IF strpos(v_src, 'soundoff_own_end_blocked') = 0 THEN
      RAISE EXCEPTION 'restore_soundoff_pending_report_check: % has no own-record call (20270219100500 is not live); nothing changed', v_sig;
    END IF;
    v_cnt := (length(v_src) - length(replace(v_src, v_anchor, ''))) / length(v_anchor);
    IF v_cnt <> 1 THEN
      RAISE EXCEPTION 'restore_soundoff_pending_report_check: the anchor of % was found % times (expected once): the function changed since this file was written; nothing changed', v_sig, v_cnt;
    END IF;
    v_out := replace(v_src, v_anchor, v_new);
    EXECUTE format('create or replace function %s as %L', v_head, v_out);
  END IF;
END
$patch$;

REVOKE ALL ON FUNCTION public.restore_guard_soundoff_locked(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_guard_soundoff_locked(uuid, uuid, text, text) TO service_role;

-- Postconditions: every problem is collected and raised once.
DO $post$
DECLARE
  problems text[] := array[]::text[];
  v_src    text;
  v_def    boolean;
  v_cfg    text[];
  v_sig    text := 'public.restore_guard_soundoff_locked(uuid, uuid, text, text)';
BEGIN
  SELECT p.prosrc, p.prosecdef, p.proconfig INTO v_src, v_def, v_cfg FROM pg_proc p WHERE p.oid = v_sig::regprocedure;
  IF strpos(v_src, 'end_report_pending') = 0 OR strpos(v_src, 'soundoff_own_end_blocked') = 0 OR strpos(v_src, 'soundoff.restore') = 0
     OR strpos(v_src, 'end_report_pending') > strpos(v_src, 'set deleted_at = null') OR strpos(v_src, 'soundoff_own_end_blocked') > strpos(v_src, 'end_report_pending') THEN
    problems := problems || 'restore_guard_soundoff_locked lost the own-record call, the audit write, or the pending-report check is not between them and the restore UPDATE'::text;
  END IF;
  IF v_def IS NOT FALSE OR v_cfg IS DISTINCT FROM array['search_path=""'] THEN
    problems := problems || format('restore_guard_soundoff_locked is not SECURITY INVOKER with search_path "" (%s)', v_cfg);
  END IF;
  IF has_function_privilege('public', v_sig, 'EXECUTE') OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
     OR NOT has_function_privilege('service_role', v_sig, 'EXECUTE') THEN
    problems := problems || 'restore_guard_soundoff_locked is not executable by service_role only'::text;
  END IF;
  IF strpos(v_src, '#180 orphan End') = 0 OR strpos(v_src, 'order by o.id for update') = 0 OR strpos(v_src, 'order by o.id for update') > strpos(v_src, 'order by e.id for update') THEN
    problems := problems || 'restore_guard_soundoff_locked does not apply the orphan-End predicate, or does not lock the End rows before their reports'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'restore_soundoff_pending_report_check: % postcondition(s) not met:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END
$post$;
