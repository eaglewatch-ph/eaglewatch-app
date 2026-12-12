-- supabase/migrations/20270105110500_report_follows_soundoff_post.sql
-- EW item 8: an extension / undertime report is filed at the post and store of the sound-off it names, judged by the database.
--
-- WHY. The app files an End and then, one round trip later, its report (duty_extensions / undertime_reports) with the End's post and store it cached from the first insert.
-- If an edit moved the End to another post in between, the edit (20270105110300) found no report yet to refuse on, and the report then landed at the OLD post with the old store.
-- Owner decision 2026-11-28: a sound-off with any linked report cannot change post; this trigger closes the other half, the report that arrives AFTER a move, and the reports
-- that are pointed at a different post or sound-off afterwards (R3-B3).
--
-- WHAT THIS ADDS. guard_report_follows_soundoff_post_trg, a BEFORE INSERT OR UPDATE OF detachment_id, soundoff_id, guard_id, submitted_by ROW trigger on public.duty_extensions and on
-- public.undertime_reports. When NEW.soundoff_id is not null it reads that sound-off FOR SHARE (an in-flight edit holding the row FOR UPDATE, 20270105110300, makes it wait,
-- then it sees the committed post). The insert / update is refused (sqlstate EWR01, a fixed message, no data) when
--   * the sound-off's detachment_id is DISTINCT FROM NEW.detachment_id (the report names a post its sound-off is not at), or
--   * the sound-off's guard_id or submitted_by is DISTINCT FROM the report's (R3-B1: a report may only hang on its OWN guard's sound-off; the report INSERT policies check the
--     submitter's identity and nothing about the sound-off, and any linked report blocks every later post correction of that sound-off). The only app writer, submitGuardSoundoffImpl,
--     files the End and the report with the same guard_id and submitted_by.
-- otherwise NEW.store_id := the sound-off's store_id (the one 20270105110400 stamped). A report with no soundoff_id is untouched.
-- On UPDATE the check runs only when detachment_id, soundoff_id, guard_id or submitted_by actually changed (no app or migration writes the last two on a report) (a review / audit write never pays for it, a store_id sent alone is left as it is).
--
-- MERGE EXEMPTION (R3-B3). merge_detachment (20270105110100) relabels duty_extensions BEFORE the sound-offs and undertime_reports AFTER them, so for one statement the report and its
-- sound-off are at different posts by design. The exemption is the one 20270105110400 uses for the sound-offs: an INVOKER mark trigger (guard_report_follows_soundoff_post_0_trg,
-- sorts first) decides it, because only an invoker function sees the role that ran the statement (current_user): the UPDATE counts as the merge's own only when it runs under the
-- OWNER of merge_detachment and leaves soundoff_id alone (the merge only relabels detachment_id). The decision is written into a transaction setting that is overwritten on EVERY insert /
-- update and read-and-cleared by the definer trigger, so nothing a session sets by hand survives into it. Unlike the sound-off relabel, no ew.one_store_relabel flag is set around these
-- two statements (110100 is already applied and is not edited here), so the flag cannot be part of the test; a session role (authenticated, anon, service_role) never runs as the owner.
--
-- SECURITY DEFINER (the check), deliberately: FOR SHARE on guard_soundoffs needs row-lock rights (UPDATE privilege plus an UPDATE policy), which a guard's session does not have (guards
-- cannot UPDATE guard_soundoffs; they file reports in their own session). The function reads only guard_soundoffs.detachment_id / store_id / guard_id / submitted_by and writes nothing;
-- search_path is pinned (pg_catalog first, pg_temp last); EXECUTE is revoked from public, anon and authenticated (a trigger needs no EXECUTE grant). The mark function is INVOKER and
-- touches no table.
--
-- ORDER: with 110300 and 110400, before the app code that maps the new refusal. An old app is unaffected (its report carries the same post, guard and submitter it just filed, and gets
-- the sound-off's store).
-- ROLLBACK: drop trigger guard_report_follows_soundoff_post_trg on public.duty_extensions; drop trigger guard_report_follows_soundoff_post_trg on public.undertime_reports;
-- drop trigger guard_report_follows_soundoff_post_0_trg on public.duty_extensions; drop trigger guard_report_follows_soundoff_post_0_trg on public.undertime_reports;
-- drop function public.guard_report_follows_soundoff_post(); drop function public.guard_report_follows_soundoff_post_mark();

set local lock_timeout = '5s';

-- 1. The mark: INVOKER, always overwrites, so only merge_detachment's own relabel of a report's post can set it.
create or replace function public.guard_report_follows_soundoff_post_mark()
returns trigger
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  perform set_config('ew.report_post_keep', case
    when tg_op = 'UPDATE'
     and new.soundoff_id is not distinct from old.soundoff_id
     and current_user = (select o.rolname from pg_catalog.pg_proc p join pg_catalog.pg_roles o on o.oid = p.proowner where p.oid = to_regprocedure('public.merge_detachment(uuid,uuid)'))
    then '1' else '' end, true);
  return new;
end
$$;
revoke all on function public.guard_report_follows_soundoff_post_mark() from public, anon, authenticated;

-- 2. The check.
create or replace function public.guard_report_follows_soundoff_post()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_det   uuid;
  v_store uuid;
  v_guard uuid;
  v_by    uuid;
  v_found boolean;
  v_keep  text := coalesce(current_setting('ew.report_post_keep', true), '');
begin
  perform set_config('ew.report_post_keep', '', true);
  if tg_op = 'UPDATE' then
    if new.detachment_id is not distinct from old.detachment_id and new.soundoff_id is not distinct from old.soundoff_id
       and new.guard_id is not distinct from old.guard_id and new.submitted_by is not distinct from old.submitted_by then
      return new;
    end if;
    if v_keep = '1' then
      return new;  -- merge_detachment's own relabel (see the header)
    end if;
  end if;
  if new.soundoff_id is null then
    return new;
  end if;
  select s.detachment_id, s.store_id, s.guard_id, s.submitted_by, true into v_det, v_store, v_guard, v_by, v_found
    from public.guard_soundoffs s where s.id = new.soundoff_id for share;
  if v_found is not true then
    return new;  -- no such sound-off: the foreign key answers
  end if;
  if v_det is distinct from new.detachment_id
     or v_guard is distinct from new.guard_id
     or v_by is distinct from new.submitted_by then
    raise exception 'report_post_mismatch' using errcode = 'EWR01';
  end if;
  new.store_id := v_store;
  return new;
end
$$;
revoke all on function public.guard_report_follows_soundoff_post() from public, anon, authenticated;

drop trigger if exists guard_report_follows_soundoff_post_0_trg on public.duty_extensions;
create trigger guard_report_follows_soundoff_post_0_trg before insert or update of detachment_id, soundoff_id, guard_id, submitted_by on public.duty_extensions
  for each row execute function public.guard_report_follows_soundoff_post_mark();
drop trigger if exists guard_report_follows_soundoff_post_trg on public.duty_extensions;
create trigger guard_report_follows_soundoff_post_trg before insert or update of detachment_id, soundoff_id, guard_id, submitted_by on public.duty_extensions
  for each row execute function public.guard_report_follows_soundoff_post();

drop trigger if exists guard_report_follows_soundoff_post_0_trg on public.undertime_reports;
create trigger guard_report_follows_soundoff_post_0_trg before insert or update of detachment_id, soundoff_id, guard_id, submitted_by on public.undertime_reports
  for each row execute function public.guard_report_follows_soundoff_post_mark();
drop trigger if exists guard_report_follows_soundoff_post_trg on public.undertime_reports;
create trigger guard_report_follows_soundoff_post_trg before insert or update of detachment_id, soundoff_id, guard_id, submitted_by on public.undertime_reports
  for each row execute function public.guard_report_follows_soundoff_post();
