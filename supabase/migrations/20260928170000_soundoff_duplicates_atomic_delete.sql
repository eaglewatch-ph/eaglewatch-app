-- Sound-off Duplicates v2 (Codex review of 20260928160000).
--
-- 1. soundoff_duplicate_groups gains `group_id` (the group's earliest row id)
--    so callers can page it with a UNIQUE order. PostgREST caps an RPC's
--    result at 1,000 rows like any other read; 436 groups today, ~90 more a
--    month. Return type changes, so DROP + CREATE (the count wrapper depends
--    on it). Each soundoff also carries `edited` (last_edited_by is set).
--
-- 2. soundoff_delete_quick_repeats does the bulk "delete the repeats" in ONE
--    transaction: for every group touched by the requested ids it locks the
--    group's active rows (FOR UPDATE), re-checks it is still a within-a-minute
--    repeat with no admin-edited row, re-picks the keeper, and soft-deletes
--    only requested ids that are not the keeper. The TS action used to plan
--    first and update later, so a concurrent delete/edit of the keeper in
--    between could leave no active copy.
--
--    Keeper rule (must match lib/soundoff/quick-repeats.ts): a copy with a
--    photo, then one with GPS, then the earliest, then the lowest id.
--    Groups containing an admin-edited row are never bulk-deleted: on
--    2026-09-28 a "Tag as Start + End" retype turned an End into a Start and
--    created a new 23-second "repeat" whose bulk delete would have removed
--    the original, correct Start.
--
-- All SECURITY INVOKER, search_path pinned, service_role only (the callers run
-- on the service key after their own super-admin check).

drop function if exists public.soundoff_duplicate_count(integer);
drop function if exists public.soundoff_duplicate_groups(integer);

create function public.soundoff_duplicate_groups(p_max_gap_seconds integer default null)
returns table (
  group_id uuid,
  source text,
  person_id uuid,
  person_name text,
  detachment_name text,
  gap_seconds integer,
  soundoffs jsonb
)
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  with groups as (
    select 'guard'::text as source,
           s.guard_id as person_id,
           (array_agg(s.detachment_id order by s.submitted_at, s.id))[1] as detachment_id,
           array_agg(s.id order by s.submitted_at, s.id) as ids,
           extract(epoch from max(s.submitted_at) - min(s.submitted_at))::integer as gap_seconds
    from public.guard_soundoffs s
    where s.deleted_at is null
    group by s.guard_id, s.type, s.shift,
             case when s.type = 'day_off' then null else s.detachment_id end,
             (s.submitted_at at time zone 'Asia/Manila')::date
    having count(*) > 1
    union all
    select 'sa'::text,
           s.sa_id,
           null::uuid,
           array_agg(s.id order by s.submitted_at, s.id),
           extract(epoch from max(s.submitted_at) - min(s.submitted_at))::integer
    from public.sa_soundoffs s
    where s.deleted_at is null
    group by s.sa_id, s.type, s.shift, (s.submitted_at at time zone 'Asia/Manila')::date
    having count(*) > 1
  )
  select g.ids[1] as group_id,
         g.source,
         g.person_id,
         coalesce(e.full_name, g.person_id::text) as person_name,
         d.name as detachment_name,
         g.gap_seconds,
         case g.source
           when 'guard' then (
             select jsonb_agg(jsonb_build_object(
                      'id', r.id, 'submitted_at', r.submitted_at, 'type', r.type, 'shift', r.shift,
                      'detachment_id', r.detachment_id, 'photo_url', r.photo_url,
                      'latitude', r.latitude, 'longitude', r.longitude,
                      'edited', r.last_edited_by is not null)
                    order by r.submitted_at, r.id)
             from public.guard_soundoffs r where r.id = any (g.ids))
           else (
             select jsonb_agg(jsonb_build_object(
                      'id', r.id, 'submitted_at', r.submitted_at, 'type', r.type, 'shift', r.shift,
                      'detachment_id', null, 'photo_url', r.photo_url,
                      'latitude', r.latitude, 'longitude', r.longitude,
                      'edited', r.last_edited_by is not null)
                    order by r.submitted_at, r.id)
             from public.sa_soundoffs r where r.id = any (g.ids))
         end as soundoffs
  from groups g
  left join public.employees e on e.id = g.person_id
  left join public.detachments d on d.id = g.detachment_id
  where p_max_gap_seconds is null or g.gap_seconds < p_max_gap_seconds
  order by g.gap_seconds, g.ids[1]
$$;

create function public.soundoff_duplicate_count(p_max_gap_seconds integer default null)
returns integer
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  -- Same predicate as the list by construction: it counts that function's rows.
  select count(*)::integer from public.soundoff_duplicate_groups(p_max_gap_seconds)
$$;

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
begin
  if p_actor is null then
    raise exception 'soundoff_delete_quick_repeats: p_actor is required';
  end if;
  -- A bulk delete is only for near-identical repeats; wider gaps need a person.
  if p_max_gap_seconds is null or p_max_gap_seconds < 1 or p_max_gap_seconds > 300 then
    raise exception 'soundoff_delete_quick_repeats: p_max_gap_seconds must be 1..300';
  end if;
  if p_delete_ids is null or cardinality(p_delete_ids) = 0 then
    return;
  end if;

  -- Guard groups touched by the request.
  for k in
    select distinct s.guard_id, s.type, s.shift,
           case when s.type = 'day_off' then null else s.detachment_id end as det_key,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
    from public.guard_soundoffs s
    where s.id = any (p_delete_ids) and s.deleted_at is null
  loop
    perform 1 from public.guard_soundoffs r
    where r.guard_id = k.guard_id and r.type = k.type and r.shift is not distinct from k.shift
      and (case when r.type = 'day_off' then null else r.detachment_id end) is not distinct from k.det_key
      and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
      and r.deleted_at is null
    order by r.id
    for update;

    select count(*),
           extract(epoch from max(r.submitted_at) - min(r.submitted_at))::integer,
           bool_or(r.last_edited_by is not null),
           (array_agg(r.id order by (r.photo_url is not null) desc,
                                    (r.latitude is not null and r.longitude is not null) desc,
                                    r.submitted_at, r.id))[1]
      into v_n, v_gap, v_edited, v_keep
    from public.guard_soundoffs r
    where r.guard_id = k.guard_id and r.type = k.type and r.shift is not distinct from k.shift
      and (case when r.type = 'day_off' then null else r.detachment_id end) is not distinct from k.det_key
      and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
      and r.deleted_at is null;

    continue when v_n < 2 or v_gap >= p_max_gap_seconds or v_edited;

    return query
      with u as (
        update public.guard_soundoffs r
           set deleted_at = now(), deleted_by = p_actor
         where r.guard_id = k.guard_id and r.type = k.type and r.shift is not distinct from k.shift
           and (case when r.type = 'day_off' then null else r.detachment_id end) is not distinct from k.det_key
           and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
           and r.deleted_at is null
           and r.id = any (p_delete_ids)
           and r.id <> v_keep
        returning r.id
      )
      select 'guard'::text, u.id, v_keep from u;
  end loop;

  -- SA groups touched by the request.
  for k in
    select distinct s.sa_id, s.type, s.shift,
           (s.submitted_at at time zone 'Asia/Manila')::date as pday
    from public.sa_soundoffs s
    where s.id = any (p_delete_ids) and s.deleted_at is null
  loop
    perform 1 from public.sa_soundoffs r
    where r.sa_id = k.sa_id and r.type = k.type and r.shift is not distinct from k.shift
      and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
      and r.deleted_at is null
    order by r.id
    for update;

    select count(*),
           extract(epoch from max(r.submitted_at) - min(r.submitted_at))::integer,
           bool_or(r.last_edited_by is not null),
           (array_agg(r.id order by (r.photo_url is not null) desc,
                                    (r.latitude is not null and r.longitude is not null) desc,
                                    r.submitted_at, r.id))[1]
      into v_n, v_gap, v_edited, v_keep
    from public.sa_soundoffs r
    where r.sa_id = k.sa_id and r.type = k.type and r.shift is not distinct from k.shift
      and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
      and r.deleted_at is null;

    continue when v_n < 2 or v_gap >= p_max_gap_seconds or v_edited;

    return query
      with u as (
        update public.sa_soundoffs r
           set deleted_at = now(), deleted_by = p_actor
         where r.sa_id = k.sa_id and r.type = k.type and r.shift is not distinct from k.shift
           and (r.submitted_at at time zone 'Asia/Manila')::date = k.pday
           and r.deleted_at is null
           and r.id = any (p_delete_ids)
           and r.id <> v_keep
        returning r.id
      )
      select 'sa'::text, u.id, v_keep from u;
  end loop;
end
$$;

revoke all on function public.soundoff_duplicate_groups(integer) from public, anon, authenticated;
revoke all on function public.soundoff_duplicate_count(integer) from public, anon, authenticated;
revoke all on function public.soundoff_delete_quick_repeats(uuid[], uuid, integer) from public, anon, authenticated;
grant execute on function public.soundoff_duplicate_groups(integer) to service_role;
grant execute on function public.soundoff_duplicate_count(integer) to service_role;
grant execute on function public.soundoff_delete_quick_repeats(uuid[], uuid, integer) to service_role;
