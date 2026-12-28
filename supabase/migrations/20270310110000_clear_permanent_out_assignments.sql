-- /dashboard/admin/anomalies/permanent-out-supervisor clears leftover detachment_supervisors rows of people who already left
-- permanently. That delete never touches employees, so clear_supervisor_assignment_on_permanent_out() (20270309110000) never
-- saw it and the person's last post was lost. This function is now that page's delete: it saves into
-- supervisor_exit_snapshots first, under the trigger's own rule, in the same transaction. One difference: this clean-up can
-- run long after the person left, so the allowance rate saved is the one in force on the day they LEFT, not on the clearing day.
--
-- No backfill: rows cleared before this migration are gone.
--
-- p_pairs is [{"employee_id": uuid, "detachment_id": uuid}, ...]. Returns the pairs actually deleted under the same keys, '[]'
-- when none (one jsonb value, so PostgREST's row cap cannot cut it). A pair of someone who is not permanently out is skipped.

CREATE OR REPLACE FUNCTION public.clear_permanent_out_assignments(p_pairs jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_people    uuid[];
  v_exited_at timestamptz;
  v_today     date;
  v_gone      jsonb;
BEGIN
  -- Authorize FIRST: the table's DELETE policy plus the page's Deployment section edit right. No service_role path.
  IF NOT coalesce(public.is_active_user() AND public.is_admin_tier() AND public.can_edit_admin_section('deployment'), false) THEN
    RAISE EXCEPTION 'Not authorized to clear supervisor assignments' USING ERRCODE = '42501';
  END IF;

  -- Employees first, then assignments: the trigger's order, so no deadlock between the two. A reinstatement in flight either
  -- commits first (the person is then skipped) or waits. NO KEY UPDATE is the lock a status UPDATE takes; FOR UPDATE would also
  -- block the key share that a roster save's insert takes while it holds the assignment locks below.
  SELECT coalesce(array_agg(l.id), '{}'::uuid[]) INTO v_people
    FROM (
      SELECT e.id
        FROM public.employees e
       WHERE e.id IN (SELECT r.employee_id FROM jsonb_to_recordset(p_pairs) AS r(employee_id uuid))
         AND e.status IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
       ORDER BY e.id
         FOR NO KEY UPDATE
    ) l;

  -- Deletes nothing: it takes the table's write locks before the statements below read, for the reason given in
  -- clear_supervisor_assignment_on_permanent_out().
  DELETE FROM public.detachment_supervisors WHERE false;
  -- exited_at is the clearing time, not the day the person left: it only orders saved exits. That day is resolved per person below.
  v_exited_at := clock_timestamp();
  v_today := (v_exited_at AT TIME ZONE 'Asia/Manila')::date;

  -- SAVE BEFORE DELETE. Someone with no saved row at all gets EVERY assignment they hold saved, not only the requested ones:
  -- two leftover rows can be cleared one click at a time, and the second click then finds the person already saved.
  -- Someone with any saved row (a bare one too) gets nothing new: what is left on the table is a stale re-add.
  INSERT INTO public.supervisor_exit_snapshots
    (employee_id, exited_at, exit_status, detachment_id, detachment_name, position, shift,
     client_subsidized, agency_subsidized, allowance_effective_from)
  SELECT e.id, v_exited_at, e.status, g.detachment_id, d.name, g.position, g.shift,
         a.client_subsidized, a.agency_subsidized, a.effective_from
    FROM public.employees e
    JOIN public.detachment_supervisors g ON g.employee_id = e.id
    LEFT JOIN public.detachments d ON d.id = g.detachment_id
    -- The day the person left, derived as dateOut in lib/employees/permanent-out.ts so the tab's date and the saved rate agree:
    -- the Manila day of the latest permanent-out status row; else the latest closed employment stint's end date (none while a
    -- stint is still open; 'legacy_array' markers are not stints); else unknown, and the clearing day stands in.
    CROSS JOIN LATERAL (
      SELECT coalesce(
        (SELECT (max(h.changed_at) AT TIME ZONE 'Asia/Manila')::date
           FROM public.employees_status_audit h
          WHERE h.employee_id = e.id
            AND h.new_status IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')),
        (SELECT max(p.end_date)
           FROM public.employee_employment_episodes p
          WHERE p.employee_id = e.id
            AND p.source IS DISTINCT FROM 'legacy_array'
            AND NOT EXISTS (SELECT 1 FROM public.employee_employment_episodes o
                             WHERE o.employee_id = e.id AND o.exit_reason IS NULL)),
        v_today) AS day
    ) out_on
    LEFT JOIN LATERAL (
      SELECT x.client_subsidized, x.agency_subsidized, x.effective_from
        FROM public.detachment_supervisor_allowance x
       WHERE x.detachment_id = g.detachment_id
         AND x.employee_id = e.id
         AND x.effective_from <= out_on.day
         AND (x.effective_to IS NULL OR x.effective_to >= out_on.day)
       ORDER BY x.effective_from DESC, x.updated_at DESC NULLS LAST, x.id DESC
       LIMIT 1
    ) a ON true
   WHERE e.id = ANY (v_people)
     AND EXISTS (SELECT 1
                   FROM public.detachment_supervisors t
                   JOIN jsonb_to_recordset(p_pairs) AS r(employee_id uuid, detachment_id uuid)
                     ON r.employee_id = t.employee_id AND r.detachment_id = t.detachment_id
                  WHERE t.employee_id = e.id)
     AND NOT EXISTS (SELECT 1 FROM public.supervisor_exit_snapshots s WHERE s.employee_id = e.id);

  WITH gone AS (
    DELETE FROM public.detachment_supervisors t
     WHERE t.employee_id = ANY (v_people)
       AND EXISTS (SELECT 1 FROM jsonb_to_recordset(p_pairs) AS r(employee_id uuid, detachment_id uuid)
                    WHERE r.employee_id = t.employee_id AND r.detachment_id = t.detachment_id)
    RETURNING t.employee_id, t.detachment_id
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('employee_id', gone.employee_id, 'detachment_id', gone.detachment_id)), '[]'::jsonb)
    INTO v_gone
    FROM gone;

  RETURN v_gone;
END;
$$;

REVOKE ALL ON FUNCTION public.clear_permanent_out_assignments(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.clear_permanent_out_assignments(jsonb) TO authenticated;

COMMENT ON FUNCTION public.clear_permanent_out_assignments(jsonb) IS
  'Deletes leftover detachment_supervisors rows of permanently-out people, first saving every assignment of anyone with no supervisor_exit_snapshots row yet, with the allowance rate of the day they left (the clearing day when unknown). Active admin tier with Deployment edit only. Returns the deleted pairs.';
COMMENT ON TABLE public.supervisor_exit_snapshots IS
  'The last post, position and allowance of a supervisor or Security Assistant who left permanently, saved when their assignment is removed. One row per assignment held at that moment. A row with no post means they left with no assignment on record. Written only by the trigger on employees and by clear_permanent_out_assignments().';

-- Effects check. Problems are collected and raised once.
DO $check$
DECLARE
  problems text[] := '{}';
  f        regprocedure := to_regprocedure('public.clear_permanent_out_assignments(jsonb)');
BEGIN
  IF f IS NULL THEN
    RAISE EXCEPTION 'clear_permanent_out_assignments: the function is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = f AND p.prosecdef AND p.proconfig = ARRAY['search_path=public']) THEN
    problems := problems || 'the function is not SECURITY DEFINER with search_path=public'::text;
  END IF;
  IF has_function_privilege('anon', f, 'EXECUTE') OR has_function_privilege('public', f, 'EXECUTE') THEN
    problems := problems || 'anon or PUBLIC can execute the function'::text;
  END IF;
  IF NOT has_function_privilege('authenticated', f, 'EXECUTE') THEN
    problems := problems || 'authenticated cannot execute the function'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '% clear_permanent_out_assignments problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$check$;
