-- Proof for 20261225100000_sa_payroll_restamp_submit (#2342), executed as the real session roles against the fully replayed schema.
-- Run by `supabase test db`. Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
--   * submit_sa_payroll_dmc_tracked returns {status, submitted_at}; submitted_at is the stored generation, NULL on a refusal
--   * restamp_sa_payroll_submit repairs totals + fingerprint of the matching generation only; submitted_at / submitted_by / review_status stay
--   * generation compare: one microsecond off is 'superseded'; the token survives the jsonb round trip
--   * CAS refusals: changed / not_pending (approved, draft) / not_found, each leaving the row as it was
--   * bad input raises 22023; no session role can execute either function or rewrite a DMC; submit_sa_payroll_dmc keeps one overload
-- The same-fingerprint RESUBMISSION case needs separately committed transactions (now() is fixed inside this one):
-- scripts/sql-arms/20261225100000-sa-payroll-restamp-generation.mjs.
begin;
create extension if not exists pgtap with schema extensions;
select plan(27);

insert into auth.users (id, email, aud, role) values
  ('d2a00000-0000-4000-8000-0000000000a1', 'pgtap-rs-actor@pgtap.invalid', 'authenticated', 'authenticated');
-- The actor owns the SA record and is an active SA login: RLS lets them SEE the DMC, so the direct-UPDATE refusal below comes from the column guard, not from a hidden row.
update public.profiles set roles = array['sa', 'supervisor'], status = 'active' where id = 'd2a00000-0000-4000-8000-0000000000a1';
insert into public.employees (id, employee_type, user_id, linked_user_ids) values
  ('d2a0e000-0000-4000-8000-0000000000e1', 'sa', 'd2a00000-0000-4000-8000-0000000000a1', '{}');
insert into public.payroll_periods (id, period_code, start_date, end_date, batch_id, status) values
  ('d2a0b000-0000-4000-8000-000000000001', 'PGTAP-RS-1', '2026-05-01', '2026-05-15', (select id from public.payroll_batches where batch_number = 2), 'open'),
  ('d2a0b000-0000-4000-8000-000000000002', 'PGTAP-RS-2', '2026-05-16', '2026-05-31', (select id from public.payroll_batches where batch_number = 2), 'open'),
  ('d2a0b000-0000-4000-8000-000000000003', 'PGTAP-RS-3', '2026-06-01', '2026-06-15', (select id from public.payroll_batches where batch_number = 2), 'open');
-- d1 is submitted below; d2 stays a draft; d3 is approved.
insert into public.sa_payroll_dmcs (id, sa_id, payroll_period_id) values
  ('d2a0d000-0000-4000-8000-000000000001', 'd2a0e000-0000-4000-8000-0000000000e1', 'd2a0b000-0000-4000-8000-000000000001'),
  ('d2a0d000-0000-4000-8000-000000000002', 'd2a0e000-0000-4000-8000-0000000000e1', 'd2a0b000-0000-4000-8000-000000000002'),
  ('d2a0d000-0000-4000-8000-000000000003', 'd2a0e000-0000-4000-8000-0000000000e1', 'd2a0b000-0000-4000-8000-000000000003');
update public.sa_payroll_dmcs set review_status = 'approved', submitted_at = now(), approved_fingerprint = repeat('a', 64), source_fingerprint = repeat('a', 64), fingerprint_version = 1
  where id = 'd2a0d000-0000-4000-8000-000000000003';

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- ---- tracked wrapper ----
select set_config('pgtap.w1', public.submit_sa_payroll_dmc_tracked('d2a0d000-0000-4000-8000-000000000001', 'd2a00000-0000-4000-8000-0000000000a1', 10.5, 20, 1.25, repeat('a', 64), 1)::text, true);
select is((current_setting('pgtap.w1')::jsonb)->>'status', 'submitted', 'tracked submit: status is submitted');
select is(((current_setting('pgtap.w1')::jsonb)->>'submitted_at')::timestamptz,
          (select submitted_at from public.sa_payroll_dmcs where id = 'd2a0d000-0000-4000-8000-000000000001'),
          'tracked submit: the token is the stored submitted_at (the generation), not another clock reading');

select set_config('pgtap.w2', public.submit_sa_payroll_dmc_tracked('d2a0d000-0000-4000-8000-000000000001', 'd2a00000-0000-4000-8000-0000000000a1', 1, 1, 1, repeat('c', 64), 1)::text, true);
select is((current_setting('pgtap.w2')::jsonb)->>'status', 'already_submitted', 'tracked submit: a second submit is already_submitted');
select ok((current_setting('pgtap.w2')::jsonb)->'submitted_at' = 'null'::jsonb
          and (select total_mcdo_hours = 10.5 and source_fingerprint = repeat('a', 64) from public.sa_payroll_dmcs where id = 'd2a0d000-0000-4000-8000-000000000001'),
          'tracked refusal: submitted_at is null and the row is left as the plain RPC leaves it');
select set_config('pgtap.w3', public.submit_sa_payroll_dmc_tracked('d2a0d000-0000-4000-8000-0000000000ff', 'd2a00000-0000-4000-8000-0000000000a1', 1, 1, 1, repeat('c', 64), 1)::text, true);
select is((current_setting('pgtap.w3')::jsonb)->>'status', 'not_found', 'tracked refusal: unknown DMC is not_found');
select ok((current_setting('pgtap.w3')::jsonb)->'submitted_at' = 'null'::jsonb, 'tracked refusal: not_found carries a null submitted_at');

-- ---- generation compare (one transaction, so now() is fixed: this pins the jsonb round-trip precision) ----
select is(public.restamp_sa_payroll_submit('d2a0d000-0000-4000-8000-000000000001',
            (select submitted_at - interval '1 microsecond' from public.sa_payroll_dmcs where id = 'd2a0d000-0000-4000-8000-000000000001'),
            repeat('a', 64), 9.5, 20, 1.25, repeat('b', 64), 1),
          'superseded', 'restamp: a token one microsecond off is superseded (a later submission)');
select ok((select total_mcdo_hours = 10.5 and source_fingerprint = repeat('a', 64) from public.sa_payroll_dmcs where id = 'd2a0d000-0000-4000-8000-000000000001'),
          'restamp: a superseded call leaves the row untouched');

-- ---- allow: the matching generation + fingerprint ----
select is(public.restamp_sa_payroll_submit('d2a0d000-0000-4000-8000-000000000001',
            ((current_setting('pgtap.w1')::jsonb)->>'submitted_at')::timestamptz,
            repeat('a', 64), 9.5, 19, 1.25, repeat('b', 64), 2),
          'restamped', 'restamp: the token read back from the tracked submit result matches');
select ok((select total_mcdo_hours = 9.5 and total_operation_hours = 19 and total_admin_hours = 1.25 and source_fingerprint = repeat('b', 64) and fingerprint_version = 2
           from public.sa_payroll_dmcs where id = 'd2a0d000-0000-4000-8000-000000000001'),
          'restamp: totals, fingerprint and version changed');
select ok((select submitted_at = ((current_setting('pgtap.w1')::jsonb)->>'submitted_at')::timestamptz
                  and submitted_by = 'd2a00000-0000-4000-8000-0000000000a1' and review_status = 'pending'
           from public.sa_payroll_dmcs where id = 'd2a0d000-0000-4000-8000-000000000001'),
          'restamp: submitted_at, submitted_by and review_status are not re-stamped');

-- ---- CAS refusals ----
select is(public.restamp_sa_payroll_submit('d2a0d000-0000-4000-8000-000000000001',
            ((current_setting('pgtap.w1')::jsonb)->>'submitted_at')::timestamptz,
            repeat('a', 64), 1, 1, 1, repeat('c', 64), 1),
          'changed', 'restamp: same submission but the fingerprint moved on is changed');
select ok((select total_mcdo_hours = 9.5 and source_fingerprint = repeat('b', 64) from public.sa_payroll_dmcs where id = 'd2a0d000-0000-4000-8000-000000000001'),
          'restamp: a changed call leaves the row untouched');
select is(public.restamp_sa_payroll_submit('d2a0d000-0000-4000-8000-000000000003',
            (select submitted_at from public.sa_payroll_dmcs where id = 'd2a0d000-0000-4000-8000-000000000003'),
            repeat('a', 64), 1, 1, 1, repeat('c', 64), 1),
          'not_pending', 'restamp: an approved DMC is not_pending');
select ok((select total_mcdo_hours = 0 and source_fingerprint = repeat('a', 64) from public.sa_payroll_dmcs where id = 'd2a0d000-0000-4000-8000-000000000003'),
          'restamp: an approved DMC is left untouched');
select is(public.restamp_sa_payroll_submit('d2a0d000-0000-4000-8000-000000000002', now(), repeat('a', 64), 1, 1, 1, repeat('c', 64), 1),
          'not_pending', 'restamp: a draft (never submitted) DMC is not_pending');
select is(public.restamp_sa_payroll_submit('d2a0d000-0000-4000-8000-0000000000ff', now(), repeat('a', 64), 1, 1, 1, repeat('c', 64), 1),
          'not_found', 'restamp: an unknown DMC is not_found');

-- ---- bad input ----
select throws_ok($$select public.restamp_sa_payroll_submit('d2a0d000-0000-4000-8000-000000000001', null, repeat('b', 64), 1, 1, 1, repeat('c', 64), 1)$$,
                 '22023', null, 'bad input: a NULL expected submitted_at raises');
select throws_ok($$select public.restamp_sa_payroll_submit('d2a0d000-0000-4000-8000-000000000001', now(), repeat('b', 64), 1, 1, 1, null, 1)$$,
                 '22023', null, 'bad input: a NULL new fingerprint raises');
select throws_ok($$select public.restamp_sa_payroll_submit('d2a0d000-0000-4000-8000-000000000001', now(), repeat('b', 64), -1, 1, 1, repeat('c', 64), 1)$$,
                 '22023', null, 'bad input: negative hours raise');
select throws_ok($$select public.restamp_sa_payroll_submit('d2a0d000-0000-4000-8000-000000000001', now(), repeat('b', 64), 1, 'NaN'::numeric, 1, repeat('c', 64), 1)$$,
                 '22023', null, 'bad input: NaN hours raise');

-- ---- deny ----
reset role;
select ok(not has_function_privilege('anon', 'public.submit_sa_payroll_dmc_tracked(uuid, uuid, numeric, numeric, numeric, text, integer)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.submit_sa_payroll_dmc_tracked(uuid, uuid, numeric, numeric, numeric, text, integer)', 'EXECUTE')
          and not has_function_privilege('public', 'public.submit_sa_payroll_dmc_tracked(uuid, uuid, numeric, numeric, numeric, text, integer)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.submit_sa_payroll_dmc_tracked(uuid, uuid, numeric, numeric, numeric, text, integer)', 'EXECUTE'),
          'tracked submit: executable by service_role only');
select ok(not has_function_privilege('anon', 'public.restamp_sa_payroll_submit(uuid, timestamptz, text, numeric, numeric, numeric, text, integer)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.restamp_sa_payroll_submit(uuid, timestamptz, text, numeric, numeric, numeric, text, integer)', 'EXECUTE')
          and not has_function_privilege('public', 'public.restamp_sa_payroll_submit(uuid, timestamptz, text, numeric, numeric, numeric, text, integer)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.restamp_sa_payroll_submit(uuid, timestamptz, text, numeric, numeric, numeric, text, integer)', 'EXECUTE'),
          'restamp: executable by service_role only');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d2a00000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$select public.submit_sa_payroll_dmc_tracked('d2a0d000-0000-4000-8000-000000000002', 'd2a00000-0000-4000-8000-0000000000a1', 1, 1, 1, repeat('c', 64), 1)$$,
                 '42501', null, 'an authenticated session cannot call the tracked submit');
select throws_ok($$select public.restamp_sa_payroll_submit('d2a0d000-0000-4000-8000-000000000001', now(), repeat('b', 64), 1, 1, 1, repeat('c', 64), 1)$$,
                 '42501', null, 'an authenticated session cannot call the restamp');
select throws_ok($$update public.sa_payroll_dmcs set total_mcdo_hours = 99, source_fingerprint = repeat('f', 64) where id = 'd2a0d000-0000-4000-8000-000000000001'$$,
                 '42501', null, 'an authenticated session cannot rewrite a submitted DMC''s totals directly');
reset role;

select is((select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'submit_sa_payroll_dmc'),
          1, 'submit_sa_payroll_dmc still has exactly one overload');

select * from finish();
rollback;
