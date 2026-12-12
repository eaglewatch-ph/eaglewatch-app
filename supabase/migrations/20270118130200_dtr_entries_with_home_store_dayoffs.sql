-- supabase/migrations/20270118130200_dtr_entries_with_home_store_dayoffs.sql
-- #2950 (PR #3021, round 3): ONE read of a client's DTR entries plus its no-post Day-Offs, for the McDonald's / Planet Sports DTR pages and the raw CSV export.
--
-- WHY. A no-post Day-Off has dtr_entries.detachment_id NULL and store_id = the guard's HOME store (20270112100400); the grids show it read-only under the site that store belongs to. Reading it
-- through PostgREST took several requests (chunks of 50 site ids, each paged by offset), and every request is its own snapshot: an entry flipping between "no-post Day-Off" and "worked at site D",
-- a store moving site between chunk requests, or a row leaving the result between two offset pages could drop or double an entry (R2-B1, R2-B2, R3-B1, R3-B2). One statement is one snapshot: this
-- function returns every row in ONE jsonb array (a scalar, so PostgREST's 1000-row cap and paging never apply), already filtered to the requested sites, with each Day-Off's home site from that
-- same snapshot (no application-side dedupe).
--
-- WHAT. public.dtr_entries_with_home_store_dayoffs(p_detachment_ids uuid[], p_from date, p_to date) returns jsonb: a JSON array ordered by work_date, id, one object per dtr_entries row with work_date
-- in [p_from, p_to] that is EITHER at one of the sites (detachment_id = any (p_detachment_ids)) OR a no-post Day-Off (detachment_id is null, status = 'day_off') whose home store's CURRENT site is one of
-- them. Each object carries the explicit columns the two pages and the export read (id, guard_id, detachment_id, store_id, work_date, hours_worked, hours_rendered, is_extension, status, shift,
-- confirmed_at, confirmed_by, manually_edited_at, manually_edited_by, edit_reason_code, edit_reason_detail, flag_type, source, time_in, time_out, updated_at), `employees` ({full_name, guard_code}, an
-- inner join like the former `employees!inner(...)` embed) and `home_detachment_id` (the home store's site, set only for a row with no detachment of its own, else null).
--
-- SECURITY INVOKER, never definer: the dtr_entries / employees / stores row policies decide exactly the rows the caller can read today (a supervisor sees their sites' rows and the no-post Day-Offs
-- of their stores; nobody sees another site's). search_path is pinned to '' (everything schema-qualified). A null or empty site array returns '[]'. authenticated only (anon and PUBLIC revoked);
-- the service role keeps its default privileges.
--
-- ROLLBACK:
--   drop function if exists public.dtr_entries_with_home_store_dayoffs(uuid[], date, date);

create or replace function public.dtr_entries_with_home_store_dayoffs(p_detachment_ids uuid[], p_from date, p_to date)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $fn$
  select coalesce(jsonb_agg(r.j order by r.work_date, r.id), '[]'::jsonb)
    from (
      select e.work_date, e.id,
             jsonb_build_object(
               'id', e.id,
               'guard_id', e.guard_id,
               'detachment_id', e.detachment_id,
               'store_id', e.store_id,
               'work_date', e.work_date,
               'hours_worked', e.hours_worked,
               'hours_rendered', e.hours_rendered,
               'is_extension', e.is_extension,
               'status', e.status,
               'shift', e.shift,
               'confirmed_at', e.confirmed_at,
               'confirmed_by', e.confirmed_by,
               'manually_edited_at', e.manually_edited_at,
               'manually_edited_by', e.manually_edited_by,
               'edit_reason_code', e.edit_reason_code,
               'edit_reason_detail', e.edit_reason_detail,
               'flag_type', e.flag_type,
               'source', e.source,
               'time_in', e.time_in,
               'time_out', e.time_out,
               'updated_at', e.updated_at,
               'home_detachment_id', case when e.detachment_id is null then s.detachment_id end,
               'employees', jsonb_build_object('full_name', emp.full_name, 'guard_code', emp.guard_code)
             ) as j
        from public.dtr_entries e
        join public.employees emp on emp.id = e.guard_id
        left join public.stores s on s.id = e.store_id
       where e.work_date between p_from and p_to
         and (
           e.detachment_id = any (p_detachment_ids)
           or (e.detachment_id is null and e.status = 'day_off' and s.detachment_id = any (p_detachment_ids))
         )
    ) r
$fn$;

revoke all on function public.dtr_entries_with_home_store_dayoffs(uuid[], date, date) from public, anon;
grant execute on function public.dtr_entries_with_home_store_dayoffs(uuid[], date, date) to authenticated, service_role;
