-- Sound-off Duplicates: find the groups in SQL instead of in the page.
--
-- The page used to pull every guard_soundoffs / sa_soundoffs row with a plain
-- .select() and group them in JS. PostgREST caps a response at 1,000 rows, so
-- on 2026-09-28 it grouped 1,000 of 49,617 guard rows and showed a handful of
-- the 436 same-day groups that actually exist. The employees lookup it used
-- for names was capped the same way.
--
-- Grouping is unchanged from the page:
--   guard: (guard_id, type, shift, detachment_id — ignored for day_off, PHT date)
--   SA:    (sa_id, type, shift, PHT date)
-- `p_max_gap_seconds` keeps only groups whose first-to-last gap is under it.
-- The page and the Report Tools sidebar badge pass 6h (21600): the dedup rule
-- blocks start/end repeats inside 6 hours, so a shorter gap is a real double
-- submit, while a 6h+ gap is almost always two real shifts (421 of 436 groups
-- on 2026-09-28, and they never get cleared, so counting them would make the
-- badge grow forever).
--
-- SECURITY INVOKER and service_role only: the two callers (the super-admin
-- page and the super-admin badge) already run on the service key after their
-- own super-admin check. No session role needs it.
--
-- Measured on prod 2026-09-28: the grouping pass is ~90 ms (seq scans of
-- 49.6k + 2.7k rows, HashAggregate); row details are built only for the
-- groups that survive the filter.

create or replace function public.soundoff_duplicate_groups(p_max_gap_seconds integer default null)
returns table (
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
  select g.source,
         g.person_id,
         coalesce(e.full_name, g.person_id::text) as person_name,
         d.name as detachment_name,
         g.gap_seconds,
         case g.source
           when 'guard' then (
             select jsonb_agg(jsonb_build_object(
                      'id', r.id, 'submitted_at', r.submitted_at, 'type', r.type, 'shift', r.shift,
                      'detachment_id', r.detachment_id, 'photo_url', r.photo_url,
                      'latitude', r.latitude, 'longitude', r.longitude)
                    order by r.submitted_at, r.id)
             from public.guard_soundoffs r where r.id = any (g.ids))
           else (
             select jsonb_agg(jsonb_build_object(
                      'id', r.id, 'submitted_at', r.submitted_at, 'type', r.type, 'shift', r.shift,
                      'detachment_id', null, 'photo_url', r.photo_url,
                      'latitude', r.latitude, 'longitude', r.longitude)
                    order by r.submitted_at, r.id)
             from public.sa_soundoffs r where r.id = any (g.ids))
         end as soundoffs
  from groups g
  left join public.employees e on e.id = g.person_id
  left join public.detachments d on d.id = g.detachment_id
  where p_max_gap_seconds is null or g.gap_seconds < p_max_gap_seconds
  order by g.gap_seconds, g.source, g.person_id
$$;

create or replace function public.soundoff_duplicate_count(p_max_gap_seconds integer default null)
returns integer
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  -- Same predicate as the list by construction: it counts that function's rows.
  select count(*)::integer from public.soundoff_duplicate_groups(p_max_gap_seconds)
$$;

revoke all on function public.soundoff_duplicate_groups(integer) from public, anon, authenticated;
revoke all on function public.soundoff_duplicate_count(integer) from public, anon, authenticated;
grant execute on function public.soundoff_duplicate_groups(integer) to service_role;
grant execute on function public.soundoff_duplicate_count(integer) to service_role;
