-- supabase/migrations/20270218100200_end_report_judge_helpers.sql
-- EW #3342 (file 1 of 2). The filing rule of a guard's own End, extracted from the report trigger into two helpers so the in-window edit of file 2 judges and files a report with EXACTLY the same code.
--
-- WHY. A guard's own End (and its extension / undertime report) was judged only at filing (guard_soundoffs_end_report, 20270126110100). The edit RPC (20270126110000) now has to re-judge an End the guard changes inside its
--   30-minute window, and file the report that change needs. Two copies of the rule would drift, so the trigger's derivation and its two INSERTs become functions the trigger and the edit RPC both call.
--
-- WHAT (a pure move; nothing the trigger decides changes).
--   1. public.end_report_judge(p_guard, p_detachment, p_shift, p_hours, p_at) returns one row (work_date, prescribed, kind): work_date = soundoff_work_date(guard, 'end', p_at); prescribed = prescribed_hours_for_shift(post, work_date, shift);
--      kind = 'extension' | 'undertime' | NULL (NULL = no report: hours null or <= 0, no prescribed hours, or equal). Exactly lib/soundoff/prescribed.ts classifyDivergence. SECURITY INVOKER, language sql, stable.
--   2. public.end_report_file(p_row, p_work, p_presc, p_kind, p_reason, p_relief) returns void: the duty_extensions / undertime_reports INSERT (the columns and the 2-decimal rounding the trigger wrote). Errors propagate to the caller.
--      SECURITY INVOKER; the caller's privileges apply (the trigger is SECURITY DEFINER and so runs it as the owner; the edit RPC is the service role).
--   3. public.guard_soundoffs_end_report(): CREATE OR REPLACE with the same exemptions, header parsing and EWR03 wrapper; the derivation and the INSERT are now calls to the two helpers. SECURITY DEFINER, search_path = '' carried (h33).
--   Both helpers: REVOKE ALL FROM public, anon, authenticated; GRANT EXECUTE TO service_role (h28). The trigger function keeps its revoke.
--
-- ORDER (owner 2026-12-14). NOT marked apply-after-deploy: this file and 20270218100300 are applied BEFORE the app deploys, on an explicit owner go (docs/agent-guide/schema.md, "explicit go BEFORE the merge"). The old app against the new
--   database fails closed (an own edit the database refuses answers the generic "Could not save the edit"); nothing gets looser. This file alone changes no behaviour.
--
-- PRE-CHECK (read-only on production: supabase db query --read-only --remote=<ref>):
--   select md5(p.prosrc) from pg_proc p where p.oid = 'public.guard_soundoffs_end_report()'::regprocedure;   -- a223ab0200203f239510227aff9ec0c8 (20270126110100; computed on the replayed local stack)
--
-- ROLLBACK (one transaction): re-run the create or replace function public.guard_soundoffs_end_report of 20270126110100_own_end_report_atomic.sql verbatim (md5 a223ab0200203f239510227aff9ec0c8; its revoke is unchanged), then
--   drop function public.end_report_file(public.guard_soundoffs, date, numeric, text, text, boolean); drop function public.end_report_judge(uuid, uuid, text, numeric, timestamptz);
--   (file 2 must be rolled back FIRST: its edit RPC calls both helpers).
-- admin-tier-ok: guard_soundoffs_end_report — has_admin_tier_role(p.roles) only EXEMPTS an admin-tier backfill (the same exemption as guard_soundoffs_open_start_check); it grants nothing.
-- active-gate-ok: guard_soundoffs_end_report — not a caller gate: a trigger that only decides whether a report is owed for a row the caller's own policy already admitted.
-- replay-ok: the guard reads only objects earlier migrations created.

set local lock_timeout = '5s';

-- 0. Guard: only the body of 20270126110100 (a re-apply of this file is refused too: its own result differs), and everything the helpers call must exist.
do $pre$
declare
  v_md5 text;
begin
  select md5(p.prosrc) into v_md5 from pg_proc p where p.oid = to_regprocedure('public.guard_soundoffs_end_report()');
  if v_md5 is distinct from 'a223ab0200203f239510227aff9ec0c8' then
    raise exception 'end_report_judge_helpers: guard_soundoffs_end_report is missing or not the body this migration was written against (md5 %); nothing changed', v_md5;
  end if;
  if to_regprocedure('public.soundoff_work_date(uuid, text, timestamptz)') is null
     or to_regprocedure('public.prescribed_hours_for_shift(uuid, date, text)') is null
     or to_regprocedure('public.caller_owns_employee(uuid)') is null
     or to_regprocedure('public.has_admin_tier_role(text[])') is null
     or to_regclass('public.duty_extensions') is null or to_regclass('public.undertime_reports') is null then
    raise exception 'end_report_judge_helpers: a function or table this migration relies on is missing; nothing changed';
  end if;
end
$pre$;

-- 1. The judgment: what a self-filed End owes, from the End's own values.
create or replace function public.end_report_judge(p_guard uuid, p_detachment uuid, p_shift text, p_hours numeric, p_at timestamptz)
returns table (work_date date, prescribed numeric, kind text)
language sql
stable
security invoker
set search_path = ''
as $fn$
  select w.d, p.h,
         case when p_hours is null or p_hours <= 0 or p.h is null then null
              when p_hours > p.h then 'extension'
              when p_hours < p.h then 'undertime'
              else null end
    from (select public.soundoff_work_date(p_guard, 'end', p_at) as d) w,
         lateral (select public.prescribed_hours_for_shift(p_detachment, w.d, p_shift) as h) p
$fn$;

-- 2. The filing: one report row, bound to the End, with the 2-decimal figures.
create or replace function public.end_report_file(p_row public.guard_soundoffs, p_work date, p_presc numeric, p_kind text, p_reason text, p_relief boolean)
returns void
language plpgsql
security invoker
set search_path = ''
as $fn$
begin
  if p_kind = 'extension' then
    insert into public.duty_extensions
      (guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours, reason, relief_arrived)
    values
      (p_row.guard_id, p_row.submitted_by, p_row.detachment_id, p_row.id, p_work, p_presc, p_row.hours_rendered, round(p_row.hours_rendered - p_presc, 2), p_reason, p_relief);
  elsif p_kind = 'undertime' then
    insert into public.undertime_reports
      (guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, shortage_hours, reason, relief_arrived)
    values
      (p_row.guard_id, p_row.submitted_by, p_row.detachment_id, p_row.id, p_work, p_presc, p_row.hours_rendered, round(p_presc - p_row.hours_rendered, 2), p_reason, p_relief);
  else
    raise exception 'end_report_file: kind must be extension or undertime' using errcode = '22023';
  end if;
end
$fn$;

revoke all on function public.end_report_judge(uuid, uuid, text, numeric, timestamptz) from public, anon, authenticated;
revoke all on function public.end_report_file(public.guard_soundoffs, date, numeric, text, text, boolean) from public, anon, authenticated;
grant execute on function public.end_report_judge(uuid, uuid, text, numeric, timestamptz) to service_role;
grant execute on function public.end_report_file(public.guard_soundoffs, date, numeric, text, text, boolean) to service_role;

-- 3. The trigger function: the body of 20270126110100 with the derivation and the INSERTs moved into the helpers.
create or replace function public.guard_soundoffs_end_report()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_uid    uuid := auth.uid();
  v_work   date;
  v_presc  numeric;
  v_kind   text;
  v_hdr    text;
  v_raw    text;
  v_json   jsonb;
  v_reason text;
  v_relief boolean;
begin
  -- who is judged: a session that filed its OWN End (the rules of guard_soundoffs_open_start_check); nobody else needs a report from this write
  if v_uid is null or coalesce(auth.role(), '') = 'service_role' or new.filed_on_behalf
     or new.submitted_by is distinct from v_uid or not public.caller_owns_employee(new.guard_id) then
    return new;
  end if;
  if new.edit_reason_code is not null
     and exists (select 1 from public.profiles p where p.id = v_uid and p.status = 'active'
                  and (coalesce(p.roles, '{}'::text[]) && array['sa', 'supervisor']::text[] or public.has_admin_tier_role(p.roles))) then
    return new;
  end if;

  -- classifyDivergence: no honest comparison (no hours, hours <= 0, no prescribed hours) means no report
  if new.hours_rendered is null or new.hours_rendered <= 0 then
    return new;
  end if;
  select j.work_date, j.prescribed, j.kind into v_work, v_presc, v_kind
    from public.end_report_judge(new.guard_id, new.detachment_id, new.shift, new.hours_rendered, new.submitted_at) j;
  if v_kind is null then
    return new;
  end if;

  -- the report the guard wrote: header x-ew-end-report (jsonb, read as request.headers is in guard_soundoffs_open_start_check); any decode problem reads as "not sent"
  v_hdr := nullif(current_setting('request.headers', true), '');
  if v_hdr is not null and pg_input_is_valid(v_hdr, 'jsonb') then
    v_raw := v_hdr::jsonb ->> 'x-ew-end-report';
    if v_raw is not null then
      begin
        v_raw := convert_from(decode(v_raw, 'base64'), 'UTF8');
        if pg_input_is_valid(v_raw, 'jsonb') then
          v_json := v_raw::jsonb;
        end if;
      exception when others then
        v_json := null;
      end;
    end if;
  end if;
  if jsonb_typeof(v_json) = 'object' and jsonb_typeof(v_json -> 'reason') = 'string' then
    v_reason := left(regexp_replace(v_json ->> 'reason', '^\s+|\s+$', '', 'g'), 1000);
  end if;
  if v_reason is null or v_reason = '' then
    raise exception using errcode = 'EWR03', message = 'end_report_missing';
  end if;
  v_relief := coalesce(v_json ->> 'relief', '') = 'yes';

  begin
    perform public.end_report_file(new, v_work, v_presc, v_kind, v_reason, v_relief);
  exception
    when query_canceled or lock_not_available or deadlock_detected then
      raise;   -- busy: the app retries the whole End
    when others then
      raise exception using errcode = 'EWR03', message = 'end_report_failed';
  end;
  return new;
end
$fn$;
revoke all on function public.guard_soundoffs_end_report() from public, anon, authenticated;

-- 4. Postconditions: each function's own responsibility and ACL. (The trigger body no longer holds the derivation; the helpers do.)
do $post$
declare
  v_problems text[] := '{}';
  v_src text; v_def boolean; v_cfg text[];
  v_sig text;
begin
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.guard_soundoffs_end_report()'::regprocedure;
  if v_def is not true or v_cfg is distinct from array['search_path=""'] then
    v_problems := array_append(v_problems, format('guard_soundoffs_end_report is not SECURITY DEFINER with search_path "" (%s)', v_cfg));
  end if;
  if strpos(v_src, 'x-ew-end-report') = 0 or strpos(v_src, 'end_report_missing') = 0 or strpos(v_src, 'end_report_failed') = 0 or strpos(v_src, 'EWR03') = 0
     or strpos(v_src, 'filed_on_behalf') = 0 or strpos(v_src, 'caller_owns_employee') = 0 or strpos(v_src, 'end_report_judge') = 0 or strpos(v_src, 'end_report_file') = 0 then
    v_problems := array_append(v_problems, 'guard_soundoffs_end_report lost its header read, a refusal, the own-filing gate or a call to a helper');
  end if;

  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.end_report_judge(uuid, uuid, text, numeric, timestamptz)'::regprocedure;
  if v_def is not false or v_cfg is distinct from array['search_path=""'] or strpos(v_src, 'soundoff_work_date') = 0 or strpos(v_src, 'prescribed_hours_for_shift') = 0 then
    v_problems := array_append(v_problems, format('end_report_judge is not SECURITY INVOKER with search_path "" or lost its work-date / prescribed-hours derivation (%s)', v_cfg));
  end if;
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.end_report_file(public.guard_soundoffs, date, numeric, text, text, boolean)'::regprocedure;
  if v_def is not false or v_cfg is distinct from array['search_path=""'] or strpos(v_src, 'public.duty_extensions') = 0 or strpos(v_src, 'public.undertime_reports') = 0 then
    v_problems := array_append(v_problems, format('end_report_file is not SECURITY INVOKER with search_path "" or lost one of its two inserts (%s)', v_cfg));
  end if;

  foreach v_sig in array array['public.end_report_judge(uuid, uuid, text, numeric, timestamptz)', 'public.end_report_file(public.guard_soundoffs, date, numeric, text, text, boolean)'] loop
    if has_function_privilege('authenticated', v_sig, 'EXECUTE') or has_function_privilege('anon', v_sig, 'EXECUTE') or has_function_privilege('public', v_sig, 'EXECUTE')
       or not has_function_privilege('service_role', v_sig, 'EXECUTE') then
      v_problems := array_append(v_problems, format('%s is not executable by service_role only', v_sig));
    end if;
  end loop;
  if has_function_privilege('authenticated', 'public.guard_soundoffs_end_report()', 'EXECUTE')
     or has_function_privilege('anon', 'public.guard_soundoffs_end_report()', 'EXECUTE')
     or has_function_privilege('public', 'public.guard_soundoffs_end_report()', 'EXECUTE') then
    v_problems := array_append(v_problems, 'guard_soundoffs_end_report is executable by a session role');
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_soundoffs'::regclass and t.tgname = 'guard_soundoffs_end_report_trg'
                  and t.tgenabled <> 'D' and not t.tgisinternal and (t.tgtype & 1) = 1 and (t.tgtype & 2) = 0 and (t.tgtype & 4) = 4) then
    v_problems := array_append(v_problems, 'guard_soundoffs_end_report_trg is missing, disabled, or not AFTER INSERT FOR EACH ROW');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'end_report_judge_helpers postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
