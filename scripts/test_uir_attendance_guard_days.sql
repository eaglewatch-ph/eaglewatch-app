-- Run only in a disposable local database AFTER the attendance migration.
-- Fixtures and assertions are rolled back; real RLS is restored before role tests.
\set ON_ERROR_STOP on
begin;
set local session_replication_role = replica;

insert into auth.users (id, email) values
 ('a1000000-0000-0000-0000-000000000001', 'uir-attendance-test@example.invalid');
insert into public.profiles (id, email, roles, status) values
 ('a1000000-0000-0000-0000-000000000001', 'uir-attendance-test@example.invalid', array['sa'], 'active');
insert into public.employees (id, employee_type, status, full_name) values
 ('a2000000-0000-0000-0000-000000000001', 'guard', 'on_duty', 'Attendance fixture');
insert into public.clients (id, name, uirs_required) values
 ('a3000000-0000-0000-0000-000000000001', 'Attendance fixture client', true);
insert into public.detachments (id, name, area, city, client_id) values
 ('a4000000-0000-0000-0000-000000000001', 'Fixture site one', 'NCR', 'Test city', 'a3000000-0000-0000-0000-000000000001'),
 ('a4000000-0000-0000-0000-000000000002', 'Fixture site two', 'Luzon', 'Other city', 'a3000000-0000-0000-0000-000000000001');

create temp table cases (n int primary key, label text, eligible boolean);
insert into cases values
 (1,'live starts plus manual evidence deduplicate',true),
 (2,'deleted-only start without attendance',false),
 (3,'confirmed manual after deleted start',true),
 (4,'unconfirmed manual',false),
 (5,'confirmation predates manual edit',false),
 (6,'manual without editor identity',false),
 (7,'manual without confirmer identity',false),
 (8,'zero hours',false),
 (9,'day-off DTR',false),
 (10,'manual conflicts with live day-off',false),
 (11,'live same-day DS end',true),
 (12,'deleted DS end',false),
 (13,'end does not match DTR time-out',false),
 (14,'orphan overnight end',false),
 (15,'DS duration crosses prior date',false),
 (16,'end at different site',false),
 (17,'manual with no site',false),
 (18,'unconfirmed DTR without independent evidence',false),
 (19,'eligible manual at second site',true),
 (20,'confirmed manual NS uses authoritative work_date',true),
 (21,'confirmed manual without any start',true),
 (22,'live start without DTR',true),
 (23,'absent DTR with old confirmation',false),
 (24,'edited DTR cannot use unconfirmed end fallback',false),
 (25,'NS end passing the same-day duration check is still not date evidence',false),
 (26,'DS end reporting zero hours',false),
 (27,'DS end with null hours_rendered',false);

-- Deleted starts are audit history, never the qualifying evidence.
insert into public.guard_soundoffs
 (guard_id, submitted_by, detachment_id, type, shift, submitted_at, deleted_at)
select 'a2000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001',
 'a4000000-0000-0000-0000-000000000001', 'start', 'DS',
 ((date '2026-01-01' + n - 1) + time '08:00') at time zone 'Asia/Manila',
 case when n in (1,22) then null else '2026-02-01T00:00:00Z'::timestamptz end
from cases where n <> 21;
insert into public.guard_soundoffs
 (guard_id, submitted_by, detachment_id, type, shift, submitted_at)
values ('a2000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001',
 'a4000000-0000-0000-0000-000000000001', 'start', 'DS', '2026-01-01T08:01:00+08'),
 ('a2000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001',
 'a4000000-0000-0000-0000-000000000001', 'day_off', null, '2026-01-10T08:01:00+08');

insert into public.dtr_entries
 (guard_id, detachment_id, work_date, status, hours_worked, hours_rendered, shift,
  manually_edited_at, manually_edited_by, confirmed_at, confirmed_by, time_out)
select 'a2000000-0000-0000-0000-000000000001',
 case when n=17 then null when n=19 then 'a4000000-0000-0000-0000-000000000002'::uuid
 else 'a4000000-0000-0000-0000-000000000001'::uuid end,
 date '2026-01-01' + n - 1,
 case when n=9 then 'day_off' when n=23 then 'absent' else 'present' end,
 case when n=8 then 0 when n in (11,12,13,14,15,16,18,24,25,26,27) then null else 12 end,
 case when n=8 then 0 else 12 end,
 case when n in (14,20,25) then 'NS' else 'DS' end,
 case when n in (11,12,13,14,15,16,18,25,26,27) then null else '2026-02-02T00:00:00Z'::timestamptz end,
 case when n=6 then null else 'a1000000-0000-0000-0000-000000000001'::uuid end,
 case when n in (4,18,24) then null when n=5 then '2026-02-01T00:00:00Z'::timestamptz
 else '2026-02-03T00:00:00Z'::timestamptz end,
 case when n=7 then null else 'a1000000-0000-0000-0000-000000000001'::uuid end,
 ((date '2026-01-01' + n - 1) + case when n in (14,15) then time '06:00' else time '20:00' end)
 at time zone 'Asia/Manila'
from cases where n not in (2,22);

insert into public.guard_soundoffs
 (guard_id, submitted_by, detachment_id, type, shift, submitted_at, hours_rendered, deleted_at)
select d.guard_id, 'a1000000-0000-0000-0000-000000000001',
 case when c.n=16 then 'a4000000-0000-0000-0000-000000000002'::uuid else d.detachment_id end,
 'end', d.shift, d.time_out + case when c.n=13 then interval '1 minute' else interval '0' end,
 case when c.n=25 then 8 when c.n=26 then 0 when c.n=27 then null else 12 end,
 case when c.n=12 then '2026-02-01T00:00:00Z'::timestamptz end
from public.dtr_entries d join cases c on d.work_date=date '2026-01-01'+c.n-1
where d.guard_id='a2000000-0000-0000-0000-000000000001' and c.n in (11,12,13,14,15,16,24,25,26,27);

insert into public.guard_uirs (guard_id, submitted_by, detachment_id, incident_date, review_status)
select 'a2000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001',
 'a4000000-0000-0000-0000-000000000001', '2026-01-03T12:00:00+08'::timestamptz, 'approved'
from generate_series(1,2);

set local session_replication_role = origin;
do $test$
declare r record; actual boolean; j jsonb;
begin
 for r in select * from cases loop
   select exists(select 1 from public.v_uir_guard_attendance
     where guard_id='a2000000-0000-0000-0000-000000000001'
       and report_date=date '2026-01-01'+r.n-1) into actual;
   if actual is distinct from r.eligible then raise exception 'Case %: %',r.n,r.label; end if;
 end loop;
 if (select count(*) from public.v_uir_shortfall_daily
     where guard_id='a2000000-0000-0000-0000-000000000001' and report_date='2026-01-01') <> 1 then
   raise exception 'duplicate starts/manual evidence duplicated compliance';
 end if;
 j := public.uir_stats('{"from":"2026-01-01","to":"2026-01-24","guard":"a2000000-0000-0000-0000-000000000001","keys":["guard_days"]}');
 if j #>> '{guard_days,days}' is distinct from '7'
    or j #>> '{guard_days,ge2}' is distinct from '1' then
   raise exception 'RPC guard-day/count agreement failed: %',j;
 end if;
 if (select count(*) from public.v_uir_shortfall_daily where guard_id='a2000000-0000-0000-0000-000000000001') <> 7 then
   raise exception 'compliance and RPC disagree';
 end if;
 if exists(select 1 from pg_class where oid in ('public.v_uir_guard_attendance'::regclass,'public.v_uir_shortfall_daily'::regclass)
   and not coalesce(reloptions @> array['security_invoker=true'],false)) then
   raise exception 'view lost invoker';
 end if;
 if has_table_privilege('anon','public.v_uir_guard_attendance','SELECT') then raise exception 'anon grant'; end if;
 if (select array_agg(attname::text order by attnum) from pg_attribute
     where attrelid='public.v_uir_shortfall_daily'::regclass and attnum>0 and not attisdropped)
     is distinct from array['guard_id','full_name','guard_code','detachment_id','detachment_name',
       'store_id','store_name','report_date','uir_count','shift','client_id'] then
   raise exception 'compliance column contract changed';
 end if;
 if (select count(*) from pg_indexes where schemaname='public'
     and indexname in ('idx_guard_soundoffs_start_report_date','idx_dtr_entries_present_work_date')) <> 2 then
   raise exception 'attendance indexes missing';
 end if;
 raise notice 'PASS: 27 attendance cases, deduplication, RPC/view agreement, invoker/anon grants';
end $test$;

select set_config('request.jwt.claims','{"sub":"a1000000-0000-0000-0000-000000000001","role":"authenticated"}',true);
set local role authenticated;
do $test$
declare j jsonb;
begin
 j := public.uir_stats('{"from":"2026-01-01","to":"2026-01-24","guard":"a2000000-0000-0000-0000-000000000001","detachment_ids":["a4000000-0000-0000-0000-000000000001"],"keys":["guard_days"]}');
 if j #>> '{guard_days,days}' is distinct from '6' then raise exception 'SA scoped attendance: %',j; end if;
 j := public.uir_stats('{"from":"2026-01-01","to":"2026-01-24","guard":"a2000000-0000-0000-0000-000000000001","detachment_ids":[],"store_ids":[],"keys":["guard_days"]}');
 if j #>> '{guard_days,days}' is distinct from '0' then raise exception 'empty scope: %',j; end if;
 j := public.uir_stats('{"from":"2026-01-01","to":"2026-01-24","guard":"a2000000-0000-0000-0000-000000000001","city":"Other city","keys":["guard_days"]}');
 if j #>> '{guard_days,days}' is distinct from '1' then raise exception 'place filter: %',j; end if;
 j := public.uir_stats('{"from":"2026-01-03","to":"2026-01-03","guard":"a2000000-0000-0000-0000-000000000001","keys":["guard_days"]}');
 if j #>> '{guard_days,days}' is distinct from '1' then raise exception 'PHT date filter: %',j; end if;
 raise notice 'PASS: real authenticated SA role, site scope, empty scope, city and PHT date filters';
end $test$;
reset role;
update public.profiles set status='inactive' where id='a1000000-0000-0000-0000-000000000001';
set local role authenticated;
do $test$
begin
 if exists(select 1 from public.v_uir_guard_attendance where guard_id='a2000000-0000-0000-0000-000000000001') then
   raise exception 'inactive caller bypassed underlying RLS';
 end if;
 raise notice 'PASS: inactive caller sees no attendance through invoker view';
end $test$;
reset role;
rollback;
