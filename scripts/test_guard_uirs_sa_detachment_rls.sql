-- scripts/test_guard_uirs_sa_detachment_rls.sql
--
-- Proves spec §17.3.1 (PR 2a): a detachment-only SA (no sa_store_assignments
-- row, admitted only through detachment_supervisors with
-- position = 'Security Assistant') can SELECT and UPDATE a store-less UIR in
-- their own detachment, is refused in another detachment, and every other arm
-- of "guard_uirs: read scoped" / "guard_uirs: update" is unaffected:
-- store-scoped SAs, guard resubmission (own UIR, for_revision -> pending
-- only), and is_active_user() gating (inactive users refused SELECT + UPDATE,
-- including their own UIR). Also demonstrates (NOTICE only, never asserted as
-- a failure) the two divergences the spec documents as pre-existing and NOT
-- fixed by this PR (the pure-supervisor one was closed by the row scope, 20261201100200: CHECK 11 now asserts 0) and an sa-role profile whose employee
-- row is not employee_type='sa' (the RLS store branch admits them; the app
-- does not).
--
-- CHECK 13-16 close four additional authorization gaps a review flagged as
-- untested: CHECK 13 that a guard cannot resubmit to any destination status
-- other than 'pending' (pre-existing WITH CHECK, unrelated to this PR's new
-- branch — passes before and after); CHECK 14/14b that reassigning an SA's
-- detachment_supervisors row takes effect live (denied from the old
-- detachment, granted into the new one — the "granted into the new one" half
-- needs the new branch, so 14b fails before the fix); CHECK 15/15b that a
-- STORE-scoped SA (sa_store_assignments only, no detachment_supervisors row)
-- can also reach a store-less UIR filed directly against their store's own
-- detachment, via the sa_store_assignments-to-detachment_id union arm of
-- sa_uir_detachment_ids() (also needs the new branch, so fails before the
-- fix); CHECK 16 probes public.sa_uir_detachment_ids() DIRECTLY (it is
-- SECURITY DEFINER and GRANTed to authenticated, so any signed-in caller can
-- invoke it themselves, not only through the two RLS policies) and asserts
-- its returned set for four identities against the ACTUAL defined behaviour
-- — including the two divergences CHECK 12 and CHECK 6/6b already document
-- at the RLS layer: the function itself applies neither an employee_type
-- filter (a non-'sa' employee reached via sa_store_assignments is still
-- admitted, same as CHECK 12) nor an is_active_user() gate (an inactive SA
-- still gets their own detachment back from the raw RPC; is_active_user()
-- only refuses them at the RLS policies that wrap it — CHECK 6/6b). CHECK 16
-- runs BEFORE CHECK 14, while v_sa_det is still assigned to v_det_a.
--
-- BEFORE 20260928100000_guard_uirs_sa_detachment_access.sql is applied,
-- CHECK 1, 2, 9, 14b, 15 and 15b FAIL — that is the point. CHECK 1b/2b/14
-- already pass before the fix too, but only because the old policy denies
-- the detachment-only SA everywhere (no detachment branch exists at all), so
-- a "must be denied" assertion holds by coincidence, not because the fix is
-- present — do not read 1b/2b/14 passing as partial credit for the fix. Run
-- this file once before the migration to see this exact red state, then
-- again after to see ALL PASS. Every OTHER check must already pass before
-- the migration too; a failure there means the fixture is wrong, not the RLS.
-- CHECK 16 is the one exception: public.sa_uir_detachment_ids() is CREATEd
-- by this same migration, so running this file before the migration errors
-- out at CHECK 16 with "function public.sa_uir_detachment_ids() does not
-- exist" (42883) rather than a problems-array assertion — there is no
-- meaningful red state to capture for it, only "does not exist yet".
--
-- HOW TO RUN (local stack only — it writes rows, all rolled back):
--   docker exec -i supabase_db_e2e-ci psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     -f - < scripts/test_guard_uirs_sa_detachment_rls.sql
-- Expected last line, once the migration is applied: NOTICE: guard_uirs SA detachment RLS proof: ALL PASS

\set ON_ERROR_STOP on
begin;

do $proof$
declare
  problems text[] := array[]::text[];
  v_admin              uuid := 'da2a0000-0000-4000-8000-000000000001';
  v_sa_det             uuid := 'da2a0000-0000-4000-8000-000000000002';
  v_sa_store           uuid := 'da2a0000-0000-4000-8000-000000000003';
  v_guard              uuid := 'da2a0000-0000-4000-8000-000000000004';
  v_inactive_sa        uuid := 'da2a0000-0000-4000-8000-000000000005';
  v_inactive_guard     uuid := 'da2a0000-0000-4000-8000-000000000006';
  v_pure_supervisor    uuid := 'da2a0000-0000-4000-8000-000000000007';
  v_sa_role_no_sa_emp  uuid := 'da2a0000-0000-4000-8000-000000000008';

  emp_sa_det           uuid := 'da2a0000-0000-4000-8000-0000000000a1';
  emp_sa_store         uuid := 'da2a0000-0000-4000-8000-0000000000a2';
  emp_guard            uuid := 'da2a0000-0000-4000-8000-0000000000a3';
  emp_inactive_sa      uuid := 'da2a0000-0000-4000-8000-0000000000a4';
  emp_inactive_guard   uuid := 'da2a0000-0000-4000-8000-0000000000a5';
  emp_sa_role_no_sa    uuid := 'da2a0000-0000-4000-8000-0000000000a6';

  v_client   uuid := 'da2a0000-0000-4000-8000-0000000000b1';
  v_det_a    uuid := 'da2a0000-0000-4000-8000-0000000000c1';
  v_det_b    uuid := 'da2a0000-0000-4000-8000-0000000000c2';
  v_det_c    uuid := 'da2a0000-0000-4000-8000-0000000000c3';
  v_store_x  uuid := 'da2a0000-0000-4000-8000-0000000000d1';

  uir_det_a          uuid := 'da2a0000-0000-4000-8000-0000000000e1';
  uir_det_b          uuid := 'da2a0000-0000-4000-8000-0000000000e2';
  uir_store_x        uuid := 'da2a0000-0000-4000-8000-0000000000e3';
  uir_resubmit       uuid := 'da2a0000-0000-4000-8000-0000000000e4';
  uir_inactive_own   uuid := 'da2a0000-0000-4000-8000-0000000000e5';
  uir_resubmit_bad   uuid := 'da2a0000-0000-4000-8000-0000000000e6'; -- CHECK 13: separate from uir_resubmit so CHECK 4's mutation of uir_resubmit doesn't interfere
  uir_det_c_storeless uuid := 'da2a0000-0000-4000-8000-0000000000e7'; -- CHECK 15/15b: store-less UIR at v_det_c, the store-scoped SA's OWN detachment via v_store_x

  all_fixture_ids uuid[];
  v_n       int;
  v_visible uuid[];
  v_status  text;
begin
  all_fixture_ids := array[uir_det_a, uir_det_b, uir_store_x, uir_resubmit, uir_inactive_own];

  -- ---- fixtures (as postgres — RLS does not apply) -------------------------
  insert into auth.users (id, email) values
    (v_admin,             'zz-2a-admin@example.test'),
    (v_sa_det,            'zz-2a-sa-det@example.test'),
    (v_sa_store,          'zz-2a-sa-store@example.test'),
    (v_guard,             'zz-2a-guard@example.test'),
    (v_inactive_sa,       'zz-2a-inactive-sa@example.test'),
    (v_inactive_guard,    'zz-2a-inactive-guard@example.test'),
    (v_pure_supervisor,   'zz-2a-supervisor@example.test'),
    (v_sa_role_no_sa_emp, 'zz-2a-sa-no-emp@example.test');

  -- The auth.users insert above already fired handle_new_user(), which does
  -- its own bare `insert into public.profiles (id, email, full_name)` with
  -- roles/status left at their column defaults (see
  -- 20260915180000_office_link_grants_no_operational_role.sql:31-33). A
  -- plain INSERT here would hit that row's primary key and fail before any
  -- probe runs. ON CONFLICT DO UPDATE, setting exactly the columns this
  -- proof needs, is the same pattern scripts/test_narrative_rev_and_history.sql
  -- uses at its own profiles insert.
  insert into public.profiles (id, email, full_name, roles, status) values
    (v_admin,             'zz-2a-admin@example.test',        'ZZ 2a Admin',          array['admin']::text[],      'active'),
    (v_sa_det,            'zz-2a-sa-det@example.test',        'ZZ 2a SA Det',         array['sa']::text[],         'active'),
    (v_sa_store,          'zz-2a-sa-store@example.test',      'ZZ 2a SA Store',       array['sa']::text[],         'active'),
    (v_guard,             'zz-2a-guard@example.test',         'ZZ 2a Guard',          array['guard']::text[],      'active'),
    (v_inactive_sa,       'zz-2a-inactive-sa@example.test',   'ZZ 2a Inactive SA',    array['sa']::text[],         'pending'),
    (v_inactive_guard,    'zz-2a-inactive-guard@example.test','ZZ 2a Inactive Guard', array['guard']::text[],      'pending'),
    (v_pure_supervisor,   'zz-2a-supervisor@example.test',    'ZZ 2a Supervisor',     array['supervisor']::text[], 'active'),
    (v_sa_role_no_sa_emp, 'zz-2a-sa-no-emp@example.test',     'ZZ 2a SA No Emp',      array['sa']::text[],         'active')
  on conflict (id) do update set
    full_name = excluded.full_name, roles = excluded.roles, status = excluded.status;

  insert into public.employees (id, user_id, employee_type, status, full_name) values
    (emp_sa_det,         v_sa_det,            'sa',    'on_duty', 'ZZ 2a SA Det Employee'),
    (emp_sa_store,       v_sa_store,          'sa',    'on_duty', 'ZZ 2a SA Store Employee'),
    (emp_guard,          v_guard,             'guard', 'on_duty', 'ZZ 2a Guard Employee'),
    (emp_inactive_sa,    v_inactive_sa,       'sa',    'on_duty', 'ZZ 2a Inactive SA Employee'),
    (emp_inactive_guard, v_inactive_guard,    'guard', 'on_duty', 'ZZ 2a Inactive Guard Employee'),
    (emp_sa_role_no_sa,  v_sa_role_no_sa_emp, 'guard', 'on_duty', 'ZZ 2a SA-role No-SA-Employee'); -- deliberately NOT employee_type='sa'

  insert into public.clients (id, name) values (v_client, 'ZZ 2a Client');
  insert into public.detachments (id, name, area, city, client_id) values
    (v_det_a, 'ZZ 2a Detachment A', 'NCR', 'Test', v_client),
    (v_det_b, 'ZZ 2a Detachment B', 'NCR', 'Test', v_client),
    (v_det_c, 'ZZ 2a Detachment C', 'NCR', 'Test', v_client);
  insert into public.stores (id, name, area, client_id, detachment_id) values
    (v_store_x, 'ZZ 2a Store X', 'NCR', v_client, v_det_c);

  -- DEVIATION from plan text: the plan originally assigned BOTH emp_sa_det and
  -- emp_inactive_sa to v_det_a. The detachment_supervisors_sa_uniqueness
  -- trigger (checks employees.employee_type = 'sa', not the position text)
  -- rejects a second 'sa'-typed employee on the same detachment with "A
  -- detachment may have at most one Security Assistant assigned" — confirmed
  -- live against the local DB. emp_inactive_sa is assigned to v_det_c instead
  -- (already has the store-less uir_det_c_storeless fixture used below for
  -- CHECK 15/15b); CHECK 6/6b are repointed from uir_det_a to
  -- uir_det_c_storeless to match. v_det_b is deliberately left with zero SA
  -- rows so CHECK 14's later reassignment of emp_sa_det into it does not hit
  -- the same trigger.
  insert into public.detachment_supervisors (detachment_id, employee_id, position) values
    (v_det_a, emp_sa_det,      'Security Assistant'),
    (v_det_c, emp_inactive_sa, 'Security Assistant');

  insert into public.sa_store_assignments (sa_id, store_id) values
    (emp_sa_store,      v_store_x),
    (emp_sa_role_no_sa, v_store_x); -- divergence fixture: sa_id points at a non-'sa' employee

  insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, incident_date, review_status, what_text) values
    (uir_det_a,           emp_guard,          v_guard,          null,      v_det_a, now(), 'pending',      'det A store-less UIR'),
    (uir_det_b,           emp_guard,          v_guard,          null,      v_det_b, now(), 'pending',      'det B store-less UIR'),
    (uir_store_x,         emp_guard,          v_guard,          v_store_x, v_det_c, now(), 'pending',      'store X UIR'),
    (uir_resubmit,        emp_guard,          v_guard,          null,      v_det_a, now(), 'for_revision', 'guard resubmit UIR'),
    (uir_inactive_own,    emp_inactive_guard, v_inactive_guard, null,      v_det_a, now(), 'for_revision', 'inactive guard own UIR'),
    (uir_resubmit_bad,    emp_guard,          v_guard,          null,      v_det_a, now(), 'for_revision', 'guard resubmit UIR (bad destination target)'),
    (uir_det_c_storeless, emp_guard,          v_guard,          null,      v_det_c, now(), 'pending',      'det C store-less UIR (store SA''s mapped detachment)');

  -- ---- probes (as authenticated, one identity at a time) -------------------
  set local role authenticated;

  -- CHECK 1/2 — detachment-only SA: SELECT + UPDATE own detachment, refused elsewhere.
  perform set_config('request.jwt.claims', json_build_object('sub', v_sa_det, 'role', 'authenticated')::text, true);

  select count(*) into v_n from public.guard_uirs where id = uir_det_a;
  if v_n <> 1 then problems := problems || format('CHECK 1 FAILED: detachment-only SA cannot SELECT uir_det_a (their own detachment) - got %s rows', v_n); end if;

  select count(*) into v_n from public.guard_uirs where id = uir_det_b;
  if v_n <> 0 then problems := problems || format('CHECK 1b FAILED: detachment-only SA can SELECT uir_det_b (a different detachment) - got %s rows, expected 0', v_n); end if;

  update public.guard_uirs set reviewer_notes = 'sa note' where id = uir_det_a;
  get diagnostics v_n = row_count;
  if v_n <> 1 then problems := problems || format('CHECK 2 FAILED: detachment-only SA cannot UPDATE uir_det_a (their own detachment) - %s rows updated', v_n); end if;

  update public.guard_uirs set reviewer_notes = 'sa note' where id = uir_det_b;
  get diagnostics v_n = row_count;
  if v_n <> 0 then problems := problems || format('CHECK 2b FAILED: detachment-only SA can UPDATE uir_det_b (a different detachment) - %s rows updated, expected 0', v_n); end if;

  -- CHECK 3 — store-scoped SA unaffected: still sees their own store, still refused a detachment-only row they have no assignment for.
  perform set_config('request.jwt.claims', json_build_object('sub', v_sa_store, 'role', 'authenticated')::text, true);

  select count(*) into v_n from public.guard_uirs where id = uir_store_x;
  if v_n <> 1 then problems := problems || format('CHECK 3 FAILED: store-scoped SA lost SELECT on their own store''s UIR - got %s rows', v_n); end if;

  select count(*) into v_n from public.guard_uirs where id = uir_det_a;
  if v_n <> 0 then problems := problems || format('CHECK 3b FAILED: store-scoped SA (no detachment_supervisors row) can SELECT uir_det_a - got %s rows, the new branch leaked to a non-detachment-assigned SA', v_n); end if;

  -- CHECK 4 — guard resubmit: own UIR, for_revision -> pending succeeds and is visible back to the guard.
  perform set_config('request.jwt.claims', json_build_object('sub', v_guard, 'role', 'authenticated')::text, true);

  update public.guard_uirs set review_status = 'pending', what_text = 'resubmitted' where id = uir_resubmit;
  get diagnostics v_n = row_count;
  if v_n <> 1 then problems := problems || format('CHECK 4 FAILED: guard resubmit (own UIR, for_revision -> pending) updated %s rows, expected 1', v_n); end if;
  select review_status into v_status from public.guard_uirs where id = uir_resubmit;
  if v_status <> 'pending' then problems := problems || format('CHECK 4b FAILED: resubmitted UIR review_status is %s, expected pending', v_status); end if;

  -- CHECK 5 — same guard, own UIR, wrong status (pending, not for_revision): refused.
  update public.guard_uirs set what_text = 'should not apply' where id = uir_det_a;
  get diagnostics v_n = row_count;
  if v_n <> 0 then problems := problems || format('CHECK 5 FAILED: guard updated their own PENDING UIR outside the for_revision gate - %s rows updated, expected 0', v_n); end if;

  -- CHECK 6 — inactive SA: refused SELECT + UPDATE despite matching the new detachment branch.
  -- (DEVIATION: target is uir_det_c_storeless, not uir_det_a — see the
  -- detachment_supervisors insert comment above for why emp_inactive_sa is
  -- assigned to v_det_c instead of v_det_a.)
  perform set_config('request.jwt.claims', json_build_object('sub', v_inactive_sa, 'role', 'authenticated')::text, true);

  select count(*) into v_n from public.guard_uirs where id = uir_det_c_storeless;
  if v_n <> 0 then problems := problems || format('CHECK 6 FAILED: inactive SA can SELECT uir_det_c_storeless - got %s rows, is_active_user() did not block the new branch', v_n); end if;

  update public.guard_uirs set reviewer_notes = 'inactive sa note' where id = uir_det_c_storeless;
  get diagnostics v_n = row_count;
  if v_n <> 0 then problems := problems || format('CHECK 6b FAILED: inactive SA can UPDATE uir_det_c_storeless - %s rows updated, expected 0', v_n); end if;

  -- CHECK 7 — inactive guard: refused SELECT + UPDATE on their OWN UIR (would otherwise qualify: for_revision, own).
  perform set_config('request.jwt.claims', json_build_object('sub', v_inactive_guard, 'role', 'authenticated')::text, true);

  select count(*) into v_n from public.guard_uirs where id = uir_inactive_own;
  if v_n <> 0 then problems := problems || format('CHECK 7 FAILED: inactive guard can SELECT their own UIR - got %s rows', v_n); end if;

  update public.guard_uirs set review_status = 'pending' where id = uir_inactive_own;
  get diagnostics v_n = row_count;
  if v_n <> 0 then problems := problems || format('CHECK 7b FAILED: inactive guard can UPDATE their own UIR (for_revision -> pending) - %s rows updated, expected 0', v_n); end if;

  -- CHECK 8 — parity control: admin sees every fixture row (assertSaUirAccess admits admins unconditionally).
  perform set_config('request.jwt.claims', json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);

  select count(*) into v_n from public.guard_uirs where id = any(all_fixture_ids);
  if v_n <> 5 then problems := problems || format('CHECK 8 FAILED (CONTROL): admin sees %s of 5 fixture rows - if this is not 5 the fixture itself is broken and every other check above is suspect', v_n); end if;

  -- CHECK 9 — parity sweep: the detachment-only SA's RLS-visible set among the
  -- fixtures must equal what assertSaUirAccess(access, storeId, detachmentId)
  -- would admit for them (access.detachmentIds = {det_a}, no store access): every
  -- fixture AT det_a (uir_det_a, uir_resubmit, uir_inactive_own), nothing else.
  perform set_config('request.jwt.claims', json_build_object('sub', v_sa_det, 'role', 'authenticated')::text, true);

  select coalesce(array_agg(id order by id), array[]::uuid[]) into v_visible
    from public.guard_uirs where id = any(all_fixture_ids);
  if v_visible <> (select array_agg(x order by x) from unnest(array[uir_det_a, uir_resubmit, uir_inactive_own]) x) then
    problems := problems || format('CHECK 9 FAILED (parity): detachment-only SA''s visible set is %s, expected exactly {uir_det_a, uir_resubmit, uir_inactive_own}', v_visible);
  end if;

  -- CHECK 10 — parity sweep: the guard's own-submission visibility (submitted_by
  -- branch, no detachment/store restriction) is unaffected - every fixture they
  -- submitted is visible, uir_inactive_own (a different, inactive guard) is not.
  perform set_config('request.jwt.claims', json_build_object('sub', v_guard, 'role', 'authenticated')::text, true);

  select coalesce(array_agg(id order by id), array[]::uuid[]) into v_visible
    from public.guard_uirs where id = any(all_fixture_ids);
  if v_visible <> (select array_agg(x order by x) from unnest(array[uir_det_a, uir_det_b, uir_store_x, uir_resubmit]) x) then
    problems := problems || format('CHECK 10 FAILED (parity): guard''s visible set is %s, expected exactly their own 4 submissions', v_visible);
  end if;

  -- CHECK 11 — closed by the SA + supervisor row scope (20261201100200): a pure supervisor with NO detachment assignment used to see every
  -- fixture row (the roles && {supervisor,admin} branch had no restriction) while requireSaOrAdmin() threw for them at the app layer. Now RLS
  -- admits only their own rows and their assigned detachments, so the two layers agree: 0 of the 5 fixture rows.
  perform set_config('request.jwt.claims', json_build_object('sub', v_pure_supervisor, 'role', 'authenticated')::text, true);
  select count(*) into v_n from public.guard_uirs where id = any(all_fixture_ids);
  raise notice 'CHECK 11 (row scope): an unassigned pure supervisor sees % of 5 fixture rows over RLS.', v_n;
  if v_n <> 0 then problems := problems || format('CHECK 11 FAILED: an unassigned supervisor must see 0 fixture rows (row scope) - got %s', v_n); end if;

  -- CHECK 12 — documented divergence (NOT a bug of this PR): an sa-role profile
  -- whose employee row is NOT employee_type='sa' is admitted by the RLS store
  -- branch (it only checks employees.id = sa.sa_id, never employee_type) even
  -- though requireSaOrAdmin() would find no 'sa' employee for them and deny.
  perform set_config('request.jwt.claims', json_build_object('sub', v_sa_role_no_sa_emp, 'role', 'authenticated')::text, true);
  select count(*) into v_n from public.guard_uirs where id = uir_store_x;
  raise notice 'CHECK 12 (documented divergence, not a failure): sa-role profile with a non-sa employee row sees uir_store_x via the RLS store branch (% row(s)); requireSaOrAdmin() would deny them.', v_n;
  if v_n <> 1 then problems := problems || format('CHECK 12 FAILED: expected the documented divergence itself (RLS admits) to hold - got %s rows', v_n); end if;

  -- CHECK 13 — invalid guard destination status: the own-branch WITH CHECK
  -- requires the DESTINATION status to be exactly 'pending' (not merely that
  -- the row started as for_revision). A guard trying to self-approve their
  -- own for_revision UIR must be refused. Pre-existing WITH CHECK, untouched
  -- by this PR — passes before and after the migration. Unlike CHECK 5 (the
  -- row's CURRENT status fails USING before WITH CHECK is ever reached),
  -- here USING passes (own row, currently for_revision) and WITH CHECK
  -- fails on the new row, which Postgres reports as an error rather than a
  -- silently-skipped row — caught explicitly, not read off row_count.
  perform set_config('request.jwt.claims', json_build_object('sub', v_guard, 'role', 'authenticated')::text, true);
  begin
    update public.guard_uirs set review_status = 'approved' where id = uir_resubmit_bad;
    problems := problems || format('%s', 'CHECK 13 FAILED: guard set review_status to an invalid destination (approved) on their own for_revision UIR with no error raised');
  exception when insufficient_privilege then
    null; -- expected: RLS WITH CHECK rejects the invalid destination status.
  end;
  select review_status into v_status from public.guard_uirs where id = uir_resubmit_bad;
  if v_status <> 'for_revision' then problems := problems || format('CHECK 13b FAILED: uir_resubmit_bad review_status became %s despite the RLS rejection', v_status); end if;

  -- CHECK 16 — direct RPC probes of public.sa_uir_detachment_ids() itself
  -- (SECURITY DEFINER, STABLE, GRANTed to authenticated — any signed-in
  -- caller can call it directly, not only through the two RLS policies that
  -- wrap it). Asserts the function's ACTUAL defined behaviour per identity,
  -- comparing sets order-independently via array_agg(... order by ...) over
  -- an unnest. Placed here (after CHECK 13, before CHECK 14) because CHECK
  -- 14 below reassigns v_sa_det's detachment_supervisors row — this probe
  -- needs v_sa_det still at v_det_a.

  -- CHECK 16a — guard: no sa_store_assignments row, no detachment_supervisors
  -- row -> empty set.
  perform set_config('request.jwt.claims', json_build_object('sub', v_guard, 'role', 'authenticated')::text, true);
  select coalesce(array_agg(x order by x), array[]::uuid[]) into v_visible
    from unnest((select public.sa_uir_detachment_ids())::uuid[]) x;
  if v_visible <> array[]::uuid[] then
    problems := problems || format('CHECK 16a FAILED: sa_uir_detachment_ids() for a guard returned %s, expected empty', v_visible);
  end if;

  -- CHECK 16b — documented divergence (NOT a bug of this PR, mirrors CHECK
  -- 12): sa-role profile whose employee row is NOT employee_type='sa'
  -- (v_sa_role_no_sa_emp). The function's sa_store_assignments arm joins
  -- employees on sa.sa_id with no employee_type filter, so their store
  -- assignment (emp_sa_role_no_sa -> v_store_x) is still admitted, resolving
  -- to v_store_x's detachment (v_det_c) — the same gap CHECK 12 already
  -- shows at the RLS layer, surfaced directly by the raw RPC here.
  perform set_config('request.jwt.claims', json_build_object('sub', v_sa_role_no_sa_emp, 'role', 'authenticated')::text, true);
  select coalesce(array_agg(x order by x), array[]::uuid[]) into v_visible
    from unnest((select public.sa_uir_detachment_ids())::uuid[]) x;
  raise notice 'CHECK 16b (documented divergence, not a failure): sa_uir_detachment_ids() for sa-role/non-sa-employee = % (v_store_x''s detachment, via the unfiltered sa_store_assignments arm).', v_visible;
  if v_visible <> array[v_det_c] then
    problems := problems || format('CHECK 16b FAILED: sa_uir_detachment_ids() for sa-role/non-sa-employee returned %s, expected exactly {v_det_c}', v_visible);
  end if;

  -- CHECK 16c — detachment-only SA (v_sa_det): admitted only via the
  -- detachment_supervisors branch, still assigned to v_det_a at this point.
  perform set_config('request.jwt.claims', json_build_object('sub', v_sa_det, 'role', 'authenticated')::text, true);
  select coalesce(array_agg(x order by x), array[]::uuid[]) into v_visible
    from unnest((select public.sa_uir_detachment_ids())::uuid[]) x;
  if v_visible <> array[v_det_a] then
    problems := problems || format('CHECK 16c FAILED: sa_uir_detachment_ids() for detachment-only SA returned %s, expected exactly {v_det_a}', v_visible);
  end if;

  -- CHECK 16d — store-scoped SA (v_sa_store): admitted only via the
  -- sa_store_assignments -> stores.detachment_id union arm.
  perform set_config('request.jwt.claims', json_build_object('sub', v_sa_store, 'role', 'authenticated')::text, true);
  select coalesce(array_agg(x order by x), array[]::uuid[]) into v_visible
    from unnest((select public.sa_uir_detachment_ids())::uuid[]) x;
  if v_visible <> array[v_det_c] then
    problems := problems || format('CHECK 16d FAILED: sa_uir_detachment_ids() for store-scoped SA returned %s, expected exactly {v_det_c}', v_visible);
  end if;

  -- CHECK 16e — inactive SA (v_inactive_sa, detachment_supervisors row at
  -- v_det_c): documented, not a failure — the function has NO
  -- is_active_user() gate by design (that gate lives in the two RLS
  -- policies that wrap it, proven refusing this same identity at CHECK
  -- 6/6b). The raw RPC still returns their assignment; assert it contains
  -- nothing beyond their own detachment.
  perform set_config('request.jwt.claims', json_build_object('sub', v_inactive_sa, 'role', 'authenticated')::text, true);
  select coalesce(array_agg(x order by x), array[]::uuid[]) into v_visible
    from unnest((select public.sa_uir_detachment_ids())::uuid[]) x;
  raise notice 'CHECK 16e (documented: the function itself has no is_active_user gate; the policy gates) - inactive SA''s raw sa_uir_detachment_ids() = %; RLS still refuses them (CHECK 6/6b).', v_visible;
  if v_visible <> array[v_det_c] then
    problems := problems || format('CHECK 16e FAILED: sa_uir_detachment_ids() for inactive SA returned %s, expected exactly {v_det_c} (their own detachment, nothing else)', v_visible);
  end if;

  -- CHECK 14/14b — SA reassigned out of scope: revoking and reassigning a
  -- detachment_supervisors row must take effect on the NEXT query, not stay
  -- pinned to whatever sa_uir_detachment_ids() returned earlier in this
  -- session (it is STABLE, not cached across statements). Mutates fixture
  -- data as postgres, then re-probes as the reassigned SA.
  reset role;
  delete from public.detachment_supervisors where detachment_id = v_det_a and employee_id = emp_sa_det;
  insert into public.detachment_supervisors (detachment_id, employee_id, position) values (v_det_b, emp_sa_det, 'Security Assistant');
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', v_sa_det, 'role', 'authenticated')::text, true);

  select count(*) into v_n from public.guard_uirs where id = uir_det_a;
  if v_n <> 0 then problems := problems || format('CHECK 14 FAILED: SA reassigned OUT of det_a can still SELECT uir_det_a - got %s rows, expected 0', v_n); end if;

  select count(*) into v_n from public.guard_uirs where id = uir_det_b;
  if v_n <> 1 then problems := problems || format('CHECK 14b FAILED: SA reassigned INTO det_b cannot SELECT uir_det_b - got %s rows, expected 1', v_n); end if;

  -- CHECK 15/15b — store-assigned SA reading a store-less report in their
  -- store's own (mapped) detachment: sa_uir_detachment_ids()'s
  -- sa_store_assignments-to-stores.detachment_id union arm must admit
  -- v_sa_store into uir_det_c_storeless even though v_sa_store has no
  -- detachment_supervisors row at all — only a store assignment.
  perform set_config('request.jwt.claims', json_build_object('sub', v_sa_store, 'role', 'authenticated')::text, true);

  select count(*) into v_n from public.guard_uirs where id = uir_det_c_storeless;
  if v_n <> 1 then problems := problems || format('CHECK 15 FAILED: store-scoped SA cannot SELECT a store-less UIR in their store''s own detachment (det C) - got %s rows, expected 1', v_n); end if;

  update public.guard_uirs set reviewer_notes = 'store sa note on storeless' where id = uir_det_c_storeless;
  get diagnostics v_n = row_count;
  if v_n <> 1 then problems := problems || format('CHECK 15b FAILED: store-scoped SA cannot UPDATE a store-less UIR in their store''s own detachment (det C) - %s rows updated, expected 1', v_n); end if;

  reset role;

  if array_length(problems, 1) > 0 then
    raise exception E'guard_uirs SA detachment RLS proof failed (% problem(s)):\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  end if;

  raise notice 'guard_uirs SA detachment RLS proof: ALL PASS';
end
$proof$;

rollback;
