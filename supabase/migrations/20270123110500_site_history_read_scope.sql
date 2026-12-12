-- Site history on the guard profile (#3061): signed-in readers get SELECT on employees_detachment_audit, under the SAME read rule as the document register.
--
-- WHY. 20270120100500 created employees_detachment_audit (one row per change of employees.detachment_id) service-role only: RLS on, no policy, no session
-- grant. The HR guard profile now shows those rows as a "Site history" tab, read with the caller's own session (never the admin client), so the table needs
-- a read policy. The audit trail names where a guard worked, so it follows the owner's read rule for guard records (#2697, decision 2026-12-02), not a
-- wider one.
--
-- THE RULE (identical to edr_read, 20270117120500, built from the same pieces; read that file's header). A row about guard G is readable by:
--   * an active admin-tier account (all guards);
--   * an active supervisor / SA account whose employee row is NOT permanently out and who is linked (any position) to G's CURRENT detachment or covers it today;
--   * such an account linked as 'Security Assistant' to a detachment of G's client, or head SA of that client: the whole client base;
--   * G themself (no active gate on the self arm, the edr_read precedent).
-- A guard with no detachment is admin-tier only (and the guard themself). The caller's employee is doc201_caller_employee_id(), as everywhere in that rule.
-- Consequence worth knowing: a supervisor of a guard's OLD site cannot read the guard's history after the guard moved (the rule follows the CURRENT site).
--
-- WHAT. (1) policy employees_detachment_audit_read, SELECT, TO authenticated; (1b) public.site_history_header(p_employee_id): the guard's header (name, guard code, current detachment and client name) as a
-- STABLE SECURITY INVOKER sql function that returns a row ONLY when the same predicate holds for that guard (guard id = the argument), so the standalone Site
-- history page gets "may THIS caller read THIS guard's history" and the header it shows in ONE statement (R2-B1, R3-B1: a transfer committed between a
-- separate check and a separate header read could show the new site); no row = not readable (or no such guard). It is built from the same string as the
-- policy and evaluated under the caller's own RLS exactly like the policy; EXECUTE for authenticated only; (2) GRANT SELECT to authenticated: nothing else. INSERT / UPDATE / DELETE stay
-- trigger / service-role only (the trigger function is SECURITY DEFINER and revoked from sessions; no write policy exists, none is added); (3) the table
-- comment and the grant note say so. DRIFT GUARD: after creating the policy the unit compares it with the live edr_read predicate (table and column names
-- aside) and refuses to apply if they differ; supabase/tests/site_history_read_scope.test.sql asserts the same equality, so a later change to edr_read
-- that forgets this table fails a test instead of silently narrowing or widening the tab.
-- LOCKS: CREATE POLICY takes a brief ACCESS EXCLUSIVE lock on a small, write-rarely table: caps 2 s lock / 20 s transaction.
-- BACKOUT: DROP FUNCTION public.site_history_header(uuid); DROP POLICY employees_detachment_audit_read ON public.employees_detachment_audit; REVOKE SELECT ON public.employees_detachment_audit FROM authenticated;
-- and restore the 20270120100500 table comment.
-- Proof: supabase/tests/site_history_read_scope.test.sql.

-- the same predicate pieces as 20270117120500 (v_me / v_roles_ok / v_standing / v_links / v_clients / v_scope); @G@ = the audit row's employee_id
DO $unit$
DECLARE
  v_edr       text;
  v_new       text;
  v_me        text := '(SELECT public.doc201_caller_employee_id())';
  v_roles_ok  text := $f$(SELECT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['supervisor', 'sa']::text[]))$f$;
  -- the caller's own employee row is not permanently out (an assignment left behind by an offboarding grants nothing)
  v_standing  text := $f$(SELECT EXISTS (SELECT 1 FROM public.employees me WHERE me.id = (SELECT public.doc201_caller_employee_id())
                          AND (me.status IS NULL OR me.status NOT IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'))))$f$;
  v_links     text := $f$SELECT ds.detachment_id FROM public.detachment_supervisors ds WHERE ds.employee_id = (SELECT public.doc201_caller_employee_id())
                  UNION SELECT cov.detachment_id FROM public.dar_supervisor_coverage cov
                         WHERE cov.covering_employee_id = (SELECT public.doc201_caller_employee_id()) AND cov.revoked_at IS NULL
                           AND (now() AT TIME ZONE 'Asia/Manila')::date BETWEEN cov.covering_from AND cov.covering_until$f$;
  v_clients   text := $f$SELECT d0.client_id FROM public.detachment_supervisors ds0 JOIN public.detachments d0 ON d0.id = ds0.detachment_id
                          WHERE ds0.employee_id = (SELECT public.doc201_caller_employee_id()) AND ds0.position = 'Security Assistant' AND d0.client_id IS NOT NULL
                  UNION SELECT h.client_id FROM public.sa_client_heads h
                         WHERE h.employee_id = (SELECT public.doc201_caller_employee_id()) AND h.client_id IN (SELECT public.sa_head_client_ids())$f$;
  v_arm_link  text;
  v_arm_cli   text;
  v_scope     text;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  -- PRECONDITION: the rule this policy copies is in place (20270117120500 ran), and the helper it calls exists
  SELECT qual INTO v_edr FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employee_document_records' AND policyname = 'edr_read' AND cmd = 'SELECT';
  IF v_edr IS NULL OR v_edr !~ 'doc201_caller_employee_id' OR v_edr !~ 'dar_supervisor_coverage' OR v_edr !~ 'sa_client_heads' THEN
    RAISE EXCEPTION 'site history read scope (#3061): edr_read (20270117120500) must be applied first' USING ERRCODE = '55006';
  END IF;

  v_arm_link := '(' || v_roles_ok || ' AND ' || v_standing
             || ' AND EXISTS (SELECT 1 FROM public.employees tg WHERE tg.id = @G@ AND tg.detachment_id IN (' || v_links || ')))';
  v_arm_cli  := '(' || v_roles_ok || ' AND ' || v_standing
             || ' AND EXISTS (SELECT 1 FROM public.employees tg WHERE tg.id = @G@ AND tg.detachment_id IN ('
             || 'SELECT d.id FROM public.detachments d WHERE d.client_id IN (' || v_clients || '))))';
  v_scope    := '(((SELECT public.is_active_user()) AND ((SELECT public.is_admin_tier()) OR ' || v_arm_link || ' OR ' || v_arm_cli || '))'
             || ' OR @G@ = ' || v_me || ')';

  DROP POLICY IF EXISTS employees_detachment_audit_read ON public.employees_detachment_audit;
  EXECUTE format('CREATE POLICY employees_detachment_audit_read ON public.employees_detachment_audit AS PERMISSIVE FOR SELECT TO authenticated USING (%s)',
                 replace(v_scope, '@G@', 'employees_detachment_audit.employee_id'));

  -- Postconditions: the new predicate equals edr_read's with the table and the guard column renamed, and it is the table's only policy.
  SELECT qual INTO v_new FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employees_detachment_audit' AND policyname = 'employees_detachment_audit_read' AND cmd = 'SELECT';
  IF v_new IS NULL THEN
    RAISE EXCEPTION 'site history read scope: employees_detachment_audit_read was not created';
  END IF;
  IF regexp_replace(replace(v_new, 'employees_detachment_audit', 'T'), 'employee_id', 'C', 'g')
     IS DISTINCT FROM regexp_replace(replace(v_edr, 'employee_document_records', 'T'), 'employee_id', 'C', 'g') THEN
    RAISE EXCEPTION 'site history read scope: the new policy differs from edr_read beyond the table and column name; the two read scopes must not drift apart';
  END IF;
  IF (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'employees_detachment_audit') <> 1 THEN
    RAISE EXCEPTION 'site history read scope: employees_detachment_audit must carry exactly one policy';
  END IF;

  -- The guard's header, returned only under the same scope, as ONE statement (invoker: the caller's RLS applies to every table it reads, as in the policy).
  -- The WHERE is the policy's predicate string with @G@ = the selected employee row's id; supabase/tests/site_history_read_scope.test.sql proves, for every
  -- fixture caller, that "a header row comes back" and "the table shows the guard's audit rows" agree.
  EXECUTE format($fn$CREATE OR REPLACE FUNCTION public.site_history_header(p_employee_id uuid)
                  RETURNS TABLE (full_name text, guard_code text, detachment_name text, client_name text)
                  LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS %L$fn$,
                 'SELECT e.full_name, e.guard_code, d.name, c.name FROM public.employees e'
                 || ' LEFT JOIN public.detachments d ON d.id = e.detachment_id LEFT JOIN public.clients c ON c.id = d.client_id'
                 || ' WHERE e.id = p_employee_id AND ' || replace(v_scope, '@G@', 'e.id'));
END $unit$;

-- table-grant-ok: employees_detachment_audit — read by signed-in sessions through employees_detachment_audit_read only (SELECT, never a write); written by the SECURITY DEFINER trigger function and _reseed_employees_run, service_role only.
REVOKE ALL ON public.employees_detachment_audit FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.employees_detachment_audit TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.employees_detachment_audit TO service_role;

REVOKE ALL ON FUNCTION public.site_history_header(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.site_history_header(uuid) TO authenticated, service_role;
COMMENT ON FUNCTION public.site_history_header(uuid) IS
  'The guard''s header for the Site history page (name, guard code, current detachment and client), returned only when the calling session may read this guard''s site history: the employees_detachment_audit_read predicate (= edr_read, 20270117120500) applied to the selected row, under the caller''s own RLS; no row for a guard outside the caller''s scope, so a page can tell "not yours to see" from "no changes recorded", in one statement (#3061).';

COMMENT ON TABLE public.employees_detachment_audit IS
  'One row per change of employees.detachment_id (trigger trg_employees_detachment_audit, 20270120100500; inserts are not audited; nothing before that migration was recorded). import_run_id is set by _reseed_employees_run in the same transaction for the roster import''s own moves, NULL for every other change; merge_id marks the employee repoint of a store merge (20270121150500); the roster import reads the NULL rows dated after a sheet''s export day to keep an app transfer (#2945). Read by the guard profile''s Site history tab (#3061) under employees_detachment_audit_read, the same rule as edr_read (20270123110500); sessions get SELECT only, writes are trigger / service role.';
