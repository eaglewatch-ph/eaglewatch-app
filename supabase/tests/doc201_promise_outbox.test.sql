-- Proof for migrations 20261109150000 / 20261109150100 section 5 (the hard-copy promise reminder outbox): the table
-- doc201_hard_copy_promise_notices, the recipient routing and temporal rules (doc201_promise_notice_base / _candidates), and the RPCs
-- enqueue / claim / verify_claim / deliver_in_app / suppress / email_result / context, the delivery-state helper for HR, the registry
-- seeds and the optional-kinds list.
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Promises are inserted straight into the insert-only ledger as the privileged connection (the section 4 writers refuse a date in the
-- past, and the late-approval / downtime cases need one); the writers themselves are proved in doc201_promises.test.sql. Dates come from
-- the database clock (PHT today): the projection and the outbox RPCs take the day as an argument, the deliver step reads the clock.
-- One transaction means now() is constant, so a lease or a retry time is moved with a plain UPDATE of claimed_at / next_attempt_at.
--
-- CONCURRENCY. pgTAP runs in one session, so SKIP LOCKED cannot be raced here. Two things are proved in-session: a second claim finds
-- nothing the first one took (the claim moves the rows to 'sending' with a lease), and a reclaimed row's old token is a no-op. The row-lock
-- half (session 2 skips rows session 1 holds locked and uncommitted) was run on the private stack with two psql sessions: session 1 ran
-- BEGIN; claim(2); pg_sleep(10) while session 2 ran claim(10) -> the ids were disjoint, session 2 did not wait. Result recorded in the
-- commit message of this file.
--
-- Under test:
--   S  structure, privileges, registry seeds, optional kinds.
--   R  routing and temporal rules (candidates): guard accounts, supervisors (assigned + covering), collected hand-over, lapsed promiser,
--      HR promiser, pending lane, receipt wins, no early / late kinds.
--   Q  enqueue: counts, idempotent re-run, the cron can only subtract, channels, late approval, downtime catch-up.
--   C  claim and lease: disjoint claims, crash -> reclaim, old token no-op, deliver idempotent, lease_expired after three attempts, verify.
--   M  email leg: one recipient retries alone, next-day 08:00 PHT retry, failed after three, error codes, suppress reasons and which stay
--      terminal, opt_out reactivation.
--   L  lifecycle: receipt / undo, reject / reopen, collected / undo, newer promise, deleted employee, coverage ended, linked account
--      removed, obsolete at send, sweep.
--   I  the inbox rows (guard -> notifications, supervisor -> supervisor_notifications) and input validation.
--   G  doc201_promise_delivery_state gate (admin with / without section, supervisor, guard, anon).
--   D  session roles cannot touch the outbox or the RPCs.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
create function pg_temp.uid(n int) returns uuid language sql immutable as $$ select ('d0c22705-0000-4000-b000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('d0c22705-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.did(n int) returns uuid language sql immutable as $$ select ('d0c22705-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.sid(n int) returns uuid language sql immutable as $$ select ('d0c22705-0000-4000-a000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Manila')::date $$;

-- users: 1 HR admin (classification hr), 2 supervisor D1 (assigned), 3 covering supervisor D1 (today-1 .. today+3), 4 supervisor whose coverage
-- ended yesterday, 5 admin whose classification is restricted from both 201 sections, 6 super admin, 7 admin restricted from Deployment only,
-- 8 an unrelated guard, 21..32 guards g1..g12, 40 g1's linked alternate account
insert into auth.users (id, email, aud, role)
select pg_temp.uid(n), 'pgtap-ob-' || n || '@pgtap.invalid', 'authenticated', 'authenticated'
  from (select unnest(array[1,2,3,4,5,6,7,8,40]) union all select generate_series(21, 32)) s(n);
update public.profiles set roles = array['admin'], status = 'active', full_name = 'OB HR', admin_classifications = array['hr'] where id = pg_temp.uid(1);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'OB Sup' where id = pg_temp.uid(2);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'OB Cov' where id = pg_temp.uid(3);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'OB Lapsed' where id = pg_temp.uid(4);
update public.profiles set roles = array['admin'], status = 'active', full_name = 'OB Acct', admin_classifications = array['accounting'] where id = pg_temp.uid(5);
update public.profiles set roles = array['admin', 'super_admin'], status = 'active', full_name = 'OB Super' where id = pg_temp.uid(6);
update public.profiles set roles = array['admin'], status = 'active', full_name = 'OB Mat', admin_classifications = array['materials'] where id = pg_temp.uid(7);
update public.profiles set roles = array['guard'], status = 'active', full_name = 'OB Other' where id = pg_temp.uid(8);
update public.profiles set roles = array['guard'], status = 'active', full_name = 'OB Alt' where id = pg_temp.uid(40);
update public.profiles set roles = array['guard'], status = 'active', full_name = 'OB G' || (('x' || right(id::text, 12))::bit(48)::bigint - 'x00000000000b'::bit(48)::bigint) where id between pg_temp.uid(21) and pg_temp.uid(32);
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('accounting', 'deployment', 'all'), ('accounting', 'human-resources', 'all'), ('materials', 'deployment', 'read');

insert into public.clients (id, name) values ('d0c22705-0000-4000-8000-0000000000d1', 'pgTAP OB Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
select pg_temp.did(n), 'pgTAP OB D' || n, 'NCR', 'Pgtap City', 'd0c22705-0000-4000-8000-0000000000d1', '2025-01-01' from generate_series(1, 2) n;
insert into public.document_types (id, key, label, requires_expiry) values
  ('d0c22705-0000-4000-8000-00000000a001', 'pgtap_ob_a', 'pgTAP OB A', true),
  ('d0c22705-0000-4000-8000-00000000a002', 'pgtap_ob_b', 'pgTAP OB B', true),
  ('d0c22705-0000-4000-8000-00000000a003', 'pgtap_ob_c', 'pgTAP OB C', true);
update public.document_types set chase_hard_copy = true, hr_only = false where key like 'pgtap%';  -- these stand for existing types: chased, open to supervisors

-- guards g1..g12 on D1 with an account each (g1 also a linked alternate), supervisors e101 (assigned), e102 (covering), e103 (coverage ended)
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
select pg_temp.eid(n), 'guard', 'on_duty', pg_temp.did(1), 'pgtap', 'ob-' || n, pg_temp.uid(20 + n) from generate_series(1, 12) n;
update public.employees set linked_user_ids = array[pg_temp.uid(40)] where id = pg_temp.eid(1);
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
select pg_temp.eid(100 + n), 'guard', 'on_duty', pg_temp.did(1), 'pgtap', 'sup-' || n, pg_temp.uid(n + 1) from generate_series(1, 3) n;   -- e101 = user 2 ...
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.did(1), pg_temp.eid(101));
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until, revoked_at) values
  (pg_temp.did(1), pg_temp.eid(102), pg_temp.today() - 1, pg_temp.today() + 3, null),
  (pg_temp.did(1), pg_temp.eid(103), pg_temp.today() - 5, pg_temp.today() - 1, null);

create function pg_temp.mk(emp int, typ text, expiry date) returns uuid language sql as
  $$ insert into public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date)
     values (pg_temp.eid(emp), (select id from public.document_types where key = typ), '2025-01-01', expiry) returning id $$;
select pg_temp.mk(n, t, '2030-01-01') from generate_series(1, 12) n, unnest(array['pgtap_ob_a', 'pgtap_ob_b', 'pgtap_ob_c']) t;

-- a promise straight into the ledger. plus = days after today; ago = days since it was made (late approval / downtime cases)
create function pg_temp.prom(emp int, plus int, kind text default 'will_submit', role text default 'guard', puser uuid default null,
                             ago int default 0, typ text default 'pgtap_ob_a') returns uuid language plpgsql as $$
declare v_pid uuid := gen_random_uuid();
begin
  insert into public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_generation, action, promise_id, promise_kind, promised_by,
      made_at, collected_on, promiser_role, promiser_employee_id, promiser_user_id, recorded_by)
  select pg_temp.eid(emp), dt.id, dt.key, r.generation, 'promised', v_pid, kind, pg_temp.today() + plus, now() - make_interval(days => ago),
         case when kind = 'collected' then pg_temp.today() - ago end, role, case when role = 'guard' then pg_temp.eid(emp) end,
         case when role <> 'guard' then puser end, pg_temp.uid(1)
    from public.document_types dt
    join public.employee_document_records r on r.document_type_id = dt.id and r.employee_id = pg_temp.eid(emp)
   where dt.key = typ;
  return v_pid;
end $$;
create function pg_temp.lid(pid uuid) returns bigint language sql as $$ select id from public.doc201_hard_copy_receipts where promise_id = pid and action = 'promised' $$;
-- a receipt for the current generation, and the undo of a ledger row
create function pg_temp.rcv(emp int, typ text) returns bigint language sql as
  $$ insert into public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_generation, action, received_on, recorded_by)
     select pg_temp.eid(emp), dt.id, dt.key, r.generation, 'received', pg_temp.today(), pg_temp.uid(1)
       from public.document_types dt join public.employee_document_records r on r.document_type_id = dt.id and r.employee_id = pg_temp.eid(emp)
      where dt.key = typ returning id $$;
create function pg_temp.undo(lid bigint) returns bigint language sql as
  $$ insert into public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_generation, for_submission_id, action, clears_id, recorded_by)
     select t.employee_id, t.document_type_id, t.doc_key, t.for_generation, t.for_submission_id, 'cleared', t.id, pg_temp.uid(1)
       from public.doc201_hard_copy_receipts t where t.id = lid returning id $$;
-- a pending renewal submission, optionally with a will_submit promise of the guard on it
create function pg_temp.sub(n int, emp int, typ text, plus int default null, status text default 'pending') returns uuid language sql as
  $$ insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by,
        hard_copy_promise_id, hard_copy_promised_by, hard_copy_promise_made_at, hard_copy_promise_kind, hard_copy_promiser_role,
        hard_copy_promiser_employee_id, hard_copy_promise_recorded_by)
     select pg_temp.sid(n), pg_temp.eid(emp), dt.id, pg_temp.did(1), status, '2031-01-01', 'renewals/pgtap-ob-' || n, pg_temp.uid(1),
            case when plus is not null then gen_random_uuid() end, pg_temp.today() + plus, case when plus is not null then now() end,
            case when plus is not null then 'will_submit' end, case when plus is not null then 'guard' end,
            case when plus is not null then pg_temp.eid(emp) end, case when plus is not null then pg_temp.uid(1) end
       from public.document_types dt where dt.key = typ
     returning hard_copy_promise_id $$;

-- enqueue the candidates of the given promises as the cron would (all channels unless told otherwise); td = days after today
create function pg_temp.enq(pids uuid[], td int default 0, chans text[] default array['in_app', 'email']) returns jsonb language sql as
  $$ select public.doc201_promise_notice_enqueue(pg_temp.today() + td,
       (select coalesce(jsonb_agg(jsonb_build_object('promise_id', c.promise_id, 'kind', c.kind, 'recipient_user_id', c.recipient_user_id, 'channel', ch)), '[]'::jsonb)
          from public.doc201_promise_notice_candidates(pg_temp.today() + td) c cross join unnest(chans) ch where c.promise_id = any (pids))) $$;
create function pg_temp.nid(pid uuid, k text, u uuid, ch text) returns bigint language sql as
  $$ select id from public.doc201_hard_copy_promise_notices where promise_id = pid and kind = k and recipient_user_id = u and channel = ch $$;
create function pg_temp.ns(pid uuid, k text, u uuid, ch text) returns text language sql as
  $$ select state || coalesce(':' || suppressed_reason, '') from public.doc201_hard_copy_promise_notices where promise_id = pid and kind = k and recipient_user_id = u and channel = ch $$;
create function pg_temp.tok(nid bigint) returns uuid language sql as $$ select claim_token from public.doc201_hard_copy_promise_notices where id = nid $$;
create function pg_temp.nn(pid uuid, st text default null) returns bigint language sql as
  $$ select count(*) from public.doc201_hard_copy_promise_notices where promise_id = pid and (st is null or state || coalesce(':' || suppressed_reason, '') = st) $$;
create function pg_temp.inbox(u uuid) returns bigint language sql as
  $$ select (select count(*) from public.notifications where recipient_id = u and kind like 'doc201.hard\_copy\_%')
          + (select count(*) from public.supervisor_notifications where recipient_user_id = u and kind like 'doc201.hard\_copy\_%') $$;
create function pg_temp.users(pid uuid, k text) returns uuid[] language sql as
  $$ select array_agg(recipient_user_id order by recipient_user_id) from public.doc201_promise_notice_candidates(pg_temp.today()) where promise_id = pid and kind = k $$;
create function pg_temp.kinds(pid uuid) returns text language sql as
  $$ select string_agg(distinct kind, ',' order by kind) from public.doc201_promise_notice_candidates(pg_temp.today()) where promise_id = pid $$;
create function pg_temp.srcs(pid uuid) returns text language sql as
  $$ select string_agg(distinct source, ',' order by source) from public.doc201_promise_notice_candidates(pg_temp.today()) where promise_id = pid $$;

create temp table ob_vars (k text primary key, v text);
create function pg_temp.setv(k text, v text) returns text language sql as $$ insert into ob_vars values (k, v) on conflict (k) do update set v = excluded.v returning v $$;
create function pg_temp.v(k text) returns text language sql stable as $$ select v from ob_vars where k = $1 $$;
create function pg_temp.vu(k text) returns uuid language sql stable as $$ select v::uuid from ob_vars where k = $1 $$;
create function pg_temp.vb(k text) returns bigint language sql stable as $$ select v::bigint from ob_vars where k = $1 $$;

-- ---- S. structure, privileges, seeds ----------------------------------------------------------------------------------
select ok((select relrowsecurity from pg_class where oid = 'public.doc201_hard_copy_promise_notices'::regclass)
          and (select count(*) from pg_policies where tablename = 'doc201_hard_copy_promise_notices') = 0,
  'S1. the outbox has RLS on and no policy');
select ok(not has_table_privilege('anon', 'public.doc201_hard_copy_promise_notices', 'SELECT')
          and not has_table_privilege('authenticated', 'public.doc201_hard_copy_promise_notices', 'SELECT')
          and not has_table_privilege('authenticated', 'public.doc201_hard_copy_promise_notices', 'INSERT')
          and not has_table_privilege('authenticated', 'public.doc201_hard_copy_promise_notices', 'UPDATE')
          and not has_table_privilege('authenticated', 'public.doc201_hard_copy_promise_notices', 'DELETE')
          and has_table_privilege('service_role', 'public.doc201_hard_copy_promise_notices', 'SELECT')
          and not has_table_privilege('service_role', 'public.doc201_hard_copy_promise_notices', 'TRUNCATE'),
  'S2. no session role holds any privilege on the outbox; service_role holds the four verbs, not TRUNCATE');
select ok((select bool_and(not has_function_privilege('anon', p.oid, 'EXECUTE') and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
                           and has_function_privilege('service_role', p.oid, 'EXECUTE') and p.prosecdef and p.proconfig @> array['search_path=public'])
            from pg_proc p where p.oid in (
              'public.doc201_promise_notice_candidates(date)'::regprocedure,
              'public.doc201_promise_notice_enqueue(date,jsonb)'::regprocedure,
              'public.doc201_promise_notice_claim(int)'::regprocedure,
              'public.doc201_promise_notice_verify_claim(bigint,uuid)'::regprocedure,
              'public.doc201_promise_notice_deliver_in_app(bigint,uuid,text,text,text,date)'::regprocedure,
              'public.doc201_promise_notice_suppress(bigint,uuid,text)'::regprocedure,
              'public.doc201_promise_notice_email_result(bigint,uuid,text,text)'::regprocedure,
              'public.doc201_promise_notice_context(bigint[],date)'::regprocedure)),
  'S3. the eight outbox RPCs are SECURITY DEFINER with a pinned search_path and service-role only');
select ok((select bool_and(not has_function_privilege('authenticated', p.oid, 'EXECUTE') and not has_function_privilege('anon', p.oid, 'EXECUTE'))
            from pg_proc p where p.oid in (
              'public.doc201_promise_notice_base(date,uuid[])'::regprocedure, 'public.doc201_promise_notice_verdicts(date,bigint[])'::regprocedure,
              'public.doc201_promise_notice_time_ok(text,date,date,boolean)'::regprocedure, 'public.doc201_hard_copy_supervisor_users(uuid,date)'::regprocedure,
              'public.doc201_admin_can_view_section(uuid,text)'::regprocedure)),
  'S4. the internal helpers are closed to sessions');
select ok(has_function_privilege('authenticated', 'public.doc201_promise_delivery_state(uuid[])', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_promise_delivery_state(uuid[])', 'EXECUTE')
          and (select prosecdef and proconfig @> array['search_path=public'] from pg_proc where oid = 'public.doc201_promise_delivery_state(uuid[])'::regprocedure),
  'S5. the delivery-state helper is a pinned SECURITY DEFINER open to authenticated, never anon');
select is((select count(*)::int from public.notification_registry where key like 'doc201.hard\_copy\_%' and not mandatory and enabled
            and channels = array['in_app', 'email']::text[] and severity in ('low', 'medium', 'high') and added_on is not null),
          5, 'S6. five registry rows, none mandatory, in_app + email');
select is((select string_agg(source || ':' || key, ',' order by source, key) from public.notification_registry where key like 'doc201.hard\_copy\_%'),
          'personal:doc201.hard_copy_due,personal:doc201.hard_copy_due_soon,supervisor:doc201.hard_copy_due,supervisor:doc201.hard_copy_due_soon,supervisor:doc201.hard_copy_overdue',
          'S7. guard source: due_soon, due; supervisor source: due_soon, due, overdue');
select is((select count(*)::int from public.notification_registry where key like 'doc201.%' and (label ~* 'promis' or description ~* 'promis')),
          0, 'S7b. after replay no doc201 registry row says promise (20261111160000 reworded the five seeded rows; keys unchanged)');
select is((select label from public.notification_registry where source = 'supervisor' and key = 'doc201.hard_copy_overdue'),
          'A hard copy is past its due date', 'S7c. the supervisor overdue label reads Past due date wording');
select ok(public.optional_notification_kinds() @> array['doc201.hard_copy_due_soon', 'doc201.hard_copy_due', 'doc201.hard_copy_overdue']
          and public.optional_notification_kinds() @> array['sa_payroll.day_flagged', 'training.retro_warning', 'vote_cast_disagree'],
  'S8. the optional kinds list holds the three new kinds and kept the previous ones');
select throws_ok($$ insert into public.doc201_hard_copy_promise_notices (promise_id, employee_id, kind, recipient_user_id, recipient_role, channel, state)
    values (gen_random_uuid(), gen_random_uuid(), 'due', gen_random_uuid(), 'guard', 'in_app', 'suppressed') $$, '23514', null,
  'S9. state suppressed needs a reason');
select throws_ok($$ insert into public.doc201_hard_copy_promise_notices (promise_id, employee_id, kind, recipient_user_id, recipient_role, channel, last_error_code)
    values (gen_random_uuid(), gen_random_uuid(), 'due', gen_random_uuid(), 'guard', 'in_app', 'SMTP said: nope') $$, '23514', null,
  'S10. last_error_code takes constant codes only (no free text)');
select throws_ok($$ insert into public.doc201_hard_copy_promise_notices (promise_id, employee_id, kind, recipient_user_id, recipient_role, channel)
    values (gen_random_uuid(), gen_random_uuid(), 'tomorrow', gen_random_uuid(), 'guard', 'in_app') $$, '23514', null, 'S11. kind is one of three');
select is((select count(*)::int from pg_constraint where conrelid = 'public.doc201_hard_copy_promise_notices'::regclass and contype = 'f'), 0,
  'S12. no foreign key: an employee or profile delete is never blocked by a reminder');

-- ---- R. routing and temporal rules ------------------------------------------------------------------------------------
select pg_temp.setv('p_a1', (pg_temp.prom(1, 1)  )::text);
select pg_temp.setv('p_a2', (pg_temp.prom(2, 0)  )::text);
select pg_temp.setv('p_a3', (pg_temp.prom(3, 2)  )::text);
select pg_temp.setv('p_a4', (pg_temp.prom(4, -2, ago => 5))::text);
select pg_temp.setv('p_c1', (pg_temp.prom(5, 1, 'collected', 'supervisor', pg_temp.uid(2)))::text);
select pg_temp.setv('p_c0', (pg_temp.prom(6, 0, 'collected', 'supervisor', pg_temp.uid(2)))::text);
select pg_temp.setv('p_cm', (pg_temp.prom(7, -1, 'collected', 'supervisor', pg_temp.uid(2), ago => 3))::text);
select pg_temp.setv('p_sw', (pg_temp.prom(8, 0, 'will_submit', 'supervisor', pg_temp.uid(3)))::text);
select pg_temp.setv('p_lp', (pg_temp.prom(9, 0, 'collected', 'supervisor', pg_temp.uid(4)))::text);
select pg_temp.setv('p_hr', (pg_temp.prom(10, 1, 'will_submit', 'hr', pg_temp.uid(1)))::text);
select pg_temp.setv('p_rc', (pg_temp.prom(11, 1))::text);
select pg_temp.rcv(11, 'pgtap_ob_a');
select pg_temp.setv('p_g12', (pg_temp.prom(12, -2, ago => 5))::text);
select pg_temp.setv('p_pend', (pg_temp.sub(1, 3, 'pgtap_ob_b', 1))::text);

select is(pg_temp.users(pg_temp.vu('p_a1'), 'due_soon'), array[pg_temp.uid(21), pg_temp.uid(40)], 'R1. a guard promise due tomorrow: due_soon to the guard''s account AND the linked account');
select is(pg_temp.kinds(pg_temp.vu('p_a1')), 'due_soon', 'R2. ... and nothing else (no due, no overdue)');
select is(pg_temp.users(pg_temp.vu('p_a2'), 'due'), array[pg_temp.uid(22)], 'R3. due today: a due notice to the guard');
select is(pg_temp.kinds(pg_temp.vu('p_a2')), 'due', 'R4. ... only due');
select is(pg_temp.kinds(pg_temp.vu('p_a3')), null, 'R5. due in two days: nothing yet (due_soon is the day before only)');
select is(pg_temp.users(pg_temp.vu('p_a4'), 'overdue'), array[pg_temp.uid(2), pg_temp.uid(3)],
  'R6. a guard''s overdue promise goes to the assigned AND the covering supervisor, not to the one whose coverage ended yesterday');
select is(pg_temp.kinds(pg_temp.vu('p_a4')), 'overdue', 'R7. ... and a promise made 5 days ago for 2 days ago is overdue only: no due_soon, no due (late approval)');
select is(pg_temp.srcs(pg_temp.vu('p_a4')), 'guard_overdue', 'R8. ... the guard-overdue escalation, not a reminder to the guard');
select is(pg_temp.users(pg_temp.vu('p_c1'), 'due_soon'), array[pg_temp.uid(2)], 'R9. a collected mark due tomorrow: due_soon to THE supervisor who holds it');
select is(pg_temp.users(pg_temp.vu('p_c0'), 'due'), array[pg_temp.uid(2)], 'R10. ... due today: the same supervisor');
select is(pg_temp.users(pg_temp.vu('p_cm'), 'overdue'), array[pg_temp.uid(2)], 'R11. ... overdue: that supervisor, not the detachment');
select is(pg_temp.kinds(pg_temp.vu('p_cm')), 'overdue', 'R12. ... overdue only');
select is((select count(*) from public.doc201_promise_notice_candidates(pg_temp.today()) where employee_id in (pg_temp.eid(5), pg_temp.eid(6), pg_temp.eid(7))
            and recipient_role = 'guard'), 0::bigint, 'R13. a collected mark fulfils the guard''s promise: the guard is not reminded');
select is(pg_temp.users(pg_temp.vu('p_sw'), 'due'), array[pg_temp.uid(3)], 'R14. a will_submit promise whose promiser is a (covering) supervisor: that supervisor is accountable');
select is(pg_temp.users(pg_temp.vu('p_lp'), 'due'), array[pg_temp.uid(2), pg_temp.uid(3)],
  'R15. a promiser who is no longer a supervisor: the hand-over escalates to the current assigned + covering supervisors');
select is(pg_temp.srcs(pg_temp.vu('p_lp')), 'promiser_lapsed', 'R16. ... marked as lapsed');
select is(pg_temp.users(pg_temp.vu('p_hr'), 'due_soon'), array[pg_temp.uid(30)], 'R17. HR-promiser routing choice: an HR placeholder date follows the guard rule (reminder to the guard)');
select is(pg_temp.kinds(pg_temp.vu('p_rc')), null, 'R18. a receipt wins: no reminder for a promise whose paper is in');
select is(pg_temp.users(pg_temp.vu('p_pend'), 'due_soon'), array[pg_temp.uid(23)], 'R19. a promise on a pending renewal is tracked and reminded too (pending lane)');
select is(pg_temp.kinds(pg_temp.vu('p_g12')), 'overdue', 'R20. a second late-approval promise: overdue only');
select is((select count(*) from public.doc201_promise_notice_candidates(pg_temp.today()) where recipient_user_id in (pg_temp.uid(5), pg_temp.uid(8), pg_temp.uid(4))), 0::bigint,
  'R21. an unrelated user, an admin and the lapsed supervisor receive nothing');
update public.profiles set status = 'inactive' where id = pg_temp.uid(22);
select is(pg_temp.kinds(pg_temp.vu('p_a2')), null, 'R22. a recipient with an inactive profile is not a candidate');
update public.profiles set status = 'active' where id = pg_temp.uid(22);
select ok(public.doc201_hard_copy_supervisor_ok(pg_temp.uid(3), pg_temp.did(1), pg_temp.today())
          and not public.doc201_hard_copy_supervisor_ok(pg_temp.uid(4), pg_temp.did(1), pg_temp.today())
          and public.doc201_hard_copy_supervisor_ok(pg_temp.uid(4), pg_temp.did(1), pg_temp.today() - 1)
          and not public.doc201_hard_copy_supervisor_ok(pg_temp.uid(3), pg_temp.did(1), pg_temp.today() - 2)
          and public.doc201_hard_copy_supervisor_ok(pg_temp.uid(3), pg_temp.did(1), pg_temp.today() + 3)
          and not public.doc201_hard_copy_supervisor_ok(pg_temp.uid(3), pg_temp.did(1), pg_temp.today() + 4),
  'R23. the one supervisor rule (set form = boolean form) holds on the coverage start day, end day and the days around them');
select is((select count(*) from public.doc201_hard_copy_supervisor_users(pg_temp.did(1), pg_temp.today())), 2::bigint, 'R24. today: the assigned and the covering supervisor');

-- ---- Q. enqueue ----------------------------------------------------------------------------------------------------------
delete from public.doc201_hard_copy_promise_notices;
select is(pg_temp.enq(array[pg_temp.vu('p_a1')::uuid, pg_temp.vu('p_a2')::uuid, pg_temp.vu('p_a4')::uuid]) ->> 'enqueued', '10',
  'Q1. enqueue writes one row per recipient x channel: 4 (g1 x2 accounts) + 2 + 4 (two supervisors) = 10');
select is(pg_temp.enq(array[pg_temp.vu('p_a1')::uuid, pg_temp.vu('p_a2')::uuid, pg_temp.vu('p_a4')::uuid]), '{"enqueued": 0, "reactivated": 0, "suppressed_lifecycle": 0, "suppressed_obsolete": 0}'::jsonb,
  'Q2. a re-run changes nothing (the unique key has no date in it)');
select is((select count(*) from public.doc201_hard_copy_promise_notices where state = 'pending' and attempts = 0), 10::bigint, 'Q3. all ten are pending, never attempted');
select is((select recipient_role || ':' || employee_id::text from public.doc201_hard_copy_promise_notices where id = pg_temp.nid(pg_temp.vu('p_a4'), 'overdue', pg_temp.uid(3), 'in_app')),
          'supervisor:' || pg_temp.eid(4)::text, 'Q4. the employee and the role come from the projection');
-- the cron can only subtract: rows that are not current candidates are ignored
select is(public.doc201_promise_notice_enqueue(pg_temp.today(), jsonb_build_array(
    jsonb_build_object('promise_id', pg_temp.vu('p_a3'), 'kind', 'due_soon', 'recipient_user_id', pg_temp.uid(23), 'channel', 'in_app'),
    jsonb_build_object('promise_id', pg_temp.vu('p_a1'), 'kind', 'overdue', 'recipient_user_id', pg_temp.uid(21), 'channel', 'in_app'),
    jsonb_build_object('promise_id', pg_temp.vu('p_a1'), 'kind', 'due_soon', 'recipient_user_id', pg_temp.uid(8), 'channel', 'in_app'),
    jsonb_build_object('promise_id', pg_temp.vu('p_a1'), 'kind', 'due_soon', 'recipient_user_id', pg_temp.uid(21), 'channel', 'sms'))) ->> 'enqueued',
  '0', 'Q5. a promise not yet due, a kind that is not today''s, a stranger and an unknown channel are all ignored');
select is(pg_temp.enq(array[pg_temp.vu('p_pend')::uuid], 0, array['in_app']) ->> 'enqueued', '1', 'Q6. one channel only when the cron filtered the other out');
select is(pg_temp.enq(array[pg_temp.vu('p_g12')::uuid]) ->> 'enqueued', '4', 'Q7. late approval: only the overdue reminders to the two supervisors (x2 channels)');
select is((select string_agg(distinct kind, ',') from public.doc201_hard_copy_promise_notices where promise_id = pg_temp.vu('p_g12')), 'overdue', 'Q8. ... no due_soon / due rows exist for it');
-- downtime catch-up: the cron did not run on the due day or the day after
select is(pg_temp.enq(array[pg_temp.vu('p_a2')::uuid], 2, array['in_app']) ->> 'enqueued', '2', 'Q9. downtime: two days after the due day the cron still enqueues the overdue notices');
select is((select string_agg(distinct kind, ',') from public.doc201_hard_copy_promise_notices where promise_id = pg_temp.vu('p_a2') and kind = 'overdue'), 'overdue', 'Q10. ... as overdue');
select is(pg_temp.ns(pg_temp.vu('p_a2'), 'due', pg_temp.uid(22), 'in_app'), 'suppressed:obsolete', 'Q11. ... and the due notice that never went out is obsolete, not sent late');
select is(pg_temp.ns(pg_temp.vu('p_a1'), 'due_soon', pg_temp.uid(21), 'in_app'), 'suppressed:obsolete', 'Q12. the day-before notice of another promise is obsolete once its day has passed');
delete from public.doc201_hard_copy_promise_notices;

-- ---- C. claim and lease ----------------------------------------------------------------------------------------------------
select pg_temp.enq(array[pg_temp.vu('p_a1')::uuid]);   -- 4 rows: uid21 + uid40 x in_app + email
create temp table c1 as select * from public.doc201_promise_notice_claim(500);
create temp table c2 as select * from public.doc201_promise_notice_claim(500);
select is((select count(*) from c1), 4::bigint, 'C1. the first claim takes all four due rows');
select ok((select bool_and(attempts = 1 and claim_token is not null) from c1), 'C2. ... with attempts 1 and a fresh claim token each');
select is((select count(distinct claim_token) from c1), 4::bigint, 'C3. ... a different token per row');
select is((select count(*) from c2) + (select count(*) from c1 join c2 using (id)), 0::bigint, 'C4. a second claim finds nothing the first took: the claims are disjoint');
select is((select string_agg(distinct state, ',') from public.doc201_hard_copy_promise_notices), 'sending', 'C5. the claimed rows are sending');
select throws_ok($$ select * from public.doc201_promise_notice_claim(0) $$, '22023', null, 'C6. a limit below 1 is refused');
select throws_ok($$ select * from public.doc201_promise_notice_claim(501) $$, '22023', null, 'C7. ... and above 500');
-- crash after claim: the lease expires, the row is reclaimed, the old worker is a no-op, the inbox is not duplicated
select pg_temp.setv('n21', (pg_temp.nid(pg_temp.vu('p_a1'), 'due_soon', pg_temp.uid(21), 'in_app'))::text);
select pg_temp.setv('old_tok', (pg_temp.tok(pg_temp.vb('n21')))::text);
update public.doc201_hard_copy_promise_notices set claimed_at = now() - interval '16 minutes' where id = pg_temp.vb('n21');
create temp table c3 as select * from public.doc201_promise_notice_claim(500);
select is((select count(*) from c3), 1::bigint, 'C8. only the row with the expired lease is reclaimed');
select ok((select id = pg_temp.vb('n21') and attempts = 2 and claim_token <> pg_temp.vu('old_tok') from c3), 'C9. ... with attempts 2 and a NEW token');
select is(public.doc201_promise_notice_deliver_in_app(pg_temp.vb('n21'), pg_temp.vu('old_tok'), 'T', 'B', '/dashboard/documents') ->> 'status', 'stale_claim', 'C10. the crashed worker''s token is a no-op');
select is(pg_temp.inbox(pg_temp.uid(21)), 0::bigint, 'C11. ... and wrote no inbox row');
select pg_temp.setv('new_tok', (pg_temp.tok(pg_temp.vb('n21')))::text);
select is(public.doc201_promise_notice_deliver_in_app(pg_temp.vb('n21'), pg_temp.vu('new_tok'), 'Hard copy due tomorrow', 'Bring it', '/dashboard/documents') ->> 'status', 'sent',
  'C12. the reclaiming worker delivers');
select is(pg_temp.inbox(pg_temp.uid(21)), 1::bigint, 'C13. one inbox row');
select is(public.doc201_promise_notice_deliver_in_app(pg_temp.vb('n21'), pg_temp.vu('new_tok'), 'Hard copy due tomorrow', 'Bring it', '/dashboard/documents') ->> 'status', 'already_sent',
  'C14. a repeat is idempotent: already_sent');
select is((public.doc201_promise_notice_deliver_in_app(pg_temp.vb('n21'), pg_temp.vu('old_tok'), 'Hard copy due tomorrow', 'Bring it', '/dashboard/documents') ->> 'notification_id')::uuid,
          (select notification_id from public.doc201_hard_copy_promise_notices where id = pg_temp.vb('n21')), 'C15. ... even from the old token, it returns the existing notification id');
select is(pg_temp.inbox(pg_temp.uid(21)), 1::bigint, 'C16. still one inbox row');
select ok((select state = 'sent' and sent_at is not null and notification_id is not null from public.doc201_hard_copy_promise_notices where id = pg_temp.vb('n21')), 'C17. the row is sent with its notification id');
-- a lease that expired on the third attempt fails with a constant code instead of being reclaimed for ever
select pg_temp.setv('n40e', (pg_temp.nid(pg_temp.vu('p_a1'), 'due_soon', pg_temp.uid(40), 'email'))::text);
update public.doc201_hard_copy_promise_notices set attempts = 3, claimed_at = now() - interval '20 minutes' where id = pg_temp.vb('n40e');
select is((select count(*) from public.doc201_promise_notice_claim(500) where id = pg_temp.vb('n40e')), 0::bigint, 'C18. a row whose lease expired on attempt 3 is not reclaimed');
select is((select state || ':' || last_error_code from public.doc201_hard_copy_promise_notices where id = pg_temp.vb('n40e')), 'failed:lease_expired', 'C19. ... it fails with lease_expired');
-- verify_claim (right before sendEmail)
select pg_temp.setv('n21e', (pg_temp.nid(pg_temp.vu('p_a1'), 'due_soon', pg_temp.uid(21), 'email'))::text);
select pg_temp.setv('t21e', (pg_temp.tok(pg_temp.vb('n21e')))::text);
select ok(public.doc201_promise_notice_verify_claim(pg_temp.vb('n21e'), pg_temp.vu('t21e')), 'C20. verify_claim: true for the current token inside the lease');
select ok(not public.doc201_promise_notice_verify_claim(pg_temp.vb('n21e'), gen_random_uuid()), 'C21. ... false for another token');
update public.doc201_hard_copy_promise_notices set claimed_at = now() - interval '16 minutes' where id = pg_temp.vb('n21e');
select ok(not public.doc201_promise_notice_verify_claim(pg_temp.vb('n21e'), pg_temp.vu('t21e')), 'C22. ... false once the lease has expired');
update public.doc201_hard_copy_promise_notices set claimed_at = now() - interval '10 minutes' where id = pg_temp.vb('n21e');
select ok(public.doc201_promise_notice_verify_claim(pg_temp.vb('n21e'), pg_temp.vu('t21e')), 'C23. ... true again inside a live lease');
select ok((select claimed_at = now() from public.doc201_hard_copy_promise_notices where id = pg_temp.vb('n21e')), 'C23b. ... and a true answer renewed the lease (claimed_at moved to now), so the send that follows is covered');
select ok(not public.doc201_promise_notice_verify_claim(pg_temp.vb('n21'), pg_temp.vu('new_tok')), 'C24. ... false for a sent row');
select ok(not public.doc201_promise_notice_verify_claim(-1, gen_random_uuid()), 'C25. ... false for an unknown row');
delete from public.doc201_hard_copy_promise_notices;

-- ---- M. the email leg ----------------------------------------------------------------------------------------------------
select pg_temp.enq(array[pg_temp.vu('p_a1')::uuid], 0, array['email']);   -- two email rows: uid21, uid40
select count(*) from public.doc201_promise_notice_claim(500);
select pg_temp.setv('r1', (pg_temp.nid(pg_temp.vu('p_a1'), 'due_soon', pg_temp.uid(21), 'email'))::text);
select pg_temp.setv('r2', (pg_temp.nid(pg_temp.vu('p_a1'), 'due_soon', pg_temp.uid(40), 'email'))::text);
select pg_temp.setv('t1', (pg_temp.tok(pg_temp.vb('r1')))::text);
select pg_temp.setv('t2', (pg_temp.tok(pg_temp.vb('r2')))::text);
select ok(public.doc201_promise_notice_verify_claim(pg_temp.vb('r1'), pg_temp.vu('t1')) and public.doc201_promise_notice_verify_claim(pg_temp.vb('r2'), pg_temp.vu('t2')), 'M1. both rows verify before the send');
select is(public.doc201_promise_notice_email_result(pg_temp.vb('r1'), pg_temp.vu('t1'), 'sent') ->> 'status', 'sent', 'M2. recipient 1: sent');
select is(public.doc201_promise_notice_email_result(pg_temp.vb('r2'), pg_temp.vu('t2'), 'retry', 'smtp_error') ->> 'status', 'retry', 'M3. recipient 2: a real failure -> retry');
select is(pg_temp.ns(pg_temp.vu('p_a1'), 'due_soon', pg_temp.uid(21), 'email'), 'sent', 'M4. partial failure: the good recipient stays sent');
select ok((select state = 'pending' and attempts = 1 and last_error_code = 'smtp_error' and claim_token is null
                  and (next_attempt_at at time zone 'Asia/Manila')::date = pg_temp.today() + 1
                  and (next_attempt_at at time zone 'Asia/Manila')::time = time '08:00'
             from public.doc201_hard_copy_promise_notices where id = pg_temp.vb('r2')),
  'M5. ... the failed one is pending again at 08:00 PHT the next day, with its constant error code');
select is((select count(*) from public.doc201_promise_notice_claim(500)), 0::bigint, 'M6. nothing is claimable before then');
select is(public.doc201_promise_notice_email_result(pg_temp.vb('r2'), pg_temp.vu('t2'), 'sent') ->> 'status', 'stale_claim', 'M7. a late answer with the old token is a no-op');
update public.doc201_hard_copy_promise_notices set next_attempt_at = now() where id = pg_temp.vb('r2');
select is((select string_agg(id::text, ',') from public.doc201_promise_notice_claim(500)), pg_temp.v('r2'), 'M8. next day: ONLY the failed recipient is claimed again');
select pg_temp.setv('t2b', (pg_temp.tok(pg_temp.vb('r2')))::text);
select is(public.doc201_promise_notice_email_result(pg_temp.vb('r2'), pg_temp.vu('t2b'), 'sent') ->> 'status', 'sent', 'M9. ... and sent');
select is((select count(*) from public.doc201_hard_copy_promise_notices where state = 'sent' and channel = 'email'), 2::bigint, 'M10. exactly one delivery per recipient');
select is((select attempts from public.doc201_hard_copy_promise_notices where id = pg_temp.vb('r1')), 1, 'M11. ... the first recipient was never retried');
-- failed after three attempts
delete from public.doc201_hard_copy_promise_notices;
select pg_temp.enq(array[pg_temp.vu('p_a2')::uuid], 0, array['email']);
select pg_temp.setv('f1', (pg_temp.nid(pg_temp.vu('p_a2'), 'due', pg_temp.uid(22), 'email'))::text);
select count(*) from public.doc201_promise_notice_claim(500);
select public.doc201_promise_notice_email_result(pg_temp.vb('f1'), pg_temp.tok(pg_temp.vb('f1')), 'retry', 'timeout');
update public.doc201_hard_copy_promise_notices set next_attempt_at = now() where id = pg_temp.vb('f1');
select count(*) from public.doc201_promise_notice_claim(500);
select public.doc201_promise_notice_email_result(pg_temp.vb('f1'), pg_temp.tok(pg_temp.vb('f1')), 'retry', 'timeout');
update public.doc201_hard_copy_promise_notices set next_attempt_at = now() where id = pg_temp.vb('f1');
select count(*) from public.doc201_promise_notice_claim(500);
select is(public.doc201_promise_notice_email_result(pg_temp.vb('f1'), pg_temp.tok(pg_temp.vb('f1')), 'retry', 'timeout') ->> 'status', 'failed', 'M12. the third failed attempt ends in failed');
select ok((select state = 'failed' and attempts = 3 and last_error_code = 'timeout' from public.doc201_hard_copy_promise_notices where id = pg_temp.vb('f1')), 'M13. ... after 3 attempts, with the code');
update public.doc201_hard_copy_promise_notices set next_attempt_at = now() where id = pg_temp.vb('f1');
select is((select count(*) from public.doc201_promise_notice_claim(500)), 0::bigint, 'M14. a failed row is never claimed again');
-- error codes are constants
delete from public.doc201_hard_copy_promise_notices;
select pg_temp.enq(array[pg_temp.vu('p_a2')::uuid], 0, array['email']);
select count(*) from public.doc201_promise_notice_claim(500);
select pg_temp.setv('e1', (pg_temp.nid(pg_temp.vu('p_a2'), 'due', pg_temp.uid(22), 'email'))::text);
select public.doc201_promise_notice_email_result(pg_temp.vb('e1'), pg_temp.tok(pg_temp.vb('e1')), 'retry', 'Resend said: 500 oops!');
select is((select last_error_code from public.doc201_hard_copy_promise_notices where id = pg_temp.vb('e1')), 'send_failed', 'M15. free text is never stored: it becomes send_failed');
select is(public.doc201_promise_notice_email_result(pg_temp.vb('e1'), gen_random_uuid(), 'maybe') ->> 'status', 'invalid', 'M16. an unknown outcome is invalid');
-- wrong channel
select pg_temp.enq(array[pg_temp.vu('p_a2')::uuid], 0, array['in_app']);
select pg_temp.setv('in1', (pg_temp.nid(pg_temp.vu('p_a2'), 'due', pg_temp.uid(22), 'in_app'))::text);
update public.doc201_hard_copy_promise_notices set next_attempt_at = now() where id = pg_temp.vb('e1');
select count(*) from public.doc201_promise_notice_claim(500);
select is(public.doc201_promise_notice_email_result(pg_temp.vb('in1'), pg_temp.tok(pg_temp.vb('in1')), 'sent') ->> 'status', 'wrong_channel', 'M17. the email result refuses an in-app row');
select is(public.doc201_promise_notice_deliver_in_app(pg_temp.vb('e1'), pg_temp.tok(pg_temp.vb('e1')), 'T', 'B', '/x') ->> 'status', 'wrong_channel', 'M18. the in-app delivery refuses an email row');
-- suppress reasons: which are terminal, which come back
select ok(public.doc201_promise_notice_suppress(pg_temp.vb('e1'), pg_temp.tok(pg_temp.vb('e1')), 'email_suppressed'), 'M19. the cron suppresses a throttled email (email_suppressed)');
select ok(not public.doc201_promise_notice_suppress(pg_temp.vb('e1'), pg_temp.tok(pg_temp.vb('e1')), 'email_suppressed'), 'M20. ... only a claimed row can be suppressed');
select is(pg_temp.enq(array[pg_temp.vu('p_a2')::uuid], 0, array['email']) ->> 'reactivated', '0', 'M21. email_suppressed is terminal: enqueue does not bring it back');
select is(pg_temp.ns(pg_temp.vu('p_a2'), 'due', pg_temp.uid(22), 'email'), 'suppressed:email_suppressed', 'M22. ... it stays suppressed');
select ok(public.doc201_promise_notice_suppress(pg_temp.vb('in1'), pg_temp.tok(pg_temp.vb('in1')), 'registry_off'), 'M23. the kind switched off: registry_off');
select is(pg_temp.enq(array[pg_temp.vu('p_a2')::uuid], 0, array['in_app']) ->> 'reactivated', '0', 'M24. ... terminal too: switching it back on does not flood');
select ok(not public.doc201_promise_notice_suppress(pg_temp.vb('in1'), pg_temp.tok(pg_temp.vb('in1')), 'lifecycle') and not public.doc201_promise_notice_suppress(pg_temp.vb('in1'), pg_temp.tok(pg_temp.vb('in1')), 'bogus'),
  'M25. the cron may only use opt_out, registry_off, email_suppressed');
delete from public.doc201_hard_copy_promise_notices;
select pg_temp.enq(array[pg_temp.vu('p_a2')::uuid], 0, array['in_app']);
select count(*) from public.doc201_promise_notice_claim(500);
select pg_temp.setv('oo', (pg_temp.nid(pg_temp.vu('p_a2'), 'due', pg_temp.uid(22), 'in_app'))::text);
select public.doc201_promise_notice_suppress(pg_temp.vb('oo'), pg_temp.tok(pg_temp.vb('oo')), 'opt_out');
select is(pg_temp.ns(pg_temp.vu('p_a2'), 'due', pg_temp.uid(22), 'in_app'), 'suppressed:opt_out', 'M26. an opted-out recipient is suppressed at delivery');
select is(pg_temp.enq(array[pg_temp.vu('p_a2')::uuid], 0, array['in_app']) ->> 'reactivated', '1', 'M27. opting back in before the reminder is obsolete reactivates it (R9-7)');
select is(pg_temp.ns(pg_temp.vu('p_a2'), 'due', pg_temp.uid(22), 'in_app'), 'pending', 'M28. ... back to pending');
select is(public.doc201_promise_notice_enqueue(pg_temp.today(), '[]') ->> 'reactivated', '0', 'M29. enqueue with no rows reactivates nothing');
delete from public.doc201_hard_copy_promise_notices;

-- ---- L. lifecycle ----------------------------------------------------------------------------------------------------------
-- L1 receipt between enqueue and send, then the receipt undone (g1, type B: accounts uid21 + uid40)
select pg_temp.setv('p_l1', (pg_temp.prom(1, 1, typ => 'pgtap_ob_b'))::text);
select pg_temp.enq(array[pg_temp.vu('p_l1')::uuid], 0, array['in_app']);
select is(pg_temp.nn(pg_temp.vu('p_l1'), 'pending'), 2::bigint, 'L1. two pending in-app reminders');
select count(*) from public.doc201_promise_notice_claim(500);
select pg_temp.setv('rc_l1', (pg_temp.rcv(1, 'pgtap_ob_b'))::text);
select pg_temp.setv('nl1', (pg_temp.nid(pg_temp.vu('p_l1'), 'due_soon', pg_temp.uid(21), 'in_app'))::text);
select is(public.doc201_promise_notice_deliver_in_app(pg_temp.vb('nl1'), pg_temp.tok(pg_temp.vb('nl1')), 'T', 'B', '/dashboard/documents') ->> 'status', 'suppressed',
  'L2. a receipt lands between claim and send: the delivery is suppressed');
select is(pg_temp.ns(pg_temp.vu('p_l1'), 'due_soon', pg_temp.uid(21), 'in_app'), 'suppressed:lifecycle', 'L3. ... as lifecycle');
select is(pg_temp.inbox(pg_temp.uid(21)), 1::bigint, 'L4. ... and no inbox row was written (the one inbox row is from the claim test above)');
select is(pg_temp.enq(array[pg_temp.vu('p_l1')::uuid], 0, array['in_app']) ->> 'suppressed_lifecycle', '1', 'L5. the enqueue sweep suppresses the other, still unsent row');
select pg_temp.undo(pg_temp.vb('rc_l1'));
select is(pg_temp.enq(array[pg_temp.vu('p_l1')::uuid], 0, array['in_app']) ->> 'reactivated', '2', 'L6. receipt undone: both come back to pending (R8-4)');
select is(pg_temp.nn(pg_temp.vu('p_l1'), 'pending'), 2::bigint, 'L7. ... pending');
-- L2 reject, then reopen (pending lane, g2 type C)
delete from public.doc201_hard_copy_promise_notices;
select pg_temp.setv('p_l2', (pg_temp.sub(2, 2, 'pgtap_ob_c', 1))::text);
select pg_temp.enq(array[pg_temp.vu('p_l2')::uuid], 0, array['in_app']);
update public.doc201_renewal_submissions set status = 'rejected' where id = pg_temp.sid(2);
select is(pg_temp.enq(array[]::uuid[]) ->> 'suppressed_lifecycle', '1', 'L8. the submission is rejected: its reminder is suppressed');
update public.doc201_renewal_submissions set status = 'pending' where id = pg_temp.sid(2);
select is(pg_temp.enq(array[pg_temp.vu('p_l2')::uuid], 0, array['in_app']) ->> 'reactivated', '1', 'L9. reopened: it is back (same promise id, same date)');
update public.doc201_renewal_submissions set status = 'withdrawn' where id = pg_temp.sid(2);
select is(pg_temp.enq(array[]::uuid[]) ->> 'suppressed_lifecycle', '1', 'L10. withdrawn: suppressed again');
update public.doc201_renewal_submissions set status = 'pending' where id = pg_temp.sid(2);
-- L3 a collected mark fulfils the guard's promise (g4 type B), then the mark is undone
delete from public.doc201_hard_copy_promise_notices;
select pg_temp.setv('p_l3g', (pg_temp.prom(4, 1, typ => 'pgtap_ob_b'))::text);
select pg_temp.enq(array[pg_temp.vu('p_l3g')::uuid], 0, array['in_app']);
select pg_temp.setv('p_l3c', (pg_temp.prom(4, 1, 'collected', 'supervisor', pg_temp.uid(2), typ => 'pgtap_ob_b'))::text);
select is(pg_temp.enq(array[pg_temp.vu('p_l3g')::uuid, pg_temp.vu('p_l3c')::uuid], 0, array['in_app']) ->> 'enqueued', '1', 'L11. collected: the supervisor gets a hand-over notice');
select is(pg_temp.ns(pg_temp.vu('p_l3g'), 'due_soon', pg_temp.uid(24), 'in_app'), 'suppressed:lifecycle', 'L12. ... and the guard''s reminder is suppressed');
select pg_temp.setv('u_l3', (pg_temp.undo(pg_temp.lid(pg_temp.vu('p_l3c'))))::text);
select is(pg_temp.enq(array[pg_temp.vu('p_l3g')::uuid, pg_temp.vu('p_l3c')::uuid], 0, array['in_app']) ->> 'reactivated', '1', 'L13. collected undone: the guard''s reminder comes back');
select is(pg_temp.ns(pg_temp.vu('p_l3c'), 'due_soon', pg_temp.uid(2), 'in_app'), 'suppressed:lifecycle', 'L14. ... and the supervisor''s hand-over notice is suppressed');
-- L4 a newer promise replaces the older one (g5 type B), then is undone
delete from public.doc201_hard_copy_promise_notices;
select pg_temp.setv('p_l4a', (pg_temp.prom(5, 1, typ => 'pgtap_ob_b'))::text);
select pg_temp.enq(array[pg_temp.vu('p_l4a')::uuid], 0, array['in_app']);
select pg_temp.setv('p_l4b', (pg_temp.prom(5, 3, typ => 'pgtap_ob_b'))::text);
select is(pg_temp.enq(array[pg_temp.vu('p_l4a')::uuid], 0, array['in_app']) ->> 'suppressed_lifecycle', '1', 'L15. a newer promise replaces the older: the older reminder is suppressed');
select pg_temp.undo(pg_temp.lid(pg_temp.vu('p_l4b')));
select is(pg_temp.enq(array[pg_temp.vu('p_l4a')::uuid], 0, array['in_app']) ->> 'reactivated', '1', 'L16. the newer one undone: the older promise is active again and its reminder returns');
-- L5 coverage ended at delivery, restored; a linked account removed at delivery (g8 type B overdue; g1 type C)
delete from public.doc201_hard_copy_promise_notices;
select pg_temp.setv('p_l5', (pg_temp.prom(8, -2, ago => 5, typ => 'pgtap_ob_b'))::text);
select pg_temp.enq(array[pg_temp.vu('p_l5')::uuid], 0, array['in_app']);
select count(*) from public.doc201_promise_notice_claim(500);
update public.dar_supervisor_coverage set revoked_at = now() where covering_employee_id = pg_temp.eid(102);
select pg_temp.setv('nc3', (pg_temp.nid(pg_temp.vu('p_l5'), 'overdue', pg_temp.uid(3), 'in_app'))::text);
select pg_temp.setv('nc2', (pg_temp.nid(pg_temp.vu('p_l5'), 'overdue', pg_temp.uid(2), 'in_app'))::text);
select is(public.doc201_promise_notice_deliver_in_app(pg_temp.vb('nc3'), pg_temp.tok(pg_temp.vb('nc3')), 'T', 'B', '/dashboard/x') ->> 'status', 'suppressed',
  'L17. the covering supervisor''s coverage was revoked before the send: suppressed');
select is(pg_temp.ns(pg_temp.vu('p_l5'), 'overdue', pg_temp.uid(3), 'in_app'), 'suppressed:lifecycle', 'L18. ... as lifecycle');
select is(public.doc201_promise_notice_deliver_in_app(pg_temp.vb('nc2'), pg_temp.tok(pg_temp.vb('nc2')), 'T', 'B', '/dashboard/x') ->> 'status', 'sent', 'L19. the assigned supervisor still gets theirs');
update public.dar_supervisor_coverage set revoked_at = null where covering_employee_id = pg_temp.eid(102);
select is(pg_temp.enq(array[pg_temp.vu('p_l5')::uuid], 0, array['in_app']) ->> 'reactivated', '1', 'L20. coverage restored: the covering supervisor''s notice is reactivated');
select pg_temp.setv('p_l6', (pg_temp.prom(1, 1, typ => 'pgtap_ob_c'))::text);
select pg_temp.enq(array[pg_temp.vu('p_l6')::uuid], 0, array['in_app']);
select count(*) from public.doc201_promise_notice_claim(500);
update public.employees set linked_user_ids = '{}' where id = pg_temp.eid(1);
select pg_temp.setv('nal', (pg_temp.nid(pg_temp.vu('p_l6'), 'due_soon', pg_temp.uid(40), 'in_app'))::text);
select is(public.doc201_promise_notice_deliver_in_app(pg_temp.vb('nal'), pg_temp.tok(pg_temp.vb('nal')), 'T', 'B', '/dashboard/documents') ->> 'status', 'suppressed',
  'L21. the guard''s linked account was removed before the send: suppressed');
update public.employees set linked_user_ids = array[pg_temp.uid(40)] where id = pg_temp.eid(1);
-- L6 the kind has passed its day by send time (g9, g10 type B): obsolete and terminal
delete from public.doc201_hard_copy_promise_notices;
select pg_temp.setv('p_l7', (pg_temp.prom(9, 1, typ => 'pgtap_ob_b'))::text);
select pg_temp.enq(array[pg_temp.vu('p_l7')::uuid], 0, array['in_app']);
select count(*) from public.doc201_promise_notice_claim(500);
select pg_temp.setv('nob', (pg_temp.nid(pg_temp.vu('p_l7'), 'due_soon', pg_temp.uid(29), 'in_app'))::text);
select is(public.doc201_promise_notice_deliver_in_app(pg_temp.vb('nob'), pg_temp.tok(pg_temp.vb('nob')), 'T', 'B', '/dashboard/documents', pg_temp.today() + 1) ->> 'reason', 'obsolete',
  'L22. a due_soon reminder sent on the due day itself is obsolete');
select is(pg_temp.enq(array[pg_temp.vu('p_l7')::uuid], 0, array['in_app']) ->> 'reactivated', '0', 'L23. obsolete is terminal: enqueue does not bring it back');
select pg_temp.setv('p_l8', (pg_temp.prom(10, 1, typ => 'pgtap_ob_b'))::text);
select pg_temp.enq(array[pg_temp.vu('p_l8')::uuid], 0, array['in_app']);
select is(pg_temp.enq(array[]::uuid[], 1) ->> 'suppressed_obsolete', '1', 'L24. the sweep a day later marks the unsent day-before reminder obsolete');
-- L7 verify_claim on an email row after a receipt (g11 type B)
delete from public.doc201_hard_copy_promise_notices;
select pg_temp.setv('p_l9', (pg_temp.prom(11, 1, typ => 'pgtap_ob_b'))::text);
select pg_temp.enq(array[pg_temp.vu('p_l9')::uuid], 0, array['email']);
select count(*) from public.doc201_promise_notice_claim(500);
select pg_temp.setv('nv', (pg_temp.nid(pg_temp.vu('p_l9'), 'due_soon', pg_temp.uid(31), 'email'))::text);
select pg_temp.setv('tv', (pg_temp.tok(pg_temp.vb('nv')))::text);
select pg_temp.rcv(11, 'pgtap_ob_b');
select ok(not public.doc201_promise_notice_verify_claim(pg_temp.vb('nv'), pg_temp.vu('tv')), 'L25. a receipt lands before the email is sent: verify_claim says no');
select is(pg_temp.ns(pg_temp.vu('p_l9'), 'due_soon', pg_temp.uid(31), 'email'), 'suppressed:lifecycle', 'L26. ... and the row is suppressed (nothing is sent)');
-- L8 a deleted employee: the delete is not blocked and the reminders are suppressed (g6, g7 type B)
delete from public.doc201_hard_copy_promise_notices;
select pg_temp.setv('p_l10', (pg_temp.prom(6, 1, typ => 'pgtap_ob_b'))::text);
select pg_temp.setv('p_l11', (pg_temp.prom(7, 1, typ => 'pgtap_ob_b'))::text);
select pg_temp.enq(array[pg_temp.vu('p_l10')::uuid, pg_temp.vu('p_l11')::uuid], 0, array['in_app']);
select count(*) from public.doc201_promise_notice_claim(500);
select lives_ok($$ delete from public.employees where id = pg_temp.eid(6) $$, 'L27. deleting an employee with pending reminders (and ledger rows) is not blocked');
select is(pg_temp.enq(array[]::uuid[]) ->> 'suppressed_lifecycle', '1', 'L28. ... its reminder is suppressed on the next sweep');
select pg_temp.setv('nde', (pg_temp.nid(pg_temp.vu('p_l11'), 'due_soon', pg_temp.uid(27), 'in_app'))::text);
select lives_ok($$ delete from public.employees where id = pg_temp.eid(7) $$, 'L29. a second employee deleted');
select is(public.doc201_promise_notice_deliver_in_app(pg_temp.vb('nde'), pg_temp.tok(pg_temp.vb('nde')), 'T', 'B', '/dashboard/documents') ->> 'reason', 'lifecycle',
  'L30. ... a claimed reminder of a deleted employee is suppressed at send time');
select is(pg_temp.inbox(pg_temp.uid(27)), 0::bigint, 'L31. ... with no inbox row');

-- ---- I. the inbox rows and input validation ------------------------------------------------------------------------------
delete from public.doc201_hard_copy_promise_notices;
select pg_temp.enq(array[pg_temp.vu('p_a4')::uuid, pg_temp.vu('p_a1')::uuid], 0, array['in_app']);
select count(*) from public.doc201_promise_notice_claim(500);
select pg_temp.setv('ns2', (pg_temp.nid(pg_temp.vu('p_a4'), 'overdue', pg_temp.uid(2), 'in_app'))::text);
select pg_temp.setv('ng40', (pg_temp.nid(pg_temp.vu('p_a1'), 'due_soon', pg_temp.uid(40), 'in_app'))::text);
select public.doc201_promise_notice_deliver_in_app(pg_temp.vb('ns2'), pg_temp.tok(pg_temp.vb('ns2')), 'Overdue paper', 'G4 owes it', '/dashboard/supervisors-portal/guards/x');
select public.doc201_promise_notice_deliver_in_app(pg_temp.vb('ng40'), pg_temp.tok(pg_temp.vb('ng40')), 'Due tomorrow', 'Bring the original', '/dashboard/documents');
select ok((select kind = 'doc201.hard_copy_overdue' and priority = 'high' and title = 'Overdue paper' and body = 'G4 owes it' and detachment_id = pg_temp.did(1)
                  and payload ->> 'href' = '/dashboard/supervisors-portal/guards/x' and payload ->> 'promise_id' = pg_temp.v('p_a4') and read_at is null
             from public.supervisor_notifications where recipient_user_id = pg_temp.uid(2) and payload ->> 'promise_id' = pg_temp.v('p_a4')),
  'I1. a supervisor notice lands in supervisor_notifications: kind, priority, title, body, detachment, href');
select ok((select kind = 'doc201.hard_copy_due_soon' and related_guard_id = pg_temp.eid(1) and related_detachment_id = pg_temp.did(1)
                  and payload ->> 'title' = 'Due tomorrow' and payload ->> 'href' = '/dashboard/documents' and payload ->> 'promise_id' = pg_temp.v('p_a1')
             from public.notifications where recipient_id = pg_temp.uid(40) and payload ->> 'promise_id' = pg_temp.v('p_a1')),
  'I2. a guard notice lands in notifications (the linked account too): kind, guard, detachment, title / href in the payload');
select is((select notification_id from public.doc201_hard_copy_promise_notices where id = pg_temp.vb('ng40')),
          (select id from public.notifications where recipient_id = pg_temp.uid(40) and payload ->> 'promise_id' = pg_temp.v('p_a1')), 'I3. the outbox row points at the inbox row');
select pg_temp.setv('ns3', (pg_temp.nid(pg_temp.vu('p_a4'), 'overdue', pg_temp.uid(3), 'in_app'))::text);
select is(public.doc201_promise_notice_deliver_in_app(pg_temp.vb('ns3'), pg_temp.tok(pg_temp.vb('ns3')), 'T', 'B', '//evil.example/x') ->> 'status', 'invalid', 'I4. an off-site or protocol-relative href is refused');
select is(public.doc201_promise_notice_deliver_in_app(pg_temp.vb('ns3'), pg_temp.tok(pg_temp.vb('ns3')), repeat('x', 201), 'B', '/ok') ->> 'status', 'invalid', 'I5. ... an over-long title is refused');
select is(public.doc201_promise_notice_deliver_in_app(pg_temp.vb('ns3'), pg_temp.tok(pg_temp.vb('ns3')), '  ', 'B', '/ok') ->> 'status', 'invalid', 'I6. ... a blank title is refused');
select ok(pg_temp.ns(pg_temp.vu('p_a4'), 'overdue', pg_temp.uid(3), 'in_app') = 'sending' and pg_temp.inbox(pg_temp.uid(3)) = 0, 'I7. ... a refused delivery changes nothing');
select is(public.doc201_promise_notice_deliver_in_app(999999, gen_random_uuid(), 'T', 'B', '/ok') ->> 'status', 'not_found', 'I8. an unknown outbox row: not_found');
select ok((select employee_id = pg_temp.eid(4) and guard_name is not null and doc_label = 'pgTAP OB A' and overdue_days = 2 and recipient_name = 'OB Cov' and recipient_email = 'pgtap-ob-3@pgtap.invalid'
                  and promiser_role = 'guard' and detachment_name = 'pgTAP OB D1'
             from public.doc201_promise_notice_context(array[pg_temp.vb('ns3')]::bigint[])),
  'I9. the context RPC gives the cron the guard, document, overdue days and recipient to word the notice');

-- ---- G. delivery state for HR ---------------------------------------------------------------------------------------------
delete from public.doc201_hard_copy_promise_notices;
select pg_temp.enq(array[pg_temp.vu('p_a1')]);
select set_config('ob.u_hr', pg_temp.uid(1)::text, false), set_config('ob.u_acct', pg_temp.uid(5)::text, false), set_config('ob.u_super', pg_temp.uid(6)::text, false),
       set_config('ob.u_mat', pg_temp.uid(7)::text, false), set_config('ob.u_sup', pg_temp.uid(2)::text, false), set_config('ob.u_guard', pg_temp.uid(21)::text, false),
       set_config('ob.p_a1', pg_temp.v('p_a1'), false);
select set_config('ob.n_rows', (select count(*) from public.doc201_hard_copy_promise_notices where promise_id = pg_temp.vu('p_a1'))::text, false);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', current_setting('ob.u_hr'), 'role', 'authenticated')::text, true);
select is((select count(*) from public.doc201_promise_delivery_state(array[current_setting('ob.p_a1')::uuid])), current_setting('ob.n_rows')::bigint, 'G1. HR (admin tier, Human Resources section): every delivery row');
select is((select string_agg(distinct state, ',') from public.doc201_promise_delivery_state(array[current_setting('ob.p_a1')::uuid])), 'pending', 'G2. ... with its state');
select is((select array_agg(a.attname::text order by a.attnum) from pg_proc p, unnest(p.proargnames) with ordinality n(attname, attnum), lateral (select n.attname, n.attnum) a
             where p.oid = 'public.doc201_promise_delivery_state(uuid[])'::regprocedure and p.proargmodes[a.attnum] = 't'),
          array['promise_id', 'channel', 'kind', 'state', 'sent_at', 'attempts'], 'G3. ... only promise_id, channel, kind, state, sent_at, attempts: no recipient, token or error code');
select is((select count(*) from public.doc201_promise_delivery_state(array[gen_random_uuid()])), 0::bigint, 'G4. an unknown promise: nothing');
select set_config('request.jwt.claims', json_build_object('sub', current_setting('ob.u_super'), 'role', 'authenticated')::text, true);
select is((select count(*) from public.doc201_promise_delivery_state(array[current_setting('ob.p_a1')::uuid])), current_setting('ob.n_rows')::bigint, 'G5. a super admin (no classification needed) sees it');
select set_config('request.jwt.claims', json_build_object('sub', current_setting('ob.u_mat'), 'role', 'authenticated')::text, true);
select is((select count(*) from public.doc201_promise_delivery_state(array[current_setting('ob.p_a1')::uuid])), current_setting('ob.n_rows')::bigint, 'G6. an admin restricted from Deployment but not from Human Resources still sees it');
select set_config('request.jwt.claims', json_build_object('sub', current_setting('ob.u_acct'), 'role', 'authenticated')::text, true);
select is((select count(*) from public.doc201_promise_delivery_state(array[current_setting('ob.p_a1')::uuid])), 0::bigint, 'G7. an admin restricted from both 201 sections gets nothing');
select set_config('request.jwt.claims', json_build_object('sub', current_setting('ob.u_sup'), 'role', 'authenticated')::text, true);
select is((select count(*) from public.doc201_promise_delivery_state(array[current_setting('ob.p_a1')::uuid])), 0::bigint, 'G8. a supervisor gets nothing');
select set_config('request.jwt.claims', json_build_object('sub', current_setting('ob.u_guard'), 'role', 'authenticated')::text, true);
select is((select count(*) from public.doc201_promise_delivery_state(array[current_setting('ob.p_a1')::uuid])), 0::bigint, 'G9. the guard it is about gets nothing');
reset role;
set local role anon;
select throws_ok($$ select * from public.doc201_promise_delivery_state(array[gen_random_uuid()]) $$, '42501', null, 'G10. anon cannot call it');
reset role;
-- an admin whose profile is inactive loses it
update public.profiles set status = 'inactive' where id = pg_temp.uid(1);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', current_setting('ob.u_hr'), 'role', 'authenticated')::text, true);
select is((select count(*) from public.doc201_promise_delivery_state(array[current_setting('ob.p_a1')::uuid])), 0::bigint, 'G11. a deactivated HR profile gets nothing');
reset role;
update public.profiles set status = 'active' where id = pg_temp.uid(1);

-- ---- D. session roles cannot touch the outbox or the RPCs ------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', current_setting('ob.u_hr'), 'role', 'authenticated')::text, true);
select throws_ok($$ select count(*) from public.doc201_hard_copy_promise_notices $$, '42501', null, 'D1. even HR cannot read the outbox table');
select throws_ok($$ insert into public.doc201_hard_copy_promise_notices (promise_id, employee_id, kind, recipient_user_id, recipient_role, channel)
    values (gen_random_uuid(), gen_random_uuid(), 'due', gen_random_uuid(), 'guard', 'in_app') $$, '42501', null, 'D2. ... nor insert');
select throws_ok($$ update public.doc201_hard_copy_promise_notices set state = 'sent' $$, '42501', null, 'D3. ... nor update');
select throws_ok($$ delete from public.doc201_hard_copy_promise_notices $$, '42501', null, 'D4. ... nor delete');
select throws_ok($$ select * from public.doc201_promise_notice_candidates(current_date) $$, '42501', null, 'D5. ... nor list the candidates');
select throws_ok($$ select public.doc201_promise_notice_enqueue(current_date, '[]') $$, '42501', null, 'D6. ... nor enqueue');
select throws_ok($$ select * from public.doc201_promise_notice_claim(5) $$, '42501', null, 'D7. ... nor claim');
select throws_ok($$ select public.doc201_promise_notice_deliver_in_app(1, gen_random_uuid(), 't', 'b', '/x') $$, '42501', null, 'D8. ... nor deliver');
select throws_ok($$ select public.doc201_promise_notice_suppress(1, gen_random_uuid(), 'opt_out') $$, '42501', null, 'D9. ... nor suppress');
select throws_ok($$ select public.doc201_promise_notice_email_result(1, gen_random_uuid(), 'sent') $$, '42501', null, 'D10. ... nor record an email result');
select throws_ok($$ select public.doc201_promise_notice_verify_claim(1, gen_random_uuid()) $$, '42501', null, 'D11. ... nor verify a claim');
select throws_ok($$ select * from public.doc201_promise_notice_context(array[1]::bigint[]) $$, '42501', null, 'D12. ... nor read the notice context');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.doc201_hard_copy_promise_notices $$, '42501', null, 'D13. anon cannot read the outbox table');
select throws_ok($$ select * from public.doc201_promise_notice_claim(5) $$, '42501', null, 'D14. anon cannot claim');
reset role;

-- ---- H. HR-only document types (20270306102000): no supervisor is told, or named --------------------------------------------------------
-- Catches: the guard's name and an HR-only paper's label mailed to a supervisor; an existing type losing its supervisor escalation.
reset role;
insert into public.document_types (id, key, label, requires_expiry) values ('d0c22705-0000-4000-8000-00000000a0f1', 'pgtap_ob_hr', 'pgTAP OB HR', true);
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
values (pg_temp.eid(200), 'guard', 'on_duty', pg_temp.did(1), 'pgtap', 'ob-hr', pg_temp.uid(8));
select pg_temp.mk(200, t, '2030-01-01') from unnest(array['pgtap_ob_a', 'pgtap_ob_c', 'pgtap_ob_hr']) t;
select pg_temp.setv('hr', pg_temp.prom(200, -1, ago => 3, typ => 'pgtap_ob_hr')::text);
select pg_temp.setv('open', pg_temp.prom(200, -1, ago => 3, typ => 'pgtap_ob_a')::text);
create function pg_temp.told(k text, r text) returns boolean language sql as
  $$ select exists (select 1 from public.doc201_promise_notice_base(pg_temp.today()) b where b.promise_id = pg_temp.vu(k) and b.recipient_role = r) $$;
select ok(not pg_temp.told('hr', 'supervisor'), 'H1. an overdue HR-only paper reaches no supervisor');
select ok(pg_temp.told('open', 'supervisor'), 'H2. an existing type still escalates to the supervisors');
select ok(pg_temp.told('hr', 'guard'), 'H3. the guard is still reminded of the HR-only paper');
create function pg_temp.collect(k text) returns text language sql as
  $$ select concat_ws(':', x ->> 'status', x ->> 'reason') from (
       select public.doc201_record_hard_copy_promise(pg_temp.eid(200), k, 'collected', pg_temp.today() + 1, 'supervisor', null, pg_temp.uid(2),
                r.generation, null, pg_temp.uid(1), pg_temp.today()) as x
         from public.employee_document_records r join public.document_types dt on dt.id = r.document_type_id
        where r.employee_id = pg_temp.eid(200) and dt.key = k) y $$;
select is(pg_temp.collect('pgtap_ob_hr'), 'forbidden_promiser:hr_only_type', 'H4. a supervisor cannot be named for an HR-only paper');
select is(pg_temp.collect('pgtap_ob_c'), 'ok', 'H5. the same supervisor can for an existing type');
select * from finish();
rollback;
