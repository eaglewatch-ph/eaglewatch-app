-- Proof for migration 20261203100000 (the licence-notice outbox: tables, recipients, lifecycle functions, registry rows, and the
-- doc201_licence_due_rows body swap that fills last_notice_at). Run by `supabase test db`; everything rolls back, synthetic fixtures only
-- (.invalid addresses, fixed UUIDs). The stack may hold seed rows, so the file first switches every other licence and profile off and then
-- asserts on the fixture only.
--
--   G  grants, search_path, timeouts      R  registry rows               E  eligibility
--   D  day-0 routing                      C  cadence (timeline), pool line-up, date cadence, stale worker, transfer, volume
--   L  claim / lease                      A  deliver_in_app             M  email (verify_claim / email_result)
--   N  manual (Notify now)                B  batch_outcome              X  self-oversight, same-pool change, delivery day
--   U  doc201_licence_due_rows.last_notice_at
-- Time travel: enqueue / deliver take p_today (= the PHT date of the database clock + n days). Each scenario that moves the clock runs
-- inside its own SAVEPOINT ... ROLLBACK TO because max(batch_day) persists across assertions in one transaction.
begin;
create extension if not exists pgtap with schema extensions;
select plan(232);

create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('d0c24100-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.did(n int) returns uuid language sql immutable as $$ select ('d0c24100-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.uid(n int) returns uuid language sql immutable as $$ select ('d0c24100-0000-4000-b000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.t0() returns date language sql stable as $$ select (now() at time zone 'Asia/Manila')::date $$;

-- labels: users sA1 sA2 cov out hrA hrM su nh g1 g1b g11 x13 new14 sV ; employees Gnn ; detachments A B D V
create temp table lbl (id uuid primary key, l text not null);
create function pg_temp.lb(p uuid) returns text language sql stable as $$ select coalesce((select l from lbl where id = p), '?') $$;

insert into auth.users (id, email, aud, role)
select pg_temp.uid(n), 'pgtap-nt-u' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 16) n;
update public.profiles set roles = array['guard'], status = 'active', full_name = 'NT User' where id in (select pg_temp.uid(n) from generate_series(1, 16) n);
update public.profiles set roles = array['admin'], admin_classifications = array['hr'] where id = pg_temp.uid(5);
update public.profiles set manager_classifications = array['hr'] where id = pg_temp.uid(6);
update public.profiles set roles = array['admin', 'super_admin'] where id = pg_temp.uid(7);
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'] where id = pg_temp.uid(8);
update public.profiles set status = 'inactive' where id = pg_temp.uid(10);
-- every other account (seed data) is switched off so the HR audience is exactly the fixture
update public.profiles set status = 'inactive' where id not in (select pg_temp.uid(n) from generate_series(1, 16) n) and status = 'active';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'deployment', 'all');

insert into lbl select pg_temp.uid(n), v from (values (1, 'sA1'), (2, 'sA2'), (3, 'cov'), (4, 'out'), (5, 'hrA'), (6, 'hrM'), (7, 'su'), (8, 'nh'),
  (9, 'g1'), (10, 'g1b'), (11, 'g11'), (12, 'x13'), (13, 'new14'), (14, 'sV')) t(n, v);
insert into lbl select pg_temp.did(n), v from (values (1, 'A'), (2, 'B'), (3, 'D'), (4, 'V')) t(n, v);
insert into lbl select pg_temp.eid(n), 'G' || lpad(n::text, 2, '0') from generate_series(1, 12) n;

insert into public.clients (id, name) values ('d0c24100-0000-4000-8000-0000000000d1', 'pgTAP NT Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
select pg_temp.did(n), 'pgTAP NT D' || n, 'NCR', 'Pgtap City', 'd0c24100-0000-4000-8000-0000000000d1', '2025-01-01' from generate_series(1, 4) n;

-- every other licence off (seed data), then the fixture guards: 1 expired 10d (A, accounts g1 + inactive g1b)  2 expires today (A)
-- 3 expires in 30d (A)  4 in 31d (A)  5 expired (B, no supervisor)  6 expired + marker (A)  7 expired + markerless pending submission (A)
-- 8 resigned + expired (A)  9 expired, no detachment.   Supervisors: 101 (A, accounts sA1 + sA2)  102 (coverage-only on B)  103 (resigned, A)
update public.employees set license_expiry_date = null where license_expiry_date is not null;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, user_id, linked_user_ids)
select pg_temp.eid(v.n), 'guard', v.st, case when v.d = 0 then null else pg_temp.did(v.d) end, 'pgtapnt', 'G' || lpad(v.n::text, 3, '0'), 'NT-' || lpad(v.n::text, 4, '0'),
       case when v.u = 0 then null else pg_temp.uid(v.u) end, case when v.l = 0 then '{}'::uuid[] else array[pg_temp.uid(v.l)] end
  from (values (1, 'on_duty', 1, 9, 10), (2, 'on_duty', 1, 0, 0), (3, 'on_duty', 1, 0, 0), (4, 'on_duty', 1, 0, 0), (5, 'on_duty', 2, 0, 0),
               (6, 'on_duty', 1, 0, 0), (7, 'on_duty', 1, 0, 0), (8, 'resigned', 1, 0, 0), (9, 'on_duty', 0, 0, 0),
               (101, 'on_duty', 1, 1, 2), (102, 'on_duty', 2, 3, 0), (103, 'resigned', 1, 4, 0)) v(n, st, d, u, l);
update public.employees set linked_user_ids = array[pg_temp.uid(2)] where id = pg_temp.eid(101);
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.did(1), pg_temp.eid(101)), (pg_temp.did(1), pg_temp.eid(103));
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until)
values (pg_temp.did(2), pg_temp.eid(102), pg_temp.t0() - 5, pg_temp.t0() + 5);

create function pg_temp.tl() returns uuid language sql stable as $$ select id from public.document_types where key = 'security_license' $$;
create function pg_temp.review(n int, marker boolean default false) returns void language plpgsql as $$
begin   -- the guard's renewal goes into review: a pending security_license submission (+ the record marker)
  insert into public.doc201_renewal_submissions (employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by)
  values (pg_temp.eid(n), pg_temp.tl(), 'pending', '2031-01-01', 'pgtap-nt/e' || n || '-' || gen_random_uuid(), pg_temp.uid(5));
  if marker then
    insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(n), pg_temp.tl(), '2020-01-01')
      on conflict do nothing;
    update public.employee_document_records r set pending_renewal_id = (select s.id from public.doc201_renewal_submissions s where s.employee_id = pg_temp.eid(n) and s.status = 'pending')
     where r.employee_id = pg_temp.eid(n) and r.document_type_id = pg_temp.tl();
  end if;
end $$;
select pg_temp.review(6, true);
select pg_temp.review(7, false);

update public.employees e set license_expiry_date = v.d
  from (values (1, pg_temp.t0() - 10), (2, pg_temp.t0()), (3, pg_temp.t0() + 30), (4, pg_temp.t0() + 31), (5, pg_temp.t0() - 5), (6, pg_temp.t0() - 3),
               (7, pg_temp.t0() - 4), (8, pg_temp.t0() - 20), (9, pg_temp.t0() - 15)) v(n, d)
 where e.id = pg_temp.eid(v.n);

-- channel documents ---------------------------------------------------------------------------------------------------------------------
create function pg_temp.ch(p_roles text[], p_stages text[], p_ch text[]) returns jsonb language sql immutable as
  $$ select jsonb_object_agg(r, (select jsonb_object_agg(s, case when r = any (p_roles) and s = any (p_stages) then to_jsonb(p_ch) else '[]'::jsonb end)
                                   from unnest(array['expiring', 'expired']) s))
       from unnest(array['guard', 'supervisor', 'hr']) r $$;
create function pg_temp.all_ch() returns jsonb language sql immutable as
  $$ select pg_temp.ch(array['guard', 'supervisor', 'hr'], array['expiring', 'expired'], array['in_app', 'email']) $$;

-- one enqueue at t0 + day; remembers the highest outbox id before the call so "the rows of THIS call" can be read back
create function pg_temp.enq(p_day int, p_ch jsonb default null) returns jsonb language plpgsql as $$
begin
  perform set_config('pgtap.after', coalesce((select max(id) from public.doc201_licence_notice_outbox), 0)::text, true);
  return public.doc201_licence_notice_enqueue(pg_temp.t0() + p_day, coalesce(p_ch, pg_temp.all_ch()));
end $$;

-- a text picture of outbox rows: role:stage:channel:recipient[@detachment] [L = line-up] [members; -reason = dropped]  (rows after p_after)
create function pg_temp.snap(p_stage text, p_role text, p_channel text, p_after bigint) returns text language sql stable as $$
  select coalesce(string_agg(d, ' | ' order by d), '') from (
    select o.recipient_role || ':' || o.stage || ':' || o.channel || ':' || case when o.recipient_user_id is null then '*' else pg_temp.lb(o.recipient_user_id) end || case when o.detachment_id is null then '' else '@' || pg_temp.lb(o.detachment_id) end ||
           case when o.lineup then ' L' else '' end || ' [' ||
           coalesce((select string_agg(pg_temp.lb(m.employee_id) || coalesce('-' || m.dropped_reason, ''), ',' order by pg_temp.lb(m.employee_id))
                       from public.doc201_licence_notice_members m where m.outbox_id = o.id), '') || ']' as d
      from public.doc201_licence_notice_outbox o
     where o.id > p_after and (p_stage is null or o.stage = p_stage) and (p_role is null or o.recipient_role = p_role) and (p_channel is null or o.channel = p_channel)
  ) s $$;
create function pg_temp.sn(p_stage text default null, p_role text default null, p_channel text default null) returns text language sql stable as
  $$ select pg_temp.snap(p_stage, p_role, p_channel, current_setting('pgtap.after')::bigint) $$;
create function pg_temp.cnt(p_stage text default null, p_role text default null, p_channel text default null) returns bigint language sql stable as $$
  select count(*) from public.doc201_licence_notice_outbox o where o.id > current_setting('pgtap.after')::bigint
     and (p_stage is null or o.stage = p_stage) and (p_role is null or o.recipient_role = p_role) and (p_channel is null or o.channel = p_channel) $$;

-- claim + deliver every due row (or p_batch's) as the TS runner would; p_channel limits what is delivered (the rest go back to pending)
create function pg_temp.deliver_all(p_day int, p_batch text default null, p_channel text default null) returns int language plpgsql as $$
declare r record; v_members uuid[]; n int := 0; v jsonb; v_to text; d date := pg_temp.t0() + p_day;
begin
  for r in select * from public.doc201_licence_notice_claim(500, p_batch) loop
    if p_channel is not null and r.channel <> p_channel then
      update public.doc201_licence_notice_outbox set state = 'pending', claim_token = null, claimed_at = null, attempts = attempts - 1 where id = r.id;
      continue;
    end if;
    select coalesce(array_agg(vm.employee_id), '{}') into v_members from public.doc201_licence_notice_valid_members(r.id, d) vm where vm.valid;
    if r.channel = 'in_app' then
      perform public.doc201_licence_notice_deliver_in_app(r.id, r.claim_token, 'Title ' || r.id, 'Body', '/dashboard/documents', v_members, d);
    else
      select email into v_to from public.profiles where id = r.recipient_user_id;
      v := public.doc201_licence_notice_verify_claim(r.id, r.claim_token, v_members,
             jsonb_build_object('to', v_to, 'from', 'noreply@pgtap.invalid', 'subject', 'S', 'html', '<p>x</p>'), d);
      if v ->> 'status' = 'ok' then perform public.doc201_licence_notice_email_result(r.id, r.claim_token, 'sent', null, d); end if;
    end if;
    n := n + 1;
  end loop;
  return n;
end $$;
create function pg_temp.step(p_day int) returns void language plpgsql as $$ begin perform pg_temp.enq(p_day); perform pg_temp.deliver_all(p_day); end $$;

-- a manual (Notify now) enqueue; the batch key is remembered
create function pg_temp.man(p_actor uuid, p_ids uuid[], p_day int default 0, p_ch jsonb default null) returns jsonb language plpgsql as $$
declare v_key text := 'manual:' || gen_random_uuid();
begin
  perform set_config('pgtap.batch', v_key, true);
  perform set_config('pgtap.after', coalesce((select max(id) from public.doc201_licence_notice_outbox), 0)::text, true);
  return public.doc201_licence_notice_enqueue(pg_temp.t0() + p_day, coalesce(p_ch, pg_temp.all_ch()), p_actor, p_ids, v_key);
end $$;
create function pg_temp.res(p_result jsonb, p_guard int) returns text language sql immutable as
  $$ select r ->> 'status' from jsonb_array_elements(p_result -> 'results') r where r ->> 'employee_id' = pg_temp.eid(p_guard)::text $$;
create function pg_temp.outcome(p_guard int) returns text language sql stable as
  $$ select o.status || ':' || o.guard_delivered || ':' || o.oversight_delivered
       from public.doc201_licence_notice_batch_outcome(current_setting('pgtap.batch')) o where o.employee_id = pg_temp.eid(p_guard) $$;
create function pg_temp.fx() returns uuid[] language sql stable as $$ select array_agg(pg_temp.eid(n)) from generate_series(1, 9) n $$;
create function pg_temp.redate(p_n int, p_days int) returns void language sql as $$ update public.employees set license_expiry_date = pg_temp.t0() + p_days where id = pg_temp.eid(p_n) $$;
create function pg_temp.row_of(p_stage text, p_role text, p_channel text, p_user int default null, p_det int default null) returns bigint language sql stable as $$
  select o.id from public.doc201_licence_notice_outbox o where o.stage = p_stage and o.recipient_role = p_role and o.channel = p_channel and o.id > current_setting('pgtap.after')::bigint
     and (p_user is null or o.recipient_user_id = pg_temp.uid(p_user)) and (p_det is null or o.detachment_id = pg_temp.did(p_det)) order by o.id limit 1 $$;
create function pg_temp.claim_one(p_id bigint) returns uuid language plpgsql as $$
declare v_tok uuid;
begin
  update public.doc201_licence_notice_outbox set state = 'sending', claimed_at = now(), claim_token = gen_random_uuid(), attempts = attempts + 1 where id = p_id returning claim_token into v_tok;
  return v_tok;
end $$;
create function pg_temp.pl(p_to text, p_from text default 'a@pgtap.invalid') returns jsonb language sql immutable as
  $$ select jsonb_build_object('to', p_to, 'from', p_from, 'subject', 'S', 'html', '<p>h</p>') $$;

-- ---- G. grants, search_path, timeouts -------------------------------------------------------------------------------------------------------
select is((select count(*) from unnest(array['doc201_licence_notice_outbox', 'doc201_licence_notice_members']) t
            where has_table_privilege('anon', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')), 0::bigint, 'G1. anon has no privilege on either table');
select is((select count(*) from unnest(array['doc201_licence_notice_outbox', 'doc201_licence_notice_members']) t
            where has_table_privilege('authenticated', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')), 0::bigint, 'G2. authenticated has no privilege on either table');
select is((select count(*) from unnest(array['doc201_licence_notice_outbox', 'doc201_licence_notice_members']) t
            where not has_table_privilege('service_role', 'public.' || t, 'SELECT') or not has_table_privilege('service_role', 'public.' || t, 'INSERT')
               or not has_table_privilege('service_role', 'public.' || t, 'UPDATE') or not has_table_privilege('service_role', 'public.' || t, 'DELETE')
               or has_table_privilege('service_role', 'public.' || t, 'TRUNCATE')), 0::bigint, 'G3. service_role has exactly SELECT/INSERT/UPDATE/DELETE');
select is((select count(*) from pg_class c where c.oid in ('public.doc201_licence_notice_outbox'::regclass, 'public.doc201_licence_notice_members'::regclass) and not c.relrowsecurity),
          0::bigint, 'G4. RLS is on for both tables');
select is((select count(*) from pg_policy where polrelid in ('public.doc201_licence_notice_outbox'::regclass, 'public.doc201_licence_notice_members'::regclass)), 0::bigint, 'G5. no policy on either table');

create temp table fns (sig text primary key, definer boolean not null);
insert into fns values
  ('public.doc201_licence_notice_batch_outcome(text)', false),
  ('public.doc201_licence_notice_eligible(date,uuid[])', false),
  ('public.doc201_licence_supervisor_users(uuid)', false),
  ('public.doc201_licence_hr_users()', false),
  ('public.doc201_licence_guard_users(uuid)', false),
  ('public.doc201_licence_notice_valid_members(bigint,date)', false),
  ('public.doc201_licence_notice_enqueue(date,jsonb,uuid,uuid[],text)', true),
  ('public.doc201_licence_notice_claim(integer,text)', true),
  ('public.doc201_licence_notice_context(bigint[],date)', true),
  ('public.doc201_licence_notice_deliver_in_app(bigint,uuid,text,text,text,uuid[],date)', true),
  ('public.doc201_licence_notice_verify_claim(bigint,uuid,uuid[],jsonb,date)', true),
  ('public.doc201_licence_notice_email_result(bigint,uuid,text,text,date)', true),
  ('public.doc201_licence_notice_suppress(bigint,uuid,text)', true),
  ('public.doc201_licence_notice_release(bigint[],uuid[])', true);
select is((select count(*) from fns f where to_regprocedure(f.sig) is null), 0::bigint, 'G6. every notice function exists with the planned signature');
select is((select count(*) from fns f where has_function_privilege('anon', f.sig, 'EXECUTE')), 0::bigint, 'G7. anon cannot execute any notice function');
select is((select count(*) from fns f where has_function_privilege('authenticated', f.sig, 'EXECUTE')), 0::bigint, 'G8. authenticated cannot execute any notice function');
select is((select count(*) from fns f where not has_function_privilege('service_role', f.sig, 'EXECUTE')), 0::bigint, 'G9. service_role can execute every notice function');
select is((select count(*) from fns f, pg_proc p, aclexplode(p.proacl) a where p.oid = to_regprocedure(f.sig) and a.grantee = 0), 0::bigint, 'G10. no PUBLIC grant on any notice function');
select is((select count(*) from fns f join pg_proc p on p.oid = to_regprocedure(f.sig) where p.prosecdef <> f.definer), 0::bigint, 'G11. RPCs are SECURITY DEFINER, helpers INVOKER');
select is((select count(*) from fns f join pg_proc p on p.oid = to_regprocedure(f.sig) where not coalesce(p.proconfig, '{}') @> array['search_path=public']), 0::bigint, 'G12. every function pins search_path = public');
select is((select count(*) from fns f join pg_proc p on p.oid = to_regprocedure(f.sig)
            where f.definer and f.sig not like '%_context%' and not (exists (select 1 from unnest(p.proconfig) c where c like 'lock_timeout=%'))), 0::bigint,
          'G13. the writing RPCs carry a lock_timeout');
select is((select count(*) from pg_proc p where p.oid = 'public.doc201_licence_notice_enqueue(date,jsonb,uuid,uuid[],text)'::regprocedure and p.proconfig @> array['statement_timeout=120s']), 1::bigint, 'G14. enqueue carries statement_timeout = 120s');
select ok(not has_function_privilege('authenticated', 'public.doc201_licence_due_rows(date,date,date,boolean,boolean,uuid[],boolean,text,text,integer,integer)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_licence_due_rows(date,date,date,boolean,boolean,uuid[],boolean,text,text,integer,integer)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_licence_due_rows(date,date,date,boolean,boolean,uuid[],boolean,text,text,integer,integer)', 'EXECUTE')
          and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.doc201_licence_due_rows(date,date,date,boolean,boolean,uuid[],boolean,text,text,integer,integer)'::regprocedure and a.grantee = 0),
          'G15. doc201_licence_due_rows grants are unchanged (service_role only)');
select ok((select p.prosecdef and p.proconfig @> array['search_path=public'] from pg_proc p where p.oid = 'public.doc201_licence_due_rows(date,date,date,boolean,boolean,uuid[],boolean,text,text,integer,integer)'::regprocedure),
          'G16. ... and it is still SECURITY DEFINER with search_path = public');

-- ---- R. registry --------------------------------------------------------------------------------------------------------------------------------
select is((select count(*) from public.notification_registry
            where (source, key) in (('personal', 'doc201.licence_expiring'), ('personal', 'doc201.licence_expired'), ('supervisor', 'doc201.licence_expiring'),
                  ('supervisor', 'doc201.licence_expired'), ('admin', 'doc201.licence_expiring_no_supervisor'), ('admin', 'doc201.licence_expired_no_supervisor'))
              and mandatory and not route_via_registry and enabled and channels @> array['in_app', 'email'] and cardinality(channels) = 2 and action_required and topic = 'Deployment'),
          6::bigint, 'R1. the six registry rows exist: mandatory, enabled, not routed via the registry, channels {in_app,email}');
select is((select string_agg(source || ':' || key || ':' || severity, ',' order by source, key) from public.notification_registry where key like 'doc201.licence_%'),
          'admin:doc201.licence_expired_no_supervisor:high,admin:doc201.licence_expired_on_duty_no_supervisor:high,admin:doc201.licence_expiring_no_supervisor:medium,personal:doc201.licence_expired:high,personal:doc201.licence_expiring:medium,supervisor:doc201.licence_expired:high,supervisor:doc201.licence_expired_on_duty:high,supervisor:doc201.licence_expiring:medium',
          'R2. severities: expired high, expiring medium');
select is((select audience from public.notification_registry where source = 'admin' and key = 'doc201.licence_expired_no_supervisor'),
          '[{"t":"class_admin","c":"hr"},{"t":"class_manager","c":"hr"},{"t":"owner"}]'::jsonb, 'R3. the HR audience is the registry HR audience');

-- ---- E. eligibility ---------------------------------------------------------------------------------------------------------------------------
select is((select string_agg(pg_temp.lb(employee_id) || ':' || stage, ',' order by pg_temp.lb(employee_id)) from public.doc201_licence_notice_eligible(pg_temp.t0())),
          'G01:expired,G02:expiring,G03:expiring,G05:expired,G09:expired',
          'E1. eligible = G1 expired, G2 + G3 expiring, G5 + G9 expired; G4 (31 days), G6 (marker), G7 (pending submission), G8 (resigned) are out');
select is((select string_agg(pg_temp.lb(employee_id), ',') from public.doc201_licence_notice_eligible(pg_temp.t0(), array[pg_temp.eid(2), pg_temp.eid(4)])), 'G02', 'E2. p_employee_ids narrows the set');
select is((select string_agg(pg_temp.lb(employee_id) || ':' || stage, ',' order by pg_temp.lb(employee_id)) from public.doc201_licence_notice_eligible(pg_temp.t0() + 1)),
          'G01:expired,G02:expired,G03:expiring,G04:expiring,G05:expired,G09:expired', 'E3. a day later G2 is expired and G4 enters the 30-day window (expires today = still expiring)');

-- ---- D. day-0 routing -----------------------------------------------------------------------------------------------------------------------------
savepoint d0;
select is((pg_temp.enq(0) ->> 'rows')::int, 14, 'D1. day-0 enqueue creates 14 rows (2 guard, 4 supervisor expired, 4 supervisor expiring, 1 HR in-app + 3 HR email)');
select is(pg_temp.sn('expired', 'guard'), 'guard:expired:email:g1 [G01] | guard:expired:in_app:g1 [G01]', 'D2. guard rows only for the guard''s ACTIVE account (g1, not the inactive g1b)');
select is(pg_temp.sn('expired', 'supervisor', 'in_app'), 'supervisor:expired:in_app:sA1@A L [G01] | supervisor:expired:in_app:sA2@A L [G01]',
          'D3. A: one in-app row per supervisor account, a line-up; the coverage-only (cov) and the permanently-out (out) supervisor get nothing');
select is(pg_temp.sn('expired', 'supervisor', 'email'), 'supervisor:expired:email:sA1@A L [G01] | supervisor:expired:email:sA2@A L [G01]', 'D4. ... and one email row per account');
select is(pg_temp.sn('expiring', 'supervisor', 'in_app'), 'supervisor:expiring:in_app:sA1@A [G02,G03] | supervisor:expiring:in_app:sA2@A [G02,G03]', 'D5. the expiring guards of A are one separate row per account (G2 + G3)');
select is(pg_temp.sn(null, 'hr', 'in_app'), 'hr:expired:in_app:* L [G05,G09]', 'D6. G5 (B has no permanent supervisor) and G9 (no detachment) go to ONE HR in-app broadcast row');
select is(pg_temp.sn(null, 'hr', 'email'), 'hr:expired:email:hrA L [G05,G09] | hr:expired:email:hrM L [G05,G09] | hr:expired:email:su L [G05,G09]',
          'D7. ... and one email row per HR recipient (HR admin, HR manager, super admin); the non-HR admin gets none');
select is((select count(*) from public.doc201_licence_notice_outbox o where o.id > current_setting('pgtap.after')::bigint
            and (o.recipient_user_id in (pg_temp.uid(3), pg_temp.uid(4), pg_temp.uid(8)))), 0::bigint, 'D8. nothing for the coverage-only, the permanently-out supervisor or the non-HR admin');
select is((select count(*) from public.doc201_licence_notice_outbox o where o.id > current_setting('pgtap.after')::bigint and o.batch_key !~ '^cron:\d{4}-\d{2}-\d{2}:[0-9a-f-]{36}$'), 0::bigint, 'D9. cron batch keys carry the day and a uuid');
select is((select count(*) from public.doc201_licence_notice_outbox o where o.id > current_setting('pgtap.after')::bigint and o.batch_day <> pg_temp.t0()), 0::bigint, 'D10. batch_day = the enqueue day');
select is((select count(*) from public.doc201_licence_notice_members m join public.doc201_licence_notice_outbox o on o.id = m.outbox_id
            where o.id > current_setting('pgtap.after')::bigint and m.audience = (case when o.recipient_role = 'guard' then 'guard' else 'oversight' end)), (select count(*) from public.doc201_licence_notice_members m where m.outbox_id > current_setting('pgtap.after')::bigint),
          'D11. members carry the audience (guard rows = guard, supervisor / HR rows = oversight)');
-- channels: a missing / empty list switches that (role, stage) off and consumes no cadence
rollback to savepoint d0;
select is((pg_temp.enq(0, pg_temp.ch(array['supervisor'], array['expired'], array['in_app'])) ->> 'rows')::int, 2, 'D12. only supervisor/expired/in_app on = 2 rows (the other kinds create nothing)');
select is((pg_temp.enq(0) ->> 'rows')::int, 10, 'D13. switching the rest on afterwards creates the other 10 rows (the off kinds consumed no cadence; the keys held by the two in-app rows are not duplicated, not even for the other channel)');
rollback to savepoint d0;
select is((pg_temp.enq(0, pg_temp.ch(array['guard', 'supervisor', 'hr'], array['expired'], array[]::text[])) ->> 'rows')::int, 0, 'D14. an empty channel list = nothing enqueued');
select throws_ok($$ select public.doc201_licence_notice_enqueue(null, '{}'::jsonb) $$, '22023', null, 'D15. p_today is required');
select throws_ok($$ select public.doc201_licence_notice_enqueue(current_date, '{}'::jsonb, null, null, 'cron:x') $$, '22023', null, 'D16. a cron call refuses a hand-made batch key');

-- ---- C. cadence timeline ---------------------------------------------------------------------------------------------------------------------------
rollback to savepoint d0;
select is((pg_temp.enq(0) ->> 'rows')::int, 14, 'C1. day 0: first run');
select is((pg_temp.enq(0) ->> 'rows')::int, 0, 'C2. a second cron enqueue the same day (rows still pending) adds nothing: the held keys');
select is(pg_temp.deliver_all(0), 14, 'C3. all 14 rows are claimed and delivered');
select is((pg_temp.enq(0) ->> 'rows')::int, 0, 'C4. ... and after delivery the same day still adds nothing');
select is((select count(*) from public.doc201_licence_notice_members where delivered_day is not null and delivered_day <> pg_temp.t0()), 0::bigint, 'C5. delivered_day = the delivery day');
select is((pg_temp.enq(1) ->> 'rows')::int, 8, 'C6. day 1: G2 is expired (the heads-up on its expiry day never delays the first expired notice) = 4 supervisor rows, and G4 enters the 30-day window = 4 heads-up rows');
select is(pg_temp.sn('expired', null, 'in_app'), 'supervisor:expired:in_app:sA1@A [G02] | supervisor:expired:in_app:sA2@A [G02]', 'C7. ... G2''s is a short "new" row (not a line-up: the pool had its line-up yesterday)');
select is(pg_temp.deliver_all(1), 8, 'C8. day-1 rows delivered');
select is((pg_temp.enq(6) ->> 'rows')::int, 0, 'C9. day 6: nothing for G1 / G5 / G9 (the 7-day rule), nothing for G2 (delivered day 1)');
select is((pg_temp.enq(7) ->> 'rows')::int, 10, 'C10. day 7: G1''s guard rows (2) + the A line-up (4) + the HR line-up (1 + 3) are due; G2 is on the line-up; the expiring heads-ups never repeat');
select is(pg_temp.sn('expired', 'supervisor', 'in_app'), 'supervisor:expired:in_app:sA1@A L [G01,G02] | supervisor:expired:in_app:sA2@A L [G01,G02]', 'C11. the day-7 line-up lists everyone of the pool, G2 re-listed');
select is(pg_temp.sn('expiring'), '', 'C12. ... and no expiring row came back');
select is(pg_temp.deliver_all(7), 10, 'C13. day-7 rows delivered');
select is((pg_temp.enq(8) ->> 'rows')::int, 0, 'C14. day 8: G2''s own clock moved with the line-up (nobody else''s moved by a short row)');
rollback to savepoint d0;

-- changing G3's licence date inside the window gives a new key: a new expiring row, whatever happened to the old one
select pg_temp.enq(0);
select pg_temp.deliver_all(0);
select pg_temp.redate(3, 20);
select pg_temp.enq(0);
select is(pg_temp.sn('expiring', 'supervisor', 'in_app'), 'supervisor:expiring:in_app:sA1@A [G03] | supervisor:expiring:in_app:sA2@A [G03]', 'C15. a new licence date after the old row was DELIVERED: a new expiring row');
rollback to savepoint d0;
select pg_temp.enq(0);
select pg_temp.redate(3, 20);
select pg_temp.enq(0);
select is(pg_temp.snap('expiring', 'supervisor', 'in_app', 0), 'supervisor:expiring:in_app:sA1@A [G02,G03-ineligible] | supervisor:expiring:in_app:sA1@A [G03] | supervisor:expiring:in_app:sA2@A [G02,G03-ineligible] | supervisor:expiring:in_app:sA2@A [G03]',
          'C16. ... while the old row was still PENDING: its G3 member is dropped (ineligible) and G3 gets a new row');
rollback to savepoint d0;
select pg_temp.enq(0);
update public.doc201_licence_notice_outbox set state = 'failed', last_error_code = 'send_failed';
select pg_temp.redate(3, 20);
select pg_temp.enq(0);
select is(pg_temp.sn('expiring', 'supervisor', 'in_app'), 'supervisor:expiring:in_app:sA1@A [G03] | supervisor:expiring:in_app:sA2@A [G03]', 'C17. ... after the old rows FAILED: a new expiring row');
rollback to savepoint d0;
select pg_temp.enq(0);
update public.doc201_licence_notice_outbox set state = 'suppressed', suppressed_reason = 'registry_off';
select pg_temp.redate(3, 20);
select pg_temp.enq(0);
select is(pg_temp.sn('expiring', 'supervisor', 'in_app'), 'supervisor:expiring:in_app:sA1@A [G03] | supervisor:expiring:in_app:sA2@A [G03]', 'C18. ... after the old rows were SUPPRESSED: a new expiring row');
rollback to savepoint d0;
-- a failed first notice is not retried before its key is due again: expiring never, the same licence date
select pg_temp.enq(0);
update public.doc201_licence_notice_outbox set state = 'failed', last_error_code = 'send_failed' where stage = 'expiring';
select pg_temp.enq(1);
select is(pg_temp.sn('expiring', 'supervisor', 'in_app'), 'supervisor:expiring:in_app:sA1@A [G04] | supervisor:expiring:in_app:sA2@A [G04]', 'C19. a failed EXPIRING row consumed that licence date''s key (G2, G3 never re-sent): day 1 brings only G4''s first heads-up');
rollback to savepoint d0;

-- stale worker
select pg_temp.enq(1);
select throws_ok($$ select public.doc201_licence_notice_enqueue(pg_temp.t0(), '{}'::jsonb) $$, '22023', 'doc201_licence_notice_enqueue: stale_today', 'C20. a worker carrying yesterday''s date after today''s rows exist is refused (stale_today)');
select is((select count(*) from public.doc201_licence_notice_outbox where batch_day = pg_temp.t0()), 0::bigint, 'C21. ... and nothing was changed');
rollback to savepoint d0;
-- poison pill: a row stamped with a far-future day never blocks the real run
insert into public.doc201_licence_notice_outbox (stage, recipient_role, channel, batch_key, batch_day, state, suppressed_reason)
values ('expired', 'hr', 'in_app', 'cron:2099-01-01:' || gen_random_uuid(), pg_temp.t0() + 30, 'suppressed', 'registry_off');
select lives_ok($$ select pg_temp.enq(0) $$, 'C22. a batch_day 30 days ahead (a bad caller) does not make the real-date enqueue stale (F9)');
rollback to savepoint d0;

-- date cadence: judged on delivered_day, never on the timestamp
select pg_temp.enq(0);
select pg_temp.deliver_all(0, null, 'in_app');
update public.doc201_licence_notice_outbox set state = 'sent', sent_at = now() where state = 'pending';   -- the email rows are out of the picture
update public.doc201_licence_notice_members set delivered_at = now() - interval '6 days 1 hour' where delivered_at is not null;
select is((pg_temp.enq(7) ->> 'rows')::int, 14, 'C23. a delivery stamped day 0 is due again on day 7 although its timestamp is only 6 days 1 hour old (guard 2 + A line-up 4 + HR line-up 4 + G4''s first heads-up 4)');
rollback to savepoint d0;
select pg_temp.enq(0);
select pg_temp.deliver_all(0, null, 'in_app');
update public.doc201_licence_notice_outbox set state = 'sent', sent_at = now() where state = 'pending';
update public.doc201_licence_notice_members set delivered_at = now() - interval '9 days' where delivered_at is not null;
select pg_temp.enq(6);
select is((select count(*) from public.doc201_licence_notice_members m join public.doc201_licence_notice_outbox o on o.id = m.outbox_id
            where o.id > current_setting('pgtap.after')::bigint and m.employee_id in (pg_temp.eid(1), pg_temp.eid(5), pg_temp.eid(9))), 0::bigint,
          'C24. ... and on day 6 G1, G5 and G9 are not due although their timestamps are 9 days old (only G2 and G4 are new)');
rollback to savepoint d0;
-- email_result stamps delivered_day from p_today
select pg_temp.enq(0);
select pg_temp.deliver_all(3, null, 'email');
select is((select count(distinct m.delivered_day) from public.doc201_licence_notice_members m join public.doc201_licence_notice_outbox o on o.id = m.outbox_id where o.channel = 'email' and m.delivered_at is not null),
          1::bigint, 'C25. email_result stamps delivered_day from p_today (one day, t0 + 3)');
select is((select min(m.delivered_day) from public.doc201_licence_notice_members m join public.doc201_licence_notice_outbox o on o.id = m.outbox_id where o.channel = 'email' and m.delivered_at is not null),
          pg_temp.t0() + 3, 'C26. ... and it is t0 + 3');
rollback to savepoint d0;

-- ---- C. pool line-up (F1): one full line-up a week per pool, a short "new" row in between ------------------------------------------------
update public.employees set license_expiry_date = null where id in (pg_temp.eid(2), pg_temp.eid(3), pg_temp.eid(4));
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, license_expiry_date)
select pg_temp.eid(20 + d), 'guard', 'on_duty', pg_temp.did(1), 'pgtapnt', 'H' || d, 'NT-H' || d, pg_temp.t0() + d - 1 from unnest(array[1, 2, 3, 5, 6]) d;
insert into lbl select pg_temp.eid(20 + d), 'H' || d from unnest(array[1, 2, 3, 5, 6]) d;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, license_expiry_date)
values (pg_temp.eid(10), 'guard', 'on_duty', pg_temp.did(1), 'pgtapnt', 'G010', 'NT-0010', pg_temp.t0() + 3);
select pg_temp.step(0);
do $$ begin for d in 1..3 loop perform pg_temp.step(d); end loop; end $$;
select is(pg_temp.enq(4) ->> 'rows', '4', 'C27. G10 expired on day 3: day 4 gives the A supervisors a short row');
select is(pg_temp.sn('expired', 'supervisor', 'in_app'), 'supervisor:expired:in_app:sA1@A [G10] | supervisor:expired:in_app:sA2@A [G10]', 'C28. ... listing ONLY G10 (a lineup = false row), G1''s clock untouched');
select pg_temp.deliver_all(4);
do $$ begin for d in 5..6 loop perform pg_temp.step(d); end loop; end $$;
select is((select count(*) from public.doc201_licence_notice_outbox where recipient_role = 'supervisor' and channel = 'in_app' and recipient_user_id = pg_temp.uid(1) and lineup and stage = 'expired'),
          1::bigint, 'C29. days 0..6: exactly ONE full line-up for the pool (per account and channel), however many guards expired in between');
select pg_temp.enq(7);
select is(pg_temp.sn('expired', 'supervisor', 'in_app'),
          'supervisor:expired:in_app:sA1@A L [G01,G10,H1,H2,H3,H5,H6] | supervisor:expired:in_app:sA2@A L [G01,G10,H1,H2,H3,H5,H6]',
          'C30. day 7: the next full line-up lists everyone, the guards of the short rows re-listed with it');
select is((select count(*) from public.doc201_licence_notice_outbox where recipient_role = 'supervisor' and channel = 'in_app' and recipient_user_id = pg_temp.uid(1) and lineup and stage = 'expired'),
          2::bigint, 'C31. ... which is the second line-up, never a daily one');
select is((select count(*) from public.doc201_licence_notice_outbox where recipient_role = 'guard' and stage = 'expired' and employee_id = pg_temp.eid(1)), 4::bigint,
          'C32. the guard audience is per guard: G1 (2 accounts channels) was told on day 0 and again on day 7');
rollback to savepoint d0;

-- per-audience independence
select pg_temp.enq(0, pg_temp.ch(array['guard'], array['expired'], array['in_app', 'email']));
select pg_temp.deliver_all(0);
select pg_temp.enq(7, pg_temp.ch(array['supervisor'], array['expired'], array['in_app', 'email']));
select is(pg_temp.sn('expired', 'supervisor', 'in_app'), 'supervisor:expired:in_app:sA1@A L [G01,G02] | supervisor:expired:in_app:sA2@A L [G01,G02]', 'C33. guard-audience delivery never silences the supervisors: they still get G1');
rollback to savepoint d0;

-- sequential stand-in for the race: an undelivered pending row holds the guard
select pg_temp.enq(0);
select pg_temp.enq(1);
select is(position('G01' in pg_temp.sn()), 0, 'C34. a second enqueue (next day) with an undelivered pending row adds nothing for the held guard');
rollback to savepoint d0;

-- transfer after partial delivery
select pg_temp.enq(0);
select pg_temp.deliver_all(0, null, 'in_app');
update public.employees set detachment_id = pg_temp.did(2) where id = pg_temp.eid(1);
select pg_temp.enq(0);
select is(pg_temp.snap('expired', 'supervisor', 'email', 0), 'supervisor:expired:email:sA1@A L [G01-routing] | supervisor:expired:email:sA2@A L [G01-routing]', 'C35. the pending A email rows drop the transferred G1 (routing)');
select is((select count(*) from public.doc201_licence_notice_outbox o where o.recipient_role = 'supervisor' and o.channel = 'email' and o.state = 'suppressed' and o.suppressed_reason = 'ineligible'), 2::bigint, 'C36. ... and, with no member left, they are suppressed');
select is(pg_temp.sn('expired', 'hr', 'in_app'), 'hr:expired:in_app:* [G01]', 'C37. G1 reaches the HR pool at once (a new pool is not held by A''s 7-day clock); the HR line-up had gone out today for G5 + G9, so it is a short row');
rollback to savepoint d0;

-- ---- C. volume ------------------------------------------------------------------------------------------------------------------------------------------
update public.employees set license_expiry_date = null where id = any (pg_temp.fx());
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, user_id, license_expiry_date)
values (pg_temp.eid(300), 'guard', 'on_duty', pg_temp.did(4), 'pgtapnt', 'SV', 'NT-SV', pg_temp.uid(14), null);
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.did(4), pg_temp.eid(300));
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, license_expiry_date)
select ('d0c24100-0000-4000-9100-' || lpad(to_hex(n), 12, '0'))::uuid, 'guard', 'on_duty', pg_temp.did(4), 'pgtapnt', 'V' || n, 'NT-V' || n, pg_temp.t0() - 5 - (n % 40) from generate_series(1, 1200) n;
select is((pg_temp.enq(0) ->> 'rows')::int, 2, 'C38. 1,200 expired guards in one detachment: one supervisor row per (account x channel)');
select is((select count(*) from public.doc201_licence_notice_members m join public.doc201_licence_notice_outbox o on o.id = m.outbox_id where o.id > current_setting('pgtap.after')::bigint and o.channel = 'in_app'), 1200::bigint, 'C39. ... with 1,200 members');
select is((select jsonb_array_length(c.members) from public.doc201_licence_notice_context((select array_agg(o.id) from public.doc201_licence_notice_outbox o where o.id > current_setting('pgtap.after')::bigint and o.channel = 'in_app'), null) c), 1200,
          'C40. context returns all 1,200 members');
rollback to savepoint d0;

-- ---- L. claim and lease -------------------------------------------------------------------------------------------------------------------------------
select pg_temp.enq(0);
select set_config('pgtap.c1', (select array_agg(c.id order by c.id)::text from public.doc201_licence_notice_claim(2) c), true);
select set_config('pgtap.c2', (select array_agg(c.id order by c.id)::text from public.doc201_licence_notice_claim(2) c), true);
select is(coalesce(current_setting('pgtap.c1')::bigint[] && current_setting('pgtap.c2')::bigint[], true), false, 'L1. two claims return disjoint ids');
select is((cardinality(current_setting('pgtap.c1')::bigint[]), cardinality(current_setting('pgtap.c2')::bigint[]))::text, '(2,2)', 'L2. ... of the requested size');
select is((select count(*) from public.doc201_licence_notice_outbox where state = 'sending' and attempts = 1 and claim_token is not null and claimed_at is not null), 4::bigint, 'L3. claimed rows are sending with a token and attempts = 1');
select set_config('pgtap.tok', (select claim_token::text from public.doc201_licence_notice_outbox where id = (current_setting('pgtap.c1')::bigint[])[1]), true);
update public.doc201_licence_notice_outbox set claimed_at = now() - interval '16 minutes' where id = (current_setting('pgtap.c1')::bigint[])[1];
select is((select count(*) from public.doc201_licence_notice_claim(500) c where c.id = (current_setting('pgtap.c1')::bigint[])[1] and c.claim_token::text <> current_setting('pgtap.tok') and c.attempts = 2), 1::bigint,
          'L4. a row whose lease is 16 minutes old is reclaimed with a new token and attempts = 2');
update public.doc201_licence_notice_outbox set claimed_at = now() - interval '16 minutes', attempts = 3, state = 'sending' where id = (current_setting('pgtap.c1')::bigint[])[2];
select is((select count(*) from public.doc201_licence_notice_claim(500) c where c.id = (current_setting('pgtap.c1')::bigint[])[2]), 0::bigint, 'L5. an expired lease on the third attempt is not handed out again');
select is((select state || ':' || last_error_code from public.doc201_licence_notice_outbox where id = (current_setting('pgtap.c1')::bigint[])[2]), 'failed:lease_expired', 'L6. ... it fails with lease_expired');
select throws_ok($$ select * from public.doc201_licence_notice_claim(0) $$, '22023', null, 'L7. a claim limit below 1 is refused');
select throws_ok($$ select * from public.doc201_licence_notice_claim(501) $$, '22023', null, 'L8. ... and above 500');
rollback to savepoint d0;
select pg_temp.man(pg_temp.uid(5), array[pg_temp.eid(5)], 0);
select pg_temp.enq(0);
select is((select count(*) from public.doc201_licence_notice_claim(500, current_setting('pgtap.batch')) c where c.batch_key = current_setting('pgtap.batch')), 4::bigint, 'L9. claim(.., a manual batch key) returns only that batch (the 4 HR rows of G5)');
select ok((select count(*) from public.doc201_licence_notice_outbox where state = 'pending') > 0 and (select count(*) from public.doc201_licence_notice_outbox where state = 'sending' and batch_key <> current_setting('pgtap.batch')) = 0, 'L10. ... the cron rows stay pending');
rollback to savepoint d0;
select pg_temp.enq(0);
select is((select (count(*) filter (where c.lineup is distinct from o.lineup))::text || '/' || (count(*) filter (where c.lineup) > 0)::text from public.doc201_licence_notice_claim(500) c join public.doc201_licence_notice_outbox o on o.id = c.id), '0/true',
          'L11. claim returns each row''s lineup flag (matches the outbox, and the day-0 supervisor line-ups are flagged)');
rollback to savepoint d0;
-- release: rows claimed but never started go back untouched (R1-B2: a time budget must not burn an attempt or leave a lease)
select pg_temp.enq(0);
select set_config('pgtap.r1', (select array_agg(c.id order by c.id)::text from public.doc201_licence_notice_claim(2) c), true);
select set_config('pgtap.rt', (select array_agg(o.claim_token order by o.id)::text from public.doc201_licence_notice_outbox o where o.id = any (current_setting('pgtap.r1')::bigint[])), true);
select is(public.doc201_licence_notice_release(current_setting('pgtap.r1')::bigint[], array[gen_random_uuid(), gen_random_uuid()]), 0, 'L12. release with the wrong claim tokens releases nothing');
select is(public.doc201_licence_notice_release(current_setting('pgtap.r1')::bigint[], current_setting('pgtap.rt')::uuid[]), 2, 'L13. release with the claim tokens hands both rows back');
select is((select count(*) from public.doc201_licence_notice_outbox where id = any (current_setting('pgtap.r1')::bigint[])
            and state = 'pending' and attempts = 0 and claim_token is null and claimed_at is null), 2::bigint, 'L14. ... pending again, the lease cleared and the attempt refunded');
select is((select count(*) from public.doc201_licence_notice_claim(500) c where c.id = any (current_setting('pgtap.r1')::bigint[]) and c.attempts = 1), 2::bigint,
          'L15. ... and they are claimed again at attempts = 1');
rollback to savepoint d0;

-- ---- A. deliver_in_app ------------------------------------------------------------------------------------------------------------------------------
select pg_temp.enq(0);
select set_config('pgtap.r1', pg_temp.row_of('expired', 'supervisor', 'in_app', 1)::text, true);
select set_config('pgtap.t1', pg_temp.claim_one(current_setting('pgtap.r1')::bigint)::text, true);
select is(public.doc201_licence_notice_deliver_in_app(current_setting('pgtap.r1')::bigint, gen_random_uuid(), 'T', 'B', '/dashboard/documents', array[pg_temp.eid(1)], pg_temp.t0()) ->> 'status', 'stale_claim', 'A1. a stale token delivers nothing');
select is((select count(*) from public.supervisor_notifications where payload ->> 'notice_id' = current_setting('pgtap.r1')), 0::bigint, 'A2. ... and writes no inbox row');
select is(public.doc201_licence_notice_deliver_in_app(current_setting('pgtap.r1')::bigint, current_setting('pgtap.t1')::uuid, 'T', 'B', '/dashboard/documents', array[pg_temp.eid(1), pg_temp.eid(5)], pg_temp.t0()) ->> 'status', 'members_changed', 'A3. a wrong member list is members_changed');
select is((select count(*) from public.supervisor_notifications where payload ->> 'notice_id' = current_setting('pgtap.r1')), 0::bigint, 'A4. ... and writes no inbox row');
select is(public.doc201_licence_notice_deliver_in_app(current_setting('pgtap.r1')::bigint, current_setting('pgtap.t1')::uuid, repeat('x', 201), 'B', '/dashboard/documents', array[pg_temp.eid(1)], pg_temp.t0()) ->> 'status', 'invalid', 'A5. a title over 200 characters is invalid');
select is(public.doc201_licence_notice_deliver_in_app(current_setting('pgtap.r1')::bigint, current_setting('pgtap.t1')::uuid, 'T', 'B', 'https://evil.example/x', array[pg_temp.eid(1)], pg_temp.t0()) ->> 'status', 'invalid', 'A6. a non-local href is invalid');
select is(public.doc201_licence_notice_deliver_in_app(current_setting('pgtap.r1')::bigint, current_setting('pgtap.t1')::uuid, 'Expired', 'Body', '/dashboard/supervisors-portal/expiring-files', array[pg_temp.eid(1)], pg_temp.t0()) ->> 'status', 'sent', 'A7. the right members: sent');
select is((select priority || ':' || kind || ':' || detachment_id::text || ':' || recipient_user_id::text from public.supervisor_notifications where payload ->> 'notice_id' = current_setting('pgtap.r1')),
          'high:doc201.licence_expired:' || pg_temp.did(1) || ':' || pg_temp.uid(1), 'A8. a supervisor inbox row: priority high (expired), kind doc201.licence_expired, the detachment, the recipient');
select is((select state || ':' || (notification_id = (select id from public.supervisor_notifications where payload ->> 'notice_id' = current_setting('pgtap.r1')))::text from public.doc201_licence_notice_outbox where id = current_setting('pgtap.r1')::bigint), 'sent:true', 'A9. the row is sent with its notification_id');
select is((select count(*) from public.doc201_licence_notice_members where outbox_id = current_setting('pgtap.r1')::bigint and delivered_at is not null and delivered_day = pg_temp.t0()), 1::bigint, 'A10. the survivors'' delivered_at / delivered_day are stamped');
select is(public.doc201_licence_notice_deliver_in_app(current_setting('pgtap.r1')::bigint, current_setting('pgtap.t1')::uuid, 'Expired', 'Body', null, array[pg_temp.eid(1)], pg_temp.t0()) ->> 'status', 'already_sent', 'A11. a second call is already_sent');
select is((select count(*) from public.supervisor_notifications where payload ->> 'notice_id' = current_setting('pgtap.r1')), 1::bigint, 'A12. ... with no second inbox row');
select is(public.doc201_licence_notice_deliver_in_app(current_setting('pgtap.r1')::bigint, gen_random_uuid(), 'Expired', 'Body', null, array[pg_temp.eid(1)], pg_temp.t0()) ->> 'status', 'stale_claim', 'A12b. a DIFFERENT token on a sent row (a reclaimed row''s old worker) is stale_claim, not already_sent');
select is(public.doc201_licence_notice_deliver_in_app(pg_temp.row_of('expired', 'guard', 'email'), gen_random_uuid(), 'T', 'B', null, array[pg_temp.eid(1)], pg_temp.t0()) ->> 'status', 'wrong_channel', 'A13. an email row is wrong_channel for the in-app function');
select is(public.doc201_licence_notice_deliver_in_app(-1, gen_random_uuid(), 'T', 'B', null, array[pg_temp.eid(1)], pg_temp.t0()) ->> 'status', 'not_found', 'A14. an unknown id is not_found');

-- the expiring row: priority medium; a guard row: notifications; the HR row: ONE admin_notifications broadcast
select set_config('pgtap.r2', pg_temp.row_of('expiring', 'supervisor', 'in_app', 2)::text, true);
select set_config('pgtap.t2', pg_temp.claim_one(current_setting('pgtap.r2')::bigint)::text, true);
select is(public.doc201_licence_notice_deliver_in_app(current_setting('pgtap.r2')::bigint, current_setting('pgtap.t2')::uuid, 'Soon', 'Body', null, array[pg_temp.eid(2), pg_temp.eid(3)], pg_temp.t0()) ->> 'status', 'sent', 'A15. the expiring row is delivered');
select is((select priority from public.supervisor_notifications where payload ->> 'notice_id' = current_setting('pgtap.r2')), 'medium', 'A16. ... with priority medium (expiring)');
select set_config('pgtap.r3', pg_temp.row_of('expired', 'guard', 'in_app')::text, true);
select set_config('pgtap.t3', pg_temp.claim_one(current_setting('pgtap.r3')::bigint)::text, true);
select is(public.doc201_licence_notice_deliver_in_app(current_setting('pgtap.r3')::bigint, current_setting('pgtap.t3')::uuid, 'Yours', 'Body', '/dashboard/documents', array[pg_temp.eid(1)], pg_temp.t0()) ->> 'status', 'sent', 'A17. the guard row is delivered');
select is((select recipient_id::text || ':' || kind || ':' || related_guard_id::text from public.notifications where payload ->> 'notice_id' = current_setting('pgtap.r3')),
          pg_temp.uid(9) || ':doc201.licence_expired:' || pg_temp.eid(1), 'A18. ... into notifications for the guard''s account, kind doc201.licence_expired');
select set_config('pgtap.r4', pg_temp.row_of('expired', 'hr', 'in_app')::text, true);
select set_config('pgtap.t4', pg_temp.claim_one(current_setting('pgtap.r4')::bigint)::text, true);
select is(public.doc201_licence_notice_deliver_in_app(current_setting('pgtap.r4')::bigint, current_setting('pgtap.t4')::uuid, 'HR', 'Body', '/dashboard/admin/deployment/expiring-files', array[pg_temp.eid(5), pg_temp.eid(9)], pg_temp.t0()) ->> 'status', 'sent', 'A19. the HR in-app row is delivered');
select is((select count(*) || ':' || min(type) || ':' || min(priority) || ':' || min(resource_type) || ':' || coalesce(min(resource_id::text), 'null') || ':' || min(payload ->> 'source')
             from public.admin_notifications where payload ->> 'notice_id' = current_setting('pgtap.r4')),
          '1:doc201.licence_expired_no_supervisor:high:employees:null:cron', 'A20. ... ONE admin_notifications row: the admin kind, priority high, resource_id NULL for two guards, source cron');
rollback to savepoint d0;

-- re-checks at delivery
select pg_temp.enq(0);
select set_config('pgtap.r1', pg_temp.row_of('expired', 'supervisor', 'in_app', 1)::text, true);
select set_config('pgtap.t1', pg_temp.claim_one(current_setting('pgtap.r1')::bigint)::text, true);
select pg_temp.review(1);   -- G1's renewal goes into review between claim and delivery
select is(public.doc201_licence_notice_deliver_in_app(current_setting('pgtap.r1')::bigint, current_setting('pgtap.t1')::uuid, 'T', 'B', null, array[pg_temp.eid(1)], pg_temp.t0()) ->> 'status', 'suppressed', 'A21. a renewal that went into review after the claim: suppressed');
select is((select state || ':' || suppressed_reason from public.doc201_licence_notice_outbox where id = current_setting('pgtap.r1')::bigint), 'suppressed:ineligible', 'A22. ... the row is suppressed ineligible');
select is((select dropped_reason from public.doc201_licence_notice_members where outbox_id = current_setting('pgtap.r1')::bigint), 'ineligible', 'A23. ... and G1''s member is dropped (ineligible)');
select is((select count(*) from public.supervisor_notifications where payload ->> 'notice_id' = current_setting('pgtap.r1')), 0::bigint, 'A24. ... no inbox row was written');
rollback to savepoint d0;
select pg_temp.enq(0);
select set_config('pgtap.r2', pg_temp.row_of('expiring', 'supervisor', 'in_app', 1)::text, true);
select set_config('pgtap.t2', pg_temp.claim_one(current_setting('pgtap.r2')::bigint)::text, true);
update public.employees set detachment_id = pg_temp.did(2) where id = pg_temp.eid(3);   -- G3 transferred to B after the claim
select is(public.doc201_licence_notice_deliver_in_app(current_setting('pgtap.r2')::bigint, current_setting('pgtap.t2')::uuid, 'T', 'B', null, array[pg_temp.eid(2), pg_temp.eid(3)], pg_temp.t0()) ->> 'status', 'members_changed', 'A25. [G2,G3] with G3 transferred away: members_changed');
select is((select dropped_reason from public.doc201_licence_notice_members where outbox_id = current_setting('pgtap.r2')::bigint and employee_id = pg_temp.eid(3)), 'routing', 'A26. ... G3 is dropped (routing)');
select is(public.doc201_licence_notice_deliver_in_app(current_setting('pgtap.r2')::bigint, current_setting('pgtap.t2')::uuid, 'T', 'B', null, array[pg_temp.eid(2)], pg_temp.t0()) ->> 'status', 'sent', 'A27. [G2] alone is sent');
rollback to savepoint d0;
-- delivery day: an "expires today" row delivered after midnight is dropped
update public.employees set license_expiry_date = null where id = pg_temp.eid(3);
select pg_temp.enq(0);
select set_config('pgtap.r2', pg_temp.row_of('expiring', 'supervisor', 'in_app', 1)::text, true);
select set_config('pgtap.t2', pg_temp.claim_one(current_setting('pgtap.r2')::bigint)::text, true);
select is(public.doc201_licence_notice_deliver_in_app(current_setting('pgtap.r2')::bigint, current_setting('pgtap.t2')::uuid, 'T', 'B', null, array[pg_temp.eid(2)], pg_temp.t0() + 1) ->> 'status', 'suppressed',
          'A28. an "expires today" row (G2 alone) delivered the next day is suppressed: yesterday''s wording never goes out after midnight');
select is((select dropped_reason from public.doc201_licence_notice_members where outbox_id = current_setting('pgtap.r2')::bigint), 'ineligible', 'A29. ... the member is dropped ineligible');
rollback to savepoint d0;

-- ---- M. email ---------------------------------------------------------------------------------------------------------------------------------------------
select pg_temp.enq(0);
select set_config('pgtap.e1', pg_temp.row_of('expired', 'guard', 'email')::text, true);
select set_config('pgtap.k1', pg_temp.claim_one(current_setting('pgtap.e1')::bigint)::text, true);
select set_config('pgtap.v1', public.doc201_licence_notice_verify_claim(current_setting('pgtap.e1')::bigint, current_setting('pgtap.k1')::uuid, array[pg_temp.eid(1)], pg_temp.pl('pgtap-nt-u9@pgtap.invalid'), pg_temp.t0())::text, true);
select is(current_setting('pgtap.v1')::jsonb ->> 'status', 'ok', 'M1. the first verify_claim freezes the request: ok');
select is(current_setting('pgtap.v1')::jsonb ->> 'idempotency_key', 'doc201-licence-notice:' || current_setting('pgtap.e1') || ':v1', 'M2. ... version 1, key doc201-licence-notice:<id>:v1');
select is(current_setting('pgtap.v1')::jsonb #>> '{payload,to}' || '|' || (current_setting('pgtap.v1')::jsonb #>> '{payload,from}') || '|' || jsonb_array_length(current_setting('pgtap.v1')::jsonb #> '{payload,member_ids}'),
          'pgtap-nt-u9@pgtap.invalid|a@pgtap.invalid|1', 'M3. ... the frozen payload carries to, from and the member ids');
update public.doc201_licence_notice_outbox set claimed_at = now() - interval '16 minutes' where id = current_setting('pgtap.e1')::bigint;
select set_config('pgtap.k1b', (select c.claim_token::text from public.doc201_licence_notice_claim(500) c where c.id = current_setting('pgtap.e1')::bigint), true);
select set_config('pgtap.v2', public.doc201_licence_notice_verify_claim(current_setting('pgtap.e1')::bigint, current_setting('pgtap.k1b')::uuid, array[pg_temp.eid(1)], pg_temp.pl('pgtap-nt-u9@pgtap.invalid', 'changed-sender@pgtap.invalid'), pg_temp.t0())::text, true);
select is(current_setting('pgtap.v2')::jsonb -> 'payload' = current_setting('pgtap.v1')::jsonb -> 'payload' and current_setting('pgtap.v2')::jsonb ->> 'idempotency_key' = current_setting('pgtap.v1')::jsonb ->> 'idempotency_key', true,
          'M4. a reclaimed row returns the SAME frozen payload and key although the sender changed (crash after accept)');
update public.profiles set email = 'pgtap-nt-new9@pgtap.invalid' where id = pg_temp.uid(9);
select set_config('pgtap.v3', public.doc201_licence_notice_verify_claim(current_setting('pgtap.e1')::bigint, current_setting('pgtap.k1b')::uuid, array[pg_temp.eid(1)], pg_temp.pl('pgtap-nt-new9@pgtap.invalid'), pg_temp.t0())::text, true);
select is(current_setting('pgtap.v3')::jsonb ->> 'idempotency_key' || '|' || (current_setting('pgtap.v3')::jsonb #>> '{payload,to}'), 'doc201-licence-notice:' || current_setting('pgtap.e1') || ':v2|pgtap-nt-new9@pgtap.invalid',
          'M5. the recipient''s email changed: re-frozen as version 2 with the new address');
select is((select payload_version from public.doc201_licence_notice_outbox where id = current_setting('pgtap.e1')::bigint), 2, 'M6. payload_version = 2');
select is(public.doc201_licence_notice_email_result(current_setting('pgtap.e1')::bigint, current_setting('pgtap.k1b')::uuid, 'sent', null, pg_temp.t0() + 2) ->> 'status', 'sent', 'M7. email_result sent');
select is((select delivered_day from public.doc201_licence_notice_members where outbox_id = current_setting('pgtap.e1')::bigint), pg_temp.t0() + 2, 'M8. ... stamps delivered_day from p_today');
rollback to savepoint d0;

select pg_temp.enq(0);
select set_config('pgtap.e1', pg_temp.row_of('expired', 'guard', 'email')::text, true);
select set_config('pgtap.k1', pg_temp.claim_one(current_setting('pgtap.e1')::bigint)::text, true);
update public.profiles set email = '' where id = pg_temp.uid(9);
select is(public.doc201_licence_notice_verify_claim(current_setting('pgtap.e1')::bigint, current_setting('pgtap.k1')::uuid, array[pg_temp.eid(1)], pg_temp.pl('x@pgtap.invalid'), pg_temp.t0()) ->> 'status', 'suppressed', 'M9. an emptied email address: suppressed');
select is((select state || ':' || suppressed_reason from public.doc201_licence_notice_outbox where id = current_setting('pgtap.e1')::bigint), 'suppressed:no_email', 'M10. ... reason no_email');
rollback to savepoint d0;

-- two frozen members, one goes into review
select pg_temp.enq(0);
select set_config('pgtap.e2', (select o.id::text from public.doc201_licence_notice_outbox o where o.recipient_role = 'hr' and o.channel = 'email' and o.recipient_user_id = pg_temp.uid(5) and o.id > current_setting('pgtap.after')::bigint), true);
select set_config('pgtap.k2', pg_temp.claim_one(current_setting('pgtap.e2')::bigint)::text, true);
select is(public.doc201_licence_notice_verify_claim(current_setting('pgtap.e2')::bigint, current_setting('pgtap.k2')::uuid, array[pg_temp.eid(5), pg_temp.eid(9)], pg_temp.pl('pgtap-nt-u5@pgtap.invalid'), pg_temp.t0()) ->> 'status', 'ok', 'M11. the HR email freezes [G5, G9]');
select pg_temp.review(5);
select is(public.doc201_licence_notice_verify_claim(current_setting('pgtap.e2')::bigint, current_setting('pgtap.k2')::uuid, array[pg_temp.eid(5), pg_temp.eid(9)], pg_temp.pl('pgtap-nt-u5@pgtap.invalid'), pg_temp.t0()) ->> 'status', 'members_changed',
          'M12. G5 goes into review: a call with the old member list is members_changed');
select is((select dropped_reason from public.doc201_licence_notice_members where outbox_id = current_setting('pgtap.e2')::bigint and employee_id = pg_temp.eid(5)), 'ineligible', 'M13. ... G5 is dropped');
select set_config('pgtap.v4', public.doc201_licence_notice_verify_claim(current_setting('pgtap.e2')::bigint, current_setting('pgtap.k2')::uuid, array[pg_temp.eid(9)], pg_temp.pl('pgtap-nt-u5@pgtap.invalid'), pg_temp.t0())::text, true);
select is(current_setting('pgtap.v4')::jsonb ->> 'status' || ':' || (current_setting('pgtap.v4')::jsonb ->> 'idempotency_key'), 'ok:doc201-licence-notice:' || current_setting('pgtap.e2') || ':v2', 'M14. the survivors re-freeze the next version');
select is(public.doc201_licence_notice_email_result(current_setting('pgtap.e2')::bigint, current_setting('pgtap.k2')::uuid, 'sent', null, pg_temp.t0()) ->> 'status', 'sent', 'M15. sent');
select is((select string_agg(pg_temp.lb(employee_id) || ':' || (delivered_at is not null)::text, ',' order by pg_temp.lb(employee_id)) from public.doc201_licence_notice_members where outbox_id = current_setting('pgtap.e2')::bigint), 'G05:false,G09:true',
          'M16. delivered_at is stamped only for the frozen member ids (G9, not G5)');
rollback to savepoint d0;

-- no frozen member valid any more: suppressed BEFORE any re-freeze
select pg_temp.enq(0);
select set_config('pgtap.e1', pg_temp.row_of('expired', 'guard', 'email')::text, true);
select set_config('pgtap.k1', pg_temp.claim_one(current_setting('pgtap.e1')::bigint)::text, true);
select public.doc201_licence_notice_verify_claim(current_setting('pgtap.e1')::bigint, current_setting('pgtap.k1')::uuid, array[pg_temp.eid(1)], pg_temp.pl('pgtap-nt-u9@pgtap.invalid'), pg_temp.t0());
select pg_temp.review(1);
select is(public.doc201_licence_notice_verify_claim(current_setting('pgtap.e1')::bigint, current_setting('pgtap.k1')::uuid, array[]::uuid[], pg_temp.pl('pgtap-nt-u9@pgtap.invalid'), pg_temp.t0()) ->> 'status', 'suppressed',
          'M17. a frozen email whose every member became invalid is suppressed, never re-frozen');
select is((select suppressed_reason || ':' || payload_version from public.doc201_licence_notice_outbox where id = current_setting('pgtap.e1')::bigint), 'ineligible:1', 'M18. ... ineligible, still version 1');
rollback to savepoint d0;

-- delivery day for email: G2 ("expires today") verified the next day
update public.employees set license_expiry_date = null where id = pg_temp.eid(3);
select pg_temp.enq(0);
select set_config('pgtap.e3', (select o.id::text from public.doc201_licence_notice_outbox o where o.stage = 'expiring' and o.channel = 'email' and o.recipient_user_id = pg_temp.uid(1) and o.id > current_setting('pgtap.after')::bigint), true);
select set_config('pgtap.k3', pg_temp.claim_one(current_setting('pgtap.e3')::bigint)::text, true);
select is(public.doc201_licence_notice_verify_claim(current_setting('pgtap.e3')::bigint, current_setting('pgtap.k3')::uuid, array[pg_temp.eid(2)], pg_temp.pl('pgtap-nt-u1@pgtap.invalid'), pg_temp.t0() + 1) ->> 'status', 'suppressed',
          'M19. an "expires today" email verified the next day is suppressed (the stage no longer applies)');
rollback to savepoint d0;

-- retry / failed
select pg_temp.enq(0);
select set_config('pgtap.e1', pg_temp.row_of('expired', 'guard', 'email')::text, true);
select set_config('pgtap.k1', pg_temp.claim_one(current_setting('pgtap.e1')::bigint)::text, true);
select public.doc201_licence_notice_verify_claim(current_setting('pgtap.e1')::bigint, current_setting('pgtap.k1')::uuid, array[pg_temp.eid(1)], pg_temp.pl('pgtap-nt-u9@pgtap.invalid'), pg_temp.t0());
select is(public.doc201_licence_notice_email_result(current_setting('pgtap.e1')::bigint, current_setting('pgtap.k1')::uuid, 'retry', 'send_failed') ->> 'status', 'retry', 'M20. a failed send is a retry');
select is((select state || ':' || ((next_attempt_at at time zone 'Asia/Manila')::date = pg_temp.t0() + 1 and (next_attempt_at at time zone 'Asia/Manila')::time = '08:00')::text from public.doc201_licence_notice_outbox where id = current_setting('pgtap.e1')::bigint),
          'pending:true', 'M21. ... pending again, next day 08:00 PHT');
update public.doc201_licence_notice_outbox set state = 'sending', attempts = 3, claim_token = current_setting('pgtap.k1')::uuid where id = current_setting('pgtap.e1')::bigint;
select is(public.doc201_licence_notice_email_result(current_setting('pgtap.e1')::bigint, current_setting('pgtap.k1')::uuid, 'retry', 'send_failed') ->> 'status', 'failed', 'M22. the third failure is failed');
select is(public.doc201_licence_notice_email_result(current_setting('pgtap.e1')::bigint, gen_random_uuid(), 'sent') ->> 'status', 'stale_claim', 'M23. email_result with a wrong token is a no-op (stale_claim)');
select is(public.doc201_licence_notice_suppress(current_setting('pgtap.e1')::bigint, current_setting('pgtap.k1')::uuid, 'registry_off'), false, 'M24. suppress needs state sending (the row already failed)');
rollback to savepoint d0;
select pg_temp.enq(0);
select set_config('pgtap.e1', pg_temp.row_of('expired', 'guard', 'email')::text, true);
select set_config('pgtap.k1', pg_temp.claim_one(current_setting('pgtap.e1')::bigint)::text, true);
select is(public.doc201_licence_notice_suppress(current_setting('pgtap.e1')::bigint, current_setting('pgtap.k1')::uuid, 'bogus'), false, 'M25. suppress refuses an unknown reason');
select is(public.doc201_licence_notice_suppress(current_setting('pgtap.e1')::bigint, current_setting('pgtap.k1')::uuid, 'email_suppressed'), true, 'M26. suppress(email_suppressed) on a claimed row');
rollback to savepoint d0;

-- ---- N. manual (Notify now) -------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.res(pg_temp.man(pg_temp.uid(1), array[pg_temp.eid(5)]), 5), 'out_of_scope', 'N1. a supervisor of A on G5 (detachment B): out_of_scope');
select is((select count(*) from public.doc201_licence_notice_outbox where id > current_setting('pgtap.after')::bigint), 0::bigint, 'N2. ... nothing inserted');
select is(pg_temp.res(pg_temp.man(pg_temp.uid(5), array[pg_temp.eid(5)]), 5), 'queued', 'N3. an HR admin (can view deployment) on G5: queued');
select is(pg_temp.sn(null, 'hr', null), 'hr:expired:email:hrA [G05] | hr:expired:email:hrM [G05] | hr:expired:email:su [G05] | hr:expired:in_app:* [G05]', 'N4. ... the manual HR rows list only the ticked guard (never a line-up)');
rollback to savepoint d0;
select is(pg_temp.res(pg_temp.man(pg_temp.uid(8), array[pg_temp.eid(5)]), 5), 'out_of_scope', 'N5. a non-HR admin without the deployment section: out_of_scope');
update public.profiles set status = 'inactive' where id = pg_temp.uid(1);
select is(pg_temp.res(pg_temp.man(pg_temp.uid(1), array[pg_temp.eid(1)]), 1), 'out_of_scope', 'N6. a supervisor whose profile is now inactive: out_of_scope');
rollback to savepoint d0;
select is(pg_temp.res(pg_temp.man(pg_temp.uid(1), array[pg_temp.eid(1)]), 1), 'queued', 'N7. a supervisor of A on G1 (A): queued');
select is(pg_temp.sn(null, null, 'in_app'), 'guard:expired:in_app:g1 [G01] | supervisor:expired:in_app:sA1@A [G01] | supervisor:expired:in_app:sA2@A [G01]', 'N8. ... a guard row and one row per supervisor account, the ticked guard only, no line-up');
select pg_temp.deliver_all(0, current_setting('pgtap.batch'));
select is(pg_temp.res(pg_temp.man(pg_temp.uid(1), array[pg_temp.eid(1)]), 1), 'recently_sent', 'N9. the same again within 24 h: recently_sent');
select is(pg_temp.cnt(), 0::bigint, 'N9b. ... and the insert itself created no row (the 24 h rule is applied in the insert statement, next to the held-row check)');
update public.doc201_licence_notice_members set delivered_at = now() - interval '2 days';
select is(pg_temp.res(pg_temp.man(pg_temp.uid(1), array[pg_temp.eid(1)]), 1), 'queued', 'N10. after 24 h a manual send bypasses the 7-day cadence (delivered_day is still today)');
rollback to savepoint d0;
select pg_temp.enq(0);
select is(pg_temp.res(pg_temp.man(pg_temp.uid(5), array[pg_temp.eid(1)]), 1), 'already_queued', 'N11. while an undelivered cron row holds the guard: already_queued');
select is(pg_temp.res(pg_temp.man(pg_temp.uid(5), array[pg_temp.eid(6)]), 6), 'not_eligible', 'N12. G6 (renewal in review): not_eligible');
rollback to savepoint d0;
select pg_temp.enq(0);
select pg_temp.deliver_all(0);
update public.doc201_licence_notice_members set delivered_at = now() - interval '2 days';
select is(pg_temp.res(pg_temp.man(pg_temp.uid(1), array[pg_temp.eid(2)]), 2), 'queued', 'N13. a manual expiring re-send for G2 works although the cron never repeats a heads-up');
select is(pg_temp.sn('expiring', 'supervisor', 'in_app'), 'supervisor:expiring:in_app:sA1@A [G02] | supervisor:expiring:in_app:sA2@A [G02]', 'N14. ... listing the ticked guard only');
rollback to savepoint d0;
select is(pg_temp.res(pg_temp.man(pg_temp.uid(5), array[pg_temp.eid(1)], 0, pg_temp.ch(array['guard', 'supervisor', 'hr'], array['expiring', 'expired'], array[]::text[])), 1), 'disabled', 'N15. every channel off: disabled');
select is(pg_temp.res(pg_temp.man(pg_temp.uid(5), array[pg_temp.eid(1)]), 1), 'queued', 'N16. (control) channels on again: queued');
select throws_ok($$ select public.doc201_licence_notice_enqueue(current_date, '{}'::jsonb, gen_random_uuid(), array[]::uuid[], 'manual:' || gen_random_uuid()) $$, '22023', null, 'N17. a manual call with no guard id is refused');
select throws_ok($$ select public.doc201_licence_notice_enqueue(current_date, '{}'::jsonb, gen_random_uuid(), (select array_agg(gen_random_uuid()) from generate_series(1, 51)), 'manual:' || gen_random_uuid()) $$, '22023', null, 'N18. ... and more than 50');
select throws_ok($$ select public.doc201_licence_notice_enqueue(current_date, '{}'::jsonb, gen_random_uuid(), array[gen_random_uuid()], null) $$, '22023', null, 'N19. a manual call needs a manual: batch key');
rollback to savepoint d0;

-- ---- B. batch_outcome ---------------------------------------------------------------------------------------------------------------------------------
select pg_temp.man(pg_temp.uid(5), array[pg_temp.eid(1)], 0, pg_temp.ch(array['supervisor'], array['expired'], array['email']));
select pg_temp.deliver_all(0, current_setting('pgtap.batch'));
select is(pg_temp.outcome(1), 'sent:false:true', 'B1. email-only supervisor channel delivered: sent, guard_delivered false, oversight_delivered true');
rollback to savepoint d0;
select pg_temp.man(pg_temp.uid(5), array[pg_temp.eid(1)]);
select set_config('pgtap.n', (select count(*)::text from public.doc201_licence_notice_claim(500, current_setting('pgtap.batch')) c where public.doc201_licence_notice_suppress(c.id, c.claim_token, 'registry_off')), true);
select is(pg_temp.outcome(1), 'not_sent:false:false', 'B2. every row suppressed registry_off: not_sent');
rollback to savepoint d0;
select pg_temp.man(pg_temp.uid(5), array[pg_temp.eid(5)]);
update public.doc201_licence_notice_outbox set state = 'failed', last_error_code = 'send_failed' where batch_key = current_setting('pgtap.batch') and channel = 'email' and recipient_user_id = pg_temp.uid(5);
select pg_temp.deliver_all(0, current_setting('pgtap.batch'));
select is(pg_temp.outcome(5), 'sent:false:true', 'B3. one HR email row failed, the others sent: sent');
rollback to savepoint d0;
select pg_temp.man(pg_temp.uid(5), array[pg_temp.eid(2), pg_temp.eid(3)], 0, pg_temp.ch(array['supervisor'], array['expiring'], array['in_app']));
select pg_temp.review(3);
-- any enqueue re-checks the unsent rows: G3 is dropped (ineligible) from the shared rows
select pg_temp.man(pg_temp.uid(5), array[pg_temp.eid(1)], 0, pg_temp.ch(array['supervisor'], array['expired'], array['in_app']));
select set_config('pgtap.batch', (select batch_key from public.doc201_licence_notice_outbox where stage = 'expiring' and id > 0 order by id limit 1), true);
select is(pg_temp.outcome(3) || ' ' || pg_temp.outcome(2), 'not_eligible:false:false queued:false:false', 'B4. G3 dropped from the shared row whose survivor G2 is still pending: G3 not_eligible, G2 queued');
update public.doc201_licence_notice_outbox set state = 'failed', last_error_code = 'send_failed' where batch_key = current_setting('pgtap.batch');
select is(pg_temp.outcome(3) || ' ' || pg_temp.outcome(2), 'not_eligible:false:false failed:false:false', 'B5. the survivor''s rows then fail: G3 stays not_eligible, G2 is failed');
rollback to savepoint d0;
select pg_temp.man(pg_temp.uid(5), array[pg_temp.eid(2), pg_temp.eid(3)], 0, pg_temp.ch(array['supervisor'], array['expiring'], array['in_app']));
select pg_temp.review(3);
select pg_temp.deliver_all(0, current_setting('pgtap.batch'));
select is(pg_temp.outcome(3) || ' ' || pg_temp.outcome(2), 'not_eligible:false:false sent:false:true', 'B6. a member dropped from a shared row that then sends for the others: not_eligible for it, sent for the rest');
rollback to savepoint d0;

-- ---- X. self-oversight, same-pool change -----------------------------------------------------------------------------------------------------------------
update public.employees set license_expiry_date = null where id = any (pg_temp.fx());
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, user_id, license_expiry_date) values
  (pg_temp.eid(11), 'guard', 'on_duty', pg_temp.did(3), 'pgtapnt', 'G011', 'NT-0011', pg_temp.uid(11), pg_temp.t0() - 8),
  (pg_temp.eid(12), 'guard', 'on_duty', pg_temp.did(3), 'pgtapnt', 'G012', 'NT-0012', null, pg_temp.t0() - 9);
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.did(3), pg_temp.eid(11));
select pg_temp.enq(0, pg_temp.ch(array['supervisor', 'hr'], array['expired'], array['in_app']));
select is(pg_temp.sn(null, 'hr', 'in_app'), 'hr:expired:in_app:* L [G11]', 'X1. a supervisor who is also an expired guard, alone in the detachment: G11 goes to the HR pool');
select is(pg_temp.sn(null, 'supervisor', 'in_app'), 'supervisor:expired:in_app:g11@D L [G12]', 'X2. ... and the other guard of D still goes to G11''s account (as a supervisor), but G11 is never listed to themself');
rollback to savepoint d0;
update public.employees set license_expiry_date = null where id = any (pg_temp.fx());
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, user_id, license_expiry_date) values
  (pg_temp.eid(11), 'guard', 'on_duty', pg_temp.did(3), 'pgtapnt', 'G011', 'NT-0011', pg_temp.uid(11), pg_temp.t0() - 8),
  (pg_temp.eid(12), 'guard', 'on_duty', pg_temp.did(3), 'pgtapnt', 'G012', 'NT-0012', null, pg_temp.t0() - 9),
  (pg_temp.eid(13), 'guard', 'on_duty', pg_temp.did(3), 'pgtapnt', 'S013', 'NT-0013', pg_temp.uid(12), null);
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.did(3), pg_temp.eid(11)), (pg_temp.did(3), pg_temp.eid(13));
select pg_temp.enq(0, pg_temp.ch(array['supervisor', 'hr'], array['expired'], array['in_app']));
select is(pg_temp.sn(null, 'supervisor', 'in_app'), 'supervisor:expired:in_app:g11@D L [G12] | supervisor:expired:in_app:x13@D L [G11,G12]', 'X3. with another supervisor in D: G11 goes to that supervisor, never to G11''s own account');
select is(pg_temp.sn(null, 'hr', 'in_app'), '', 'X4. ... and not to HR');
rollback to savepoint d0;

-- same pool, the supervisor replaced after G1's oversight delivery
select pg_temp.enq(0, pg_temp.ch(array['supervisor'], array['expired'], array['in_app', 'email']));
select pg_temp.deliver_all(0, null, 'in_app');
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, user_id) values (pg_temp.eid(104), 'guard', 'on_duty', pg_temp.did(1), 'pgtapnt', 'S104', 'NT-0104', pg_temp.uid(13));
delete from public.detachment_supervisors where detachment_id = pg_temp.did(1) and employee_id in (pg_temp.eid(101), pg_temp.eid(103));
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.did(1), pg_temp.eid(104));
select pg_temp.enq(0, pg_temp.ch(array['supervisor'], array['expired'], array['in_app', 'email']));
select is(pg_temp.snap('expired', 'supervisor', 'email', 0), 'supervisor:expired:email:sA1@A L [G01-routing] | supervisor:expired:email:sA2@A L [G01-routing]', 'X5. the pending email rows to the OLD supervisor drop G1 (routing)');
select is(pg_temp.sn('expired', 'supervisor'), '', 'X6. the new supervisor gets nothing yet: the pool''s weekly line-up clock is per detachment, not per person');
select is((select supervisor_names from public.doc201_licence_due_rows(pg_temp.t0(), null, null, false, false, null, true, 'NT-0001', 'expiry:asc', 10, 0)), array['S104, pgtapnt'], 'X7. ... but G1 shows the new supervisor on the Licences list at once');
select pg_temp.enq(7, pg_temp.ch(array['supervisor'], array['expired'], array['in_app', 'email']));
select is(pg_temp.sn('expired', 'supervisor', 'in_app'), 'supervisor:expired:in_app:new14@A L [G01,G02]', 'X8. day 7: the next line-up goes to the new supervisor');
rollback to savepoint d0;

-- ---- U. last_notice_at ----------------------------------------------------------------------------------------------------------------------------------
select pg_temp.enq(0, pg_temp.ch(array['guard', 'supervisor', 'hr'], array['expired'], array['in_app', 'email']));
select pg_temp.deliver_all(0);
select is((select (last_notice_at = (select max(m.delivered_at) from public.doc201_licence_notice_members m join public.doc201_licence_notice_outbox o on o.id = m.outbox_id
                                       where m.employee_id = pg_temp.eid(1) and m.audience = 'oversight' and o.channel = 'in_app'))::text
             from public.doc201_licence_due_rows(pg_temp.t0(), null, null, false, false, null, true, 'NT-0001', 'expiry:asc', 10, 0)), 'true',
          'U1. last_notice_at = the delivered oversight in-app member''s delivered_at for G1');
select is((select last_notice_at is null from public.doc201_licence_due_rows(pg_temp.t0(), null, null, false, false, null, true, 'NT-0003', 'expiry:asc', 10, 0)), true, 'U2. ... NULL for G3 (never notified)');
rollback to savepoint d0;
select pg_temp.enq(0, pg_temp.ch(array['guard'], array['expired'], array['in_app', 'email']));
select pg_temp.deliver_all(0);
select is((select last_notice_at is null from public.doc201_licence_due_rows(pg_temp.t0(), null, null, false, false, null, true, 'NT-0001', 'expiry:asc', 10, 0)), true, 'U3. the guard''s own notice does not set last_notice_at (oversight audience only)');
rollback to savepoint d0;
select pg_temp.enq(0, pg_temp.ch(array['supervisor'], array['expired'], array['email']));
select pg_temp.deliver_all(0);
select is((select last_notice_at is null from public.doc201_licence_due_rows(pg_temp.t0(), null, null, false, false, null, true, 'NT-0001', 'expiry:asc', 10, 0)), true, 'U4. an email-only oversight delivery does not set it either (in-app channel only)');
rollback to savepoint d0;

-- ---- O. the daily expired_on_duty stage (migration 20261227100200) ----------------------------------------------------------------------------
-- fixture reminder: on duty + expired: G01 (A, reachable supervisors sA1 sA2), G05 (B, no supervisor -> HR), G09 (no detachment -> HR);
-- G06 / G07 have a renewal in review; G08 resigned; G02 expires today; G101 / G102 on duty with NO licence date (101 supervises A with their own accounts -> HR pool).
create function pg_temp.ch3(p_stages text[] default array['expiring', 'expired', 'expired_on_duty']) returns jsonb language sql immutable as
  $$ select jsonb_object_agg(r, (select jsonb_object_agg(s, case when s = any (p_stages) and not (r = 'guard' and s = 'expired_on_duty') then '["in_app","email"]'::jsonb else '[]'::jsonb end)
                                   from unnest(array['expiring', 'expired', 'expired_on_duty']) s))
       from unnest(array['guard', 'supervisor', 'hr']) r $$;
create function pg_temp.od_ids(p_day int) returns text language sql stable as
  $$ select string_agg(pg_temp.lb(employee_id), ',' order by pg_temp.lb(employee_id)) from public.doc201_licence_onduty_eligible(pg_temp.t0() + p_day)
      where employee_id = any (pg_temp.fx()) $$;

select is((select count(*) from public.notification_registry
            where (source, key) in (('supervisor', 'doc201.licence_expired_on_duty'), ('admin', 'doc201.licence_expired_on_duty_no_supervisor'))
              and mandatory and not route_via_registry and enabled and channels @> array['in_app', 'email'] and cardinality(channels) = 2 and severity = 'high'),
          2::bigint, 'O1. the two on-duty registry rows exist: mandatory, enabled, high, not routed via the registry');
select ok(has_function_privilege('service_role', 'public.doc201_licence_onduty_eligible(date,uuid[])', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_licence_onduty_eligible(date,uuid[])', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_licence_onduty_eligible(date,uuid[])', 'EXECUTE'),
          'O2. the on-duty population function is executable by the service role only');
select is(pg_temp.od_ids(0), 'G01,G05,G09', 'O3. the on-duty population: expired and no-date people on a posted status; not a renewal in review, a resigned guard or one expiring today');
select is(pg_temp.od_ids(1), 'G01,G02,G05,G09', 'O4. PHT-day boundary: a licence expiring on the 17th is valid on the 17th and in the population on the 18th');

savepoint o0;
update public.employees set employee_type = 'supervisor' where id = pg_temp.eid(101);
select pg_temp.enq(0, pg_temp.ch3());
select is(pg_temp.sn('expired_on_duty', 'supervisor', 'in_app'), 'supervisor:expired_on_duty:in_app:sA1@A [G01] | supervisor:expired_on_duty:in_app:sA2@A [G01]',
          'O5. an on-duty expired guard gets one in-app row per reachable supervisor account (the guard audience gets none)');
select is(pg_temp.sn('expired_on_duty', 'hr', 'in_app'), 'hr:expired_on_duty:in_app:* [?,?,G05,G09]',
          'O6. HR gets ONE broadcast row for the people with no reachable supervisor, incl. two with NO licence date');
select is((select count(*) from public.doc201_licence_notice_members m join public.doc201_licence_notice_outbox o on o.id = m.outbox_id
            where o.id > current_setting('pgtap.after')::bigint and o.stage = 'expired_on_duty' and o.recipient_role = 'supervisor' and m.employee_id = pg_temp.eid(101)),
          0::bigint, 'O7. an on-duty supervisor-type with no date is in the population and is never their own overseer (HR pool)');
select is(pg_temp.cnt('expired_on_duty', 'guard'), 0::bigint, 'O8. the guard audience never gets an on-duty row');
select is(pg_temp.sn('expired', 'supervisor', 'in_app'), '', 'O9. the weekly oversight expired line-up skips the people the on-duty notice covers');
select is(pg_temp.sn('expired', 'guard', 'in_app'), 'guard:expired:in_app:g1 [G01]', 'O10. ... and the guard''s own expired notice still goes');
select pg_temp.enq(0, pg_temp.ch3());
select is(pg_temp.cnt('expired_on_duty'), 0::bigint, 'O11. a second same-day run before delivery creates no second row (held), dated and no-date people alike');
select pg_temp.deliver_all(0);
select is((select count(*) from public.supervisor_notifications where kind = 'doc201.licence_expired_on_duty' and priority = 'high' and recipient_user_id in (pg_temp.uid(1), pg_temp.uid(2))), 2::bigint,
          'O12. delivered as a high-priority supervisor notification of the new kind');
select is((select count(*) from public.admin_notifications where type = 'doc201.licence_expired_on_duty_no_supervisor' and priority = 'high'), 1::bigint,
          'O13. ... and one HR admin notification of the _no_supervisor kind');
select pg_temp.enq(0, pg_temp.ch3());
select is(pg_temp.cnt('expired_on_duty'), 0::bigint, 'O14. a second same-day run after delivery creates no second row (a NULL licence date does not evade the history join)');
select pg_temp.redate(1, -20);
select pg_temp.enq(0, pg_temp.ch3());
select is(pg_temp.cnt('expired_on_duty'), 0::bigint, 'O15. editing the licence date the same day does not re-notify (the date is not in the key)');
select pg_temp.enq(1, pg_temp.ch3());
select is(pg_temp.cnt('expired_on_duty', 'supervisor', 'in_app'), 2::bigint, 'O16. the next PHT day notifies again');
rollback to savepoint o0;

savepoint o1;
select pg_temp.enq(0);
select is(pg_temp.cnt('expired', 'supervisor', 'in_app'), 2::bigint, 'O17. with the on-duty kind switched off the weekly line-up still lists the person (no lost notice)');
rollback to savepoint o1;

savepoint o2;
select pg_temp.enq(0, pg_temp.ch3());
update public.employees set status = 'resigned' where id = pg_temp.eid(1);
select pg_temp.deliver_all(0);
select is((select count(*) from public.doc201_licence_notice_outbox o where o.id > current_setting('pgtap.after')::bigint and o.stage = 'expired_on_duty'
              and o.recipient_role = 'supervisor' and o.state = 'suppressed' and o.suppressed_reason = 'ineligible'), 4::bigint,
          'O18. a person who leaves duty before delivery drops out: the unsent supervisor rows are suppressed ineligible');
rollback to savepoint o2;

savepoint o3;
select pg_temp.man(pg_temp.uid(7), array[pg_temp.eid(1)], 0, pg_temp.ch3());
select is(pg_temp.cnt('expired_on_duty'), 0::bigint, 'O19. Notify now never creates an on-duty row');
rollback to savepoint o3;

-- 14 vs 15 PHT days of a renewal in review (G06: marker + pending submission)
savepoint o4;
update public.doc201_renewal_submissions set created_at = ((pg_temp.t0() - 14)::timestamp + time '12:00') at time zone 'Asia/Manila' where employee_id = pg_temp.eid(6);
select is(pg_temp.od_ids(0), 'G01,G05,G09', 'O20. a renewal submitted 14 PHT days ago still suppresses');
update public.doc201_renewal_submissions set created_at = ((pg_temp.t0() - 15)::timestamp + time '12:00') at time zone 'Asia/Manila' where employee_id = pg_temp.eid(6);
select is(pg_temp.od_ids(0), 'G01,G05,G06,G09', 'O21. ... and at 15 days the person is alerted again');
select ok(exists (select 1 from public.doc201_licence_notice_eligible(pg_temp.t0()) where employee_id = pg_temp.eid(6)), 'O22. ... and the weekly notice resumes for them');
rollback to savepoint o4;

-- issue 2528 item 1: the daily key is per person and PHT day, whichever pool (an empty supervisor read must not also notify HR)
savepoint o5;
select pg_temp.enq(0, pg_temp.ch3());
select pg_temp.deliver_all(0);   -- delivered: a pending row would be re-routed by the re-check instead (dropped 'routing'), which is not the case under test
delete from public.detachment_supervisors where detachment_id = pg_temp.did(1);   -- G01's pool now resolves to NULL = HR
select pg_temp.enq(0, pg_temp.ch3());
select is(pg_temp.cnt('expired_on_duty'), 0::bigint, 'O23. the pool answer flipping to HR between two same-day runs does not notify HR as well (key is person + day, not pool)');
rollback to savepoint o5;

-- issue 2528 item 2: a same-day on-duty row that ended failed / suppressed (member kept) is the day's attempt
savepoint o6;
select pg_temp.enq(0, pg_temp.ch3());
update public.doc201_licence_notice_outbox set state = 'failed' where stage = 'expired_on_duty' and id > current_setting('pgtap.after')::bigint;
select pg_temp.enq(0, pg_temp.ch3());
select is(pg_temp.cnt('expired_on_duty'), 0::bigint, 'O24. a same-day on-duty row that ended failed is not queued again by a further run that day');
select pg_temp.enq(1, pg_temp.ch3());
select is(pg_temp.cnt('expired_on_duty', 'supervisor', 'in_app'), 2::bigint, 'O25. ... and the next PHT day notifies again');
select is(pg_temp.sn('expired_on_duty', 'supervisor', 'in_app'), 'supervisor:expired_on_duty:in_app:sA1@A [G01,G02] | supervisor:expired_on_duty:in_app:sA2@A [G01,G02]',
          'O25b. ... and the guard whose row failed is in that batch (G02 alone would also make two rows: a failed row must not block the person for good)');
rollback to savepoint o6;

savepoint o7;
select pg_temp.enq(0, pg_temp.ch3());
update public.doc201_licence_notice_outbox set state = 'suppressed', suppressed_reason = 'ineligible' where stage = 'expired_on_duty' and id > current_setting('pgtap.after')::bigint;
update public.doc201_licence_notice_members set dropped_reason = 'ineligible'
 where outbox_id in (select id from public.doc201_licence_notice_outbox where stage = 'expired_on_duty' and id > current_setting('pgtap.after')::bigint);
select pg_temp.enq(0, pg_temp.ch3());
select is(pg_temp.cnt('expired_on_duty', 'supervisor', 'in_app'), 2::bigint, 'O26. a row suppressed because the re-check DROPPED the member does not count as the day''s attempt');
rollback to savepoint o7;

-- a suppressed row with the member KEPT (registry_off / no_email: only the outbox row changes) is the day's attempt too
savepoint o8;
select pg_temp.enq(0, pg_temp.ch3());
update public.doc201_licence_notice_outbox set state = 'suppressed', suppressed_reason = 'registry_off' where stage = 'expired_on_duty' and id > current_setting('pgtap.after')::bigint;
select pg_temp.enq(0, pg_temp.ch3());
select is(pg_temp.cnt('expired_on_duty'), 0::bigint, 'O27. a same-day on-duty row suppressed with its member kept (registry_off) is not queued again by a further run that day');
rollback to savepoint o8;

-- a failed row dated in the FUTURE (a wrong-date caller) is not an attempt of today: the real-date sweep must still notify
savepoint o9;
select pg_temp.enq(30, pg_temp.ch3());
update public.doc201_licence_notice_outbox set state = 'failed' where stage = 'expired_on_duty' and id > current_setting('pgtap.after')::bigint;
select pg_temp.enq(0, pg_temp.ch3());
select is(pg_temp.cnt('expired_on_duty', 'supervisor', 'in_app'), 2::bigint, 'O28. a failed on-duty row batch-dated in the future does not silence the person on the real-date sweep');
rollback to savepoint o9;

-- issue 2538: the daily on-duty notice is held only by a row of TODAY (or later); an older day's retrying row neither mutes the person nor keeps a stale pool.
-- deliver_except: delivers every due row as the runner would, except the email row of p_user, which is verified (frozen) and then reported as a send failure (retry).
create function pg_temp.deliver_except(p_day int, p_user uuid) returns void language plpgsql as $$
declare r record; v_members uuid[]; v jsonb; v_to text; d date := pg_temp.t0() + p_day;
begin
  for r in select * from public.doc201_licence_notice_claim(500, null) loop
    select coalesce(array_agg(vm.employee_id), '{}') into v_members from public.doc201_licence_notice_valid_members(r.id, d) vm where vm.valid;
    if r.channel = 'in_app' then
      perform public.doc201_licence_notice_deliver_in_app(r.id, r.claim_token, 'Title ' || r.id, 'Body', '/dashboard/documents', v_members, d);
    else
      select email into v_to from public.profiles where id = r.recipient_user_id;
      v := public.doc201_licence_notice_verify_claim(r.id, r.claim_token, v_members,
             jsonb_build_object('to', v_to, 'from', 'noreply@pgtap.invalid', 'subject', 'S', 'html', '<p>x</p>'), d);
      if v ->> 'status' = 'ok' then
        perform public.doc201_licence_notice_email_result(r.id, r.claim_token, case when r.recipient_user_id = p_user then 'retry' else 'sent' end,
                                                          case when r.recipient_user_id = p_user then 'send_failed' end, d);
      end if;
    end if;
  end loop;
end $$;
-- the day-0 on-duty email row of one recipient as text: state:suppressed_reason [members; -reason = dropped]
create function pg_temp.day0_email(p_user uuid) returns text language sql stable as $$
  select o.state || ':' || coalesce(o.suppressed_reason, '') || ' [' ||
         coalesce((select string_agg(pg_temp.lb(m.employee_id) || coalesce('-' || m.dropped_reason, ''), ',' order by pg_temp.lb(m.employee_id))
                     from public.doc201_licence_notice_members m where m.outbox_id = o.id), '') || ']'
    from public.doc201_licence_notice_outbox o
   where o.stage = 'expired_on_duty' and o.channel = 'email' and o.recipient_user_id = p_user and o.batch_day = pg_temp.t0() $$;

-- day 1: everything delivered except sA2's email (retry, frozen). Day 2: S1 and S2 must both get the day-2 notice (before: the person was held by the retrying row, nobody heard)
savepoint p1;
select pg_temp.enq(0, pg_temp.ch3());
select pg_temp.deliver_except(0, pg_temp.uid(2));
select is(pg_temp.day0_email(pg_temp.uid(2)), 'pending: [G01]', 'O29a. setup: sA2''s day-1 email is back in pending (frozen request) and still holds G01');
select pg_temp.enq(1, pg_temp.ch3());
select is((select count(*) from public.doc201_licence_notice_members m join public.doc201_licence_notice_outbox o on o.id = m.outbox_id
            where o.id > current_setting('pgtap.after')::bigint and o.stage = 'expired_on_duty' and o.recipient_role = 'supervisor' and m.employee_id = pg_temp.eid(1)),
          4::bigint, 'O29. day 2: G01 is in the new on-duty notice of both supervisors, in-app and email, although one email of day 1 is still retrying');
select is(pg_temp.day0_email(pg_temp.uid(2)), 'suppressed:superseded [G01-superseded]',
          'O30. ... and the retrying day-1 row, whose only member is covered by the new notice, is retired (member and row superseded) so it cannot send a stale second mail');
rollback to savepoint p1;

-- a still-valid second member of the retrying row that is NOT picked today keeps the row alive (G02 was already notified today by another row)
savepoint p2;
select pg_temp.redate(2, -2);
select pg_temp.enq(0, pg_temp.ch3());
select pg_temp.deliver_except(0, pg_temp.uid(2));
update public.doc201_licence_notice_members set delivered_day = pg_temp.t0() + 1 where employee_id = pg_temp.eid(2) and stage = 'expired_on_duty' and delivered_day is not null;
select pg_temp.enq(1, pg_temp.ch3());
select is(pg_temp.day0_email(pg_temp.uid(2)), 'pending: [G01-superseded,G02]',
          'O31. only the member the new notice covers is superseded; the row stays pending for the member that is not picked today');
rollback to savepoint p2;

-- the person's pool changes on day 1 (no reachable supervisor any more): HR must hear on day 2, not on day 3
savepoint p3;
select pg_temp.enq(0, pg_temp.ch3());
select pg_temp.deliver_except(0, pg_temp.uid(2));
delete from public.detachment_supervisors where detachment_id = pg_temp.did(1);
select pg_temp.enq(1, pg_temp.ch3());
select is((select count(*) from public.doc201_licence_notice_members m join public.doc201_licence_notice_outbox o on o.id = m.outbox_id
            where o.id > current_setting('pgtap.after')::bigint and o.stage = 'expired_on_duty' and o.recipient_role = 'hr' and o.channel = 'in_app' and m.employee_id = pg_temp.eid(1)),
          1::bigint, 'O32. the new pool (HR) is notified on day 2 although the old pool''s email of day 1 is still retrying');
rollback to savepoint p3;

-- a row a worker holds (sending) is never touched by the retire step
savepoint p4;
select pg_temp.enq(0, pg_temp.ch3());
select count(*) from public.doc201_licence_notice_claim(500, null);
select pg_temp.enq(1, pg_temp.ch3());
select is((select count(*) from public.doc201_licence_notice_members m join public.doc201_licence_notice_outbox o on o.id = m.outbox_id
            where o.stage = 'expired_on_duty' and o.batch_day = pg_temp.t0() and (m.dropped_reason is not null or o.state <> 'sending')),
          0::bigint, 'O33. day-1 rows in sending are left alone: no member superseded, no state changed');
rollback to savepoint p4;

-- a day-1 row whose worker died mid-delivery (sending, 15-minute lease expired) is reclaimed by the claim: it must be retired by the day-2 enqueue, or the
-- supervisor gets yesterday's row AND today's row in the same sweep
savepoint p6;
select pg_temp.enq(0, pg_temp.ch3());
select count(*) from public.doc201_licence_notice_claim(500, null);
update public.doc201_licence_notice_outbox set claimed_at = now() - interval '20 minutes' where stage = 'expired_on_duty' and batch_day = pg_temp.t0() and state = 'sending';
select pg_temp.enq(1, pg_temp.ch3());
select is((select count(*) from public.doc201_licence_notice_claim(500, null) c
            join public.doc201_licence_notice_outbox o on o.id = c.id
            where o.batch_day = pg_temp.t0() + 1 and c.stage = 'expired_on_duty' and c.channel = 'email' and c.recipient_user_id = pg_temp.uid(2) and exists (
                  select 1 from public.doc201_licence_notice_members m where m.outbox_id = c.id and m.employee_id = pg_temp.eid(1) and m.dropped_reason is null)),
          1::bigint, 'O38. an expired day-1 lease is retired by the day-2 enqueue: the supervisor has exactly one deliverable on-duty email for the guard, not two');
select is(pg_temp.day0_email(pg_temp.uid(2)), 'suppressed:superseded [G01-superseded]',
          'O38a. ... the one deliverable is the day-2 notice: the day-1 row of the expired lease is the retired one (not the day-2 enqueue swallowed by an old sending row)');
rollback to savepoint p6;

-- ... but a LIVE lease still holds the person (a worker is delivering the day-1 row right now): no second notice for them
savepoint p7;
select pg_temp.enq(0, pg_temp.ch3());
select count(*) from public.doc201_licence_notice_claim(500, null);
select pg_temp.enq(1, pg_temp.ch3());
select is((select count(*) from public.doc201_licence_notice_members m join public.doc201_licence_notice_outbox o on o.id = m.outbox_id
            where o.id > current_setting('pgtap.after')::bigint and o.stage = 'expired_on_duty' and m.employee_id = pg_temp.eid(1)),
          0::bigint, 'O39. a day-1 row whose lease is still live keeps holding the person: no day-2 row for them yet');
rollback to savepoint p7;

-- retiring the last member suppresses the row, and the enqueue result counts it
savepoint p8;
select pg_temp.enq(0, pg_temp.ch3());
select pg_temp.deliver_except(0, pg_temp.uid(2));
select is((public.doc201_licence_notice_enqueue(pg_temp.t0() + 1, pg_temp.ch3()) ->> 'suppressed_rows')::int, 1,
          'O40. the superseded row is counted in suppressed_rows');
rollback to savepoint p8;

-- a FROZEN (email_payload set) older-day on-duty row with an expired lease is invisible to the re-check pass and to hist, yet claim can renew its lease while
-- the day-2 enqueue is running: the enqueue must row-lock it (FOR UPDATE, blocking) before it judges hist, or both emails go out. A pgTAP file has one session (the
-- two-session races live in scripts/sql-arms/), so this reads the lock itself with pgrowlocks (a lock this transaction holds is listed). Nobody is picked on day 2 here (every member is
-- marked delivered today), so the retire loop does not touch the row and only the new lock can explain a FOR UPDATE on it. This catches the lock being missing; the
-- interleaving itself (a claim renewing the lease while the enqueue runs) needs two sessions: scripts/sql-arms/20261231100300-licence-onduty-notice-hold-race.mjs.
savepoint p9;
create extension if not exists pgrowlocks schema extensions;
select pg_temp.enq(0, pg_temp.ch3());
select pg_temp.deliver_except(0, pg_temp.uid(2));
update public.doc201_licence_notice_outbox set state = 'sending', claimed_at = now() - interval '20 minutes'
 where stage = 'expired_on_duty' and channel = 'email' and recipient_user_id = pg_temp.uid(2) and batch_day = pg_temp.t0() and email_payload is not null;
update public.doc201_licence_notice_members set delivered_at = coalesce(delivered_at, now()), delivered_day = pg_temp.t0() + 1 where stage = 'expired_on_duty';
select ok(not exists (select 1 from extensions.pgrowlocks('public.doc201_licence_notice_outbox') r
                where r.locked_row = (select o.ctid from public.doc201_licence_notice_outbox o
                                       where o.stage = 'expired_on_duty' and o.channel = 'email' and o.recipient_user_id = pg_temp.uid(2) and o.batch_day = pg_temp.t0() and o.email_payload is not null)
                  and array_to_string(r.modes, ',') like '%For Update%'),
          'O41a. setup: the frozen day-1 row is not FOR UPDATE locked before the day-2 enqueue');
select pg_temp.enq(1, pg_temp.ch3());
select ok(exists (select 1 from extensions.pgrowlocks('public.doc201_licence_notice_outbox') r
                where r.locked_row = (select o.ctid from public.doc201_licence_notice_outbox o
                                       where o.stage = 'expired_on_duty' and o.channel = 'email' and o.recipient_user_id = pg_temp.uid(2) and o.batch_day = pg_temp.t0() and o.email_payload is not null)
                  and array_to_string(r.modes, ',') like '%For Update%'),
          'O41. the day-2 enqueue row-locks (FOR UPDATE) a frozen older-day on-duty row with an expired lease, so a concurrent claim cannot renew it mid-enqueue');
rollback to savepoint p9;

-- the new reason is allowed in both CHECKs, an unknown one is still refused
savepoint p5;
select pg_temp.enq(0, pg_temp.ch3());
select lives_ok($$update public.doc201_licence_notice_members set dropped_reason = 'superseded'
                   where outbox_id = (select min(id) from public.doc201_licence_notice_outbox where id > current_setting('pgtap.after')::bigint and stage = 'expired_on_duty')$$,
                'O34. a member may be dropped as superseded');
select throws_ok($$update public.doc201_licence_notice_members set dropped_reason = 'bogus'
                   where outbox_id = (select min(id) from public.doc201_licence_notice_outbox where id > current_setting('pgtap.after')::bigint and stage = 'expired_on_duty')$$,
                '23514', null, 'O35. an unknown drop reason is still refused');
select lives_ok($$update public.doc201_licence_notice_outbox set state = 'suppressed', suppressed_reason = 'superseded'
                   where id = (select min(id) from public.doc201_licence_notice_outbox where id > current_setting('pgtap.after')::bigint and stage = 'expired_on_duty')$$,
                'O36. a row may be suppressed as superseded');
select throws_ok($$update public.doc201_licence_notice_outbox set state = 'suppressed', suppressed_reason = 'bogus'
                   where id = (select min(id) from public.doc201_licence_notice_outbox where id > current_setting('pgtap.after')::bigint and stage = 'expired_on_duty')$$,
                '23514', null, 'O37. an unknown suppression reason is still refused');
rollback to savepoint p5;

-- pgTAP keeps its own test counter in a table row that ROLLBACK TO SAVEPOINT rolls back (the printed numbers come from a sequence and stay right),
-- so restore it from the sequence before finish() compares it with the plan
select extensions._set('curr_test', (select last_value::int from __tresults___numb_seq));
select * from finish();
rollback;
