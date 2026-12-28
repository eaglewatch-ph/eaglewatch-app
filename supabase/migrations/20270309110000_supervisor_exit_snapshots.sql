-- When a supervisor / SA leaves permanently, clear_supervisor_assignment_on_permanent_out() deletes their
-- detachment_supervisors rows (20260722160000). That delete stays: it keeps a departed commander off signed Promotion
-- Orders. It also threw away the only record of their last post, position and allowance rate. From now on the same
-- statement saves what it deletes into supervisor_exit_snapshots, so HR keeps it, with the allowance rate in force that day.
--
-- No backfill: rows deleted before this migration are gone.
--
-- detachment_id is SET NULL on delete (merge_detachment deletes the old store row), so the store NAME is copied too.
-- Only the trigger writes the table; the admin tier reads it.

CREATE TABLE public.supervisor_exit_snapshots (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id              uuid NOT NULL REFERENCES public.employees (id) ON DELETE CASCADE,
  exited_at                timestamptz NOT NULL,
  exit_status              text NOT NULL,
  detachment_id            uuid REFERENCES public.detachments (id) ON DELETE SET NULL,
  detachment_name          text,
  position                 text,
  shift                    text,
  client_subsidized        text,
  agency_subsidized        text,
  allowance_effective_from date
);

COMMENT ON TABLE public.supervisor_exit_snapshots IS
  'The last post, position and allowance of a supervisor or Security Assistant who left permanently, saved when their assignment is removed. One row per removed assignment. A row with no post means they left with no assignment on record. Written only by the trigger on employees.';

CREATE INDEX idx_supervisor_exit_snapshots_employee ON public.supervisor_exit_snapshots (employee_id, exited_at DESC);
CREATE INDEX idx_supervisor_exit_snapshots_detachment ON public.supervisor_exit_snapshots (detachment_id);

ALTER TABLE public.supervisor_exit_snapshots ENABLE ROW LEVEL SECURITY;

CREATE POLICY "supervisor_exit_snapshots: admin tier read"
  ON public.supervisor_exit_snapshots FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()));

REVOKE ALL ON public.supervisor_exit_snapshots FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.supervisor_exit_snapshots TO authenticated;
GRANT ALL ON public.supervisor_exit_snapshots TO service_role;

CREATE OR REPLACE FUNCTION public.clear_supervisor_assignment_on_permanent_out()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today      date;
  -- a change between two permanent-out statuses is a correction of the same exit, not a new one
  v_correction boolean := coalesce(old.status, '') IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased');
  v_exited_at  timestamptz;
BEGIN
  -- Deletes nothing: it only fires the table's BEFORE STATEMENT triggers (store_groups_lock_sup, then zz_sa_territory_write_lock,
  -- which always locks), so every other writer of the table has committed before the next statement takes its fresh READ COMMITTED
  -- snapshot. Without it, a roster save committing while the delete waits for the lock leaves its re-inserted row unseen. The locks
  -- and their order are the delete's own, only taken one statement earlier.
  DELETE FROM public.detachment_supervisors WHERE false;
  -- the clock, not now(): two exits in one transaction must not share a time. All rows of one exit share this one.
  v_exited_at := clock_timestamp();
  -- the rate day and the saved exit time must be the same day, even when the lock wait crosses midnight
  v_today := (v_exited_at AT TIME ZONE 'Asia/Manila')::date;

  -- One statement: what is saved is exactly what is deleted. On a correction the assignments still go, but they are saved only for
  -- someone with no row yet (they left before this table existed): otherwise the exit's own rows stay the newest.
  WITH gone AS (
    DELETE FROM public.detachment_supervisors
     WHERE employee_id = new.id
    RETURNING detachment_id, position, shift
  )
  INSERT INTO public.supervisor_exit_snapshots
    (employee_id, exited_at, exit_status, detachment_id, detachment_name, position, shift,
     client_subsidized, agency_subsidized, allowance_effective_from)
  SELECT new.id, v_exited_at, new.status, g.detachment_id, d.name, g.position, g.shift,
         a.client_subsidized, a.agency_subsidized, a.effective_from
    FROM gone g
    LEFT JOIN public.detachments d ON d.id = g.detachment_id
    LEFT JOIN LATERAL (
      SELECT x.client_subsidized, x.agency_subsidized, x.effective_from
        FROM public.detachment_supervisor_allowance x
       WHERE x.detachment_id = g.detachment_id
         AND x.employee_id = new.id
         AND x.effective_from <= v_today
         AND (x.effective_to IS NULL OR x.effective_to >= v_today)
       ORDER BY x.effective_from DESC, x.updated_at DESC NULLS LAST, x.id DESC
       LIMIT 1
    ) a ON true
   WHERE NOT (v_correction AND EXISTS (SELECT 1 FROM public.supervisor_exit_snapshots s WHERE s.employee_id = new.id));

  -- A supervisor / SA who left with no assignment still gets a row, with no post: otherwise the post saved at an
  -- EARLIER exit would be read as this one's. A correction is the same exit, so it adds none.
  IF NOT FOUND AND NOT v_correction AND new.employee_type IN ('supervisor', 'sa') THEN
    INSERT INTO public.supervisor_exit_snapshots (employee_id, exited_at, exit_status) VALUES (new.id, v_exited_at, new.status);
  END IF;
  RETURN new;
END;
$$;

REVOKE ALL ON FUNCTION public.clear_supervisor_assignment_on_permanent_out() FROM PUBLIC, anon, authenticated;

-- Effects check. Problems are collected and raised once.
DO $check$
DECLARE
  problems text[] := '{}';
  t        regclass := to_regclass('public.supervisor_exit_snapshots');
  f        regprocedure := to_regprocedure('public.clear_supervisor_assignment_on_permanent_out()');
  v_got    text;
BEGIN
  IF t IS NULL OR f IS NULL THEN
    RAISE EXCEPTION 'supervisor_exit_snapshots: the table or the trigger function is missing';
  END IF;

  IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = t) THEN
    problems := problems || 'row level security is off'::text;
  END IF;

  SELECT string_agg(p.cmd || ' ' || p.roles::text, ', ' ORDER BY p.policyname) INTO v_got
    FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'supervisor_exit_snapshots';
  IF v_got IS DISTINCT FROM 'SELECT {authenticated}' THEN
    problems := problems || format('expected one SELECT policy for authenticated, found: %s', coalesce(v_got, 'none'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = 'supervisor_exit_snapshots'
                    AND p.qual LIKE '%is_active_user()%' AND p.qual LIKE '%is_admin_tier()%') THEN
    problems := problems || 'the read policy does not require an active admin-tier account'::text;
  END IF;

  -- session roles and PUBLIC: authenticated SELECT and nothing else, table and column level
  SELECT string_agg(coalesce(r.rolname, 'PUBLIC') || ':' || x.privilege_type, ', ' ORDER BY coalesce(r.rolname, 'PUBLIC'), x.privilege_type) INTO v_got
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) x
    LEFT JOIN pg_roles r ON r.oid = x.grantee
   WHERE c.oid = t AND (x.grantee = 0 OR r.rolname IN ('anon', 'authenticated'));
  IF v_got IS DISTINCT FROM 'authenticated:SELECT' THEN
    problems := problems || format('session grants should be authenticated:SELECT only, found: %s', coalesce(v_got, 'none'));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = t AND a.attacl IS NOT NULL) THEN
    problems := problems || 'the table carries column-level grants'::text;
  END IF;
  IF NOT (has_table_privilege('service_role', t, 'SELECT') AND has_table_privilege('service_role', t, 'INSERT')
          AND has_table_privilege('service_role', t, 'UPDATE') AND has_table_privilege('service_role', t, 'DELETE')) THEN
    problems := problems || 'service_role lacks a read or write grant'::text;
  END IF;

  SELECT string_agg(a.attname || '=' || c.confdeltype::text, ', ' ORDER BY a.attname) INTO v_got
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
   WHERE c.conrelid = t AND c.contype = 'f';
  IF v_got IS DISTINCT FROM 'detachment_id=n, employee_id=c' THEN
    problems := problems || format('foreign key delete actions are wrong: %s', coalesce(v_got, 'none'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = f AND p.prosecdef AND p.proconfig = ARRAY['search_path=public']) THEN
    problems := problems || 'the function is not SECURITY DEFINER with search_path=public'::text;
  END IF;
  IF has_function_privilege('anon', f, 'EXECUTE') OR has_function_privilege('authenticated', f, 'EXECUTE') THEN
    problems := problems || 'a session role can execute the function'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = 'public.employees'::regclass AND g.tgfoid = f
                    AND NOT g.tgisinternal AND g.tgenabled <> 'D') THEN
    problems := problems || 'no enabled trigger on employees calls the function'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '% supervisor_exit_snapshots problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$check$;
