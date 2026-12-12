-- Proof for the SP visit roll-ups and the today-KPI soundoff fix (migration 20261106120000_sp_visit_rollups_kpi_soundoff). Run by
-- `supabase test db`.
--
-- Under test, on BOTH sa_inspections_sp ('mcdo') and sa_inspections_planet_sports_sp ('planet_sports'):
--   (sp_last_inspected_by_store, the other function migration 20261106120000 added, had no caller and was dropped by migration
--   20261107130000_drop_sp_last_inspected_by_store; its assertions went with it.)
--   * sp_inspection_monthly_scores(p_client, p_since, <same scope>) -> (month, avg_score, scored_count)
--   Behaviour: a dated row counts at its visit START and a late-filed row does not move the max or the month; a legacy row counts at
--   submitted_at; soft-deleted rows and rows without a score are ignored; every scope arm
--   narrows (submitted_by, sa_id, store_id, from, to; from is INCLUSIVE and to is EXCLUSIVE since
--   migration 20261107100000, so a visit exactly on the next duty's Start belongs to the next duty;
--   both bound the visit instant, not the filing time);
--   p_client keeps the two tables apart; the month is the PHT month (a visit at 00:30 PHT on the 1st is that month though UTC says
--   the previous one); the average ignores unscored rows.
--   Roles: SECURITY INVOKER, so RLS applies through the caller: an admin-tier user sees every row, a plain SA only their own even
--   with no p_submitted_by, and cannot widen it by naming someone else; anon is refused (42501).
--   Catalog: not SECURITY DEFINER, empty search_path, EXECUTE = authenticated + service_role only.
--   snapshot_kpis_for_today(): the soundoff compliance KPI no longer counts a soft-deleted soundoff (agrees with
--   snapshot_kpis_for_date); still SECURITY DEFINER with search_path=public and service_role-only EXECUTE. Since migration
--   20261107100000 the KPI is guards started (distinct guard + shift, live start rows) against the authorised posts in demand_snapshots,
--   capped per store; the arms below were rewritten from the old sound-offs / DTR-rows ratio to that definition.
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs, a dedicated 'McDonalds' client row for the KPI arm); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(34);

-- ---- fixtures (privileged connection: no JWT, which the visit-dates guard treats as trusted) -------------------------------------
-- U1 plain SA (record E1), U2 another SA (record E2), UA admin tier.
insert into auth.users (id, email, aud, role) values
  ('f1520000-0000-4000-8000-0000000000a1', 'pgtap-spvr-sa1@pgtap.invalid',   'authenticated', 'authenticated'),
  ('f1520000-0000-4000-8000-0000000000a2', 'pgtap-spvr-sa2@pgtap.invalid',   'authenticated', 'authenticated'),
  ('f1520000-0000-4000-8000-0000000000a3', 'pgtap-spvr-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'], status = 'active' where id in ('f1520000-0000-4000-8000-0000000000a1', 'f1520000-0000-4000-8000-0000000000a2');
-- profiles_elevated_implies_admin: super_admin must carry admin
update public.profiles set roles = array['super_admin', 'admin'], status = 'active' where id = 'f1520000-0000-4000-8000-0000000000a3';
insert into public.employees (id, employee_type, user_id, linked_user_ids) values
  ('f1520000-0000-4000-8000-0000000000e1', 'sa', 'f1520000-0000-4000-8000-0000000000a1', '{}'),
  ('f1520000-0000-4000-8000-0000000000e2', 'sa', 'f1520000-0000-4000-8000-0000000000a2', '{}');
insert into public.detachments (id, name, area, city) values
  ('f1520000-0000-4000-8000-0000000000d1', 'PGTAP-SPVR store 1', 'NCR', 'Manila'),
  ('f1520000-0000-4000-8000-0000000000d2', 'PGTAP-SPVR store 2', 'NCR', 'Manila'),
  ('f1520000-0000-4000-8000-0000000000d3', 'PGTAP-SPVR store 3', 'NCR', 'Manila');

-- One inspection row. p_visit NULL = legacy (inspected_at = p_submitted). Dated: visit_date + start_time (PHT), end = p_visit + p_overnight.
-- p_rating NULL = unscored. overall_score is set to the rating directly because only the Planet Sports table has the score trigger on a
-- replayed schema (sa_inspections_sp's is out-of-band on prod); where the trigger exists it recomputes the same value from bearing_rating.
create function pg_temp.ins(p_tbl text, p_id text, p_store uuid, p_by text, p_sa text, p_visit date, p_start time, p_end time, p_overnight int,
                            p_submitted timestamptz, p_rating int, p_deleted boolean default false)
returns void language plpgsql as $f$
begin
  execute format($q$ insert into public.%I (id, submitted_by, sa_id, store_id, visit_date, end_date, start_time, end_time, submitted_at, bearing_rating, overall_score, deleted_at)
                     values (%L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L) $q$,
    p_tbl, p_id, p_by, p_sa, p_store, p_visit, case when p_visit is null then null else p_visit + p_overnight end, p_start, p_end, p_submitted, p_rating, p_rating,
    case when p_deleted then now() else null end);
end $f$;

-- McDonald's table (S1 = ...d1, S2 = ...d2). inspected_at in brackets.
--   M1 S1 U1/E1 dated 2026-09-01 00:30 PHT [2026-08-31 16:30Z] filed 09-03, rating 3   (UTC month = August, PHT month = September)
--   M2 S1 U1/E1 dated 2026-08-31 23:30 PHT, overnight [2026-08-31 15:30Z] filed 08-31 23:50, rating 5
--   M3 S2 U2/E2 legacy, submitted 2026-09-10 12:00 PHT [= submitted_at], rating 2
--   M4 S1 U1/E1 dated 2026-09-20 09:00 PHT, SOFT-DELETED, rating 5 (would be the S1 max and a September score if it counted)
--   M5 S2 U2/E2 dated 2026-09-15 10:00 PHT [2026-09-15 02:00Z], unscored: the S2 max, filed 09-15
--   M7 S2 U2/E2 dated 2026-09-05 08:00 PHT, filed LATE 2026-09-25 (newest by filing, older by visit), rating 5
--   M8 no store, U1/E1 dated 2026-09-28 09:00 PHT, unscored
select pg_temp.ins('sa_inspections_sp', 'f1520000-0000-4000-8000-000000000101', 'f1520000-0000-4000-8000-0000000000d1', 'f1520000-0000-4000-8000-0000000000a1', 'f1520000-0000-4000-8000-0000000000e1', '2026-09-01', '00:30', '01:30', 0, '2026-09-03 10:00+08', 3);
select pg_temp.ins('sa_inspections_sp', 'f1520000-0000-4000-8000-000000000102', 'f1520000-0000-4000-8000-0000000000d1', 'f1520000-0000-4000-8000-0000000000a1', 'f1520000-0000-4000-8000-0000000000e1', '2026-08-31', '23:30', '00:30', 1, '2026-08-31 23:50+08', 5);
select pg_temp.ins('sa_inspections_sp', 'f1520000-0000-4000-8000-000000000103', 'f1520000-0000-4000-8000-0000000000d2', 'f1520000-0000-4000-8000-0000000000a2', 'f1520000-0000-4000-8000-0000000000e2', null, null, null, 0, '2026-09-10 12:00+08', 2);
select pg_temp.ins('sa_inspections_sp', 'f1520000-0000-4000-8000-000000000104', 'f1520000-0000-4000-8000-0000000000d1', 'f1520000-0000-4000-8000-0000000000a1', 'f1520000-0000-4000-8000-0000000000e1', '2026-09-20', '09:00', '10:00', 0, '2026-09-20 11:00+08', 5, true);
select pg_temp.ins('sa_inspections_sp', 'f1520000-0000-4000-8000-000000000105', 'f1520000-0000-4000-8000-0000000000d2', 'f1520000-0000-4000-8000-0000000000a2', 'f1520000-0000-4000-8000-0000000000e2', '2026-09-15', '10:00', '11:00', 0, '2026-09-15 12:00+08', null);
select pg_temp.ins('sa_inspections_sp', 'f1520000-0000-4000-8000-000000000107', 'f1520000-0000-4000-8000-0000000000d2', 'f1520000-0000-4000-8000-0000000000a2', 'f1520000-0000-4000-8000-0000000000e2', '2026-09-05', '08:00', '09:00', 0, '2026-09-25 09:00+08', 5);
select pg_temp.ins('sa_inspections_sp', 'f1520000-0000-4000-8000-000000000108', null,                                   'f1520000-0000-4000-8000-0000000000a1', 'f1520000-0000-4000-8000-0000000000e1', '2026-09-28', '09:00', '10:00', 0, '2026-09-28 11:00+08', null);
-- Planet Sports table (S1 again, and S3):
--   P1 S1 U1/E1 dated 2026-09-12 09:00 PHT [2026-09-12 01:00Z], rating 5
--   P2 S3 U2/E2 legacy, submitted 2026-10-02 08:00 PHT [2026-10-02 00:00Z], rating 4
--   P3 S3 U2/E2 dated 2026-10-20 09:00 PHT, SOFT-DELETED, rating 1
select pg_temp.ins('sa_inspections_planet_sports_sp', 'f1520000-0000-4000-8000-000000000201', 'f1520000-0000-4000-8000-0000000000d1', 'f1520000-0000-4000-8000-0000000000a1', 'f1520000-0000-4000-8000-0000000000e1', '2026-09-12', '09:00', '10:00', 0, '2026-09-12 11:00+08', 5);
select pg_temp.ins('sa_inspections_planet_sports_sp', 'f1520000-0000-4000-8000-000000000202', 'f1520000-0000-4000-8000-0000000000d3', 'f1520000-0000-4000-8000-0000000000a2', 'f1520000-0000-4000-8000-0000000000e2', null, null, null, 0, '2026-10-02 08:00+08', 4);
select pg_temp.ins('sa_inspections_planet_sports_sp', 'f1520000-0000-4000-8000-000000000203', 'f1520000-0000-4000-8000-0000000000d3', 'f1520000-0000-4000-8000-0000000000a2', 'f1520000-0000-4000-8000-0000000000e2', '2026-10-20', '09:00', '10:00', 0, '2026-10-20 11:00+08', 1, true);

-- Sanity of the fixtures themselves (so a wrong expectation below is the function's fault, not the seed's).
select is((select inspected_at from public.sa_inspections_sp where id = 'f1520000-0000-4000-8000-000000000101'), '2026-08-31 16:30:00+00'::timestamptz, 'fixture M1 inspected_at = its visit start (not the 09-03 filing)');
select is((select overall_score from public.sa_inspections_sp where id = 'f1520000-0000-4000-8000-000000000105'), null, 'fixture M5 is unscored');
select is((select overall_score from public.sa_inspections_sp where id = 'f1520000-0000-4000-8000-000000000101'), 3.0, 'fixture M1 score = its rating');

-- Shorthand for the privileged arms. jsonb timestamps are compared as timestamptz (the text form depends on the session zone).
create function pg_temp.ms(p_client text, p_since timestamptz, p_by uuid default null, p_sa uuid default null, p_store uuid default null,
                           p_from timestamptz default null, p_to timestamptz default null) returns jsonb language sql as
  $$ select coalesce(jsonb_agg(jsonb_build_object('m', month, 'a', avg_score, 'n', scored_count) order by month), '[]'::jsonb)
       from public.sp_inspection_monthly_scores(p_client, p_since, p_by, p_sa, p_store, p_from, p_to) $$;

-- ===== sp_inspection_monthly_scores ================================================================================================
-- the PHT month boundary: M1 starts 00:30 PHT on 09-01 (UTC says August) -> September; M2 starts 23:30 PHT on 08-31 -> August
select is(pg_temp.ms('mcdo', '2026-08-01 00:00+08', p_sa => 'f1520000-0000-4000-8000-0000000000e1'),
          '[{"m":"2026-08","a":5,"n":1},{"m":"2026-09","a":3,"n":1}]'::jsonb,
          'mcdo E1: M1 (00:30 PHT on the 1st) is September, M2 is August; deleted M4 and unscored M8 are out');
-- average, count, unscored excluded, late-filed row counted by its visit month
select is(pg_temp.ms('mcdo', '2026-08-01 00:00+08', p_sa => 'f1520000-0000-4000-8000-0000000000e2'),
          '[{"m":"2026-09","a":3.5,"n":2}]'::jsonb, 'mcdo E2: avg(2, 5) = 3.5 over 2 scored rows; unscored M5 is not in the count or the average');
select is(pg_temp.ms('mcdo', '2026-08-01 00:00+08', p_store => 'f1520000-0000-4000-8000-0000000000d1'),
          '[{"m":"2026-08","a":5,"n":1},{"m":"2026-09","a":3,"n":1}]'::jsonb, 'p_store_id S1');
select is(pg_temp.ms('mcdo', '2026-08-01 00:00+08', p_by => 'f1520000-0000-4000-8000-0000000000a2'),
          '[{"m":"2026-09","a":3.5,"n":2}]'::jsonb, 'p_submitted_by U2');
select is(pg_temp.ms('mcdo', '2026-08-01 00:00+08', p_by => 'f1520000-0000-4000-8000-0000000000a1', p_store => 'f1520000-0000-4000-8000-0000000000d2'),
          '[]'::jsonb, 'scope arms AND together: U1 on S2 -> no rows');
select is(pg_temp.ms('mcdo', '2026-09-01 00:30+08', p_sa => 'f1520000-0000-4000-8000-0000000000e1'),
          '[{"m":"2026-09","a":3,"n":1}]'::jsonb, 'p_since is inclusive (M1 at exactly 09-01 00:30 PHT) and excludes the earlier M2');
select is(pg_temp.ms('mcdo', '2026-08-01 00:00+08', p_sa => 'f1520000-0000-4000-8000-0000000000e1', p_from => '2026-09-01 00:30+08'),
          '[{"m":"2026-09","a":3,"n":1}]'::jsonb, 'p_from is inclusive and on the visit instant');
select is(pg_temp.ms('mcdo', '2026-08-01 00:00+08', p_sa => 'f1520000-0000-4000-8000-0000000000e1', p_to => '2026-08-31 23:31+08'),
          '[{"m":"2026-08","a":5,"n":1}]'::jsonb, 'p_to bounds the visit instant (M2 just before it is in, M1, later, is out)');
select is(pg_temp.ms('mcdo', '2026-08-01 00:00+08', p_sa => 'f1520000-0000-4000-8000-0000000000e1', p_to => '2026-08-31 23:30+08'),
          '[]'::jsonb, 'p_to is EXCLUSIVE: M2 exactly at p_to belongs to the next duty and is out');
select is(pg_temp.ms('mcdo', '2026-08-01 00:00+08', p_sa => 'f1520000-0000-4000-8000-0000000000e1', p_to => '2026-08-31 23:30:01+08'),
          '[{"m":"2026-08","a":5,"n":1}]'::jsonb, 'p_to one second after M2: M2 is in');
select is(pg_temp.ms('mcdo', '2026-08-01 00:00+08', p_sa => 'f1520000-0000-4000-8000-0000000000e2', p_from => '2026-09-20 00:00+08'),
          '[]'::jsonb, 'p_from 09-20: the late-filed M7 (filed 09-25) is not in the window by its filing time');
select is(pg_temp.ms('planet_sports', '2026-08-01 00:00+08', p_sa => 'f1520000-0000-4000-8000-0000000000e1'),
          '[{"m":"2026-09","a":5,"n":1}]'::jsonb, 'planet_sports E1: its own table only');
select is(pg_temp.ms('planet_sports', '2026-08-01 00:00+08', p_sa => 'f1520000-0000-4000-8000-0000000000e2'),
          '[{"m":"2026-10","a":4,"n":1}]'::jsonb, 'planet_sports E2: legacy row at submitted_at (October); soft-deleted P3 ignored');
select is(pg_temp.ms('mcdo', '2026-08-01 00:00+08', p_sa => 'f1520000-0000-4000-8000-0000000000e2') -> 0 -> 'm', '"2026-09"'::jsonb, 'month is a text key');
select is(pg_temp.ms('no-such-client', '2026-08-01 00:00+08', p_sa => 'f1520000-0000-4000-8000-0000000000e1'), '[]'::jsonb, 'an unknown client -> no rows');
select is((select pg_typeof(avg_score)::text from public.sp_inspection_monthly_scores('mcdo', '2026-08-01 00:00+08') limit 1), 'double precision', 'avg_score is double precision (PostgREST returns numeric as a string)');
select is((select pg_typeof(scored_count)::text from public.sp_inspection_monthly_scores('mcdo', '2026-08-01 00:00+08') limit 1), 'integer', 'scored_count is an integer');

-- ===== catalog and grants ==========================================================================================================
select is((select not prosecdef and provolatile = 's' and proconfig = array['search_path=""'] from pg_proc where oid = v.fn::regprocedure), true,
          v.fn || ' is SECURITY INVOKER, STABLE, search_path empty')
  from (values ('public.sp_inspection_monthly_scores(text, timestamptz, uuid, uuid, uuid, timestamptz, timestamptz)')) v(fn);
select is((select array[has_function_privilege('anon', v.fn, 'execute'), has_function_privilege('authenticated', v.fn, 'execute'), has_function_privilege('service_role', v.fn, 'execute')]),
          array[false, true, true], v.fn || ': EXECUTE = authenticated + service_role, not anon')
  from (values ('public.sp_inspection_monthly_scores(text, timestamptz, uuid, uuid, uuid, timestamptz, timestamptz)')) v(fn);
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a where p.oid = v.fn::regprocedure and a.grantee = 0), 0, v.fn || ': no PUBLIC grant')
  from (values ('public.sp_inspection_monthly_scores(text, timestamptz, uuid, uuid, uuid, timestamptz, timestamptz)')) v(fn);

-- ===== real roles ==================================================================================================================
-- Admin tier (UA): every row is visible with no scope at all.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1520000-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select is((select count(*)::int from public.sp_inspection_monthly_scores('mcdo', '2026-08-01 00:00+08') where month = '2026-09' and scored_count >= 3), 1,
          'admin tier: the September roll-up holds at least M1, M3 and M7');
-- Plain SA (U1): only their own rows, through RLS, whatever they pass.
select set_config('request.jwt.claims', '{"sub":"f1520000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select jsonb_agg(jsonb_build_object('m', month, 'a', avg_score, 'n', scored_count) order by month) from public.sp_inspection_monthly_scores('mcdo', '2026-08-01 00:00+08')),
          '[{"m":"2026-08","a":5,"n":1},{"m":"2026-09","a":3,"n":1}]'::jsonb, 'plain SA monthly scores, no scope: only their own scored rows');
select is((select count(*)::int from public.sp_inspection_monthly_scores('mcdo', '2026-08-01 00:00+08', 'f1520000-0000-4000-8000-0000000000a2')), 0,
          'plain SA monthly scores naming U2: no rows');
reset role;
-- anon: refused outright.
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$select * from public.sp_inspection_monthly_scores('mcdo', '2026-08-01 00:00+08')$$, '42501', null, 'anon cannot call sp_inspection_monthly_scores');
reset role;

-- ===== snapshot_kpis_for_today: a soft-deleted soundoff is not compliance ===========================================================
-- A dedicated 'McDonalds' client + store with 2 authorised posts today; two guards each start a day shift at this instant at it; the
-- second soundoff is trashed. The KPI is compared with an independent recomputation of the live rule (live distinct starts capped at
-- the posts, over posts) and with snapshot_kpis_for_date(today), never with an absolute number (other McDonalds / Planet Sports stores
-- may exist). The insert trigger derives the DTR cells (trg_upsert_dtr); they no longer enter the KPI.
insert into public.clients (id, name) values ('f1520000-0000-4000-8000-0000000000c1', 'McDonalds');
insert into public.detachments (id, name, area, city, client_id) values
  ('f1520000-0000-4000-8000-0000000000d9', 'PGTAP-SPVR kpi store', 'NCR', 'Manila', 'f1520000-0000-4000-8000-0000000000c1');
insert into public.employees (id, employee_type) values
  ('f1520000-0000-4000-8000-0000000000f1', 'guard'),
  ('f1520000-0000-4000-8000-0000000000f2', 'guard');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, deleted_at) values
  ('f1520000-0000-4000-8000-000000000301', 'f1520000-0000-4000-8000-0000000000f1', 'f1520000-0000-4000-8000-0000000000a1', 'f1520000-0000-4000-8000-0000000000d9', 'DS', 'start', now(), null),
  ('f1520000-0000-4000-8000-000000000302', 'f1520000-0000-4000-8000-0000000000f2', 'f1520000-0000-4000-8000-0000000000a1', 'f1520000-0000-4000-8000-0000000000d9', 'DS', 'start', now(), now());

insert into public.demand_snapshots (detachment_id, snapshot_date, regular_ds_count) values
  ('f1520000-0000-4000-8000-0000000000d9', (now() at time zone 'Asia/Manila')::date, 2);

create temp table kpi_arm (what text primary key, v numeric);
-- the live rule, recomputed here: per McDonalds / Planet Sports store with a demand row today, least(distinct live (guard, shift) starts, posts); over the posts
insert into kpi_arm
select 'expected', round(100.0 * sum(least(coalesce(st.n, 0), p.posts)) / nullif(sum(p.posts), 0), 4)
  from (select ds.detachment_id, (ds.regular_ds_count + ds.regular_ns_count + ds.augment_ds_count + ds.augment_ns_count)::bigint as posts
          from public.demand_snapshots ds
         where ds.snapshot_date = (now() at time zone 'Asia/Manila')::date
           and ds.detachment_id in (select dd.id from public.detachments dd join public.clients c on c.id = dd.client_id where c.name in ('McDonalds', 'Planet Sports'))) p
  left join (select q.detachment_id, count(*) as n
               from (select distinct g.detachment_id, g.guard_id, g.shift from public.guard_soundoffs g
                      where g.type = 'start' and g.deleted_at is null
                        and (g.submitted_at at time zone 'Asia/Manila')::date = (now() at time zone 'Asia/Manila')::date) q
              group by q.detachment_id) st on st.detachment_id = p.detachment_id;
-- the same rule WITH the trashed row
insert into kpi_arm
select 'with_trashed', round(100.0 * sum(least(coalesce(st.n, 0), p.posts)) / nullif(sum(p.posts), 0), 4)
  from (select ds.detachment_id, (ds.regular_ds_count + ds.regular_ns_count + ds.augment_ds_count + ds.augment_ns_count)::bigint as posts
          from public.demand_snapshots ds
         where ds.snapshot_date = (now() at time zone 'Asia/Manila')::date
           and ds.detachment_id in (select dd.id from public.detachments dd join public.clients c on c.id = dd.client_id where c.name in ('McDonalds', 'Planet Sports'))) p
  left join (select q.detachment_id, count(*) as n
               from (select distinct g.detachment_id, g.guard_id, g.shift from public.guard_soundoffs g
                      where g.type = 'start'
                        and (g.submitted_at at time zone 'Asia/Manila')::date = (now() at time zone 'Asia/Manila')::date) q
              group by q.detachment_id) st on st.detachment_id = p.detachment_id;
select public.snapshot_kpis_for_today();
insert into kpi_arm select 'today', round(value, 4) from public.kpi_daily_snapshots where kpi_key = 'soundoff_compliance_pct_mcdo_ps' and day = (now() at time zone 'Asia/Manila')::date;
select public.snapshot_kpis_for_date((now() at time zone 'Asia/Manila')::date);
insert into kpi_arm select 'date', round(value, 4) from public.kpi_daily_snapshots where kpi_key = 'soundoff_compliance_pct_mcdo_ps' and day = (now() at time zone 'Asia/Manila')::date;

select isnt((select v from kpi_arm where what = 'expected'), (select v from kpi_arm where what = 'with_trashed'),
            'the fixture bites: counting the trashed soundoff would change the percentage');
select is((select v from kpi_arm where what = 'today'), (select v from kpi_arm where what = 'expected'), 'snapshot_kpis_for_today counts only the live soundoff');
select is((select v from kpi_arm where what = 'today'), (select v from kpi_arm where what = 'date'), 'snapshot_kpis_for_today agrees with snapshot_kpis_for_date(today)');
select is((select position('soundoff_starts_vs_posts' in prosrc) > 0 from pg_proc where oid = 'public.snapshot_kpis_for_today()'::regprocedure), true,
          'snapshot_kpis_for_today reads the starts-vs-posts function for the soundoff KPI (the deleted_at filter now lives inside it)');
select is((select prosecdef and proconfig = array['search_path=public'] from pg_proc where oid = 'public.snapshot_kpis_for_today()'::regprocedure), true,
          'snapshot_kpis_for_today is still SECURITY DEFINER with search_path=public');
select is((select array[has_function_privilege('anon', 'public.snapshot_kpis_for_today()', 'execute'), has_function_privilege('authenticated', 'public.snapshot_kpis_for_today()', 'execute'),
                         has_function_privilege('service_role', 'public.snapshot_kpis_for_today()', 'execute')]),
          array[false, false, true], 'snapshot_kpis_for_today: EXECUTE = service_role only');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.snapshot_kpis_for_today()'::regprocedure and a.grantee = 0), 0, 'snapshot_kpis_for_today: no PUBLIC grant');

select * from finish();
rollback;
