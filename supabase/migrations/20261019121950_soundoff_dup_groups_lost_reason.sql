-- PR #1533 part R: the Sound-off duplicates RPC also reports WHY a copy's photo is gone.
-- 20261019121900 added photo_lost_reason to guard_soundoffs / sa_soundoffs and photo_lost_at to sa_soundoffs (a sound-off whose photo
-- object was retired before the report was saved keeps its row and is marked), so the sa branch now carries the real marker instead of
-- a literal null, and both branches carry photo_lost_reason for LostPhotoNote.
-- Body otherwise verbatim from 20261009113000 (itself verbatim from 20260928170000): same signature, return type, LANGUAGE sql STABLE,
-- SECURITY INVOKER, search_path and service_role-only grants. Replay-safe: CREATE OR REPLACE; sa_soundoffs.photo_lost_at exists from
-- 20261019121900, which sorts before this file.
create or replace function public.soundoff_duplicate_groups(p_max_gap_seconds integer default null)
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
                      'detachment_id', r.detachment_id, 'photo_url', r.photo_url, 'photo_lost_at', r.photo_lost_at,
                      'photo_lost_reason', r.photo_lost_reason,
                      'latitude', r.latitude, 'longitude', r.longitude,
                      'edited', r.last_edited_by is not null)
                    order by r.submitted_at, r.id)
             from public.guard_soundoffs r where r.id = any (g.ids))
           else (
             select jsonb_agg(jsonb_build_object(
                      'id', r.id, 'submitted_at', r.submitted_at, 'type', r.type, 'shift', r.shift,
                      'detachment_id', null, 'photo_url', r.photo_url, 'photo_lost_at', r.photo_lost_at,
                      'photo_lost_reason', r.photo_lost_reason,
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

revoke all on function public.soundoff_duplicate_groups(integer) from public, anon, authenticated;
grant execute on function public.soundoff_duplicate_groups(integer) to service_role;
