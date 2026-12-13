-- Proof for migration 20270214120000_ci_owner_nudges: public.ci_owner_nudges (the Nudge owner log on critical incidents) is read and
-- written only by server actions after an admin gate, so it is service_role only. Executed as the real session roles (`set local role`)
-- against the fully replayed schema. Run by `supabase test db`.
--   catalog: RLS on, no policy, PUBLIC / anon / authenticated hold nothing (table or column level)
--   allow  : service_role inserts and reads a row; the timestamp defaults to now; the incident FK is enforced
--   deny   : authenticated and anon can neither select nor insert (42501 at the grant, not an RLS filter); service_role cannot update or delete
--   commit : ci_commit_owner_nudge (the one atomic step: lock the incident, re-check, write notification + log). service_role gets 'won' with
--            exactly one notification and one log row, then 'cooldown' with nothing more written; 'resolved', 'changed' and 'gone' refuse;
--            authenticated and anon cannot execute it (42501)
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(26);

select ok((select relrowsecurity from pg_class where oid = 'public.ci_owner_nudges'::regclass), 'RLS is enabled on ci_owner_nudges');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'ci_owner_nudges'), 0, 'ci_owner_nudges has no policy');
select ok(not has_table_privilege('authenticated', 'public.ci_owner_nudges', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_any_column_privilege('authenticated', 'public.ci_owner_nudges', 'SELECT, INSERT, UPDATE, REFERENCES'),
          'authenticated holds nothing on ci_owner_nudges (table or column level)');
select ok(not has_table_privilege('anon', 'public.ci_owner_nudges', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_any_column_privilege('anon', 'public.ci_owner_nudges', 'SELECT, INSERT, UPDATE, REFERENCES'),
          'anon holds nothing on ci_owner_nudges (table or column level)');
select is((select count(*)::int from pg_class c, lateral aclexplode(c.relacl) a where c.oid = 'public.ci_owner_nudges'::regclass and a.grantee = 0),
          0, 'PUBLIC holds nothing on ci_owner_nudges');
select ok(has_table_privilege('service_role', 'public.ci_owner_nudges', 'SELECT') and has_table_privilege('service_role', 'public.ci_owner_nudges', 'INSERT'),
          'service_role has SELECT and INSERT on ci_owner_nudges');
select ok(not has_table_privilege('service_role', 'public.ci_owner_nudges', 'UPDATE, DELETE, TRUNCATE'),
          'service_role cannot UPDATE, DELETE or TRUNCATE ci_owner_nudges (append-only log)');

-- The nudged person must be a real login (notifications.recipient_id references auth.users); created as the table owner, rolled back.
insert into auth.users (id, email, aud, role) values ('00000000-0000-4000-8000-0000000a0002', 'pgtap-ci-nudge-owner@pgtap.invalid', 'authenticated', 'authenticated');

-- A synthetic incident to point the log rows at (inserted as the table owner; rolled back with everything else). Written under
-- session_replication_role = replica (no triggers, no foreign keys) so the SA / filer ids need no employee or auth fixtures; the
-- risk_category check constraint still applies. Back to origin before any assertion, so the incident FK below is enforced.
set local session_replication_role = replica;
insert into public.sa_critical_incidents (id, sa_id, submitted_by, risk_category, incident_date)
  values ('00000000-0000-4000-8000-0000000c1a01', '00000000-0000-4000-8000-0000000e0001', '00000000-0000-4000-8000-0000000a0002', 'blue', now());
-- two more for the commit function: c1a02 stays unresolved (filer a0002 is the one to nudge), c1a03 is resolved
insert into public.sa_critical_incidents (id, sa_id, submitted_by, risk_category, incident_date, status)
  values ('00000000-0000-4000-8000-0000000c1a02', '00000000-0000-4000-8000-0000000e0001', '00000000-0000-4000-8000-0000000a0002', 'blue', now(), 'unresolved'),
         ('00000000-0000-4000-8000-0000000c1a03', '00000000-0000-4000-8000-0000000e0001', '00000000-0000-4000-8000-0000000a0002', 'blue', now(), 'resolved');
set local session_replication_role = origin;

-- ---- allow: service_role ----------------------------------------------------------------------------------------------------------------
set local role service_role;
insert into public.ci_owner_nudges (critical_incident_id, nudged_by, recipient_id)
  values ('00000000-0000-4000-8000-0000000c1a01', '00000000-0000-4000-8000-0000000a0001', '00000000-0000-4000-8000-0000000a0002');
select is((select count(*)::int from public.ci_owner_nudges where critical_incident_id = '00000000-0000-4000-8000-0000000c1a01'), 1, 'service_role inserts and reads a row');
select ok((select nudged_at <= now() and nudged_at > now() - interval '1 minute' from public.ci_owner_nudges where critical_incident_id = '00000000-0000-4000-8000-0000000c1a01'),
          'a new row is stamped with the time it was written');
select throws_ok($$ insert into public.ci_owner_nudges (critical_incident_id, nudged_by, recipient_id)
                    values ('00000000-0000-4000-8000-0000000c1aff', '00000000-0000-4000-8000-0000000a0001', '00000000-0000-4000-8000-0000000a0002') $$,
                 '23503', null, 'service_role cannot log a nudge for an incident that does not exist');
select throws_ok($$ update public.ci_owner_nudges set recipient_id = recipient_id $$, '42501', null, 'service_role cannot update ci_owner_nudges');
select throws_ok($$ delete from public.ci_owner_nudges $$, '42501', null, 'service_role cannot delete from ci_owner_nudges');

-- ---- commit: ci_commit_owner_nudge, as service_role ---------------------------------------------------------------------------------------
select is((select outcome from public.ci_commit_owner_nudge('00000000-0000-4000-8000-0000000c1a02', '00000000-0000-4000-8000-0000000a0001',
             '00000000-0000-4000-8000-0000000a0002', 12, 'critical_incident.nudge', '{"ciId":"c1a02"}'::jsonb)),
          'won', 'service_role commits a nudge on an unresolved incident (won)');
select is((select count(*)::int from public.notifications where recipient_id = '00000000-0000-4000-8000-0000000a0002' and kind = 'critical_incident.nudge'),
          1, 'a won nudge writes exactly one notification, for the intended recipient');
select is((select count(*)::int from public.ci_owner_nudges where critical_incident_id = '00000000-0000-4000-8000-0000000c1a02'
             and nudged_by = '00000000-0000-4000-8000-0000000a0001' and recipient_id = '00000000-0000-4000-8000-0000000a0002'),
          1, 'a won nudge writes exactly one log row naming the actor and the recipient');
select is((select outcome from public.ci_commit_owner_nudge('00000000-0000-4000-8000-0000000c1a02', '00000000-0000-4000-8000-0000000a0001',
             '00000000-0000-4000-8000-0000000a0002', 12, 'critical_incident.nudge', '{"ciId":"c1a02"}'::jsonb)),
          'cooldown', 'a second nudge inside the cooldown is refused (cooldown)');
select is((select count(*)::int from public.notifications where recipient_id = '00000000-0000-4000-8000-0000000a0002' and kind = 'critical_incident.nudge')
          || '/' || (select count(*)::int from public.ci_owner_nudges where critical_incident_id = '00000000-0000-4000-8000-0000000c1a02'),
          '1/1', 'the refused nudge wrote no notification and no log row');
select is((select outcome from public.ci_commit_owner_nudge('00000000-0000-4000-8000-0000000c1a03', '00000000-0000-4000-8000-0000000a0001',
             '00000000-0000-4000-8000-0000000a0002', 12, 'critical_incident.nudge', '{}'::jsonb)),
          'resolved', 'a resolved incident is refused (resolved)');
select is((select outcome from public.ci_commit_owner_nudge('00000000-0000-4000-8000-0000000c1a02', '00000000-0000-4000-8000-0000000a0001',
             '00000000-0000-4000-8000-0000000a0003', 12, 'critical_incident.nudge', '{}'::jsonb)),
          'changed', 'a recipient who is no longer the owner / filer is refused (changed)');
select is((select outcome from public.ci_commit_owner_nudge('00000000-0000-4000-8000-0000000c1aff', '00000000-0000-4000-8000-0000000a0001',
             '00000000-0000-4000-8000-0000000a0002', 12, 'critical_incident.nudge', '{}'::jsonb)),
          'gone', 'an incident that does not exist is refused (gone)');
reset role;

-- ---- deny: session roles ------------------------------------------------------------------------------------------------------------------
set local role authenticated;
select throws_ok($$ select 1 from public.ci_owner_nudges $$, '42501', null, 'authenticated cannot select from ci_owner_nudges');
select throws_ok($$ insert into public.ci_owner_nudges (critical_incident_id, nudged_by, recipient_id)
                    values ('00000000-0000-4000-8000-0000000c1a01', '00000000-0000-4000-8000-0000000a0001', '00000000-0000-4000-8000-0000000a0002') $$,
                 '42501', null, 'authenticated cannot insert into ci_owner_nudges');
select throws_ok($$ select * from public.ci_commit_owner_nudge('00000000-0000-4000-8000-0000000c1a02', '00000000-0000-4000-8000-0000000a0001',
                    '00000000-0000-4000-8000-0000000a0002', 12, 'critical_incident.nudge', '{}'::jsonb) $$,
                 '42501', null, 'authenticated cannot execute ci_commit_owner_nudge');
reset role;
set local role anon;
select throws_ok($$ select 1 from public.ci_owner_nudges $$, '42501', null, 'anon cannot select from ci_owner_nudges');
select throws_ok($$ insert into public.ci_owner_nudges (critical_incident_id, nudged_by, recipient_id)
                    values ('00000000-0000-4000-8000-0000000c1a01', '00000000-0000-4000-8000-0000000a0001', '00000000-0000-4000-8000-0000000a0002') $$,
                 '42501', null, 'anon cannot insert into ci_owner_nudges');
select throws_ok($$ select * from public.ci_commit_owner_nudge('00000000-0000-4000-8000-0000000c1a02', '00000000-0000-4000-8000-0000000a0001',
                    '00000000-0000-4000-8000-0000000a0002', 12, 'critical_incident.nudge', '{}'::jsonb) $$,
                 '42501', null, 'anon cannot execute ci_commit_owner_nudge');
reset role;

select * from finish();
rollback;
