-- supabase/migrations/20270112100600_claim_store_follows_soundoff.sql
-- #2712: a store-only edit of an extension / undertime claim that hangs on a sound-off is put back to the sound-off's store.
--
-- WHY. guard_report_follows_soundoff_post_trg (20270105110500) fires on `update of detachment_id, soundoff_id, guard_id, submitted_by`, and its UPDATE early return ignores store_id.
-- An UPDATE that changes only store_id on a report whose soundoff_id is set therefore fired neither trigger, and the claim kept a store different from its sound-off's store.
-- Owner decision 2026-11-28: put the store back, do not refuse it.
--
-- WHAT. (a) The check function returns early on an UPDATE only when store_id is ALSO unchanged. (b) All four triggers (the mark and the check, on duty_extensions and on
-- undertime_reports) get store_id in their `update of` list; the mark must be in it too, so the keep-setting is overwritten (and so cannot be left over from an earlier statement)
-- before the check runs. A store-only change on a linked report ends with new.store_id = the sound-off's store_id. On such a store-only change the post / guard / submitter
-- comparison is NOT made (those columns did not change): a legacy report that already sits at another post than its sound-off must not start refusing a store edit, it is only
-- put back to the sound-off's store. A change that also touches detachment_id, soundoff_id, guard_id or submitted_by is judged exactly as before (EWR01 on a mismatch).
-- A report with no soundoff_id keeps the store it is sent. Everything else is the 110500 definition: the INVOKER mark, SECURITY DEFINER check, pinned search_path, FOR SHARE read,
-- the ew.report_post_keep read-and-clear, and EXECUTE revoked from public, anon and authenticated.
--
-- MERGE EXEMPTION, checked. merge_detachment (20270105110100) relabels reports with `UPDATE duty_extensions / undertime_reports SET detachment_id = dst WHERE detachment_id = src`:
-- it never writes store_id, so adding store_id to the column list changes nothing for it. The mark still decides the exemption from (soundoff_id unchanged, current_user =
-- owner of merge_detachment) and the check still reads and clears it; for a statement that changes detachment_id the early return is skipped exactly as before.
-- The exemption is honoured only when store_id is unchanged (R1-B1, R2-B1): the owner of merge_detachment writing the store (alone, or together with detachment_id) is judged
-- like any other role (put back, or EWR01 when the post differs).
--
-- REPAIR (R1-B2): after the triggers are in place, a one-off UPDATE aligns every linked claim whose store differs from its sound-off's store (it is a store-only write, so the triggers
-- agree with it). Live read-only count 2026-11-28 ~15:15Z: 0 mismatched of 9,318 linked extensions and 4,087 linked undertime claims, so it is a no-op today; it closes the window
-- between that count and the apply, and a retry of the file re-aligns anything written in between.
--
-- ORDER: no app change depends on it; any time after 20270105110500.
-- No top-level DROP (the MCP auto-apply refuses one): the four triggers are re-created with CREATE OR REPLACE TRIGGER.
-- ROLLBACK: the repair is not undone (it only aligns a claim to its sound-off's store). Re-create the 20270105110500 definition of public.guard_report_follows_soundoff_post() and re-run the four CREATE OR REPLACE TRIGGER statements below with the `update of` list without store_id.

set local lock_timeout = '5s';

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
  v_store_only boolean := false;
begin
  perform set_config('ew.report_post_keep', '', true);
  if tg_op = 'UPDATE' then
    if new.detachment_id is not distinct from old.detachment_id and new.soundoff_id is not distinct from old.soundoff_id
       and new.guard_id is not distinct from old.guard_id and new.submitted_by is not distinct from old.submitted_by then
      if new.store_id is not distinct from old.store_id then
        return new;
      end if;
      v_store_only := true;  -- only the store was written (#2712): put it back, never refuse it
    end if;
    if v_keep = '1' and new.store_id is not distinct from old.store_id then
      return new;  -- merge_detachment's own relabel (see the header); never when the store is written too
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
  if not v_store_only
     and (v_det is distinct from new.detachment_id
          or v_guard is distinct from new.guard_id
          or v_by is distinct from new.submitted_by) then
    raise exception 'report_post_mismatch' using errcode = 'EWR01';
  end if;
  new.store_id := v_store;
  return new;
end
$$;
revoke all on function public.guard_report_follows_soundoff_post() from public, anon, authenticated;

create or replace trigger guard_report_follows_soundoff_post_0_trg before insert or update of detachment_id, soundoff_id, guard_id, submitted_by, store_id on public.duty_extensions
  for each row execute function public.guard_report_follows_soundoff_post_mark();
create or replace trigger guard_report_follows_soundoff_post_trg before insert or update of detachment_id, soundoff_id, guard_id, submitted_by, store_id on public.duty_extensions
  for each row execute function public.guard_report_follows_soundoff_post();

create or replace trigger guard_report_follows_soundoff_post_0_trg before insert or update of detachment_id, soundoff_id, guard_id, submitted_by, store_id on public.undertime_reports
  for each row execute function public.guard_report_follows_soundoff_post_mark();
create or replace trigger guard_report_follows_soundoff_post_trg before insert or update of detachment_id, soundoff_id, guard_id, submitted_by, store_id on public.undertime_reports
  for each row execute function public.guard_report_follows_soundoff_post();

-- REPAIR (R1-B2): one-off, after the triggers above.
update public.duty_extensions r set store_id = s.store_id
  from public.guard_soundoffs s where s.id = r.soundoff_id and r.store_id is distinct from s.store_id;
update public.undertime_reports r set store_id = s.store_id
  from public.guard_soundoffs s where s.id = r.soundoff_id and r.store_id is distinct from s.store_id;
