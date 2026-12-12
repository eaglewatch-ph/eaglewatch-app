-- Proof for migration 20261125130000_uir_stats_dow_duty_day (issue #2010 + the g_all follow-up), run by `supabase test db`.
--
-- Bug: with `dow` set, uir_stats cut the guard-day INPUT by the INCIDENT's Manila weekday, but a guard-day is a DUTY day. A Wednesday
-- night shift's UIRs filed Thursday 02:00 (incident weekday 4) were lost under dow = 3, and the Tuesday night's UIRs (filed Wednesday
-- 02:00, incident weekday 3) came back but moved to Tuesday, so the Wednesday guard-day showed 0 of 2. The "below two a day" board
-- (g_all) had the same symptom, and at window edges even without dow, because it took n from the incident-cut rows.
--
-- Fixture (synthetic): g1 works night shifts on Tue 2026-06-09 and Wed 2026-06-10, each followed by two UIRs at 02:00 / 03:00 the next
-- morning; g2 works five Wednesday night shifts with two UIRs each the next morning (the F2 case); g3 is a genuinely low filer (five
-- Wednesday day shifts, one UIR).
begin;
create extension if not exists pgtap with schema extensions;
select plan(15);

insert into auth.users (id, email, aud, role) values
  ('d8d70000-0000-4000-8000-0000000000a1', 'pgtap-dow-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'd8d70000-0000-4000-8000-0000000000a1';
-- UIRs-required switch (PR C): the fixture's detachments belong to a REQUIRED client with a NULL since (counts from the beginning, like McDonald's), so these
-- historical dates still count. Written with the since trigger off, inside the test transaction.
alter table public.clients disable trigger clients_uirs_required_since_guard;
insert into public.clients (id, name, uirs_required) values ('d8d70000-0000-4000-8000-000000000c01', 'pgTAP DOW fixture client', true);
alter table public.clients enable trigger clients_uirs_required_since_guard;
insert into public.detachments (id, name, area, city, client_id) values ('d8d70000-0000-4000-8000-0000000000d1', 'PGTAP-DOW det', 'NCR', 'Manila', 'd8d70000-0000-4000-8000-000000000c01');
insert into public.stores (id, name, area, detachment_id) values ('d8d70000-0000-4000-8000-0000000000e1', 'PGTAP-DOW store', 'NCR', 'd8d70000-0000-4000-8000-0000000000d1');
insert into public.employees (id, employee_type)
select ('d8d70000-0000-4000-8000-0000000000' || lpad(to_hex(n), 2, '0'))::uuid, 'guard' from generate_series(1, 3) n;

set local session_replication_role = replica;
-- g1: night shifts Tue 06-09 and Wed 06-10
insert into public.guard_soundoffs (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
select 'd8d70000-0000-4000-8000-000000000001', 'd8d70000-0000-4000-8000-0000000000a1', 'd8d70000-0000-4000-8000-0000000000e1', 'd8d70000-0000-4000-8000-0000000000d1', 'NS', 'start', d
from unnest(array['2026-06-09 20:00+08', '2026-06-10 20:00+08']::timestamptz[]) d;
-- g2: five Wednesday night shifts (05-06 .. 06-03); g3: five Wednesday day shifts on the same days
insert into public.guard_soundoffs (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
select 'd8d70000-0000-4000-8000-000000000002', 'd8d70000-0000-4000-8000-0000000000a1', 'd8d70000-0000-4000-8000-0000000000e1', 'd8d70000-0000-4000-8000-0000000000d1', 'NS', 'start',
       (w.d::text || ' 20:00+08')::timestamptz
from generate_series(0, 28, 7) n, lateral (select (date '2026-05-06' + n) as d) w;
insert into public.guard_soundoffs (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
select 'd8d70000-0000-4000-8000-000000000003', 'd8d70000-0000-4000-8000-0000000000a1', 'd8d70000-0000-4000-8000-0000000000e1', 'd8d70000-0000-4000-8000-0000000000d1', 'DS', 'start',
       (w.d::text || ' 09:00+08')::timestamptz
from generate_series(0, 28, 7) n, lateral (select (date '2026-05-06' + n) as d) w;

insert into public.guard_uirs (guard_id, submitted_by, store_id, detachment_id, incident_date)
select 'd8d70000-0000-4000-8000-000000000001', 'd8d70000-0000-4000-8000-0000000000a1', 'd8d70000-0000-4000-8000-0000000000e1', 'd8d70000-0000-4000-8000-0000000000d1', t
from unnest(array['2026-06-10 02:00+08', '2026-06-10 03:00+08',     -- the Tuesday night: incident weekday 3, duty day Tue
                  '2026-06-11 02:00+08', '2026-06-11 03:00+08']::timestamptz[]) t;   -- the Wednesday night: incident weekday 4, duty day Wed
insert into public.guard_uirs (guard_id, submitted_by, store_id, detachment_id, incident_date)
select 'd8d70000-0000-4000-8000-000000000002', 'd8d70000-0000-4000-8000-0000000000a1', 'd8d70000-0000-4000-8000-0000000000e1', 'd8d70000-0000-4000-8000-0000000000d1',
       ((w.d + 1)::text || ' ' || h)::timestamptz
from generate_series(0, 28, 7) n, lateral (select (date '2026-05-06' + n) as d) w, unnest(array['02:00+08', '03:00+08']) h;
insert into public.guard_uirs (guard_id, submitted_by, store_id, detachment_id, incident_date)
values ('d8d70000-0000-4000-8000-000000000003', 'd8d70000-0000-4000-8000-0000000000a1', 'd8d70000-0000-4000-8000-0000000000e1', 'd8d70000-0000-4000-8000-0000000000d1', '2026-05-13 10:00+08');
set local session_replication_role = origin;

select set_config('request.jwt.claims', '{"role":"authenticated","sub":"d8d70000-0000-4000-8000-0000000000a1"}', true);
set local role authenticated;

-- ---- guard-days under the weekday filter -----------------------------------------------------------------------------------------------
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'guard', 'd8d70000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days',
           (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'guard', 'd8d70000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2'$$,
  $$values ('2', '2')$$, 'no dow: both night shifts are guard-days at 2 (unchanged)');
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'dow', 3, 'guard', 'd8d70000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days',
           (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'dow', 3, 'guard', 'd8d70000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2'$$,
  $$values ('1', '1')$$, 'dow = Wednesday: the Wednesday guard-day counts its Thursday-morning UIRs (2 of 2); the Tuesday night''s UIRs do not move onto it');
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'dow', 2, 'guard', 'd8d70000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days',
           (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'dow', 2, 'guard', 'd8d70000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2'$$,
  $$values ('1', '1')$$, 'dow = Tuesday: the Tuesday guard-day counts the Wednesday-morning UIRs (2 of 2)');
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'dow', 4, 'guard', 'd8d70000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days',
           (public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'dow', 4, 'guard', 'd8d70000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2'$$,
  $$values ('0', '0')$$, 'dow = Thursday: no guard-day (the Thursday-morning UIRs belong to the Wednesday night, not to a Thursday duty day)');
-- window edge with dow set: the period ends on the duty day, its next-morning UIRs come from the next-day arm
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-06-10', 'to', '2026-06-10', 'dow', 3, 'guard', 'd8d70000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days',
           (public.uir_stats(jsonb_build_object('from', '2026-06-10', 'to', '2026-06-10', 'dow', 3, 'guard', 'd8d70000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2'$$,
  $$values ('1', '1')$$, 'window edge, dow = Wednesday, period = that Wednesday: the Thursday 02:00 / 03:00 UIRs still count (next-day arm)');
select results_eq(
  $$select (public.uir_stats(jsonb_build_object('from', '2026-06-09', 'to', '2026-06-09', 'dow', 2, 'guard', 'd8d70000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days',
           (public.uir_stats(jsonb_build_object('from', '2026-06-09', 'to', '2026-06-09', 'dow', 2, 'guard', 'd8d70000-0000-4000-8000-000000000001', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2'$$,
  $$values ('1', '1')$$, 'window edge, dow = Tuesday, period = that Tuesday: the Wednesday 02:00 / 03:00 UIRs count for it');
-- agreement with the shortfall view: ge2 under dow = N is the view's duty days on weekday N with 2 or more UIRs
select results_eq(
  $$select ((public.uir_stats(jsonb_build_object('from', '2026-06-08', 'to', '2026-06-14', 'dow', 3, 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'ge2')::int$$,
  $$select count(*)::int from (select guard_id, report_date from public.v_uir_shortfall_daily
      where report_date between '2026-06-08' and '2026-06-14' and extract(isodow from report_date) = 3 group by 1, 2 having max(uir_count) >= 2) t$$,
  'uir_stats guard_days.ge2 under dow = 3 equals the shortfall view''s Wednesday duty days at 2 or more');

-- ---- "below two a day" (g_all): n follows the duty day too -------------------------------------------------------------------------------
select ok(not exists (select 1 from jsonb_array_elements(public.uir_stats(jsonb_build_object('from', '2026-05-04', 'to', '2026-06-07', 'dow', 3, 'keys', jsonb_build_array('guards')))->'guards'->'below_2') e
                       where e->>'guard_id' = 'd8d70000-0000-4000-8000-000000000002'),
  'dow = Wednesday: the Wednesday-night guard who filed twice every Thursday morning is NOT below two a day');
select ok(not exists (select 1 from jsonb_array_elements(public.uir_stats(jsonb_build_object('from', '2026-05-06', 'to', '2026-06-03', 'keys', jsonb_build_array('guards')))->'guards'->'below_2') e
                       where e->>'guard_id' = 'd8d70000-0000-4000-8000-000000000002'),
  'no dow, last night''s UIRs fall after the period: the same guard is not below two a day either');
select is((select e->>'per_duty_day' from jsonb_array_elements(public.uir_stats(jsonb_build_object('from', '2026-05-04', 'to', '2026-06-07', 'dow', 3, 'keys', jsonb_build_array('guards')))->'guards'->'below_2') e
            where e->>'guard_id' = 'd8d70000-0000-4000-8000-000000000003'), '0.20',
  'control: a real low filer (1 UIR over 5 Wednesday guard-days) is still listed, at 0.20 a duty day');
select ok(exists (select 1 from jsonb_array_elements(public.uir_stats(jsonb_build_object('from', '2026-05-06', 'to', '2026-06-03', 'keys', jsonb_build_array('guards')))->'guards'->'below_2') e
                   where e->>'guard_id' = 'd8d70000-0000-4000-8000-000000000003'),
  'control, no dow: the low filer is listed');

reset role;
-- ---- pins, grants and the installed text -----------------------------------------------------------------------------------------------
select ok((select proconfig @> array['search_path=public', 'plan_cache_mode=force_custom_plan'] and not prosecdef and provolatile = 's'
            from pg_proc where oid = 'public.uir_stats(jsonb)'::regprocedure)
      and has_function_privilege('authenticated', 'public.uir_stats(jsonb)', 'execute') and has_function_privilege('service_role', 'public.uir_stats(jsonb)', 'execute')
      and not has_function_privilege('anon', 'public.uir_stats(jsonb)', 'execute'),
  'uir_stats keeps its pins (search_path, force_custom_plan), INVOKER, STABLE, and its grants (authenticated + service_role, no anon)');
select ok((select position('uir_stats_base(p - ''dow'') b' in prosrc) > 0 and position('v_dow is null' in prosrc) > 0 and position('v_dow is not null' in prosrc) > 0
            and position('extract(isodow from x.duty_date)' in prosrc) > 0 and position('n_duty' in prosrc) > 0
            and position('x.duty_date between v_from_d and v_to_d' in prosrc) > 0 and position('where v_basis not in (''submitted'', ''decided'')' in prosrc) > 0
            from pg_proc where oid = 'public.uir_stats(jsonb)'::regprocedure), 'uir_stats carries the three-arm inp_gd, the duty-day weekday cut and n_duty');

-- ---- UIRs-required switch (PR C): stats keep an OFF client's attendance; only the shortfall view drops it ---------------------------------------
-- The parity assertions above run over the REQUIRED cohort (the fixture client). This guard works only at an OFF client, on a Wednesday outside every
-- parity window: uir_stats must still count the guard-day (the stats are about filing, not about who must file), the view must not.
-- A failure here means the switch leaked into uir_stats (every OFF client's guard-days vanish from the stats cards).
reset role;
insert into public.clients (id, name, uirs_required) values ('d8d70000-0000-4000-8000-000000000c02', 'pgTAP DOW off client', false);
insert into public.detachments (id, name, area, city, client_id) values ('d8d70000-0000-4000-8000-0000000000d9', 'PGTAP-DOW det off', 'NCR', 'Manila', 'd8d70000-0000-4000-8000-000000000c02');
insert into public.employees (id, employee_type) values ('d8d70000-0000-4000-8000-000000000009', 'guard');
set local session_replication_role = replica;
insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  ('d8d70000-0000-4000-8000-000000000009', 'd8d70000-0000-4000-8000-0000000000a1', 'd8d70000-0000-4000-8000-0000000000d9', 'DS', 'start', '2026-06-03 09:00+08');
set local session_replication_role = origin;
select is((select count(*)::int from public.v_uir_shortfall_daily where guard_id = 'd8d70000-0000-4000-8000-000000000009'), 0,
  'the OFF client''s duty day is absent from the shortfall view');
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"d8d70000-0000-4000-8000-0000000000a1"}', true);
select is((public.uir_stats(jsonb_build_object('from', '2026-06-03', 'to', '2026-06-03', 'guard', 'd8d70000-0000-4000-8000-000000000009', 'keys', jsonb_build_array('guard_days')))->'guard_days')->>'days', '1',
  'uir_stats still counts the OFF client''s guard-day (attendance feeds the stats whatever the switch says)');
reset role;

select * from finish();
rollback;
