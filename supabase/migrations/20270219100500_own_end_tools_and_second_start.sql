-- supabase/migrations/20270219100500_own_end_tools_and_second_start.sql
-- EW #170 + #3554. Needs 20270218100200 / 20270218100300 (PR #176) live.
--
-- WHY (#170). PR #176 locked a guard's own End of Duty against the edit and Trash RPCs for every role. Four more writers still reach it: the super-admin duplicate tools (soundoff_delete_duplicate_copy,
--   soundoff_keep_earliest_delete_rest, soundoff_delete_quick_repeats), the Trash restore (restore_guard_soundoff_locked) and the staff back-fill, which let the admin tier file a Start / End on its own record.
-- WHY (#3554, owner decision 2026-12-15). A guard files Start + End, later files another own Start + End with the same work date: the DTR End branch (ON CONFLICT (guard_id, work_date) DO UPDATE) overwrites time_out
--   and hours, so the first stint's paid hours vanish silently.
--
-- WHAT.
--   1. public.soundoff_own_end_blocked(p_actor, p_guard, p_ids): true when the actor's login owns the guard record (employees.user_id / linked_user_ids, read FOR SHARE, as the trash RPC does) and one of the rows is an End,
--      or a Start whose first later live Start / End instant (ignoring the listed rows) is an End (the trash RPC's start_has_end rule). SECURITY INVOKER, service_role only.
--   2. The four writers call it under the guard lock the moment before they write: delete_duplicate_copy answers 'own_record_locked'; keep_earliest_delete_rest answers {status:'own_record_locked'}, nothing deleted;
--      restore_guard_soundoff_locked answers {status:'own_record_locked'}; delete_quick_repeats SKIPS a blocked group (never returned, so the app counts it as skipped; it is a bulk call, not a refusal). Applies to every role, super admin included.
--   3. guard_soundoffs_filing_time: an admin-tier session that files a Start / End on a record it owns is no longer exempt: a back-fill marker (filed_on_behalf or an edit_reason_code) is refused 42501
--      soundoff_self_backfill_refused, and a row with no marker meets the 60-second filing-time window like a guard's own filing (the non-admin rule of #3224, now for everyone). An admin's own plain filing at now() is unchanged.
--   4. #3554: guard_soundoffs_open_start_check calls public.guard_soundoffs_replace_day(new) at the end of the own-Start branch. When a live End of the guard already has the Start's work date (soundoff_work_date):
--        - exactly one, the guard's own (not filed_on_behalf), still inside the 30-minute own window (clock_timestamp() < submitted_at + interval '30 minutes', the literal PR #176 hard-codes in the edit RPC; there is no SQL helper
--          to reuse) and with no report of any status linked: without request header x-ew-replace-day = 'end-id[,start-id]@version' (the End and the Start it closes, and a digest of the End's hours / edit time, as the app showed them) the Start is refused EWS04
--          end_replace_day_confirm (detail = that token); with it, the End and the Start it closed are soft-deleted (Trash, audit-logged soundoff.soft_delete) in the same transaction, so the day's DTR cell is rebuilt from
--          the new Start only. Nothing else is deleted: the rebuild reaches every work date within 2 days of either row, and a cell there that is confirmed, in a closed payroll period or has ANY confirmation history (dtr_confirmation_audit rows go with a deleted cell) refuses the Start with day_already_ended
--          (as the Trash RPC refuses the first two); when another own Start is still open after the erase the whole thing is undone and refused day_already_ended.
--        - anything else (window over, a report linked, a staff-filed End, more than one End): EWS04 day_already_ended.
--      Fixed messages; the app maps each to fixed copy. A Start on another work date, a staff-filed Start and the service role are not judged.
--
-- HOW. The four writers and the two triggers are patched IN PLACE on the live body (skill eaglewatch-db-changes, hot-function shape): the DO block reads prosrc, refuses when its anchor is not found exactly once, skips when
--   the edit is already there, and re-creates the function with its SET lines restated (h33). No whole-body md5 pin, so a sibling migration that touched the same function does not make this file a replay bomb.
--
-- ORDER. NOT apply-after-deploy: the new app code answers the new statuses, the old app against this database fails closed (an unknown EWS04 reads as the generic failure; an own_record_locked status reads as the tool's
--   generic failure). Applied before the app deploys, on an explicit owner go (docs/agent-guide/schema.md). Nothing gets looser. No data is changed.
--
-- PRE-CHECK (read-only on production: supabase db query --read-only --remote=<ref>): the six functions below exist; the file refuses over a missing one or one whose anchor moved ("nothing changed").
--
-- ROLLBACK (one transaction): re-run the create or replace function of each patched function from its last migration, verbatim (20261223100000 for the four writers, 20270124110100 for guard_soundoffs_filing_time,
--   20270125090000 for guard_soundoffs_open_start_check); then drop function public.guard_soundoffs_replace_day(public.guard_soundoffs); drop function public.soundoff_own_end_blocked(uuid, uuid, uuid[]).
-- admin-tier-ok: guard_soundoffs_filing_time — is_admin_tier() only decides who is exempt from the filing-time rule; this file narrows that exemption.
-- active-gate-ok: guard_soundoffs_replace_day — not a caller gate: a trigger helper reached only from guard_soundoffs_open_start_check, which already judged the caller.
-- replay-ok: the guard reads only objects earlier migrations created.

set local lock_timeout = '5s';

-- 0. Guard.
do $pre$
begin
  if to_regprocedure('public.end_report_judge(uuid, uuid, text, numeric, timestamptz)') is null
     or to_regprocedure('public.soundoff_work_date(uuid, text, timestamptz)') is null
     or to_regprocedure('public.caller_owns_employee(uuid)') is null
     or to_regprocedure('public.restore_guard_soundoff_locked(uuid, uuid, text, text)') is null
     or to_regprocedure('public.soundoff_delete_duplicate_copy(text, uuid, uuid)') is null
     or to_regprocedure('public.soundoff_keep_earliest_delete_rest(text, uuid, uuid[], uuid)') is null
     or to_regprocedure('public.soundoff_delete_quick_repeats(uuid[], uuid, integer)') is null
     or to_regprocedure('public.guard_soundoffs_filing_time()') is null
     or to_regprocedure('public.guard_soundoffs_open_start_check()') is null then
    raise exception 'own_end_tools_and_second_start: PR #176 (20270218100200 / 20270218100300) or a function this file patches is missing; nothing changed';
  end if;
end
$pre$;

-- 1. The shared own-record test.
create or replace function public.soundoff_own_end_blocked(p_actor uuid, p_guard uuid, p_ids uuid[])
returns boolean
language plpgsql
security invoker
set search_path = ''
as $fn$
declare
  v_owns boolean;
begin
  if p_actor is null or p_guard is null or p_ids is null or cardinality(p_ids) = 0 then
    return false;
  end if;
  -- the actor's own employee record (user_id or a linked login), read FOR SHARE on the row locked BY ID (as trash_guard_soundoff_locked does)
  select (e.user_id = p_actor or p_actor = any (e.linked_user_ids)) into v_owns from public.employees e where e.id = p_guard for share;
  if not coalesce(v_owns, false) then
    return false;
  end if;
  return exists (
    select 1 from public.guard_soundoffs r
     where r.id = any (p_ids) and r.guard_id = p_guard
       and (r.type = 'end'
            or (r.type = 'start'
                -- a Start whose first later live Start / End INSTANT (the rows being changed ignored) holds an End: removing or bringing it back re-anchors and re-prices that End
                and exists (select 1 from public.guard_soundoffs o
                             where o.guard_id = p_guard and o.deleted_at is null and o.type = 'end' and not (o.id = any (p_ids))
                               and o.submitted_at = (select min(x.submitted_at) from public.guard_soundoffs x
                                                      where x.guard_id = p_guard and x.deleted_at is null and x.type in ('start', 'end')
                                                        and not (x.id = any (p_ids)) and x.submitted_at > r.submitted_at))))
  );
end
$fn$;
revoke all on function public.soundoff_own_end_blocked(uuid, uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.soundoff_own_end_blocked(uuid, uuid, uuid[]) to service_role;

-- 2. #3554: the second own Start on a work date that already has an End. Called by the open-start trigger (under the guard lock) for an own Start only.
create or replace function public.guard_soundoffs_replace_day(p_new public.guard_soundoffs)
returns void
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_day  date := (coalesce(p_new.submitted_at, now()) at time zone 'Asia/Manila')::date;
  v_ends uuid[];
  v_e    public.guard_soundoffs;
  v_s    uuid;
  v_s_at timestamptz;
  v_tok  text;
  v_ids  uuid[];
  v_hdr  text;
  v_rd   text;
begin
  select array_agg(e.id order by e.submitted_at, e.id) into v_ends
    from public.guard_soundoffs e
   where e.guard_id = p_new.guard_id and e.type = 'end' and e.deleted_at is null
     and e.submitted_at >= ((v_day::text || ' 00:00:00+08')::timestamptz)
     and public.soundoff_work_date(p_new.guard_id, 'end', e.submitted_at) = v_day;
  if v_ends is null then
    return;
  end if;

  if cardinality(v_ends) = 1 then
    -- the End row is locked first, so a report INSERT for it (which reads the sound-off FOR SHARE) either is seen below or waits and then finds the End gone
    select * into v_e from public.guard_soundoffs e where e.id = v_ends[1] and e.deleted_at is null for update;
    if found and not v_e.filed_on_behalf
       and clock_timestamp() < v_e.submitted_at + interval '30 minutes'
       and not exists (select 1 from public.duty_extensions x where x.soundoff_id = v_e.id)
       and not exists (select 1 from public.undertime_reports u where u.soundoff_id = v_e.id) then
      -- the Start this End closes (the rule of soundoff_work_date): the latest live Start before it with no live End between
      select s.id, s.submitted_at into v_s, v_s_at
        from public.guard_soundoffs s
       where s.guard_id = v_e.guard_id and s.type = 'start' and s.deleted_at is null and s.submitted_at < v_e.submitted_at
         and not exists (select 1 from public.guard_soundoffs x
                          where x.guard_id = v_e.guard_id and x.type = 'end' and x.deleted_at is null
                            and x.submitted_at > s.submitted_at and x.submitted_at < v_e.submitted_at)
       order by s.submitted_at desc, s.id desc
       limit 1;
      v_ids := array_remove(array[v_e.id, v_s], null);
      -- R1-B1: the soft delete fires the neighbourhood rebuild (rederive_dtr_neighborhood: every work date of a live Start / End within 2 days of either row), which deletes and recreates each
      -- soundoff-derived cell without looking at its confirmation (the confirmation audit rows go with the cell). A cell there that is confirmed, sits in a closed payroll period, or has ANY confirmation
      -- audit history (R2-B2: confirmed once and unconfirmed since) is not rewritten by this path: refused (the trash RPC refuses the first two cases).
      if exists (
        select 1 from public.dtr_entries d
         where d.guard_id = p_new.guard_id
           and d.work_date in (
                 select public.soundoff_work_date(g.guard_id, g.type, g.submitted_at)
                   from public.guard_soundoffs g
                  where g.guard_id = p_new.guard_id and g.type in ('start', 'end') and g.deleted_at is null
                    and (g.submitted_at between v_e.submitted_at - interval '2 days' and v_e.submitted_at + interval '2 days'
                         or g.submitted_at between v_s_at - interval '2 days' and v_s_at + interval '2 days'))
           and (d.confirmed_at is not null or d.confirmed_by is not null
                or exists (select 1 from public.dtr_confirmation_audit ca where ca.dtr_entry_id = d.id)
                or exists (select 1 from public.detachments dt
                             join public.payroll_periods pp on pp.batch_id = dt.batch_id
                            where dt.id = d.detachment_id and pp.status = 'closed' and d.work_date between pp.start_date and pp.end_date))
      ) then
        raise exception using errcode = 'EWS04', message = 'day_already_ended';
      end if;
      -- the confirmation the guard gave: the End AND the Start the app showed, 'end-id[,start-id]@version' (jsonb, read as the other header checks do; anything undecodable reads as "not sent").
      -- R1-B2: a Start that appeared or changed after the dialog opened is a different erase, so the token no longer matches and the dialog is asked again.
      -- R2-B1: version = a digest of the End's hours and last edit time (updated_at is set by every staff or own edit, and is null on a never-edited row): a correction made after the dialog opened
      -- changes it, so the old confirmation no longer matches and the dialog is asked again with the new figures.
      v_tok := v_e.id::text || coalesce(',' || v_s::text, '')
               || '@' || md5(coalesce(v_e.hours_rendered::text, '') || '|' || coalesce(extract(epoch from v_e.updated_at)::text, ''));
      v_hdr := nullif(current_setting('request.headers', true), '');
      if v_hdr is not null and pg_input_is_valid(v_hdr, 'jsonb') then
        v_rd := v_hdr::jsonb ->> 'x-ew-replace-day';
      end if;
      if v_rd is null or lower(btrim(v_rd)) is distinct from v_tok then
        raise exception using errcode = 'EWS04', message = 'end_replace_day_confirm', detail = v_tok;
      end if;
      begin
        -- the existing re-derive triggers rebuild the day's DTR cell inside this transaction
        update public.guard_soundoffs s set deleted_at = now(), deleted_by = auth.uid() where s.id = any (v_ids) and s.deleted_at is null;
        insert into public.audit_log (actor_id, actor_email, actor_role, action, resource_type, resource_id, ip, user_agent, metadata)
        values (auth.uid(), (select lower(pr.email) from public.profiles pr where pr.id = auth.uid()), 'guard', 'soundoff.soft_delete', 'guard_soundoffs', v_e.id::text, null, null,
                jsonb_build_object('count', cardinality(v_ids), 'ids', to_jsonb(v_ids), 'guard_id', p_new.guard_id, 'detachment_id', v_e.detachment_id, 'reason', 'second_start_same_day'));
        -- R1-B2: the open-Start rule is re-judged AFTER the erase (the caller's check ran before it): when another own Start is still open, the new Start would be a second open one; the sub-transaction undoes the erase
        if exists (select 1 from public.guard_soundoffs__own_open_start(p_new.guard_id, least(now(), p_new.submitted_at))) then
          raise exception 'another own Start is still open';
        end if;
      exception
        when query_canceled or lock_not_available or deadlock_detected then
          raise;   -- busy: the app retries the whole Start
        when others then
          raise exception using errcode = 'EWS04', message = 'day_already_ended';
      end;
      return;
    end if;
  end if;
  raise exception using errcode = 'EWS04', message = 'day_already_ended';
end
$fn$;
revoke all on function public.guard_soundoffs_replace_day(public.guard_soundoffs) from public, anon, authenticated;

-- 3. Patch the six live bodies in place.
do $patch$
declare
  v_sig   text[] := array[
    'public.restore_guard_soundoff_locked(uuid, uuid, text, text)',
    'public.soundoff_delete_duplicate_copy(text, uuid, uuid)',
    'public.soundoff_keep_earliest_delete_rest(text, uuid, uuid[], uuid)',
    'public.soundoff_delete_quick_repeats(uuid[], uuid, integer)',
    'public.guard_soundoffs_filing_time()',
    'public.guard_soundoffs_open_start_check()'];
  v_head  text[] := array[
    $h$public.restore_guard_soundoff_locked(p_actor uuid, p_id uuid, p_ip text, p_user_agent text) returns jsonb language plpgsql security invoker set search_path = ''$h$,
    $h$public.soundoff_delete_duplicate_copy(p_source text, p_id uuid, p_actor uuid) returns text language plpgsql set search_path to 'public', 'pg_temp'$h$,
    $h$public.soundoff_keep_earliest_delete_rest(p_source text, p_keep_id uuid, p_delete_ids uuid[], p_actor uuid) returns jsonb language plpgsql set search_path to 'public', 'pg_temp'$h$,
    $h$public.soundoff_delete_quick_repeats(p_delete_ids uuid[], p_actor uuid, p_max_gap_seconds integer default 60) returns table(source text, deleted_id uuid, kept_id uuid) language plpgsql set search_path to 'public', 'pg_temp'$h$,
    $h$public.guard_soundoffs_filing_time() returns trigger language plpgsql security definer set search_path = ''$h$,
    $h$public.guard_soundoffs_open_start_check() returns trigger language plpgsql security definer set search_path = ''$h$];
  v_mark  text[] := array['soundoff_own_end_blocked', 'soundoff_own_end_blocked', 'soundoff_own_end_blocked', 'soundoff_own_end_blocked', 'caller_owns_employee', 'guard_soundoffs_replace_day'];
  v_anchor text[] := array[
    $a$update public.guard_soundoffs s set deleted_at = null, deleted_by = null where s.id = p_id and s.deleted_at is not null;$a$,
    $a$update public.guard_soundoffs set deleted_at = now(), deleted_by = p_actor$a$,
    $a$with u as ($a$ || chr(10) || $a$      update public.guard_soundoffs r$a$,
    $a$return query$a$ || chr(10) || $a$      with u as ($a$ || chr(10) || $a$        update public.guard_soundoffs r$a$,
    $a$if (select public.is_admin_tier()) then$a$,
    $a$message = 'open_start_exists';$a$ || chr(10) || $a$  end if;$a$];
  v_new   text[] := array[
    $n$if public.soundoff_own_end_blocked(p_actor, v_guard, array[p_id]) then
    return jsonb_build_object('status', 'own_record_locked');
  end if;
  update public.guard_soundoffs s set deleted_at = null, deleted_by = null where s.id = p_id and s.deleted_at is not null;$n$,
    $n$if public.soundoff_own_end_blocked(p_actor, t.guard_id, array[p_id]) then return 'own_record_locked'; end if;
    update public.guard_soundoffs set deleted_at = now(), deleted_by = p_actor$n$,
    $n$if public.soundoff_own_end_blocked(p_actor, t.guard_id, array(select r.id from public.guard_soundoffs r
         where r.id = any (v_locked) and r.id = any (coalesce(p_delete_ids, '{}')) and r.id <> p_keep_id and r.last_edited_by is null and r.deleted_at is null)) then
      return jsonb_build_object('status', 'own_record_locked');
    end if;
    with u as ($n$ || chr(10) || $n$      update public.guard_soundoffs r$n$,
    $n$continue when public.soundoff_own_end_blocked(p_actor, k.guard_id, array(select r.id from public.guard_soundoffs r
         where r.id = any (v_locked) and r.id = any (p_delete_ids) and r.id <> v_keep and r.deleted_at is null));
    return query$n$ || chr(10) || $n$      with u as ($n$ || chr(10) || $n$        update public.guard_soundoffs r$n$,
    -- #170: an admin-tier session may not back-fill a Start / End on a record it owns: a back-fill carries filed_on_behalf or an edit_reason_code (refused here), and without a marker the admin's own row is no longer exempt
    -- (R1-F1): it falls through to the guard's own rules below, so a back-dated own row is refused by the 60-second filing-time window. The admin's own plain filing at now() passes it.
    $n$if new.type in ('start', 'end') and (select public.is_admin_tier()) and public.caller_owns_employee(new.guard_id) then
    if new.filed_on_behalf or new.edit_reason_code is not null then
      raise exception using errcode = '42501', message = 'soundoff_self_backfill_refused';
    end if;
  elsif (select public.is_admin_tier()) then$n$,
    $n$message = 'open_start_exists';
  end if;
  -- #3554: a second own Start on a work date that already has an End
  perform public.guard_soundoffs_replace_day(new);$n$];
  i int;
  v_src text;
  v_cnt int;
  v_out text;
begin
  for i in 1 .. array_length(v_sig, 1) loop
    select p.prosrc into v_src from pg_proc p where p.oid = to_regprocedure(v_sig[i]);
    if v_src is null then
      raise exception 'own_end_tools_and_second_start: % is missing; nothing changed', v_sig[i];
    end if;
    if strpos(v_src, v_mark[i]) > 0 then
      raise notice 'own_end_tools_and_second_start: % already patched, skipped', v_sig[i];
      continue;
    end if;
    v_cnt := (length(v_src) - length(replace(v_src, v_anchor[i], ''))) / length(v_anchor[i]);
    if v_cnt <> 1 then
      raise exception 'own_end_tools_and_second_start: the anchor of % was found % times (expected once): the function changed since this file was written; nothing changed', v_sig[i], v_cnt;
    end if;
    v_out := replace(v_src, v_anchor[i], v_new[i]);
    execute format('create or replace function %s as %L', v_head[i], v_out);
  end loop;
end
$patch$;

revoke all on function public.restore_guard_soundoff_locked(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.soundoff_delete_duplicate_copy(text, uuid, uuid) from public, anon, authenticated;
revoke all on function public.soundoff_keep_earliest_delete_rest(text, uuid, uuid[], uuid) from public, anon, authenticated;
revoke all on function public.soundoff_delete_quick_repeats(uuid[], uuid, integer) from public, anon, authenticated;
grant execute on function public.restore_guard_soundoff_locked(uuid, uuid, text, text) to service_role;
grant execute on function public.soundoff_delete_duplicate_copy(text, uuid, uuid) to service_role;
grant execute on function public.soundoff_keep_earliest_delete_rest(text, uuid, uuid[], uuid) to service_role;
grant execute on function public.soundoff_delete_quick_repeats(uuid[], uuid, integer) to service_role;
revoke all on function public.guard_soundoffs_filing_time() from public, anon, authenticated;
revoke all on function public.guard_soundoffs_open_start_check() from public, anon, authenticated;

-- 4. Postconditions: every problem is collected and raised once.
do $post$
declare
  v_problems text[] := array[]::text[];
  v_src text; v_def boolean; v_cfg text[];
  v_sig text;
begin
  for v_sig in select unnest(array[
      'public.restore_guard_soundoff_locked(uuid, uuid, text, text)', 'public.soundoff_delete_duplicate_copy(text, uuid, uuid)',
      'public.soundoff_keep_earliest_delete_rest(text, uuid, uuid[], uuid)', 'public.soundoff_delete_quick_repeats(uuid[], uuid, integer)']) loop
    select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = v_sig::regprocedure;
    if strpos(v_src, 'soundoff_own_end_blocked') = 0 or v_def is not false then
      v_problems := v_problems || format('%s lost the own-record call or is SECURITY DEFINER', v_sig);
    end if;
    if v_sig like '%restore%' and v_cfg is distinct from array['search_path=""'] then
      v_problems := v_problems || format('%s lost search_path "" (%s)', v_sig, v_cfg);
    end if;
    if v_sig not like '%restore%' and v_cfg is distinct from array['search_path=public, pg_temp'] then
      v_problems := v_problems || format('%s lost its search_path (%s)', v_sig, v_cfg);
    end if;
    if has_function_privilege('authenticated', v_sig, 'EXECUTE') or has_function_privilege('anon', v_sig, 'EXECUTE') or has_function_privilege('public', v_sig, 'EXECUTE')
       or not has_function_privilege('service_role', v_sig, 'EXECUTE') then
      v_problems := v_problems || format('%s is not executable by service_role only', v_sig);
    end if;
  end loop;

  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.soundoff_own_end_blocked(uuid, uuid, uuid[])'::regprocedure;
  if v_def is not false or v_cfg is distinct from array['search_path=""'] or strpos(v_src, 'linked_user_ids') = 0 or strpos(v_src, 'for share') = 0 then
    v_problems := v_problems || format('soundoff_own_end_blocked is not SECURITY INVOKER with search_path "" or lost its ownership read (%s)', v_cfg);
  end if;
  if has_function_privilege('authenticated', 'public.soundoff_own_end_blocked(uuid, uuid, uuid[])', 'EXECUTE') or has_function_privilege('anon', 'public.soundoff_own_end_blocked(uuid, uuid, uuid[])', 'EXECUTE')
     or has_function_privilege('public', 'public.soundoff_own_end_blocked(uuid, uuid, uuid[])', 'EXECUTE') or not has_function_privilege('service_role', 'public.soundoff_own_end_blocked(uuid, uuid, uuid[])', 'EXECUTE') then
    v_problems := v_problems || 'soundoff_own_end_blocked is not executable by service_role only'::text;
  end if;

  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.guard_soundoffs_replace_day(public.guard_soundoffs)'::regprocedure;
  if v_def is not true or v_cfg is distinct from array['search_path=""'] or strpos(v_src, 'EWS04') = 0 or strpos(v_src, 'end_replace_day_confirm') = 0 or strpos(v_src, 'day_already_ended') = 0
     or strpos(v_src, 'x-ew-replace-day') = 0 or strpos(v_src, 'interval ''30 minutes''') = 0 or strpos(v_src, 'soundoff.soft_delete') = 0
     or strpos(v_src, 'payroll_periods') = 0 or strpos(v_src, 'confirmed_at') = 0 or strpos(v_src, 'guard_soundoffs__own_open_start') = 0
     or strpos(v_src, 'dtr_confirmation_audit') = 0 or strpos(v_src, 'md5(') = 0 or strpos(v_src, 'hours_rendered') = 0 then
    v_problems := v_problems || format('guard_soundoffs_replace_day is not SECURITY DEFINER with search_path "" or lost one of its rules (%s)', v_cfg);
  end if;
  if has_function_privilege('authenticated', 'public.guard_soundoffs_replace_day(public.guard_soundoffs)', 'EXECUTE') or has_function_privilege('anon', 'public.guard_soundoffs_replace_day(public.guard_soundoffs)', 'EXECUTE')
     or has_function_privilege('public', 'public.guard_soundoffs_replace_day(public.guard_soundoffs)', 'EXECUTE') then
    v_problems := v_problems || 'guard_soundoffs_replace_day is executable by a session role'::text;
  end if;

  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.guard_soundoffs_open_start_check()'::regprocedure;
  if v_def is not true or v_cfg is distinct from array['search_path=""'] or strpos(v_src, 'guard_soundoffs_replace_day') = 0 or strpos(v_src, 'open_start_exists') = 0
     or strpos(v_src, 'x-ew-expected-start') = 0 or strpos(v_src, 'later_start_by_staff') = 0 then
    v_problems := v_problems || format('guard_soundoffs_open_start_check lost a rule or the replace-day call (%s)', v_cfg);
  end if;
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.guard_soundoffs_filing_time()'::regprocedure;
  if v_def is not true or v_cfg is distinct from array['search_path=""'] or strpos(v_src, 'soundoff_filing_time_refused') = 0 or strpos(v_src, 'soundoff_self_backfill_refused') = 0
     or strpos(v_src, 'caller_owns_employee') = 0 or strpos(v_src, 'elsif (select public.is_admin_tier())') = 0 then
    v_problems := v_problems || format('guard_soundoffs_filing_time lost a rule or the admin own-record refusal (%s)', v_cfg);
  end if;
  if has_function_privilege('authenticated', 'public.guard_soundoffs_filing_time()', 'EXECUTE') or has_function_privilege('anon', 'public.guard_soundoffs_filing_time()', 'EXECUTE')
     or has_function_privilege('public', 'public.guard_soundoffs_filing_time()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.guard_soundoffs_open_start_check()', 'EXECUTE') or has_function_privilege('anon', 'public.guard_soundoffs_open_start_check()', 'EXECUTE')
     or has_function_privilege('public', 'public.guard_soundoffs_open_start_check()', 'EXECUTE') then
    v_problems := v_problems || 'a patched trigger function is executable by a session role'::text;
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'own_end_tools_and_second_start postconditions not met: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
