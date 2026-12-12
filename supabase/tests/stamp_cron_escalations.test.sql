-- Proof for migration 20270121160000_email_retry_delivered_and_escalation_stamp (#3173): public.stamp_cron_escalations stamps escalated_at on
-- every given cron.health_alert row in ONE statement, and only service_role can execute it. Executed as the real roles (`set local role`)
-- against the fully replayed schema. Run by `supabase test db`.
--   allow : service_role stamps two rows at once (returns 2), keeps their other payload keys, ignores an unlisted row and a row of another type
--   deny  : authenticated and anon cannot execute it (42501); PUBLIC holds no EXECUTE; the function is SECURITY INVOKER with a pinned search_path
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(11);

insert into public.admin_notifications (id, type, priority, title, body, payload) values
  ('a3173000-0000-4000-8000-000000000001', 'cron.health_alert', 'high', 'pgtap one', 'b', '{"job":"j1"}'),
  ('a3173000-0000-4000-8000-000000000002', 'cron.health_alert', 'high', 'pgtap two', 'b', '{"job":"j1"}'),
  ('a3173000-0000-4000-8000-000000000003', 'cron.health_alert', 'high', 'pgtap three', 'b', '{"job":"j1"}'),
  ('a3173000-0000-4000-8000-000000000004', 'pgtap.other', 'high', 'pgtap other', 'b', '{"job":"j1"}');

select ok(has_function_privilege('service_role', 'public.stamp_cron_escalations(uuid[], timestamptz)', 'EXECUTE'), 'service_role can execute stamp_cron_escalations');
select ok(not has_function_privilege('authenticated', 'public.stamp_cron_escalations(uuid[], timestamptz)', 'EXECUTE'), 'authenticated cannot execute stamp_cron_escalations');
select ok(not has_function_privilege('anon', 'public.stamp_cron_escalations(uuid[], timestamptz)', 'EXECUTE'), 'anon cannot execute stamp_cron_escalations');
select is((select count(*)::int from pg_proc p, lateral aclexplode(p.proacl) a
            where p.oid = 'public.stamp_cron_escalations(uuid[], timestamptz)'::regprocedure and a.grantee = 0),
          0, 'PUBLIC holds no EXECUTE on stamp_cron_escalations');
select ok((select not prosecdef and proconfig @> array['search_path=""'] from pg_proc where oid = 'public.stamp_cron_escalations(uuid[], timestamptz)'::regprocedure),
          'stamp_cron_escalations is SECURITY INVOKER with search_path pinned to empty');

set local role service_role;
select is(public.stamp_cron_escalations(array['a3173000-0000-4000-8000-000000000001', 'a3173000-0000-4000-8000-000000000002', 'a3173000-0000-4000-8000-000000000004']::uuid[],
                                        '2027-01-21T08:00:00Z'::timestamptz),
          2, 'service_role stamps both listed cron.health_alert rows in one call (the other-type row is left alone)');
select is((select payload from public.admin_notifications where id = 'a3173000-0000-4000-8000-000000000001'),
          '{"job":"j1","escalated_at":"2027-01-21T08:00:00.000Z"}'::jsonb, 'the stamp is added next to the existing payload keys, in the ISO format the watchdog wrote before');
select is((select payload from public.admin_notifications where id = 'a3173000-0000-4000-8000-000000000002') ->> 'escalated_at',
          '2027-01-21T08:00:00.000Z', 'the second row of the group carries the same stamp');
select ok((select not (payload ? 'escalated_at') from public.admin_notifications where id = 'a3173000-0000-4000-8000-000000000003')
          and (select not (payload ? 'escalated_at') from public.admin_notifications where id = 'a3173000-0000-4000-8000-000000000004'),
          'an unlisted row and a row of another type stay unstamped');
reset role;

set local role authenticated;
select throws_ok($$ select public.stamp_cron_escalations(array['a3173000-0000-4000-8000-000000000003']::uuid[], now()) $$, '42501', null, 'authenticated gets 42501 calling stamp_cron_escalations');
reset role;
set local role anon;
select throws_ok($$ select public.stamp_cron_escalations(array['a3173000-0000-4000-8000-000000000003']::uuid[], now()) $$, '42501', null, 'anon gets 42501 calling stamp_cron_escalations');
reset role;

select * from finish();
rollback;
