-- Document register read scope (#2697): one read rule for the register, its audit trail, its sibling 201 tables and the scans.
--
-- WHY. Before this file:
--   * employee_document_records_audit (edr_audit_read) admitted EVERY signed-in account for every document type but the resignation letter
--     (20270108100300 section 8b). The audit keeps full row snapshots (document number, dates, remarks, file name, storage path).
--   * employee_document_events_read and doc201_renewal_submissions_read were USING (true): any signed-in account read every guard's
--     renewal dates / proposed expiry / scan path.
--   * edr_read and its copies (doc201_scan_history, doc201_hard_copy_receipts, doc201_license_changes, _scan_proofs, _versions) admitted
--     every active supervisor for EVERY detachment.
--   * the employee-documents storage SELECT admitted every active supervisor, for every guard's scan.
--
-- THE RULE (owner decision 2026-12-02, option B). A row about guard G is readable by:
--   * an active admin-tier account (all guards, unchanged);
--   * an active supervisor / SA account whose employee row (see below) is NOT permanently out (dismissed, backout, resigned,
--     awol_permanent, deceased) and who either has a detachment_supervisors link (any position, the lib/dtr-scope.ts rule) to G's CURRENT
--     detachment (employees.detachment_id) or is covering it today (dar_supervisor_coverage, active and not revoked, PHT day, the
--     lib/doc201/supervisor-standing.ts rule);
--   * such an account who is linked as 'Security Assistant' to a detachment of the client that G's detachment belongs to, or is head SA
--     of that client: the whole client base, so a McDo SA sees every McDo guard;
--   * G themself, as before: no active gate on the self arm (the edr_read precedent).
-- A guard with no detachment is admin-tier only (and the guard themself).
-- WHICH EMPLOYEE IS THE CALLER: doc201_caller_employee_id(), resolved once per query exactly as lib/employees/employee-for-user.ts does: the
-- employee whose user_id is the login wins; else the lone employee holding the login in linked_user_ids; two or more alias rows are
-- ambiguous = nobody (never the union of their scopes). Assignments, coverage, the head-SA / SA client set and the self arm all use that
-- one employee. (sa_supervised_client_ids() unions every alias match, so the client set is built here from the same employee instead.)
--
-- AUDIT + SCANS keep the resignation-letter carve-out (admin tier only): the new rule is NOT identical for letters (it would admit the
-- guard's own supervisor), so the special case stays. Scans keep no guard-self SELECT (20260805150000: scan viewing goes through server
-- actions minting service-role signed URLs).
-- Storage object -> guard: <employee id>/<document type id>/<file> and renewals/<employee id>/<doc key>/<file> (buildDocumentObjectKey /
-- renewal-submit). Only those EXACT shapes (<emp>/<type>/<file>: two folders; renewals/<emp>/<key>/<file>: three folders; the app writes no
-- deeper keys) map to a guard; any other name (no document folder, extra folders, a non-uuid employee) is admin-tier only.
-- The renewal-scan DELETE (employee_documents_renewals_delete) follows the supervisor / coverage link only, NOT the client-wide SA arm:
-- reading a same-client guard's scan does not let a caller delete it. The guard-side twin (employee_documents_renewals_self_delete) compares the folder to
-- doc201_caller_employee_id() too, so an alias login cannot delete a scan of the employee it is merely linked to.
-- COVERAGE WRITES: a coverage row now grants read scope over a detachment's guard documents, so dar_cov_write / dar_cov_update admit the admin tier
-- (with the Clients edit permission) only; that lockdown is committed by 20270117120400 FIRST, in its own transaction, so the refusal below cannot roll
-- it back and a legacy writer cannot re-open a row between an admin's revoke and the retry. dar_cov_read is unchanged.
-- The migration REFUSES to apply while any open coverage row exists (revoked_at IS NULL, not yet ended): none can be proven an admin grant (the old
-- rule let rows be granted, rewritten or re-opened with no trace) and coverage also authorises DAR filing, so nothing is revoked or flagged here;
-- an admin revokes the open rows first and re-grants the genuine ones after the migration, through the admin-only write path.
-- RENEWAL SCANS: a supervisor / guard delete keeps a scan a submission references. The race (freshness check, then the submission insert in
-- another request) is closed by one advisory lock per scan path: the delete policies try it (renewal_scan_claim_free, which then checks for a
-- referencing submission under its own fresh snapshot) and a BEFORE INSERT trigger on doc201_renewal_submissions takes it and re-checks the object
-- exists, so either the delete wins and the insert fails, or the insert wins and the delete is refused (and, once committed, the reference itself
-- refuses it).
-- Exact scan shape also means the document folder is a uuid (the document type id buildDocumentObjectKey writes), the renewal self-delete
-- keeps a scan that a renewal submission references (its file_path), so a committed submission never points at a deleted object.
--
-- COPY STATUS + EXPIRY RPCs. doc201_copy_rows projected the LESC licence row and the pending lane for every active supervisor (and no SA):
-- doc201_copy_audience_all() is now only the "caller bypasses RLS" half (service role / owner) and the two legs carry the per-guard rule
-- above; doc201_expired_by_detachment's LESC leg reads employees (open to every active user) and excludes a guard by a pending-renewal
-- marker the new policy can hide, so that leg takes the same per-guard rule (RLS bypass callers unchanged). Both functions are rewritten
-- from their live definition (pg_get_functiondef) with a counted text replace: a changed anchor fails the migration, never half-applies.
--
-- NOT CHANGED: doc201_expired_history_snapshots / _months (company-wide counts, no guard rows), doc201_import_batches (batch metadata),
-- doc201_expired_history_items (already detachment-scoped). Service-role readers bypass RLS and are unaffected.
-- LOCKS: DROP/CREATE POLICY takes ACCESS EXCLUSIVE briefly on each table and on storage.objects: caps 2 s lock / 20 s transaction; apply in
-- the 02:00-04:00 PHT quiet window.
-- BACKOUT: restore the previous policy text from docs/rls/policies.snapshot.json at the parent commit (20260827090100 / 20261013090000 for
-- edr_read, 20270108100300 for the audit and storage policies, 20261109150000 for the sibling tables, 20261128090200 for the renewal
-- delete), the previous doc201_copy_audience_all() / doc201_copy_rows / doc201_expired_by_detachment from 20261109150100 / 20261109150200,
-- then drop doc201_caller_employee_id().
-- Proof: supabase/tests/doc_register_read_scope.test.sql (+ doc201_promises.test.sql for the copy status).

-- The caller's employee, one answer per login (see THE RULE). INVOKER: reads employees under the caller's own RLS, like the inline
-- lookups it replaces. Called as (SELECT ...) so it is one InitPlan per query.
CREATE OR REPLACE FUNCTION public.doc201_caller_employee_id()
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH m AS (
    SELECT e.id, coalesce(e.user_id = (SELECT auth.uid()), false) AS is_primary
      FROM public.employees e
     WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids)
  )
  SELECT CASE WHEN EXISTS (SELECT 1 FROM m WHERE is_primary) THEN (SELECT m.id FROM m WHERE m.is_primary ORDER BY m.id LIMIT 1)
              WHEN (SELECT count(*) FROM m) = 1 THEN (SELECT m.id FROM m)
         END
$$;
REVOKE ALL ON FUNCTION public.doc201_caller_employee_id() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_caller_employee_id() TO authenticated, service_role;

-- Only the row-independent "caller bypasses RLS" half remains (the service role, the owner: row_security_active() is false for it); the
-- per-guard rule is inline in the callers. Name kept: doc201_promises.test.sql asserts its privileges.
CREATE OR REPLACE FUNCTION public.doc201_copy_audience_all()
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT NOT (SELECT row_security_active('public.doc201_hard_copy_receipts'::regclass))
$$;
REVOKE ALL ON FUNCTION public.doc201_copy_audience_all() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_copy_audience_all() TO authenticated, service_role;

-- Per-scan-path claim: the delete policies call it, the submission insert trigger holds the same lock (see RENEWAL SCANS above). True only when it
-- gets the path's claim AND, checked AFTER the claim as its own statement (a fresh READ COMMITTED snapshot, not the DELETE's), no submission
-- references the path: a submission committed between the DELETE's snapshot and the claim is seen. DEFINER so the reference check sees every
-- submission, not only the ones the caller may read. VOLATILE + high COST so it runs last in the policy qual, only for a row that already passed
-- every other check. Executable by any session, so it first answers false (no claim, no reference check) unless the caller passes one of the
-- two renewal-scan delete arms for that path: a direct call tells an out-of-scope caller nothing. A NULL scope (no caller employee, a path with
-- no employee folder) is out of scope too (IS NOT TRUE, not NOT). The placeholder below is fail-closed; the DO block replaces it with those
-- arms' own predicate (counted replace, as for the RPCs).
CREATE OR REPLACE FUNCTION public.renewal_scan_claim_free(p_name text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
COST 1000
SET search_path = public, pg_temp
AS $$
BEGIN
  IF (false /* caller delete scope */) IS NOT TRUE THEN
    RETURN false;
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('renewal-scan:' || p_name, 0)) THEN
    RETURN false;
  END IF;
  RETURN NOT EXISTS (SELECT 1 FROM public.doc201_renewal_submissions rs WHERE rs.file_path = p_name);
END $$;
REVOKE ALL ON FUNCTION public.renewal_scan_claim_free(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.renewal_scan_claim_free(text) TO authenticated, service_role;

-- A submission naming a canonical renewal scan commits only while the object exists, under the path's claim (a concurrent delete either finished
-- first, so this refuses, or is refused its claim). Other path shapes (fixtures, imports) pass unchanged.
CREATE OR REPLACE FUNCTION public.doc201_renewal_submission_scan_exists()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, storage, pg_temp
AS $$
BEGIN
  IF NEW.file_path ~ '^renewals/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[^/]+/[^/]+$' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('renewal-scan:' || NEW.file_path, 0));
    IF NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'employee-documents' AND o.name = NEW.file_path) THEN
      RAISE EXCEPTION 'renewal scan object is gone' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.doc201_renewal_submission_scan_exists() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_doc201_renewal_submission_scan_exists ON public.doc201_renewal_submissions;
CREATE TRIGGER trg_doc201_renewal_submission_scan_exists BEFORE INSERT ON public.doc201_renewal_submissions
  FOR EACH ROW EXECUTE FUNCTION public.doc201_renewal_submission_scan_exists();

DO $unit$
DECLARE
  v_problems  text[] := '{}';
  v_pred      text;
  r           record;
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
  -- @G@ = the SQL expression for the guard's employee id
  v_arm_link  text;
  v_arm_cli   text;
  v_scope     text;
  v_guard_obj text;
  v_def       text;
  v_old       text;
  v_new       text;
  v_open_n    bigint;
  v_open_ids  text;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);

  -- PRECONDITION: the admin-only coverage write lockdown of 20270117120400 is in force (a coverage row grants read scope below; applied alone, this file
  -- would leave any linked supervisor able to insert one). Same checks as that file's self-check.
  SELECT with_check INTO v_pred FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_supervisor_coverage' AND policyname = 'dar_cov_write' AND cmd = 'INSERT';
  IF v_pred IS NULL OR v_pred ~ 'detachment_supervisors' OR v_pred !~ 'is_admin_tier\(\)' OR v_pred !~ 'master_sheet_can_edit' THEN
    RAISE EXCEPTION 'doc register read scope (#2697): migration 20270117120400 (admin-only coverage writes) must be applied first' USING ERRCODE = '55006';
  END IF;
  SELECT qual INTO v_pred FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_supervisor_coverage' AND policyname = 'dar_cov_update' AND cmd = 'UPDATE';
  IF v_pred IS NULL OR v_pred ~ 'detachment_supervisors' OR v_pred !~ 'is_admin_tier\(\)' OR v_pred !~ 'master_sheet_can_edit' THEN
    RAISE EXCEPTION 'doc register read scope (#2697): migration 20270117120400 (admin-only coverage writes) must be applied first' USING ERRCODE = '55006';
  END IF;
  -- permissive policies OR together: no other permissive INSERT/UPDATE/ALL policy may exist beside the two checked above
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_supervisor_coverage' AND permissive = 'PERMISSIVE'
               AND cmd IN ('INSERT', 'UPDATE', 'ALL') AND policyname NOT IN ('dar_cov_write', 'dar_cov_update')) THEN
    RAISE EXCEPTION 'doc register read scope (#2697): migration 20270117120400 (admin-only coverage writes) must be applied first' USING ERRCODE = '55006';
  END IF;

  v_arm_link := '(' || v_roles_ok || ' AND ' || v_standing
             || ' AND EXISTS (SELECT 1 FROM public.employees tg WHERE tg.id = @G@ AND tg.detachment_id IN (' || v_links || ')))';
  v_arm_cli  := '(' || v_roles_ok || ' AND ' || v_standing
             || ' AND EXISTS (SELECT 1 FROM public.employees tg WHERE tg.id = @G@ AND tg.detachment_id IN ('
             || 'SELECT d.id FROM public.detachments d WHERE d.client_id IN (' || v_clients || '))))';
  v_scope    := '(((SELECT public.is_active_user()) AND ((SELECT public.is_admin_tier()) OR ' || v_arm_link || ' OR ' || v_arm_cli || '))'
             || ' OR @G@ = ' || v_me || ')';

  -- the register and its employee-keyed siblings: same predicate, table and policy names kept
  FOR r IN SELECT * FROM (VALUES
      ('employee_document_records',  'edr_read',                         'employee_id'),
      ('doc201_scan_history',        'doc201_scan_history_read',         'employee_id'),
      ('doc201_hard_copy_receipts',  'doc201_hard_copy_receipts_read',   'employee_id'),
      ('doc201_license_changes',     'doc201_license_changes_read',      'employee_id'),
      ('doc201_license_scan_proofs', 'doc201_license_scan_proofs_read',  'employee_id'),
      ('doc201_license_versions',    'doc201_license_versions_read',     'employee_id'),
      ('doc201_renewal_submissions', 'doc201_renewal_submissions_read',  'employee_id'),
      ('employee_document_events',   'employee_document_events_read',    'employee_id')
    ) AS t(tbl, pol, col)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', r.pol, r.tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I AS PERMISSIVE FOR SELECT TO authenticated USING (%s)',
                   r.pol, r.tbl, replace(v_scope, '@G@', format('%I.%I', r.tbl, r.col)));
  END LOOP;

  -- the audit trail: letter rows (before or after) stay admin tier only; every other row follows the rule
  DROP POLICY IF EXISTS edr_audit_read ON public.employee_document_records_audit;
  EXECUTE 'CREATE POLICY edr_audit_read ON public.employee_document_records_audit AS PERMISSIVE FOR SELECT TO authenticated USING ('
    || '((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()))'
    || ' OR (NOT EXISTS (SELECT 1 FROM public.document_types dt WHERE dt.key = ''resignation_letter'' AND dt.id::text IN '
    || '(employee_document_records_audit.new_row->>''document_type_id'', employee_document_records_audit.old_row->>''document_type_id''))'
    || ' AND ' || replace(v_scope, '@G@', 'employee_document_records_audit.employee_id') || '))';

  -- the scans: the guard behind the object name, and only for the two canonical shapes (a name that is neither maps to no guard)
  --   <employee id>/<document type id>/<file>          exactly two folders: [1] = employee, [2] = document type id (lowercase uuid, as dt.id::text)
  --   renewals/<employee id>/<doc key>/<file>          exactly three folders: [2] = employee, [3] = document folder
  v_guard_obj := $f$(CASE WHEN (storage.foldername(name))[1] = 'renewals'
        THEN (CASE WHEN array_length(storage.foldername(name), 1) = 3
                    AND (storage.foldername(name))[2] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   THEN (storage.foldername(name))[2]::uuid END)
        ELSE (CASE WHEN array_length(storage.foldername(name), 1) = 2
                    AND (storage.foldername(name))[2] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                    AND (storage.foldername(name))[1] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   THEN (storage.foldername(name))[1]::uuid END)
        END)$f$;

  -- admin tier everywhere; a supervisor / SA in scope reads everything but the letter; no guard-self arm
  DROP POLICY IF EXISTS "employee_documents_obj_select" ON storage."objects";
  EXECUTE 'CREATE POLICY "employee_documents_obj_select" ON storage."objects" AS PERMISSIVE FOR SELECT TO authenticated USING ('
    || '(bucket_id = ''employee-documents''::text) AND (SELECT public.is_active_user()) AND ((SELECT public.is_admin_tier())'
    || ' OR (NOT EXISTS (SELECT 1 FROM public.document_types dt WHERE dt.key = ''resignation_letter'' AND dt.id::text = (storage.foldername(name))[2])'
    || ' AND (' || replace(v_arm_link, '@G@', v_guard_obj) || ' OR ' || replace(v_arm_cli, '@G@', v_guard_obj) || '))))';

  -- renewal-scan delete: a supervisor deletes only scans of guards of a detachment they are linked to / cover, independently of the
  -- (wider, client-wide) SELECT scope above. The admin tier deletes through employee_documents_obj_delete.
  DROP POLICY IF EXISTS "employee_documents_renewals_delete" ON storage."objects";
  EXECUTE 'CREATE POLICY "employee_documents_renewals_delete" ON storage."objects" AS PERMISSIVE FOR DELETE TO authenticated USING ('
    || '(bucket_id = ''employee-documents''::text) AND (name ~~ ''renewals/%''::text) AND (SELECT public.is_active_user())'
    || ' AND (EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY[''supervisor'']::text[]))'
    || ' AND ' || replace(v_arm_link, '@G@', v_guard_obj)
    || ' AND public.renewal_scan_claim_free(name))';

  -- the guard-side delete of a just-uploaded renewal scan (RenewalSubmitDialog cleanup): the folder employee must be THE caller employee, not any
  -- employee the login is merely an alias of (permissive DELETE policies are OR'd with the one above)
  DROP POLICY IF EXISTS "employee_documents_renewals_self_delete" ON storage."objects";
  EXECUTE 'CREATE POLICY "employee_documents_renewals_self_delete" ON storage."objects" AS PERMISSIVE FOR DELETE TO authenticated USING ('
    || '(bucket_id = ''employee-documents''::text) AND (name ~~ ''renewals/%''::text)'
    || ' AND (storage.foldername(name))[2] = (SELECT public.doc201_caller_employee_id())::text'
    || ' AND public.renewal_scan_claim_free(name))';

  -- the claim function's own scope: the self-delete arm OR the supervisor delete arm above, on its p_name argument
  v_def := pg_get_functiondef('public.renewal_scan_claim_free(text)'::regprocedure);
  v_old := 'false /* caller delete scope */';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'doc register read scope: renewal_scan_claim_free scope anchor not found once';
  END IF;
  v_new := $f$p_name ~~ 'renewals/%' AND ((storage.foldername(p_name))[2] = (SELECT public.doc201_caller_employee_id())::text$f$
        || $f$ OR ((SELECT public.is_active_user()) AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['supervisor']::text[])$f$
        || ' AND ' || replace(v_arm_link, '@G@', replace(v_guard_obj, 'foldername(name)', 'foldername(p_name)')) || '))';
  EXECUTE replace(v_def, v_old, v_new);

  -- then the one-time guard, AFTER the admin-only write rule is in place (20270117120400, committed first) and with every coverage writer shut out
  -- until commit: an open row is refused here; a row an admin writes meanwhile waits for the lock and is counted on the retry. The count is of unrevoked rows still in force or coming, or with a bound that is not a plain finite AD date (the deployed old app string-compares those as active).
  LOCK TABLE public.dar_supervisor_coverage IN SHARE ROW EXCLUSIVE MODE;
  SELECT count(*), string_agg(c.id::text, ', ' ORDER BY c.id) INTO v_open_n, v_open_ids FROM public.dar_supervisor_coverage c
   WHERE c.revoked_at IS NULL AND (c.covering_until >= (now() AT TIME ZONE 'Asia/Manila')::date
          OR NOT isfinite(c.covering_from) OR NOT isfinite(c.covering_until) OR c.covering_from < DATE '0001-01-01' OR c.covering_until < DATE '0001-01-01');
  IF v_open_n > 0 THEN
    RAISE EXCEPTION 'doc register read scope (#2697): % open DAR coverage row(s) were granted under the old write rule; an admin revokes them (and re-grants the genuine ones after this migration) before it is applied', v_open_n
      USING ERRCODE = '55006', HINT = v_open_ids;
  END IF;

  -- LESC + pending lanes of the copy status: the guard-scope rule instead of "every active supervisor"
  v_def := pg_get_functiondef('public.doc201_copy_rows(date, uuid, uuid[], boolean)'::regprocedure);
  v_old := 'AND ((SELECT public.doc201_copy_audience_all()) OR e.user_id = (SELECT auth.uid()) OR e.linked_user_ids @> ARRAY[(SELECT auth.uid())])';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 2 THEN
    RAISE EXCEPTION 'doc register read scope: doc201_copy_rows audience anchor not found twice';
  END IF;
  EXECUTE replace(v_def, v_old, 'AND ((SELECT public.doc201_copy_audience_all()) OR ' || replace(v_scope, '@G@', 'e.id') || ')');

  -- expiry report: a guard outside the caller's scope is not counted as overdue on the strength of a pending marker the caller cannot see
  v_def := pg_get_functiondef('public.doc201_expired_by_detachment(date)'::regprocedure);
  v_old := E'      AND NOT EXISTS (\n        SELECT 1 FROM public.employee_document_records pr';
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'doc register read scope: doc201_expired_by_detachment LESC anchor not found once';
  END IF;
  v_new := E'      AND (NOT (SELECT row_security_active(''public.employee_document_records''::regclass)) OR ' || replace(v_scope, '@G@', 'e.id') || E')\n' || v_old;
  EXECUTE replace(v_def, v_old, v_new);

  -- Postconditions (problems accumulate, raise once): each policy is the one SELECT policy, on the active gate, with no open `true`.
  FOR r IN SELECT w.tbl, w.pol FROM (VALUES
      ('employee_document_records', 'edr_read'), ('employee_document_records_audit', 'edr_audit_read'),
      ('doc201_scan_history', 'doc201_scan_history_read'), ('doc201_hard_copy_receipts', 'doc201_hard_copy_receipts_read'),
      ('doc201_license_changes', 'doc201_license_changes_read'), ('doc201_license_scan_proofs', 'doc201_license_scan_proofs_read'),
      ('doc201_license_versions', 'doc201_license_versions_read'), ('doc201_renewal_submissions', 'doc201_renewal_submissions_read'),
      ('employee_document_events', 'employee_document_events_read')) AS w(tbl, pol)
  LOOP
    SELECT qual INTO v_pred FROM pg_policies WHERE schemaname = 'public' AND tablename = r.tbl AND policyname = r.pol AND cmd = 'SELECT';
    IF v_pred IS NULL THEN v_problems := v_problems || format('missing %s.%s', r.tbl, r.pol);
    ELSIF v_pred !~ 'is_active_user\(\)' OR v_pred !~ 'is_admin_tier\(\)' OR v_pred !~ 'detachment_supervisors' OR v_pred !~ 'dar_supervisor_coverage'
       OR v_pred !~ 'sa_client_heads' OR v_pred !~ 'doc201_caller_employee_id' THEN
      v_problems := v_problems || format('rule missing in %s.%s', r.tbl, r.pol);
    END IF;
  END LOOP;
  SELECT qual INTO v_pred FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'employee_documents_obj_select' AND cmd = 'SELECT';
  IF v_pred IS NULL OR v_pred !~ 'detachment_supervisors' OR v_pred !~ 'dar_supervisor_coverage' OR v_pred !~ 'sa_client_heads' OR v_pred !~ 'doc201_caller_employee_id'
     OR v_pred !~ 'is_admin_tier\(\)' OR v_pred !~ 'is_active_user\(\)' THEN
    v_problems := v_problems || 'storage employee_documents_obj_select'::text;
  END IF;
  SELECT qual INTO v_pred FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'employee_documents_renewals_delete' AND cmd = 'DELETE';
  IF v_pred IS NULL OR v_pred !~ 'detachment_supervisors' OR v_pred !~ 'doc201_caller_employee_id' OR v_pred ~ 'sa_client_heads' OR v_pred !~ 'is_active_user\(\)'
     OR v_pred !~ 'renewal_scan_claim_free' THEN
    v_problems := v_problems || 'storage employee_documents_renewals_delete'::text;
  END IF;
  SELECT qual INTO v_pred FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'employee_documents_renewals_self_delete' AND cmd = 'DELETE';
  IF v_pred IS NULL OR v_pred !~ 'doc201_caller_employee_id' OR v_pred !~ 'renewal_scan_claim_free' THEN v_problems := v_problems || 'storage employee_documents_renewals_self_delete'::text; END IF;
  IF (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('employee_document_records', 'employee_document_records_audit', 'doc201_scan_history',
        'doc201_hard_copy_receipts', 'doc201_license_changes', 'doc201_license_scan_proofs', 'doc201_license_versions', 'doc201_renewal_submissions', 'employee_document_events')
        AND cmd = 'SELECT') <> 9 THEN
    v_problems := v_problems || 'exactly one SELECT policy on each of the nine tables'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.doc201_copy_rows(date, uuid, uuid[], boolean)'::regprocedure AND prosrc ~ 'doc201_caller_employee_id') THEN
    v_problems := v_problems || 'doc201_copy_rows scope'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.doc201_expired_by_detachment(date)'::regprocedure AND prosrc ~ 'doc201_caller_employee_id') THEN
    v_problems := v_problems || 'doc201_expired_by_detachment scope'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.renewal_scan_claim_free(text)'::regprocedure AND prosrc ~ 'doc201_caller_employee_id'
                   AND prosrc ~ 'detachment_supervisors' AND prosrc !~ 'caller delete scope' AND prosrc ~ '\) IS NOT TRUE THEN') THEN
    v_problems := v_problems || 'renewal_scan_claim_free scope'::text;
  END IF;
  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'doc register read scope: %', array_to_string(v_problems, '; ');
  END IF;
END $unit$;
