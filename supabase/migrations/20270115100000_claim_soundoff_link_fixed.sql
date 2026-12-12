-- supabase/migrations/20270115100000_claim_soundoff_link_fixed.sql
-- #2713: an extension / undertime claim cannot be re-pointed to a different sound-off by a plain UPDATE of soundoff_id.
--
-- WHY. The UPDATE policies on public.duty_extensions and public.undertime_reports (20261216090200_rls_b3a_u3_time_reports.sql) have no column restriction, so an SA / supervisor /
-- admin-tier user could change soundoff_id through PostgREST. The claim kept its old work date and hours, and the new sound-off then carried a linked claim that blocks its post
-- correction. No app code updates soundoff_id after insert (only INSERTs set it).
--
-- WHAT. guard_report_follows_soundoff_post() (latest body: 20270112100600, copied unchanged) gets one rule: on UPDATE, when NEW.soundoff_id is not null and differs from OLD.soundoff_id,
-- it raises 'report_soundoff_relink' with errcode EWR02. It sits before every early return, so the merge_detachment exemption does not cover it (merge never writes soundoff_id).
-- Clearing the link (NEW.soundoff_id null: the FK's ON DELETE SET NULL cascade, or an unlink) stays allowed; null -> value is refused, so unlink-then-relink cannot get around it.
-- All other checks (EWR01 post / guard / submitter, store put-back, merge exemption, search_path, SECURITY DEFINER, revokes) are the 100600 definition.
-- The four triggers already list soundoff_id in their `update of` columns and CREATE OR REPLACE FUNCTION keeps them attached, so they are not re-created.
--
-- ORDER: no app change depends on it; any time after 20270112100600. No data repair needed (the rule only refuses new writes).
-- ROLLBACK: re-create the 20270112100600 definition of public.guard_report_follows_soundoff_post().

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
    -- #2713: a claim is never re-pointed to another sound-off. Clearing the link (the ON DELETE SET NULL cascade, an unlink) is allowed; null -> value is refused too,
    -- so "unlink, then link elsewhere" gets no way round. Checked before every early return below, the merge exemption included.
    if new.soundoff_id is not null and new.soundoff_id is distinct from old.soundoff_id then
      raise exception 'report_soundoff_relink' using errcode = 'EWR02';
    end if;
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
