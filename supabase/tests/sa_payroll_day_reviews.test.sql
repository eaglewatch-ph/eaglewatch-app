-- Proof for 20261104150000_sa_payroll_day_reviews, executed as the real session roles against the fully replayed schema.
-- Run by `supabase test db`. Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
--   * authenticated holds SELECT only; anon holds nothing; service_role holds the four verbs
--   * an admin-tier login reads every review; a supervisor/SA login reads none
--   * authenticated INSERT / UPDATE / DELETE are refused with 42501 even for an admin-tier login (the write path is the server action + service role)
--   * an INACTIVE account that keeps an admin-tier role reads none either (is_active_user is the outer gate)
--   * the unique key, the cascade and the fingerprint format check
--   * sa_payroll_apply_day_reviews: service_role runs it through the REAL column guard (day_review_rev is written), no session role can execute it,
--     an authenticated UPDATE of day_review_rev is refused, a non-pending DMC is refused SP001 and nothing changes
begin;
create extension if not exists pgtap with schema extensions;
select plan(29);

insert into auth.users (id, email, aud, role) values
  ('d1a00000-0000-4000-8000-0000000000a1', 'pgtap-dr-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d1a00000-0000-4000-8000-0000000000a2', 'pgtap-dr-sa@pgtap.invalid',    'authenticated', 'authenticated'),
  ('d1a00000-0000-4000-8000-0000000000a3', 'pgtap-dr-inactive@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'd1a00000-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], status = 'inactive' where id = 'd1a00000-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['sa', 'supervisor'], status = 'active' where id = 'd1a00000-0000-4000-8000-0000000000a2';

insert into public.employees (id, employee_type, user_id, linked_user_ids) values
  ('d1a0e000-0000-4000-8000-0000000000e1', 'sa', 'd1a00000-0000-4000-8000-0000000000a2', '{}');
insert into public.payroll_periods (id, period_code, start_date, end_date, batch_id, status) values
  ('d1a0b000-0000-4000-8000-000000000001', 'PGTAP-DR-1', '2026-05-01', '2026-05-15', (select id from public.payroll_batches where batch_number = 2), 'open'),
  -- two more windows for the SA's own draft inserts below (UNIQUE (sa_id, payroll_period_id); different windows so the twin guard never applies)
  ('d1a0b000-0000-4000-8000-000000000002', 'PGTAP-DR-2', '2026-05-16', '2026-05-31', (select id from public.payroll_batches where batch_number = 2), 'open'),
  ('d1a0b000-0000-4000-8000-000000000003', 'PGTAP-DR-3', '2026-06-01', '2026-06-15', (select id from public.payroll_batches where batch_number = 2), 'open');
insert into public.sa_payroll_dmcs (id, sa_id, payroll_period_id) values
  ('d1a0d000-0000-4000-8000-000000000001', 'd1a0e000-0000-4000-8000-0000000000e1', 'd1a0b000-0000-4000-8000-000000000001');
insert into public.sa_payroll_day_reviews (dmc_id, work_date, reviewed_by, day_fingerprint, day_fingerprint_version) values
  ('d1a0d000-0000-4000-8000-000000000001', '2026-05-04', 'd1a00000-0000-4000-8000-0000000000a1', repeat('a', 64), 1);

select ok(not has_table_privilege('anon', 'public.sa_payroll_day_reviews', 'SELECT'), 'anon holds no SELECT');
select ok(has_table_privilege('authenticated', 'public.sa_payroll_day_reviews', 'SELECT')
          and not has_table_privilege('authenticated', 'public.sa_payroll_day_reviews', 'INSERT')
          and not has_table_privilege('authenticated', 'public.sa_payroll_day_reviews', 'UPDATE')
          and not has_table_privilege('authenticated', 'public.sa_payroll_day_reviews', 'DELETE'), 'authenticated holds SELECT only');
select ok(has_table_privilege('service_role', 'public.sa_payroll_day_reviews', 'INSERT')
          and has_table_privilege('service_role', 'public.sa_payroll_day_reviews', 'UPDATE')
          and has_table_privilege('service_role', 'public.sa_payroll_day_reviews', 'DELETE'), 'service_role holds the write verbs');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'sa_payroll_day_reviews'), 1, 'exactly one policy');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d1a00000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select count(*)::int from public.sa_payroll_day_reviews), 1, 'an admin-tier login reads the review');
select throws_ok($$insert into public.sa_payroll_day_reviews (dmc_id, work_date, reviewed_by, day_fingerprint, day_fingerprint_version)
                   values ('d1a0d000-0000-4000-8000-000000000001', '2026-05-05', 'd1a00000-0000-4000-8000-0000000000a1', repeat('a', 64), 1)$$,
                 '42501', 'permission denied for table sa_payroll_day_reviews', 'an admin-tier login cannot INSERT from a session');
select throws_ok($$update public.sa_payroll_day_reviews set day_fingerprint = repeat('b', 64)$$,
                 '42501', 'permission denied for table sa_payroll_day_reviews', 'an admin-tier login cannot UPDATE from a session');
select throws_ok($$delete from public.sa_payroll_day_reviews$$,
                 '42501', 'permission denied for table sa_payroll_day_reviews', 'an admin-tier login cannot DELETE from a session');

select set_config('request.jwt.claims', '{"sub":"d1a00000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select is((select count(*)::int from public.sa_payroll_day_reviews), 0, 'the SA login (supervisor + sa roles) reads no reviews');
select set_config('request.jwt.claims', '{"sub":"d1a00000-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select is((select count(*)::int from public.sa_payroll_day_reviews), 0, 'an INACTIVE account that keeps an admin-tier role reads no reviews');
reset role;
select set_config('request.jwt.claims', '', true);   -- the column guard on sa_payroll_dmcs keys on the claim, so clear it before any postgres-level DMC update below

select is((select count(*)::int from public.sa_payroll_day_reviews), 1, 'the refused writes changed nothing');
select throws_ok($$insert into public.sa_payroll_day_reviews (dmc_id, work_date, reviewed_by, day_fingerprint, day_fingerprint_version)
                   values ('d1a0d000-0000-4000-8000-000000000001', '2026-05-04', 'd1a00000-0000-4000-8000-0000000000a1', repeat('a', 64), 1)$$,
                 '23505', null, 'the unique key refuses a duplicate (dmc, day, reviewer)');
select throws_ok($$insert into public.sa_payroll_day_reviews (dmc_id, work_date, reviewed_by, day_fingerprint, day_fingerprint_version)
                   values ('d1a0d000-0000-4000-8000-000000000001', '2026-05-06', 'd1a00000-0000-4000-8000-0000000000a1', 'nope', 1)$$,
                 '23514', null, 'a non-hex fingerprint is refused');

-- ---- sa_payroll_apply_day_reviews + day_review_rev (spec 2.1a) ----
select is((select day_review_rev from public.sa_payroll_dmcs where id = 'd1a0d000-0000-4000-8000-000000000001'), 0, 'day_review_rev starts at 0');
update public.sa_payroll_dmcs set submitted_at = now() where id = 'd1a0d000-0000-4000-8000-000000000001';   -- review_status defaults to pending
select ok(not has_function_privilege('anon', 'public.sa_payroll_apply_day_reviews(uuid, uuid, jsonb, date[])', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.sa_payroll_apply_day_reviews(uuid, uuid, jsonb, date[])', 'EXECUTE')
          and not has_function_privilege('public', 'public.sa_payroll_apply_day_reviews(uuid, uuid, jsonb, date[])', 'EXECUTE'), 'no session role (and not PUBLIC) can execute the day-review function');
select ok(has_function_privilege('service_role', 'public.sa_payroll_apply_day_reviews(uuid, uuid, jsonb, date[])', 'EXECUTE'), 'service_role can execute the day-review function');

-- The blank-draft INSERT rule, as the REAL SA login through the REAL policy + trigger (Codex recheck 2026-11-04 P2): the counter may only start at 0.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d1a00000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select lives_ok($$insert into public.sa_payroll_dmcs (id, sa_id, payroll_period_id)
                   values ('d1a0d000-0000-4000-8000-000000000002', 'd1a0e000-0000-4000-8000-0000000000e1', 'd1a0b000-0000-4000-8000-000000000002')$$,
                'an ordinary blank draft insert by the SA still succeeds (day_review_rev takes its default)');
select throws_ok($$insert into public.sa_payroll_dmcs (id, sa_id, payroll_period_id, day_review_rev)
                   values ('d1a0d000-0000-4000-8000-000000000003', 'd1a0e000-0000-4000-8000-0000000000e1', 'd1a0b000-0000-4000-8000-000000000003', 2147483647)$$,
                 '42501', null, 'a draft insert that seeds day_review_rev = 2147483647 is refused');
select throws_ok($$insert into public.sa_payroll_dmcs (id, sa_id, payroll_period_id, day_review_rev)
                   values ('d1a0d000-0000-4000-8000-000000000003', 'd1a0e000-0000-4000-8000-0000000000e1', 'd1a0b000-0000-4000-8000-000000000003', 1)$$,
                 '42501', null, 'any nonzero day_review_rev on a draft insert is refused');
select lives_ok($$insert into public.sa_payroll_dmcs (id, sa_id, payroll_period_id, day_review_rev)
                   values ('d1a0d000-0000-4000-8000-000000000003', 'd1a0e000-0000-4000-8000-0000000000e1', 'd1a0b000-0000-4000-8000-000000000003', 0)$$,
                'the SAME insert with an explicit day_review_rev = 0 is admitted (only the counter value differs from the refused ones)');
reset role;
select set_config('request.jwt.claims', '', true);
select is((select max(day_review_rev) from public.sa_payroll_dmcs where id in ('d1a0d000-0000-4000-8000-000000000002', 'd1a0d000-0000-4000-8000-000000000003')), 0,
          'both session-created drafts hold day_review_rev = 0');

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.sa_payroll_apply_day_reviews('d1a0d000-0000-4000-8000-000000000001', 'd1a00000-0000-4000-8000-0000000000a1',
          '[{"work_date":"2026-05-05","day_fingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","day_fingerprint_version":1}]'::jsonb, '{}'::date[]), 1,
          'service_role writes through the real column guard and gets rev 1');
reset role;
select set_config('request.jwt.claims', '', true);
select is((select count(*)::int from public.sa_payroll_day_reviews where work_date = '2026-05-05'), 1, 'the function wrote the review row');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d1a00000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$select public.sa_payroll_apply_day_reviews('d1a0d000-0000-4000-8000-000000000001', 'd1a00000-0000-4000-8000-0000000000a1', '[]'::jsonb, '{}'::date[])$$,
                 '42501', null, 'an admin-tier session cannot call the function (service role only)');
do $$ begin update public.sa_payroll_dmcs set day_review_rev = 99; exception when others then null; end $$;   -- refused by the column guard (or filtered by RLS): either way
reset role;
select set_config('request.jwt.claims', '', true);
select is((select day_review_rev from public.sa_payroll_dmcs where id = 'd1a0d000-0000-4000-8000-000000000001'), 1, 'an authenticated session cannot change day_review_rev');

update public.sa_payroll_dmcs set review_status = 'approved' where id = 'd1a0d000-0000-4000-8000-000000000001';
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select throws_ok($$select public.sa_payroll_apply_day_reviews('d1a0d000-0000-4000-8000-000000000001', 'd1a00000-0000-4000-8000-0000000000a1', '[]'::jsonb, '{2026-05-05}'::date[])$$,
                 'SP001', 'payroll is no longer pending', 'an approved DMC refuses even an untick, under the row lock');
reset role;
select set_config('request.jwt.claims', '', true);
select ok((select day_review_rev from public.sa_payroll_dmcs where id = 'd1a0d000-0000-4000-8000-000000000001') = 1
          and (select count(*)::int from public.sa_payroll_day_reviews where work_date = '2026-05-05') = 1, 'the refused call left the rev and the row untouched');

delete from public.sa_payroll_dmcs where id = 'd1a0d000-0000-4000-8000-000000000001';
select is((select count(*)::int from public.sa_payroll_day_reviews), 0, 'deleting the DMC cascades to its reviews');
select lives_ok($$select 1$$, 'ran to the end');

select * from finish();
rollback;
