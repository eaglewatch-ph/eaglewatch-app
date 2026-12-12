-- scripts/rehearsal/sa-sibling-own-sa-role-smoke.sql
--
-- SUPERSEDED FOR sa_accessibility_reports (#1855, migration 20261113110000_sa_accessibility_reports_read_only.sql): that table is retired and
-- READ-ONLY for every session role (its INSERT and UPDATE policies are dropped, INSERT / UPDATE / DELETE revoked), so an accessibility INSERT is
-- no longer admitted and the probes below no longer run against it: sections 1 and 5 cover sa_critical_incidents only. The text below still
-- describes the FU-10 state of 2026-10-19; for the accessibility table read supabase/tests/sa_accessibility_reports_read_only.test.sql.
--
-- SA payroll FU-10: real-role, ALWAYS-ROLLED-BACK rehearsal of
--   supabase/migrations/20261019120000_sa_sibling_tables_own_sa.sql
-- (an SA login files into its OWN record only on the six sibling SA report tables at the time (sa_accessibility_reports is read-only since #1855): sa_accessibility_reports, sa_critical_incidents,
-- sa_inspections_det / _sp / _planet_sports_det / _planet_sports_sp; trg_ci_guard_sa_id freezes sa_critical_incidents.sa_id for non-admins).
-- Modelled on sa-correction-requests-role-smoke.sql (4b): same fixture-by-query approach, same pg_temp.try_as helper, same verdict protocol.
--
-- TWO WAYS TO RUN IT (the owner picks; neither can commit anything)
--   A. REHEARSAL, before the migration is applied to production: the migration body is executed INSIDE the same transaction, then probed.
--        node scripts/rehearsal/sa-sibling-own-sa-rehearsal.mjs > fu10-rehearsal.sql      # BEGIN + SET LOCALs + migration slice + this smoke body + ROLLBACK
--        psql "$PROD_URL" -f fu10-rehearsal.sql        (or paste the file into the SQL editor)
--      The generator copies the migration between its `-- BEGIN SA SIBLING OWN` / `-- END SA SIBLING OWN` marker lines and this file's body
--      between its `-- BEGIN SMOKE BODY` / `-- END SMOKE BODY` marker lines, and refuses if a marker is missing. The migration's own
--      postcondition DO block runs too, so a failure there is an error BEFORE any verdict line (nothing applied, everything rolled back).
--   B. POST-APPLY SMOKE, after the owner applied the migration: run THIS file alone.
--        psql "$PROD_URL" -f scripts/rehearsal/sa-sibling-own-sa-role-smoke.sql
--      Before the migration is applied it fails fast with DRY-RUN-FAILED (ci_guard_sa_id() missing): use mode A then.
--
-- SHAPE. `BEGIN; SET LOCAL ...; <smoke body: pg_temp helpers + DO $smoke$ ... $smoke$>; ROLLBACK;`. The DO block ALWAYS ends in RAISE EXCEPTION
-- and the script ends in ROLLBACK, so nothing it does can commit under any execute path (psql -f, the Supabase SQL editor, execute_sql); the
-- pg_temp helpers and the two temp tables die with the transaction. The only verdict is the first line of the error:
--   DRY-RUN-OK: ...             all checks passed, no gaps
--   DRY-RUN-OK-WITH-GAPS: ...   all passed, some rows could not run: each is printed as `GAP: ...` (a missing fixture is a gap, not a failure)
--   DRY-RUN-FAILED: ...         at least one FAIL: line (each PASS/FAIL line names the probe and, for a failure, the SQLSTATE + message got)
-- Anything else is NOT a verdict: a statement_timeout (57014) / transaction_timeout (25P03 / 57014) aborts the DO block with NO verdict line, and
-- a failed run exits non-zero BY DESIGN even when it says DRY-RUN-OK (psql exit 3 with ON_ERROR_STOP, or just the ERROR text without).
-- A busy lock on the fixture SA (55P03 after lock_timeout 3 s: the SA's per-SA payroll lock, or its employees row lock, held by another transaction, e.g. the 4a /
-- requests smoke or an admin edit of that SA) is caught up front and printed as a named GAP: no behavioural probe runs (as with no SA fixture), the catalog rows
-- still do, and the verdict is DRY-RUN-OK-WITH-GAPS. Any OTHER lock wait (rows this smoke does not pre-lock) still aborts the DO block with no verdict line (55P03).
--
-- FIXTURES, by query only (never a hard-coded id, never an inserted user / profile / employee):
--   v_sa/v_sa_user     an active 'sa' login with NO admin-tier role whose login maps to exactly ONE employee record (employees.user_id or
--                      linked_user_ids). "Filer" and "own record" in every probe.
--   v_oth_emp/v_other  a SECOND such SA (record + login), neither reachable from the other's login. Its record is "the other SA's record";
--                      its login is linked to v_sa INSIDE the transaction (employees.linked_user_ids) and becomes the "linked login" and the
--                      assignee of a critical incident (GAP rows if the database has no second SA).
--   v_foreign          the other SA's record, else any other employee record (the cross-SA refusals only need a record the filer cannot reach).
--   v_admin            an active login with the admin role AND an admin-tier role, not linked to v_sa / v_oth_emp. (It carries 'admin': the
--                      legacy policies and ci_guard_ownership still key off roles @> ['admin'].)
-- The ONLY writes are inside this transaction: the owner links v_other to v_sa, seeds one inspection per table and four critical incidents
-- (no JWT, so the owner/ownership triggers treat the session as trusted), and briefly unlinks v_sa's primary login (row 3d, relinked at once);
-- every other row is written by the real role under test (SET LOCAL ROLE + a real request.jwt.claims). All of it is rolled back. Nothing
-- here calls a sequence or a non-transactional extension (INFO lines at the end list any trigger / extension that would).
--
-- PROBES (a denial must be SQLSTATE 42501 with the expected text; an admitted INSERT is read back by the owner and must carry the intended
-- sa_id + submitted_by; a refused INSERT must leave no row)
--   1  sa_critical_incidents (and, before #1855, sa_accessibility_reports): own insert admitted; linked login inserts into the linked record; the linked
--      login's own record; insert into the other SA's record refused (RLS); forged submitted_by refused; an unrelated admin session
--      inserting under its own login into the SA's record refused (no admin arm, as FU-9)
--   2  the four inspection tables: own insert / linked insert admitted; cross-SA refused (the column-guard trigger fires BEFORE the policy
--      and refuses first: "Only an admin can create an inspection..."; the policy is the second layer); non-admin sa_id NULL refused on the two
--      _sp tables (policy only: the trigger admits NULL); admin-tier sa_id NULL admitted on the _sp tables; admin tier files for the SA on all four
--   3  inspection "owner update": re-pointing sa_id refused (trigger text); a plain-column edit admitted; with the filer's employee link removed
--      inside the transaction the same edit is refused by the policy WITH CHECK alone (RLS text), then relinked
--   4  sa_critical_incidents: the filer re-pointing sa_id is refused ('Only an admin can move a critical incident to another SA.'); the filer and
--      the assignee edit a narrative column (admitted); the assignee re-pointing is refused; an admin-tier re-point is admitted; service_role is admitted
--   5  catalog: the nine policies (ten before #1855) carry the tie (the migration's normalised LIKE pattern; the eight inspection ones also the admin arm), exactly one
--      INSERT policy per table, trg_ci_guard_sa_id + the four enforce_inspection_owner_columns triggers tgenabled = 'O', ci_guard_sa_id() is
--      SECURITY INVOKER and not executable by anon / authenticated / PUBLIC
-- The migration owner needs SET ROLE to service_role / authenticated / anon (row 0e).
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL transaction_timeout = '20s';
SET LOCAL statement_timeout = '20s';

-- BEGIN SMOKE BODY
CREATE TEMP TABLE smoke_res (ord int GENERATED ALWAYS AS IDENTITY, nm text NOT NULL, ok boolean NOT NULL);
CREATE TEMP TABLE smoke_gap (ord int GENERATED ALWAYS AS IDENTITY, msg text NOT NULL);

CREATE FUNCTION pg_temp.note(p_nm text, p_ok boolean) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO pg_temp.smoke_res (nm, ok) VALUES (p_nm, coalesce(p_ok, false))
$f$;
CREATE FUNCTION pg_temp.gap(p_msg text) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO pg_temp.smoke_gap (msg) VALUES (p_msg)
$f$;

-- run one statement as a real role with a real JWT claim set; never raises. st/msg = SQLSTATE/message of the error (NULL when it ran), n = rows touched.
CREATE FUNCTION pg_temp.try_as(p_role text, p_sub text, p_stmt text, OUT st text, OUT msg text, OUT n bigint)
LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM set_config('request.jwt.claims',
    CASE p_role WHEN 'service_role' THEN '{"role":"service_role"}'
                WHEN 'anon' THEN '{"role":"anon"}'
                ELSE jsonb_build_object('sub', p_sub, 'role', 'authenticated')::text END, true);
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  BEGIN
    EXECUTE p_stmt;
    GET DIAGNOSTICS n = ROW_COUNT;
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE, msg = MESSAGE_TEXT;
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);
END
$f$;

-- the INSERT of one report row; every column is a literal so the statement runs unchanged under any role. Only the real NOT NULL columns
-- WITHOUT a default are given (read from the replayed schema): acc report_type; CI incident_date + risk_category; inspections nothing extra.
CREATE FUNCTION pg_temp.ins(p_tbl text, p_id uuid, p_sa uuid, p_by uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT CASE p_tbl
    WHEN 'sa_critical_incidents' THEN
      format('INSERT INTO public.sa_critical_incidents (id, submitted_by, sa_id, incident_date, risk_category) VALUES (%L, %L, %L, now(), ''blue'')', p_id, p_by, p_sa)
    ELSE
      format('INSERT INTO public.%I (id, submitted_by, sa_id) VALUES (%L, %L, %L)', p_tbl, p_id, p_by, p_sa)
  END
$f$;

-- the owner's read-back of an inserted row (the connection role bypasses RLS)
CREATE FUNCTION pg_temp.row_ok(p_tbl text, p_id uuid, p_sa uuid, p_by uuid) RETURNS boolean LANGUAGE plpgsql AS $f$
DECLARE r boolean;
BEGIN
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE id = %L AND sa_id IS NOT DISTINCT FROM %L AND submitted_by = %L)', p_tbl, p_id, p_sa, p_by) INTO r;
  RETURN r;
END
$f$;
CREATE FUNCTION pg_temp.has_row(p_tbl text, p_id uuid) RETURNS boolean LANGUAGE plpgsql AS $f$
DECLARE r boolean;
BEGIN
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE id = %L)', p_tbl, p_id) INTO r;
  RETURN r;
END
$f$;

-- run one probe and record PASS/FAIL. p_want NULL = the statement must be ADMITTED (no error, exactly one row; an INSERT is also read back by the
-- owner when p_tbl is given). p_want set = it must be REFUSED with SQLSTATE 42501 and a message LIKE one of the patterns (and leave no row).
CREATE FUNCTION pg_temp.probe(p_nm text, p_role text, p_sub text, p_stmt text, p_want text[] DEFAULT NULL,
                              p_tbl text DEFAULT NULL, p_id uuid DEFAULT NULL, p_sa uuid DEFAULT NULL, p_by uuid DEFAULT NULL) RETURNS void
LANGUAGE plpgsql AS $f$
DECLARE v_st text; v_msg text; v_n bigint; v_ok boolean;
BEGIN
  SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as(p_role, p_sub, p_stmt);
  IF p_want IS NULL THEN
    v_ok := v_st IS NULL AND v_n = 1 AND (p_tbl IS NULL OR pg_temp.row_ok(p_tbl, p_id, p_sa, p_by));
  ELSE
    v_ok := v_st = '42501' AND v_msg LIKE ANY (p_want) AND (p_tbl IS NULL OR NOT pg_temp.has_row(p_tbl, p_id));
  END IF;
  PERFORM pg_temp.note(p_nm || CASE WHEN v_st IS NOT NULL THEN format(' [got %s %s]', v_st, v_msg)
                                    WHEN p_want IS NOT NULL THEN ' [got NO error]' ELSE '' END, v_ok);
END
$f$;

DO $smoke$
DECLARE
  v_sa      uuid;  v_sa_user uuid;  v_oth_emp uuid;  v_other uuid;  v_admin uuid;  v_foreign uuid;
  v_insp    text[] := ARRAY['sa_inspections_det', 'sa_inspections_sp', 'sa_inspections_planet_sports_det', 'sa_inspections_planet_sports_sp'];
  v_col     text[] := ARRAY['remarks', 'rm_mic_concerns', 'remarks', 'rm_mic_concerns'];   -- a plain column per table (not guarded)
  v_isd     uuid[] := ARRAY[]::uuid[];                                                     -- the seeded inspection of each table
  v_c1 uuid;  v_c2 uuid;  v_c3 uuid;  v_c4 uuid;                                            -- seeded critical incidents
  -- expected denial texts
  v_rls     text[] := ARRAY['new row violates row-level security policy%'];
  v_insp_in text[] := ARRAY['%Only an admin can create an inspection%', 'new row violates row-level security policy%'];   -- trigger first, policy second layer
  v_insp_up text[] := ARRAY['%Only an admin can change the review, owner or status of an inspection%'];
  v_ci_up   text[] := ARRAY['Only an admin can move a critical incident to another SA.'];
  -- pg_policies' normalised form of the FU-9 tie (same pattern as the migration's postcondition)
  v_tie_like constant text := '%sa_id IN ( SELECT e.id%FROM employees e%WHERE ((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids))))%';
  v_adm_like constant text := '%OR ( SELECT is_admin_tier() AS is_admin_tier)%';
  v_tbl text;  v_pol text;  v_chk text;  v_cmd text;  v_info text[];  v_head text;
  v_st text;  v_msg text;  v_n bigint;  v_ok boolean;  v_gaps int;
  v_lock_why text;   -- set when a lock on the fixture SA is busy: v_sa is then dropped (the no-fixture gate) and the GAP names this reason
  v_id uuid;  i int;  rec record;
  -- sa_accessibility_reports is read-only since #1855 (20261113110000): it has no INSERT policy any more, so it is not probed here
  v_all constant text[] := ARRAY['sa_critical_incidents', 'sa_inspections_det', 'sa_inspections_sp',
                                 'sa_inspections_planet_sports_det', 'sa_inspections_planet_sports_sp'];
BEGIN
  -- the top-level SET LOCALs above are a no-op when a runner applies the file statement by statement: pin the timeouts INSIDE the block too
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('transaction_timeout', '20s', true);
  PERFORM set_config('statement_timeout', '20s', true);
  PERFORM set_config('request.jwt.claims', '', true);
  RESET ROLE;

  IF to_regprocedure('public.ci_guard_sa_id()') IS NULL THEN
    RAISE EXCEPTION '%', 'DRY-RUN-FAILED: migration 20261019120000_sa_sibling_tables_own_sa is not applied (public.ci_guard_sa_id() is missing): run the rehearsal generator (mode A) instead of this file alone';
  END IF;

  -- ============ fixtures, by query ======================================================================================
  SELECT e.id, e.user_id INTO v_sa, v_sa_user
    FROM public.employees e JOIN public.profiles p ON p.id = e.user_id
   WHERE p.status = 'active' AND 'sa' = ANY (p.roles) AND NOT public.has_admin_tier_role(p.roles)
     AND (SELECT count(*) FROM public.employees x WHERE x.user_id = p.id OR p.id = ANY (x.linked_user_ids)) = 1
   ORDER BY e.id LIMIT 1;

  IF v_sa IS NOT NULL THEN
    SELECT e.id, e.user_id INTO v_oth_emp, v_other
      FROM public.employees e JOIN public.profiles p ON p.id = e.user_id
     WHERE e.id <> v_sa AND e.user_id <> v_sa_user
       AND p.status = 'active' AND 'sa' = ANY (p.roles) AND NOT public.has_admin_tier_role(p.roles)
       AND (SELECT count(*) FROM public.employees x WHERE x.user_id = p.id OR p.id = ANY (x.linked_user_ids)) = 1
     ORDER BY e.id LIMIT 1;
    v_foreign := coalesce(v_oth_emp, (SELECT e.id FROM public.employees e WHERE e.id <> v_sa ORDER BY e.id LIMIT 1));
    SELECT p.id INTO v_admin
      FROM public.profiles p
     WHERE p.status = 'active' AND p.roles @> ARRAY['admin']::text[] AND public.has_admin_tier_role(p.roles)
       AND NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id IN (v_sa, v_oth_emp) AND (e.user_id = p.id OR p.id = ANY (e.linked_user_ids)))
     ORDER BY p.id LIMIT 1;
  END IF;

  -- ============ 0: fixture preconditions (asserted, not assumed) ========================================================
  PERFORM pg_temp.note(format('0 fixture record: sa=%s sa_user=%s other_employee=%s other_user=%s foreign_record=%s admin=%s',
                              v_sa, v_sa_user, v_oth_emp, v_other, v_foreign, v_admin), true);
  v_ok := (SELECT bool_and(pg_has_role(current_user, r, 'member')) FROM unnest(ARRAY['service_role', 'authenticated', 'anon']) r);
  PERFORM pg_temp.note('0e the migration owner can SET ROLE service_role / authenticated / anon', coalesce(v_ok, false));
  IF NOT coalesce(v_ok, false) THEN
    RAISE EXCEPTION '%', 'DRY-RUN-FAILED: ' || array_to_string(ARRAY(SELECT CASE WHEN ok THEN 'PASS: ' ELSE 'FAIL: ' END || nm FROM pg_temp.smoke_res ORDER BY ord), E'\n');
  END IF;
  -- the locks this smoke's top-level statements need on the fixture SA's employee record, taken ONCE here, before any write, and held to the ROLLBACK, in the
  -- order of the locked write RPCs (20261020100001: the per-SA advisory lock FIRST, then the row lock): the per-SA advisory lock (the one the SA payroll writers
  -- and the 4a / requests smokes take, so those smokes see this one's SA as busy at their own lock step instead of waiting on its row lock), then the employees
  -- ROW lock (FOR NO KEY UPDATE, the level of the UPDATEs of employees(v_sa) below: linked_user_ids at the 'linked login' step, user_id at row 3d). Only v_sa's
  -- employees row is updated here. Each lock sits in its own catching sub-block; a lock another transaction holds for more than lock_timeout (3 s, 55P03) is a
  -- named GAP, never a bare error with no verdict line: v_sa is dropped, which is exactly the missing-fixture gate (no behavioural probe runs, catalog rows still do).
  IF v_sa IS NOT NULL THEN
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || v_sa::text));
    EXCEPTION WHEN lock_not_available THEN
      v_lock_why := format('the fixture SA %s: its per-SA payroll lock (pg_advisory_xact_lock sa_payroll_sa) was held by another transaction for more than 3 s (lock_timeout, 55P03), for example the 4a or requests smoke or an admin edit of this SA running now; rerun at a quiet time', v_sa);
    END;
    IF v_lock_why IS NULL THEN
      BEGIN
        PERFORM 1 FROM public.employees e WHERE e.id = v_sa FOR NO KEY UPDATE;
      EXCEPTION WHEN lock_not_available THEN
        v_lock_why := format('the fixture SA %s: its employees row lock (FOR NO KEY UPDATE) was held by another transaction for more than 3 s (lock_timeout, 55P03), for example an edit of this employee record or a guard-movement filing for this SA (gm_file_movement / gm_commit_transition lock the employee FOR UPDATE) running now; rerun at a quiet time', v_sa);
      END;
    END IF;
    IF v_lock_why IS NOT NULL THEN
      v_sa := NULL;
    END IF;
  END IF;
  IF v_sa IS NULL THEN
    PERFORM pg_temp.gap('GAP: 1-4 - ' || coalesce(v_lock_why, 'no active ''sa'' login with a single employee record and no admin-tier role') || ': NO behavioural probe ran (catalog rows only)');
  ELSE
    PERFORM pg_temp.note('0a fixture precondition: v_sa is an active ''sa'' login, no admin-tier role, reaching exactly one employee record',
      (SELECT count(*) FROM public.employees x WHERE x.user_id = v_sa_user OR v_sa_user = ANY (x.linked_user_ids)) = 1);
    IF v_foreign IS NULL THEN
      PERFORM pg_temp.gap('GAP: 1e/1f/2c/3a/4a/4d/4e/4f - no second employee record: the cross-SA refusals and re-points did not run');
    END IF;
    IF v_oth_emp IS NULL THEN
      PERFORM pg_temp.gap('GAP: 1c/1d/1g/2b/4c/4d - no second SA login: the linked-login rows, the other SA''s own-record rows and the assignee rows did not run');
    END IF;
    IF v_admin IS NULL THEN
      PERFORM pg_temp.gap('GAP: 1h/2d/2e/4e - no active admin-tier login (with the admin role) unrelated to the SA: the admin rows did not run');
    END IF;
  END IF;

  IF v_sa IS NOT NULL THEN
    -- the linked login, built inside the transaction (rolled back)
    IF v_other IS NOT NULL THEN
      UPDATE public.employees SET linked_user_ids = array_append(coalesce(linked_user_ids, ARRAY[]::uuid[]), v_other) WHERE id = v_sa;
    END IF;

    -- owner seeds (no JWT): one inspection per table, four critical incidents
    FOR i IN 1..4 LOOP
      v_id := gen_random_uuid();
      EXECUTE pg_temp.ins(v_insp[i], v_id, v_sa, v_sa_user);
      v_isd := v_isd || v_id;
    END LOOP;
    v_c1 := gen_random_uuid();  v_c2 := gen_random_uuid();  v_c3 := gen_random_uuid();  v_c4 := gen_random_uuid();
    FOREACH v_id IN ARRAY ARRAY[v_c1, v_c2, v_c3, v_c4] LOOP
      EXECUTE pg_temp.ins('sa_critical_incidents', v_id, v_sa, v_sa_user);
    END LOOP;
    IF v_other IS NOT NULL THEN
      UPDATE public.sa_critical_incidents SET assigned_to = v_other WHERE id = v_c2;   -- the assignee (a non-admin who did not file it)
    END IF;

    -- ============ 1: sa_critical_incidents (sa_accessibility_reports is read-only since #1855) =========================
    FOREACH v_tbl IN ARRAY ARRAY['sa_critical_incidents'] LOOP
      v_id := gen_random_uuid();
      PERFORM pg_temp.probe('1a authenticated SA files ' || v_tbl || ' into its OWN record -> admitted, reads back as the owner',
        'authenticated', v_sa_user::text, pg_temp.ins(v_tbl, v_id, v_sa, v_sa_user), NULL, v_tbl, v_id, v_sa, v_sa_user);
      v_id := gen_random_uuid();
      PERFORM pg_temp.probe('1b forged submitted_by (the SA files into its own record naming the admin / another login) into ' || v_tbl || ' -> 42501 row-level security',
        'authenticated', v_sa_user::text, pg_temp.ins(v_tbl, v_id, v_sa, coalesce(v_admin, v_other, gen_random_uuid())), v_rls, v_tbl, v_id);
      IF v_other IS NOT NULL THEN
        v_id := gen_random_uuid();
        PERFORM pg_temp.probe('1c LINKED login (linked to the SA inside the transaction) files ' || v_tbl || ' into the linked record -> admitted',
          'authenticated', v_other::text, pg_temp.ins(v_tbl, v_id, v_sa, v_other), NULL, v_tbl, v_id, v_sa, v_other);
      END IF;
      IF v_oth_emp IS NOT NULL THEN
        v_id := gen_random_uuid();
        PERFORM pg_temp.probe('1g the other SA files ' || v_tbl || ' into its OWN record (primary login) -> admitted',
          'authenticated', v_other::text, pg_temp.ins(v_tbl, v_id, v_oth_emp, v_other), NULL, v_tbl, v_id, v_oth_emp, v_other);
      END IF;
      IF v_foreign IS NOT NULL THEN
        v_id := gen_random_uuid();
        PERFORM pg_temp.probe('1e authenticated SA files ' || v_tbl || ' into ANOTHER SA''s record -> 42501 row-level security',
          'authenticated', v_sa_user::text, pg_temp.ins(v_tbl, v_id, v_foreign, v_sa_user), v_rls, v_tbl, v_id);
      END IF;
      IF v_admin IS NOT NULL THEN
        v_id := gen_random_uuid();
        PERFORM pg_temp.probe('1h an unrelated admin session files ' || v_tbl || ' into the SA''s record under its own login -> 42501 (no admin arm)',
          'authenticated', v_admin::text, pg_temp.ins(v_tbl, v_id, v_sa, v_admin), v_rls, v_tbl, v_id);
      END IF;
    END LOOP;

    -- ============ 2: the four inspection tables ========================================================================
    FOR i IN 1..4 LOOP
      v_tbl := v_insp[i];
      v_id := gen_random_uuid();
      PERFORM pg_temp.probe('2a authenticated SA files ' || v_tbl || ' into its OWN record -> admitted, reads back as the owner',
        'authenticated', v_sa_user::text, pg_temp.ins(v_tbl, v_id, v_sa, v_sa_user), NULL, v_tbl, v_id, v_sa, v_sa_user);
      IF v_other IS NOT NULL THEN
        v_id := gen_random_uuid();
        PERFORM pg_temp.probe('2b LINKED login files ' || v_tbl || ' into the linked record -> admitted',
          'authenticated', v_other::text, pg_temp.ins(v_tbl, v_id, v_sa, v_other), NULL, v_tbl, v_id, v_sa, v_other);
      END IF;
      IF v_foreign IS NOT NULL THEN
        v_id := gen_random_uuid();
        PERFORM pg_temp.probe('2c authenticated SA files ' || v_tbl || ' into ANOTHER SA''s record -> 42501 (column-guard trigger first, policy second layer)',
          'authenticated', v_sa_user::text, pg_temp.ins(v_tbl, v_id, v_foreign, v_sa_user), v_insp_in, v_tbl, v_id);
      END IF;
      IF v_tbl IN ('sa_inspections_sp', 'sa_inspections_planet_sports_sp') THEN
        v_id := gen_random_uuid();
        PERFORM pg_temp.probe('2f a non-admin files ' || v_tbl || ' with sa_id NULL -> 42501 row-level security (the policy; the trigger admits NULL)',
          'authenticated', v_sa_user::text, pg_temp.ins(v_tbl, v_id, NULL, v_sa_user), v_rls, v_tbl, v_id);
        IF v_admin IS NOT NULL THEN
          v_id := gen_random_uuid();
          PERFORM pg_temp.probe('2d an admin-tier login files ' || v_tbl || ' with sa_id NULL -> admitted (super-admin filing path)',
            'authenticated', v_admin::text, pg_temp.ins(v_tbl, v_id, NULL, v_admin), NULL, v_tbl, v_id, NULL, v_admin);
        END IF;
      END IF;
      IF v_admin IS NOT NULL THEN
        v_id := gen_random_uuid();
        PERFORM pg_temp.probe('2e an admin-tier login files ' || v_tbl || ' for the SA -> admitted',
          'authenticated', v_admin::text, pg_temp.ins(v_tbl, v_id, v_sa, v_admin), NULL, v_tbl, v_id, v_sa, v_admin);
      END IF;
    END LOOP;

    -- ============ 3: inspection "owner update" ==========================================================================
    FOR i IN 1..4 LOOP
      v_tbl := v_insp[i];
      IF v_foreign IS NOT NULL THEN
        PERFORM pg_temp.probe('3a the filer re-points ' || v_tbl || '.sa_id to another SA -> 42501 (column-guard trigger)',
          'authenticated', v_sa_user::text, format('UPDATE public.%I SET sa_id = %L WHERE id = %L', v_tbl, v_foreign, v_isd[i]), v_insp_up);
      END IF;
      PERFORM pg_temp.probe('3b the filer edits a plain column of its own ' || v_tbl || ' row -> admitted (1 row)',
        'authenticated', v_sa_user::text, format('UPDATE public.%I SET %I = %L WHERE id = %L', v_tbl, v_col[i], 'smoke edit', v_isd[i]));
    END LOOP;
    PERFORM pg_temp.note('3c the refused re-points left every seeded inspection on the SA''s own record',
      (SELECT bool_and(pg_temp.row_ok(v_insp[k], v_isd[k], v_sa, v_sa_user)) FROM generate_series(1, 4) k));
    -- 3d: only the policy's WITH CHECK can refuse this (the trigger sees no protected column change): unlink the primary login, edit, relink
    BEGIN
      UPDATE public.employees SET user_id = NULL WHERE id = v_sa;
      v_ok := true;
    EXCEPTION WHEN OTHERS THEN
      v_ok := false;
      PERFORM pg_temp.gap('GAP: 3d - the fixture unlink of the SA''s primary login failed (' || SQLSTATE || ' ' || SQLERRM || '): the policy-only owner-update rows did not run');
    END;
    IF v_ok THEN
      FOR i IN 1..4 LOOP
        PERFORM pg_temp.probe('3d the filer whose employee link was removed edits its own ' || v_insp[i] || ' row -> 42501 row-level security (policy WITH CHECK only)',
          'authenticated', v_sa_user::text, format('UPDATE public.%I SET %I = %L WHERE id = %L', v_insp[i], v_col[i], 'after unlink', v_isd[i]), v_rls);
      END LOOP;
      UPDATE public.employees SET user_id = v_sa_user WHERE id = v_sa;   -- relink at once
    END IF;

    -- ============ 4: sa_critical_incidents sa_id freeze ================================================================
    IF v_foreign IS NOT NULL THEN
      PERFORM pg_temp.probe('4a the filer re-points a critical incident to another SA -> 42501 "Only an admin can move a critical incident to another SA."',
        'authenticated', v_sa_user::text, format('UPDATE public.sa_critical_incidents SET sa_id = %L WHERE id = %L', v_foreign, v_c1), v_ci_up);
    END IF;
    PERFORM pg_temp.probe('4b the filer edits a narrative column of its own critical incident -> admitted (1 row)',
      'authenticated', v_sa_user::text, format('UPDATE public.sa_critical_incidents SET what_text = %L WHERE id = %L', 'filer narrative', v_c1));
    IF v_other IS NOT NULL THEN
      PERFORM pg_temp.probe('4c a non-admin assignee edits a narrative column of the case -> admitted (1 row)',
        'authenticated', v_other::text, format('UPDATE public.sa_critical_incidents SET what_text = %L WHERE id = %L', 'assignee narrative', v_c2));
      IF v_foreign IS NOT NULL THEN
        PERFORM pg_temp.probe('4d a non-admin assignee re-points the case to another SA -> 42501 "Only an admin can move a critical incident to another SA."',
          'authenticated', v_other::text, format('UPDATE public.sa_critical_incidents SET sa_id = %L WHERE id = %L', v_foreign, v_c2), v_ci_up);
      END IF;
    END IF;
    IF v_admin IS NOT NULL AND v_foreign IS NOT NULL THEN
      PERFORM pg_temp.probe('4e an admin-tier login reassigns a critical incident to another SA -> admitted (1 row)',
        'authenticated', v_admin::text, format('UPDATE public.sa_critical_incidents SET sa_id = %L WHERE id = %L', v_foreign, v_c3));
      PERFORM pg_temp.note('4e-state the admin''s reassignment landed (sa_id = the other record)',
        (SELECT c.sa_id = v_foreign FROM public.sa_critical_incidents c WHERE c.id = v_c3));
    END IF;
    IF v_foreign IS NOT NULL THEN
      PERFORM pg_temp.probe('4f service_role re-points a critical incident to another SA -> admitted (the trigger branches on current_user)',
        'service_role', NULL, format('UPDATE public.sa_critical_incidents SET sa_id = %L WHERE id = %L', v_foreign, v_c4));
      PERFORM pg_temp.note('4f-state the service_role re-point landed (sa_id = the other record)',
        (SELECT c.sa_id = v_foreign FROM public.sa_critical_incidents c WHERE c.id = v_c4));
    END IF;
    PERFORM pg_temp.note('4g the refused re-points left the filer''s and the assignee''s incidents on the SA''s own record, and both narrative edits landed',
      (SELECT bool_and(c.sa_id = v_sa) FROM public.sa_critical_incidents c WHERE c.id IN (v_c1, v_c2))
      AND coalesce((SELECT c.what_text = 'filer narrative' FROM public.sa_critical_incidents c WHERE c.id = v_c1), false)
      AND (v_other IS NULL OR coalesce((SELECT c.what_text = 'assignee narrative' FROM public.sa_critical_incidents c WHERE c.id = v_c2), false)));
  END IF;

  -- ============ 5: catalog =============================================================================================
  FOREACH v_tbl IN ARRAY v_all LOOP
    PERFORM pg_temp.note(format('5a exactly one INSERT / ALL policy on %s (permissive policies OR together: a second one would re-open the hole)', v_tbl),
      (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = v_tbl AND cmd IN ('INSERT', 'ALL')) = 1);
  END LOOP;

  -- the nine policies that carry the tie (the eight inspection ones also carry the admin-tier arm; the critical-incident one must NOT have one)
  FOR rec IN
    SELECT t.tbl, t.pol, t.cmd, t.adm FROM (
      SELECT 'sa_critical_incidents'::text AS tbl, 'sa_critical_incidents: sa insert'::text AS pol, 'INSERT'::text AS cmd, false AS adm
      UNION ALL SELECT x, x || ': sa insert', 'INSERT', true FROM unnest(v_insp) x
      UNION ALL SELECT x, x || ': owner update', 'UPDATE', true FROM unnest(v_insp) x) t
  LOOP
    v_chk := NULL;
    SELECT p.with_check INTO v_chk FROM pg_policies p
     WHERE p.schemaname = 'public' AND p.tablename = rec.tbl AND p.policyname = rec.pol AND p.cmd = rec.cmd AND p.roles = '{authenticated}';
    PERFORM pg_temp.note(format('5b policy "%s" on %s (%s, TO authenticated) is active-user + submitted_by + the own-record sa_id tie%s',
                                rec.pol, rec.tbl, rec.cmd, CASE WHEN rec.adm THEN ' + the admin-tier arm' ELSE ', no admin arm' END),
      v_chk IS NOT NULL AND v_chk LIKE '%submitted_by = %' AND v_chk LIKE '%is_active_user%' AND v_chk LIKE v_tie_like
        AND CASE WHEN rec.adm THEN v_chk LIKE v_adm_like ELSE v_chk NOT LIKE '%is_admin_tier%' END);
  END LOOP;

  PERFORM pg_temp.note('5c trigger trg_ci_guard_sa_id on sa_critical_incidents: tgenabled = O, BEFORE UPDATE OF sa_id FOR EACH ROW, no WHEN, on ci_guard_sa_id()',
    EXISTS (SELECT 1 FROM pg_trigger t
             WHERE t.tgrelid = 'public.sa_critical_incidents'::regclass AND t.tgname = 'trg_ci_guard_sa_id' AND NOT t.tgisinternal
               AND t.tgenabled = 'O' AND t.tgqual IS NULL AND t.tgfoid = 'public.ci_guard_sa_id()'::regprocedure
               AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2 AND (t.tgtype & 16) = 16 AND (t.tgtype & (4 | 8 | 32)) = 0
               AND EXISTS (SELECT 1 FROM unnest(t.tgattr::int2[]) a(attnum)
                            JOIN pg_attribute att ON att.attrelid = t.tgrelid AND att.attnum = a.attnum WHERE att.attname = 'sa_id')));
  FOREACH v_tbl IN ARRAY v_insp LOOP
    PERFORM pg_temp.note(format('5d trigger on %s calling enforce_inspection_owner_columns(): tgenabled = O, BEFORE INSERT OR UPDATE FOR EACH ROW, no WHEN / OF', v_tbl),
      EXISTS (SELECT 1 FROM pg_trigger t
               WHERE t.tgrelid = format('public.%I', v_tbl)::regclass AND NOT t.tgisinternal AND t.tgenabled = 'O'
                 AND t.tgfoid = to_regprocedure('public.enforce_inspection_owner_columns()')
                 AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2 AND (t.tgtype & 4) = 4 AND (t.tgtype & 16) = 16
                 AND t.tgqual IS NULL AND cardinality(t.tgattr::int2[]) = 0));
  END LOOP;

  PERFORM pg_temp.note('5e ci_guard_sa_id() is SECURITY INVOKER (it branches on current_user)',
    EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.ci_guard_sa_id()'::regprocedure AND NOT prosecdef));
  PERFORM pg_temp.note('5f ci_guard_sa_id() is not executable by authenticated / anon / PUBLIC',
    NOT has_function_privilege('authenticated', 'public.ci_guard_sa_id()', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.ci_guard_sa_id()', 'EXECUTE')
    AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                     WHERE p.oid = 'public.ci_guard_sa_id()'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'));
  PERFORM pg_temp.probe('5g authenticated cannot call ci_guard_sa_id() -> 42501 permission denied for function', 'authenticated',
    coalesce(v_sa_user, gen_random_uuid())::text, 'SELECT public.ci_guard_sa_id()', ARRAY['permission denied for function%']);
  PERFORM pg_temp.probe('5h anon cannot call ci_guard_sa_id() -> 42501 permission denied for function', 'anon', NULL,
    'SELECT public.ci_guard_sa_id()', ARRAY['permission denied for function%']);

  -- the owner's pre-go check for prod-only triggers: EVERY trigger on the five tables + employees (the tables this script writes), in firing order
  v_info := ARRAY(
    SELECT format('INFO: trigger on %s: %s | %s %s | %s | %s | %s.%s()',
                  t.tgrelid::regclass, t.tgname,
                  CASE WHEN t.tgtype & 2 = 2 THEN 'BEFORE' WHEN t.tgtype & 64 = 64 THEN 'INSTEAD OF' ELSE 'AFTER' END,
                  concat_ws(' OR ', CASE WHEN t.tgtype & 4 = 4 THEN 'INSERT' END, CASE WHEN t.tgtype & 8 = 8 THEN 'DELETE' END,
                            CASE WHEN t.tgtype & 16 = 16 THEN 'UPDATE' END, CASE WHEN t.tgtype & 32 = 32 THEN 'TRUNCATE' END),
                  CASE WHEN t.tgtype & 1 = 1 THEN 'ROW' ELSE 'STATEMENT' END,
                  CASE t.tgenabled WHEN 'O' THEN 'enabled' WHEN 'D' THEN 'DISABLED' WHEN 'R' THEN 'replica-only' WHEN 'A' THEN 'always' END,
                  pn.nspname, p.proname)
      FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace pn ON pn.oid = p.pronamespace
     WHERE t.tgrelid = ANY (ARRAY(SELECT format('public.%I', x)::regclass FROM unnest(v_all || 'employees'::text) x)) AND NOT t.tgisinternal
     ORDER BY t.tgrelid::regclass::text COLLATE "C", (t.tgtype & 2 = 2) DESC, t.tgname COLLATE "C");
  -- a trigger calling a synchronous non-transactional extension would NOT be undone by the ROLLBACK: list them (expect none)
  v_info := v_info || format('INFO: non-transactional extensions http/dblink/pg_net installed: %s', (SELECT count(*) FROM pg_extension x WHERE x.extname IN ('http', 'dblink', 'pg_net')));

  -- ============ verdict; ALWAYS raise so nothing can commit ===============================================================
  SELECT count(*) INTO v_gaps FROM pg_temp.smoke_gap;
  v_head := CASE WHEN EXISTS (SELECT 1 FROM pg_temp.smoke_res WHERE NOT ok) THEN 'DRY-RUN-FAILED' WHEN v_gaps > 0 THEN 'DRY-RUN-OK-WITH-GAPS' ELSE 'DRY-RUN-OK' END;
  RAISE EXCEPTION '%', v_head || ': ' || (SELECT count(*) FROM pg_temp.smoke_res WHERE ok) || ' checks passed, '
    || (SELECT count(*) FROM pg_temp.smoke_res WHERE NOT ok) || ' failed, ' || v_gaps || ' gaps' || E'\n'
    || array_to_string(ARRAY(SELECT CASE WHEN ok THEN 'PASS: ' ELSE 'FAIL: ' END || nm FROM pg_temp.smoke_res ORDER BY ord)
                         || ARRAY(SELECT msg FROM pg_temp.smoke_gap ORDER BY ord) || v_info, E'\n');
END
$smoke$;
-- END SMOKE BODY
ROLLBACK;
