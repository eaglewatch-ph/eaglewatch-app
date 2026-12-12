-- Proof for payroll_batches.period_close_grace_days (migration 20261224100300): the per-batch override of the nightly
-- payroll-period auto-close. Executed as the REAL session roles (`set local role` + request.jwt.claims); run by `supabase test db`.
-- Everything rolls back; synthetic fixtures only (.invalid addresses, fixed UUIDs).
--   allow: an admin sets / clears the override
--   deny : a non-admin (security assistant) changes nothing (RLS hides the row from the UPDATE); the CHECK rejects 61 and -1
-- Also proves public.auto_close_payroll_period (the nightly close + its audit row in one transaction):
--   allow: service_role closes a period whose scanned facts still hold and writes exactly one payroll.period.close audit row
--   deny : authenticated and anon cannot call it; a stale end_date (edited since the scan) closes nothing and writes no audit row
begin;
create extension if not exists pgtap with schema extensions;
select plan(21);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('26400000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.act(n int) returns void language plpgsql as $$
begin perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true); end $$;
-- the SQLSTATE of a statement, or 'ok'
create function pg_temp.st(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
-- rows an UPDATE of the fixture batch's override touched (0 = RLS hid it)
create function pg_temp.set_grace(p_days int) returns int language plpgsql as $$
declare c int;
begin
  update public.payroll_batches set period_close_grace_days = p_days where id = '26400000-0000-4000-8000-0000000b0001';
  get diagnostics c = row_count;
  return c;
end $$;
grant execute on function pg_temp.u(int), pg_temp.act(int), pg_temp.st(text), pg_temp.set_grace(int) to public;

insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-pcg-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 2) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'],           status = 'active' where id = pg_temp.u(1);
update public.profiles set roles = array['sa','supervisor'], status = 'active' where id = pg_temp.u(2);
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day)
  values ('26400000-0000-4000-8000-0000000b0001', 9902, 1, 15, 16, 20);

select is((select period_close_grace_days from public.payroll_batches where id = '26400000-0000-4000-8000-0000000b0001'), null::int,
  'a new batch has no override (NULL = the Settings default)');

set local role authenticated;

-- allow: an admin sets, then clears, the override
select pg_temp.act(1);
select is(pg_temp.set_grace(10), 1, 'admin: sets the override on the batch (1 row)');
select is((select period_close_grace_days from public.payroll_batches where id = '26400000-0000-4000-8000-0000000b0001'), 10, 'admin: the override reads back as 10');
select is(pg_temp.set_grace(null), 1, 'admin: clears the override back to NULL');

-- CHECK: 0 and 60 are the allowed bounds; 61 and -1 are refused (23514)
select is(pg_temp.st('update public.payroll_batches set period_close_grace_days = 61 where id = ''26400000-0000-4000-8000-0000000b0001'''), '23514', 'admin: 61 violates the 0-60 CHECK');
select is(pg_temp.st('update public.payroll_batches set period_close_grace_days = -1 where id = ''26400000-0000-4000-8000-0000000b0001'''), '23514', 'admin: -1 violates the 0-60 CHECK');

-- deny: a security assistant cannot change it (RLS leaves 0 rows), and the stored value is untouched
select pg_temp.act(1);
select pg_temp.set_grace(7);
select pg_temp.act(2);
select is(pg_temp.set_grace(30), 0, 'security assistant: the UPDATE matches 0 rows (admin-only write policy)');
reset role;
select is((select period_close_grace_days from public.payroll_batches where id = '26400000-0000-4000-8000-0000000b0001'), 7, 'security assistant: the stored override is unchanged');

-- ── auto_close_payroll_period ───────────────────────────────────────────────────────────────────────────
-- fixture: the batch override is 7 (set above) and the Settings default row holds '5'; the scan saw exactly these.
insert into public.app_settings (key, value) values ('payroll_period_auto_close_grace_days', '5')
  on conflict (key) do update set value = '5';
insert into public.payroll_periods (id, period_code, start_date, end_date, batch_id, status)
  values ('26400000-0000-4000-8000-0000000c0001', 'pgtap-pcg-1', '2026-11-01', '2026-11-06', '26400000-0000-4000-8000-0000000b0001', 'open');
-- the call with the scanned facts, one argument varied per case: end date, batch, batch override, raw Settings value
create function pg_temp.close_call(p_end date, p_batch uuid, p_batch_grace int, p_raw text) returns text language sql as $$
  select public.auto_close_payroll_period('26400000-0000-4000-8000-0000000c0001', p_end, p_batch, 5, p_batch_grace, p_raw) $$;
grant execute on function pg_temp.close_call(date, uuid, int, text) to public;
-- audit rows written for the fixture period
create function pg_temp.audit_rows() returns int language sql as $$
  select count(*)::int from public.audit_log where action = 'payroll.period.close' and resource_id = '26400000-0000-4000-8000-0000000c0001' $$;
grant execute on function pg_temp.audit_rows() to public;

-- deny: session roles cannot call it
set local role authenticated;
select pg_temp.act(1);
select is(pg_temp.st('select pg_temp.close_call(''2026-11-06'', ''26400000-0000-4000-8000-0000000b0001'', 7, ''5'')'),
  '42501', 'authenticated (even an admin): EXECUTE denied');
reset role;
set local role anon;
select is(pg_temp.st('select pg_temp.close_call(''2026-11-06'', ''26400000-0000-4000-8000-0000000b0001'', 7, ''5'')'),
  '42501', 'anon: EXECUTE denied');
reset role;

-- allow: service_role. Every stale scanned fact answers changed, leaves the period open and writes no audit row.
set local role service_role;
select is(pg_temp.close_call('2026-11-05', '26400000-0000-4000-8000-0000000b0001', 7, '5'), 'changed',
  'service_role: a stale end_date answers changed');
select is(pg_temp.close_call('2026-11-06', null, 7, '5'), 'changed',
  'service_role: a different batch answers changed');
-- R2-B1: the grace configuration changed since the scan (the scan saw another batch override, or another Settings value)
select is(pg_temp.close_call('2026-11-06', '26400000-0000-4000-8000-0000000b0001', 3, '5'), 'changed',
  'service_role: the batch override changed since the scan answers changed');
select is(pg_temp.close_call('2026-11-06', '26400000-0000-4000-8000-0000000b0001', 7, '4'), 'changed',
  'service_role: the Settings default changed since the scan answers changed');
reset role;
select is((select status from public.payroll_periods where id = '26400000-0000-4000-8000-0000000c0001'), 'open', 'stale calls leave the period open');
select is(pg_temp.audit_rows(), 0, 'stale calls write no audit row');

-- allow: the scanned facts hold -> closed, with exactly one audit row
set local role service_role;
select is(pg_temp.close_call('2026-11-06', '26400000-0000-4000-8000-0000000b0001', 7, '5'), 'closed',
  'service_role: the scanned facts hold, so the period closes');
-- a second call (already closed) changes nothing and must not write a second row
select pg_temp.close_call('2026-11-06', '26400000-0000-4000-8000-0000000b0001', 7, '5');
reset role;
select is((select status from public.payroll_periods where id = '26400000-0000-4000-8000-0000000c0001'), 'closed', 'the period is closed');
select is(pg_temp.audit_rows(), 1, 'exactly one audit row for the close (the repeat call wrote none)');
select is((select metadata from public.audit_log where action = 'payroll.period.close' and resource_id = '26400000-0000-4000-8000-0000000c0001'),
  '{"automatic": true, "grace_days": 5, "end_date": "2026-11-06"}'::jsonb, 'the audit row carries automatic, grace_days and end_date');
-- R2-F1: the system actor (lib/system-actor.ts SYSTEM_ACTOR_ID / SYSTEM_ACTOR_EMAIL), not an unknown actor
select is((select (actor_id::text, actor_email, actor_role) from public.audit_log where action = 'payroll.period.close' and resource_id = '26400000-0000-4000-8000-0000000c0001')::text,
  '(00000000-0000-0000-0000-0000000005a5,system@eaglewatch.internal,system)', 'the audit row is attributed to the system actor');

select * from finish();
rollback;
