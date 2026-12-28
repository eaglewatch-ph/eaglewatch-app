-- supabase/migrations/20270312100200_dtr_cell_uirs.sql
-- The DTR cell popup's UIR count and links, read as one snapshot (issue 411).
--
-- WHY. The popup prints the guard-day's UIR count (filed at any site) beside links to the reports the caller may read, so both must describe
-- one moment. Read one after the other, a report deleted, restored or filed in between splits them ("1 of 2" beside two links).
--
-- WHAT. public.dtr_cell_uirs(guard, day), SECURITY INVOKER, always one row:
--   total    the day's count from public.uir_guard_day_counts (20270311100000); NULL when it returns no row (not a counted day for this
--            caller), never 0.
--   listed   the exact number of non-deleted UIRs of that duty day the caller may read.
--   reports  up to 50 of those as [{id, ref, status}], oldest incident first.
-- The three are read inside ONE statement, and it and the function it calls are STABLE, so they all share that statement's snapshot.
--
-- EXPOSES. Nothing new: the list is under the caller's own row security, and of the other sites only the number that
-- uir_guard_day_counts already gives this caller.
--
-- ORDER: this must be live BEFORE the app code that calls it.
-- ROLLBACK (in this order): revert the app, then drop function public.dtr_cell_uirs(uuid, date).

set local lock_timeout = '5s';

create or replace function public.dtr_cell_uirs(p_guard_id uuid, p_date date)
returns table (total integer, listed integer, reports jsonb)
language sql
stable
security invoker
set search_path = ''
as $fn$
  with mine as materialized (
    select u.id, u.uir_ref, u.review_status, u.incident_date
    from public.v_uir_duty_day v
    join public.guard_uirs u on u.id = v.uir_id
    where v.guard_id = p_guard_id
      and v.duty_date = p_date
      and v.deleted_at is null
  )
  select
    (select c.uir_count from public.uir_guard_day_counts(array[p_guard_id], p_date, p_date) c),
    (select count(*)::integer from mine),
    coalesce(
      (select jsonb_agg(jsonb_build_object('id', m.id, 'ref', m.uir_ref, 'status', coalesce(m.review_status, 'pending'))
                        order by m.incident_date, m.id)
         from (select * from mine order by incident_date, id limit 50) m),
      '[]'::jsonb)
$fn$;
revoke all on function public.dtr_cell_uirs(uuid, date) from public, anon;
grant execute on function public.dtr_cell_uirs(uuid, date) to authenticated, service_role;
comment on function public.dtr_cell_uirs(uuid, date) is
  'One guard-day for the DTR cell popup, from one snapshot: the any-site UIR total (NULL = not a counted day for the caller), the number of UIRs the caller may read and up to 50 of them. SECURITY INVOKER.';

-- ---- postconditions (every run; pg_catalog only) --------------------------------------------------------------------------------------------
DO $verify$
DECLARE
  v_oid oid := 'public.dtr_cell_uirs(uuid, date)'::regprocedure::oid;
  v_counts oid := 'public.uir_guard_day_counts(uuid[], date, date)'::regprocedure::oid;
BEGIN
  IF has_function_privilege('anon', v_oid, 'execute') THEN
    RAISE EXCEPTION 'anon can execute dtr_cell_uirs';
  END IF;
  IF NOT has_function_privilege('authenticated', v_oid, 'execute')
     OR NOT has_function_privilege('service_role', v_oid, 'execute') THEN
    RAISE EXCEPTION 'authenticated / service_role cannot execute dtr_cell_uirs';
  END IF;
  IF (SELECT p.prosecdef OR p.provolatile <> 's' FROM pg_proc p WHERE p.oid = v_oid) THEN
    RAISE EXCEPTION 'dtr_cell_uirs must be SECURITY INVOKER and STABLE';
  END IF;
  IF (SELECT p.provolatile <> 's' FROM pg_proc p WHERE p.oid = v_counts) THEN
    RAISE EXCEPTION 'uir_guard_day_counts must stay STABLE: dtr_cell_uirs reads it in its own snapshot';
  END IF;
END
$verify$;
