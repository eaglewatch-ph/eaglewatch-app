-- Sound-off Duplicates: "Keep earliest, delete the rest" for 3+ copy groups.
--
-- A group of 3+ same-day copies (guard Capulong 2026-05-22 had 7) used to take
-- one "Delete this one" per copy. This clears the rest in one transaction, in
-- the shape of soundoff_delete_duplicate_copy (20260928180000):
--
--   * lock the keeper's WHOLE group (same key as soundoff_duplicate_groups)
--     and decide from exactly the locked rows;
--   * the keeper must still be the group's earliest active copy — if an
--     earlier copy was restored, or the keeper was deleted, while the admin
--     looked, nothing is deleted ('changed' / 'not_found');
--   * delete only the ids the admin was shown (p_delete_ids), never the
--     keeper, so the last copy always survives;
--   * skip admin-edited rows (last_edited_by set) like the quick-repeat bulk
--     action — an edited copy is left for a person to decide.
--
-- Returns jsonb: {status: 'ok'|'not_found'|'changed', kept_id, deleted_ids,
-- skipped_edited_ids}. The server action writes one audit row per deleted id.
-- SECURITY INVOKER, search_path pinned, service_role only.

create or replace function public.soundoff_keep_earliest_delete_rest(
  p_source text,
  p_keep_id uuid,
  p_delete_ids uuid[],
  p_actor uuid
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = public, pg_temp
as $$
declare
  t record;
  v_earliest uuid;
  v_locked uuid[];
  v_edited uuid[];
  v_deleted uuid[];
begin
  if p_actor is null then
    raise exception 'soundoff_keep_earliest_delete_rest: p_actor is required';
  end if;
  if p_source is distinct from 'guard' and p_source is distinct from 'sa' then
    raise exception 'soundoff_keep_earliest_delete_rest: p_source must be guard or sa';
  end if;

  if p_source = 'guard' then
    select s.guard_id, s.type, s.shift,
           case when s.type = 'day_off' then null else s.detachment_id end as det_key,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
      into t
    from public.guard_soundoffs s where s.id = p_keep_id and s.deleted_at is null;
    if not found then
      return jsonb_build_object('status', 'not_found');
    end if;

    -- Lock and measure in ONE statement: every figure describes the locked rows.
    select (array_agg(l.id order by l.submitted_at, l.id))[1],
           array_agg(l.id),
           coalesce(array_agg(l.id) filter (where l.last_edited_by is not null), '{}')
      into v_earliest, v_locked, v_edited
    from (
      select r.id, r.submitted_at, r.last_edited_by from public.guard_soundoffs r
      where r.guard_id = t.guard_id and r.type = t.type and r.shift is not distinct from t.shift
        and (case when r.type = 'day_off' then null else r.detachment_id end) is not distinct from t.det_key
        and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    -- The keeper itself may have been deleted while we waited for the lock.
    if v_locked is null or not (p_keep_id = any (v_locked)) then
      return jsonb_build_object('status', 'not_found');
    end if;
    if v_earliest <> p_keep_id then
      return jsonb_build_object('status', 'changed');
    end if;

    with u as (
      update public.guard_soundoffs r
         set deleted_at = now(), deleted_by = p_actor
       where r.id = any (v_locked)
         and r.id = any (coalesce(p_delete_ids, '{}'))
         and r.id <> p_keep_id
         and r.last_edited_by is null
         and r.deleted_at is null
      returning r.id
    )
    select coalesce(array_agg(u.id), '{}') into v_deleted from u;

  else
    select s.sa_id, s.type, s.shift,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
      into t
    from public.sa_soundoffs s where s.id = p_keep_id and s.deleted_at is null;
    if not found then
      return jsonb_build_object('status', 'not_found');
    end if;

    select (array_agg(l.id order by l.submitted_at, l.id))[1],
           array_agg(l.id),
           coalesce(array_agg(l.id) filter (where l.last_edited_by is not null), '{}')
      into v_earliest, v_locked, v_edited
    from (
      select r.id, r.submitted_at, r.last_edited_by from public.sa_soundoffs r
      where r.sa_id = t.sa_id and r.type = t.type and r.shift is not distinct from t.shift
        and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    if v_locked is null or not (p_keep_id = any (v_locked)) then
      return jsonb_build_object('status', 'not_found');
    end if;
    if v_earliest <> p_keep_id then
      return jsonb_build_object('status', 'changed');
    end if;

    with u as (
      update public.sa_soundoffs r
         set deleted_at = now(), deleted_by = p_actor
       where r.id = any (v_locked)
         and r.id = any (coalesce(p_delete_ids, '{}'))
         and r.id <> p_keep_id
         and r.last_edited_by is null
         and r.deleted_at is null
      returning r.id
    )
    select coalesce(array_agg(u.id), '{}') into v_deleted from u;
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'kept_id', p_keep_id,
    'deleted_ids', to_jsonb(v_deleted),
    'skipped_edited_ids', to_jsonb(array(
      select e from unnest(v_edited) e where e = any (coalesce(p_delete_ids, '{}')) and e <> p_keep_id
    ))
  );
end
$$;

revoke all on function public.soundoff_keep_earliest_delete_rest(text, uuid, uuid[], uuid) from public, anon, authenticated;
grant execute on function public.soundoff_keep_earliest_delete_rest(text, uuid, uuid[], uuid) to service_role;
