-- Proof for the atomic relief filing (PR 4b, migration A: 20261118120000_gm_file_relief_coverage.sql), executed as the REAL session
-- roles (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
--
-- Under test: public.gm_file_relief_coverage(p_movement jsonb, p_coverage jsonb), SECURITY INVOKER. One call = one transaction: lock
-- the relief guard's employees row, look for an earlier coverage record with the same key (dar_entry_id, relief_guard_id,
-- relief_arrived_at), refuse when the guard is on another open loan (O23), file the on_duty_borrowed movement through
-- gm_file_movement and INSERT (or re-link, M2 / O1 / O10) the dar_relief_coverage row. The RLS that judged the old two-request path
-- judges these writes.
--
--   1. shape and grants
--   2. allow: an admin files; the tier roles (with the injected `admin`) file and re-link (step 1b fixtures)
--   3. deny (42501): supervisor, guard role, inactive admin, no user, service_role, anon; nothing written
--   4. refused payloads (22023)
--   5. M2 matrix: already_recorded / re-link (cancelled, withdrawn, NULL link, guard mismatch, CHANGED borrowing destination: X3) / other_open_loan (O23) / duplicate
--   6. conflict passthrough (first filing and re-link)
--   7. tier-without-literal users file and re-link (B4, flipped by migration E); refusal rolls everything back (a raising trigger; an inactive
--      admin-tier user; a swallowed re-link)
--   8. text tripwire (every RAISE carries an explicit ERRCODE that is not P0001)
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(122);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'pgtap-grc-admin@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000a2', 'pgtap-grc-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000b1', 'pgtap-grc-guard@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000c1', 'pgtap-grc-sup@pgtap.invalid',      'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000d1', 'pgtap-grc-super@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000d2', 'pgtap-grc-dm@pgtap.invalid',       'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000d3', 'pgtap-grc-adminsup@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000e1', 'pgtap-grc-superonly@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000e2', 'pgtap-grc-dmonly@pgtap.invalid',   'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000e3', 'pgtap-grc-inactive-tier@pgtap.invalid', 'authenticated', 'authenticated');
-- profiles_elevated_implies_admin refuses an elevated role without the literal admin; drop it for this transaction only so the
-- B4 fixtures (tier without the literal admin) can exist (the pattern of dar_days_without.test.sql); everything rolls back.
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
-- Real accounts carry the injected `admin` on every tier user (mergeAdminRoles, O26); the two *only fixtures do not (B4: since migration E they file anyway).
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active'   where id = 'a5a5a5a5-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'],                          status = 'inactive' where id = 'a5a5a5a5-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['guard'],                          status = 'active'   where id = 'a5a5a5a5-0000-4000-8000-0000000000b1';
update public.profiles set roles = array['supervisor'],                     status = 'active'   where id = 'a5a5a5a5-0000-4000-8000-0000000000c1';
update public.profiles set roles = array['super_admin', 'admin'],           status = 'active'   where id = 'a5a5a5a5-0000-4000-8000-0000000000d1';
update public.profiles set roles = array['department_manager', 'admin'],    status = 'active'   where id = 'a5a5a5a5-0000-4000-8000-0000000000d2';
-- #2900 PR 0: an admin with no classification cannot edit Deployment (the app refuses it too), so the admin+supervisor fixture gets Deployment edit like admin a1.
update public.profiles set roles = array['admin', 'supervisor'], admin_classifications = array['deployment'], status = 'active' where id = 'a5a5a5a5-0000-4000-8000-0000000000d3';
update public.profiles set roles = array['super_admin'],                    status = 'active'   where id = 'a5a5a5a5-0000-4000-8000-0000000000e1';
update public.profiles set roles = array['department_manager'],             status = 'active'   where id = 'a5a5a5a5-0000-4000-8000-0000000000e2';
update public.profiles set roles = array['super_admin'],                    status = 'inactive' where id = 'a5a5a5a5-0000-4000-8000-0000000000e3';

insert into public.clients (id, name) values ('c5c5c5c5-0000-4000-8000-000000000001', 'pgTAP GRC Client');
-- D1 = the guard's home (the source detachment), D2 = a third site, D3 = the site where the relief guard is lent (the DAR's detachment)
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d5d5d5d5-0000-4000-8000-000000000001', 'pgTAP GRC D1', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01'),
  ('d5d5d5d5-0000-4000-8000-000000000002', 'pgTAP GRC D2', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01'),
  ('d5d5d5d5-0000-4000-8000-000000000003', 'pgTAP GRC D3', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachment_posts (id, detachment_id, post_code, post_name) values
  ('b6b6b6b6-0000-4000-8000-000000000003', 'd5d5d5d5-0000-4000-8000-000000000003', 'P1', 'Post 1'),
  ('b6b6b6b6-0000-4000-8000-000000000001', 'd5d5d5d5-0000-4000-8000-000000000001', 'P1', 'Home post');

create temp table t_r(k text primary key, reply jsonb);
grant all on t_r to authenticated;

-- ---- helpers (pg_temp; callable by the session roles because the RPC is an INVOKER function) ---------------------------------
create function pg_temp.g(n int)   returns uuid language sql immutable as $f$ select ('e5e5e5e5-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;   -- a relief guard
create function pg_temp.dr(n int)  returns uuid language sql immutable as $f$ select ('d6d6d6d6-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;   -- the DAR entry of guard n
create function pg_temp.mid(n int) returns uuid language sql immutable as $f$ select ('f5f5f5f5-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;   -- a fixture movement
-- the claims of a signed-in user (the sub is what auth.uid() reads)
create function pg_temp.as_user(p_id text) returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"' || p_id || '","role":"authenticated"}', true)
$f$;
create function pg_temp.as_admin() returns void language sql as $f$ select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a1') $f$;
-- one guard per scenario: on duty at D1; one DAR entry per guard at D3 (a distinct work date each)
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001' from generate_series(1, 40) n;
-- #2900 PR 5: the loan's destination and date must be the DAR entry's, so every guard has its own post at D3 and its entry is dated like the loans (2026-11-01)
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order)
  select ('b6b6b6b6-0000-4000-8001-' || lpad(n::text, 12, '0'))::uuid, 'd5d5d5d5-0000-4000-8000-000000000003', 'Q' || n, 'Post ' || n, 100 + n from generate_series(1, 40) n;
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, status_code, draft_or_submitted)
  select pg_temp.dr(n), 'd5d5d5d5-0000-4000-8000-000000000003', ('b6b6b6b6-0000-4000-8001-' || lpad(n::text, 12, '0'))::uuid, date '2026-11-01', 'DS', 'present', 'draft'
    from generate_series(1, 40) n;

-- the movement payload of guard n: an on_duty_borrowed loan from D1 (the guard's home) to D3, effective and expected back 2026-11-01 (the DAR action sends the entry's work_date)
create function pg_temp.mv(n int, p_expected text default 'on_duty', p_row_extra jsonb default '{}'::jsonb) returns jsonb language sql as $f$
  select jsonb_build_object('row', jsonb_build_object(
           'guard_id', pg_temp.g(n), 'movement_type', 'on_duty_borrowed', 'detachment_id', 'd5d5d5d5-0000-4000-8000-000000000001',
           'effective_date', '2026-11-01', 'expected_return', '2026-11-01', 'borrowed_to_detachment_id', 'd5d5d5d5-0000-4000-8000-000000000003') || p_row_extra,
         'expected_status', p_expected)
$f$;
-- the coverage payload of guard n (the four required keys), plus p_extra
create function pg_temp.cov(n int, p_extra jsonb default '{}'::jsonb) returns jsonb language sql as $f$
  select jsonb_build_object('dar_entry_id', pg_temp.dr(n), 'relief_guard_id', pg_temp.g(n),
                            'source_detachment_id', 'd5d5d5d5-0000-4000-8000-000000000001',
                            'relief_arrived_at', '2026-11-01T08:00:00+08') || p_extra
$f$;
-- the RPC with the payloads the app sends
create function pg_temp.rc(n int, p_expected text default 'on_duty', p_cov_extra jsonb default '{}'::jsonb) returns jsonb language sql as $f$
  select public.gm_file_relief_coverage(pg_temp.mv(n, p_expected), pg_temp.cov(n, p_cov_extra))
$f$;
create function pg_temp.raw(p_mv jsonb, p_cov jsonb) returns jsonb language sql as $f$ select public.gm_file_relief_coverage(p_mv, p_cov) $f$;
-- "movements/coverage rows/status-audit rows" of guard n; run as the privileged connection
create function pg_temp.cnt(n int) returns text language sql as $f$
  select (select count(*) from public.guard_movement_reports where guard_id = pg_temp.g(n))::text || '/'
      || (select count(*) from public.dar_relief_coverage where relief_guard_id = pg_temp.g(n))::text || '/'
      || (select count(*) from public.employees_status_audit where employee_id = pg_temp.g(n))::text
$f$;
create function pg_temp.snap(p_label text, n int) returns void language sql as $f$ insert into t_r values (p_label, to_jsonb(pg_temp.cnt(n))) $f$;
-- end every open loan of guard n as a cancel / withdraw and put the guard back on duty at home (what the real cancel path leaves)
create function pg_temp.end_loans(n int, p_to text) returns void language plpgsql as $f$
begin
  update public.guard_movement_reports
     set review_status = p_to,
         cancelled_at = case when p_to = 'cancelled' then now() end, cancelled_by = case when p_to = 'cancelled' then 'a5a5a5a5-0000-4000-8000-0000000000a1'::uuid end,
         withdrawn_at = case when p_to = 'withdrawn' then now() end, withdrawn_by = case when p_to = 'withdrawn' then 'a5a5a5a5-0000-4000-8000-0000000000a1'::uuid end
   where guard_id = pg_temp.g(n) and review_status = 'borrowed';
  update public.employees set status = 'on_duty', detachment_id = 'd5d5d5d5-0000-4000-8000-000000000001' where id = pg_temp.g(n);
end $f$;
-- a fixture loan of guard n (as the privileged connection); p_open false = already returned
create function pg_temp.loan(p_id uuid, n int, p_det uuid, p_eff date, p_status text, p_by text, p_returned boolean default false) returns void language sql as $f$
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by,
                                             applied_to_status, borrowed_to_detachment_id, prior_status, prior_detachment_id, returned_at)
  values (p_id, pg_temp.g(n), p_det, 'on_duty_borrowed', p_eff, p_status, p_by::uuid, p_status = 'borrowed',
          'd5d5d5d5-0000-4000-8000-000000000003', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001',
          case when p_returned then timestamptz '2026-10-20 10:00+08' end)
$f$;

-- ===== 1. shape and grants =================================================================================================
select has_function('public', 'gm_file_relief_coverage', array['jsonb', 'jsonb'], 'the RPC exists');
select is((select prosecdef from pg_proc where oid = 'public.gm_file_relief_coverage(jsonb, jsonb)'::regprocedure), true, 'it is SECURITY DEFINER behind _gm_require(section:manhour) (#2900 PR 5)');
select is((select provolatile from pg_proc where oid = 'public.gm_file_relief_coverage(jsonb, jsonb)'::regprocedure), 'v', 'it is VOLATILE');
select ok((select 'search_path=public, pg_temp' = any (p.proconfig) from pg_proc p where p.oid = 'public.gm_file_relief_coverage(jsonb, jsonb)'::regprocedure),
          'proconfig pins search_path = public, pg_temp (h33)');
select ok((select 'lock_timeout=5s' = any (p.proconfig) from pg_proc p where p.oid = 'public.gm_file_relief_coverage(jsonb, jsonb)'::regprocedure),
          'proconfig carries lock_timeout = 5s (a wait on the guard row longer than 5 s raises 55P03 with nothing written)');
select is(has_function_privilege('anon', 'public.gm_file_relief_coverage(jsonb, jsonb)', 'EXECUTE'), false, 'anon cannot execute');
select is(has_function_privilege('authenticated', 'public.gm_file_relief_coverage(jsonb, jsonb)', 'EXECUTE'), true, 'authenticated can execute');
select is(has_function_privilege('service_role', 'public.gm_file_relief_coverage(jsonb, jsonb)', 'EXECUTE'), false, 'service_role cannot execute (revoked explicitly)');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = 'public.gm_file_relief_coverage(jsonb, jsonb)'::regprocedure and a.grantee = 0), 0, 'PUBLIC has no EXECUTE');
select is((select array_agg(distinct pg_get_userbyid(a.grantee)::text order by pg_get_userbyid(a.grantee)::text)
             from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.gm_file_relief_coverage(jsonb, jsonb)'::regprocedure),
          array['authenticated', 'postgres'], 'the ACL is exactly the owner and authenticated');
select is((select count(*)::int from pg_proc where proname = 'gm_file_relief_coverage' and pronamespace = 'public'::regnamespace), 1,
          'exactly one gm_file_relief_coverage overload exists');

-- ===== 2. allow: an admin files ============================================================================================
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('a1', pg_temp.rc(1, p_cov_extra => jsonb_build_object(
  'source_post_id', 'b6b6b6b6-0000-4000-8000-000000000001', 'relief_dispatched_at', '2026-11-01T06:30:00+08',
  'relief_expected_at', '2026-11-01T07:30:00+08', 'relief_departed_at', '2026-11-01T17:00:00+08',
  'relief_lateness_reason', 'traffic', 'notes', 'pgTAP relief')));
reset role;

select is((select reply->>'status' from t_r where k = 'a1'), 'committed', 'admin: committed');
select is((select (reply->>'applied')::boolean from t_r where k = 'a1'), true, 'admin: the loan is applied');
select is((select (reply->>'relinked')::boolean from t_r where k = 'a1'), false, 'admin: relinked is false on a first filing');
select results_eq(
  $$ select m.movement_type, m.review_status, m.applied_to_status, m.prior_status, m.submitted_by::text, m.detachment_id::text, m.borrowed_to_detachment_id::text
       from public.guard_movement_reports m where m.guard_id = pg_temp.g(1) $$,
  $$ values ('on_duty_borrowed'::text, 'borrowed'::text, true, 'on_duty'::text, 'a5a5a5a5-0000-4000-8000-0000000000a1'::text,
             'd5d5d5d5-0000-4000-8000-000000000001'::text, 'd5d5d5d5-0000-4000-8000-000000000003'::text) $$,
  'admin: exactly one applied on_duty_borrowed loan from the home detachment to D3');
select results_eq(
  $$ select status, detachment_id::text from public.employees where id = pg_temp.g(1) $$,
  $$ values ('borrowed'::text, 'd5d5d5d5-0000-4000-8000-000000000003'::text) $$,
  'admin: the guard is borrowed and moved to the destination');
select results_eq(
  $$ select c.relief_movement_id::text, c.created_by::text, c.source_detachment_id::text, c.dar_entry_id::text,
            c.source_post_id::text, c.relief_lateness_reason, c.notes, c.relief_lateness_minutes, c.id::text
       from public.dar_relief_coverage c where c.relief_guard_id = pg_temp.g(1) $$,
  $$ values ((select reply->>'id' from t_r where k = 'a1'), 'a5a5a5a5-0000-4000-8000-0000000000a1'::text, 'd5d5d5d5-0000-4000-8000-000000000001'::text,
             pg_temp.dr(1)::text, 'b6b6b6b6-0000-4000-8000-000000000001'::text, 'traffic'::text, 'pgTAP relief'::text, 30, (select reply->>'coverage_id' from t_r where k = 'a1')) $$,
  'admin: one coverage row linked to the reply movement, created_by = the actor, optional fields stored, lateness minutes generated');
select is(pg_temp.cnt(1), '1/1/1', 'admin: one movement, one coverage row, one status-audit row');

-- the tier roles (real accounts carry the injected `admin`; step 1b / O26): each files AND re-links through the real function
-- under the CURRENT coverage policies. Guard 2 = super_admin+admin, 3 = department_manager+admin, 4 = admin+supervisor.
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000d1');
insert into t_r values ('t2a', pg_temp.rc(2));
reset role;
select pg_temp.end_loans(2, 'cancelled');
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000d1');
insert into t_r values ('t2b', pg_temp.rc(2));
reset role;
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000d2');
insert into t_r values ('t3a', pg_temp.rc(3));
reset role;
select pg_temp.end_loans(3, 'cancelled');
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000d2');
insert into t_r values ('t3b', pg_temp.rc(3));
reset role;
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000d3');
insert into t_r values ('t4a', pg_temp.rc(4));
reset role;
select pg_temp.end_loans(4, 'cancelled');
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000d3');
insert into t_r values ('t4b', pg_temp.rc(4));
reset role;
select results_eq(
  $$ select (select reply->>'status' from t_r where k = 't2a'), (select (reply->>'relinked')::boolean from t_r where k = 't2a'),
            (select reply->>'status' from t_r where k = 't2b'), (select (reply->>'relinked')::boolean from t_r where k = 't2b') $$,
  $$ values ('committed'::text, false, 'committed'::text, true) $$, 'super_admin+admin: files, then re-links');
select results_eq(
  $$ select (select reply->>'status' from t_r where k = 't3a'), (select (reply->>'relinked')::boolean from t_r where k = 't3a'),
            (select reply->>'status' from t_r where k = 't3b'), (select (reply->>'relinked')::boolean from t_r where k = 't3b') $$,
  $$ values ('committed'::text, false, 'committed'::text, true) $$, 'department_manager+admin: files, then re-links');
select results_eq(
  $$ select (select reply->>'status' from t_r where k = 't4a'), (select (reply->>'relinked')::boolean from t_r where k = 't4a'),
            (select reply->>'status' from t_r where k = 't4b'), (select (reply->>'relinked')::boolean from t_r where k = 't4b') $$,
  $$ values ('committed'::text, false, 'committed'::text, true) $$, 'admin+supervisor: files, then re-links');
select results_eq(
  $$ select n, (select count(*)::int from public.dar_relief_coverage c where c.relief_guard_id = pg_temp.g(n)),
            (select c.relief_movement_id::text from public.dar_relief_coverage c where c.relief_guard_id = pg_temp.g(n)),
            (select count(*)::int from public.guard_movement_reports m where m.guard_id = pg_temp.g(n)),
            (select e.status from public.employees e where e.id = pg_temp.g(n))
       from generate_series(2, 4) n order by n $$,
  $$ values (2, 1, (select reply->>'id' from t_r where k = 't2b'), 2, 'borrowed'::text),
            (3, 1, (select reply->>'id' from t_r where k = 't3b'), 2, 'borrowed'::text),
            (4, 1, (select reply->>'id' from t_r where k = 't4b'), 2, 'borrowed'::text) $$,
  'the tier roles: still ONE coverage row each, pointing at the new movement; two movements (the cancelled one stays); the guard is borrowed');

-- ===== 3. deny (42501), nothing written ======================================================================================
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000c1');
select throws_ok($$ select pg_temp.rc(5) $$, '42501', 'Admin access required', 'a supervisor is refused');
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000b1');
select throws_ok($$ select pg_temp.rc(5) $$, '42501', 'Admin access required', 'a guard-role user is refused');
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a2');
select throws_ok($$ select pg_temp.rc(5) $$, '42501', 'Not signed in or the account is not active', 'an inactive admin is refused');
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok($$ select pg_temp.rc(5) $$, '42501', 'Not signed in or the account is not active', 'authenticated with no user (auth.uid() null) is refused');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select throws_ok($$ select pg_temp.rc(5) $$, '42501', 'permission denied for function gm_file_relief_coverage', 'service_role is refused (no EXECUTE)');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select pg_temp.rc(5) $$, '42501', 'permission denied for function gm_file_relief_coverage', 'anon is refused');
reset role;
select is(pg_temp.cnt(5), '0/0/0', 'after every refusal: no movement, no coverage row, no status-audit row');
select is((select status from public.employees where id = pg_temp.g(5)), 'on_duty', 'after every refusal the guard is untouched');

-- ===== 4. refused payloads (22023), nothing written ==========================================================================
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ select pg_temp.rc(5, p_cov_extra => '{"relief_movement_id":"f5f5f5f5-0000-4000-8000-000000000001"}') $$, '22023',
                 'gm_file_relief_coverage: coverage key "relief_movement_id" is set by the function and may not be supplied', 'forged relief_movement_id is refused');
select throws_ok($$ select pg_temp.rc(5, p_cov_extra => '{"created_by":"a5a5a5a5-0000-4000-8000-0000000000b1"}') $$, '22023',
                 'gm_file_relief_coverage: coverage key "created_by" is set by the function and may not be supplied', 'forged created_by is refused');
select throws_ok($$ select pg_temp.rc(5, p_cov_extra => '{"id":"f5f5f5f5-0000-4000-8000-000000000002"}') $$, '22023',
                 'gm_file_relief_coverage: coverage key "id" is set by the function and may not be supplied', 'a caller-chosen id is refused');
select throws_ok($$ select pg_temp.rc(5, p_cov_extra => '{"relief_lateness_minutes":5}') $$, '22023',
                 'gm_file_relief_coverage: coverage key "relief_lateness_minutes" is set by the function and may not be supplied', 'the generated lateness column is refused');
select throws_ok($$ select pg_temp.rc(5, p_cov_extra => '{"bogus":1}') $$, '22023',
                 'gm_file_relief_coverage: coverage key "bogus" is not allowed', 'an unknown coverage key is refused');
select throws_ok($$ select public.gm_file_relief_coverage(pg_temp.mv(5), pg_temp.cov(5) - 'relief_arrived_at') $$, '22023',
                 'gm_file_relief_coverage: coverage needs dar_entry_id, relief_guard_id, source_detachment_id and relief_arrived_at', 'a missing required key is refused');
select throws_ok($$ select public.gm_file_relief_coverage('[]'::jsonb, pg_temp.cov(5)) $$, '22023',
                 'gm_file_relief_coverage: arguments must be JSON objects', 'a non-object movement is refused');
select throws_ok($$ select pg_temp.raw(pg_temp.mv(5, p_row_extra => jsonb_build_object('guard_id', pg_temp.g(6))), pg_temp.cov(5)) $$, '22023',
                 'gm_file_relief_coverage: the movement guard must be the relief guard', 'a movement for another guard is refused');
select throws_ok($$ select pg_temp.raw(pg_temp.mv(5, p_row_extra => '{"detachment_id":"d5d5d5d5-0000-4000-8000-000000000002"}'), pg_temp.cov(5)) $$, '22023',
                 'gm_file_relief_coverage: the movement detachment must be the source detachment', 'a movement for another home detachment is refused');
select throws_ok($$ select pg_temp.raw(pg_temp.mv(5, p_row_extra => '{"movement_type":"on_sick_leave"}'), pg_temp.cov(5)) $$, '22023',
                 'gm_file_relief_coverage: the movement must be an on_duty_borrowed loan', 'a non-loan movement is refused');
reset role;
select is(pg_temp.cnt(5) || '/' || pg_temp.cnt(6), '0/0/0/0/0/0', 'after every refused payload nothing was written');

-- ===== 5. the M2 matrix (each: a second call with the same key) =============================================================
-- (a) linked movement live (borrowed) + matching home -> already_recorded, nothing written
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('a_1', pg_temp.rc(11));
reset role;
select pg_temp.snap('a_snap', 11);
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('a_2', pg_temp.rc(11, 'borrowed'));
reset role;
select is((select reply->>'status' from t_r where k = 'a_2'), 'already_recorded', 'M2 (a): a live linked movement with the same home -> already_recorded');
select is((select reply->>'id' from t_r where k = 'a_2'), (select reply->>'id' from t_r where k = 'a_1'), 'M2 (a): the reply carries the existing movement id');
select is((select reply->>'coverage_id' from t_r where k = 'a_2'), (select reply->>'coverage_id' from t_r where k = 'a_1'), 'M2 (a): the reply carries the existing coverage id');
select is(to_jsonb(pg_temp.cnt(11)), (select reply from t_r where k = 'a_snap'), 'M2 (a): nothing written (movement, coverage and audit counts unchanged)');
select results_eq($$ select status, detachment_id::text from public.employees where id = pg_temp.g(11) $$,
                  $$ values ('borrowed'::text, 'd5d5d5d5-0000-4000-8000-000000000003'::text) $$, 'M2 (a): the employee is untouched (still on the first loan)');

-- (b) linked movement cancelled -> committed, relinked, the SAME coverage row now points at the new movement
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('b_1', pg_temp.rc(12));
reset role;
select pg_temp.end_loans(12, 'cancelled');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('b_2', pg_temp.rc(12));
reset role;
select results_eq($$ select reply->>'status', (reply->>'relinked')::boolean, (reply->>'applied')::boolean from t_r where k = 'b_2' $$,
                  $$ values ('committed'::text, true, true) $$, 'M2 (b): a cancelled linked movement -> committed, relinked, applied');
select is((select reply->>'coverage_id' from t_r where k = 'b_2'), (select reply->>'coverage_id' from t_r where k = 'b_1'), 'M2 (b): the reply names the SAME coverage row');
select results_eq($$ select count(*)::int, min(c.relief_movement_id::text) from public.dar_relief_coverage c where c.relief_guard_id = pg_temp.g(12) $$,
                  $$ values (1, (select reply->>'id' from t_r where k = 'b_2')) $$, 'M2 (b): still ONE coverage row, now pointing at the new movement');
select isnt((select reply->>'id' from t_r where k = 'b_2'), (select reply->>'id' from t_r where k = 'b_1'), 'M2 (b): the new movement is a different row');
select results_eq($$ select count(*)::int, count(*) filter (where review_status = 'borrowed')::int from public.guard_movement_reports where guard_id = pg_temp.g(12) $$,
                  $$ values (2, 1) $$, 'M2 (b): two movements, the old one cancelled, one live loan');
select results_eq($$ select status, detachment_id::text from public.employees where id = pg_temp.g(12) $$,
                  $$ values ('borrowed'::text, 'd5d5d5d5-0000-4000-8000-000000000003'::text) $$, 'M2 (b): the guard is moved again');

-- (c) linked movement withdrawn -> the same as (b)
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('c_1', pg_temp.rc(13));
reset role;
select pg_temp.end_loans(13, 'withdrawn');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('c_2', pg_temp.rc(13));
reset role;
select results_eq($$ select reply->>'status', (reply->>'relinked')::boolean, reply->>'coverage_id' from t_r where k = 'c_2' $$,
                  $$ values ('committed'::text, true, (select reply->>'coverage_id' from t_r where k = 'c_1')) $$, 'M2 (c): a withdrawn linked movement -> committed, relinked, same coverage row');
select results_eq($$ select count(*)::int, min(c.relief_movement_id::text) from public.dar_relief_coverage c where c.relief_guard_id = pg_temp.g(13) $$,
                  $$ values (1, (select reply->>'id' from t_r where k = 'c_2')) $$, 'M2 (c): one coverage row pointing at the new movement');

-- (d) relief_movement_id NULL (the movement was deleted: FK ON DELETE SET NULL) -> committed, re-linked, never "already recorded"
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('d_1', pg_temp.rc(14));
reset role;
delete from public.guard_movement_reports where id = (select (reply->>'id')::uuid from t_r where k = 'd_1');
update public.employees set status = 'on_duty', detachment_id = 'd5d5d5d5-0000-4000-8000-000000000001' where id = pg_temp.g(14);
select is((select relief_movement_id from public.dar_relief_coverage where relief_guard_id = pg_temp.g(14)), null, 'M2 (d) fixture: the link is NULL after the movement was deleted');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('d_2', pg_temp.rc(14));
reset role;
select results_eq($$ select reply->>'status', (reply->>'relinked')::boolean, reply->>'coverage_id' from t_r where k = 'd_2' $$,
                  $$ values ('committed'::text, true, (select reply->>'coverage_id' from t_r where k = 'd_1')) $$, 'M2 (d): a NULL link -> committed, relinked, same coverage row');
select results_eq($$ select count(*)::int, min(c.relief_movement_id::text) from public.dar_relief_coverage c where c.relief_guard_id = pg_temp.g(14) $$,
                  $$ values (1, (select reply->>'id' from t_r where k = 'd_2')) $$, 'M2 (d): one coverage row pointing at the new movement');

-- (e) (O23) the linked movement is live AND open but for ANOTHER home -> other_open_loan, NOTHING written
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('e_1', pg_temp.rc(15));
reset role;
update public.guard_movement_reports set detachment_id = 'd5d5d5d5-0000-4000-8000-000000000002' where id = (select (reply->>'id')::uuid from t_r where k = 'e_1');
select pg_temp.snap('e_snap', 15);
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('e_2', pg_temp.rc(15, 'borrowed'));
reset role;
select is((select reply from t_r where k = 'e_2'), '{"status":"other_open_loan"}'::jsonb, 'M2 (e) / O23: a live open loan for another home -> exactly {"status":"other_open_loan"}');
select is(to_jsonb(pg_temp.cnt(15)), (select reply from t_r where k = 'e_snap'), 'M2 (e): nothing written (movement, coverage, audit counts unchanged)');
select results_eq($$ select c.relief_movement_id::text, c.source_detachment_id::text from public.dar_relief_coverage c where c.relief_guard_id = pg_temp.g(15) $$,
                  $$ values ((select reply->>'id' from t_r where k = 'e_1'), 'd5d5d5d5-0000-4000-8000-000000000001'::text) $$, 'M2 (e): the coverage row is untouched (link and source detachment)');
select results_eq($$ select status, detachment_id::text from public.employees where id = pg_temp.g(15) $$,
                  $$ values ('borrowed'::text, 'd5d5d5d5-0000-4000-8000-000000000003'::text) $$, 'M2 (e): the employee is untouched');
-- the same payload files cleanly once that loan is returned (here: returned and the guard put back)
update public.guard_movement_reports set returned_at = timestamptz '2026-11-02 09:00+08' where id = (select (reply->>'id')::uuid from t_r where k = 'e_1');
update public.employees set status = 'on_duty', detachment_id = 'd5d5d5d5-0000-4000-8000-000000000001' where id = pg_temp.g(15);
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('e_3', pg_temp.rc(15));
reset role;
select results_eq($$ select reply->>'status', (reply->>'relinked')::boolean from t_r where k = 'e_3' $$,
                  $$ values ('committed'::text, true) $$, 'M2 (e): after that loan is returned, the same payload commits and re-links');

-- (e2) a guard with an open loan of another date, no coverage row (opened by the admin)
select pg_temp.loan(pg_temp.mid(1), 16, 'd5d5d5d5-0000-4000-8000-000000000001', date '2026-10-15', 'borrowed', 'a5a5a5a5-0000-4000-8000-0000000000a1');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('e2', pg_temp.rc(16));
reset role;
select is((select reply from t_r where k = 'e2'), '{"status":"other_open_loan"}'::jsonb, 'O23: an open loan of another date (no coverage row) -> other_open_loan');
select is(pg_temp.cnt(16), '1/0/0', 'O23: nothing written (only the fixture loan exists)');
-- (e3) the open loan was filed by the system actor with the SAME key: it would not park the new filing, so it is refused too
select pg_temp.loan(pg_temp.mid(2), 17, 'd5d5d5d5-0000-4000-8000-000000000001', date '2026-11-01', 'borrowed', '00000000-0000-0000-0000-0000000005a5');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('e3', pg_temp.rc(17));
reset role;
select is((select reply from t_r where k = 'e3'), '{"status":"other_open_loan"}'::jsonb, 'O23: an open loan of the SAME key filed by the system actor (not a duplicate for gm_file_movement) -> other_open_loan');
select is(pg_temp.cnt(17), '1/0/0', 'O23: nothing written (only the fixture loan exists)');
-- (e4) an open loan opened by someone else (a supervisor), another home
select pg_temp.loan(pg_temp.mid(3), 18, 'd5d5d5d5-0000-4000-8000-000000000002', date '2026-11-01', 'borrowed', 'a5a5a5a5-0000-4000-8000-0000000000c1');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('e4', pg_temp.rc(18));
reset role;
select is((select reply from t_r where k = 'e4'), '{"status":"other_open_loan"}'::jsonb, 'O23: an open loan opened by someone else for another home -> other_open_loan');
select is(pg_temp.cnt(18), '1/0/0', 'O23: nothing written (only the fixture loan exists)');
select is((select status from public.employees where id = pg_temp.g(18)), 'on_duty', 'O23: the guard is untouched');

-- NOT refused: an open same-key duplicate (parks, as today: the coverage row is saved, linked to the parked movement) ...
select pg_temp.loan(pg_temp.mid(4), 19, 'd5d5d5d5-0000-4000-8000-000000000001', date '2026-11-01', 'borrowed', 'a5a5a5a5-0000-4000-8000-0000000000a1');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('g_1', pg_temp.rc(19));
reset role;
select results_eq($$ select reply->>'status', (reply->>'applied')::boolean, reply->>'duplicate_of', (reply->>'relinked')::boolean from t_r where k = 'g_1' $$,
                  $$ values ('committed'::text, false, pg_temp.mid(4)::text, false) $$, 'a same-key open loan is a genuine duplicate: committed, parked behind it, not applied');
select results_eq($$ select count(*)::int, min(c.relief_movement_id::text) from public.dar_relief_coverage c where c.relief_guard_id = pg_temp.g(19) $$,
                  $$ values (1, (select reply->>'id' from t_r where k = 'g_1')) $$, 'the coverage row is saved, linked to the parked row');
select is((select status from public.employees where id = pg_temp.g(19)), 'on_duty', 'the guard is not moved by a parked duplicate');
-- (g) ... and the linked needs_review parked duplicate is live -> already_recorded
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('g_2', pg_temp.rc(19));
reset role;
select results_eq($$ select reply->>'status', reply->>'id' from t_r where k = 'g_2' $$,
                  $$ values ('already_recorded'::text, (select reply->>'id' from t_r where k = 'g_1')) $$, 'M2 (g): a linked live needs_review parked duplicate -> already_recorded');
select is(pg_temp.cnt(19), '2/1/0', 'M2 (g): nothing more written (the fixture loan and the parked row, one coverage row)');

-- NOT refused: returned / cancelled / withdrawn / pending loans of the guard do not block a filing
select pg_temp.loan(pg_temp.mid(5),  20, 'd5d5d5d5-0000-4000-8000-000000000002', date '2026-10-01', 'borrowed',  'a5a5a5a5-0000-4000-8000-0000000000a1', true);
select pg_temp.loan(pg_temp.mid(6),  20, 'd5d5d5d5-0000-4000-8000-000000000002', date '2026-10-02', 'cancelled', 'a5a5a5a5-0000-4000-8000-0000000000a1');
select pg_temp.loan(pg_temp.mid(7),  20, 'd5d5d5d5-0000-4000-8000-000000000002', date '2026-10-03', 'withdrawn', 'a5a5a5a5-0000-4000-8000-0000000000a1');
select pg_temp.loan(pg_temp.mid(8),  20, 'd5d5d5d5-0000-4000-8000-000000000002', date '2026-10-04', 'pending',   'a5a5a5a5-0000-4000-8000-0000000000a1');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('n_1', pg_temp.rc(20));
reset role;
select results_eq($$ select reply->>'status', (reply->>'applied')::boolean from t_r where k = 'n_1' $$,
                  $$ values ('committed'::text, true) $$, 'a returned, a cancelled, a withdrawn and a pending loan do not block: committed and applied');

-- (f) linked movement live but its guard differs (fixture corruption) -> re-linked
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('f_1', pg_temp.rc(21));
reset role;
update public.guard_movement_reports set guard_id = pg_temp.g(22) where id = (select (reply->>'id')::uuid from t_r where k = 'f_1');
update public.employees set status = 'on_duty', detachment_id = 'd5d5d5d5-0000-4000-8000-000000000001' where id = pg_temp.g(21);
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('f_2', pg_temp.rc(21));
reset role;
select results_eq($$ select reply->>'status', (reply->>'relinked')::boolean from t_r where k = 'f_2' $$,
                  $$ values ('committed'::text, true) $$, 'M2 (f): a live linked movement of ANOTHER guard -> committed, re-linked');
select results_eq($$ select count(*)::int, min(c.relief_movement_id::text) from public.dar_relief_coverage c where c.relief_guard_id = pg_temp.g(21) $$,
                  $$ values (1, (select reply->>'id' from t_r where k = 'f_2')) $$, 'M2 (f): one coverage row pointing at the new movement');

-- (h) a different relief_arrived_at is a different record by definition: a NEW coverage row
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('h_1', pg_temp.rc(23));
insert into t_r values ('h_2', pg_temp.rc(23, 'borrowed', '{"relief_arrived_at":"2026-11-01T10:00:00+08"}'));
reset role;
select results_eq($$ select reply->>'status', (reply->>'relinked')::boolean from t_r where k = 'h_2' $$,
                  $$ values ('committed'::text, false) $$, 'M2 (h): a different arrival time is a new record (committed, not relinked)');
select isnt((select reply->>'coverage_id' from t_r where k = 'h_2'), (select reply->>'coverage_id' from t_r where k = 'h_1'), 'M2 (h): a different coverage row');
select is((select count(*)::int from public.dar_relief_coverage where relief_guard_id = pg_temp.g(23)), 2, 'M2 (h): two coverage rows');

-- (i) #2900 PR 5: the loan's destination and date are the DAR entry's (D3, 2026-11-01). X3 (owner 2026-11-12) let a retry of the same key name ANOTHER destination (or none) and re-linked the
--     coverage row; with the destination bound to the DAR entry such a retry is refused before anything is written, whatever state the first loan is in.
create function pg_temp.dest(p_dest text) returns jsonb language sql as $f$ select jsonb_build_object('borrowed_to_detachment_id', p_dest) $f$;
-- (i1) first loan live and open (to D3); the retry names D2 -> other_open_loan (R1-B4: the open loan is to another destination), nothing written
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('i1_1', pg_temp.rc(32));
select is(pg_temp.raw(pg_temp.mv(32, 'borrowed', pg_temp.dest('d5d5d5d5-0000-4000-8000-000000000002')), pg_temp.cov(32)), '{"status":"other_open_loan"}'::jsonb,
          'PR 5 (i1), R1-B4: a retry that names another destination than the open loan''s is other_open_loan, nothing written (catches a loan bound to nothing)');
reset role;
select results_eq($$ select (select count(*)::int from public.dar_relief_coverage c where c.relief_guard_id = pg_temp.g(32)), (select count(*)::int from public.guard_movement_reports m where m.guard_id = pg_temp.g(32)) $$,
                  $$ values (1, 1) $$, 'PR 5 (i1): still one coverage row and one movement');
-- (i2) first loan ended (cancelled), the retry names another destination -> 22023
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('i2_1', pg_temp.rc(33));
reset role;
select pg_temp.end_loans(33, 'cancelled');
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ select pg_temp.raw(pg_temp.mv(33, 'on_duty', pg_temp.dest('d5d5d5d5-0000-4000-8000-000000000002')), pg_temp.cov(33)) $$, '22023',
                 'gm_file_relief_coverage: the loan must be for the DAR entry''s detachment and date', 'PR 5 (i2): a re-file after a cancelled loan must still be for the DAR entry''s destination');
-- (i3) no destination at all -> 22023
select throws_ok($$ select pg_temp.raw(pg_temp.mv(34, 'on_duty', '{"borrowed_to_detachment_id":null}'::jsonb), pg_temp.cov(34)) $$, '22023',
                 'gm_file_relief_coverage: the loan must be for the DAR entry''s detachment and date', 'PR 5 (i3): a loan with no destination is refused');
reset role;

-- ===== 6. conflict passthrough ===============================================================================================
-- first filing: expected_status differs
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('k_1', pg_temp.rc(25, 'reserve'));
reset role;
select is((select reply from t_r where k = 'k_1'), '{"status":"conflict","current_status":"on_duty"}'::jsonb, 'conflict (first filing): the gm_file_movement reply passes through unchanged');
select is(pg_temp.cnt(25), '0/0/0', 'conflict (first filing): nothing written, no coverage row');
-- re-link case: the coverage row exists (linked to a cancelled loan), the guard's real status differs from expected_status
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('k_2', pg_temp.rc(26));
reset role;
select pg_temp.end_loans(26, 'cancelled');
select pg_temp.snap('k_snap', 26);
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('k_3', pg_temp.rc(26, 'borrowed'));
reset role;
select is((select reply from t_r where k = 'k_3'), '{"status":"conflict","current_status":"on_duty"}'::jsonb, 'conflict (re-link): the reply passes through unchanged');
select is(to_jsonb(pg_temp.cnt(26)), (select reply from t_r where k = 'k_snap'), 'conflict (re-link): nothing written');
select results_eq($$ select c.relief_movement_id::text, c.source_detachment_id::text from public.dar_relief_coverage c where c.relief_guard_id = pg_temp.g(26) $$,
                  $$ values ((select reply->>'id' from t_r where k = 'k_2'), 'd5d5d5d5-0000-4000-8000-000000000001'::text) $$, 'conflict (re-link): the coverage row is untouched');

-- ===== 7. a refusal rolls everything back (movement, status flip, audit row, coverage row) ===================================
-- 7a. B4 (flipped by migration E of 4b): tier-without-literal users (super_admin ONLY, department_manager ONLY). Migration E moved the coverage
-- write policies from the legacy literal `profiles.roles @> ARRAY['admin']` to is_active_user() AND is_admin_tier(), the same gate the function
-- applies, so these two fixtures now FILE a relief and RE-LINK successfully (O26's mismatch is gone). The refusal arm lives in 7b (a raising
-- trigger, cause 2) and 7d (an inactive admin-tier user, cause 3).
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000e1');
insert into t_r values ('b4_27', pg_temp.rc(27));
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000e2');
insert into t_r values ('b4_28', pg_temp.rc(28));
reset role;
select results_eq($$ select reply->>'status', (reply->>'applied')::boolean, (reply->>'relinked')::boolean from t_r where k in ('b4_27', 'b4_28') order by k $$,
                  $$ values ('committed'::text, true, false), ('committed'::text, true, false) $$, 'B4 ALLOW: super_admin only and department_manager only each file a relief (committed, applied)');
select is(pg_temp.cnt(27) || '/' || pg_temp.cnt(28), '1/1/1/1/1/1', 'B4 ALLOW: one movement, one coverage row, one audit row each');
select is((select string_agg(status, ',' order by id) from public.employees where id in (pg_temp.g(27), pg_temp.g(28))), 'borrowed,borrowed', 'B4 ALLOW: both guards are now borrowed');
-- re-link: the loans are cancelled, then each tier-only user files the same relief again and the existing coverage row is re-linked
select pg_temp.end_loans(27, 'cancelled');
select pg_temp.end_loans(28, 'cancelled');
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000e1');
insert into t_r values ('b4_27r', pg_temp.rc(27));
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000e2');
insert into t_r values ('b4_28r', pg_temp.rc(28));
reset role;
select results_eq($$ select reply->>'status', (reply->>'relinked')::boolean from t_r where k in ('b4_27r', 'b4_28r') order by k $$,
                  $$ values ('committed'::text, true), ('committed'::text, true) $$, 'B4 ALLOW: super_admin only and department_manager only each re-link the existing coverage row');
select results_eq($$ select relief_guard_id::text, relief_movement_id::text from public.dar_relief_coverage where relief_guard_id in (pg_temp.g(27), pg_temp.g(28)) order by relief_guard_id $$,
                  $$ values (pg_temp.g(27)::text, (select reply->>'id' from t_r where k = 'b4_27r')), (pg_temp.g(28)::text, (select reply->>'id' from t_r where k = 'b4_28r')) $$,
                  'B4 ALLOW: still one coverage row per guard, each pointing at its new movement');

-- 7b. a test-local BEFORE INSERT trigger on the coverage table that raises
create function public.grc_t_raise_insert() returns trigger language plpgsql as $f$ begin raise exception 'grc test boom' using errcode = 'P0001'; end $f$;
create trigger grc_t_raise_insert before insert on public.dar_relief_coverage for each row
  when (new.relief_guard_id = 'e5e5e5e5-0000-4000-8000-000000000029') execute function public.grc_t_raise_insert();
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ select pg_temp.rc(29) $$, 'P0001', 'grc test boom', 'a coverage INSERT that raises aborts the whole filing');
reset role;
drop trigger grc_t_raise_insert on public.dar_relief_coverage;
select is(pg_temp.cnt(29), '0/0/0', 'raising INSERT trigger: no movement, no coverage row, no audit row');
select results_eq($$ select status, detachment_id::text from public.employees where id = pg_temp.g(29) $$,
                  $$ values ('on_duty'::text, 'd5d5d5d5-0000-4000-8000-000000000001'::text) $$, 'raising INSERT trigger: the guard is unchanged');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('r_29', pg_temp.rc(29));
reset role;
select is((select reply->>'status' from t_r where k = 'r_29'), 'committed', 'raising INSERT trigger: the same payload then files cleanly');
select is(pg_temp.cnt(29), '1/1/1', 'raising INSERT trigger: exactly one movement afterwards');
drop function public.grc_t_raise_insert();

-- 7c. the re-link path: a BEFORE UPDATE trigger that swallows the row -> P0002 and the new movement is rolled back
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('u_1', pg_temp.rc(30));
reset role;
select pg_temp.end_loans(30, 'cancelled');
select pg_temp.snap('u_snap', 30);
create function public.grc_t_skip_update() returns trigger language plpgsql as $f$ begin return null; end $f$;
create trigger grc_t_skip_update before update on public.dar_relief_coverage for each row
  when (old.relief_guard_id = 'e5e5e5e5-0000-4000-8000-000000000030') execute function public.grc_t_skip_update();
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ select pg_temp.rc(30) $$, 'P0002', 'gm_file_relief_coverage: the coverage record was not updated', 'a swallowed re-link UPDATE raises P0002');
reset role;
drop trigger grc_t_skip_update on public.dar_relief_coverage;
select is(to_jsonb(pg_temp.cnt(30)), (select reply from t_r where k = 'u_snap'), 're-link refusal: the new movement and its audit row are rolled back');
select results_eq($$ select c.relief_movement_id::text from public.dar_relief_coverage c where c.relief_guard_id = pg_temp.g(30) $$,
                  $$ values ((select reply->>'id' from t_r where k = 'u_1')) $$, 're-link refusal: the coverage row still points at the old movement');
select is((select status from public.employees where id = pg_temp.g(30)), 'on_duty', 're-link refusal: the guard is unchanged');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('u_2', pg_temp.rc(30));
reset role;
select results_eq($$ select reply->>'status', (reply->>'relinked')::boolean from t_r where k = 'u_2' $$,
                  $$ values ('committed'::text, true) $$, 're-link refusal: the same payload then re-links cleanly');
drop function public.grc_t_skip_update();

-- 7d. cause 3: an INACTIVE admin-tier user (super_admin only, status inactive) is refused by the function's own gate, nothing written
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000e3');
select throws_ok($$ select pg_temp.rc(31) $$, '42501', 'Not signed in or the account is not active', 'an inactive admin-tier user (no literal admin) is refused: 42501');
reset role;
select is(pg_temp.cnt(31), '0/0/0', 'inactive admin-tier user: nothing written (no movement, no coverage row, no audit row)');
select results_eq($$ select status, detachment_id::text from public.employees where id = pg_temp.g(31) $$,
                  $$ values ('on_duty'::text, 'd5d5d5d5-0000-4000-8000-000000000001'::text) $$, 'inactive admin-tier user: the guard is unchanged');

-- ===== 8. text tripwire (P2-8) ===============================================================================================
-- Every RAISE statement of the function carries an explicit ERRCODE that is not P0001, so a P0001 reaching a caller can only be a bug.
select cmp_ok((select count(*)::int from regexp_matches(pg_get_functiondef('public.gm_file_relief_coverage(jsonb, jsonb)'::regprocedure), 'RAISE EXCEPTION[^;]*;', 'g')),
              '>=', 8, 'the tripwire is not vacuous: the function has RAISE statements');
select is((select count(*)::int
             from regexp_matches(pg_get_functiondef('public.gm_file_relief_coverage(jsonb, jsonb)'::regprocedure), 'RAISE EXCEPTION[^;]*;', 'g') m
            where m[1] !~ 'ERRCODE = ''[0-9A-Z]{5}''' or m[1] ~ 'ERRCODE = ''P0001'''),
          0, 'every RAISE carries an explicit ERRCODE that is not P0001');

-- ===== 9. #2900 PR 5: the Manhour gate, the DAR binding, the home check, and no direct Manhour insert ===========================================
-- Fixtures (privileged): f1 = Deployment-read-only + Manhour editor (the DAR action's caller), f2 = Deployment editor restricted from Manhour, f3 = restricted from both.
-- (the restriction rows exist inside this transaction only)
insert into auth.users (id, email, aud, role) values
  ('a5a5a5a5-0000-4000-8000-0000000000f1', 'pgtap-grc-manhour-only@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000f2', 'pgtap-grc-no-manhour@pgtap.invalid',   'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000f3', 'pgtap-grc-neither@pgtap.invalid',      'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'], status = 'active' where id = 'a5a5a5a5-0000-4000-8000-0000000000f1';
update public.profiles set roles = array['admin'], admin_classifications = array['materials'],  status = 'active' where id = 'a5a5a5a5-0000-4000-8000-0000000000f2';
update public.profiles set roles = array['admin'], admin_classifications = array['operations'], status = 'active' where id = 'a5a5a5a5-0000-4000-8000-0000000000f3';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('accounting', 'deployment', 'write'), ('materials', 'manhour', 'write'), ('operations', 'deployment', 'write'), ('operations', 'manhour', 'write');
insert into public.employees (id, employee_type, status, detachment_id)
  select pg_temp.g(n), 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001' from generate_series(41, 47) n;
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order)
  select ('b6b6b6b6-0000-4000-8001-' || lpad(n::text, 12, '0'))::uuid, 'd5d5d5d5-0000-4000-8000-000000000003', 'Q' || n, 'Post ' || n, 100 + n from generate_series(41, 47) n;
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, status_code, draft_or_submitted)
  select pg_temp.dr(n), 'd5d5d5d5-0000-4000-8000-000000000003', ('b6b6b6b6-0000-4000-8001-' || lpad(n::text, 12, '0'))::uuid, date '2026-11-01', 'DS', 'present', 'draft' from generate_series(41, 47) n;
-- an entry of ANOTHER date at the same store (the wrong pairing)
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, status_code, draft_or_submitted)
  values ('d6d6d6d6-0000-4000-8000-0000000000a1', 'd5d5d5d5-0000-4000-8000-000000000003', 'b6b6b6b6-0000-4000-8001-000000000001', date '2026-11-02', 'DS', 'present', 'draft');

-- deny: Manhour-restricted (f3) and a Deployment editor restricted from Manhour (f2): 42501, nothing written
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000f3');
select throws_ok($$ select pg_temp.rc(41) $$, '42501', 'Section edit access required', 'PR 5: an admin restricted from Manhour is refused (catches a relief gate that is missing or checks the wrong section)');
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000f2');
select throws_ok($$ select pg_temp.rc(41) $$, '42501', 'Section edit access required', 'PR 5: a Deployment editor restricted from Manhour is refused (the relief right is Manhour, not Deployment)');
reset role;
select is((select count(*)::int from public.guard_movement_reports where guard_id = pg_temp.g(41)) + (select count(*)::int from public.dar_relief_coverage where relief_guard_id = pg_temp.g(41)), 0, 'PR 5: the refused calls wrote nothing');

-- allow: a Deployment-read-only admin with Manhour edit files relief end to end with today's app payload (catches the Manhour outage of a Deployment-gated core)
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000f1');
insert into t_r values ('pr5_ok', pg_temp.rc(42));
select is(pg_temp.rc(42, 'borrowed')->>'status', 'already_recorded', 'PR 5: a retry after the first loan moved the guard answers already_recorded, whoever the Manhour editor is');
reset role;
select results_eq($$ select (select reply->>'status' from t_r where k = 'pr5_ok'), (select count(*)::int from public.dar_relief_coverage where relief_guard_id = pg_temp.g(42)),
                          e.status, e.detachment_id::text from public.employees e where e.id = pg_temp.g(42) $$,
                  $$ values ('committed'::text, 1, 'borrowed'::text, 'd5d5d5d5-0000-4000-8000-000000000003'::text) $$,
                  'PR 5: a Deployment-read-only, Manhour-edit admin files relief: committed, one coverage row, the guard borrowed at the DAR store');

set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000f1');
-- the DAR entry of another date: the loan does not match it
select throws_ok($$ select public.gm_file_relief_coverage(pg_temp.mv(43), pg_temp.cov(43, '{"dar_entry_id":"d6d6d6d6-0000-4000-8000-0000000000a1"}')) $$, '22023',
                 'gm_file_relief_coverage: the loan must be for the DAR entry''s detachment and date', 'PR 5: a loan paired with the wrong DAR entry is refused (catches a coverage row naming an entry the loan does not belong to)');
reset role;
-- a relief guard whose home differs (moved to D2 by someone else): refused on the first call
update public.employees set detachment_id = 'd5d5d5d5-0000-4000-8000-000000000002' where id = pg_temp.g(44);
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000f1');
select throws_ok($$ select pg_temp.rc(44) $$, '22023', 'gm_file_relief_coverage: the source detachment must be the relief guard''s current detachment',
                 'PR 5: a relief guard whose current home is not the source store is refused on the first call');
-- a Manhour editor can no longer insert the relief loan directly (the policy exception is gone)
select throws_ok($$ insert into public.guard_movement_reports (guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id,
                                                              submitted_by, reviewer_id, borrowed_to_detachment_id)
                    values (pg_temp.g(45), 'd5d5d5d5-0000-4000-8000-000000000001', 'on_duty_borrowed', date '2026-11-01', 'borrowed', true, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001',
                            'a5a5a5a5-0000-4000-8000-0000000000f1', 'a5a5a5a5-0000-4000-8000-0000000000f1', 'd5d5d5d5-0000-4000-8000-000000000003') $$,
                 '42501', null, 'PR 5: a Manhour editor''s direct INSERT of an applied relief loan is denied (catches the old narrowed Manhour policy shape staying open)');
reset role;
select is((select count(*)::int from public.guard_movement_reports where guard_id in (pg_temp.g(43), pg_temp.g(44), pg_temp.g(45))), 0, 'PR 5: none of the refused calls left a movement');

-- R1-B4: an open loan of the same date and source but ANOTHER destination (D2) is not the same loan: relief for the DAR entry at D3 is other_open_loan, nothing written (catches a second loan
-- parked as a duplicate while the coverage row names a store the guard never reached)
insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, borrowed_to_detachment_id, prior_status, prior_detachment_id)
  values (pg_temp.mid(46), pg_temp.g(46), 'd5d5d5d5-0000-4000-8000-000000000001', 'on_duty_borrowed', date '2026-11-01', 'borrowed', 'a5a5a5a5-0000-4000-8000-0000000000a1', true,
          'd5d5d5d5-0000-4000-8000-000000000002', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001');
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000f1');
insert into t_r values ('pr5_b4', pg_temp.rc(46));
reset role;
select is((select reply from t_r where k = 'pr5_b4'), '{"status":"other_open_loan"}'::jsonb, 'R1-B4: an open loan to another destination answers other_open_loan');
select is(pg_temp.cnt(46), '1/0/0', 'R1-B4: ... and no second movement and no coverage row were written');

-- R1-B5: the loan lasts the DAR shift: expected_return omitted (an indefinite loan: the return cron skips a NULL date) or later than the entry's work_date is refused
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000f1');
select throws_ok($$ select public.gm_file_relief_coverage(pg_temp.mv(47, 'on_duty', '{"expected_return":null}'), pg_temp.cov(47)) $$, '22023',
                 'gm_file_relief_coverage: the loan must be expected back on the DAR entry''s date', 'R1-B5: a Manhour editor cannot file relief with no return date');
select throws_ok($$ select public.gm_file_relief_coverage(pg_temp.mv(47, 'on_duty', '{"expected_return":"2026-12-31"}'), pg_temp.cov(47)) $$, '22023',
                 'gm_file_relief_coverage: the loan must be expected back on the DAR entry''s date', 'R1-B5: ... nor with a return date after the DAR entry''s date');
reset role;

select * from finish();
rollback;
