-- Replace the table-wide SELECT grant on public.employees with a column-level
-- grant, closing 44 of the 110 columns to every signed-in user.
--
-- WHY. `public.employees` has RLS enabled and its SELECT policy is
-- `is_active_user()` — true for ANY active login. RLS filters ROWS, never
-- columns, so all 697 plain-guard logins can read all 110 columns of all 11,318
-- employee rows: 9,308 SSS numbers, 9,567 ATM account numbers, 8,974 HDMF IDs,
-- 8,707 PhilHealth PRNs, 6,155 BIR TINs, plus parents' names, net worth and pay
-- rate. Under RA 10173 the government IDs and bank details are sensitive
-- personal information. A column privilege is the only mechanism in Postgres
-- that closes a column, which is what this migration installs.
--
-- ---------------------------------------------------------------------------
-- WHAT THIS CLOSES, AND WHAT IT DELIBERATELY DOES NOT
-- ---------------------------------------------------------------------------
-- `authenticated` is ONE Postgres role shared by guards, supervisors, SAs and
-- admins. A column grant therefore cannot let an admin read a column a guard
-- cannot — a column stays open if ANY signed-in surface still reads it. So the
-- boundary this migration can enforce is exactly: close every column that no
-- session-client read touches any more.
--
--   30  roster-safe        — kept open on purpose (identity, posting, tenure)
--   36  deferred           — still read by a signed-in surface today; each one
--                            needs an APP change before it can close, which is
--                            PR4's job, not a grant this migration can write
--   44  CLOSED HERE        — read by nobody, or read only by the four PII
--                            surfaces that PR2 moved to the service-role client
--
-- The 44 include the ENTIRE government-ID and bank-account set — sss_number,
-- bir_tin, philhealth_prn, hdmf_id, gss_number, license_task_number,
-- atm_number, atm_card_number, atm_bank_name, with_atm — plus rate, net_worth,
-- the parents' names/occupations and the recruitment scoring. That is 100% of
-- the RA 10173 exposure this project exists to close. What remains open is the
-- home address / birth date / contact number / geocode tier and a handful of
-- roster-adjacent attributes, all of which have live readers; closing them is a
-- re-routing job (PR4), not a REVOKE.
--
-- The 36 deferred columns are held open by these surfaces, recorded here so PR4
-- does not have to rediscover them:
--   * the guard's OWN accessibility form, app/(auth)/accessibility/new/*
--     (civil_status, mode_of_transportation, travel_time*, children_visit_-
--     frequency, spouse_visit_frequency, street, barangay, city, contact_number)
--   * the supervisors' portal + roster/fit builders (height_feet, height_inches,
--     educational_attainment, gender, religion)
--   * the admin address-fix / travel-grade / geocode queues (latitude,
--     longitude, geocode_precision, geocoded_at, travel_grade_admin*,
--     address_fix_note, address_fix_dismissed_at, province, address_*)
--   * AWOL notice addressing (address_street/barangay/city/postal_code)
--   * v_employee_profile_completeness, whose `missing` array is computed from
--     gender, contact_number and birth_date
--   * check_employee_email_uniqueness, an INVOKER TRIGGER on every employees
--     INSERT/UPDATE that reads email/emails — closing those breaks WRITES, not
--     just reads
--
-- The open set is mirrored in lib/employees/authenticated-columns.ts and
-- enforced against every read site by `npm run lint:employee-columns`.
--
-- ---------------------------------------------------------------------------
-- ORDER OF OPERATIONS — TWO HARD DEPENDENCIES
-- ---------------------------------------------------------------------------
-- 1. 20260907250000_narrow_employee_star_views.sql MUST already be applied.
--    A security_invoker view is permission-checked against its OWN target list,
--    not against the columns the caller asked for. The three wide views over
--    employees still depend on 97 / 91 / 102 base columns on prod today, so
--    until they are narrowed this grant 42501s the HR masterlist and two
--    dashboard cards for every signed-in user. The probe at the bottom of this
--    file reads every such view and fails loudly if one is still wide.
--
-- 2. The Vercel production deploy carrying PRs 1-2 MUST be live first. The four
--    PII surfaces (employee profile, employee edit form, CSV export, Sheets
--    export) read the closed columns as `authenticated` until that deploy
--    lands; applying this migration before it gives them a 42501 window.
--
-- 🚨 3. AND A CROSS-PR ONE: PR #1073's migration 20260908010000 asserts
--    `has_table_privilege('authenticated','public.employees','select')`. That
--    function returns FALSE once a table-wide grant is replaced by column
--    grants (measured on prod, rolled back) — it is not a synonym for
--    `has_any_column_privilege`. The stamps already order correctly for the CI
--    replay (…010000 < …030000), but on PROD #1073 must be applied BEFORE this
--    file or its DO block raises a false "authenticated lost SELECT".
--
-- ROLLBACK is one statement: `grant select on public.employees to authenticated;`

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. The grant itself
-- ---------------------------------------------------------------------------
-- REVOKE first, then re-grant the open set. Postgres has no "grant all except"
-- form, so the two statements together are the operation.
REVOKE SELECT ON public.employees FROM authenticated;

GRANT SELECT (
  -- ---- roster-safe: the intended long-term open set (30) -------------------
  -- identity / account linkage. id, user_id and linked_user_ids are load-
  -- bearing far beyond employees itself: 39 RLS policies on 20 OTHER tables
  -- join employees on them, and a policy expression is evaluated with the
  -- invoker's COLUMN privileges — revoke one of these and those tables return
  -- 42501 in their entirety, not just an empty result.
  id, user_id, linked_user_ids, person_group_id,
  -- roster identity
  guard_code, previous_guard_codes,
  full_name, full_name_unaccent, first_name, middle_name, last_name, suffix,
  -- posting
  employee_type, employment_type, position, shift, status,
  is_non_confirming, is_placeholder,
  detachment_id, store_id, area,
  photo_url,
  -- tenure / lifecycle
  start_date, end_date, created_at,
  awol_notice_sequence,
  license_expiry_date,
  training_enrollment_synced_at,
  latest_uniform_release,

  -- ---- deferred to PR4: still read by a signed-in surface (36) -------------
  -- Each of these is only open because closing it would 42501 a live page.
  -- home address + geocode
  street, barangay, city, province,
  address_street, address_barangay, address_city, address_postal_code,
  latitude, longitude, geocode_precision, geocoded_at,
  address_fix_note, address_fix_dismissed_at,
  travel_grade_admin, travel_grade_admin_at, travel_grade_admin_context,
  -- contact + identity details
  contact_number, email, emails, birth_date, gender, civil_status, religion,
  -- accessibility / travel (the guard's own form)
  mode_of_transportation, travel_time, travel_time_home,
  travel_time_to_detachment,
  children_visit_frequency, spouse_visit_frequency,
  -- roster/fit builder attributes
  height_feet, height_inches, educational_attainment,
  recruitment_benefit_used,
  -- HR notes
  remarks, remarks_updated_at
) ON public.employees TO authenticated;

-- anon holds a full `arwdDxtm` grant on employees purely from the pre-2026-09-07
-- default privileges. It reads zero rows — every RLS policy on the table is
-- `TO authenticated`, so anon matches no policy for any command — but the grant
-- covers DELETE and TRUNCATE, and TRUNCATE is not RLS-filtered at all. Clear it
-- entirely. (PR #1073 revokes the same grant; a REVOKE of an absent privilege
-- is a no-op, so whichever lands first, the other is harmless.)
REVOKE ALL ON public.employees FROM anon;

-- ---------------------------------------------------------------------------
-- 2. Fail loud rather than ship a grant nobody checked
-- ---------------------------------------------------------------------------
-- Every assertion below has BOTH polarities. A negative control alone cannot
-- tell a real refusal from a broken harness — both raise 42501 — and a catalog
-- assertion alone cannot tell a correct grant from a query returning nothing.
DO $verify$
DECLARE
  expected_open text[] := ARRAY[
    'id','user_id','linked_user_ids','person_group_id',
    'guard_code','previous_guard_codes',
    'full_name','full_name_unaccent','first_name','middle_name','last_name','suffix',
    'employee_type','employment_type','position','shift','status',
    'is_non_confirming','is_placeholder',
    'detachment_id','store_id','area','photo_url',
    'start_date','end_date','created_at','awol_notice_sequence',
    'license_expiry_date','training_enrollment_synced_at','latest_uniform_release',
    'street','barangay','city','province',
    'address_street','address_barangay','address_city','address_postal_code',
    'latitude','longitude','geocode_precision','geocoded_at',
    'address_fix_note','address_fix_dismissed_at',
    'travel_grade_admin','travel_grade_admin_at','travel_grade_admin_context',
    'contact_number','email','emails','birth_date','gender','civil_status','religion',
    'mode_of_transportation','travel_time','travel_time_home','travel_time_to_detachment',
    'children_visit_frequency','spouse_visit_frequency',
    'height_feet','height_inches','educational_attainment','recruitment_benefit_used',
    'remarks','remarks_updated_at'
  ];
  -- The headline RA 10173 set. Redundant with the set-equality check below by
  -- construction, and asserted separately anyway: this is the sentence the
  -- migration exists to make true, and it should fail by name if it ever stops
  -- being true rather than as an off-by-one in a column count.
  sensitive text[] := ARRAY[
    'sss_number','bir_tin','philhealth_prn','hdmf_id','gss_number','license_task_number',
    'atm_number','atm_card_number','atm_bank_name','with_atm',
    'rate','net_worth','father_name','mother_name','father_occupation','mother_occupation'
  ];
  n_cols        int;
  actual_open   text[];
  missing       text[];
  extra         text[];
  leaked        text[];
  rel           text;
  n_views_ok    int := 0;
  n_views_skip  int := 0;
  n_tables_ok   int := 0;
  n_tables_skip int := 0;
  probe_views   text[];
  probe_tables  text[];
  ok_granted    boolean := false;
  denied_closed boolean := false;
  went_dark     text := '';
  policy_cols   text;
  err           text;
BEGIN
  -- --- catalog arm ---------------------------------------------------------
  SELECT count(*) INTO n_cols
  FROM pg_attribute
  WHERE attrelid = 'public.employees'::regclass AND attnum > 0 AND NOT attisdropped;

  -- A column added to employees after this migration was written would be born
  -- OUTSIDE both lists and silently closed (or, if someone re-grants the table,
  -- silently opened). Pin the width so that shows up as a failure here.
  IF n_cols <> 110 THEN
    RAISE EXCEPTION 'public.employees has % columns, expected 110 — a column was added or dropped without being triaged into lib/employees/authenticated-columns.ts', n_cols;
  END IF;

  SELECT array_agg(column_name::text ORDER BY column_name) INTO actual_open
  FROM information_schema.column_privileges
  WHERE table_schema = 'public' AND table_name = 'employees'
    AND grantee = 'authenticated' AND privilege_type = 'SELECT';

  SELECT array_agg(c ORDER BY c) INTO missing
  FROM unnest(expected_open) c WHERE c <> ALL (coalesce(actual_open, '{}'));
  SELECT array_agg(c ORDER BY c) INTO extra
  FROM unnest(coalesce(actual_open, '{}')) c WHERE c <> ALL (expected_open);

  IF missing IS NOT NULL OR extra IS NOT NULL THEN
    RAISE EXCEPTION 'employees column grant does not match the keep-list — missing: %, unexpected: %',
      coalesce(array_to_string(missing, ' '), '(none)'),
      coalesce(array_to_string(extra, ' '), '(none)');
  END IF;

  IF array_length(expected_open, 1) <> 66 THEN
    RAISE EXCEPTION 'the keep-list in this migration has % entries, expected 66', array_length(expected_open, 1);
  END IF;

  SELECT array_agg(DISTINCT column_name::text ORDER BY column_name::text) INTO leaked
  FROM information_schema.column_privileges
  WHERE table_schema = 'public' AND table_name = 'employees'
    AND grantee IN ('authenticated', 'anon') AND privilege_type = 'SELECT'
    AND column_name::text = ANY (sensitive);
  IF leaked IS NOT NULL THEN
    RAISE EXCEPTION 'a sensitive column is still readable by authenticated/anon: %', array_to_string(leaked, ' ');
  END IF;

  -- anon must hold nothing at all, on any verb.
  IF has_table_privilege('anon', 'public.employees', 'select')
     OR has_table_privilege('anon', 'public.employees', 'insert')
     OR has_table_privilege('anon', 'public.employees', 'update')
     OR has_table_privilege('anon', 'public.employees', 'delete')
     OR has_table_privilege('anon', 'public.employees', 'truncate')
     OR has_any_column_privilege('anon', 'public.employees', 'select') THEN
    RAISE EXCEPTION 'anon still holds privileges on public.employees — check for a PUBLIC grant, which REVOKE ... FROM anon does not clear';
  END IF;

  -- service_role is how every admin-gated PII surface reads this table after
  -- PR2. If the revoke caught it, the employee profile, the edit form and both
  -- exports are down.
  IF NOT has_table_privilege('service_role', 'public.employees', 'select') THEN
    RAISE EXCEPTION 'service_role lost SELECT on public.employees — the revoke was too broad (createAdminClient() reads it)';
  END IF;

  -- Guard against the reverse mistake: a stray table-wide re-grant would make
  -- every column readable again and every catalog check above still pass,
  -- because a table-level grant does not appear in column_privileges as an
  -- extra row — it appears as ALL of them.
  IF has_table_privilege('authenticated', 'public.employees', 'select') THEN
    RAISE EXCEPTION 'authenticated still holds a TABLE-wide SELECT on employees — the column grant is decorative';
  END IF;
  IF NOT has_any_column_privilege('authenticated', 'public.employees', 'select') THEN
    RAISE EXCEPTION 'authenticated holds no column privilege on employees at all — the re-grant did not run';
  END IF;

  -- --- live arm: actually read the table as the shared app role -------------
  -- Enumerated from the catalog, not hardcoded: every view whose definition
  -- touches an employees column, and every table whose RLS policy does. Both
  -- are permission-checked against the INVOKER's column privileges, and both
  -- are how a missed column takes down a page that never mentions employees.
  SELECT array_agg(DISTINCT (vn.nspname || '.' || vc.relname) ORDER BY (vn.nspname || '.' || vc.relname))
    INTO probe_views
  FROM pg_depend d
  JOIN pg_rewrite r ON r.oid = d.objid AND d.classid = 'pg_rewrite'::regclass
  JOIN pg_class vc ON vc.oid = r.ev_class
  JOIN pg_namespace vn ON vn.oid = vc.relnamespace
  WHERE d.refobjid = 'public.employees'::regclass AND d.refobjsubid > 0
    AND vc.relkind = 'v' AND vc.relname <> 'employees';

  SELECT array_agg(DISTINCT p.polrelid::regclass::text ORDER BY p.polrelid::regclass::text)
    INTO probe_tables
  FROM pg_depend d
  JOIN pg_policy p ON p.oid = d.objid AND d.classid = 'pg_policy'::regclass
  WHERE d.refobjid = 'public.employees'::regclass AND d.refobjsubid > 0;

  EXECUTE 'SET LOCAL ROLE authenticated';

  -- POSITIVE: a roster column must still be readable. Naming a column matters —
  -- `select 1 from employees` succeeds under ANY column grant (measured), so it
  -- would pass even if only two columns had survived.
  BEGIN
    PERFORM e.full_name, e.guard_code, e.detachment_id FROM public.employees e LIMIT 1;
    ok_granted := true;
  EXCEPTION WHEN OTHERS THEN
    err := sqlstate || ' ' || sqlerrm;
  END;

  -- NEGATIVE: a sensitive column must be refused.
  BEGIN
    PERFORM e.sss_number FROM public.employees e LIMIT 1;
  EXCEPTION WHEN insufficient_privilege THEN
    denied_closed := true;
  END;

  -- Only `insufficient_privilege` is treated as a failure, and only after the
  -- has_table_privilege gate has already excluded relations this role was never
  -- granted. That is the one error class THIS migration can cause, and keeping
  -- the net that tight is deliberate: the same job runs against a
  -- replayed-from-zero database, where a relation can differ from production
  -- for reasons that have nothing to do with a column grant. A migration whose
  -- own control encodes production drift goes red on correct code and teaches
  -- people to merge past it — it has happened twice in this repo already.
  FOREACH rel IN ARRAY coalesce(probe_views, '{}') LOOP
    -- Several of these views are deliberately service_role-only in the
    -- migration history, so a blanket "authenticated can read all of them" is
    -- wrong, not strict.
    IF has_table_privilege('authenticated', rel, 'select') THEN
      BEGIN
        EXECUTE format('SELECT 1 FROM %s LIMIT 1', rel);
        n_views_ok := n_views_ok + 1;
      EXCEPTION
        WHEN insufficient_privilege THEN went_dark := went_dark || ' ' || rel;
        WHEN OTHERS THEN n_views_skip := n_views_skip + 1;
      END;
    ELSE
      n_views_skip := n_views_skip + 1;
    END IF;
  END LOOP;

  FOREACH rel IN ARRAY coalesce(probe_tables, '{}') LOOP
    IF has_table_privilege('authenticated', rel, 'select') THEN
      BEGIN
        EXECUTE format('SELECT 1 FROM %s LIMIT 1', rel);
        n_tables_ok := n_tables_ok + 1;
      EXCEPTION
        WHEN insufficient_privilege THEN went_dark := went_dark || ' ' || rel;
        WHEN OTHERS THEN n_tables_skip := n_tables_skip + 1;
      END;
    ELSE
      n_tables_skip := n_tables_skip + 1;
    END IF;
  END LOOP;

  EXECUTE 'RESET ROLE';

  -- --- static arm: RLS policies of EVERY command ----------------------------
  -- The live probe above executes `SELECT 1 FROM <rel>`, which exercises only
  -- the SELECT policies. A policy attached to INSERT / UPDATE / DELETE whose
  -- USING or WITH CHECK expression reaches a closed employees column is just as
  -- fatal — the write 42501s for every signed-in user — and the probe would
  -- report the table clean. So the policy dependency is also checked STATICALLY,
  -- straight out of pg_depend, which is command-agnostic by construction and
  -- needs no write to prove. This covers employees' own write policies too.
  SELECT string_agg(DISTINCT p.polrelid::regclass::text || '.' || a.attname, ', ')
    INTO policy_cols
  FROM pg_depend d
  JOIN pg_policy p ON p.oid = d.objid AND d.classid = 'pg_policy'::regclass
  JOIN pg_attribute a
    ON a.attrelid = 'public.employees'::regclass AND a.attnum = d.refobjsubid
  WHERE d.refobjid = 'public.employees'::regclass AND d.refobjsubid > 0
    AND NOT has_column_privilege('authenticated', 'public.employees', a.attname, 'select');

  IF policy_cols IS NOT NULL THEN
    RAISE EXCEPTION
      'an RLS policy depends on an employees column the grant closes (%) — every command that policy guards is now 42501 for signed-in users, reads AND writes alike',
      policy_cols;
  END IF;

  IF NOT ok_granted THEN
    RAISE EXCEPTION 'POSITIVE CONTROL FAILED (%) — a roster column is not readable by authenticated, every guard-facing page is down', err;
  END IF;
  IF NOT denied_closed THEN
    RAISE EXCEPTION 'NEGATIVE CONTROL FAILED — employees.sss_number is still readable by authenticated';
  END IF;

  -- THE ARM THAT MATTERS for READ paths — the static policy arm above is what
  -- covers writes. A relation named here is one the column grant just took dark
  -- for every signed-in user: either a view whose target list reaches a closed
  -- column, or a table whose SELECT policy does — and in the second case
  -- the table goes dark ENTIRELY, however unrelated to employees it looks. The
  -- fix is to add the named column to AUTHENTICATED_EMPLOYEE_COLUMNS and to the
  -- grant above, not to loosen this check.
  IF went_dark <> '' THEN
    RAISE EXCEPTION 'the column grant made these unreadable to authenticated:% — a column they depend on is not in the keep-list', went_dark;
  END IF;

  -- Both loops are all-positive assertions, so an EMPTY enumeration would sail
  -- through them: no relation probed, no relation dark, clean pass. These
  -- floors are what makes a silent zero a failure. They are set at what the
  -- migration history alone guarantees — 20260907250000 creates three views
  -- over employees and grants them to authenticated — rather than at the
  -- counts measured on prod (20 views, 23 tables). A floor copied from
  -- production is how a correct migration goes red on a replayed-from-zero
  -- database, which has happened here before; the real strictness lives in
  -- went_dark above, which needs no floor at all.
  IF n_views_ok < 3 THEN
    RAISE EXCEPTION 'only % employees-dependent views were probed (skipped %) — the pg_depend enumeration is broken, not the grant', n_views_ok, n_views_skip;
  END IF;
  IF n_tables_ok < 1 THEN
    RAISE EXCEPTION 'no employees-policy table was probed (skipped %) — the pg_depend enumeration is broken, not the grant', n_tables_skip;
  END IF;

  RAISE NOTICE 'employees column grant OK: % of 110 columns open to authenticated, sensitive set denied, % views and % tables read clean as authenticated (% / % skipped as ungranted)',
    array_length(expected_open, 1), n_views_ok, n_tables_ok, n_views_skip, n_tables_skip;
END
$verify$;

COMMIT;
