-- Close the last 36 columns of public.employees: the home address and its
-- geocode, the contact number, the birth date, the email, and the roster/travel
-- attributes. `authenticated` drops from 66 open columns to 30.
--
-- WHAT CHANGED SINCE 20260908030000. That migration closed 44 columns — the
-- whole RA 10173 government-ID and bank set — and deferred 36 because a
-- signed-in surface still read each one. `authenticated` is ONE Postgres role
-- covering guards, supervisors, SAs and admins, so a column cannot be closed to
-- a guard while any admin page selects it as the logged-in user. Those 36 reads
-- have now been re-routed: to the service-role client behind the gate that
-- already authorized them, or to an own-row path. `npm run lint:employee-columns`
-- is 0 against the 30-column keep-list, and it runs on every PR.
--
-- The 30 that stay open are the roster-safe set: identity and account linkage
-- (id, user_id, linked_user_ids — 39 RLS policies on 20 OTHER tables join
-- employees on these, and a policy expression is evaluated with the invoker's
-- COLUMN privileges), the name and guard code, the posting, and the tenure
-- dates. Nothing in that list identifies where a person lives, how to reach
-- them, or when they were born.
--
-- ---------------------------------------------------------------------------
-- ORDER OF OPERATIONS
-- ---------------------------------------------------------------------------
-- 1. 20260908120000 (the tier-C prerequisites) MUST already be applied. It
--    makes check_employee_email_uniqueness SECURITY DEFINER — without that,
--    closing `email` breaks every signed-in employee WRITE, because that
--    INVOKER trigger's body selects employees.email on every INSERT/UPDATE. It
--    also trims get_terminal_employees_by_last_detachment's RETURNS clause and
--    revokes v_employee_profile_completeness from authenticated, both of which
--    would otherwise 42501. None of the three is a TypeScript read, so the
--    static guard cannot see any of them.
-- 2. The Vercel production deploy carrying this PR MUST be live first. Until it
--    is, the re-routed surfaces still read these columns as `authenticated`.
--
-- ROLLBACK is one statement: `grant select on public.employees to authenticated;`

BEGIN;

REVOKE SELECT ON public.employees FROM authenticated;

GRANT SELECT (
  -- identity / account linkage — load-bearing far beyond employees itself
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
  latest_uniform_release
) ON public.employees TO authenticated;

-- Idempotent belt-and-braces: 20260908030000 already cleared anon, and a REVOKE
-- of an absent privilege is a no-op. Restated because this file is the one that
-- defines the final ACL, and a reader should not have to go find the other.
REVOKE ALL ON public.employees FROM anon;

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
    'license_expiry_date','training_enrollment_synced_at','latest_uniform_release'
  ];
  -- The 44 that 20260908030000 closed, PLUS the tier this migration closes.
  -- Redundant with the set-equality check below by construction, and asserted
  -- separately anyway: these are the sentences the project exists to make true,
  -- and they should fail BY NAME rather than as an off-by-one in a count.
  sensitive text[] := ARRAY[
    -- the RA 10173 set, closed by 20260908030000 and re-asserted here
    'sss_number','bir_tin','philhealth_prn','hdmf_id','gss_number','license_task_number',
    'atm_number','atm_card_number','atm_bank_name','with_atm',
    'rate','net_worth','father_name','mother_name','father_occupation','mother_occupation',
    -- the tier this migration closes
    'street','barangay','city','province','postal_code',
    'address_street','address_barangay','address_city','address_postal_code',
    'latitude','longitude','geocode_precision','geocoded_at',
    'contact_number','email','emails','birth_date','gender','civil_status','religion',
    'height_feet','height_inches','educational_attainment',
    'remarks','remarks_updated_at'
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
  problems      text[] := '{}';
BEGIN
  -- --- catalog arm ---------------------------------------------------------
  SELECT count(*) INTO n_cols
  FROM pg_attribute
  WHERE attrelid = 'public.employees'::regclass AND attnum > 0 AND NOT attisdropped;

  -- A column added to employees after this was written would be born OUTSIDE
  -- both lists and silently closed. Pin the width so that shows up here.
  IF n_cols <> 110 THEN
    problems := problems || format('public.employees has %s columns, expected 110 — a column was added or dropped without being triaged into lib/employees/authenticated-columns.ts', n_cols);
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
    problems := problems || format('the grant does not match the keep-list — missing: %s, unexpected: %s',
      coalesce(array_to_string(missing, ' '), '(none)'),
      coalesce(array_to_string(extra, ' '), '(none)'));
  END IF;

  IF array_length(expected_open, 1) <> 30 THEN
    problems := problems || format('the keep-list in this migration has %s entries, expected 30', array_length(expected_open, 1));
  END IF;

  SELECT array_agg(DISTINCT column_name::text ORDER BY column_name::text) INTO leaked
  FROM information_schema.column_privileges
  WHERE table_schema = 'public' AND table_name = 'employees'
    AND grantee IN ('authenticated', 'anon') AND privilege_type = 'SELECT'
    AND column_name::text = ANY (sensitive);
  IF leaked IS NOT NULL THEN
    problems := problems || format('a sensitive column is still readable by authenticated/anon: %s', array_to_string(leaked, ' '));
  END IF;

  IF has_table_privilege('anon', 'public.employees', 'select')
     OR has_any_column_privilege('anon', 'public.employees', 'select') THEN
    problems := problems || 'anon still holds a SELECT privilege on public.employees';
  END IF;

  -- service_role is how every gated PII surface reads this table now. If the
  -- revoke caught it, the whole app's PII layer is down at once.
  IF NOT has_table_privilege('service_role', 'public.employees', 'select') THEN
    problems := problems || 'service_role lost SELECT on public.employees — every createAdminClient() read of this table is now broken';
  END IF;

  -- The reverse mistake: a stray table-wide re-grant makes every column
  -- readable again while every catalog check above still passes, because a
  -- table-level grant does not appear as an extra column_privileges row — it
  -- appears as ALL of them.
  IF has_table_privilege('authenticated', 'public.employees', 'select') THEN
    problems := problems || 'authenticated still holds a TABLE-wide SELECT on employees — the column grant is decorative';
  END IF;
  IF NOT has_any_column_privilege('authenticated', 'public.employees', 'select') THEN
    problems := problems || 'authenticated holds no column privilege on employees at all — the re-grant did not run';
  END IF;

  -- --- the three prerequisites from 20260908120000 --------------------------
  -- Asserted HERE, not only in the file that made them true: this is the
  -- migration that turns each one from a latent problem into an outage, and on
  -- prod the two files are applied by hand, in order, by a human.
  IF NOT (SELECT prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.proname = 'check_employee_email_uniqueness') THEN
    problems := problems || 'check_employee_email_uniqueness is still SECURITY INVOKER — closing email/emails 42501s EVERY signed-in employee INSERT/UPDATE, because its body selects employees.email';
  END IF;
  IF has_function_privilege('authenticated', 'public.get_terminal_employees_by_last_detachment(uuid[])', 'execute') THEN
    problems := problems || 'authenticated can still EXECUTE get_terminal_employees_by_last_detachment — it is SECURITY INVOKER and its RETURNS clause must no longer name a closed column';
  END IF;
  IF has_table_privilege('authenticated', 'public.v_employee_profile_completeness', 'select') THEN
    problems := problems || 'authenticated can still read v_employee_profile_completeness — its own expressions reach gender, contact_number and birth_date, so it is about to go dark';
  END IF;

  -- --- live arm: actually read the table as the shared app role -------------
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

  -- POSITIVE: naming matters. `select 1 from employees` succeeds under ANY
  -- column grant, so it would pass even if only two columns had survived.
  BEGIN
    PERFORM e.full_name, e.guard_code, e.detachment_id FROM public.employees e LIMIT 1;
    ok_granted := true;
  EXCEPTION WHEN OTHERS THEN
    err := sqlstate || ' ' || sqlerrm;
  END;

  -- NEGATIVE: a column THIS migration closes must be refused. Deliberately
  -- contact_number and not sss_number — sss_number was already closed by
  -- 20260908030000, so it would pass without this migration having done a thing.
  BEGIN
    PERFORM e.contact_number FROM public.employees e LIMIT 1;
  EXCEPTION WHEN insufficient_privilege THEN
    denied_closed := true;
  END;

  FOREACH rel IN ARRAY coalesce(probe_views, '{}') LOOP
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
  -- The live probe above runs `SELECT 1 FROM <rel>`, which exercises SELECT
  -- policies alone. A policy attached to INSERT/UPDATE/DELETE whose USING or
  -- WITH CHECK expression reaches a closed employees column is just as fatal —
  -- the write 42501s for every signed-in user — and the probe would report the
  -- table clean. pg_depend is command-agnostic by construction and needs no
  -- write to prove.
  SELECT string_agg(DISTINCT p.polrelid::regclass::text || '.' || a.attname, ', ')
    INTO policy_cols
  FROM pg_depend d
  JOIN pg_policy p ON p.oid = d.objid AND d.classid = 'pg_policy'::regclass
  JOIN pg_attribute a
    ON a.attrelid = 'public.employees'::regclass AND a.attnum = d.refobjsubid
  WHERE d.refobjid = 'public.employees'::regclass AND d.refobjsubid > 0
    AND NOT has_column_privilege('authenticated', 'public.employees', a.attname, 'select');

  IF policy_cols IS NOT NULL THEN
    problems := problems || format('an RLS policy depends on an employees column this grant closes (%s) — every command that policy guards is now 42501 for signed-in users, reads AND writes alike', policy_cols);
  END IF;

  IF NOT ok_granted THEN
    problems := problems || format('POSITIVE CONTROL FAILED (%s) — a roster column is not readable by authenticated, every guard-facing page is down', err);
  END IF;
  IF NOT denied_closed THEN
    problems := problems || 'NEGATIVE CONTROL FAILED — employees.contact_number is still readable by authenticated, so this migration closed nothing';
  END IF;
  IF went_dark <> '' THEN
    problems := problems || format('the grant made these unreadable to authenticated:%s — a column they depend on is not in the keep-list', went_dark);
  END IF;

  -- Both loops are all-positive assertions, so an EMPTY enumeration would sail
  -- through them. These floors are what makes a silent zero a failure, and they
  -- are set at what the migration history alone guarantees (20260907250000
  -- creates three views over employees and grants two of them to
  -- authenticated), never at the counts measured on production — a floor copied
  -- from prod is how a correct migration goes red on a replayed-from-zero
  -- database, which has happened in this repo before. The real strictness is
  -- went_dark above, which needs no floor at all.
  IF n_views_ok < 2 THEN
    problems := problems || format('only %s employees-dependent views were probed (skipped %s) — the pg_depend enumeration is broken, not the grant', n_views_ok, n_views_skip);
  END IF;
  IF n_tables_ok < 1 THEN
    problems := problems || format('no employees-policy table was probed (skipped %s) — the pg_depend enumeration is broken, not the grant', n_tables_skip);
  END IF;

  -- Accumulate and raise ONCE. Raising on the first failing arm costs a serial
  -- CI round-trip per defect and hides the others (learned the hard way on
  -- #1073, where the red log only ever named one of four broken arms).
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'employees tier-C grant failed: %', array_to_string(problems, ' | ');
  END IF;

  RAISE NOTICE 'employees tier-C grant OK: 30 of 110 columns open to authenticated, home address / contact / birth date / email all denied by name, % views and % tables read clean as authenticated (% / % skipped as ungranted)',
    n_views_ok, n_tables_ok, n_views_skip, n_tables_skip;
END
$verify$;

COMMIT;
