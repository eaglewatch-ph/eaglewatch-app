-- Sound-off Duplicates v3 (Codex recheck of 20260928170000).
--
-- 1. soundoff_delete_quick_repeats: the keeper is now chosen from EXACTLY the
--    rows the group lock returned, and the delete is confined to that locked
--    set. v2 locked in one statement and aggregated in the next; under READ
--    COMMITTED a row inserted or restored in between could become the keeper
--    without being locked, and a concurrent delete of it could leave no copy.
--
-- 2. soundoff_delete_duplicate_copy (new): the page's single "Delete this one"
--    in the same shape — lock the target's whole group, refuse when it is the
--    last active copy, then soft-delete. Without it, two admins (or the bulk
--    action and one admin) acting on the same pair could each delete a
--    different copy and leave none. Returns 'deleted' | 'not_found' | 'last_copy'.
--
-- Both SECURITY INVOKER, search_path pinned, service_role only.

create or replace function public.soundoff_delete_quick_repeats(
  p_delete_ids uuid[],
  p_actor uuid,
  p_max_gap_seconds integer default 60
)
returns table (source text, deleted_id uuid, kept_id uuid)
language plpgsql
volatile
security invoker
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  k record;
  v_n integer;
  v_gap integer;
  v_edited boolean;
  v_keep uuid;
  v_locked uuid[];
begin
  if p_actor is null then
    raise exception 'soundoff_delete_quick_repeats: p_actor is required';
  end if;
  if p_max_gap_seconds is null or p_max_gap_seconds < 1 or p_max_gap_seconds > 300 then
    raise exception 'soundoff_delete_quick_repeats: p_max_gap_seconds must be 1..300';
  end if;
  if p_delete_ids is null or cardinality(p_delete_ids) = 0 then
    return;
  end if;

  for k in
    select distinct s.guard_id, s.type, s.shift,
           case when s.type = 'day_off' then null else s.detachment_id end as det_key,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
    from public.guard_soundoffs s
    where s.id = any (p_delete_ids) and s.deleted_at is null
  loop
    -- Lock and measure in ONE statement: every figure below describes exactly
    -- the locked rows.
    select count(*),
           extract(epoch from max(l.submitted_at) - min(l.submitted_at))::integer,
           bool_or(l.last_edited_by is not null),
           (array_agg(l.id order by (l.photo_url is not null) desc,
                                    (l.latitude is not null and l.longitude is not null) desc,
                                    l.submitted_at, l.id))[1],
           array_agg(l.id)
      into v_n, v_gap, v_edited, v_keep, v_locked
    from (
      select r.id, r.submitted_at, r.photo_url, r.latitude, r.longitude, r.last_edited_by
      from public.guard_soundoffs r
      where r.guard_id = k.guard_id and r.type = k.type and r.shift is not distinct from k.shift
        and (case when r.type = 'day_off' then null else r.detachment_id end) is not distinct from k.det_key
        and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    continue when v_n < 2 or v_gap >= p_max_gap_seconds or v_edited;

    return query
      with u as (
        update public.guard_soundoffs r
           set deleted_at = now(), deleted_by = p_actor
         where r.id = any (v_locked)
           and r.id = any (p_delete_ids)
           and r.id <> v_keep
           and r.deleted_at is null
        returning r.id
      )
      select 'guard'::text, u.id, v_keep from u;
  end loop;

  for k in
    select distinct s.sa_id, s.type, s.shift,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
    from public.sa_soundoffs s
    where s.id = any (p_delete_ids) and s.deleted_at is null
  loop
    select count(*),
           extract(epoch from max(l.submitted_at) - min(l.submitted_at))::integer,
           bool_or(l.last_edited_by is not null),
           (array_agg(l.id order by (l.photo_url is not null) desc,
                                    (l.latitude is not null and l.longitude is not null) desc,
                                    l.submitted_at, l.id))[1],
           array_agg(l.id)
      into v_n, v_gap, v_edited, v_keep, v_locked
    from (
      select r.id, r.submitted_at, r.photo_url, r.latitude, r.longitude, r.last_edited_by
      from public.sa_soundoffs r
      where r.sa_id = k.sa_id and r.type = k.type and r.shift is not distinct from k.shift
        and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    continue when v_n < 2 or v_gap >= p_max_gap_seconds or v_edited;

    return query
      with u as (
        update public.sa_soundoffs r
           set deleted_at = now(), deleted_by = p_actor
         where r.id = any (v_locked)
           and r.id = any (p_delete_ids)
           and r.id <> v_keep
           and r.deleted_at is null
        returning r.id
      )
      select 'sa'::text, u.id, v_keep from u;
  end loop;
end
$$;

create or replace function public.soundoff_delete_duplicate_copy(
  p_source text,
  p_id uuid,
  p_actor uuid
)
returns text
language plpgsql
volatile
security invoker
set search_path = public, pg_temp
as $$
declare
  t record;
  v_n integer;
  v_locked uuid[];
begin
  if p_actor is null then
    raise exception 'soundoff_delete_duplicate_copy: p_actor is required';
  end if;

  if p_source = 'guard' then
    select s.guard_id, s.type, s.shift,
           case when s.type = 'day_off' then null else s.detachment_id end as det_key,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
      into t
    from public.guard_soundoffs s where s.id = p_id and s.deleted_at is null;
    if not found then return 'not_found'; end if;

    select count(*), array_agg(l.id) into v_n, v_locked
    from (
      select r.id from public.guard_soundoffs r
      where r.guard_id = t.guard_id and r.type = t.type and r.shift is not distinct from t.shift
        and (case when r.type = 'day_off' then null else r.detachment_id end) is not distinct from t.det_key
        and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    -- The target itself may have been deleted while we waited for the lock.
    if v_locked is null or not (p_id = any (v_locked)) then return 'not_found'; end if;
    if v_n < 2 then return 'last_copy'; end if;

    update public.guard_soundoffs set deleted_at = now(), deleted_by = p_actor
    where id = p_id and deleted_at is null;
    return 'deleted';

  elsif p_source = 'sa' then
    select s.sa_id, s.type, s.shift,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
      into t
    from public.sa_soundoffs s where s.id = p_id and s.deleted_at is null;
    if not found then return 'not_found'; end if;

    select count(*), array_agg(l.id) into v_n, v_locked
    from (
      select r.id from public.sa_soundoffs r
      where r.sa_id = t.sa_id and r.type = t.type and r.shift is not distinct from t.shift
        and (r.submitted_at at time zone 'Asia/Manila')::date = t.pday
        and r.deleted_at is null
      order by r.id
      for update
    ) l;

    if v_locked is null or not (p_id = any (v_locked)) then return 'not_found'; end if;
    if v_n < 2 then return 'last_copy'; end if;

    update public.sa_soundoffs set deleted_at = now(), deleted_by = p_actor
    where id = p_id and deleted_at is null;
    return 'deleted';
  end if;

  raise exception 'soundoff_delete_duplicate_copy: p_source must be guard or sa';
end
$$;

revoke all on function public.soundoff_delete_quick_repeats(uuid[], uuid, integer) from public, anon, authenticated;
revoke all on function public.soundoff_delete_duplicate_copy(text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.soundoff_delete_quick_repeats(uuid[], uuid, integer) to service_role;
grant execute on function public.soundoff_delete_duplicate_copy(text, uuid, uuid) to service_role;
