-- Proof for the per-client "UIRs required" switch (migration 20270113100600_uir_required_switch, part 1), run by `supabase test db`.
--
-- Under test:
--   * public.uir_day_required_since(store, detachment): NULL = not required or unresolved, '-infinity' = required with a NULL since,
--     else the since date. Client resolution = coalesce(store.client_id, the store's detachment.client_id, the row detachment's client_id).
--     Read under the caller's RLS, so an inactive session gets NULL (a failure here would show every client as "not required" or, worse,
--     count a day an inactive login should not see).
--   * the since trigger (clients_uirs_required_since_guard): the since date is the LATEST switch-on day (Manila), a direct write of the date is
--     ignored (both on an ON client and on an insert with the flag off), an ordinary save keeps NULL / the old date. A failure here lets an
--     admin backdate the switch, or a McDonald's save silently reset its history.
--   * allow/deny: a Clients editor flips the switch on an existing row; an admin-tier session WITHOUT Clients edit is refused (flag
--     transition and insert with the flag ON; a plain rename still works); SA and supervisor sessions change 0 rows. A failure here lets any
--     admin-tier login switch a client OFF and erase its since date and shortfall history.
--   * catalog: both functions SECURITY INVOKER, search_path pinned; anon has no EXECUTE; authenticated + service_role keep it on the helper;
--     the trigger function is not callable by authenticated.
-- The 0-row (no McDonalds) replay path of the backfill is proven by the from-zero migration replay, not here: a migration's DO block cannot
-- be called from a test. Synthetic data only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(38);

-- ---- fixtures (privileged connection) ------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('e1e10000-0000-4000-8000-0000000000a1', 'pgtap-urs-admin@pgtap.invalid',    'authenticated', 'authenticated'),
  ('e1e10000-0000-4000-8000-0000000000a2', 'pgtap-urs-sa@pgtap.invalid',       'authenticated', 'authenticated'),
  ('e1e10000-0000-4000-8000-0000000000a3', 'pgtap-urs-sup@pgtap.invalid',      'authenticated', 'authenticated'),
  ('e1e10000-0000-4000-8000-0000000000a4', 'pgtap-urs-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('e1e10000-0000-4000-8000-0000000000a5', 'pgtap-urs-noedit@pgtap.invalid',   'authenticated', 'authenticated');
-- a1: a Clients editor (super_admin passes master_sheet_can_edit); a5: admin tier but no classification = no Clients edit.
update public.profiles set roles = array['admin','super_admin'], status = 'active' where id = 'e1e10000-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'],      status = 'active'   where id = 'e1e10000-0000-4000-8000-0000000000a5';
update public.profiles set roles = array['sa'],         status = 'active'   where id = 'e1e10000-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['supervisor'], status = 'active'   where id = 'e1e10000-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['admin'],      status = 'inactive' where id = 'e1e10000-0000-4000-8000-0000000000a4';

-- Clients: ON (since NULL, like McDonald's after the backfill), OFF, ON with a since date. Written with the trigger off so the fixture is
-- the state the migration leaves (an ON client with a NULL since); the trigger itself is exercised below.
alter table public.clients disable trigger clients_uirs_required_since_guard;
insert into public.clients (id, name, uirs_required, uirs_required_since) values
  ('e1e10000-0000-4000-8000-0000000c0001', 'pgTAP URS on client',    true,  null),
  ('e1e10000-0000-4000-8000-0000000c0002', 'pgTAP URS off client',   false, null),
  ('e1e10000-0000-4000-8000-0000000c0003', 'pgTAP URS since client', true,  '2026-03-05');
alter table public.clients enable trigger clients_uirs_required_since_guard;

insert into public.detachments (id, name, area, city, client_id) values
  ('e1e10000-0000-4000-8000-0000000000d1', 'PGTAP-URS det on',    'NCR', 'Manila', 'e1e10000-0000-4000-8000-0000000c0001'),
  ('e1e10000-0000-4000-8000-0000000000d2', 'PGTAP-URS det off',   'NCR', 'Manila', 'e1e10000-0000-4000-8000-0000000c0002'),
  ('e1e10000-0000-4000-8000-0000000000d3', 'PGTAP-URS det since', 'NCR', 'Manila', 'e1e10000-0000-4000-8000-0000000c0003'),
  ('e1e10000-0000-4000-8000-0000000000d4', 'PGTAP-URS det none',  'NCR', 'Manila', null);
insert into public.stores (id, name, area, detachment_id, client_id) values
  ('e1e10000-0000-4000-8000-0000000000e1', 'PGTAP-URS store on',    'NCR', 'e1e10000-0000-4000-8000-0000000000d1', null),
  ('e1e10000-0000-4000-8000-0000000000e2', 'PGTAP-URS store off',   'NCR', 'e1e10000-0000-4000-8000-0000000000d2', null),
  ('e1e10000-0000-4000-8000-0000000000e3', 'PGTAP-URS store since', 'NCR', 'e1e10000-0000-4000-8000-0000000000d3', null),
  ('e1e10000-0000-4000-8000-0000000000e4', 'PGTAP-URS store none',  'NCR', 'e1e10000-0000-4000-8000-0000000000d4', null),
  -- a store whose OWN client is OFF under an ON detachment: the store wins (the view's coalesce order)
  ('e1e10000-0000-4000-8000-0000000000e5', 'PGTAP-URS store own off', 'NCR', 'e1e10000-0000-4000-8000-0000000000d1', 'e1e10000-0000-4000-8000-0000000c0002');

-- Rows an UPDATE changed under the current role (RLS filters silently; 0 = denied).
create function pg_temp.upd(p_sql text) returns integer language plpgsql as $f$
declare n integer;
begin execute p_sql; get diagnostics n = row_count; return n; end;
$f$;
grant execute on function pg_temp.upd(text) to public;

-- ---- the helper (privileged: the resolution rule itself) ------------------------------------------------------------------------------
select is(public.uir_day_required_since('e1e10000-0000-4000-8000-0000000000e1', 'e1e10000-0000-4000-8000-0000000000d1'), '-infinity'::date,
  'helper: a store of an ON client with a NULL since is required from the beginning (-infinity)');
select is(public.uir_day_required_since('e1e10000-0000-4000-8000-0000000000e2', 'e1e10000-0000-4000-8000-0000000000d2'), null,
  'helper: a store of an OFF client is NULL (not required)');
select is(public.uir_day_required_since(null, 'e1e10000-0000-4000-8000-0000000000d1'), '-infinity'::date,
  'helper: a row with no store at an ON detachment resolves through the detachment');
select is(public.uir_day_required_since(null, 'e1e10000-0000-4000-8000-0000000000d3'), '2026-03-05'::date,
  'helper: an ON client with a since date returns that date');
select is(public.uir_day_required_since('e1e10000-0000-4000-8000-0000000000e3', null), '2026-03-05'::date,
  'helper: a row with no detachment resolves through the store''s own detachment');
select is(public.uir_day_required_since('e1e10000-0000-4000-8000-0000000000e5', 'e1e10000-0000-4000-8000-0000000000d1'), null,
  'helper: the store''s own client wins over the detachment''s (OFF store under an ON detachment is NULL)');
select is(public.uir_day_required_since(null, null), null, 'helper: an unresolvable row (no store, no detachment) is NULL, not required');
select is(public.uir_day_required_since('e1e10000-0000-4000-8000-0000000000e4', 'e1e10000-0000-4000-8000-0000000000d4'), null,
  'helper: a store and detachment with no client is NULL, not required');

-- ---- the helper under real sessions --------------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"e1e10000-0000-4000-8000-0000000000a2"}', true);
select is(public.uir_day_required_since('e1e10000-0000-4000-8000-0000000000e1', 'e1e10000-0000-4000-8000-0000000000d1'), '-infinity'::date,
  'helper as an active SA session: resolves the ON client');
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"e1e10000-0000-4000-8000-0000000000a4"}', true);
select is(public.uir_day_required_since('e1e10000-0000-4000-8000-0000000000e1', 'e1e10000-0000-4000-8000-0000000000d1'), null,
  'helper as an INACTIVE authenticated session: NULL (it reads stores/detachments/clients under the caller''s RLS)');
reset role;

-- ---- v_uir_shortfall_daily writes the same rule out as direct client joins (20270312110100; fixtures still as inserted) ------------------
-- A failure here adds or drops a guard-day on the compliance boards: the store's client no longer decides first, or the view and
-- uir_required_since_map drift apart.
insert into public.stores (id, name, area, detachment_id, client_id) values
  ('e1e10000-0000-4000-8000-0000000000e6', 'PGTAP-URS store own on', 'NCR', 'e1e10000-0000-4000-8000-0000000000d2', 'e1e10000-0000-4000-8000-0000000c0001');
insert into public.employees (id, employee_type)
select ('e1e10000-0000-4000-8000-00000000f00' || n)::uuid, 'guard' from generate_series(1, 4) n;
set local session_replication_role = replica;
insert into public.guard_soundoffs (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at) values
  -- f001: own client ON under an OFF detachment. f002: own client OFF under an ON detachment. f003: a store that resolves no client, ON row detachment.
  ('e1e10000-0000-4000-8000-00000000f001', 'e1e10000-0000-4000-8000-0000000000a1', 'e1e10000-0000-4000-8000-0000000000e6', 'e1e10000-0000-4000-8000-0000000000d2', 'DS', 'start', '2026-03-10 09:00+08'),
  ('e1e10000-0000-4000-8000-00000000f002', 'e1e10000-0000-4000-8000-0000000000a1', 'e1e10000-0000-4000-8000-0000000000e5', 'e1e10000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-10 09:00+08'),
  ('e1e10000-0000-4000-8000-00000000f003', 'e1e10000-0000-4000-8000-0000000000a1', 'e1e10000-0000-4000-8000-0000000000e4', 'e1e10000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-10 09:00+08');
-- f004: every fixture store (and none) with every fixture detachment (and none), the day before and the day of the since date
insert into public.guard_soundoffs (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
select 'e1e10000-0000-4000-8000-00000000f004', 'e1e10000-0000-4000-8000-0000000000a1', s.id, d.id, 'DS', 'start', t.ts
from (select id from public.stores where id::text like 'e1e10000%' union all select null) s
cross join (select id from public.detachments where id::text like 'e1e10000%' union all select null) d
cross join (values ('2026-03-04 09:00+08'::timestamptz), ('2026-03-05 09:00+08'::timestamptz)) t(ts);
set local session_replication_role = origin;

select results_eq(
  $$select guard_id from public.v_uir_shortfall_daily
     where guard_id between 'e1e10000-0000-4000-8000-00000000f001' and 'e1e10000-0000-4000-8000-00000000f003' order by guard_id$$,
  $$values ('e1e10000-0000-4000-8000-00000000f001'::uuid), ('e1e10000-0000-4000-8000-00000000f003'::uuid)$$,
  'view: the store''s own client decides (ON under an OFF detachment counts, OFF under an ON one does not); with no store client the row''s detachment decides');
select is((
  with by_map as (
    select distinct a.guard_id, a.store_id, a.detachment_id, a.shift, a.report_date
    from public.v_uir_guard_attendance a
    left join public.uir_required_since_map() rs on rs.store_id = a.store_id
    left join public.uir_required_since_map() rd on rd.detachment_id = a.detachment_id
    where a.guard_id::text like 'e1e10000%'
      and (case when rs.store_id is not null then rs.since else rd.since end) <= a.report_date
  ), by_view as (
    select guard_id, store_id, detachment_id, shift, report_date from public.v_uir_shortfall_daily where guard_id::text like 'e1e10000%'
  )
  select count(*)::int from (
    (select * from by_map except select * from by_view) union all (select * from by_view except select * from by_map)
  ) diff),
  0, 'view: the same guard-days as the uir_required_since_map joins, for every store / detachment pair of the fixture');

-- ---- the trigger (privileged connection; today = Manila today) -----------------------------------------------------------------------
-- Insert: since = Manila today when the flag is true, else NULL, whatever date was supplied.
insert into public.clients (id, name, uirs_required, uirs_required_since) values
  ('e1e10000-0000-4000-8000-0000000c0010', 'pgTAP URS ins on',  true,  '2020-01-01'),
  ('e1e10000-0000-4000-8000-0000000c0011', 'pgTAP URS ins off', false, '2020-01-01');
select is((select uirs_required_since from public.clients where id = 'e1e10000-0000-4000-8000-0000000c0010'), (now() at time zone 'Asia/Manila')::date,
  'trigger: an insert with the flag ON gets Manila today, not the supplied date');
select is((select uirs_required_since from public.clients where id = 'e1e10000-0000-4000-8000-0000000c0011'), null,
  'trigger: an insert with a since value but the flag OFF stores NULL (Review Focus 1)');

-- OFF -> ON = today
update public.clients set uirs_required = true where id = 'e1e10000-0000-4000-8000-0000000c0002';
select is((select uirs_required_since from public.clients where id = 'e1e10000-0000-4000-8000-0000000c0002'), (now() at time zone 'Asia/Manila')::date,
  'trigger: OFF -> ON sets since to Manila today');
-- ON -> OFF = NULL
update public.clients set uirs_required = false where id = 'e1e10000-0000-4000-8000-0000000c0002';
select is((select uirs_required_since from public.clients where id = 'e1e10000-0000-4000-8000-0000000c0002'), null,
  'trigger: ON -> OFF clears since');
-- ON again = today (the latest switch-on day, not the first)
update public.clients set uirs_required = true where id = 'e1e10000-0000-4000-8000-0000000c0002';
select is((select uirs_required_since from public.clients where id = 'e1e10000-0000-4000-8000-0000000c0002'), (now() at time zone 'Asia/Manila')::date,
  'trigger: ON again after an OFF is today (the latest switch-on day)');
-- a date-only write on an ON client is ignored (the flag is unchanged)
update public.clients set uirs_required_since = '2020-01-01' where id = 'e1e10000-0000-4000-8000-0000000c0003';
select is((select uirs_required_since from public.clients where id = 'e1e10000-0000-4000-8000-0000000c0003'), '2026-03-05'::date,
  'trigger: a direct write of uirs_required_since on an ON client keeps the old date (no backdating)');
-- a date-only write on an OFF client is ignored too
update public.clients set uirs_required_since = '2020-01-01' where id = 'e1e10000-0000-4000-8000-0000000c0011';
select is((select uirs_required_since from public.clients where id = 'e1e10000-0000-4000-8000-0000000c0011'), null,
  'trigger: a direct write of uirs_required_since on an OFF client stays NULL');
-- an ordinary save of an ON client with a NULL since keeps NULL (McDonald's after the backfill)
update public.clients set name = 'pgTAP URS on client (renamed)' where id = 'e1e10000-0000-4000-8000-0000000c0001';
select is((select uirs_required_since from public.clients where id = 'e1e10000-0000-4000-8000-0000000c0001'), null,
  'trigger: an ordinary update of an ON client with a NULL since keeps it NULL (McDonald''s history survives a save)');
select is((select public.uir_day_required_since('e1e10000-0000-4000-8000-0000000000e1', 'e1e10000-0000-4000-8000-0000000000d1')), '-infinity'::date,
  'trigger: ... and the helper still says required from the beginning');

-- ---- allow / deny on an existing row ---------------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"e1e10000-0000-4000-8000-0000000000a1"}', true);
select is(pg_temp.upd('update public.clients set uirs_required = true where id = ''e1e10000-0000-4000-8000-0000000c0011'''), 1,
  'allow: a Clients editor flips the switch on an existing client');
select is((select uirs_required_since from public.clients where id = 'e1e10000-0000-4000-8000-0000000c0011'), (now() at time zone 'Asia/Manila')::date,
  'allow: ... and the trigger stamped today under that session');
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"e1e10000-0000-4000-8000-0000000000a5"}', true);
select is(pg_temp.upd('update public.clients set uirs_required = false where id = ''e1e10000-0000-4000-8000-0000000c0001'''), 0,
  'deny: an admin-tier session without Clients edit cannot switch a client OFF (the clients UPDATE policy hides the row since #2798)');
select throws_ok('insert into public.clients (id, name, uirs_required) values (''e1e10000-0000-4000-8000-0000000c0020'', ''pgTAP URS refused'', true)', '42501', null,
  'deny: an admin-tier session without Clients edit cannot insert a client with the switch ON');
select is(pg_temp.upd('update public.clients set name = ''pgTAP URS on client (noedit)'' where id = ''e1e10000-0000-4000-8000-0000000c0001'''), 0,
  'deny: the same session cannot save other client fields either (the Clients edit right gates every column since #2798)');
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"e1e10000-0000-4000-8000-0000000000a2"}', true);
select is(pg_temp.upd('update public.clients set uirs_required = true where id = ''e1e10000-0000-4000-8000-0000000c0001'''), 0,
  'deny: an SA session changes 0 rows');
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"e1e10000-0000-4000-8000-0000000000a3"}', true);
select is(pg_temp.upd('update public.clients set uirs_required = false where id = ''e1e10000-0000-4000-8000-0000000c0001'''), 0,
  'deny: a supervisor session changes 0 rows');
reset role;
select is((select uirs_required from public.clients where id = 'e1e10000-0000-4000-8000-0000000c0001'), true, 'deny: ... and the ON client stays ON');

-- ---- catalog ---------------------------------------------------------------------------------------------------------------------------
select ok(not (select prosecdef from pg_proc where oid = 'public.uir_day_required_since(uuid,uuid)'::regprocedure)
      and (select provolatile from pg_proc where oid = 'public.uir_day_required_since(uuid,uuid)'::regprocedure) = 's'
      and (select proconfig from pg_proc where oid = 'public.uir_day_required_since(uuid,uuid)'::regprocedure) = array['search_path=public'],
  'helper is SECURITY INVOKER, STABLE, search_path=public');
select ok(not (select prosecdef from pg_proc where oid = 'public.clients_uirs_required_since_guard()'::regprocedure)
      and (select proconfig from pg_proc where oid = 'public.clients_uirs_required_since_guard()'::regprocedure) = array['search_path=public'],
  'trigger function is SECURITY INVOKER with search_path=public');
select ok(not has_function_privilege('anon', 'public.uir_day_required_since(uuid,uuid)', 'execute'), 'anon has no EXECUTE on the helper');
select ok(has_function_privilege('authenticated', 'public.uir_day_required_since(uuid,uuid)', 'execute')
      and has_function_privilege('service_role', 'public.uir_day_required_since(uuid,uuid)', 'execute'), 'authenticated and service_role keep EXECUTE on the helper');
select ok(not has_function_privilege('authenticated', 'public.clients_uirs_required_since_guard()', 'execute')
      and not has_function_privilege('anon', 'public.clients_uirs_required_since_guard()', 'execute'),
  'the trigger function has no EXECUTE for authenticated or anon');
select ok(exists (select 1 from pg_trigger t where t.tgrelid = 'public.clients'::regclass and t.tgname = 'clients_uirs_required_since_guard'
                    and t.tgtype & 2 = 2 and t.tgtype & 4 = 4 and t.tgtype & 16 = 16 and not t.tgisinternal),
  'the trigger is BEFORE INSERT OR UPDATE (not OF a column, so date-only writes are caught)');
select ok((select a.attnotnull and pg_get_expr(d.adbin, d.adrelid) = 'false' from pg_attribute a join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
            where a.attrelid = 'public.clients'::regclass and a.attname = 'uirs_required')
      and (select not a.attnotnull from pg_attribute a where a.attrelid = 'public.clients'::regclass and a.attname = 'uirs_required_since'),
  'clients.uirs_required is boolean NOT NULL default false; uirs_required_since is a nullable date');

-- ---- uir_required_since_map: the set form the readers hash-join must decide exactly like the helper ----------------------------------------
-- A failure here makes the views / by-guard / by-day disagree with the single-row decision (e.g. an OFF store under an ON detachment counted).
select is((select count(*)::int from (
             select s.id as sid, d.id as did from public.stores s cross join public.detachments d where s.id::text like 'e1e10000%' and d.id::text like 'e1e10000%'
             union all select s.id, null from public.stores s where s.id::text like 'e1e10000%'
             union all select null, d.id from public.detachments d where d.id::text like 'e1e10000%'
             union all select null, null
           ) p
           where public.uir_day_required_since(p.sid, p.did) is distinct from (
             select case when exists (select 1 from public.uir_required_since_map() m where m.store_id = p.sid) then
                           (select m.since from public.uir_required_since_map() m where m.store_id = p.sid)
                         else (select m.since from public.uir_required_since_map() m where m.detachment_id = p.did) end)),
  0, 'the map decides every store / detachment pair of the fixture (incl. NULLs and an OFF store under an ON detachment) exactly like the helper');
select ok(not has_function_privilege('anon', 'public.uir_required_since_map()', 'execute')
      and has_function_privilege('authenticated', 'public.uir_required_since_map()', 'execute')
      and has_function_privilege('service_role', 'public.uir_required_since_map()', 'execute')
      and (select not prosecdef and provolatile = 's' and proconfig = array['search_path=public'] from pg_proc where oid = 'public.uir_required_since_map()'::regprocedure),
  'the map is SECURITY INVOKER, STABLE, search_path=public; anon has no EXECUTE, authenticated and service_role do');

select * from finish();
rollback;
