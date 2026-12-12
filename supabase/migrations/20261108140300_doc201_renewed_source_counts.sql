-- 201: per-source counts for the Expiring Files overview "Renewed guards" section (plan docs/superpowers/plans/2026-11-06-doc201-next-work.md, R3).
--
-- WHY. The Renewed list can be narrowed to By hand / Import / Renewal, but the chips showed no numbers, so HR had to click each one
-- to learn the mix. Three separate `count` queries could disagree with each other (and with the list) while an import commits, and
-- the window can hold more than 1000 events, so counting rows in the app is not an option. One grouped read returns the total and
-- the three parts together, so they always add up.
--
-- THE CHANGE. public.doc201_renewed_source_counts(p_since timestamptz) returns ONE row: total, by_hand, by_import, by_renewal.
--   * It counts EVENTS (employee_document_events rows), exactly as the list's `count: exact` does, not distinct employees.
--   * Same filters as loadRenewedPage / exportRenewedRows (overview/queries.ts, renewed-export-actions.ts):
--       kind IN ('renewed', 'manual_edit')            (lib/doc201/renewal-events.ts DOC201_RENEWAL_READ_KINDS)
--       AND public.doc201_is_renewal(e)               (the shared predicate of 20261104180000; NOT restated here)
--       AND e.created_at >= p_since                   (the caller passes the SAME instant the list uses: the Manila midnight that
--                                                      starts the window, so both statements share one window definition)
--       AND employees.status NOT IN (dismissed, backout, resigned, awol_permanent, deceased)
--                                                     (EMPLOYEE_INACTIVE_STATUSES; the list's inner join on employees)
--     There is no upper bound, like the list: the window is "since p_since".
--   * Source mapping = renewalSourceOf (lib/doc201/renewal-events.ts): manual_edit = by hand; renewed WITH a submission = renewal;
--     renewed WITHOUT one = import. The three parts partition the total (kind is one of the two, submission_id is NULL or not).
--   * SECURITY INVOKER: the caller's RLS applies to events (read by authenticated) and to employees ("employees: authenticated
--     read" = is_active_user()), so a caller who cannot read an employee does not count that employee's events, as in the list.
--   * LANGUAGE sql, STABLE, SET search_path = '' with schema-qualified names.
--   * Born closed: REVOKE ALL FROM PUBLIC, anon; GRANT EXECUTE TO authenticated, service_role (the counts-function pattern of
--     20261107140000).
--   The list's own pagination count is a separate statement and may differ transiently while an import commits; the section shows
--   this function's total next to the parts so those always agree with each other.
--
-- RELEASE: owner's explicit go needed before this reaches prod; apply via apply_migration (never db push) BEFORE the code merges
-- (the overview calls the function; if it is missing the page hides the breakdown and keeps today's chips). Verify the EFFECT:
-- prosecdef = false, provolatile = 's', proconfig = {search_path=""}, proacl (authenticated + service_role, no anon), and a call.
-- BACKOUT: the app ignores a failed call; DROP FUNCTION public.doc201_renewed_source_counts(timestamptz) once no deployed code uses it.

CREATE OR REPLACE FUNCTION public.doc201_renewed_source_counts(p_since timestamptz)
RETURNS TABLE(total bigint, by_hand bigint, by_import bigint, by_renewal bigint)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT count(*)::bigint,
         (count(*) FILTER (WHERE e.kind = 'manual_edit'))::bigint,
         (count(*) FILTER (WHERE e.kind = 'renewed' AND e.submission_id IS NULL))::bigint,
         (count(*) FILTER (WHERE e.kind = 'renewed' AND e.submission_id IS NOT NULL))::bigint
    FROM public.employee_document_events e
    JOIN public.employees emp ON emp.id = e.employee_id
   WHERE e.kind IN ('renewed', 'manual_edit')
     AND public.doc201_is_renewal(e)
     AND e.created_at >= p_since
     AND emp.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
$$;

COMMENT ON FUNCTION public.doc201_renewed_source_counts(timestamptz) IS
  'One row for the Expiring Files overview Renewed chips: total / by_hand / by_import / by_renewal EVENT counts since p_since (the window start the list uses), same filters as the list (kind renewed|manual_edit, doc201_is_renewal, employees not in the inactive statuses). SECURITY INVOKER: the caller''s RLS applies. The parts add up to the total.';

REVOKE ALL ON FUNCTION public.doc201_renewed_source_counts(timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_renewed_source_counts(timestamptz) TO authenticated, service_role;
