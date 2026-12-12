-- 20270115100300_gm_one_open_rbtd_per_guard.sql
-- pipeline: apply-after-deploy
--
-- One open back-to-duty request per guard, enforced by the database (#2609 PR 3a; spec 2026-11-29 §9.3-9.5).
--
-- WHY. The app checks "does this guard already have an open back-to-duty request?" and only then inserts a new one. Two filers at the same
-- moment can both pass that check, and a supervisor cannot see a request Deployment filed, so the check also misses it. This index makes the
-- table itself refuse the second open request. "Open" = pending / needs_review (a possible duplicate waiting for review) / flagged /
-- approved_back_to_duty. It mirrors OPEN_RBTD_STATUSES in lib/movements/links.ts: change both together (a unit test pins them to each other).
--
-- WHAT CHANGES. Only this index. The app code that words the refusal is already serving when this applies (apply-after-deploy); until it does
-- the code's own pre-check is the guard. Writes that can now fail with 23505 naming the index: filing a request, the generic editor retyping a
-- record into a request, and the Assignment Order cancel that walks a closed request back to approved_back_to_duty (the app skips that
-- walk-back when another request is open).
--
-- LOCKING. A plain CREATE UNIQUE INDEX (not CONCURRENTLY: it runs inside a transaction) takes SHARE on the table; the table is small
-- (a few thousand rows), so it builds in milliseconds. lock_timeout 5s gives up rather than queue behind a long writer (55P03: retry later).
-- The SHARE lock is taken BEFORE the pre-flight so no duplicate can slip in between the count and the build.
--
-- PRE-FLIGHT. A guard with 2+ open requests would fail the build. Live count on 2026-12-01 (read-only): 0 open requests at all. If it is not
-- zero when this applies the migration raises with the number and changes nothing; resolve those requests first, then retry.
-- Effect afterwards: the closing checks in the DO block assert the index (table, one key column guard_id, unique, valid, the exact definition). Verify the
-- same on production: pg_get_indexdef('public.gmr_one_open_rbtd_per_guard'::regclass), indisunique, indisvalid.
-- BACKOUT: DROP INDEX public.gmr_one_open_rbtd_per_guard; (the app falls back to its pre-check).
-- replay-ok: the pre-flight raises only when a guard already has 2+ open back-to-duty requests; a replay from zero has none.
-- ONE DO block = one transaction on every apply path: the Supabase CLI replay adds no BEGIN / COMMIT around a migration file, so a top-level
-- LOCK TABLE would fail there (25P01) and a top-level SET LOCAL would not last. Index, comment and postcondition share the block, so a failed
-- postcondition rolls the index back too.
DO $mig$
DECLARE
  v_guards int;
  problems text[] := ARRAY[]::text[];
  v_idx    record;
  v_def    text;
  c_def    constant text := 'CREATE UNIQUE INDEX gmr_one_open_rbtd_per_guard ON public.guard_movement_reports USING btree (guard_id) WHERE ((movement_type = ''request_back_to_duty''::text) AND (review_status = ANY (ARRAY[''pending''::text, ''needs_review''::text, ''flagged''::text, ''approved_back_to_duty''::text])))';
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  LOCK TABLE public.guard_movement_reports IN SHARE MODE;

  SELECT count(*) INTO v_guards FROM (
    SELECT r.guard_id FROM public.guard_movement_reports r
     WHERE r.movement_type = 'request_back_to_duty'
       AND r.review_status IN ('pending', 'needs_review', 'flagged', 'approved_back_to_duty')
     GROUP BY r.guard_id HAVING count(*) > 1
  ) d;
  IF v_guards > 0 THEN
    RAISE EXCEPTION 'one open back-to-duty request per guard: % guard(s) already have 2 or more open requests; resolve them first, nothing changed', v_guards;
  END IF;

  CREATE UNIQUE INDEX IF NOT EXISTS gmr_one_open_rbtd_per_guard
    ON public.guard_movement_reports (guard_id)
    WHERE movement_type = 'request_back_to_duty'
      AND review_status IN ('pending', 'needs_review', 'flagged', 'approved_back_to_duty');

  COMMENT ON INDEX public.gmr_one_open_rbtd_per_guard IS
    'One open back-to-duty request per guard (#2609 PR 3a). The WHERE list is the app''s OPEN_RBTD_STATUSES (lib/movements/links.ts): change both together.';

  SELECT i.indrelid::regclass::text AS tbl, i.indnatts, i.indisunique, i.indisvalid,
         (SELECT a.attname FROM pg_attribute a WHERE a.attrelid = i.indrelid AND a.attnum = i.indkey[0]) AS key1
    INTO v_idx
    FROM pg_index i
   WHERE i.indexrelid = to_regclass('public.gmr_one_open_rbtd_per_guard');
  IF NOT FOUND THEN
    problems := problems || format('index gmr_one_open_rbtd_per_guard is missing');
  ELSE
    IF v_idx.tbl IS DISTINCT FROM 'guard_movement_reports' AND v_idx.tbl IS DISTINCT FROM 'public.guard_movement_reports' THEN
      problems := problems || format('index is on %s, not public.guard_movement_reports', v_idx.tbl);
    END IF;
    IF v_idx.indnatts IS DISTINCT FROM 1 OR v_idx.key1 IS DISTINCT FROM 'guard_id' THEN
      problems := problems || format('index key is %s column(s) starting with %s, expected exactly guard_id', v_idx.indnatts, v_idx.key1);
    END IF;
    IF NOT v_idx.indisunique THEN problems := problems || format('index is not unique'); END IF;
    IF NOT v_idx.indisvalid THEN problems := problems || format('index is not valid'); END IF;
    v_def := pg_get_indexdef(to_regclass('public.gmr_one_open_rbtd_per_guard'));
    IF v_def IS DISTINCT FROM c_def THEN
      problems := problems || format('index definition is %s, expected %s', v_def, c_def);
    END IF;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'one open back-to-duty request per guard: % postcondition(s) failed:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END $mig$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- WHO MAY FILE A BACK-TO-DUTY REQUEST FOR A GUARD (R1-B1). The table's only INSERT policy, "gmv: insert own", checks just is_active_user()
-- and submitted_by = auth.uid(), so any active account could insert a request_back_to_duty row for ANY guard through the table API. With the
-- unique index above that both leaks "this guard has an open request" (23505 vs success) and lets a bogus filing take the guard's only slot,
-- blocking Deployment. The app's gate (lib/movements/submit.ts, isGuardOnRoster) already refuses it; this puts the same rule at the write
-- boundary, for back-to-duty ONLY (other movement types are tracked in #2863 / #2838).
-- A RESTRICTIVE policy is ANDed with "gmv: insert own": it only narrows. Allowed: any other movement type (unchanged), the admin tier (the
-- Deployment form / admin RPC path), or a supervisor of the guard's CURRENT detachment or of the HOME detachment of the guard's open loan
-- (the roster's two row sources, the same two legs as lib/guard-requests/guard-scope.ts isGuardOnRoster, no pool leg).
-- The helper is SECURITY DEFINER because the caller's own RLS would hide what it needs: a home supervisor cannot read the employees row of a
-- guard now at the borrowing site, nor a loan filed from another of the pool's detachments ("gmv: read scoped" is by the row's detachment).
-- It answers one yes/no for the caller (auth.uid()) about one guard; it reads nothing back to the caller.
-- WHOSE ROSTER (R2-B2). The portal resolves a login to ONE employee (pickPrimaryOrLoneAlias, lib/employees/employee-for-user.ts: the row whose
-- user_id is the login wins; else exactly one row holding it in linked_user_ids; two or more alias rows = none). Both roster legs use that one
-- employee. Several PRIMARY rows is ambiguous too (R3-B2): the portal's pick there is unordered, so the database never guesses: no employee, deny.
-- ADMIN LEG (R2-B3). submitMovement runs requireSectionEdit('deployment') for an admin filer (the only key a back-to-duty filing uses: the
-- other gatedBy key, 'manhour', is for on_duty_borrowed relief coverage). can_edit_deployment_section() mirrors canEditSection(access,
-- 'deployment') (lib/admin-rbac/access.ts): an active super admin / department manager always; any other admin needs one admin classification
-- with no 'all' or 'write' restriction on the section (an unclassified admin cannot write). An admin-tier caller is judged by that rule ONLY,
-- never by the supervisor leg, as requireSectionEdit judges every admin.
-- BACKOUT: DROP POLICY "gmv: rbtd insert on roster" ON public.guard_movement_reports; DROP FUNCTION public.can_file_rbtd_for_guard(uuid); DROP FUNCTION public.can_edit_deployment_section();
CREATE OR REPLACE FUNCTION public.can_edit_deployment_section()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
       AND (
         p.roles && ARRAY['super_admin', 'department_manager']::text[]
         OR EXISTS (
           SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
            WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                               WHERE r.classification = cls.c AND r.section_key = 'deployment' AND r.restricted_action IN ('all', 'write'))
         )
       )
  )
$fn$;
COMMENT ON FUNCTION public.can_edit_deployment_section() IS
  'Mirror of canEditSection(access, ''deployment'') for the caller (auth.uid()): active super_admin / department_manager, else a classification with no all/write restriction on deployment. Used by "gmv: rbtd insert on roster" (#2609 PR 3a R2-B3).';
REVOKE ALL ON FUNCTION public.can_edit_deployment_section() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_edit_deployment_section() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.can_file_rbtd_for_guard(p_guard_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $fn$
  WITH m AS (
    SELECT e.id, (e.user_id = (SELECT auth.uid())) AS is_primary
      FROM public.employees e
     WHERE (SELECT auth.uid()) IS NOT NULL AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
  ), me AS (
    SELECT CASE
      WHEN (SELECT count(*) FROM m WHERE is_primary) = 1 THEN (SELECT id FROM m WHERE is_primary)
      WHEN (SELECT count(*) FROM m WHERE is_primary) = 0 AND (SELECT count(*) FROM m) = 1 THEN (SELECT id FROM m)
    END AS id
  )
  SELECT coalesce((
    (SELECT public.is_active_user())
    AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) @> ARRAY['supervisor'::text]
    AND EXISTS (
      SELECT 1
        FROM public.employees g
       WHERE g.id = p_guard_id
         AND (
           g.detachment_id IN (
             SELECT ds.detachment_id
               FROM public.detachment_supervisors ds
              WHERE ds.employee_id = (SELECT id FROM me))
           OR EXISTS (
             SELECT 1
               FROM public.guard_movement_reports l
              WHERE l.guard_id = g.id
                AND l.movement_type = 'on_duty_borrowed'
                AND l.review_status = 'borrowed'
                AND l.returned_at IS NULL
                AND l.prior_detachment_id IN (
                  SELECT ds.detachment_id
                    FROM public.detachment_supervisors ds
                   WHERE ds.employee_id = (SELECT id FROM me)))
         )
    )
  ), false)
$fn$;
COMMENT ON FUNCTION public.can_file_rbtd_for_guard(uuid) IS
  'May the caller (auth.uid()) file a back-to-duty request for this guard as a supervisor: the guard''s current detachment, or the home of the guard''s open loan, is one the caller supervises. Used by "gmv: rbtd insert on roster" (#2609 PR 3a).';
REVOKE ALL ON FUNCTION public.can_file_rbtd_for_guard(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_file_rbtd_for_guard(uuid) TO authenticated, service_role;

DO $pol$
DECLARE
  v_pol record;
BEGIN
  DROP POLICY IF EXISTS "gmv: rbtd insert on roster" ON public.guard_movement_reports;
  CREATE POLICY "gmv: rbtd insert on roster" ON public.guard_movement_reports
    AS RESTRICTIVE FOR INSERT TO authenticated
    WITH CHECK (
      movement_type <> 'request_back_to_duty'
      OR (
        (SELECT public.is_active_user())
        AND (
          CASE WHEN (SELECT public.is_admin_tier())
               THEN (SELECT public.can_edit_deployment_section())
               ELSE (SELECT public.can_file_rbtd_for_guard(guard_id))
          END)
      )
    );

  SELECT p.polpermissive, p.polcmd, (SELECT array_agg(r.rolname::text) FROM pg_roles r WHERE r.oid = ANY (p.polroles)) AS roles
    INTO v_pol
    FROM pg_policy p
   WHERE p.polrelid = 'public.guard_movement_reports'::regclass AND p.polname = 'gmv: rbtd insert on roster';
  IF NOT FOUND OR v_pol.polpermissive OR v_pol.polcmd <> 'a' OR v_pol.roles IS DISTINCT FROM ARRAY['authenticated']::text[] THEN
    RAISE EXCEPTION 'one open back-to-duty request per guard: policy "gmv: rbtd insert on roster" is not a restrictive INSERT policy for authenticated';
  END IF;
  IF has_function_privilege('anon', 'public.can_file_rbtd_for_guard(uuid)', 'EXECUTE')
     OR has_function_privilege('public', 'public.can_file_rbtd_for_guard(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.can_file_rbtd_for_guard(uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.can_edit_deployment_section()', 'EXECUTE')
     OR has_function_privilege('public', 'public.can_edit_deployment_section()', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.can_edit_deployment_section()', 'EXECUTE') THEN
    RAISE EXCEPTION 'one open back-to-duty request per guard: can_file_rbtd_for_guard / can_edit_deployment_section grants are wrong (authenticated only)';
  END IF;
END $pol$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- BORN STATE OF A SESSION INSERT (R2-B1, R2-B4). "gmv: insert own" puts no condition on review_status, so any active account could insert a row
-- already reviewed: an on_duty_borrowed born 'borrowed' with prior_detachment_id = its own detachment (a forged open loan, which would satisfy
-- the loan leg of can_file_rbtd_for_guard above and the app's openLoanHomes read), or a request_back_to_duty born 'approved_back_to_duty'
-- (which the Assignment Order path consumes without Deployment's approval). "gmv: admin update" cannot guard a status supplied on INSERT.
-- A session role (authenticated / anon) that is not an active admin-tier user must file in an initial state: 'pending' (the column default)
-- or 'needs_review' (what lib/movements/submit.ts sets for a duplicate or a licence hold). Every movement type: a born-reviewed row from a
-- non-admin is never legitimate. Same current_user pattern as guard_movement_reports_guard_ao_control_no: service_role, migrations / repairs
-- and every SECURITY DEFINER function (materialize_one_request, apply_awol_unverified, ...) pass; gm_file_movement and
-- bulk_apply_guard_movement are INVOKER and reach here as 'authenticated' with an admin-tier caller (both are admin-only: requireAdmin in every
-- app caller, is_admin_tier() inside gm_file_movement), so they pass the admin test.
-- BACKOUT: DROP TRIGGER trg_guard_movement_reports_guard_state ON public.guard_movement_reports; DROP FUNCTION public.guard_movement_reports_born_state_gate();
CREATE OR REPLACE FUNCTION public.guard_movement_reports_born_state_gate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  IF COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RETURN NEW;
  END IF;
  IF NEW.review_status IS DISTINCT FROM 'pending' AND NEW.review_status IS DISTINCT FROM 'needs_review' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'a movement report must be filed as pending or needs_review';
  END IF;
  -- R3-B3: a pending row marked applied would take an applied_seq after the guard's real movement and block Deployment's revert of it.
  IF NEW.applied_to_status IS TRUE THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'a movement report cannot be filed as already applied';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.guard_movement_reports_born_state_gate() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_movement_reports_born_state_gate() TO service_role;
COMMENT ON FUNCTION public.guard_movement_reports_born_state_gate() IS 'BEFORE INSERT guard (#2609 PR 3a R2-B1/B4, R3-B3): a session role that is not an active admin-tier user may only insert a movement report as pending or needs_review and not already applied, else 42501. SECURITY INVOKER; service_role, definer functions and repairs pass.';
DO $trg$
BEGIN
  DROP TRIGGER IF EXISTS trg_guard_movement_reports_guard_state ON public.guard_movement_reports;
  CREATE TRIGGER trg_guard_movement_reports_guard_state
    BEFORE INSERT ON public.guard_movement_reports
    FOR EACH ROW EXECUTE FUNCTION public.guard_movement_reports_born_state_gate();
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.guard_movement_reports'::regclass AND tgname = 'trg_guard_movement_reports_guard_state' AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'one open back-to-duty request per guard: trigger trg_guard_movement_reports_guard_state is missing';
  END IF;
END $trg$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- WHO MAY CHANGE A BACK-TO-DUTY ROW (R3-B1). "gmv: admin update" lets ANY admin-tier user update ANY row, so an admin whose classification is
-- read-only on Deployment could retype an ordinary pending row INTO request_back_to_duty, or edit an open one (move guard_id, re-status),
-- without the Deployment edit right that filing needs (the INSERT policy above). This RESTRICTIVE UPDATE policy narrows it: when the OLD row
-- (USING) or the NEW row (WITH CHECK, so retyping into a request is covered) is a back-to-duty request, an admin-tier caller needs
-- can_edit_deployment_section(). Non-admins have no UPDATE policy at all (unaffected); service_role and DEFINER functions bypass RLS.
-- Every user-client UPDATE path to such a row is a Deployment action gated by requireSectionEdit / requireAdminSectionEdit('deployment')
-- (guard-movement actions.ts, submitMovement), so no legitimate admin path loses access.
-- BACKOUT: DROP POLICY "gmv: rbtd update needs deployment edit" ON public.guard_movement_reports;
DO $upd$
DECLARE
  v_pol record;
BEGIN
  DROP POLICY IF EXISTS "gmv: rbtd update needs deployment edit" ON public.guard_movement_reports;
  CREATE POLICY "gmv: rbtd update needs deployment edit" ON public.guard_movement_reports
    AS RESTRICTIVE FOR UPDATE TO authenticated
    USING (
      movement_type <> 'request_back_to_duty'
      OR NOT (SELECT public.is_admin_tier())
      OR (SELECT public.can_edit_deployment_section()))
    WITH CHECK (
      movement_type <> 'request_back_to_duty'
      OR NOT (SELECT public.is_admin_tier())
      OR (SELECT public.can_edit_deployment_section()));

  SELECT p.polpermissive, p.polcmd, (SELECT array_agg(r.rolname::text) FROM pg_roles r WHERE r.oid = ANY (p.polroles)) AS roles
    INTO v_pol
    FROM pg_policy p
   WHERE p.polrelid = 'public.guard_movement_reports'::regclass AND p.polname = 'gmv: rbtd update needs deployment edit';
  IF NOT FOUND OR v_pol.polpermissive OR v_pol.polcmd <> 'w' OR v_pol.roles IS DISTINCT FROM ARRAY['authenticated']::text[] THEN
    RAISE EXCEPTION 'one open back-to-duty request per guard: policy "gmv: rbtd update needs deployment edit" is not a restrictive UPDATE policy for authenticated';
  END IF;
END $upd$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- WHO MAY DELETE A BACK-TO-DUTY ROW (R4-B1). "gmv: admin delete" admits any active admin-tier caller, so an admin read-only on Deployment could
-- delete a pending back-to-duty request: the submission and the row that holds the guard's open-request slot. Same check as the UPDATE policy
-- above (an admin-tier caller needs can_edit_deployment_section() on a back-to-duty row). Other movement types and other roles are unchanged.
-- BACKOUT: DROP POLICY "gmv: rbtd delete needs deployment edit" ON public.guard_movement_reports;
DO $del$
DECLARE
  v_pol record;
BEGIN
  DROP POLICY IF EXISTS "gmv: rbtd delete needs deployment edit" ON public.guard_movement_reports;
  CREATE POLICY "gmv: rbtd delete needs deployment edit" ON public.guard_movement_reports
    AS RESTRICTIVE FOR DELETE TO authenticated
    USING (
      movement_type <> 'request_back_to_duty'
      OR NOT (SELECT public.is_admin_tier())
      OR (SELECT public.can_edit_deployment_section()));

  SELECT p.polpermissive, p.polcmd, (SELECT array_agg(r.rolname::text) FROM pg_roles r WHERE r.oid = ANY (p.polroles)) AS roles
    INTO v_pol
    FROM pg_policy p
   WHERE p.polrelid = 'public.guard_movement_reports'::regclass AND p.polname = 'gmv: rbtd delete needs deployment edit';
  IF NOT FOUND OR v_pol.polpermissive OR v_pol.polcmd <> 'd' OR v_pol.roles IS DISTINCT FROM ARRAY['authenticated']::text[] THEN
    RAISE EXCEPTION 'one open back-to-duty request per guard: policy "gmv: rbtd delete needs deployment edit" is not a restrictive DELETE policy for authenticated';
  END IF;
END $del$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- gm_commit_transition (R4-B2): the body of 20261227100100_licence_posting_wired_paths.sql verbatim plus ONE pre-check before step 0 (see the
-- R4-B2 comment inside). CREATE OR REPLACE with the same signature, SET clauses and SECURITY INVOKER keeps the existing grants; they are restated below.
-- BACKOUT: re-apply the definition from 20261227100100_licence_posting_wired_paths.sql.
CREATE OR REPLACE FUNCTION public.gm_commit_transition(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_allowed_employee constant text[] := ARRAY['id', 'status', 'detachment_id', 'expected_status', 'expected_detachment_id',
                                         'unassign_if_store_closed', 'licence_override_reason'];
  v_allowed_audit constant text[] := ARRAY['from_status', 'to_status', 'actor_id', 'actor_role', 'reason'];
  v_id      uuid;
  v_from    text;
  v_emp     jsonb;
  v_linked  jsonb;
  v_audit   jsonb;
  v_laudit  jsonb;
  v_lid     uuid;
  v_chk     record;
  v_key     text;
  v_rows    integer;
  v_cur_status text;
  v_cur_det    uuid;
  v_link_result text := NULL;
  v_to         text;
  v_unassign   boolean := false;
  v_conf       jsonb;
  v_unassigned uuid := NULL;      -- the closed store the guard was unassigned from (flag honored)
  v_reverting  boolean := false;
  v_lreason    text;
  v_lstate     text;
  v_ldate      date;
  v_lres       text;
  v_lover      boolean := false;
  v_fstatus    text;
  v_fdet       uuid;
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'gm_commit_transition: payload must be a JSON object' USING ERRCODE = '22023';
  END IF;

  v_id     := (p->>'id')::uuid;
  v_from   := p->>'from';
  v_emp    := CASE WHEN jsonb_typeof(p->'employee') = 'object' THEN p->'employee' END;
  v_linked := CASE WHEN jsonb_typeof(p->'linked') = 'object' THEN p->'linked' END;
  v_audit  := p->'audit';
  v_laudit := v_linked->'audit';
  v_lid    := (v_linked->>'id')::uuid;

  IF v_id IS NULL OR v_from IS NULL OR jsonb_typeof(p->'update') IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_audit) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'gm_commit_transition: id, from, update and audit are required' USING ERRCODE = '22023';
  END IF;
  IF v_emp IS NOT NULL AND (v_emp->>'id') IS NULL THEN
    RAISE EXCEPTION 'gm_commit_transition: employee.id is required' USING ERRCODE = '22023';
  END IF;
  IF v_linked IS NOT NULL THEN
    IF v_lid IS NULL OR jsonb_typeof(v_linked->'update') IS DISTINCT FROM 'object'
       OR jsonb_typeof(v_laudit) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'gm_commit_transition: linked needs id, update and audit' USING ERRCODE = '22023';
    END IF;
    IF v_lid = v_id THEN
      RAISE EXCEPTION 'gm_commit_transition: linked movement cannot be the movement itself' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- Employee / audit key allowlists (the movement `update` allowlist lives in gm_apply_update), checked before any write.
  FOR v_chk IN
    SELECT * FROM (VALUES
      ('employee key', v_emp,    v_allowed_employee),
      ('audit key',    v_audit,  v_allowed_audit),
      ('audit key',    v_laudit, v_allowed_audit)
    ) AS t(what, obj, allowed) WHERE obj IS NOT NULL
  LOOP
    SELECT k INTO v_key FROM jsonb_object_keys(v_chk.obj) AS k WHERE k <> ALL (v_chk.allowed) LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'gm_commit_transition: % "%" is not allowed', v_chk.what, v_key USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- ---- R4-B2: a linked back-to-duty walk-back the caller may not write must fail the WHOLE call, before the parent is written --------
  -- "gmv: rbtd update needs deployment edit" filters a back-to-duty row out of an admin-tier caller's UPDATE when they lack the Deployment edit
  -- right; step 3 below reads that 0-row result as linked = 'not_found' and returns 'committed', leaving the parent order cancelled while the
  -- request still points at it. So: a linked row that exists as a back-to-duty request in the state step 3 would update, and a caller the policy
  -- will refuse -> raise 42501 here (nothing written, the transaction rolls back). A link that really does not exist stays 'not_found'.
  IF v_linked IS NOT NULL AND public.is_admin_tier() AND NOT public.can_edit_deployment_section()
     AND EXISTS (SELECT 1 FROM public.guard_movement_reports r
                  WHERE r.id = v_lid AND r.movement_type = 'request_back_to_duty' AND r.review_status = 'back_to_duty') THEN
    RAISE EXCEPTION 'gm_commit_transition: changing a back-to-duty request needs Deployment edit access' USING ERRCODE = '42501';
  END IF;

  -- ---- 0. the guard's row lock FIRST (employees -> movement -> linked), then the stale-guard compares ----------------------
  -- For EVERY payload with an employee patch (apply and revert), so a concurrent apply / return and a revert of the same movement
  -- lock in the same order. The compares run only for the keys PRESENT (a revert patch carries none); nothing is written yet.
  IF v_emp IS NOT NULL THEN
    SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det
      FROM public.employees e WHERE e.id = (v_emp->>'id')::uuid FOR UPDATE;
    IF NOT FOUND THEN
      -- Missing guard OR an RLS refusal (FOR UPDATE needs the caller's UPDATE policy): nothing was written.
      RAISE EXCEPTION 'gm_commit_transition: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
    IF (v_emp ? 'expected_status' AND v_cur_status IS DISTINCT FROM (v_emp->>'expected_status'))
       OR (v_emp ? 'expected_detachment_id' AND v_cur_det IS DISTINCT FROM (v_emp->>'expected_detachment_id')::uuid) THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'guard_status',
                                'current_status', v_cur_status, 'current_detachment_id', v_cur_det);   -- nothing was written
    END IF;

    -- ---- 0b. closed-store guard (#1778): would this patch NEWLY put a working guard on a terminated store? --------------------
    -- Under the guard's row lock, before anything is written. The flag is parsed here (22P02 on junk, before any write) and honored
    -- ONLY on a reverting transition (the isRevertingTransition edges); on anything else the refusal stands.
    v_unassign := COALESCE((v_emp->>'unassign_if_store_closed')::boolean, false);
    v_to := p->'update'->>'review_status';
    -- COALESCE: an update without review_status (a notes-only edit) leaves v_to NULL, the IN list then answers NULL, and a NULL here
    -- would make `IF NOT v_unassign` below skip the refusal (fail OPEN). No target status is never a reverting transition.
    v_reverting := COALESCE((v_from, v_to) IN (
      ('acknowledged', 'cancelled'), ('acknowledged', 'pending'),
      ('flagged', 'pending'), ('flagged', 'cancelled'), ('flagged', 'withdrawn'),
      ('deployed', 'cancelled'), ('borrowed', 'cancelled')), false);
    v_unassign := v_unassign AND v_reverting;
    v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det,
      CASE WHEN v_emp ? 'status' THEN v_emp->>'status' ELSE v_cur_status END,
      CASE WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid ELSE v_cur_det END);
    IF v_conf IS NOT NULL THEN
      IF NOT v_unassign THEN
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing was written
      END IF;
      v_unassigned := (v_conf->>'detachment_id')::uuid;   -- confirmed: restore the status, leave the guard without a store
    END IF;

    -- ---- 0c. expired-licence duty block (plan 2026-11-17). The FINAL tuple is known here (after the closed-store handling), nothing is written yet.
    -- A reverting edge is a reversal: the issuer checks the provenance ledger (never this movement row, which an admin can write) and, with no
    -- provenance, lets a Deployment editor complete it with a reason. Any other edge that posts the guard is judged like a fresh filing.
    v_lreason := btrim(v_emp->>'licence_override_reason');
    v_fstatus := CASE WHEN v_emp ? 'status' THEN v_emp->>'status' ELSE v_cur_status END;
    v_fdet    := CASE WHEN v_unassigned IS NOT NULL THEN NULL
                      WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid ELSE v_cur_det END;
    IF v_reverting THEN
      v_lres := public.licence_grant_reversal(v_id, NULL, (v_emp->>'id')::uuid, v_fstatus, v_fdet, v_lreason, 'gm_commit_transition');
      IF v_lres = 'refused' THEN
        SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state((v_emp->>'id')::uuid, public.licence_posting_today()) s;
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_unprovable', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());   -- nothing was written
      END IF;
      v_lover := v_lres = 'override';
    ELSIF public.licence_is_posting(v_cur_status, v_cur_det, v_fstatus, v_fdet, false) THEN
      SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state((v_emp->>'id')::uuid, public.licence_posting_today()) s;
      IF public.licence_posting_mode() = 'report' OR v_lstate IN ('expired', 'missing') THEN
        v_lres := public.licence_grant_override((v_emp->>'id')::uuid, v_fstatus, v_fdet, v_lreason, 'gm_commit_transition');
      END IF;
      IF v_lstate IN ('expired', 'missing') THEN
        IF v_lres = 'override' THEN
          v_lover := true;
        ELSIF public.licence_posting_mode() = 'enforce' THEN
          SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state((v_emp->>'id')::uuid, public.licence_posting_today()) s;
          RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_blocked', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());   -- nothing was written
        END IF;
      END IF;
    END IF;
  END IF;

  -- ---- 1. the guarded (optimistic-lock) UPDATE of the movement ---------------------------------------------------------
  IF public.gm_apply_update(v_id, v_from, p->'update') = 0 THEN
    RETURN jsonb_build_object('status', 'conflict');   -- nothing else was written
  END IF;

  -- ---- 2. the employee flip / revert (the row is already locked by step 0; any failure here rolls step 1 back) --------------
  IF v_emp IS NOT NULL THEN
    -- NB: this UPDATE always lists detachment_id in SET (unchanged value when the key is absent), so any future
    -- `UPDATE OF detachment_id` trigger on employees would fire on every status-only transition. None exists today.
    IF NOT v_reverting THEN
      PERFORM public.licence_note_applied_op(v_id, NULL, (v_emp->>'id')::uuid);   -- provenance ledger: which operation made the change
    END IF;
    UPDATE public.employees e SET
      status        = CASE WHEN v_emp ? 'status'        THEN v_emp->>'status'                   ELSE e.status END,
      detachment_id = CASE WHEN v_unassigned IS NOT NULL      THEN NULL
                           WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid    ELSE e.detachment_id END
    WHERE e.id = (v_emp->>'id')::uuid;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      -- Missing guard OR an RLS refusal (a 0-row UPDATE never says which): either way the transition must not half-apply.
      RAISE EXCEPTION 'gm_commit_transition: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  -- ---- 3. the linked RBTD walk-back (AO cancel): 0 rows is a result, not an error --------------------------------------
  IF v_linked IS NOT NULL THEN
    IF public.gm_apply_update(v_lid, 'back_to_duty', v_linked->'update') = 0 THEN
      v_link_result := 'not_found';
    ELSE
      v_link_result := 'updated';
      INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
      VALUES (v_lid, v_laudit->>'from_status', v_laudit->>'to_status', (v_laudit->>'actor_id')::uuid,
              v_laudit->>'actor_role', v_laudit->>'reason');
    END IF;
  END IF;

  -- ---- 4. the parent's transition-audit row, same transaction ----------------------------------------------------------
  INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
  VALUES (v_id, v_audit->>'from_status', v_audit->>'to_status', (v_audit->>'actor_id')::uuid,
          v_audit->>'actor_role',
          CASE WHEN v_lover AND v_reverting THEN concat_ws(' ', v_audit->>'reason', 'Licence override: ' || v_lreason) ELSE v_audit->>'reason' END);
  IF v_lover AND NOT v_reverting THEN
    UPDATE public.guard_movement_reports SET licence_override_reason = v_lreason, licence_override_by = auth.uid(), licence_override_at = now() WHERE id = v_id;   -- display only (D7)
    INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (v_id, v_audit->>'from_status', v_audit->>'to_status', (v_audit->>'actor_id')::uuid, v_audit->>'actor_role', 'Licence override: ' || v_lreason);
  END IF;

  RETURN jsonb_build_object('status', 'committed', 'linked', v_link_result)
         || CASE WHEN v_unassigned IS NOT NULL THEN jsonb_build_object('store_closed_unassigned', v_unassigned) ELSE '{}'::jsonb END;
END
$function$;

REVOKE ALL ON FUNCTION public.gm_commit_transition(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_commit_transition(jsonb) TO service_role, authenticated;
