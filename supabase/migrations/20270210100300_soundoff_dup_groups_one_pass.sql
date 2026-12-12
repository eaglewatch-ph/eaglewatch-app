-- 20270210100300_soundoff_dup_groups_one_pass.sql
--
-- soundoff_duplicate_groups (list of likely duplicate sound-offs) still spent more than half of its ~290 ms (prod, read-only explain
-- analyze 2026-11-20) in a correlated sub-select per group: `select jsonb_agg(...) from guard_soundoffs r where r.id = any (g.ids)`
-- ran once per group (about 590 loops x 0.30 ms), after the Gather Merge, so it never ran in parallel.
--
-- This replaces ONLY the body of soundoff_duplicate_groups: every group's ids are unnested once, guard_soundoffs / sa_soundoffs are
-- joined once each, and the members are folded back per group with jsonb_agg(... ORDER BY r.submitted_at, r.id) ... GROUP BY group.
-- Output is the same: signature, return type, columns, jsonb keys and key values, element order inside a group (submitted_at, id),
-- group order (gap_seconds, ids[1]), the person-name and detachment fallbacks. A group none of whose ids resolves to a row keeps a NULL
-- soundoffs (the old sub-select returned NULL for an empty set), because the fold is LEFT-joined back to the group.
-- soundoff_duplicate_group_keys (helper), soundoff_duplicate_count and the index are untouched.
--
-- Grants: CREATE OR REPLACE keeps the existing ACL; the explicit revoke / grant below restates it as the previous file does
-- (service_role only; no PUBLIC / anon / authenticated).
--
-- Restore (any prod restore needs its own owner go): re-run the soundoff_duplicate_groups body from 20261217110000_soundoff_dup_check_fast.sql.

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
  with g as (
    select k.source, k.person_id, k.detachment_id, k.ids, k.gap_seconds,
           row_number() over () as gn
    from public.soundoff_duplicate_group_keys(p_max_gap_seconds) k
  ),
  members as (
    select g.gn,
           jsonb_agg(jsonb_build_object(
                       'id', r.id, 'submitted_at', r.submitted_at, 'type', r.type, 'shift', r.shift,
                       'detachment_id', r.detachment_id, 'photo_url', r.photo_url, 'photo_lost_at', r.photo_lost_at,
                       'photo_lost_reason', r.photo_lost_reason,
                       'latitude', r.latitude, 'longitude', r.longitude,
                       'edited', r.last_edited_by is not null)
                     order by r.submitted_at, r.id) as soundoffs
    from g
    cross join lateral unnest(g.ids) as u(id)
    join public.guard_soundoffs r on r.id = u.id
    where g.source = 'guard'
    group by g.gn
    union all
    select g.gn,
           jsonb_agg(jsonb_build_object(
                       'id', r.id, 'submitted_at', r.submitted_at, 'type', r.type, 'shift', r.shift,
                       'detachment_id', null, 'photo_url', r.photo_url, 'photo_lost_at', r.photo_lost_at,
                       'photo_lost_reason', r.photo_lost_reason,
                       'latitude', r.latitude, 'longitude', r.longitude,
                       'edited', r.last_edited_by is not null)
                     order by r.submitted_at, r.id)
    from g
    cross join lateral unnest(g.ids) as u(id)
    join public.sa_soundoffs r on r.id = u.id
    where g.source <> 'guard'
    group by g.gn
  )
  select g.ids[1] as group_id,
         g.source,
         g.person_id,
         coalesce(e.full_name, g.person_id::text) as person_name,
         d.name as detachment_name,
         g.gap_seconds,
         m.soundoffs
  from g
  left join members m on m.gn = g.gn
  left join public.employees e on e.id = g.person_id
  left join public.detachments d on d.id = g.detachment_id
  order by g.gap_seconds, g.ids[1]
$$;

revoke all on function public.soundoff_duplicate_groups(integer) from public, anon, authenticated;
grant execute on function public.soundoff_duplicate_groups(integer) to service_role;
