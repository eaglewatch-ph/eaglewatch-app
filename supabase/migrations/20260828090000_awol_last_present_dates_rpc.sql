-- 20260828090000_awol_last_present_dates_rpc.sql
-- Latest DTR `present` day per guard, for a set of guards, in one round trip.
--
-- WHY AN RPC. The AWOL Review tab needs "has this candidate filed attendance
-- since we flagged them?" for every open candidate (193 as of 2026-08-27). The
-- existing helper, lib/awol/backfill-queries.ts:getLatestPresentDates, answers
-- exactly this but with one `.limit(1)` query PER GUARD, 10 concurrent — fine
-- for its own caller (pipeline-bypassed guards, a population trending to zero)
-- and far too chatty for a page render. There is no PostgREST spelling of a
-- grouped MAX, so the aggregate has to live in the database.
--
-- Bounded by construction: it only ever reads the guards it is handed, and
-- `dtr_entries_guard_id_work_date_key` (unique btree on guard_id, work_date)
-- serves both the lookup and the ordering.
--
-- SECURITY INVOKER on purpose. This is a read, and it must stay subject to the
-- caller's RLS on dtr_entries — a definer function here would hand any session
-- that can reach the RPC an unfiltered attendance oracle. The `search_path` pin
-- is kept regardless: it costs nothing and the next person to add SECURITY
-- DEFINER must not have to remember it. (This is not a trigger function, so
-- npm run lint:trigger-rls does not apply.)

CREATE OR REPLACE FUNCTION public.awol_last_present_dates(p_guard_ids uuid[])
RETURNS TABLE (guard_id uuid, last_present date)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT d.guard_id, max(d.work_date) AS last_present
  FROM public.dtr_entries d
  WHERE d.guard_id = ANY(p_guard_ids)
    AND d.status = 'present'
  GROUP BY d.guard_id
$$;

COMMENT ON FUNCTION public.awol_last_present_dates(uuid[]) IS
  'Latest DTR present work_date per guard. Feeds the AWOL Review tab''s resumed-filing triage. SECURITY INVOKER — respects the caller''s RLS on dtr_entries.';

REVOKE ALL ON FUNCTION public.awol_last_present_dates(uuid[]) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.awol_last_present_dates(uuid[]) TO authenticated, service_role;
