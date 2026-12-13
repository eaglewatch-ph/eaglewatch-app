-- scripts/rehearsal/sa-corrections-role-smoke.sql
--
-- SA payroll PR 4a + 4a-2: real-role smoke of the corrections schema + RPCs (Migration A + B + C: C = trash_sa_soundoffs_guarded).
-- SA sound-off guards (2026-10-20): a final section ("D-a" rows 1-25, "D-b" rows 26-31) rehearses migration D-a (the insert guard as the SA's own
-- login, the settled-period freeze with the txid-bound owner override, the locked edit / trash-own functions as service_role, their closed
-- EXECUTE) and migration D-b (a session client holds no UPDATE / DELETE on sa_soundoffs). It cleans the target SA's rows and files row 7 as the settled SA's
-- own login (a login no employee holds is linked to it INSIDE the transaction when it has none; rolled back). A database without D-a, or still holding the D-b privileges (the pre-deploy
-- rehearsal), prints GAP lines. Rows 11 and 12a switch to the privilege-denial expectation once D-b is applied.
-- M1 (2026-10-29, 20261029100000): a final-but-one section ("M1" rows) rehearses apply_sa_soundoff_correction_adjusted (approve a request at a DIFFERENT time)
-- and the reviewer_proposed_at CHECK as service_role / authenticated / anon, in a nested sub-transaction that is rolled back. A database without M1
-- prints one GAP row.
-- The script is `BEGIN; SET LOCAL ...; DO $smoke$ ... $smoke$; ROLLBACK;`. The DO block ALWAYS ends in RAISE EXCEPTION and the script
-- ends in ROLLBACK, so nothing it does can commit under any execute path (psql -f, the Supabase SQL editor, execute_sql).
-- The only verdict is the first line of the error: `DRY-RUN-OK: ...` (all checks passed, no gaps), `DRY-RUN-OK-WITH-GAPS: ...` (all
-- passed, some rows could not run) or `DRY-RUN-FAILED: ...`. After that line: failures, then gaps, then passes (so a truncated CLI / API error still shows the failures first).
-- Anything else is NOT a verdict and must never be read as OK: in particular a
-- statement_timeout (57014, "canceling statement due to statement timeout") aborts the DO block with NO verdict line at all.
-- A busy lock of the target SA (55P03 after lock_timeout 3 s: its per-SA advisory lock, or its employees row lock, is held by another transaction, e.g. the
-- requests smoke, the sibling smoke or an admin correction of that SA; a row lock: an edit of that employee record or a guard-movement filing) is caught right after the fixture precondition stop and prints a named FAIL precondition row (0f)
-- with DRY-RUN-FAILED, in about 3 s. A busy lock of the SETTLED-period SA (a different SA) is a named GAP, not a failure: the rows that need it (7, 19f, 19g,
-- M1-g, D-a) print GAP lines naming the SA and 55P03 and the verdict is DRY-RUN-OK-WITH-GAPS. The same for the primary-admin SA (rows 5c, 19e, 19g). Any OTHER lock
-- wait (rows the smoke does not pre-lock, e.g. sa_soundoffs rows a service-role cleanup holds) outside an RPC sub-block still aborts the DO block with no verdict
-- line (not a verdict).
--
-- HOW IT PICKS ITS FIXTURES: only by QUERY, from whatever database it runs against. It never names an id and
-- never inserts a user, profile, employee, period or DMC: on production it uses real rows, on the private replay
-- stack (see scripts/rehearsal/sa-corrections-role-smoke-replay-fixtures.sql) it uses the throwaway ones loaded
-- there. The ONLY writes are inside this transaction and are rolled back by the final RAISE:
--   * the migration owner links ONE donor login to the chosen SA (employees.linked_user_ids), to build fixture (b). One login may sit in at most ONE employee
--     (trg_employees_one_holder_per_account, account_already_linked), so the donor is first taken out of any employee that holds it (production: every admin has
--     one; a donor that holds none is preferred; the replay's does), in a sub-block that turns a busy lock into a GAP;
--   * row 7 files as the settled SA's OWN login (no link written). When that SA has no active non-admin 'sa' login, a login that NO employee holds is linked
--     to it inside the transaction; with neither, rows 7 and 19 print GAP;
--   * the migration owner seeds a few Start rows (and the RPCs/INSERTs below add rows / corrections around them).
-- Run it BEFORE the migrations (it then fails fast: "relation does not exist") only as a negative check; the real
-- runs are (1) after all three files were executed in the SAME rehearsal transaction and (2) after the apply.
--
-- Fixtures (admin-tier = admin, super_admin, department_manager; "linked" = employees.user_id or linked_user_ids):
--   (a) v_admin       active, has the 'admin' role + an admin-tier role, NOT linked to v_sa      -> real apply / revert, RLS reads
--                     (prod: every admin has an employee record of their own, so "linked to no employee" never exists there)
--   (b) v_donor       a SECOND such profile; taken out of any employee holding it, then linked to v_sa INSIDE the transaction -> own_record
--       v_prim        (optional) an admin-tier login that is the PRIMARY user_id of an employee   -> own_record (primary variant)
--   (c) v_sa_user     active 'sa' login, no admin-tier role, employees.user_id of v_sa            -> forbidden; own-row RLS
--   (d) v_other       active 'sa' login, no admin-tier role, unrelated to v_sa                     -> forbidden; RLS sees 0 rows
--   v_sa/v_seed       an SA with NO settled DMC in an SA window (newest first, the current one included) and NO
--                     sound-off from 1h before to 7h after v_seed = a day of that window at 03:17:41Z (11:17 PHT),
--                     with v_seed + 7h already in the past (an add_end in the future is refused as time_in_future)
--   v_settled_sa/ts   an SA with a SETTLED DMC and a Start instant inside that window
-- Rows 19-19j (migration C) reuse the same fixtures: two extra duplicate Starts of v_sa in the clean window (seeded in the transaction),
-- v_s2 in the settled window (row 7) and v_s3 for the primary-login variant (row 5c).
-- A fixture the database cannot supply is NOT replaced by a weaker one: the rows that need it print `GAP: ...`
-- and the end message counts them. Missing (a) or (c) (or v_sa) aborts with `FAIL: fixture precondition ...`.
--
-- PRODUCTION PREREQUISITES (otherwise the dependent rows print GAP, and the verdict is DRY-RUN-OK-WITH-GAPS, never DRY-RUN-OK):
--   * at least 2 ACTIVE profiles holding the 'admin' role plus an admin-tier role and not linked to v_sa
--     (fixture (a) and the donor of fixture (b)); an inactive admin-tier profile is optional (row 6b builds one in the txn otherwise);
--   * at least 1 clean SA slot: a 1st/16th window (>= 2026-05-01) in which an active 'sa' login's employee has no settled DMC,
--     and a day of it whose 03:17:41Z instant has no sound-off of that SA from 1h before to 7h after (and lies 7h+ in the past),
--     and whose seed - 1h .. + 10h touches no settled window of that SA even with the RPCs' padding (start - 1 d .. end + 2 d);
--   * for the other rows: a second active 'sa' login (d), and a settled DMC in some SA window (row 7).
-- Without (a), (c) or a clean window the smoke stops with FAIL: fixture precondition ... (DRY-RUN-FAILED).
-- TIMEOUTS: BEGIN; SET LOCAL lock_timeout = '3s' / statement_timeout = '60s' run before the DO, so a lock wait inside an RPC
-- surfaces as a FAIL line (each RPC call sits in a catching sub-block) while a runaway statement is cancelled (57014) and the whole script
-- aborts with no verdict line - treat that as a failed run, not as OK. Right after the fixture precondition stop, row 0f takes ONCE, each in a catching sub-block,
-- the locks the later top-level statements need on SA employee records: first the per-SA advisory locks of the target SA, the settled-period SA and the
-- primary-admin SA (ascending id), then the employees row locks of the same SAs (ascending id): FOR NO KEY UPDATE for the target and settled-period SAs (their
-- employees rows are UPDATEd) and FOR KEY SHARE for the primary-admin SA (its Start insert only FK-checks the row, which takes that level; a FOR UPDATE holder
-- blocks it). Target busy = row 0f FAIL + DRY-RUN-FAILED (a named verdict, not the bare 55P03); settled or primary-admin SA busy = its rows become named GAPs
-- (DRY-RUN-OK-WITH-GAPS); every later lock on them is re-entrant.
-- Any OTHER lock wait (rows it does not pre-lock) outside an RPC sub-block still aborts with no verdict line (not a verdict).
--
-- The migration owner needs SET ROLE to service_role / authenticated / anon (checked as row 0e).
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';
DO $smoke$
DECLARE
  v_names  text[]    := ARRAY[]::text[];
  v_oks    boolean[] := ARRAY[]::boolean[];
  v_gaps   int       := 0;
  v_gapl   text[]    := ARRAY[]::text[];
  v_inactive uuid;  v_built boolean := false;  v_head text;  v_settled_code text;
  v_tier   text[]    := ARRAY['admin', 'super_admin', 'department_manager'];
  v_adm    uuid[];
  v_admin  uuid;  v_donor uuid;  v_prim uuid;  v_prim_sa uuid;
  v_sa     uuid;  v_sa_user uuid; v_other uuid;
  v_start  date;  v_end date;    v_seed timestamptz;
  v_settled_sa uuid;  v_settled_ts timestamptz;  v_settled_by uuid;  v_settled_login uuid;   -- v_settled_login: the settled SA's own SA login (primary or linked; else a free one linked to it in the txn), rows 7 / 19
  v_settled_login_busy boolean := false;   -- the free login's profile (or the settled SA's row) was locked by another transaction when linking it: rows 7 / 19 GAP
  v_settled_why text;   -- set by row 0f when the settled SA's payroll lock is busy: v_settled_* are then NULL and every settled-period GAP names this reason
  v_prim_why text;      -- set by row 0f when the primary-admin SA's lock is busy: v_prim / v_prim_sa are then NULL and the 5c / 19e / 19g GAPs name this reason
  v_lk uuid;  v_lock_what text;  v_is_settled boolean;  v_is_prim boolean;
  v_s uuid;  v_s2 uuid;  v_s3 uuid;  v_c uuid;  v_c2 uuid;  v_c3 uuid;  v_c4 uuid;  v_end_row uuid;
  v_fp text;  v_fp2 text;
  v_r jsonb;
  v_state text;  v_msg text;  v_ok boolean;  v_n bigint;  v_n2 bigint;  v_rc bigint;
  v_t0 timestamptz;
  v_g1 uuid;  v_g2 uuid;  v_live bigint;  v_live2 bigint;
  v_guard_hit boolean := false;
  v_db boolean := false;   -- D-b applied: authenticated holds no UPDATE / DELETE on sa_soundoffs (rows 11 and 12a then expect the privilege denial)
  v_det text;  v_da boolean;  v_fn text;  v_t1 timestamptz;  v_res text;
  v_now_open boolean := true;  v_inst boolean;   -- #3224: the SA's Manila period at now() is not settled; the filing-time migration is installed (read from the catalog)
  rec record;
  v_m1 boolean := false;  v_ms uuid;  v_ms2 uuid;  v_ms3 uuid;  v_ms4 uuid;  v_mc uuid;  v_mc2 uuid;  v_mc3 uuid;  v_mc4 uuid;  v_mfp text;
BEGIN
  PERFORM set_config('request.jwt.claims', '', true);
  RESET ROLE;
  SET LOCAL lock_timeout = '3s';   -- a lock wait surfaces as a FAIL line (every RPC call below is inside a catching sub-block)

  -- ============ fixtures, by query ===================================================================
  SELECT w.start_date, w.end_date, c.id, c.user_id, w.seed
    INTO v_start, v_end, v_sa, v_sa_user, v_seed
    FROM (SELECT DISTINCT pp.start_date, pp.end_date,
                 (d.day::date::timestamp + interval '3 hours 17 minutes 41 seconds') AT TIME ZONE 'UTC' AS seed
            FROM public.payroll_periods pp
           CROSS JOIN LATERAL generate_series(pp.start_date::timestamp, pp.end_date::timestamp, interval '1 day') AS d(day)
           WHERE extract(day FROM pp.start_date) IN (1, 16) AND pp.start_date >= date '2026-05-01') w
   CROSS JOIN LATERAL (
         SELECT k.id, k.user_id FROM (
         SELECT e.id, e.user_id, w.seed FROM public.employees e JOIN public.profiles p ON p.id = e.user_id
          WHERE p.status = 'active' AND 'sa' = ANY (p.roles) AND NOT (p.roles && v_tier)
            AND NOT EXISTS (SELECT 1 FROM public.sa_payroll_dmcs d JOIN public.payroll_periods q ON q.id = d.payroll_period_id
                             WHERE d.sa_id = e.id AND q.start_date = w.start_date AND q.end_date = w.end_date
                               AND (d.submitted_at IS NOT NULL OR d.review_status <> 'pending'))
            AND NOT EXISTS (SELECT 1 FROM public.sa_soundoffs s
                             WHERE s.sa_id = e.id AND s.submitted_at BETWEEN w.seed - interval '1 hour' AND w.seed + interval '7 hours')
            OFFSET 0) k   -- fence: the padded-window test below (a function call, not inlined) runs only on candidates that passed the cheap tests
          -- the apply / trash RPCs refuse by PADDED window (sa_correction_windows: start - 1 d .. end + 2 d), so a seed on a window's last day
          -- (or on the 1st / 16th) also touches the neighbouring window: a settled neighbour refused every apply with submitted_window. The
          -- RPCs' own predicate, over every instant the rows below use (seed - 1 h .. + 10 h; an 11 h span cannot skip a whole window).
          WHERE public.sa_correction_settled_periods(k.id, ARRAY[k.seed - interval '1 hour', k.seed + interval '10 hours']) IS NULL
          ORDER BY k.id LIMIT 1) c
   WHERE w.seed + interval '7 hours' < now()
   ORDER BY w.start_date DESC, w.seed DESC LIMIT 1;

  SELECT array_agg(q.id ORDER BY q.id) INTO v_adm
    FROM (SELECT p.id FROM public.profiles p
           WHERE p.status = 'active' AND 'admin' = ANY (p.roles) AND p.roles && v_tier
             AND NOT EXISTS (SELECT 1 FROM public.employees e
                              WHERE e.id = v_sa AND (e.user_id = p.id OR p.id = ANY (e.linked_user_ids)))
           ORDER BY p.id LIMIT 1) q;
  v_admin := v_adm[1];

  IF v_sa IS NOT NULL THEN
    SELECT e.user_id INTO v_other
      FROM public.employees e JOIN public.profiles p ON p.id = e.user_id
     WHERE e.id <> v_sa AND p.status = 'active' AND 'sa' = ANY (p.roles) AND NOT (p.roles && v_tier)
       AND e.user_id <> v_sa_user
       AND NOT EXISTS (SELECT 1 FROM public.employees x
                        WHERE x.id = v_sa AND (e.user_id = x.user_id OR e.user_id = ANY (x.linked_user_ids)))
     ORDER BY e.id LIMIT 1;
    SELECT e.id, e.user_id INTO v_prim_sa, v_prim
      FROM public.employees e JOIN public.profiles p ON p.id = e.user_id
     WHERE e.id <> v_sa AND p.status = 'active' AND p.roles && v_tier
     ORDER BY e.id LIMIT 1;
  END IF;
  -- the donor (fixture (b)): a SECOND admin-tier login, not v_admin, not v_prim (its employee keeps it), not linked to v_sa; one that no employee holds is preferred
  -- (nothing to take out of an employee first, see row 0b)
  SELECT p.id INTO v_donor FROM public.profiles p
   WHERE p.status = 'active' AND 'admin' = ANY (p.roles) AND p.roles && v_tier
     AND p.id IS DISTINCT FROM v_admin AND p.id IS DISTINCT FROM v_prim
     AND NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = v_sa AND (e.user_id = p.id OR p.id = ANY (e.linked_user_ids)))
   ORDER BY EXISTS (SELECT 1 FROM public.employees h WHERE h.user_id = p.id OR p.id = ANY (h.linked_user_ids)), p.id LIMIT 1;

  SELECT d.sa_id, ((q.start_date + 3)::timestamp + interval '3 hours 17 minutes 41 seconds') AT TIME ZONE 'UTC', e.user_id, coalesce(q.period_code, q.start_date::text)
    INTO v_settled_sa, v_settled_ts, v_settled_by, v_settled_code
    FROM public.payroll_periods q
    JOIN public.sa_payroll_dmcs d ON d.payroll_period_id = q.id
    JOIN public.employees e ON e.id = d.sa_id
   WHERE extract(day FROM q.start_date) IN (1, 16) AND q.start_date >= date '2026-05-01'
     AND (d.submitted_at IS NOT NULL OR d.review_status <> 'pending')
     AND d.sa_id IS DISTINCT FROM v_sa   -- never the target SA itself (rows 7 / 19 need a settled SA distinct from it)
   -- an SA with an active non-admin sa login of its own (primary or linked) first, whatever its period: rows 7 / 19 act as that login (the free-login fallback
   -- below finds none on production), so an older settled SA with a login beats a newer one without; then the latest period, then the lowest sa_id
   ORDER BY EXISTS (SELECT 1 FROM public.profiles p WHERE p.status = 'active' AND 'sa' = ANY (p.roles) AND NOT (p.roles && v_tier)
                       AND (p.id = e.user_id OR p.id = ANY (e.linked_user_ids))) DESC,
            q.start_date DESC, d.sa_id LIMIT 1;
  v_settled_by := coalesce(v_settled_by, v_admin);

  -- ============ 0a-0e: preconditions (asserted, not assumed) =========================================
  v_names := v_names || ('fixture record: ' || format('admin=%s donor=%s sa=%s sa_user=%s other=%s primary_admin_sa=%s window=%s..%s seed=%s settled_sa=%s settled_ts=%s',
      v_admin, v_donor, v_sa, v_sa_user, v_other, v_prim_sa, v_start, v_end, v_seed, v_settled_sa, v_settled_ts));
  v_oks := v_oks || true;

  v_ok := coalesce(v_admin IS NOT NULL AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_admin AND p.status = 'active' AND p.roles && v_tier)
                   AND NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = v_sa AND (e.user_id = v_admin OR v_admin = ANY (e.linked_user_ids))), false);
  v_names := v_names || '0a fixture precondition (a): an active admin-tier login not linked to the target SA'::text;  v_oks := v_oks || v_ok;

  v_ok := coalesce(v_sa IS NOT NULL AND v_sa_user IS NOT NULL AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_sa_user AND p.status = 'active'
                   AND 'sa' = ANY (p.roles) AND NOT (p.roles && v_tier)) AND EXISTS (SELECT 1 FROM public.employees e WHERE e.id = v_sa AND e.user_id = v_sa_user), false);
  v_names := v_names || '0c fixture precondition (c): the SA''s own login is an ''sa'' with no admin-tier role'::text;  v_oks := v_oks || v_ok;

  IF v_admin IS NULL OR v_sa IS NULL THEN
    -- nothing below can run without (a), (c) and a clean SA window: report and stop
    RAISE EXCEPTION '%', 'DRY-RUN-FAILED: ' || array_to_string(ARRAY(SELECT 'FAIL: ' || n FROM unnest(v_names, v_oks) WITH ORDINALITY AS t(n, o, chk_ord) WHERE o IS NOT TRUE ORDER BY chk_ord)
                         || ARRAY(SELECT 'PASS: ' || n FROM unnest(v_names, v_oks) WITH ORDINALITY AS t(n, o, chk_ord) WHERE o ORDER BY chk_ord), E'\n');
  END IF;

  -- 0f: every lock this smoke's TOP-LEVEL statements need on SA employee records, taken ONCE here and held to the ROLLBACK, in two phases (the order of the
  -- locked write RPCs, 20261020100001: per-SA advisory lock FIRST, then the row locks). The SAs: the target SA v_sa; the settled-period SA v_settled_sa (rows
  -- 7, 19f, 19g, M1-g and D-a write to it); the primary-admin SA v_prim_sa (row 5c inserts a Start for it at top level, whose trigger takes its advisory lock) --
  -- each only when it exists and is distinct from the others.
  --   phase 1: the per-SA advisory locks of all of them, in ASCENDING id order (the order of the only multi-SA locker, soundoff_delete_quick_repeats);
  --   phase 2: the employees ROW lock of every SA a top-level statement updates or FK-checks, ascending by id, each at the level its statements need:
  --     FOR NO KEY UPDATE for v_sa (0b links the donor login to it) and v_settled_sa (D-a may link a login no employee holds to it): the level of those UPDATEs;
  --     FOR KEY SHARE for v_prim_sa (row 5c only INSERTs sa_soundoffs / corrections rows for it; the FK check on employees(v_prim_sa) takes FOR KEY SHARE,
  --     which a FOR UPDATE / DELETE / key-column-UPDATE holder blocks). An SA that is two of them is probed once, at the stronger level (NO KEY UPDATE).
  --     A row lock held by a writer that takes no advisory lock (an edit of the employee record, or gm_file_movement's / gm_commit_transition's FOR UPDATE on
  --     employees; the sibling and requests smokes take the advisory lock first, so phase 1 catches them) would otherwise abort those top-level statements with a bare 55P03.
  -- Each lock sits in its own catching sub-block; a lock taken in a sub-block that completes normally stays held by the outer transaction, and the locks at
  -- 12-pre and D-a below are re-entrant. A lock another transaction holds for more than lock_timeout (3 s, 55P03):
  --   * v_sa busy (advisory or row): stops the run NOW with a named FAIL (this row), instead of failing rows 3/4/5/5b one by one (3 s each) and ending in a bare lock timeout;
  --   * v_settled_sa busy: NOT a failure of the target. The settled-period fixture is dropped (v_settled_* := NULL, v_settled_why names the lock and the SA), so
  --     every row that needs it prints its existing GAP line (with the reason) and the verdict is DRY-RUN-OK-WITH-GAPS; the statements that would touch that SA are skipped;
  --   * v_prim_sa busy: NOT a failure of the target either. The primary-admin fixture is dropped (v_prim / v_prim_sa := NULL, v_prim_why names the lock and the SA),
  --     so rows 5c and 19e print their GAP lines (with the reason) and 19g falls back to row 7's Start (or its own GAP).
  --   * one SA that is both v_settled_sa and v_prim_sa and is busy: both fixtures are dropped, each with its own reason.
  v_ok := true;
  v_lock_what := 'per-SA payroll lock (pg_advisory_xact_lock sa_payroll_sa)';
  FOR v_lk IN SELECT DISTINCT x.id FROM unnest(ARRAY[v_sa, v_settled_sa, v_prim_sa]) AS x(id) WHERE x.id IS NOT NULL ORDER BY x.id
  LOOP
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || v_lk::text));
    EXCEPTION WHEN lock_not_available THEN
      IF v_lk = v_sa THEN
        v_ok := false;
        EXIT;
      END IF;
      IF v_lk = v_settled_sa THEN
        v_settled_why := format('the settled-period SA %s was skipped: its %s was held by another transaction for more than 3 s (lock_timeout, 55P03), for example the requests smoke, the sibling smoke or an admin correction of this SA running now; rerun at a quiet time', v_lk, v_lock_what);
        v_settled_sa := NULL;  v_settled_ts := NULL;  v_settled_by := NULL;  v_settled_code := NULL;
      END IF;
      IF v_lk = v_prim_sa THEN
        v_prim_why := format('the primary-admin SA %s was skipped: its %s was held by another transaction for more than 3 s (lock_timeout, 55P03), for example the requests smoke, the sibling smoke or an admin correction of this SA running now; rerun at a quiet time', v_lk, v_lock_what);
        v_prim := NULL;  v_prim_sa := NULL;
      END IF;
    END;
  END LOOP;
  IF v_ok THEN
    FOR v_lk IN SELECT DISTINCT x.id FROM unnest(ARRAY[v_sa, v_settled_sa, v_prim_sa]) AS x(id) WHERE x.id IS NOT NULL ORDER BY x.id
    LOOP
      v_is_settled := coalesce(v_lk = v_settled_sa, false);  v_is_prim := coalesce(v_lk = v_prim_sa, false);
      v_lock_what := CASE WHEN v_lk = v_sa OR v_is_settled THEN 'employees row lock (FOR NO KEY UPDATE)' ELSE 'employees row lock (FOR KEY SHARE)' END;
      BEGIN
        IF v_lk = v_sa OR v_is_settled THEN
          PERFORM 1 FROM public.employees e WHERE e.id = v_lk FOR NO KEY UPDATE;
        ELSE
          PERFORM 1 FROM public.employees e WHERE e.id = v_lk FOR KEY SHARE;
        END IF;
      EXCEPTION WHEN lock_not_available THEN
        IF v_lk = v_sa THEN
          v_ok := false;
          EXIT;
        END IF;
        IF v_is_settled THEN
          v_settled_why := format('the settled-period SA %s was skipped: its %s was held by another transaction for more than 3 s (lock_timeout, 55P03), %s; rerun at a quiet time', v_lk, v_lock_what, CASE WHEN v_lock_what LIKE 'per-SA%' THEN 'for example the requests smoke, the sibling smoke or an admin correction of this SA running now' WHEN v_lock_what LIKE '%KEY SHARE%' THEN 'for example a guard-movement filing for this SA (gm_file_movement / gm_commit_transition lock the employee FOR UPDATE) or a delete of this employee running now' ELSE 'for example an edit of this employee record or a guard-movement filing for this SA (gm_file_movement / gm_commit_transition lock the employee FOR UPDATE) running now' END);
          v_settled_sa := NULL;  v_settled_ts := NULL;  v_settled_by := NULL;  v_settled_code := NULL;
        END IF;
        IF v_is_prim THEN
          v_prim_why := format('the primary-admin SA %s was skipped: its %s was held by another transaction for more than 3 s (lock_timeout, 55P03), %s; rerun at a quiet time', v_lk, v_lock_what, CASE WHEN v_lock_what LIKE 'per-SA%' THEN 'for example the requests smoke, the sibling smoke or an admin correction of this SA running now' WHEN v_lock_what LIKE '%KEY SHARE%' THEN 'for example a guard-movement filing for this SA (gm_file_movement / gm_commit_transition lock the employee FOR UPDATE) or a delete of this employee running now' ELSE 'for example an edit of this employee record or a guard-movement filing for this SA (gm_file_movement / gm_commit_transition lock the employee FOR UPDATE) running now' END);
          v_prim := NULL;  v_prim_sa := NULL;
        END IF;
      END;
    END LOOP;
  END IF;
  v_names := v_names || (CASE WHEN v_ok THEN '0f fixture precondition: the SA''s per-SA payroll lock and employees row lock are free (taken for the whole run)'
                              ELSE format('0f fixture precondition: the SA''s per-SA payroll lock and employees row lock are free -- NOT: the %s of SA %s was held by another transaction for more than 3 s (lock_timeout, 55P03), %s; rerun at a quiet time', v_lock_what, v_sa, CASE WHEN v_lock_what LIKE 'per-SA%' THEN 'for example the requests smoke, the sibling smoke or an admin correction of this SA running now' WHEN v_lock_what LIKE '%KEY SHARE%' THEN 'for example a guard-movement filing for this SA (gm_file_movement / gm_commit_transition lock the employee FOR UPDATE) or a delete of this employee running now' ELSE 'for example an edit of this employee record or a guard-movement filing for this SA (gm_file_movement / gm_commit_transition lock the employee FOR UPDATE) running now' END) END)::text;
  v_oks := v_oks || v_ok;
  IF NOT v_ok THEN
    RAISE EXCEPTION '%', 'DRY-RUN-FAILED: ' || array_to_string(ARRAY(SELECT 'FAIL: ' || n FROM unnest(v_names, v_oks) WITH ORDINALITY AS t(n, o, chk_ord) WHERE o IS NOT TRUE ORDER BY chk_ord)
                         || ARRAY(SELECT 'PASS: ' || n FROM unnest(v_names, v_oks) WITH ORDINALITY AS t(n, o, chk_ord) WHERE o ORDER BY chk_ord), E'\n');
  END IF;

  IF v_donor IS NOT NULL THEN
    BEGIN
      -- one login, one employee (trg_employees_one_holder_per_account): take the donor out of any employee that holds it (rolled back; a no-op when none does)
      UPDATE public.employees SET user_id = CASE WHEN user_id = v_donor THEN NULL ELSE user_id END,
                                  linked_user_ids = array_remove(linked_user_ids, v_donor)
       WHERE user_id = v_donor OR v_donor = ANY (linked_user_ids);
      UPDATE public.employees SET linked_user_ids = array_append(coalesce(linked_user_ids, ARRAY[]::uuid[]), v_donor) WHERE id = v_sa;   -- fixture (b), rolled back
    EXCEPTION WHEN lock_not_available THEN
      v_donor := NULL;   -- the donor's own employee row is held by another transaction: no donor, the GAP below names it
    END;
  END IF;
  IF v_donor IS NOT NULL THEN
    v_ok := EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_donor AND p.roles && v_tier)
            AND EXISTS (SELECT 1 FROM public.employees e WHERE e.id = v_sa AND v_donor = ANY (e.linked_user_ids));
    v_names := v_names || '0b fixture precondition (b): an admin-tier login linked to the target SA (built inside the transaction)'::text;  v_oks := v_oks || v_ok;
  ELSE
    v_gaps := v_gaps + 1;  v_gapl := v_gapl || ('GAP: 0b - no second unrelated admin-tier login (or the employee holding it is locked by another transaction) -> rows 5, 15b not run')::text;
  END IF;
  IF v_other IS NOT NULL THEN
    v_ok := EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_other AND p.status = 'active' AND 'sa' = ANY (p.roles) AND NOT (p.roles && v_tier))
            AND NOT EXISTS (SELECT 1 FROM public.employees x WHERE x.id = v_sa AND (v_other = x.user_id OR v_other = ANY (x.linked_user_ids)));
    v_names := v_names || '0d fixture precondition (d): an unrelated ''sa'' login, no admin-tier role, not linked to the target SA'::text;  v_oks := v_oks || v_ok;
  ELSE
    v_gaps := v_gaps + 1;  v_gapl := v_gapl || ('GAP: 0d - no second SA login -> rows 6, 16 not run')::text;
  END IF;
  v_ok := (SELECT bool_and(pg_has_role(current_user, r, 'member')) FROM unnest(ARRAY['service_role', 'authenticated', 'anon']) r);
  v_names := v_names || '0e the migration owner can SET ROLE service_role / authenticated / anon'::text;  v_oks := v_oks || coalesce(v_ok, false);

  -- the Start S the whole smoke works on (the SA's own login submitted it)
  INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
  VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'start', v_seed) RETURNING id INTO v_s;

  -- ============ service_role: the RPCs ==================================================================
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  SET LOCAL ROLE service_role;

  -- 1: request an add_end for S
  v_state := NULL;
  BEGIN
    INSERT INTO public.sa_soundoff_corrections (sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, target_snapshot)
    SELECT s.sa_id, s.id, 'add_end', v_seed + interval '2 hours', 'role smoke', 'requested', v_admin, public.sa_soundoff_image_ms(s)
      FROM public.sa_soundoffs s WHERE s.id = v_s
    RETURNING id INTO v_c;
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
  END;
  v_names := v_names || ('1 service_role INSERTs a requested add_end row' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE '' END);  v_oks := v_oks || (v_c IS NOT NULL);

  -- 2: fingerprint
  v_fp := public.sa_soundoff_fingerprint(v_sa, ARRAY[v_seed, v_seed + interval '2 hours']);
  v_names := v_names || '2 service_role: sa_soundoff_fingerprint returns non-empty text'::text;  v_oks := v_oks || (coalesce(length(v_fp), 0) > 0);

  -- 3: apply as the unrelated admin
  v_r := NULL;  v_state := NULL;
  BEGIN
    v_r := public.apply_sa_soundoff_correction(v_c, v_admin, v_fp, 'rehearsal');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
  END;
  v_end_row := (v_r ->> 'created_soundoff_id')::uuid;
  v_ok := coalesce(v_r ->> 'status' = 'applied', false)
          AND EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.id = v_end_row AND s.type = 'end' AND s.created_by_correction_id = v_c
                         AND s.submitted_by = v_admin AND s.deleted_at IS NULL)
          AND EXISTS (SELECT 1 FROM public.sa_soundoff_corrections c WHERE c.id = v_c AND c.status = 'applied' AND c.created_soundoff_id = v_end_row);
  v_names := v_names || ('3 service_role: apply (admin a) -> applied, End created with provenance + submitted_by = admin' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
  v_oks := v_oks || v_ok;

  -- 4: revert (fingerprint over before + after + target snapshot instants, as the app computes it)
  SELECT public.sa_soundoff_fingerprint(c.sa_id, ARRAY(SELECT (x.value ->> 'submitted_at')::timestamptz
           FROM jsonb_array_elements(coalesce(c.before, '[]'::jsonb) || coalesce(c.after, '[]'::jsonb) || jsonb_build_array(c.target_snapshot)) x))
    INTO v_fp2 FROM public.sa_soundoff_corrections c WHERE c.id = v_c;
  v_r := NULL;  v_state := NULL;
  BEGIN
    v_r := public.revert_sa_soundoff_correction(v_c, v_admin, v_fp2, 'rehearsal');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
  END;
  v_ok := coalesce(v_r ->> 'status' = 'reverted', false)
          AND EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.id = v_end_row AND s.deleted_at IS NOT NULL)
          AND EXISTS (SELECT 1 FROM public.sa_soundoff_corrections c WHERE c.id = v_c AND c.status = 'reverted' AND c.reverted_by = v_admin);
  v_names := v_names || ('4 service_role: revert -> reverted, the created End soft-deleted' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
  v_oks := v_oks || v_ok;

  -- a fresh requested row on S for the refusal rows (5, 5b, 6). If row 3 failed, the first request is still 'requested'
  -- (one requested row per sound-off): cancel it so the remaining rows still run and the verdict names every failure.
  UPDATE public.sa_soundoff_corrections SET status = 'cancelled' WHERE id = v_c AND status = 'requested';
  INSERT INTO public.sa_soundoff_corrections (sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, target_snapshot)
  SELECT s.sa_id, s.id, 'add_end', v_seed + interval '3 hours', 'role smoke 2', 'requested', v_admin, public.sa_soundoff_image_ms(s)
    FROM public.sa_soundoffs s WHERE s.id = v_s
  RETURNING id INTO v_c2;
  v_fp := public.sa_soundoff_fingerprint(v_sa, ARRAY[v_seed, v_seed + interval '3 hours']);
  SELECT count(*) INTO v_n FROM public.sa_soundoffs WHERE sa_id = v_sa;

  -- 5 / 5b / 6: the actor checks (admin tier BEFORE ownership), nothing written
  FOR rec IN
    SELECT * FROM (VALUES
      ('5 service_role: apply with p_actor = the admin who is linked to the target SA (b)',   v_donor,   'own_record', v_donor IS NOT NULL),
      ('5b service_role: apply with p_actor = the SA''s own non-admin login (c) -> forbidden, not own_record', v_sa_user, 'forbidden',  true),
      ('6 service_role: apply with p_actor = an unrelated SA login (d) -> forbidden',        v_other,   'forbidden',  v_other IS NOT NULL)
    ) AS t(nm, actor, want, runnable)
  LOOP
    IF NOT rec.runnable THEN
      v_gaps := v_gaps + 1;  v_gapl := v_gapl || (('GAP: row ' || split_part(rec.nm, ' ', 1) || ': fixture missing, not run'))::text;
      CONTINUE;
    END IF;
    v_r := NULL;  v_state := NULL;
    BEGIN
      v_r := public.apply_sa_soundoff_correction(v_c2, rec.actor, v_fp, 'rehearsal');
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    END;
    SELECT count(*) INTO v_n2 FROM public.sa_soundoffs WHERE sa_id = v_sa;
    v_names := v_names || (rec.nm || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
    v_oks := v_oks || (coalesce(v_r ->> 'status' = rec.want, false) AND v_n2 = v_n
                        AND EXISTS (SELECT 1 FROM public.sa_soundoff_corrections c WHERE c.id = v_c2 AND c.status = 'requested'));
  END LOOP;

  -- 6b: an INACTIVE admin-tier login must not decide. Prefer a real one (by query); else build one inside the transaction
  -- (flip the donor - or the admin - to inactive, apply, flip back). Admin-tier only, so the role check passes and ONLY the status can refuse.
  SELECT p.id INTO v_inactive FROM public.profiles p WHERE p.status <> 'active' AND p.roles && v_tier ORDER BY p.id LIMIT 1;
  IF v_inactive IS NULL THEN
    v_inactive := coalesce(v_donor, v_admin);
    UPDATE public.profiles SET status = 'inactive' WHERE id = v_inactive;
    v_built := true;
  END IF;
  v_r := NULL;  v_state := NULL;
  BEGIN
    v_r := public.apply_sa_soundoff_correction(v_c2, v_inactive, v_fp, 'rehearsal');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
  END;
  SELECT count(*) INTO v_n2 FROM public.sa_soundoffs WHERE sa_id = v_sa;
  v_names := v_names || ('6b service_role: apply with p_actor = an INACTIVE admin-tier login (' || CASE WHEN v_built THEN 'built in the transaction' ELSE 'real' END
                         || ') -> forbidden, nothing written' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
  v_oks := v_oks || (coalesce(v_r ->> 'status' = 'forbidden', false) AND v_n2 = v_n
                     AND EXISTS (SELECT 1 FROM public.sa_soundoff_corrections c WHERE c.id = v_c2 AND c.status = 'requested'));
  IF v_built THEN UPDATE public.profiles SET status = 'active' WHERE id = v_inactive; END IF;

  -- 5c (optional): the PRIMARY-login variant of own_record, when the database has an admin-tier login that is an employee's user_id
  IF v_prim IS NOT NULL THEN
    INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
    VALUES (v_prim_sa, v_prim, 'on_duty', 'DS', 'start', v_seed) RETURNING id INTO v_s3;
    INSERT INTO public.sa_soundoff_corrections (sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, target_snapshot)
    SELECT s.sa_id, s.id, 'add_end', v_seed + interval '2 hours', 'role smoke 5c', 'requested', v_admin, public.sa_soundoff_image_ms(s)
      FROM public.sa_soundoffs s WHERE s.id = v_s3
    RETURNING id INTO v_c4;
    v_r := NULL;  v_state := NULL;
    BEGIN
      v_r := public.apply_sa_soundoff_correction(v_c4, v_prim, public.sa_soundoff_fingerprint(v_prim_sa, ARRAY[v_seed, v_seed + interval '2 hours']), 'rehearsal');
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    END;
    v_names := v_names || ('5c service_role: apply with p_actor = an admin-tier login that is the SA''s PRIMARY user_id -> own_record' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
    v_oks := v_oks || coalesce(v_r ->> 'status' = 'own_record', false);
  ELSE
    v_gaps := v_gaps + 1;  v_gapl := v_gapl || ('GAP: 5c - ' || coalesce(v_prim_why || ' -> rows 5c and 19e not run', 'no admin-tier login is an employee''s primary user_id (the linked variant, row 5, is covered)'))::text;
  END IF;

  -- 7: a settled DMC refuses (a real SA with a settled window)
  IF v_settled_sa IS NOT NULL THEN
    INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
    VALUES (v_settled_sa, v_settled_by, 'on_duty', 'DS', 'start', v_settled_ts) RETURNING id INTO v_s2;
    INSERT INTO public.sa_soundoff_corrections (sa_id, soundoff_id, kind, reason, status, requested_by, target_snapshot)
    SELECT s.sa_id, s.id, 'trash', 'role smoke 7', 'requested', v_admin, public.sa_soundoff_image_ms(s)
      FROM public.sa_soundoffs s WHERE s.id = v_s2
    RETURNING id INTO v_c3;
    v_r := NULL;  v_state := NULL;
    BEGIN
      v_r := public.apply_sa_soundoff_correction(v_c3, v_admin, public.sa_soundoff_fingerprint(v_settled_sa, ARRAY[v_settled_ts]), 'rehearsal');
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    END;
    v_ok := coalesce(v_r ->> 'status' = 'submitted_window', false) AND coalesce(v_r -> 'periods', '[]'::jsonb) @> to_jsonb(ARRAY[v_settled_code])
            AND EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.id = v_s2 AND s.deleted_at IS NULL AND s.submitted_at = v_settled_ts);
    v_names := v_names || ('7 service_role: trash in a SETTLED window -> submitted_window naming THE settled period (' || coalesce(v_settled_code, '?') || '), the Start unchanged' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
    v_oks := v_oks || v_ok;
  ELSE
    v_gaps := v_gaps + 1;  v_gapl := v_gapl || ('GAP: 7 - ' || coalesce(v_settled_why, 'no settled DMC in any SA window since 2026-05-01') || ' -> row 7 not run')::text;
  END IF;

  -- ============ 19: trash_sa_soundoffs_guarded (migration C), service_role ==================================
  -- two extra duplicate Starts of the same duty in v_sa's clean window; the refusals run first (nothing may be written), the happy path last
  INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
  VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'start', v_seed + interval '1 hour') RETURNING id INTO v_g1;
  INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
  VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'start', v_seed + interval '90 minutes') RETURNING id INTO v_g2;
  SELECT count(*) INTO v_live FROM public.sa_soundoffs WHERE sa_id = v_sa AND deleted_at IS NULL;

  FOR rec IN
    SELECT * FROM (VALUES
      ('19a service_role: trash with p_actor = the SA''s own non-admin login (c) -> forbidden, not own_record', v_sa_user, 'forbidden',  true),
      ('19b service_role: trash with p_actor = an unrelated SA login (d) -> forbidden',                        v_other,   'forbidden',  v_other IS NOT NULL),
      ('19c service_role: trash with p_actor = the admin who is linked to the target SA (b) -> own_record',    v_donor,   'own_record', v_donor IS NOT NULL)
    ) AS t(nm, actor, want, runnable)
  LOOP
    IF NOT rec.runnable THEN
      v_gaps := v_gaps + 1;  v_gapl := v_gapl || (('GAP: row ' || split_part(rec.nm, ' ', 1) || ': fixture missing, not run'))::text;
      CONTINUE;
    END IF;
    v_r := NULL;  v_state := NULL;
    BEGIN
      v_r := public.trash_sa_soundoffs_guarded(rec.actor, v_sa, ARRAY[v_g1], ARRAY[v_seed + interval '1 hour'],
               public.sa_soundoff_fingerprint(v_sa, ARRAY[v_seed + interval '1 hour']), 'rehearsal');
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    END;
    SELECT count(*) INTO v_live2 FROM public.sa_soundoffs WHERE sa_id = v_sa AND deleted_at IS NULL;
    v_names := v_names || (rec.nm || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
    v_oks := v_oks || (coalesce(v_r ->> 'status' = rec.want, false) AND v_live2 = v_live);
  END LOOP;

  -- 19d: an INACTIVE admin-tier login must not trash (same fixture as row 6b: a real one, else the donor/admin flipped inside the transaction)
  IF v_built THEN UPDATE public.profiles SET status = 'inactive' WHERE id = v_inactive; END IF;
  v_r := NULL;  v_state := NULL;
  BEGIN
    v_r := public.trash_sa_soundoffs_guarded(v_inactive, v_sa, ARRAY[v_g1], ARRAY[v_seed + interval '1 hour'],
             public.sa_soundoff_fingerprint(v_sa, ARRAY[v_seed + interval '1 hour']), 'rehearsal');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
  END;
  SELECT count(*) INTO v_live2 FROM public.sa_soundoffs WHERE sa_id = v_sa AND deleted_at IS NULL;
  v_names := v_names || ('19d service_role: trash with p_actor = an INACTIVE admin-tier login (' || CASE WHEN v_built THEN 'built in the transaction' ELSE 'real' END
                         || ') -> forbidden, nothing written' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
  v_oks := v_oks || (coalesce(v_r ->> 'status' = 'forbidden', false) AND v_live2 = v_live);
  IF v_built THEN UPDATE public.profiles SET status = 'active' WHERE id = v_inactive; END IF;

  -- 19e: the PRIMARY-login variant of own_record (row 5c's fixture)
  IF v_prim IS NOT NULL THEN
    v_r := NULL;  v_state := NULL;
    BEGIN
      v_r := public.trash_sa_soundoffs_guarded(v_prim, v_prim_sa, ARRAY[v_s3], ARRAY[v_seed], public.sa_soundoff_fingerprint(v_prim_sa, ARRAY[v_seed]), 'rehearsal');
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    END;
    v_names := v_names || ('19e service_role: trash with p_actor = an admin-tier login that is the SA''s PRIMARY user_id -> own_record, the Start stays live' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
    v_oks := v_oks || (coalesce(v_r ->> 'status' = 'own_record', false) AND EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.id = v_s3 AND s.deleted_at IS NULL));
  ELSE
    v_gaps := v_gaps + 1;  v_gapl := v_gapl || ('GAP: 19e - ' || coalesce(v_prim_why || ' -> row 19e not run', 'no admin-tier login is an employee''s primary user_id (the linked variant, 19c, is covered)'))::text;
  END IF;

  -- 19f: a settled DMC refuses a guarded trash for the admin too (row 7's SA and Start)
  IF v_settled_sa IS NOT NULL THEN
    v_r := NULL;  v_state := NULL;
    BEGIN
      v_r := public.trash_sa_soundoffs_guarded(v_admin, v_settled_sa, ARRAY[v_s2], ARRAY[v_settled_ts],
               public.sa_soundoff_fingerprint(v_settled_sa, ARRAY[v_settled_ts]), 'rehearsal');
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    END;
    v_ok := coalesce(v_r ->> 'status' = 'submitted_window', false) AND coalesce(v_r -> 'periods', '[]'::jsonb) @> to_jsonb(ARRAY[v_settled_code])
            AND EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.id = v_s2 AND s.deleted_at IS NULL);
    v_names := v_names || ('19f service_role: guarded trash in a SETTLED window -> submitted_window naming THE settled period (' || coalesce(v_settled_code, '?') || '), the Start stays live' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
    v_oks := v_oks || v_ok;
  ELSE
    v_gaps := v_gaps + 1;  v_gapl := v_gapl || ('GAP: 19f - ' || coalesce(v_settled_why, 'no settled DMC in any SA window since 2026-05-01') || ' -> row 19f not run')::text;
  END IF;

  -- 19g: an id of ANOTHER SA is refused (invalid / ids) and neither row is touched
  -- the foreign row: row 5c's Start (its SA is never v_sa), else row 7's Start when that SA is not v_sa
  IF v_s3 IS NOT NULL OR (v_s2 IS NOT NULL AND v_settled_sa <> v_sa) THEN
    v_r := NULL;  v_state := NULL;
    BEGIN
      v_r := public.trash_sa_soundoffs_guarded(v_admin, v_sa, ARRAY[v_g1, coalesce(v_s3, v_s2)], ARRAY[v_seed + interval '1 hour', v_seed],
               public.sa_soundoff_fingerprint(v_sa, ARRAY[v_seed + interval '1 hour', v_seed]), 'rehearsal');
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    END;
    v_names := v_names || ('19g service_role: guarded trash naming a row of ANOTHER SA -> invalid / ids, both rows stay live' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
    v_oks := v_oks || (coalesce(v_r ->> 'status' = 'invalid' AND v_r ->> 'detail' = 'ids', false)
                       AND EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.id = v_g1 AND s.deleted_at IS NULL)
                       AND EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.id = coalesce(v_s3, v_s2) AND s.deleted_at IS NULL));
  ELSE
    v_gaps := v_gaps + 1;  v_gapl := v_gapl || ('GAP: 19g - no row of another SA available (rows 5c and 7 both skipped, or row 7 is the same SA)' || coalesce(' [row 7: ' || v_settled_why || ']', '') || coalesce(' [row 5c: ' || v_prim_why || ']', '') || ' -> row 19g not run')::text;
  END IF;

  -- 19h: the happy path - two duplicate Starts trashed by an unrelated active admin; stamps set, siblings untouched
  v_r := NULL;  v_state := NULL;
  BEGIN
    v_r := public.trash_sa_soundoffs_guarded(v_admin, v_sa, ARRAY[v_g1, v_g2], ARRAY[v_seed + interval '1 hour', v_seed + interval '90 minutes'],
             public.sa_soundoff_fingerprint(v_sa, ARRAY[v_seed + interval '1 hour', v_seed + interval '90 minutes']), 'rehearsal');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
  END;
  SELECT count(*) INTO v_live2 FROM public.sa_soundoffs WHERE sa_id = v_sa AND deleted_at IS NULL;
  v_ok := coalesce(v_r ->> 'status' = 'trashed' AND (v_r ->> 'count')::int = 2 AND jsonb_array_length(v_r -> 'windows') >= 1, false)
          AND (SELECT count(*) FROM public.sa_soundoffs s WHERE s.id IN (v_g1, v_g2) AND s.deleted_at IS NOT NULL AND s.deleted_by = v_admin AND s.last_edited_by = v_admin AND s.updated_at IS NOT NULL) = 2
          AND v_live2 = v_live - 2
          AND EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.id = v_s AND s.deleted_at IS NULL);
  v_names := v_names || ('19h service_role: guarded trash (admin a) of two duplicate Starts -> trashed, count 2, deleted_by / last_edited_by = admin, siblings live' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
  v_oks := v_oks || v_ok;

  -- 19i: the same ids again -> invalid / ids (they are no longer live), nothing more is written (md5 of every row of the SA before and after)
  SELECT md5(coalesce(string_agg(s::text, E'\n' ORDER BY s.id), '')) INTO v_fp2 FROM public.sa_soundoffs s WHERE s.sa_id = v_sa;
  v_r := NULL;  v_state := NULL;
  BEGIN
    v_r := public.trash_sa_soundoffs_guarded(v_admin, v_sa, ARRAY[v_g1, v_g2], ARRAY[v_seed + interval '1 hour', v_seed + interval '90 minutes'],
             public.sa_soundoff_fingerprint(v_sa, ARRAY[v_seed + interval '1 hour', v_seed + interval '90 minutes']), 'rehearsal');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
  END;
  v_names := v_names || ('19i service_role: the same guarded trash again -> invalid / ids' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
  v_oks := v_oks || (coalesce(v_r ->> 'status' = 'invalid' AND v_r ->> 'detail' = 'ids', false)
                     AND v_fp2 = (SELECT md5(coalesce(string_agg(s::text, E'\n' ORDER BY s.id), '')) FROM public.sa_soundoffs s WHERE s.sa_id = v_sa));

  -- 19j: an argument error raises 22023 (here: 11 ids), nothing written
  v_r := NULL;  v_state := NULL;  v_msg := NULL;
  BEGIN
    v_r := public.trash_sa_soundoffs_guarded(v_admin, v_sa, ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 11)), ARRAY[v_seed], 'x', 'rehearsal');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
  END;
  v_names := v_names || ('19j service_role: guarded trash with 11 ids raises 22023' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [NO error: %s]', v_r) END);
  v_oks := v_oks || (v_state = '22023');

  -- 8: the provenance guard lets the service role move a time
  v_state := NULL;  v_rc := NULL;
  BEGIN
    UPDATE public.sa_soundoffs SET submitted_at = submitted_at + interval '1 minute' WHERE id = v_s;
    GET DIAGNOSTICS v_rc = ROW_COUNT;
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
  END;
  v_names := v_names || ('8 service_role: UPDATE sa_soundoffs.submitted_at is allowed (guard bypass)' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE '' END);
  v_oks := v_oks || (v_state IS NULL AND v_rc = 1);
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);

  -- ============ denials: authenticated and anon cannot reach the RPCs or the table verbs ===============
  FOR rec IN
    SELECT * FROM (VALUES
      ('9a authenticated cannot EXECUTE apply_sa_soundoff_correction',     'authenticated', v_admin::text, format('SELECT public.apply_sa_soundoff_correction(%L, %L, %L, %L)', v_c2, v_admin, 'x', 'x'), '42501', 'permission denied for function apply_sa_soundoff_correction'),
      ('9b authenticated cannot EXECUTE revert_sa_soundoff_correction',    'authenticated', v_admin::text, format('SELECT public.revert_sa_soundoff_correction(%L, %L, %L, %L)', v_c, v_admin, 'x', 'x'),  '42501', 'permission denied for function revert_sa_soundoff_correction'),
      ('9c authenticated cannot EXECUTE sa_correction_windows',            'authenticated', v_admin::text, 'SELECT * FROM public.sa_correction_windows(ARRAY[now()])',                                 '42501', 'permission denied for function sa_correction_windows'),
      ('9d authenticated cannot EXECUTE sa_soundoff_fingerprint',          'authenticated', v_admin::text, format('SELECT public.sa_soundoff_fingerprint(%L, ARRAY[now()])', v_sa),                    '42501', 'permission denied for function sa_soundoff_fingerprint'),
      ('9e authenticated cannot EXECUTE sa_soundoff_image',                'authenticated', v_admin::text, 'SELECT public.sa_soundoff_image(NULL::public.sa_soundoffs)',                                '42501', 'permission denied for function sa_soundoff_image'),
      ('9f authenticated cannot EXECUTE sa_soundoff_image_ms',             'authenticated', v_admin::text, 'SELECT public.sa_soundoff_image_ms(NULL::public.sa_soundoffs)',                             '42501', 'permission denied for function sa_soundoff_image_ms'),
      ('9g authenticated cannot EXECUTE sa_correction_settled_periods',    'authenticated', v_admin::text, format('SELECT public.sa_correction_settled_periods(%L, ARRAY[now()])', v_sa),               '42501', 'permission denied for function sa_correction_settled_periods'),
      ('9h authenticated cannot EXECUTE sa_correction_actor_status',       'authenticated', v_admin::text, format('SELECT public.sa_correction_actor_status(%L, %L)', v_admin, v_sa),                   '42501', 'permission denied for function sa_correction_actor_status'),
      -- 10a: the 4a state was a missing INSERT grant ("permission denied for table"). PR 4b M-1 (20261014140000) grants INSERT and adds the SA-only
      -- policy, so an ADMIN session's incomplete INSERT is now refused by RLS. The full request-policy proof is sa-correction-requests-role-smoke.sql.
      ('10a authenticated (admin) INSERT into sa_soundoff_corrections is refused by RLS (M-1 state)', 'authenticated', v_admin::text, 'INSERT INTO public.sa_soundoff_corrections (id) VALUES (gen_random_uuid())', '42501', 'new row violates row-level security policy for table "sa_soundoff_corrections"'),
      ('10b authenticated cannot UPDATE sa_soundoff_corrections',          'authenticated', v_admin::text, 'UPDATE public.sa_soundoff_corrections SET reason = reason',                                 '42501', 'permission denied for table sa_soundoff_corrections'),
      ('10c authenticated cannot DELETE from sa_soundoff_corrections',     'authenticated', v_admin::text, 'DELETE FROM public.sa_soundoff_corrections',                                                '42501', 'permission denied for table sa_soundoff_corrections'),
      ('17a anon cannot SELECT sa_soundoff_corrections',                   'anon',          NULL::text,    'SELECT count(*) FROM public.sa_soundoff_corrections',                                       '42501', 'permission denied for table sa_soundoff_corrections'),
      ('17b anon cannot EXECUTE apply_sa_soundoff_correction',             'anon',          NULL::text,    format('SELECT public.apply_sa_soundoff_correction(%L, %L, %L, %L)', v_c2, v_admin, 'x', 'x'), '42501', 'permission denied for function apply_sa_soundoff_correction'),
      ('19k authenticated cannot EXECUTE trash_sa_soundoffs_guarded',      'authenticated', v_admin::text, format('SELECT public.trash_sa_soundoffs_guarded(%L, %L, ARRAY[%L]::uuid[], ARRAY[now()], %L, %L)', v_admin, v_sa, v_s, 'x', 'x'), '42501', 'permission denied for function trash_sa_soundoffs_guarded'),
      ('19l anon cannot EXECUTE trash_sa_soundoffs_guarded',               'anon',          NULL::text,    format('SELECT public.trash_sa_soundoffs_guarded(%L, %L, ARRAY[%L]::uuid[], ARRAY[now()], %L, %L)', v_admin, v_sa, v_s, 'x', 'x'), '42501', 'permission denied for function trash_sa_soundoffs_guarded')
    ) AS t(nm, rl, sub, stmt, want_state, want_text)
  LOOP
    PERFORM set_config('request.jwt.claims', CASE WHEN rec.rl = 'anon' THEN '{"role":"anon"}'
                                                  ELSE jsonb_build_object('sub', rec.sub, 'role', 'authenticated')::text END, true);
    EXECUTE format('SET LOCAL ROLE %I', rec.rl);
    v_state := NULL;  v_msg := NULL;
    BEGIN
      EXECUTE rec.stmt;
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    END;
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', '', true);
    v_names := v_names || (rec.nm || CASE WHEN v_state IS NOT NULL THEN format(' [got %s %s]', v_state, v_msg) ELSE ' [got NO error]' END);
    v_oks := v_oks || (v_state = rec.want_state AND position(rec.want_text IN coalesce(v_msg, '')) > 0);
  END LOOP;

  -- ============ the provenance guard under a real authenticated session ================================
  -- 11: a signed-in admin (policy admits admins) / else the SA owner must hit the GUARD text (SQLSTATE alone cannot tell it from a missing grant)
  v_db := NOT has_table_privilege('authenticated', 'public.sa_soundoffs', 'UPDATE');
  FOR rec IN SELECT * FROM (VALUES ('admin a', v_admin), ('the SA owner (c)', v_sa_user)) AS t(who, uid) LOOP
    EXIT WHEN v_guard_hit OR v_db;
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', rec.uid, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    v_state := NULL;  v_msg := NULL;
    BEGIN
      UPDATE public.sa_soundoffs SET submitted_at = submitted_at + interval '1 minute' WHERE id = v_s;
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    END;
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', '', true);
    IF v_state = '42501' AND position('time and owner can only be changed through a payroll correction' IN coalesce(v_msg, '')) > 0 THEN
      v_guard_hit := true;
      v_names := v_names || ('11 authenticated (' || rec.who || '): UPDATE submitted_at hits the provenance guard text');  v_oks := v_oks || true;
    END IF;
  END LOOP;
  IF v_db THEN
    -- D-b: a session client cannot reach the guard at all (the privilege is gone); the guard still covers service_role's own path (row 8) and the denial is asserted in rows 12a and D-b below
    v_names := v_names || '11 (D-b state) authenticated holds no UPDATE on sa_soundoffs, so the provenance guard is not reachable from a session; the denial is asserted in 12a and the D-b rows'::text;  v_oks := v_oks || true;
  ELSIF NOT v_guard_hit THEN
    v_names := v_names || '11 provenance guard not exercised: neither the admin nor the SA owner reached it (UPDATE policy denied both, or the guard is missing)'::text;  v_oks := v_oks || false;
  END IF;

  -- #3224: rows 13 / 12c (and D-a rows 1-6, 18, 20 below) file as the SA's own login at now(), the instant the trigger judges, NOT at v_seed: the fixture pick only
  -- proved v_seed's window unsettled. A settled period at now() would refuse them with sa_settled_window, a false FAIL, so it is a named GAP (missing data).
  IF to_regprocedure('public.sa_manila_period_settled(uuid, timestamptz)') IS NOT NULL THEN
    v_now_open := public.sa_manila_period_settled(v_sa, now()) IS NULL;
  END IF;
  -- the migration is decided from the catalog, never from the behaviour 12b probes (an unexpected error then shows as a FAIL, not as 'not applied')
  v_inst := coalesce((SELECT position('60 seconds' IN p.prosrc) > 0 FROM pg_proc p WHERE p.oid = to_regprocedure('public.enforce_sa_soundoff_provenance()')), false);

  -- 13 and 12b insert an End as the SA's own login, so the fixture Start S must be the open Start for BOTH checks of the insert trigger
  -- (a_sa_soundoff_end_open_start), and the fixture slot only keeps seed -1h..+7h clean:
  --   * "End needs an open Start" reads the SA's LATEST live Start of all time, closed if any live End is later: a real closed duty past
  --     seed + 7h refused both with sa_end_start_changed (the 11a flaw of sa-correction-requests-role-smoke.sql, prod rehearsal 2026-11-06);
  --   * the overnight rule pairs the End like the duty engine (sa_engine_open_start_at): the FIRST of several Starts within 24 h stays open,
  --     so a real un-Ended Start the evening before the slot, in a settled period, refused both with sa_settled_window.
  -- Moving the rows after the SA's latest sound-off instead (11a's fix) could land them in a LATER settled period. So, like the D-a section
  -- below, every other live row of the SA is trashed under the txid-bound owner override (a settled-period row refuses otherwise): S is the
  -- SA's only live row and 13 / 12b stay in v_seed's unsettled window. Rolled back with everything else; nothing below reads those rows
  -- (12a / 13 / 12b touch only S, M1 counts include trashed rows and inserts its own, rows 14-18 read corrections, D-a trashes every live row).
  -- the per-SA advisory lock FIRST, then the row locks, the order of the locked write RPCs (20261020100001: 1) per-SA advisory lock, then FOR UPDATE): trashing real rows
  -- before it would invert the order against a concurrent admin edit / apply for this SA (a deadlock). Held to the ROLLBACK; already held
  -- since row 0f at the top (the lock is re-entrant), so this only makes it explicit.
  PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || v_sa::text));
  PERFORM set_config('eaglewatch.sa_settled_override', txid_current()::text, true);
  UPDATE public.sa_soundoffs SET deleted_at = now(), deleted_by = v_admin
   WHERE sa_id = v_sa AND deleted_at IS NULL AND id <> v_s;
  PERFORM set_config('eaglewatch.sa_settled_override', '', true);
  -- the premise of 13 / 12b, asserted (not assumed): a drift shows here by name, not as a puzzling refusal on 13 or 12b
  SELECT count(*) INTO v_n FROM public.sa_soundoffs WHERE sa_id = v_sa AND deleted_at IS NULL;
  v_names := v_names || format('12-pre fixture precondition: the fixture Start is the SA''s only live sound-off before 13 / 12b [live rows %s]', v_n);
  v_oks := v_oks || (v_n = 1 AND EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.id = v_s AND s.deleted_at IS NULL));

  -- 12: the guard does not over-block: an own-row edit of a free column, and an own INSERT with an explicit submitted_at (offline replay)
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_sa_user, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_state := NULL;  v_msg := NULL;  v_rc := NULL;
  BEGIN
    UPDATE public.sa_soundoffs SET updated_at = now() WHERE id = v_s;
    GET DIAGNOSTICS v_rc = ROW_COUNT;
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
  END;
  IF v_db THEN
    v_names := v_names || ('12a (D-b state) authenticated (SA owner): UPDATE updated_at on the own row is refused by the privilege' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE ' [got NO error]' END);
    v_oks := v_oks || (v_state = '42501' AND position('permission denied for table sa_soundoffs' IN coalesce(v_msg, '')) > 0);
  ELSE
    v_names := v_names || ('12a authenticated (SA owner): UPDATE updated_at on the own row is allowed' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE '' END);  v_oks := v_oks || (v_state IS NULL AND v_rc = 1);
  END IF;
  -- 13: nobody can forge the "Added by correction" badge. Runs BEFORE 12b on purpose: since FU-1 (a_sa_soundoff_end_open_start) an SA End needs an
  -- OPEN Start and 12b's End closes the fixture Start; while it is still open the End reaches the provenance guard, which refuses it.
  IF v_now_open THEN
  v_state := NULL;  v_msg := NULL;
  BEGIN
    INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at, created_by_correction_id)
    VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'end', now(), v_c);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
  END;
  v_names := v_names || ('13 authenticated: INSERT with created_by_correction_id is refused by the guard' || CASE WHEN v_state IS NOT NULL THEN format(' [got %s %s]', v_state, v_msg) ELSE ' [got NO error]' END);
  v_oks := v_oks || (v_state = '42501' AND position('created_by_correction_id is set by payroll corrections only' IN coalesce(v_msg, '')) > 0);
  ELSE
    v_gaps := v_gaps + 1;  v_gapl := v_gapl || ('GAP: 13, 12c - the SA''s Manila payroll period at the filing instant (now) is settled, so an own insert would be refused with sa_settled_window -> rows 13 and 12c not run')::text;
  END IF;
  -- #3224 (20270124110100): an own filing takes the server's time. Before that migration the explicit past time is ACCEPTED and its End would close the fixture Start S
  -- that 12c needs, so without the migration (decided from the catalog above, never from this probe's outcome) the probe is not run and prints a GAP.
  IF v_inst THEN
    v_state := NULL;  v_msg := NULL;
    BEGIN
      INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
      VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'end', v_seed + interval '5 hours');
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    END;
    v_names := v_names || ('12b authenticated (SA owner): INSERT of an own sound-off with an explicit past submitted_at is refused 42501' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE ' [got NO error]' END);
    v_oks := v_oks || (v_state = '42501' AND position('A sound-off''s time is set when it is filed' IN coalesce(v_msg, '')) > 0);
  ELSE
    v_gaps := v_gaps + 1;  v_gapl := v_gapl || ('GAP: 12b - migration 20270124110100 (own sound-off filing time) is not applied here -> the explicit-time refusal is not run')::text;
  END IF;
  IF v_now_open THEN   -- (the GAP of 13 / 12c is printed at row 13)
    v_state := NULL;  v_msg := NULL;
    BEGIN
      INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type)
      VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'end');
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    END;
    v_names := v_names || ('12c authenticated (SA owner): INSERT of an own sound-off with the default time is allowed' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE '' END);  v_oks := v_oks || (v_state IS NULL);
  END IF;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);

  -- ============ M1 (20261029100000): approve with a DIFFERENT time (apply_sa_soundoff_correction_adjusted) ===============
  -- Targets: Starts at v_seed+4h (v_ms: request End 4h45, reviewer 5h30), v_seed+6h (v_ms2: request End 6h30, unchanged), v_seed+3h30 (v_ms3: a TRASH
  -- request for the table CHECK row). All strictly inside the "clean" slot (nothing from v_seed-1h to v_seed+7h) and clear of rows 3/12b/19.
  v_m1 := to_regprocedure('public.apply_sa_soundoff_correction_adjusted(uuid, uuid, text, text, timestamptz)') IS NOT NULL
          AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.sa_soundoff_corrections'::regclass AND attname = 'reviewer_proposed_at' AND NOT attisdropped);
  IF NOT v_m1 THEN
    v_gaps := v_gaps + 1;  v_gapl := v_gapl || ('GAP: M1 rows - migration 20261029100000 (sa_correction_reviewer_time) is not applied here -> approve-with-a-different-time rows not run')::text;
  ELSE
  BEGIN
    INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'start', v_seed + interval '4 hours') RETURNING id INTO v_ms;
    INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'start', v_seed + interval '6 hours') RETURNING id INTO v_ms2;
    INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'start', v_seed + interval '3 hours 30 minutes') RETURNING id INTO v_ms3;
    INSERT INTO public.sa_soundoff_corrections (sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, target_snapshot)
    SELECT s.sa_id, s.id, 'add_end', v_seed + interval '4 hours 45 minutes', 'role smoke M1', 'requested', v_admin, public.sa_soundoff_image_ms(s) FROM public.sa_soundoffs s WHERE s.id = v_ms RETURNING id INTO v_mc;
    INSERT INTO public.sa_soundoff_corrections (sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, target_snapshot)
    SELECT s.sa_id, s.id, 'add_end', v_seed + interval '6 hours 30 minutes', 'role smoke M1 unchanged', 'requested', v_admin, public.sa_soundoff_image_ms(s) FROM public.sa_soundoffs s WHERE s.id = v_ms2 RETURNING id INTO v_mc2;
    INSERT INTO public.sa_soundoff_corrections (sa_id, soundoff_id, kind, reason, status, requested_by, target_snapshot)
    SELECT s.sa_id, s.id, 'trash', 'role smoke M1 trash', 'requested', v_admin, public.sa_soundoff_image_ms(s) FROM public.sa_soundoffs s WHERE s.id = v_ms3 RETURNING id INTO v_mc3;
    IF v_settled_sa IS NOT NULL THEN   -- owner inserts (a settled period): a Start inside it + a request whose EDITED time stays inside it
      INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (v_settled_sa, v_settled_by, 'on_duty', 'DS', 'start', v_settled_ts) RETURNING id INTO v_ms4;
      INSERT INTO public.sa_soundoff_corrections (sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, target_snapshot)
      SELECT s.sa_id, s.id, 'add_end', v_settled_ts + interval '2 hours', 'role smoke M1 settled', 'requested', v_admin, public.sa_soundoff_image_ms(s) FROM public.sa_soundoffs s WHERE s.id = v_ms4 RETURNING id INTO v_mc4;
    END IF;
    PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
    SET LOCAL ROLE service_role;
    v_mfp := public.sa_soundoff_fingerprint(v_sa, ARRAY[v_seed + interval '4 hours', v_seed + interval '5 hours 30 minutes']);
    SELECT count(*) INTO v_n FROM public.sa_soundoffs WHERE sa_id = v_sa;

    -- M1-a..d: refusals first (nothing written, request still waiting, NO reviewer time stored)
    FOR rec IN
      SELECT * FROM (VALUES
        ('M1-a service_role: changed time with NO note -> invalid / note_required',            v_admin,    NULL::text, v_mfp,    'invalid',   'note_required',       true),
        ('M1-a2 service_role: changed time with a BLANK note -> invalid / note_required',      v_admin,    '   ',      v_mfp,    'invalid',   'note_required',       true),
        ('M1-b service_role: stale fingerprint -> conflict / sound-offs changed',              v_admin,    'n',        'stale',  'conflict',  'sound-offs changed',  true),
        ('M1-c service_role: p_actor = the SA''s own non-admin login -> forbidden',            v_sa_user,  'n',        v_mfp,    'forbidden', NULL,                  true),
        ('M1-d service_role: p_actor = the admin linked to the SA -> own_record',              v_donor,    'n',        v_mfp,    'own_record', NULL,                 v_donor IS NOT NULL)
      ) AS t(nm, actor, note, fp, want, det, runnable)
    LOOP
      IF NOT rec.runnable THEN
        v_gaps := v_gaps + 1;  v_gapl := v_gapl || (('GAP: row ' || split_part(rec.nm, ' ', 1) || ': fixture missing, not run'))::text;
        CONTINUE;
      END IF;
      v_r := NULL;  v_state := NULL;
      BEGIN
        v_r := public.apply_sa_soundoff_correction_adjusted(v_mc, rec.actor, rec.fp, rec.note, v_seed + interval '5 hours 30 minutes');
      EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
      END;
      SELECT count(*) INTO v_n2 FROM public.sa_soundoffs WHERE sa_id = v_sa;
      v_names := v_names || (rec.nm || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
      v_oks := v_oks || (coalesce(v_r ->> 'status' = rec.want, false) AND (rec.det IS NULL OR v_r ->> 'detail' = rec.det) AND v_n2 = v_n
                         AND EXISTS (SELECT 1 FROM public.sa_soundoff_corrections c WHERE c.id = v_mc AND c.status = 'requested' AND c.reviewer_proposed_at IS NULL));
    END LOOP;

    -- M1-e: the adjusted apply (SA asked 4h45, reviewer 5h30, with a note)
    v_r := NULL;  v_state := NULL;
    BEGIN
      v_r := public.apply_sa_soundoff_correction_adjusted(v_mc, v_admin, v_mfp, 'rehearsal: logbook', v_seed + interval '5 hours 30 minutes');
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    END;
    v_end_row := (v_r ->> 'created_soundoff_id')::uuid;
    v_ok := coalesce(v_r ->> 'status' = 'applied' AND v_r -> 'adjusted' = 'true'::jsonb, false)
            AND EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.id = v_end_row AND s.type = 'end' AND s.submitted_at = v_seed + interval '5 hours 30 minutes'
                           AND s.created_by_correction_id = v_mc AND s.submitted_by = v_admin)
            AND EXISTS (SELECT 1 FROM public.sa_soundoff_corrections c WHERE c.id = v_mc AND c.status = 'applied' AND c.proposed_at = v_seed + interval '4 hours 45 minutes'
                           AND c.reviewer_proposed_at = v_seed + interval '5 hours 30 minutes' AND c.decision_note = 'rehearsal: logbook' AND c.decided_by = v_admin);
    v_names := v_names || ('M1-e service_role: adjusted apply -> applied, End at the REVIEWER time, proposed_at kept, reviewer_proposed_at + note + actor stamped' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
    v_oks := v_oks || v_ok;

    -- M1-f: an UNCHANGED time (note NULL) behaves like the plain apply
    v_r := NULL;  v_state := NULL;
    BEGIN
      v_r := public.apply_sa_soundoff_correction_adjusted(v_mc2, v_admin, public.sa_soundoff_fingerprint(v_sa, ARRAY[v_seed + interval '6 hours', v_seed + interval '6 hours 30 minutes']),
                                                          NULL, v_seed + interval '6 hours 30 minutes');
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    END;
    v_ok := coalesce(v_r ->> 'status' = 'applied' AND v_r -> 'adjusted' = 'false'::jsonb, false)
            AND EXISTS (SELECT 1 FROM public.sa_soundoff_corrections c WHERE c.id = v_mc2 AND c.status = 'applied' AND c.reviewer_proposed_at IS NULL AND c.decision_note IS NULL)
            AND EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.created_by_correction_id = v_mc2 AND s.submitted_at = v_seed + interval '6 hours 30 minutes');
    v_names := v_names || ('M1-f service_role: unchanged time (note NULL) -> applied exactly like the plain apply, reviewer_proposed_at stays NULL' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
    v_oks := v_oks || v_ok;

    -- M1-g: the EDITED time stays inside a settled period -> submitted_window naming it, nothing written
    IF v_mc4 IS NOT NULL THEN
      SELECT count(*) INTO v_n FROM public.sa_soundoffs WHERE sa_id = v_settled_sa;
      v_r := NULL;  v_state := NULL;
      BEGIN
        v_r := public.apply_sa_soundoff_correction_adjusted(v_mc4, v_admin, public.sa_soundoff_fingerprint(v_settled_sa, ARRAY[v_settled_ts, v_settled_ts + interval '3 hours']),
                                                            'rehearsal', v_settled_ts + interval '3 hours');
      EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
      END;
      SELECT count(*) INTO v_n2 FROM public.sa_soundoffs WHERE sa_id = v_settled_sa;
      v_ok := coalesce(v_r ->> 'status' = 'submitted_window', false) AND coalesce(v_r -> 'periods', '[]'::jsonb) @> to_jsonb(ARRAY[v_settled_code]) AND v_n2 = v_n
              AND EXISTS (SELECT 1 FROM public.sa_soundoff_corrections c WHERE c.id = v_mc4 AND c.status = 'requested' AND c.reviewer_proposed_at IS NULL);
      v_names := v_names || ('M1-g service_role: adjusted time inside a SETTLED period (' || coalesce(v_settled_code, '?') || ') -> submitted_window, nothing written, no reviewer time' || CASE WHEN v_state IS NOT NULL THEN format(' [%s %s]', v_state, v_msg) ELSE format(' [%s]', v_r) END);
      v_oks := v_oks || v_ok;
    ELSE
      v_gaps := v_gaps + 1;  v_gapl := v_gapl || ('GAP: M1-g - ' || coalesce(v_settled_why, 'no settled DMC in any SA window since 2026-05-01') || ' -> row M1-g not run')::text;
    END IF;

    -- M1-h: the table CHECK refuses a reviewer time on a TRASH request (no proposed_at), even for service_role
    v_state := NULL;  v_msg := NULL;
    BEGIN
      UPDATE public.sa_soundoff_corrections SET reviewer_proposed_at = v_seed WHERE id = v_mc3;
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    END;
    v_names := v_names || ('M1-h service_role: reviewer_proposed_at on a waiting trash request -> check violation' || CASE WHEN v_state IS NOT NULL THEN format(' [got %s %s]', v_state, v_msg) ELSE ' [got NO error]' END);
    v_oks := v_oks || (v_state = '23514' AND position('sa_soundoff_corrections_reviewer_time_decided' IN coalesce(v_msg, '')) > 0);
    RESET ROLE;

    -- M1-i: no session role may EXECUTE the function
    FOR rec IN SELECT * FROM (VALUES ('M1-i authenticated cannot EXECUTE apply_sa_soundoff_correction_adjusted', 'authenticated', v_admin::text),
                                     ('M1-i2 anon cannot EXECUTE apply_sa_soundoff_correction_adjusted', 'anon', NULL::text)) AS t(nm, rl, sub)
    LOOP
      PERFORM set_config('request.jwt.claims', CASE rec.rl WHEN 'authenticated' THEN jsonb_build_object('sub', rec.sub, 'role', 'authenticated')::text ELSE '{"role":"anon"}' END, true);
      EXECUTE format('SET LOCAL ROLE %I', rec.rl);
      v_state := NULL;  v_msg := NULL;
      BEGIN
        PERFORM public.apply_sa_soundoff_correction_adjusted(v_mc3, v_admin, 'x', 'n', now());
      EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
      END;
      RESET ROLE;
      PERFORM set_config('request.jwt.claims', '', true);
      v_names := v_names || (rec.nm || CASE WHEN v_state IS NOT NULL THEN format(' [got %s %s]', v_state, v_msg) ELSE ' [got NO error]' END);
      v_oks := v_oks || (v_state = '42501' AND position('permission denied for function apply_sa_soundoff_correction_adjusted' IN coalesce(v_msg, '')) > 0);
    END LOOP;

    -- M1-j: an SA SESSION cannot set reviewer_proposed_at: the insert fails on the table CHECK (23514)
    IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoff_corrections' AND policyname = 'sa_soundoff_corrections: sa requests own') THEN
      PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_sa_user, 'role', 'authenticated')::text, true);
      SET LOCAL ROLE authenticated;
      v_state := NULL;  v_msg := NULL;
      BEGIN
        INSERT INTO public.sa_soundoff_corrections (sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, requested_at, target_snapshot, reviewer_proposed_at)
        VALUES (v_sa, v_ms, 'add_end', v_seed + interval '5 hours 10 minutes', 'M1 session', 'requested', v_sa_user, now(), jsonb_build_object('id', v_ms), v_seed + interval '5 hours 20 minutes');
      EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
      END;
      RESET ROLE;
      PERFORM set_config('request.jwt.claims', '', true);
      v_names := v_names || ('M1-j authenticated (SA owner): INSERT of a request carrying reviewer_proposed_at -> check violation' || CASE WHEN v_state IS NOT NULL THEN format(' [got %s %s]', v_state, v_msg) ELSE ' [got NO error]' END);
      v_oks := v_oks || (v_state = '23514' AND position('sa_soundoff_corrections_reviewer_time_decided' IN coalesce(v_msg, '')) > 0);
    ELSE
      v_gaps := v_gaps + 1;  v_gapl := v_gapl || ('GAP: M1-j - the SA INSERT policy (20261014140000) is not applied here -> row M1-j not run')::text;
    END IF;

    -- M1-k: RLS reads of the new column: the SA's own login sees the reviewer time, an unrelated SA sees no row
    FOR rec IN SELECT * FROM (VALUES ('M1-k authenticated (SA owner) reads the reviewer time of the own correction', v_sa_user, true, true),
                                     ('M1-k2 authenticated (unrelated SA) reads no row', v_other, false, v_other IS NOT NULL)) AS t(nm, uid, want_some, runnable)
    LOOP
      IF NOT rec.runnable THEN
        v_gaps := v_gaps + 1;  v_gapl := v_gapl || (('GAP: row ' || split_part(rec.nm, ' ', 1) || ': fixture missing, not run'))::text;
        CONTINUE;
      END IF;
      PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', rec.uid, 'role', 'authenticated')::text, true);
      SET LOCAL ROLE authenticated;
      v_state := NULL;  v_msg := NULL;  v_n := NULL;
      BEGIN
        SELECT count(*) INTO v_n FROM public.sa_soundoff_corrections WHERE id = v_mc AND reviewer_proposed_at = v_seed + interval '5 hours 30 minutes';
      EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
      END;
      RESET ROLE;
      PERFORM set_config('request.jwt.claims', '', true);
      v_names := v_names || (rec.nm || CASE WHEN v_state IS NOT NULL THEN format(' [error %s %s]', v_state, v_msg) ELSE format(' [count %s]', v_n) END);
      v_oks := v_oks || (v_state IS NULL AND CASE WHEN rec.want_some THEN v_n = 1 ELSE v_n = 0 END);
    END LOOP;

    RESET ROLE;
    PERFORM set_config('request.jwt.claims', '', true);
    RAISE EXCEPTION 'm1-rollback' USING ERRCODE = 'P0001';   -- sentinel: undo everything the M1 rows wrote
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'm1-rollback' THEN
      v_names := v_names || ('M1 block aborted unexpectedly [' || SQLSTATE || ' ' || SQLERRM || ']')::text;  v_oks := v_oks || false;
    END IF;
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);
  END IF;

  -- ============ SA sound-off guards: D-a (20261020100001) and D-b (20261020100101) ===================================
  -- D-a: the insert guard (Start / End / day-off rules and the Manila-settled refusal, as the SA's own login), the settled-period freeze
  --      (any role, the txid-bound owner override), the locked service-role functions and their closed EXECUTE.
  -- D-b: a session client holds no UPDATE / DELETE on sa_soundoffs any more (admin-tier and anon included); INSERT / SELECT stay (the D-a rows).
  -- Everything runs inside this rolled-back transaction. A database without D-a prints one GAP row; one without D-b (authenticated still
  -- holds UPDATE / DELETE: the pre-deploy rehearsal) prints one GAP row for the D-b rows.
  v_da := to_regprocedure('public.edit_sa_soundoff_guarded(uuid, uuid, text, text, timestamptz[], text, text, text, text[])') IS NOT NULL
          AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.sa_soundoffs'::regclass AND tgname = 'a0_sa_soundoff_settled_freeze' AND NOT tgisinternal);
  IF NOT v_da THEN
    v_gaps := v_gaps + 1;  v_gapl := v_gapl || ('GAP: D-a rows - migration 20261020100001 (sa_soundoff_guards) is not applied here -> insert guard, freeze and locked-function rows not run')::text;
  ELSE
    IF NOT v_db THEN
      v_gaps := v_gaps + 1;  v_gapl := v_gapl || ('GAP: D-b rows - authenticated still holds UPDATE / DELETE on sa_soundoffs (migration 20261020100101 is not applied) -> session-write denial rows not run')::text;
    END IF;
    -- #3224: an own filing takes the server's time (now() +/- 60 s), so rows 1-6 are ordered seconds before now() (one transaction: now() is fixed)
    v_t1 := now() - interval '50 seconds';
    v_fn := 'INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (%L, %L, %L, %L, %L, %L)';
    -- clean slate for the target SA (rolled back): trash its live rows under the owner override (a row of a settled period would refuse otherwise)
    PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || v_sa::text));   -- advisory lock first, then row locks (as at 12-pre); already held since row 0f, re-entrant
    PERFORM set_config('eaglewatch.sa_settled_override', txid_current()::text, true);
    UPDATE public.sa_soundoffs SET deleted_at = now(), deleted_by = v_admin WHERE sa_id = v_sa AND deleted_at IS NULL;
    PERFORM set_config('eaglewatch.sa_settled_override', '', true);
    -- rows 7 / 19 act as the settled SA's OWN login, so the insert trigger treats its record as the caller's own: its primary login, else an active non-admin
    -- 'sa' login linked to it (linked_user_ids counts as its own to the insert guard and sa_soundoff_write_actor). One login may sit in at most ONE employee
    -- (account_already_linked), so the target SA's login is never linked here. No own SA login: a login that NO employee holds is linked to the settled SA
    -- inside the transaction (a busy profile or employee row there = GAP, never an abort); with neither, rows 7 / 19 print GAP.
    v_settled_login := NULL;
    v_settled_login_busy := false;
    IF v_settled_sa IS NOT NULL AND v_settled_sa <> v_sa THEN
      SELECT p.id INTO v_settled_login
        FROM public.employees e JOIN public.profiles p ON p.id = e.user_id OR p.id = ANY (e.linked_user_ids)
       WHERE e.id = v_settled_sa AND p.status = 'active' AND 'sa' = ANY (p.roles) AND NOT (p.roles && v_tier)
       ORDER BY (p.id = e.user_id) DESC, p.id LIMIT 1;
      IF v_settled_login IS NULL THEN
        SELECT p.id INTO v_settled_login FROM public.profiles p
         WHERE p.status = 'active' AND 'sa' = ANY (p.roles) AND NOT (p.roles && v_tier) AND p.id <> v_sa_user
           AND NOT EXISTS (SELECT 1 FROM public.employees h WHERE h.user_id = p.id OR p.id = ANY (h.linked_user_ids))
         ORDER BY p.id LIMIT 1;
        IF v_settled_login IS NOT NULL THEN
          BEGIN
            UPDATE public.employees SET linked_user_ids = array_append(coalesce(linked_user_ids, ARRAY[]::uuid[]), v_settled_login) WHERE id = v_settled_sa;
          EXCEPTION WHEN lock_not_available THEN   -- the trigger locks the login's profile too, which row 0f does not pre-lock
            v_settled_login := NULL;  v_settled_login_busy := true;
          END;
        END IF;
      END IF;
    END IF;
    FOR rec IN
      SELECT * FROM (VALUES
        -- ---- D-a: the insert guard, as the SA's own login ----
        (1,  'D-a authenticated (SA): Start with no open Start is admitted',                         'authenticated', v_sa_user::text, format(v_fn, v_sa, v_sa_user, 'on_duty', 'DS', 'start', v_t1),                         NULL::text, NULL::text, NULL::text, 1::bigint, v_now_open),
        (2,  'D-a authenticated (SA): a second Start while one is open -> sa_start_already_open',   'authenticated', v_sa_user::text, format(v_fn, v_sa, v_sa_user, 'on_duty', 'DS', 'start', v_t1 + interval '10 seconds'),  'P0001', 'sa_start_already_open', NULL, NULL::bigint, v_now_open),
        (3,  'D-a authenticated (SA): a day-off while a Start is open -> sa_day_off_open_start',    'authenticated', v_sa_user::text, format(v_fn, v_sa, v_sa_user, 'day_off', NULL, 'day_off', v_t1 + interval '10 seconds'), 'P0001', 'sa_day_off_open_start', NULL, NULL::bigint, v_now_open),
        (4,  'D-a authenticated (SA): the End closing the open Start is admitted',                  'authenticated', v_sa_user::text, format(v_fn, v_sa, v_sa_user, 'on_duty', 'DS', 'end', v_t1 + interval '20 seconds'),      NULL, NULL, NULL, 1, v_now_open),
        (5,  'D-a authenticated (SA): an End with no open Start -> sa_end_start_changed',           'authenticated', v_sa_user::text, format(v_fn, v_sa, v_sa_user, 'on_duty', 'DS', 'end', v_t1 + interval '30 seconds'),      'P0001', 'sa_end_start_changed', NULL, NULL, v_now_open),
        (6,  'D-a authenticated (SA): a day-off with no open Start is admitted',                    'authenticated', v_sa_user::text, format(v_fn, v_sa, v_sa_user, 'day_off', NULL, 'day_off', v_t1 + interval '40 seconds'),  NULL, NULL, NULL, 1, v_now_open),
        (7,  'D-a authenticated (SA): a Start inside a Manila-settled period -> sa_settled_window with the period code in DETAIL', 'authenticated', v_settled_login::text,
             format(v_fn, v_settled_sa, v_settled_login, 'on_duty', 'DS', 'start', v_settled_ts),                                                                                                                       'P0001', 'sa_settled_window', 'any', NULL, v_settled_login IS NOT NULL),
        -- ---- D-a: the freeze (any role) and the txid-bound owner override ----
        (8,  'D-a owner: seed a live Start inside the settled period (no JWT: the insert guard does not check it)', 'postgres', NULL::text, format(v_fn, v_settled_sa, v_settled_by, 'on_duty', 'DS', 'start', v_settled_ts), NULL, NULL, NULL, 1, v_settled_sa IS NOT NULL AND v_settled_sa <> v_sa),
        (9,  'D-a service_role: UPDATE submitted_at of a settled-period row -> sa_settled_window',   'service_role', NULL, format('UPDATE public.sa_soundoffs SET submitted_at = submitted_at + interval ''1 minute'' WHERE sa_id = %L AND submitted_at = %L AND deleted_at IS NULL', v_settled_sa, v_settled_ts), 'P0001', 'sa_settled_window', 'any', NULL, v_settled_sa IS NOT NULL AND v_settled_sa <> v_sa),
        (10, 'D-a service_role: a cities-only UPDATE of the settled-period row is allowed (pay-irrelevant)', 'service_role', NULL, format('UPDATE public.sa_soundoffs SET cities = ARRAY[''Rehearsal''] WHERE sa_id = %L AND submitted_at = %L AND deleted_at IS NULL', v_settled_sa, v_settled_ts), NULL, NULL, NULL, -1, v_settled_sa IS NOT NULL AND v_settled_sa <> v_sa),
        (11, 'D-a service_role: DELETE of a live settled-period row -> sa_settled_window',          'service_role', NULL, format('DELETE FROM public.sa_soundoffs WHERE sa_id = %L AND submitted_at = %L AND deleted_at IS NULL', v_settled_sa, v_settled_ts), 'P0001', 'sa_settled_window', 'any', NULL, v_settled_sa IS NOT NULL AND v_settled_sa <> v_sa),
        (12, 'D-a owner (postgres, no override): UPDATE shift of the settled-period row -> sa_settled_window (the freeze binds every role)', 'postgres', NULL, format('UPDATE public.sa_soundoffs SET shift = ''NS'' WHERE sa_id = %L AND submitted_at = %L AND deleted_at IS NULL', v_settled_sa, v_settled_ts), 'P0001', 'sa_settled_window', 'any', NULL, v_settled_sa IS NOT NULL AND v_settled_sa <> v_sa),
        (13, 'D-a owner: set the override to the CURRENT txid (the repair transaction)',            'postgres', NULL, 'SELECT set_config(''eaglewatch.sa_settled_override'', txid_current()::text, true)', NULL, NULL, NULL, 1, v_settled_sa IS NOT NULL AND v_settled_sa <> v_sa),
        (14, 'D-a owner: with the override of this transaction the settled-period row can be repaired (>= 1 row)', 'postgres', NULL, format('UPDATE public.sa_soundoffs SET shift = ''NS'' WHERE sa_id = %L AND submitted_at = %L AND deleted_at IS NULL', v_settled_sa, v_settled_ts), NULL, NULL, NULL, -1, v_settled_sa IS NOT NULL AND v_settled_sa <> v_sa),
        (15, 'D-a owner: set the override to a STALE value (a previous transaction)',               'postgres', NULL, 'SELECT set_config(''eaglewatch.sa_settled_override'', ''1'', true)', NULL, NULL, NULL, 1, v_settled_sa IS NOT NULL AND v_settled_sa <> v_sa),
        (16, 'D-a owner: a stale override does not open the freeze -> sa_settled_window',           'postgres', NULL, format('UPDATE public.sa_soundoffs SET shift = ''DS'' WHERE sa_id = %L AND submitted_at = %L AND deleted_at IS NULL', v_settled_sa, v_settled_ts), 'P0001', 'sa_settled_window', 'any', NULL, v_settled_sa IS NOT NULL AND v_settled_sa <> v_sa),
        (17, 'D-a owner: clear the override',                                                       'postgres', NULL, 'SELECT set_config(''eaglewatch.sa_settled_override'', '''', true)', NULL, NULL, NULL, 1, v_settled_sa IS NOT NULL AND v_settled_sa <> v_sa),
        -- ---- D-a: the locked functions as service_role (status in the jsonb) ----
        (18, 'D-a service_role: edit_sa_soundoff_guarded (self, cities-only change of the unsettled Start) -> edited', 'service_role', NULL,
             format('SELECT (public.edit_sa_soundoff_guarded(%L, s.id, public.sa_soundoff_edit_version(s), public.sa_soundoff_fingerprint(%L, ARRAY[s.submitted_at]), ARRAY[s.submitted_at], ''on_duty'', ''start'', ''DS'', ARRAY[''Rehearsal'']::text[]))->>''status'' FROM public.sa_soundoffs s WHERE s.sa_id = %L AND s.type = ''start'' AND s.submitted_at = %L AND s.deleted_at IS NULL',
                    v_sa_user, v_sa, v_sa, v_t1), NULL, NULL, 'edited', NULL, v_now_open),
        (19, 'D-a service_role: edit_sa_soundoff_guarded on the settled-period row -> submitted_window', 'service_role', NULL,
             format('SELECT (public.edit_sa_soundoff_guarded(%L, s.id, public.sa_soundoff_edit_version(s), public.sa_soundoff_fingerprint(%L, ARRAY[s.submitted_at]), ARRAY[s.submitted_at], ''on_duty'', ''start'', ''NS'', NULL))->>''status'' FROM public.sa_soundoffs s WHERE s.sa_id = %L AND s.submitted_at = %L AND s.deleted_at IS NULL',
                    v_settled_login, v_settled_sa, v_settled_sa, v_settled_ts), NULL, NULL, 'submitted_window', NULL, v_settled_login IS NOT NULL),
        (20, 'D-a service_role: trash_own_sa_soundoffs_guarded (self, the day-off) -> trashed', 'service_role', NULL,
             format('SELECT (public.trash_own_sa_soundoffs_guarded(%L, %L, ARRAY[s.id], public.sa_soundoff_fingerprint(%L, ARRAY[s.submitted_at]), ARRAY[s.submitted_at]))->>''status'' FROM public.sa_soundoffs s WHERE s.sa_id = %L AND s.type = ''day_off'' AND s.submitted_at = %L AND s.deleted_at IS NULL',
                    v_sa_user, v_sa, v_sa, v_sa, v_t1 + interval '40 seconds'), NULL, NULL, 'trashed', NULL, v_now_open),
        -- ---- D-a: the locked functions are closed to the session roles ----
        (21, 'D-a authenticated cannot EXECUTE edit_sa_soundoff_guarded',      'authenticated', v_admin::text, 'SELECT public.edit_sa_soundoff_guarded(NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)', '42501', 'permission denied for function edit_sa_soundoff_guarded', NULL, NULL, true),
        (22, 'D-a authenticated cannot EXECUTE retag_sa_soundoff_pair_guarded', 'authenticated', v_admin::text, 'SELECT public.retag_sa_soundoff_pair_guarded(NULL, NULL, NULL, NULL, NULL)',                       '42501', 'permission denied for function retag_sa_soundoff_pair_guarded', NULL, NULL, true),
        (23, 'D-a authenticated cannot EXECUTE trash_own_sa_soundoffs_guarded', 'authenticated', v_sa_user::text, 'SELECT public.trash_own_sa_soundoffs_guarded(NULL, NULL, NULL, NULL, NULL)',                    '42501', 'permission denied for function trash_own_sa_soundoffs_guarded', NULL, NULL, true),
        (24, 'D-a authenticated cannot EXECUTE sa_manila_period_settled',       'authenticated', v_sa_user::text, 'SELECT public.sa_manila_period_settled(NULL, now())',                                                 '42501', 'permission denied for function sa_manila_period_settled', NULL, NULL, true),
        (25, 'D-a anon cannot EXECUTE edit_sa_soundoff_guarded',                'anon', NULL, 'SELECT public.edit_sa_soundoff_guarded(NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)',                             '42501', 'permission denied for function edit_sa_soundoff_guarded', NULL, NULL, true),
        -- ---- D-b: a session client cannot UPDATE / DELETE sa_soundoffs (privilege, not RLS: 42501 on the TABLE) ----
        (26, 'D-b authenticated (SA owner): UPDATE of the own row is refused by the privilege',     'authenticated', v_sa_user::text, format('UPDATE public.sa_soundoffs SET cities = ARRAY[''Rehearsal''] WHERE sa_id = %L AND submitted_at = %L', v_sa, v_t1), '42501', 'permission denied for table sa_soundoffs', NULL, NULL, v_db),
        (27, 'D-b authenticated (SA owner): DELETE of the own row is refused by the privilege',     'authenticated', v_sa_user::text, format('DELETE FROM public.sa_soundoffs WHERE sa_id = %L AND submitted_at = %L', v_sa, v_t1),                              '42501', 'permission denied for table sa_soundoffs', NULL, NULL, v_db),
        (28, 'D-b authenticated (admin a): UPDATE of an SA row is refused (the old policy admitted any row)', 'authenticated', v_admin::text, format('UPDATE public.sa_soundoffs SET cities = ARRAY[''Rehearsal''] WHERE sa_id = %L AND submitted_at = %L', v_sa, v_t1), '42501', 'permission denied for table sa_soundoffs', NULL, NULL, v_db),
        (29, 'D-b authenticated (admin a): DELETE of an SA row is refused',                         'authenticated', v_admin::text, format('DELETE FROM public.sa_soundoffs WHERE sa_id = %L AND submitted_at = %L', v_sa, v_t1),                              '42501', 'permission denied for table sa_soundoffs', NULL, NULL, v_db),
        (30, 'D-b anon: UPDATE is refused',                                                         'anon', NULL, format('UPDATE public.sa_soundoffs SET cities = ARRAY[''Rehearsal''] WHERE sa_id = %L', v_sa),                                              '42501', 'permission denied for table sa_soundoffs', NULL, NULL, v_db),
        (31, 'D-b authenticated (SA owner): SELECT of the own rows still works (>= 1 row)',        'authenticated', v_sa_user::text, format('SELECT count(*) FROM public.sa_soundoffs WHERE sa_id = %L AND deleted_at IS NULL', v_sa),                       NULL, NULL, 'count>=1', NULL, v_db)
      ) AS t(ord, nm, rl, sub, stmt, want_state, want_text, want_res, want_rc, runnable)
      ORDER BY ord
    LOOP
      IF NOT rec.runnable THEN
        IF rec.nm NOT LIKE 'D-b %' THEN
          v_gaps := v_gaps + 1;  v_gapl := v_gapl || (('GAP: row ' || split_part(rec.nm, ' ', 1) || ' ' || rec.ord || ': ' || CASE WHEN rec.ord IN (1, 2, 3, 4, 5, 6, 18, 20) AND NOT v_now_open THEN 'the SA''s Manila payroll period at the filing instant (now) is settled'
                                                                                                  WHEN rec.ord IN (7, 19) AND v_settled_sa IS NOT NULL AND v_settled_sa <> v_sa AND v_settled_login IS NULL THEN CASE WHEN v_settled_login_busy THEN 'a login that no employee holds could not be linked to the settled-period SA: its profile (or the SA''s employees row) was held by another transaction for more than 3 s (lock_timeout, 55P03); rerun at a quiet time'
                                                                                                       ELSE 'the settled-period SA has no active non-admin sa login of its own (primary or linked) and no login that no employee holds exists to link to it' END
                                                                                                  ELSE coalesce(v_settled_why, 'no settled-period SA (distinct from the target SA) in this database') END || ', not run'))::text;
        END IF;
        CONTINUE;
      END IF;
      PERFORM set_config('request.jwt.claims', CASE rec.rl WHEN 'authenticated' THEN jsonb_build_object('sub', rec.sub, 'role', 'authenticated')::text
                                                           WHEN 'service_role'  THEN '{"role":"service_role"}'
                                                           WHEN 'anon'          THEN '{"role":"anon"}'
                                                           ELSE '' END, true);
      IF rec.rl <> 'postgres' THEN EXECUTE format('SET LOCAL ROLE %I', rec.rl); END IF;
      v_state := NULL;  v_msg := NULL;  v_det := NULL;  v_rc := NULL;  v_res := NULL;
      BEGIN
        IF rec.stmt LIKE 'SELECT%' THEN
          EXECUTE rec.stmt INTO v_res;   -- the single value the statement returns (a jsonb status, a count, set_config's text)
        ELSE
          EXECUTE rec.stmt;
        END IF;
        GET DIAGNOSTICS v_rc = ROW_COUNT;
      EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT, v_det = PG_EXCEPTION_DETAIL;
      END;
      RESET ROLE;
      PERFORM set_config('request.jwt.claims', '', true);
      v_names := v_names || (rec.nm || CASE WHEN v_state IS NOT NULL THEN format(' [got %s %s%s]', v_state, v_msg, coalesce(' / ' || v_det, ''))
                                            WHEN rec.stmt LIKE 'SELECT%' THEN format(' [got %s, rows %s]', v_res, v_rc)
                                            ELSE format(' [rows %s]', v_rc) END);
      v_oks := v_oks || CASE
        WHEN rec.want_state IS NOT NULL THEN v_state = rec.want_state AND position(rec.want_text IN coalesce(v_msg, '')) > 0
                                             AND (rec.want_res IS DISTINCT FROM 'any' OR coalesce(v_det, '') <> '')
        WHEN v_state IS NOT NULL THEN false
        WHEN rec.want_res = 'count>=1' THEN coalesce(v_res::bigint, 0) >= 1
        WHEN rec.want_res IS NOT NULL THEN v_res = rec.want_res
        ELSE CASE WHEN rec.want_rc = -1 THEN v_rc >= 1 ELSE v_rc = rec.want_rc END END;   -- want_rc -1 = at least one row (the settled SA may already hold a live row at that instant)
    END LOOP;
  END IF;

  -- ============ RLS reads of sa_soundoff_corrections for v_sa ============================================
  FOR rec IN
    SELECT * FROM (VALUES
      ('14 authenticated (admin a) reads every SA''s corrections (>= 1 for the target SA)', v_admin,   true,  true),
      ('15 authenticated (SA owner c) reads own corrections (>= 1)',                       v_sa_user, true,  true),
      ('15b authenticated (the admin linked to the SA) still reads them (>= 1: RLS does not know about ownership)', v_donor, true, v_donor IS NOT NULL),
      ('16 authenticated (unrelated SA d) sees 0 rows',                                    v_other,   false, v_other IS NOT NULL),
      ('18 authenticated with NO sub: 0 rows, no error (is_active_user() is false)',       NULL::uuid, false, true)
    ) AS t(nm, uid, want_some, runnable)
  LOOP
    IF NOT rec.runnable THEN
      v_gaps := v_gaps + 1;  v_gapl := v_gapl || (('GAP: row ' || split_part(rec.nm, ' ', 1) || ': fixture missing, not run'))::text;
      CONTINUE;
    END IF;
    PERFORM set_config('request.jwt.claims', CASE WHEN rec.uid IS NULL THEN '{"role":"authenticated"}'
                                                  ELSE jsonb_build_object('sub', rec.uid, 'role', 'authenticated')::text END, true);
    SET LOCAL ROLE authenticated;
    v_state := NULL;  v_msg := NULL;  v_n := NULL;
    BEGIN
      SELECT count(*) INTO v_n FROM public.sa_soundoff_corrections WHERE sa_id = v_sa;
    EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    END;
    RESET ROLE;
    PERFORM set_config('request.jwt.claims', '', true);
    v_names := v_names || (rec.nm || CASE WHEN v_state IS NOT NULL THEN format(' [error %s %s]', v_state, v_msg) ELSE format(' [count %s]', v_n) END);
    v_oks := v_oks || (v_state IS NULL AND CASE WHEN rec.want_some THEN v_n >= 1 ELSE v_n = 0 END);
  END LOOP;

  -- ============ verdict; ALWAYS raise so nothing can commit ===============================================
  v_oks := ARRAY(SELECT coalesce(t.o, false) FROM unnest(v_oks) WITH ORDINALITY AS t(o, i) ORDER BY t.i);   -- a NULL check is a failed check
  IF cardinality(v_names) <> cardinality(v_oks) THEN    -- a name without an ok (or the reverse) would mis-pair the PASS/FAIL list: never a verdict (M4)
    RAISE EXCEPTION 'DRY-RUN-FAILED: script bug, % check names but % results', cardinality(v_names), cardinality(v_oks);
  END IF;
  v_head := CASE WHEN EXISTS (SELECT 1 FROM unnest(v_oks) o WHERE o IS NOT TRUE) THEN 'DRY-RUN-FAILED' WHEN v_gaps > 0 THEN 'DRY-RUN-OK-WITH-GAPS' ELSE 'DRY-RUN-OK' END;
  RAISE EXCEPTION '%', v_head || ': ' || (SELECT count(*) FROM unnest(v_oks) o WHERE o) || ' checks passed, '
    || (SELECT count(*) FROM unnest(v_oks) o WHERE o IS NOT TRUE) || ' failed, ' || v_gaps || ' gaps' || E'\n'
    || array_to_string(ARRAY(SELECT 'FAIL: ' || n FROM unnest(v_names, v_oks) WITH ORDINALITY AS t(n, o, chk_ord) WHERE o IS NOT TRUE ORDER BY chk_ord)
                         || v_gapl
                         || ARRAY(SELECT 'PASS: ' || n FROM unnest(v_names, v_oks) WITH ORDINALITY AS t(n, o, chk_ord) WHERE o ORDER BY chk_ord), E'\n');
END
$smoke$;
ROLLBACK;
