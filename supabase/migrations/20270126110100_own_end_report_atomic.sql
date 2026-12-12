-- pipeline: apply-after-deploy
-- supabase/migrations/20270126110100_own_end_report_atomic.sql
-- EW #3310 (R1-B1, R1-B2, R1-B3). The duty-extension / undertime report of a guard's OWN End is written by the database in the same statement as the End.
--
-- WHY. submitGuardSoundoff judged the report before the End and wrote it in a second request after it. Three holes followed: (B1) a request that stopped between the two left an End with no report, and the replay of the
--   same client_submission_id answered "ok"; (B2) the prescribed hours were read twice (by the action, then again by the DTR derive at the End), so a change in between filed an End the DTR calls an extension / undertime
--   with no report; (B3) a guard's own API session could insert a divergent End straight into guard_soundoffs and skip the report altogether (the INSERT policy admits the guard's own row).
--
-- WHAT. guard_soundoffs_end_report_trg: AFTER INSERT, FOR EACH ROW, type = 'end'. For a SELF-filed End (an authenticated session whose auth.uid() is the submitter and owns the guard; not filed_on_behalf; not a staff
--   backfill: the exemptions of guard_soundoffs_open_start_check) it derives, inside the End's own transaction and under the guard lock the open-start check already took:
--     work_date  = soundoff_work_date(guard, 'end', submitted_at)            (what apply_soundoff_to_dtr anchors the End to)
--     prescribed = prescribed_hours_for_shift(detachment_id, work_date, shift)    (what apply_soundoff_to_dtr reads)
--     kind       = lib/soundoff/prescribed.ts classifyDivergence: no prescribed hours, or hours null / <= 0 -> none; hours > prescribed -> extension; < -> undertime.
--   Due: the request must carry the header x-ew-end-report = base64 of the UTF-8 JSON {"reason": text, "relief": "yes" | "no"} (base64 because an HTTP header is ASCII). A missing, undecodable or blank-reason header refuses
--   the End with SQLSTATE EWR03 / message end_report_missing (nothing is written). With it, the trigger inserts the duty_extensions / undertime_reports row (the columns and 2-decimal rounding the action used) in the same
--   statement; any failure of that insert is re-raised as EWR03 / end_report_failed (fixed text, never the raw error) except a lock wait / timeout / deadlock (57014, 55P03, 40P01), which keeps its code so the app answers "busy, retry".
--   The reason is cut to 1000 characters. A service role, an admin-tier / staff write for another guard, a staff backfill and a not-due End are not judged: no header needed, no report written.
--
-- SECURITY DEFINER, deliberately: soundoff_work_date is executable by service_role only, and the guard's own session reads only the rows its login filed (a Start filed by the guard's other login or by staff would be
--   invisible, giving a wrong work date). Every column of the report comes from the just-inserted sound-off or the header, the function acts only when auth.uid() is the submitter and owns the guard (what the report INSERT
--   policies check: submitted_by = auth.uid()), the report is a plain pending row (guard_report_review_session_writes accepts exactly that), and guard_report_follows_soundoff_post_trg still runs on the insert (store from the post).
--   search_path = '', every name schema-qualified, EXECUTE revoked from public, anon and authenticated (a trigger function is never called by a session).
--
-- ORDER. Marked apply-after-deploy: the app that sends the header must be live first, or every due End of the old app would be refused. The new app reads end_report_by_db (the column added below) from the End's own returned row:
--   true = the trigger existed when THIS End was inserted, so the database filed (or judged no) report: the app writes nothing. null or absent (a database without this file, or a row from before it; the app reads the insert with `*`, so a stale PostgREST
--   schema cache still returns the column) = no trigger judged this End: the app is the only writer, files the claim itself, and tells the guard when that fails. So the two orders both work, and an End that straddles the apply is never left without its report
--   nor given two. The signal is exact per row, not a time band: the column is added WITHOUT a default (existing rows stay null, a metadata-only change) and given `default true` in the SAME transaction that creates the trigger, so a row that
--   gets true by default was inserted after both committed together. The column is not forced by the trigger (it is AFTER INSERT and cannot change the row) and a client-sent value is harmless: the trigger judges every End whatever the column
--   says, and only the app's own action reads the value, from its own insert's response (it never sends one).
-- ROLLBACK: drop trigger guard_soundoffs_end_report_trg on public.guard_soundoffs; drop function public.guard_soundoffs_end_report(); alter table public.guard_soundoffs drop column end_report_by_db;   (the app then files the report itself, as before).
-- admin-tier-ok: guard_soundoffs_end_report — has_admin_tier_role(p.roles) only EXEMPTS an admin-tier backfill (the same exemption as guard_soundoffs_open_start_check); it grants nothing.
-- active-gate-ok: guard_soundoffs_end_report — not a caller gate: a trigger that only decides whether a report is owed for a row the caller's own policy already admitted.
-- replay-ok: the guard reads only objects earlier migrations created.

set local lock_timeout = '5s';

-- 0. Guard: everything this function calls must exist.
do $pre$
begin
  if to_regprocedure('public.soundoff_work_date(uuid, text, timestamptz)') is null
     or to_regprocedure('public.prescribed_hours_for_shift(uuid, date, text)') is null
     or to_regprocedure('public.caller_owns_employee(uuid)') is null
     or to_regprocedure('public.has_admin_tier_role(text[])') is null
     or to_regclass('public.duty_extensions') is null or to_regclass('public.undertime_reports') is null then
    raise exception 'own_end_report_atomic: a function or table this migration relies on is missing; nothing changed';
  end if;
end
$pre$;

-- 1. The trigger function.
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
  v_work  := public.soundoff_work_date(new.guard_id, 'end', new.submitted_at);
  v_presc := public.prescribed_hours_for_shift(new.detachment_id, v_work, new.shift);
  if v_presc is null then
    return new;
  end if;
  v_kind := case when new.hours_rendered > v_presc then 'extension' when new.hours_rendered < v_presc then 'undertime' else null end;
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
    if v_kind = 'extension' then
      insert into public.duty_extensions
        (guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours, reason, relief_arrived)
      values
        (new.guard_id, new.submitted_by, new.detachment_id, new.id, v_work, v_presc, new.hours_rendered, round(new.hours_rendered - v_presc, 2), v_reason, v_relief);
    else
      insert into public.undertime_reports
        (guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, shortage_hours, reason, relief_arrived)
      values
        (new.guard_id, new.submitted_by, new.detachment_id, new.id, v_work, v_presc, new.hours_rendered, round(v_presc - new.hours_rendered, 2), v_reason, v_relief);
    end if;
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

-- create or replace (no top-level DROP: a file applied verbatim by the auto-apply stalls on the DROP confirmation; docs/agent-guide/schema.md, 20270112100600)
create or replace trigger guard_soundoffs_end_report_trg after insert on public.guard_soundoffs
  for each row when (new.type = 'end') execute function public.guard_soundoffs_end_report();

-- 1b. The signal the app reads: "the trigger existed when THIS End was inserted". No default at ADD (existing rows stay null; metadata-only), then the default, in this transaction with the trigger above.
-- Meaningful for type = 'end' rows only (the other types get true too, and nothing reads it).
alter table public.guard_soundoffs add column if not exists end_report_by_db boolean;
alter table public.guard_soundoffs alter column end_report_by_db set default true;
comment on column public.guard_soundoffs.end_report_by_db is
  'true = inserted while guard_soundoffs_end_report_trg existed (the database judged the End''s extension / undertime report); null = an End from before it. Read by submitGuardSoundoff to decide whether the app files the claim.';

-- 2. Postconditions.
do $post$
declare
  v_problems text[] := '{}';
  v_src text; v_def boolean; v_cfg text[];
begin
  select p.prosrc, p.prosecdef, p.proconfig into v_src, v_def, v_cfg from pg_proc p where p.oid = 'public.guard_soundoffs_end_report()'::regprocedure;
  if v_def is not true or v_cfg is distinct from array['search_path=""'] then
    v_problems := array_append(v_problems, format('guard_soundoffs_end_report is not SECURITY DEFINER with search_path "" (%s)', v_cfg));
  end if;
  if strpos(v_src, 'x-ew-end-report') = 0 or strpos(v_src, 'end_report_missing') = 0 or strpos(v_src, 'end_report_failed') = 0 or strpos(v_src, 'EWR03') = 0
     or strpos(v_src, 'soundoff_work_date') = 0 or strpos(v_src, 'prescribed_hours_for_shift') = 0 or strpos(v_src, 'filed_on_behalf') = 0 or strpos(v_src, 'caller_owns_employee') = 0 then
    v_problems := array_append(v_problems, 'guard_soundoffs_end_report lost its header read, a refusal, the work-date / prescribed-hours derivation or the own-filing gate');
  end if;
  if has_function_privilege('authenticated', 'public.guard_soundoffs_end_report()', 'EXECUTE')
     or has_function_privilege('anon', 'public.guard_soundoffs_end_report()', 'EXECUTE')
     or has_function_privilege('public', 'public.guard_soundoffs_end_report()', 'EXECUTE') then
    v_problems := array_append(v_problems, 'guard_soundoffs_end_report is executable by a session role');
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_soundoffs'::regclass and t.tgname = 'guard_soundoffs_end_report_trg'
                  and t.tgenabled <> 'D' and not t.tgisinternal and (t.tgtype & 1) = 1 and (t.tgtype & 2) = 0 and (t.tgtype & 4) = 4) then
    v_problems := array_append(v_problems, 'guard_soundoffs_end_report_trg is missing, disabled, or not AFTER INSERT FOR EACH ROW');
  end if;
  if not exists (select 1 from information_schema.columns c
                  where c.table_schema = 'public' and c.table_name = 'guard_soundoffs' and c.column_name = 'end_report_by_db'
                    and c.data_type = 'boolean' and c.is_nullable = 'YES' and c.column_default = 'true') then
    v_problems := array_append(v_problems, 'guard_soundoffs.end_report_by_db is missing, not a nullable boolean, or its default is not true');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'own_end_report_atomic postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
