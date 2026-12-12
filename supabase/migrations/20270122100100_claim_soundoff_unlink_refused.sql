-- supabase/migrations/20270122100100_claim_soundoff_unlink_refused.sql
-- #2782: an extension / undertime claim cannot be unlinked from a sound-off that still exists (owner decision 2026-12-07: refuse it for everyone).
--
-- WHY. The #2713 rule (20270115100000) refuses re-pointing a claim, but a session could still clear the link: `update ... set soundoff_id = null, store_id = <B>` (or unlink, then set the
-- store in a second statement) left the claim at a store its guard never reported from, and the sound-off's 'report_linked' post-move block was lifted. No app code, script or e2e fixture
-- ever clears soundoff_id on a claim; the only legitimate clear is the FK's ON DELETE SET NULL cascade when the sound-off itself is deleted (016_soundoff_dtr_duty_extensions.sql,
-- 021_undertime_reports.sql).
--
-- WHAT. guard_report_follows_soundoff_post() (latest body: 20270115100000, copied unchanged) gets one rule next to the #2713 relink check: on UPDATE, when OLD.soundoff_id is not null,
-- NEW.soundoff_id is null and the old sound-off still exists, it raises 'report_soundoff_unlink' with errcode EWR02 (the same code as the relink; user-facing-error.ts already redacts it).
-- It applies to every role (session, service_role, owner) and sits before every early return, so the merge_detachment exemption does not cover it. The cascade stays allowed: when the
-- sound-off is deleted in the same transaction the lookup finds no row. The four triggers already list soundoff_id in their `update of` columns and CREATE OR REPLACE FUNCTION keeps
-- them attached, so they are not re-created.
--
-- ORDER: no app change depends on it; any time after 20270115100000.
-- DATA: no repair. A claim whose link was already cleared carries no trace of its old sound-off, so there is nothing to restore it from.
-- ROLLBACK: re-create the 20270115100000 definition of public.guard_report_follows_soundoff_post().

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
    -- #2782: a claim never loses its link while its sound-off still exists, for every role. Only the sound-off's own deletion clears it (the FK's ON DELETE SET NULL cascade runs
    -- after the row is gone, so the lookup finds nothing). Checked before every early return below, the merge exemption included.
    if old.soundoff_id is not null and new.soundoff_id is null
       and exists (select 1 from public.guard_soundoffs s where s.id = old.soundoff_id) then
      raise exception 'report_soundoff_unlink' using errcode = 'EWR02';
    end if;
    -- #2713: a claim is never re-pointed to another sound-off. null -> value is refused too (a claim the sound-off's deletion unlinked cannot be linked elsewhere,
    -- and the unlink rule above leaves no other way to a null link). Checked before every early return below, the merge exemption included.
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
