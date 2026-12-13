-- scripts/rehearsal/sa-correction-requests-role-smoke.sql
--
-- SA payroll PR 4b: real-role smoke of the three database changes of the SA correction-request flow:
--   M-1  20261014140000_sa_soundoff_correction_requests.sql        INSERT policy "sa requests own" + INSERT grant + cap trigger trg_sa_correction_request_cap
--   M-2  20261014140100_sa_payroll_correction_notification_registry.sql   two notification_registry rows
--   FU-1 20261014140200_sa_soundoff_insert_lock.sql                 BEFORE INSERT trigger a_sa_soundoff_end_open_start on sa_soundoffs (GitHub #1490)
--   FU-9 20261014140300_sa_soundoffs_insert_own_sa.sql              INSERT policy "sa_soundoffs: sa insert" now ties sa_id to the caller's own / linked record
-- Modelled on sa-corrections-role-smoke.sql (4a): same fixture-by-query approach, same verdict protocol.
--
-- SHAPE. `BEGIN; SET LOCAL ...; CREATE FUNCTION pg_temp...; DO $smoke$ ... $smoke$; ROLLBACK;`. The DO block ALWAYS ends in RAISE EXCEPTION and the script ends
-- in ROLLBACK, so nothing it does can commit under any execute path (psql -f, the Supabase SQL editor, execute_sql); the two pg_temp helper functions
-- die with the transaction. The only verdict is the first line of the error: `DRY-RUN-OK: ...` (all checks passed, no gaps), `DRY-RUN-OK-WITH-GAPS: ...`
-- (all passed, some rows could not run: each is printed as `GAP: ...`) or `DRY-RUN-FAILED: ...`. After that line: every FAIL, then the GAPs, then every
-- PASS, then the INFO lines (so a truncated CLI / API error still shows the failures and gaps first). A statement_timeout (57014) aborts the DO block with NO verdict line at all (not a verdict), and a failed run exits non-zero BY DESIGN even when it says DRY-RUN-OK (psql exit 3).
-- A busy per-SA advisory lock (55P03 after lock_timeout 3 s: another transaction holds an SA's payroll lock, e.g. the 4a smoke or an admin edit of that SA) is caught where
-- the smoke takes it and prints a named GAP (fixture SA busy: the SA rows are skipped; other SA busy: the other-SA rows are skipped), so the verdict is
-- DRY-RUN-OK-WITH-GAPS. The same for a busy employees ROW lock held by a writer that takes no advisory lock (an edit of the employee record, or a guard-movement filing:
-- gm_file_movement / gm_commit_transition lock the employee FOR UPDATE; the sibling and 4a smokes take the advisory lock first, so they are caught above): the smoke
-- takes the row locks up front too, because its top-level UPDATEs of the fixture SA's employee (FOR NO KEY UPDATE) and its Start inserts for the other SA (an FK check: FOR KEY SHARE) would wait on them. Any OTHER lock wait (rows the smoke does not pre-lock, e.g.
-- sa_soundoffs rows a service-role cleanup holds) outside an RPC sub-block still aborts the DO block with no verdict line (not a verdict).
--
-- FIXTURES, by query only (never a hard-coded id, never an inserted user / profile / employee / period / DMC):
--   v_sa/v_sa_user  an SA with an active 'sa' login (no admin-tier role) and a clean slot: a 1st/16th payroll window with no settled DMC and no sound-off of
--                   that SA from 1h before to 7h after v_seed (a day of the window at 03:17:41Z), no settled window of that SA touched by v_seed - 1h .. + 10h
--                   even with the RPCs' padding (start - 1 d .. end + 2 d), v_seed + 7h already in the past, and no open Start (not on
--                   duty). (Same slot query as the 4a smoke, in pg_temp.sa_pick.) When no SA can be the fixture, for any reason (on duty, windows
--                   settled, no clean slot, no login), the SA rows report ONE GAP naming it and the catalog rows still run.
--   v_admin         an active admin-tier login ('admin' role + admin-tier role) NOT linked to v_sa      -> the "unrelated admin"; approves through the RPC
--   v_donor         a SECOND such login; linked to v_sa INSIDE the transaction                           -> own_record (GAP if the database has only one)
--   v_other/v_oth_emp  another active 'sa' login and its employee: v_other stays the PRIMARY login of v_oth_emp, which is "another SA" for rows 2 / 11c2 /
--                   11c3 / 12 and has no open Start; prefers an SA with no live Start at all (GAP if the database has no second SA login)
--   v_linked        a THIRD active 'sa' login (no admin-tier role, not v_sa_user / v_other); linked to v_sa INSIDE the transaction (the "linked login", rows 5 / 8d / 12c).
--                   A login that no employee holds is preferred (the replay's f107); GAP if there is none to take
-- One login may sit in at most ONE employee (trg_employees_one_holder_per_account, account_already_linked), so v_donor and v_linked are first taken out of any employee
-- that holds them (production: every admin and every SA has one; never v_sa or v_oth_emp), in a sub-block that turns a busy lock into a GAP; v_other is never linked.
-- The ONLY writes are inside this transaction: the owner links v_donor / v_linked to v_sa (employees.linked_user_ids), seeds Start rows (14 + 4 of v_sa, 1 of
-- v_oth_emp) and, before row 11-pre / 11c2, trashes every live sound-off of v_sa and every live Start of v_oth_emp under the txid-bound
-- eaglewatch.sa_settled_override (their real history included: the trigger reads beyond the fixture slot); every request / End row is then
-- written by the real role under test. All of it is rolled back. Both SAs' per-SA advisory locks (taken first, ascending by id, each in a sub-block that turns a busy lock into a GAP) and the trashed
-- rows' row locks are held until the ROLLBACK, so their own sound-off submits and admin edits wait a few seconds: run it at a quiet time.
--
-- ROWS (numbers follow the task brief): 1 SA files a clean request; 2 another SA's record / sound-off refused (42501); 3 forged status / requested_by /
-- requested_at / before / decided_by refused (42501); 4 the 11th waiting request -> sa_correction_cap, service_role 11th passes (the two-session race is proven in
-- the sql-arms arm file, not here); 5 a linked login inserts and reads the row back; 6 an unrelated admin session is refused; 7 anon INSERT, authenticated UPDATE
-- and DELETE -> 42501; 8 service_role approves through apply_sa_soundoff_correction -> applied / own_record / forbidden; 9 catalog of M-1; 10 the two M-2 registry
-- rows; 11-pre the SA's history set aside (asserted); 11a-d FU-1 (End with an open Start admitted / End after its Start was soft-deleted -> sa_end_start_changed / service_role not checked / catalog + the full
-- trigger list of public.sa_soundoffs, the owner's pre-go check for prod-only triggers).
--
-- 12a-12g FU-9 (an SA login can no longer file into another SA's record; own / linked / service_role still can; catalog of the policy).
--
-- RUN IT after M-1, M-2, FU-1 and FU-9 are applied (or executed in the same rehearsal transaction). Before them it fails fast on the missing objects.
-- The migration owner needs SET ROLE to service_role / authenticated / anon (row 0e). A replay database with no users / employees / periods needs
-- scripts/rehearsal/sa-corrections-role-smoke-replay-fixtures.sql loaded first (it refuses anywhere else).
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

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

-- the INSERT of one add_end request; every column is a literal so the statement runs unchanged under any role
CREATE FUNCTION pg_temp.req_ins(p_id uuid, p_sa uuid, p_so uuid, p_by uuid, p_prop timestamptz, p_snap jsonb,
                                p_status text DEFAULT 'requested', p_at text DEFAULT 'now()', p_col text DEFAULT '', p_val text DEFAULT '')
RETURNS text LANGUAGE sql AS $f$
  SELECT format('INSERT INTO public.sa_soundoff_corrections (id, sa_id, soundoff_id, kind, proposed_at, reason, status, requested_by, requested_at, target_snapshot%s) '
                'VALUES (%L, %L, %L, ''add_end'', %L, ''role smoke'', %L, %L, %s, %L::jsonb%s)',
                CASE WHEN p_col = '' THEN '' ELSE ', ' || p_col END, p_id, p_sa, p_so, p_prop, p_status, p_by, p_at, p_snap,
                CASE WHEN p_val = '' THEN '' ELSE ', ' || p_val END)
$f$;

-- true when the SA has an OPEN Start exactly as the sa_soundoffs trigger a_sa_soundoff_end_open_start reads it (20261020100001):
-- the SA's latest LIVE Start of all time, with no live End after it. A soft-deleted row (deleted_at set) never counts.
CREATE FUNCTION pg_temp.sa_has_open_start(p_sa uuid) RETURNS boolean LANGUAGE sql STABLE AS $f$
  SELECT EXISTS (
    SELECT 1 FROM public.sa_soundoffs s
     WHERE s.sa_id = p_sa AND s.type = 'start' AND s.deleted_at IS NULL
       AND s.submitted_at = (SELECT max(x.submitted_at) FROM public.sa_soundoffs x
                              WHERE x.sa_id = p_sa AND x.type = 'start' AND x.deleted_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM public.sa_soundoffs e
                        WHERE e.sa_id = p_sa AND e.type = 'end' AND e.deleted_at IS NULL AND e.submitted_at > s.submitted_at))
$f$;

-- the v_sa pick (the slot query of the 4a smoke, kept in step with it, incl. the padded-window settled test) with ONE added predicate on duty: p_duty = false picks an SA that is NOT
-- on duty (the fixture); p_duty IS NULL ignores duty (used only to NAME the reason when the false pick finds nobody: a NULL pick that still finds
-- an SA means "eligible but for being on duty", a NULL pick that finds nobody means "no clean payroll slot").
CREATE FUNCTION pg_temp.sa_pick(p_duty boolean, OUT o_start date, OUT o_end date, OUT o_sa uuid, OUT o_user uuid, OUT o_seed timestamptz)
LANGUAGE sql STABLE AS $f$
  SELECT w.start_date, w.end_date, c.id, c.user_id, w.seed
    FROM (SELECT DISTINCT pp.start_date, pp.end_date,
                 (d.day::date::timestamp + interval '3 hours 17 minutes 41 seconds') AT TIME ZONE 'UTC' AS seed
            FROM public.payroll_periods pp
           CROSS JOIN LATERAL generate_series(pp.start_date::timestamp, pp.end_date::timestamp, interval '1 day') AS d(day)
           WHERE extract(day FROM pp.start_date) IN (1, 16) AND pp.start_date >= date '2026-05-01') w
   CROSS JOIN LATERAL (
         SELECT k.id, k.user_id FROM (
         SELECT e.id, e.user_id, w.seed FROM public.employees e JOIN public.profiles p ON p.id = e.user_id
          WHERE p.status = 'active' AND 'sa' = ANY (p.roles) AND NOT (p.roles && ARRAY['admin', 'super_admin', 'department_manager'])
            AND NOT EXISTS (SELECT 1 FROM public.sa_payroll_dmcs d JOIN public.payroll_periods q ON q.id = d.payroll_period_id
                             WHERE d.sa_id = e.id AND q.start_date = w.start_date AND q.end_date = w.end_date
                               AND (d.submitted_at IS NOT NULL OR d.review_status <> 'pending'))
            AND NOT EXISTS (SELECT 1 FROM public.sa_soundoffs s
                             WHERE s.sa_id = e.id AND s.submitted_at BETWEEN w.seed - interval '1 hour' AND w.seed + interval '7 hours')
            AND (p_duty IS NULL OR pg_temp.sa_has_open_start(e.id) = p_duty)      -- the ONLY new predicate
            OFFSET 0) k   -- fence: the padded-window test below (a function call, not inlined) runs only on candidates that passed the cheap tests
          -- the apply / trash RPCs refuse by PADDED window (sa_correction_windows: start - 1 d .. end + 2 d), so a seed on a window's last day
          -- (or on the 1st / 16th) also touches the neighbouring window: a settled neighbour refused every apply with submitted_window. The
          -- RPCs' own predicate, over every instant the rows below use (seed - 1 h .. + 10 h; an 11 h span cannot skip a whole window).
          WHERE public.sa_correction_settled_periods(k.id, ARRAY[k.seed - interval '1 hour', k.seed + interval '10 hours']) IS NULL
          ORDER BY k.id LIMIT 1) c
   WHERE w.seed + interval '7 hours' < now()
   ORDER BY w.start_date DESC, w.seed DESC LIMIT 1
$f$;

DO $smoke$
DECLARE
  v_names  text[]    := ARRAY[]::text[];
  v_oks    boolean[] := ARRAY[]::boolean[];
  v_gaps   int       := 0;
  v_gapl   text[]    := ARRAY[]::text[];
  v_info   text[]    := ARRAY[]::text[];
  v_head   text;
  v_tier   text[]    := ARRAY['admin', 'super_admin', 'department_manager'];
  v_adm    uuid[];
  v_admin  uuid;  v_donor uuid;
  v_sa     uuid;  v_sa_user uuid;  v_other uuid;  v_oth_emp uuid;  v_linked uuid;
  v_busy_sa uuid;  v_n_sa int;  v_n_busy int;  v_have_sa boolean;  v_now_open boolean;  v_gap_why text;  v_lock_why text;  v_oth_why text;
  v_start  date;  v_end date;  v_seed timestamptz;  v_t11 timestamptz;
  v_s uuid;  v_o1 uuid;  v_st3 uuid;  v_st4 uuid;  v_st5 uuid;
  v_g      uuid[]    := ARRAY[]::uuid[];
  v_gsnap  jsonb[]   := ARRAY[]::jsonb[];
  v_snap   jsonb;  v_osnap jsonb;
  v_c1 uuid := gen_random_uuid();  v_c5 uuid := gen_random_uuid();  v_ctmp uuid;
  v_fp text;  v_r jsonb;
  v_st text;  v_msg text;  v_n bigint;  v_ok boolean;  v_cnt bigint;  v_all boolean;
  v_trg text;
  i int;
  rec record;
BEGIN
  -- the top-level SET LOCALs above are a no-op when a runner applies the file statement by statement: pin the timeouts INSIDE the block too
  PERFORM set_config('lock_timeout', '3s', true);
  PERFORM set_config('statement_timeout', '30s', true);
  PERFORM set_config('request.jwt.claims', '', true);
  RESET ROLE;

  -- ============ fixtures, by query (same slot query as the 4a smoke) ======================================
  SELECT * INTO v_start, v_end, v_sa, v_sa_user, v_seed FROM pg_temp.sa_pick(false);
  v_have_sa := v_sa IS NOT NULL;
  IF NOT v_have_sa THEN
    -- no fixture SA, for ANY reason: name the first reason that applies (the GAP line below prints it)
    SELECT o_sa INTO v_busy_sa FROM pg_temp.sa_pick(NULL);    -- ignoring duty: would an SA be eligible but for being on duty?
    SELECT count(*), count(*) FILTER (WHERE pg_temp.sa_has_open_start(e.id)) INTO v_n_sa, v_n_busy
      FROM public.employees e JOIN public.profiles p ON p.id = e.user_id
     WHERE p.status = 'active' AND 'sa' = ANY (p.roles) AND NOT (p.roles && v_tier);
    v_gap_why := CASE
      WHEN v_n_sa = 0 THEN 'no active SA login without an admin-tier role exists'
      WHEN v_busy_sa IS NOT NULL THEN format('every SA login with a clean payroll slot is ON DUTY right now (an open Start; %s of %s SA login(s) on duty)', v_n_busy, v_n_sa)
      ELSE format('none of the %s SA login(s) has a clean payroll slot (every eligible 1st/16th window since 2026-05-01 is settled or touches a settled neighbour within the padded RPC window, holds sound-offs around its seed, or is not yet in the past)', v_n_sa)
    END;
  END IF;

  SELECT array_agg(q.id ORDER BY q.id) INTO v_adm
    FROM (SELECT p.id FROM public.profiles p
           WHERE p.status = 'active' AND 'admin' = ANY (p.roles) AND p.roles && v_tier
             AND NOT EXISTS (SELECT 1 FROM public.employees e
                              WHERE e.id = v_sa AND (e.user_id = p.id OR p.id = ANY (e.linked_user_ids)))
           ORDER BY p.id LIMIT 1) q;
  v_admin := v_adm[1];
  -- the donor: a SECOND admin-tier login (not v_admin, not linked to v_sa); one that no employee holds is preferred (nothing to take out of an employee first)
  SELECT p.id INTO v_donor FROM public.profiles p
   WHERE p.status = 'active' AND 'admin' = ANY (p.roles) AND p.roles && v_tier AND p.id IS DISTINCT FROM v_admin
     AND NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = v_sa AND (e.user_id = p.id OR p.id = ANY (e.linked_user_ids)))
   ORDER BY EXISTS (SELECT 1 FROM public.employees h WHERE h.user_id = p.id OR p.id = ANY (h.linked_user_ids)), p.id LIMIT 1;

  IF v_sa IS NOT NULL THEN
    SELECT e.id, e.user_id INTO v_oth_emp, v_other
      FROM public.employees e JOIN public.profiles p ON p.id = e.user_id
     WHERE e.id <> v_sa AND p.status = 'active' AND 'sa' = ANY (p.roles) AND NOT (p.roles && v_tier)
       AND e.user_id <> v_sa_user
       AND NOT (v_sa_user = ANY (coalesce(e.linked_user_ids, ARRAY[]::uuid[])))
       AND NOT EXISTS (SELECT 1 FROM public.employees x
                        WHERE x.id = v_sa AND (e.user_id = x.user_id OR e.user_id = ANY (x.linked_user_ids)))
       -- SA sound-off guards (20261020100001): a settled DMC of this SA in the fixture window would make its own inserts sa_settled_window
       -- and freeze the v_o1 Trash below; the fixture window must be clean for it too.
       AND NOT EXISTS (SELECT 1 FROM public.sa_payroll_dmcs d JOIN public.payroll_periods q ON q.id = d.payroll_period_id
                        WHERE d.sa_id = e.id AND q.start_date = v_start AND q.end_date = v_end
                          AND (d.submitted_at IS NOT NULL OR d.review_status <> 'pending'))
       AND NOT pg_temp.sa_has_open_start(e.id)   -- an SA on duty right now would refuse rows 11c3 / 12b with sa_start_already_open
       -- #3224: the own-login rows file at now(), not at v_seed, so the instant they file at must not be settled for this SA either (sa_settled_window)
       AND public.sa_manila_period_settled(e.id, now()) IS NULL
     ORDER BY EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.sa_id = e.id AND s.type = 'start' AND s.deleted_at IS NULL), e.id LIMIT 1;
    -- the "linked login": a third 'sa' login, never one of the target's or the other SA's own records; one no employee holds is preferred
    SELECT p.id INTO v_linked FROM public.profiles p
     WHERE p.status = 'active' AND 'sa' = ANY (p.roles) AND NOT (p.roles && v_tier) AND p.id <> v_sa_user AND p.id IS DISTINCT FROM v_other
       AND NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id IN (v_sa, v_oth_emp) AND (e.user_id = p.id OR p.id = ANY (e.linked_user_ids)))
     ORDER BY EXISTS (SELECT 1 FROM public.employees h WHERE h.user_id = p.id OR p.id = ANY (h.linked_user_ids)), p.id LIMIT 1;
  END IF;

  -- #3224: region B files as the SA's own login at now() (an own filing takes the server's time). The pick tested v_seed's window, which says nothing about the
  -- period now() falls in: a settled one refuses every own insert with sa_settled_window, a false FAIL. Missing data, so a GAP below, never a FAIL.
  v_now_open := v_have_sa AND public.sa_manila_period_settled(v_sa, now()) IS NULL;

  -- both SAs' per-SA advisory locks FIRST, at top level, ascending by sa_id: the order of the only multi-SA locker
  -- (soundoff_delete_quick_repeats, 20261020100001) and of every locked write RPC (advisory lock before row locks). Every later lock on
  -- these keys (the cap / insert triggers, rows 11-pre and 11c2's Trash of real rows) is then re-entrant. Held to the ROLLBACK (a lock taken in a
  -- sub-block that completes normally stays held by the outer transaction). Each lock sits in its own catching sub-block: a lock another
  -- transaction holds for more than lock_timeout (3 s, 55P03) is a named GAP, never a bare error with no verdict line.
  --   fixture SA busy -> no SA fixture: v_have_sa goes false, no further lock is taken, regions A and B are skipped (one GAP below)
  --   other SA busy   -> no second SA: v_other / v_oth_emp go NULL, so the existing other-SA GAP fires with this reason (v_oth_why)
  -- Then, as phase 2 (advisory locks first, row locks second: the order of the locked write RPCs), the employees ROW locks, ascending by id, each in its own
  -- catching sub-block, at the level the top-level statements need: v_sa FOR NO KEY UPDATE (the top-level UPDATEs below link the donor and the linked login to
  -- employees(v_sa)) and v_oth_emp FOR KEY SHARE (its employees row is never updated here, but the top-level Start inserts for it FK-check the row, which takes FOR KEY
  -- SHARE; a FOR UPDATE / DELETE / key-column-UPDATE holder blocks that). The same UPDATEs also take the login out of whichever third employee holds it (one login, one
  -- employee), a row this phase does not pre-lock: a busy one there is caught by the lock_not_available blocks below and drops the donor / linked login (a GAP). A row lock held by a writer that takes no advisory lock (an edit of that employee record, or
  -- gm_file_movement's / gm_commit_transition's FOR UPDATE; only a FOR UPDATE-strength holder blocks FOR KEY SHARE) would otherwise abort those statements with a bare 55P03. Busy v_sa = the same fixture GAP as a busy advisory
  -- lock; busy v_oth_emp = the same other-SA GAP (v_oth_why).
  IF v_have_sa THEN
    FOR rec IN SELECT x.id FROM unnest(ARRAY[v_sa, v_oth_emp]) AS x(id) WHERE x.id IS NOT NULL ORDER BY x.id LOOP
      BEGIN
        PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:' || rec.id::text));
      EXCEPTION WHEN lock_not_available THEN
        IF rec.id = v_sa THEN
          v_lock_why := format('the fixture SA %s: its payroll lock (pg_advisory_xact_lock sa_payroll_sa) was held by another transaction for more than 3 s (lock_timeout, 55P03), for example the 4a smoke or an admin edit of this SA running now', v_sa);
          v_gap_why := v_lock_why;
          v_have_sa := false;
          EXIT;
        ELSE
          v_oth_why := format('the other SA %s was skipped: its payroll lock (pg_advisory_xact_lock sa_payroll_sa) was held by another transaction for more than 3 s (lock_timeout, 55P03), for example the 4a smoke or an admin edit of this SA running now; rerun at a quiet time', v_oth_emp);
          v_oth_emp := NULL;  v_other := NULL;
        END IF;
      END;
    END LOOP;
  END IF;
  IF v_have_sa THEN
    FOR rec IN SELECT x.id FROM unnest(ARRAY[v_sa, v_oth_emp]) AS x(id) WHERE x.id IS NOT NULL ORDER BY x.id LOOP
      BEGIN
        IF rec.id = v_sa THEN
          PERFORM 1 FROM public.employees e WHERE e.id = rec.id FOR NO KEY UPDATE;
        ELSE
          PERFORM 1 FROM public.employees e WHERE e.id = rec.id FOR KEY SHARE;
        END IF;
      EXCEPTION WHEN lock_not_available THEN
        IF rec.id = v_sa THEN
          v_lock_why := format('the fixture SA %s: its employees row lock (FOR NO KEY UPDATE) was held by another transaction for more than 3 s (lock_timeout, 55P03), for example an edit of this employee record or a guard-movement filing for this SA (gm_file_movement / gm_commit_transition lock the employee FOR UPDATE) running now', v_sa);
          v_gap_why := v_lock_why;
          v_have_sa := false;
          EXIT;
        ELSE
          v_oth_why := format('the other SA %s was skipped: its employees row lock (FOR KEY SHARE) was held by another transaction for more than 3 s (lock_timeout, 55P03), for example a guard-movement filing for this SA (gm_file_movement / gm_commit_transition lock the employee FOR UPDATE) or a delete of this employee running now; rerun at a quiet time', v_oth_emp);
          v_oth_emp := NULL;  v_other := NULL;
        END IF;
      END;
    END LOOP;
  END IF;

  -- ============ 0: fixture preconditions (asserted, not assumed) ===========================================
  v_names := v_names || ('0 fixture record: ' || format('admin=%s donor=%s sa=%s sa_user=%s other=%s other_employee=%s linked=%s window=%s..%s seed=%s gap=%s',
      v_admin, v_donor, v_sa, v_sa_user, v_other, v_oth_emp, v_linked, v_start, v_end, v_seed, v_gap_why));
  v_oks := v_oks || true;
  v_ok := coalesce(v_admin IS NOT NULL AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_admin AND p.status = 'active' AND p.roles && v_tier), false);
  v_names := v_names || '0a fixture precondition: an active admin-tier login not linked to the target SA'::text;  v_oks := v_oks || v_ok;
  IF v_have_sa THEN
    v_ok := coalesce(v_sa_user IS NOT NULL AND EXISTS (SELECT 1 FROM public.employees e WHERE e.id = v_sa AND e.user_id = v_sa_user), false);
    v_names := v_names || '0c fixture precondition: an SA whose own login is an active ''sa'' with no admin-tier role, with a clean payroll slot and no open Start (not on duty)'::text;  v_oks := v_oks || v_ok;
  ELSE
    -- no SA can be the fixture (on duty, windows settled, no clean slot, no eligible login ...): that is missing DATA, not a defect, and the
    -- spec says GAP, never FAIL. One GAP naming the reason; the SA rows are skipped below. There is NO 0c FAIL branch any more.
    v_gaps := v_gaps + 1;
    IF v_lock_why IS NOT NULL THEN
      v_gapl := v_gapl || format('GAP: 1-8, 4, 11-pre, 11a-11c3, 12a-12f - SA fixture not usable, %s, so the rows that file or approve as an SA did not run. The catalog rows (9, 10, 11d, 12g) and the function-call refusals still ran. Rerun at a quiet time, when no other transaction holds a lock on this SA (its payroll lock or its employees row).', v_lock_why);
    ELSE
      v_gapl := v_gapl || format('GAP: 1-8, 4, 11-pre, 11a-11c3, 12a-12f - no SA fixture available: %s, so the rows that file or approve as an SA did not run. The catalog rows (9, 10, 11d, 12g) and the function-call refusals still ran. Rerun when an SA login with a clean payroll slot who is off duty exists.', v_gap_why);
    END IF;
  END IF;
  IF v_have_sa AND NOT v_now_open THEN
    v_gaps := v_gaps + 1;
    v_gapl := v_gapl || 'GAP: 11-pre, 11a-11c3, 12a-12f - the SA fixture''s Manila payroll period at the filing instant (now) is settled, so every own-login insert would be refused with sa_settled_window and the rows did not run. The rows of region A and the catalog rows still ran. Rerun when the SA''s current period is not settled, or when another SA login qualifies.'::text;
  END IF;
  v_ok := (SELECT bool_and(pg_has_role(current_user, r, 'member')) FROM unnest(ARRAY['service_role', 'authenticated', 'anon']) r);
  v_names := v_names || '0e the migration owner can SET ROLE service_role / authenticated / anon'::text;  v_oks := v_oks || coalesce(v_ok, false);
  IF v_admin IS NULL OR NOT coalesce(v_ok, false) THEN   -- v_ok = 0e here: without SET ROLE rights no row can run (M5)
    RAISE EXCEPTION '%', 'DRY-RUN-FAILED: ' || array_to_string(ARRAY(SELECT 'FAIL: ' || n FROM unnest(v_names, v_oks) WITH ORDINALITY AS t(n, o, chk_ord) WHERE o IS NOT TRUE ORDER BY chk_ord)
                         || ARRAY(SELECT 'PASS: ' || n FROM unnest(v_names, v_oks) WITH ORDINALITY AS t(n, o, chk_ord) WHERE o ORDER BY chk_ord), E'\n');
  END IF;

  -- region A (rows 1-8, 4): runs only when an SA fixture exists. The block is NOT re-indented, to keep the diff reviewable.
  -- (both SAs' per-SA advisory locks are already held, taken above before the fixture record)
  IF v_have_sa THEN
  IF v_donor IS NOT NULL THEN
    BEGIN
      -- one login, one employee (trg_employees_one_holder_per_account): take the donor out of any employee that holds it (rolled back; a no-op when none does)
      UPDATE public.employees SET user_id = CASE WHEN user_id = v_donor THEN NULL ELSE user_id END, linked_user_ids = array_remove(linked_user_ids, v_donor)
       WHERE user_id = v_donor OR v_donor = ANY (linked_user_ids);
      UPDATE public.employees SET linked_user_ids = array_append(coalesce(linked_user_ids, ARRAY[]::uuid[]), v_donor) WHERE id = v_sa;   -- fixture, rolled back
    EXCEPTION WHEN lock_not_available THEN
      v_donor := NULL;   -- the employee holding the donor is locked by another transaction: no donor, the GAP below says so
    END;
  END IF;
  IF v_donor IS NULL THEN
    v_gaps := v_gaps + 1;  v_gapl := v_gapl || 'GAP: 8b - no second unrelated admin-tier login to link to the SA (or the employee holding it is locked by another transaction) -> the own_record row did not run'::text;
  END IF;
  IF v_linked IS NOT NULL THEN
    BEGIN
      UPDATE public.employees SET user_id = CASE WHEN user_id = v_linked THEN NULL ELSE user_id END, linked_user_ids = array_remove(linked_user_ids, v_linked)
       WHERE user_id = v_linked OR v_linked = ANY (linked_user_ids);   -- one login, one employee (as the donor above)
      UPDATE public.employees SET linked_user_ids = array_append(coalesce(linked_user_ids, ARRAY[]::uuid[]), v_linked) WHERE id = v_sa;   -- the linked login, rolled back
    EXCEPTION WHEN lock_not_available THEN
      v_linked := NULL;
    END;
  END IF;
  IF v_linked IS NULL THEN
    v_gaps := v_gaps + 1;  v_gapl := v_gapl || 'GAP: 5/8b/8c/8d/12c - no third SA login to link to the target SA (a login no employee holds, or one of a third SA whose employee row is not locked by another transaction) -> the linked-login rows and the three apply-actor rows (8b own_record, 8c/8d forbidden) did not run'::text;
  END IF;
  IF v_other IS NULL THEN
    v_gaps := v_gaps + 1;  v_gapl := v_gapl || format('GAP: 2a/2b/11c2/11c3/12a/12b/12f - %s -> another-SA refusals and the other-record trigger scope did not run',
      coalesce(v_oth_why, 'no second SA login, or every other SA login is on duty right now (an open Start) or has no clean payroll slot'));
  END IF;

  -- ============ owner seeds: the Start rows the requests point at (rolled back) =============================
  INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
  VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'start', v_seed) RETURNING id INTO v_s;
  FOR i IN 1..14 LOOP    -- one distinct live Start per request the cap rows need (one waiting request per sound-off)
    INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
    VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'start', v_seed - make_interval(days => i)) RETURNING id INTO v_st3;
    v_g := v_g || v_st3;
    v_gsnap := v_gsnap || (SELECT public.sa_soundoff_image_ms(s) FROM public.sa_soundoffs s WHERE s.id = v_st3);
  END LOOP;
  SELECT public.sa_soundoff_image_ms(s) INTO v_snap FROM public.sa_soundoffs s WHERE s.id = v_s;
  IF v_oth_emp IS NOT NULL THEN
    INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
    VALUES (v_oth_emp, v_other, 'on_duty', 'DS', 'start', v_seed) RETURNING id INTO v_o1;
    SELECT public.sa_soundoff_image_ms(s) INTO v_osnap FROM public.sa_soundoffs s WHERE s.id = v_o1;
  END IF;

  -- ============ 1: the SA files a clean request for their own live sound-off ================================
  SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_sa_user::text,
    pg_temp.req_ins(v_c1, v_sa, v_s, v_sa_user, v_seed + interval '2 hours', v_snap));
  v_names := v_names || ('1 authenticated SA INSERTs a clean requested row for their own live sound-off -> admitted' || CASE WHEN v_st IS NOT NULL THEN format(' [%s %s]', v_st, v_msg) ELSE '' END);
  v_oks := v_oks || (v_st IS NULL AND v_n = 1 AND EXISTS (SELECT 1 FROM public.sa_soundoff_corrections c
                       WHERE c.id = v_c1 AND c.status = 'requested' AND c.requested_by = v_sa_user AND c.sa_id = v_sa AND c.soundoff_id = v_s));

  -- ============ 2 / 3 / 6 / 7: refusals (each must be an RLS violation, 42501 "new row violates row-level security") ==
  FOR rec IN
    SELECT * FROM (VALUES
      ('2a the SA files for ANOTHER SA''s record + sound-off',                       'authenticated', v_sa_user::text,
         CASE WHEN v_o1 IS NOT NULL THEN pg_temp.req_ins(gen_random_uuid(), v_oth_emp, v_o1, v_sa_user, v_seed + interval '2 hours', v_osnap) END, v_o1 IS NOT NULL),
      ('2b the SA files for ANOTHER SA''s sound-off under their own sa_id',          'authenticated', v_sa_user::text,
         CASE WHEN v_o1 IS NOT NULL THEN pg_temp.req_ins(gen_random_uuid(), v_sa, v_o1, v_sa_user, v_seed + interval '2 hours', v_osnap) END, v_o1 IS NOT NULL),
      ('3a forged status = applied',                                                 'authenticated', v_sa_user::text,
         pg_temp.req_ins(gen_random_uuid(), v_sa, v_g[1], v_sa_user, v_seed + interval '2 hours', v_gsnap[1], 'applied'), true),
      ('3b forged requested_by = another user',                                      'authenticated', v_sa_user::text,
         pg_temp.req_ins(gen_random_uuid(), v_sa, v_g[1], v_admin, v_seed + interval '2 hours', v_gsnap[1]), true),
      ('3c forged requested_at (a day ago)',                                         'authenticated', v_sa_user::text,
         pg_temp.req_ins(gen_random_uuid(), v_sa, v_g[1], v_sa_user, v_seed + interval '2 hours', v_gsnap[1], 'requested', 'now() - interval ''1 day'''), true),
      ('3d forged before set',                                                       'authenticated', v_sa_user::text,
         pg_temp.req_ins(gen_random_uuid(), v_sa, v_g[1], v_sa_user, v_seed + interval '2 hours', v_gsnap[1], 'requested', 'now()', 'before', '''[]''::jsonb'), true),
      ('3e forged decided_by set',                                                   'authenticated', v_sa_user::text,
         pg_temp.req_ins(gen_random_uuid(), v_sa, v_g[1], v_sa_user, v_seed + interval '2 hours', v_gsnap[1], 'requested', 'now()', 'decided_by', quote_literal(v_admin)), true),
      ('6a an unrelated admin session INSERTs for the SA''s sound-off',              'authenticated', v_admin::text,
         pg_temp.req_ins(gen_random_uuid(), v_sa, v_g[2], v_admin, v_seed + interval '2 hours', v_gsnap[2]), true),
      ('6b an unrelated admin session INSERTs forging requested_by = the SA''s login', 'authenticated', v_admin::text,
         pg_temp.req_ins(gen_random_uuid(), v_sa, v_g[2], v_sa_user, v_seed + interval '2 hours', v_gsnap[2]), true)
    ) AS t(nm, rl, sub, stmt, runs)
  LOOP
    IF rec.runs THEN
      SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as(rec.rl, rec.sub, rec.stmt);
      v_names := v_names || (rec.nm || CASE WHEN v_st IS NOT NULL THEN format(' [got %s %s]', v_st, v_msg) ELSE ' [got NO error]' END);
      v_oks := v_oks || (v_st = '42501' AND position('new row violates row-level security policy' IN coalesce(v_msg, '')) > 0);
    END IF;
  END LOOP;

  -- 7: anon cannot INSERT (no grant); the requester cannot UPDATE or DELETE their own row (no grant)
  FOR rec IN
    SELECT * FROM (VALUES
      ('7a anon INSERT into sa_soundoff_corrections',        'anon',          NULL::text,       pg_temp.req_ins(gen_random_uuid(), v_sa, v_g[3], v_sa_user, v_seed + interval '2 hours', v_gsnap[3])),
      ('7b authenticated (the requester) UPDATE of own row',  'authenticated', v_sa_user::text,  format('UPDATE public.sa_soundoff_corrections SET reason = reason WHERE id = %L', v_c1)),
      ('7c authenticated (the requester) DELETE of own row',  'authenticated', v_sa_user::text,  format('DELETE FROM public.sa_soundoff_corrections WHERE id = %L', v_c1)),
      ('7d authenticated (an admin) UPDATE',                  'authenticated', v_admin::text,    format('UPDATE public.sa_soundoff_corrections SET reason = reason WHERE id = %L', v_c1)),
      ('7e authenticated (an admin) DELETE',                  'authenticated', v_admin::text,    format('DELETE FROM public.sa_soundoff_corrections WHERE id = %L', v_c1))
    ) AS t(nm, rl, sub, stmt)
  LOOP
    SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as(rec.rl, rec.sub, rec.stmt);
    v_names := v_names || (rec.nm || CASE WHEN v_st IS NOT NULL THEN format(' [got %s %s]', v_st, v_msg) ELSE ' [got NO error]' END);
    v_oks := v_oks || (v_st = '42501' AND position('permission denied for table sa_soundoff_corrections' IN coalesce(v_msg, '')) > 0);
  END LOOP;

  -- ============ 5: a linked login (linked_user_ids, built inside the transaction) files and reads the row back =
  IF v_linked IS NOT NULL THEN
    SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_linked::text,
      pg_temp.req_ins(v_c5, v_sa, v_g[1], v_linked, v_seed - interval '1 day' + interval '2 hours', v_gsnap[1]));
    v_names := v_names || ('5a authenticated linked login (not the primary user_id) INSERTs a requested row for the linked SA -> admitted' || CASE WHEN v_st IS NOT NULL THEN format(' [%s %s]', v_st, v_msg) ELSE '' END);
    v_oks := v_oks || (v_st IS NULL AND v_n = 1);
    SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_linked::text,
      format('SELECT 1 FROM public.sa_soundoff_corrections WHERE id = %L', v_c5));
    v_names := v_names || format('5b the linked login reads the row back [rows %s]', v_n);  v_oks := v_oks || (v_st IS NULL AND v_n = 1);
    SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_sa_user::text,
      format('SELECT 1 FROM public.sa_soundoff_corrections WHERE id = %L', v_c5));
    v_names := v_names || format('5c the SA''s primary login also reads the linked login''s row [rows %s]', v_n);  v_oks := v_oks || (v_st IS NULL AND v_n = 1);
  END IF;
  SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_admin::text, format('SELECT 1 FROM public.sa_soundoff_corrections WHERE id = %L', v_c1));
  v_names := v_names || format('5d an admin session reads the SA''s request [rows %s]', v_n);  v_oks := v_oks || (v_st IS NULL AND v_n = 1);

  -- ============ 8: service_role approves through apply_sa_soundoff_correction ==============================
  v_fp := public.sa_soundoff_fingerprint(v_sa, ARRAY[v_seed, v_seed + interval '2 hours']);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  SET LOCAL ROLE service_role;
  v_r := NULL;  v_st := NULL;
  BEGIN
    v_r := public.apply_sa_soundoff_correction(v_c1, v_admin, v_fp, 'rehearsal');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_st = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
  END;
  RESET ROLE;  PERFORM set_config('request.jwt.claims', '', true);
  v_names := v_names || ('8a service_role: the unrelated admin approves the SA-filed request -> applied, End created with provenance' || CASE WHEN v_st IS NOT NULL THEN format(' [%s %s]', v_st, v_msg) ELSE format(' [%s]', v_r ->> 'status') END);
  v_oks := v_oks || (coalesce(v_r ->> 'status' = 'applied', false)
      AND EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.id = (v_r ->> 'created_soundoff_id')::uuid AND s.type = 'end' AND s.created_by_correction_id = v_c1 AND s.deleted_at IS NULL)
      AND EXISTS (SELECT 1 FROM public.sa_soundoff_corrections c WHERE c.id = v_c1 AND c.status = 'applied' AND c.requested_by = v_sa_user));

  IF v_linked IS NOT NULL THEN    -- v_c5 exists only then
    v_fp := public.sa_soundoff_fingerprint(v_sa, ARRAY[v_seed - interval '1 day', v_seed - interval '1 day' + interval '2 hours']);
    FOR rec IN
      SELECT * FROM (VALUES
        ('8b service_role: p_actor = an admin-tier login LINKED to the SA -> own_record (nothing written)', v_donor,   'own_record', v_donor IS NOT NULL),
        ('8c service_role: p_actor = the SA''s own non-admin login -> forbidden',                           v_sa_user, 'forbidden',  true),
        ('8d service_role: p_actor = the linked non-admin login that filed it -> forbidden',                v_linked,  'forbidden',  true)
      ) AS t(nm, actor, want, runs)
    LOOP
      IF rec.runs THEN
        PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
        SET LOCAL ROLE service_role;
        v_r := NULL;  v_st := NULL;
        BEGIN
          v_r := public.apply_sa_soundoff_correction(v_c5, rec.actor, v_fp, 'rehearsal');
        EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_st = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
        END;
        RESET ROLE;  PERFORM set_config('request.jwt.claims', '', true);
        v_names := v_names || (rec.nm || CASE WHEN v_st IS NOT NULL THEN format(' [%s %s]', v_st, v_msg) ELSE format(' [%s]', v_r ->> 'status') END);
        v_oks := v_oks || (coalesce(v_r ->> 'status' = rec.want, false)
            AND EXISTS (SELECT 1 FROM public.sa_soundoff_corrections c WHERE c.id = v_c5 AND c.status = 'requested'));
      END IF;
    END LOOP;
  END IF;

  -- ============ 4: the cap (at most 10 waiting SA-filed requests per SA) ====================================
  -- waiting SA-filed now: v_c5 (if the linked login ran) -- v_c1 is applied. Top up to exactly 10 with the SA's own login on distinct sound-offs.
  -- the trigger's own predicate: only SA-filed rows (requested_by is one of the record's logins) count; an admin-filed waiting row never does
  SELECT count(*) INTO v_cnt FROM public.sa_soundoff_corrections c WHERE c.sa_id = v_sa AND c.status = 'requested' AND c.requested_by IN (SELECT u FROM public.employees e, LATERAL unnest(array_append(e.linked_user_ids, e.user_id)) AS u WHERE e.id = v_sa AND u IS NOT NULL);
  v_all := true;  i := 3;
  WHILE v_cnt < 10 LOOP    -- v_g[3] upward; v_g[1] is v_c5's, v_g[2] was only refused above
    SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_sa_user::text,
      pg_temp.req_ins(gen_random_uuid(), v_sa, v_g[i], v_sa_user, v_seed + interval '2 hours', v_gsnap[i]));
    v_all := v_all AND v_st IS NULL AND v_n = 1;
    IF v_st IS NOT NULL THEN v_names := v_names || format('4 (fixture) request %s of the SA''s own login was refused [%s %s]', i, v_st, v_msg);  v_oks := v_oks || false; EXIT; END IF;
    v_cnt := v_cnt + 1;  i := i + 1;
  END LOOP;
  SELECT count(*) INTO v_cnt FROM public.sa_soundoff_corrections c WHERE c.sa_id = v_sa AND c.status = 'requested' AND c.requested_by IN (SELECT u FROM public.employees e, LATERAL unnest(array_append(e.linked_user_ids, e.user_id)) AS u WHERE e.id = v_sa AND u IS NOT NULL);
  v_names := v_names || format('4a ten waiting SA-filed requests filed by the SA''s own logins are all admitted [waiting %s]', v_cnt);  v_oks := v_oks || (v_all AND v_cnt = 10);
  SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_sa_user::text,
    pg_temp.req_ins(gen_random_uuid(), v_sa, v_g[i], v_sa_user, v_seed + interval '2 hours', v_gsnap[i]));
  v_names := v_names || ('4b the 11th waiting request -> sa_correction_cap from the trigger' || CASE WHEN v_st IS NOT NULL THEN format(' [got %s %s]', v_st, v_msg) ELSE ' [got NO error]' END);
  v_oks := v_oks || (v_st = 'P0001' AND v_msg = 'sa_correction_cap');
  SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('service_role', NULL,
    pg_temp.req_ins(gen_random_uuid(), v_sa, v_g[i + 1], v_sa_user, v_seed + interval '2 hours', v_gsnap[i + 1]));
  v_names := v_names || ('4c service_role INSERT of an 11th SA-filed row passes (the cap is authenticated-only)' || CASE WHEN v_st IS NOT NULL THEN format(' [%s %s]', v_st, v_msg) ELSE '' END);
  v_oks := v_oks || (v_st IS NULL AND v_n = 1);

  END IF;  -- v_have_sa (region A)

  -- ============ 9: catalog of M-1 ==========================================================================
  v_names := v_names || '9a the SA INSERT policy exists by name, cmd = INSERT, scoped to authenticated'::text;
  v_oks := v_oks || EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoff_corrections'
                            AND policyname = 'sa_soundoff_corrections: sa requests own' AND cmd = 'INSERT' AND roles = '{authenticated}');
  v_names := v_names || '9b exactly two policies on sa_soundoff_corrections (read own or admin SELECT + sa requests own INSERT)'::text;
  v_oks := v_oks || ((SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoff_corrections') = 2
                     AND EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoff_corrections'
                                 AND policyname = 'sa_soundoff_corrections: read own or admin' AND cmd = 'SELECT'));
  SELECT string_agg(DISTINCT x.privilege_type, ',' ORDER BY x.privilege_type) INTO v_trg
    FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
   WHERE c.oid = 'public.sa_soundoff_corrections'::regclass AND x.grantee = 'authenticated'::regrole::oid;
  v_names := v_names || format('9c authenticated holds exactly {INSERT,SELECT} on sa_soundoff_corrections [%s]', v_trg);  v_oks := v_oks || (v_trg = 'INSERT,SELECT');
  v_names := v_names || '9d anon / PUBLIC hold nothing on the table and no role has a column-level grant'::text;
  v_oks := v_oks || (NOT EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
                                  WHERE c.oid = 'public.sa_soundoff_corrections'::regclass AND x.grantee IN ('anon'::regrole::oid, 0))
                     AND NOT EXISTS (SELECT 1 FROM pg_attribute t, aclexplode(t.attacl) x
                                      WHERE t.attrelid = 'public.sa_soundoff_corrections'::regclass AND t.attnum > 0 AND NOT t.attisdropped AND t.attacl IS NOT NULL
                                        AND x.grantee IN ('authenticated'::regrole::oid, 'anon'::regrole::oid, 0)));
  v_names := v_names || '9e the cap trigger trg_sa_correction_request_cap is present and enabled (tgenabled = O), BEFORE INSERT FOR EACH ROW'::text;
  v_oks := v_oks || EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_sa_correction_request_cap' AND tgrelid = 'public.sa_soundoff_corrections'::regclass
                            AND tgenabled = 'O' AND tgtype & 1 = 1 AND tgtype & 2 = 2 AND tgtype & 4 = 4);
  v_names := v_names || '9f enforce_sa_correction_request_cap() is not executable by authenticated / anon / PUBLIC'::text;
  v_oks := v_oks || (NOT has_function_privilege('authenticated', 'public.enforce_sa_correction_request_cap()', 'EXECUTE')
                     AND NOT has_function_privilege('anon', 'public.enforce_sa_correction_request_cap()', 'EXECUTE')
                     AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                      WHERE p.oid = 'public.enforce_sa_correction_request_cap()'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'));
  FOR rec IN
    SELECT * FROM (VALUES ('9g', 'authenticated', v_admin::text, 'enforce_sa_correction_request_cap'),
                          ('9h', 'anon', NULL::text, 'enforce_sa_correction_request_cap'))
           AS t(nm, rl, sub, fn)
  LOOP
    SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as(rec.rl, rec.sub, format('SELECT public.%I()', rec.fn));
    v_names := v_names || (rec.nm || ' ' || rec.rl || ' cannot call ' || rec.fn || '()' || CASE WHEN v_st IS NOT NULL THEN format(' [got %s %s]', v_st, v_msg) ELSE ' [got NO error]' END);
    v_oks := v_oks || (v_st = '42501' AND position('permission denied for function' IN coalesce(v_msg, '')) > 0);
  END LOOP;

  -- ============ 10: M-2 registry rows ====================================================================
  FOR rec IN
    SELECT * FROM (VALUES
      ('admin',    'sa_payroll.correction_requested', 'medium', true,  '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"manhour"}]'::jsonb),
      ('personal', 'sa_payroll.correction_decided',   'medium', false, '[{"t":"subject_guard"}]'::jsonb)
    ) AS t(src, k, sev, act, aud)
  LOOP
    v_ok := EXISTS (SELECT 1 FROM public.notification_registry r
                     WHERE r.source = rec.src AND r.key = rec.k AND r.enabled AND r.channels = ARRAY['in_app', 'email']::text[] AND NOT r.mandatory
                       AND r.route_via_registry AND r.severity = rec.sev AND r.action_required = rec.act AND r.audience = rec.aud);
    v_names := v_names || format('10 registry row %s/%s exists, enabled, channels {in_app,email}, mandatory = false, routed via registry, audience of the migration', rec.src, rec.k);
    v_oks := v_oks || v_ok;
  END LOOP;

  -- region B (rows 11-pre, 11a-11c3, 12a-12f): runs only when an SA fixture exists. NOT re-indented, like region A.
  IF v_have_sa AND v_now_open THEN
  -- ============ 11: FU-1, the End / open-Start lock trigger on sa_soundoffs ================================
  -- 11a / 11b insert an End as the SA's own login, so the insert trigger (a_sa_soundoff_end_open_start, 20261020100001 §1) must see the
  -- Start inserted here as the SA's open Start. The fixture slot only keeps seed -1h..+7h clean, and the trigger reads beyond it:
  --   * "End needs an open Start" reads the SA's LATEST live Start of all time, closed if any live End is later (a real closed duty past
  --     seed + 7h gave 11a sa_end_start_changed, prod rehearsal 2026-11-06; an SA's real open Start gave 11b "got NO error", 2026-10-19);
  --   * the overnight rule (sa_engine_open_start_at) pairs the End like the duty engine, and the settled rule refuses an End in a settled
  --     Manila period.
  -- Placing the rows after the SA's latest live sound-off (the earlier fix) could land them in a LATER settled period: 11a got
  -- sa_settled_window and the plain Trash of 11b's Start then raised uncaught, so the run ended with NO verdict line. So, like the 4a smoke
  -- (sa-corrections-role-smoke.sql, row 12-pre), EVERY live row of the SA is trashed under the txid-bound owner override (a row in a settled
  -- period refuses otherwise: the freeze binds every role, and the 14 Starts seeded above at seed -1..-14 days usually sit in the previous,
  -- settled period on prod) and the rows sit at fixed offsets inside v_seed's unsettled window (+3h..+3h48). Rolled back with everything
  -- else; nothing below reads the trashed rows (11c..12f insert their own rows at fixed offsets; v_o1 belongs to another SA).
  -- (the SA's advisory lock is held since the fixture queries, before region A, so these row locks follow it, the order of the locked write RPCs)
  PERFORM set_config('eaglewatch.sa_settled_override', txid_current()::text, true);
  UPDATE public.sa_soundoffs SET deleted_at = now(), deleted_by = v_admin WHERE sa_id = v_sa AND deleted_at IS NULL;
  PERFORM set_config('eaglewatch.sa_settled_override', '', true);
  -- #3224 (20270124110100): an own filing takes the server's time (now() +/- 60 s), so every sa_soundoffs row below sits seconds before now() (one transaction: now() is fixed), in the order the old hour offsets had (10 minutes -> 1 second). Rows the owner or the service role insert follow the same order.
  v_t11 := (now() - interval '55 seconds' + interval '18 seconds');
  INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
  VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'start', v_t11) RETURNING id INTO v_st3;
  -- the premise of 11a / 11b, asserted (not assumed): a drift shows here by name, not as a puzzling refusal (or no verdict) on 11a / 11b.
  -- The settled test is the trigger's own (any period containing v_seed's Manila date), stricter than the pick's exact-bounds match.
  SELECT count(*) INTO v_n FROM public.sa_soundoffs WHERE sa_id = v_sa AND deleted_at IS NULL;
  v_trg := public.sa_manila_period_settled(v_sa, v_t11);
  v_names := v_names || format('11-pre fixture precondition: the 11a Start is the SA''s only live sound-off and the Manila period it is filed in (now) is not settled for the SA [live rows %s, settled period %s]',
                               v_n, coalesce(v_trg, 'none'));
  v_oks := v_oks || (v_n = 1 AND v_trg IS NULL AND EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.id = v_st3 AND s.deleted_at IS NULL));
  SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_sa_user::text,
    format('INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (%L, %L, ''on_duty'', ''DS'', ''end'', %L)',
           v_sa, v_sa_user, (v_t11 + interval '3 seconds')));
  v_names := v_names || ('11a authenticated SA inserts an End with a live OPEN Start -> admitted' || CASE WHEN v_st IS NOT NULL THEN format(' [%s %s]', v_st, v_msg) ELSE '' END);
  v_oks := v_oks || (v_st IS NULL AND v_n = 1);

  -- a newer Start that is then soft-deleted inside the transaction: the End must now find no open Start (its Start "changed" under it).
  -- The End below (owner, no JWT: not checked) first closes 11a's Start in case 11a was refused, so 11b never inherits 11a's outcome.
  v_t11 := (now() - interval '55 seconds' + interval '22.5 seconds');
  INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
  VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'end', (v_t11 + interval '0.1 seconds'));
  INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
  VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'start', (v_t11 + interval '0.2 seconds')) RETURNING id INTO v_st4;
  -- under the override like 11-pre: 11b tests the insert trigger, not the freeze, and a plain Trash on a settled day would abort the run with no
  -- verdict, hiding the 11-pre FAIL that names the cause
  PERFORM set_config('eaglewatch.sa_settled_override', txid_current()::text, true);
  UPDATE public.sa_soundoffs SET deleted_at = now(), deleted_by = v_admin WHERE id = v_st4;
  PERFORM set_config('eaglewatch.sa_settled_override', '', true);
  SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_sa_user::text,
    format('INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (%L, %L, ''on_duty'', ''DS'', ''end'', %L)',
           v_sa, v_sa_user, (v_t11 + interval '0.3 seconds')));
  v_names := v_names || ('11b authenticated SA End after its Start was soft-deleted inside the transaction -> sa_end_start_changed' || CASE WHEN v_st IS NOT NULL THEN format(' [got %s %s]', v_st, v_msg) ELSE ' [got NO error]' END);
  v_oks := v_oks || (v_st = 'P0001' AND v_msg = 'sa_end_start_changed');

  SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('service_role', NULL,
    format('INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (%L, %L, ''on_duty'', ''DS'', ''end'', %L)',
           v_sa, v_sa_user, (now() - interval '55 seconds' + interval '30 seconds')));
  v_names := v_names || ('11c service_role inserts an End with NO open Start -> not refused (the trigger checks the authenticated JWT role only)' || CASE WHEN v_st IS NOT NULL THEN format(' [%s %s]', v_st, v_msg) ELSE '' END);
  v_oks := v_oks || (v_st IS NULL AND v_n = 1);

  SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_sa_user::text,
    format('INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (%L, %L, ''on_duty'', ''DS'', ''start'', %L)',
           v_sa, v_sa_user, (now() - interval '55 seconds' + interval '36 seconds')));
  v_names := v_names || ('11c1 authenticated SA inserts a Start with no open Start -> admitted (no open Start and no settled period, so no rule refuses it)' || CASE WHEN v_st IS NOT NULL THEN format(' [%s %s]', v_st, v_msg) ELSE '' END);
  v_oks := v_oks || (v_st IS NULL AND v_n = 1);
  -- 11c1's Start is now OPEN, and since the SA sound-off guards (20261020100001) a Start over an open Start is refused (sa_start_already_open);
  -- the rows below are about the sa_soundoffs INSERT policy, so close it first (owner, no JWT: not checked by the trigger).
  INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
  VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'end', (now() - interval '55 seconds' + interval '39 seconds'));

  IF v_o1 IS NOT NULL THEN
    -- the other SA now has NO live Start at all (v_o1 and any real Start, which on prod can sit in a settled period: hence the same txid-bound
    -- override as row 11-pre), so 11c3 reaches the "no Start at all" branch on prod too. Rolled back; their Ends stay live and are never read.
    -- (the other SA's advisory lock is held since the fixture queries, before region A, ascending with v_sa's, so these row locks follow it)
    PERFORM set_config('eaglewatch.sa_settled_override', txid_current()::text, true);
    UPDATE public.sa_soundoffs SET deleted_at = now(), deleted_by = v_admin WHERE sa_id = v_oth_emp AND type = 'start' AND deleted_at IS NULL;
    PERFORM set_config('eaglewatch.sa_settled_override', '', true);
    SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_sa_user::text,
      format('INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (%L, %L, ''on_duty'', ''DS'', ''end'', %L)',
             v_oth_emp, v_sa_user, (now() - interval '55 seconds' + interval '6 seconds')));
    v_names := v_names || ('11c2 authenticated SA inserts an End for ANOTHER SA''s record (no open Start there) -> the trigger does not look at it (never sa_end_start_changed) and, since FU-9, the INSERT policy refuses it: 42501 row-level security' || CASE WHEN v_st IS NOT NULL THEN format(' [got %s %s]', v_st, v_msg) ELSE ' [got NO error]' END);
    v_oks := v_oks || (v_st = '42501' AND position('new row violates row-level security policy' IN coalesce(v_msg, '')) > 0);
  END IF;

  -- 11c3: the literal "no open Start" branch (v_start_at IS NULL): the other SA, as themselves, after their only Start was soft-deleted above
  IF v_o1 IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.sa_soundoffs s WHERE s.sa_id = v_oth_emp AND s.type = 'start' AND s.deleted_at IS NULL) THEN
      SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_other::text,
        format('INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (%L, %L, ''on_duty'', ''DS'', ''end'', %L)',
               v_oth_emp, v_other, (now() - interval '55 seconds' + interval '12 seconds')));
      v_names := v_names || ('11c3 authenticated SA inserts an End for their OWN record with NO live Start at all -> sa_end_start_changed' || CASE WHEN v_st IS NOT NULL THEN format(' [got %s %s]', v_st, v_msg) ELSE ' [got NO error]' END);
      v_oks := v_oks || (v_st = 'P0001' AND v_msg = 'sa_end_start_changed');
    ELSE    -- the Trash above leaves none: a live Start here is a script or trigger defect, never missing data
      v_names := v_names || '11c3 not reached: the other SA still has a live Start after the Trash under the override'::text;  v_oks := v_oks || false;
    END IF;
  END IF;

  -- ============ 12: FU-9, the sa_soundoffs INSERT policy ties sa_id to the caller's own / linked record =========
  IF v_oth_emp IS NOT NULL THEN
    SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_sa_user::text,
      format('INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (%L, %L, ''on_duty'', ''DS'', ''start'', %L)',
             v_oth_emp, v_sa_user, (now() - interval '55 seconds' + interval '48 seconds')));
    v_names := v_names || ('12a authenticated SA inserts a Start into ANOTHER SA''s record -> 42501 row-level security' || CASE WHEN v_st IS NOT NULL THEN format(' [got %s %s]', v_st, v_msg) ELSE ' [got NO error]' END);
    v_oks := v_oks || (v_st = '42501' AND position('new row violates row-level security policy' IN coalesce(v_msg, '')) > 0);
    SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_other::text,
      format('INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (%L, %L, ''on_duty'', ''DS'', ''start'', %L)',
             v_oth_emp, v_other, (now() - interval '55 seconds' + interval '48 seconds')));
    v_names := v_names || ('12b authenticated SA inserts a Start into its OWN record (primary login of v_oth_emp) -> admitted' || CASE WHEN v_st IS NOT NULL THEN format(' [%s %s]', v_st, v_msg) ELSE '' END);
    v_oks := v_oks || (v_st IS NULL AND v_n = 1);
  END IF;   -- v_oth_emp
  IF v_linked IS NOT NULL THEN
    SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_linked::text,
      format('INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (%L, %L, ''on_duty'', ''DS'', ''start'', %L)',
             v_sa, v_linked, (now() - interval '55 seconds' + interval '54 seconds')));
    v_names := v_names || ('12c authenticated LINKED login (linked to the SA inside the transaction) inserts a Start into the linked SA''s record -> admitted' || CASE WHEN v_st IS NOT NULL THEN format(' [%s %s]', v_st, v_msg) ELSE '' END);
    v_oks := v_oks || (v_st IS NULL AND v_n = 1);
  END IF;
  -- 12c's Start is open: close it so 12d's own-record insert reaches the RLS policy instead of sa_start_already_open (BEFORE triggers run first).
  INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
  VALUES (v_sa, v_sa_user, 'on_duty', 'DS', 'end', (now() - interval '55 seconds' + interval '57 seconds'));
  SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_sa_user::text,
    format('INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (%L, %L, ''on_duty'', ''DS'', ''start'', %L)',
           v_sa, v_admin, (now() - interval '55 seconds' + interval '60 seconds')));
  v_names := v_names || ('12d forged submitted_by (the SA files into its own record naming an admin as the submitter) -> 42501 row-level security' || CASE WHEN v_st IS NOT NULL THEN format(' [got %s %s]', v_st, v_msg) ELSE ' [got NO error]' END);
  v_oks := v_oks || (v_st = '42501' AND position('new row violates row-level security policy' IN coalesce(v_msg, '')) > 0);
  SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('authenticated', v_admin::text,
    format('INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (%L, %L, ''on_duty'', ''DS'', ''start'', %L)',
           v_sa, v_admin, (now() - interval '55 seconds' + interval '60 seconds')));
  v_names := v_names || ('12e an unrelated admin session inserts a Start into the SA''s record under its own login -> 42501 row-level security' || CASE WHEN v_st IS NOT NULL THEN format(' [got %s %s]', v_st, v_msg) ELSE ' [got NO error]' END);
  v_oks := v_oks || (v_st = '42501' AND position('new row violates row-level security policy' IN coalesce(v_msg, '')) > 0);
  IF v_oth_emp IS NOT NULL THEN
    SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as('service_role', NULL,
      format('INSERT INTO public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at) VALUES (%L, %L, ''on_duty'', ''DS'', ''start'', %L)',
             v_oth_emp, v_sa_user, (now() - interval '55 seconds' + interval '60 seconds')));
    v_names := v_names || ('12f service_role inserts into any SA''s record -> not refused (4a apply, merge and imports bypass the policy)' || CASE WHEN v_st IS NOT NULL THEN format(' [%s %s]', v_st, v_msg) ELSE '' END);
    v_oks := v_oks || (v_st IS NULL AND v_n = 1);
  END IF;
  END IF;  -- v_have_sa AND v_now_open (region B)
  v_names := v_names || '12g catalog: exactly one INSERT policy on sa_soundoffs, named "sa_soundoffs: sa insert", TO authenticated, WITH CHECK requires is_active_user(), ties submitted_by AND sa_id to the caller''s employee record (primary user_id or linked_user_ids)'::text;
  v_oks := v_oks || ((SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoffs' AND cmd IN ('INSERT', 'ALL')) = 1
                     AND EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sa_soundoffs' AND policyname = 'sa_soundoffs: sa insert'
                                  AND cmd = 'INSERT' AND roles = '{authenticated}' AND with_check LIKE '%submitted_by = %' AND with_check LIKE '%sa_id%'
                                  AND with_check LIKE '%employees%' AND with_check LIKE '%linked_user_ids%'
                                  AND with_check LIKE '%is_active_user%' AND with_check LIKE '%user_id = %'
                                  AND with_check LIKE '%auth.uid()%= ANY (%linked_user_ids)%'));

  -- 11d: catalog
  v_names := v_names || '11d-1 trigger a_sa_soundoff_end_open_start is present, enabled (tgenabled = O), BEFORE INSERT FOR EACH ROW on public.sa_soundoffs'::text;
  v_oks := v_oks || EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'a_sa_soundoff_end_open_start' AND tgrelid = 'public.sa_soundoffs'::regclass AND NOT tgisinternal
                            AND tgenabled = 'O' AND tgtype & 1 = 1 AND tgtype & 2 = 2 AND tgtype & 4 = 4
                            AND tgfoid = 'public.enforce_sa_soundoff_end_open_start()'::regprocedure);
  SELECT t.tgname INTO v_trg FROM pg_trigger t
   WHERE t.tgrelid = 'public.sa_soundoffs'::regclass AND NOT t.tgisinternal AND t.tgtype & 1 = 1 AND t.tgtype & 2 = 2 AND t.tgtype & 4 = 4
   ORDER BY t.tgname COLLATE "C" LIMIT 1;
  v_names := v_names || format('11d-2 it sorts FIRST among the BEFORE INSERT row triggers of sa_soundoffs (first = %s)', v_trg);  v_oks := v_oks || (v_trg = 'a_sa_soundoff_end_open_start');
  v_names := v_names || '11d-3 enforce_sa_soundoff_end_open_start() is not executable by authenticated / anon / PUBLIC'::text;
  v_oks := v_oks || (NOT has_function_privilege('authenticated', 'public.enforce_sa_soundoff_end_open_start()', 'EXECUTE')
                     AND NOT has_function_privilege('anon', 'public.enforce_sa_soundoff_end_open_start()', 'EXECUTE')
                     AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                      WHERE p.oid = 'public.enforce_sa_soundoff_end_open_start()'::regprocedure AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'));
  v_names := v_names || '11d-4 it is SECURITY DEFINER with a pinned search_path (public, pg_temp)'::text;
  v_oks := v_oks || EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.enforce_sa_soundoff_end_open_start()'::regprocedure
                            AND prosecdef AND proconfig @> ARRAY['search_path=public, pg_temp']);
  FOR rec IN
    SELECT * FROM (VALUES ('11d-5', 'authenticated', coalesce(v_sa_user, v_admin)::text), ('11d-6', 'anon', NULL::text)) AS t(nm, rl, sub)
  LOOP
    SELECT * INTO v_st, v_msg, v_n FROM pg_temp.try_as(rec.rl, rec.sub, 'SELECT public.enforce_sa_soundoff_end_open_start()');
    v_names := v_names || (rec.nm || ' ' || rec.rl || ' cannot call enforce_sa_soundoff_end_open_start()' || CASE WHEN v_st IS NOT NULL THEN format(' [got %s %s]', v_st, v_msg) ELSE ' [got NO error]' END);
    v_oks := v_oks || (v_st = '42501' AND position('permission denied for function' IN coalesce(v_msg, '')) > 0);
  END LOOP;

  -- the owner's pre-go check for prod-only triggers: EVERY trigger on sa_soundoffs / sa_soundoff_corrections / employees / profiles (the tables this script writes), per table in firing order (BEFORE first, by name, "C" collation)
  v_info := ARRAY(
    SELECT format('INFO: trigger on %s: %s | %s %s | %s | %s | %s.%s()',
                  t.tgrelid::regclass,
                  t.tgname,
                  CASE WHEN t.tgtype & 2 = 2 THEN 'BEFORE' WHEN t.tgtype & 64 = 64 THEN 'INSTEAD OF' ELSE 'AFTER' END,
                  concat_ws(' OR ', CASE WHEN t.tgtype & 4 = 4 THEN 'INSERT' END, CASE WHEN t.tgtype & 8 = 8 THEN 'DELETE' END,
                            CASE WHEN t.tgtype & 16 = 16 THEN 'UPDATE' END, CASE WHEN t.tgtype & 32 = 32 THEN 'TRUNCATE' END),
                  CASE WHEN t.tgtype & 1 = 1 THEN 'ROW' ELSE 'STATEMENT' END,
                  CASE t.tgenabled WHEN 'O' THEN 'enabled' WHEN 'D' THEN 'DISABLED' WHEN 'R' THEN 'replica-only' WHEN 'A' THEN 'always' END,
                  pn.nspname, p.proname)
      FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace pn ON pn.oid = p.pronamespace
     WHERE t.tgrelid IN ('public.sa_soundoffs'::regclass, 'public.sa_soundoff_corrections'::regclass, 'public.employees'::regclass, 'public.profiles'::regclass)
       AND NOT t.tgisinternal
     ORDER BY t.tgrelid::regclass::text COLLATE "C", (t.tgtype & 2 = 2) DESC, t.tgname COLLATE "C");
  -- a trigger calling a synchronous non-transactional extension would NOT be undone by the ROLLBACK: list them (expect none)
  v_info := v_info || ARRAY(SELECT format('INFO: extension %s %s is installed (a trigger using it would not be undone by the ROLLBACK)', x.extname, x.extversion)
                              FROM pg_extension x WHERE x.extname IN ('http', 'dblink', 'pg_net') ORDER BY x.extname);
  v_info := v_info || format('INFO: non-transactional extensions http/dblink/pg_net installed: %s', (SELECT count(*) FROM pg_extension x WHERE x.extname IN ('http', 'dblink', 'pg_net')));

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
                         || ARRAY(SELECT 'PASS: ' || n FROM unnest(v_names, v_oks) WITH ORDINALITY AS t(n, o, chk_ord) WHERE o ORDER BY chk_ord) || v_info, E'\n');
END
$smoke$;
ROLLBACK;
