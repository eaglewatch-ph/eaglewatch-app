-- Proof for the sound-off compliance KPI definition (migration 20261107100000_soundoff_kpi_starts_vs_posts). Run by `supabase test db`.
--
-- Under test: public.soundoff_starts_vs_posts(p_detachment_ids, p_from, p_to) -> (detachment_id, posts, started, on_soundoff, is_sub), and the
-- two snapshot functions that store its percentage as soundoff_compliance_pct_mcdo_ps.
--   Definition per detachment and PHT day: started = distinct (guard, shift) among live 'start' sound-offs filed that PHT day;
--   posts = regular + augment, DS + NS, of that day's demand_snapshots row; counted = least(started, posts); a day with no
--   demand_snapshots row is left out of both sides. posts / started in the result are the window sums (started is the CAPPED figure).
--   Behaviour: two starts by one guard+shift count once; the same guard on DS and NS counts twice; end and day_off rows do not count;
--   a trashed start does not count; the cap is per store (extra starts at one store cannot hide a miss at another); a day with no
--   demand row is left out; the PHT day edge (23:59 PHT vs 00:01 PHT, which UTC would put on the same day); on_soundoff is true for a
--   McDonalds store with no starts, false for another client with none (also when its only sound-off is trashed or outside the window),
--   true for another client with a live sound-off in the window; one row per id (including unknown ids), none for an empty array.
--   Pools (hard rule h16, same reading as lib/demand/snapshot-read.ts): a row stamped with another detachment's id (a SUB that day) is
--   skipped, posts and started both; a stamped MAIN row (pool_detachment_id = its own id) reads the pool_* columns and counts starts at
--   every member of the pool that day (the same guard + shift at two members counts once); a legacy row (pool_detachment_id NULL) reads
--   its own columns. is_sub = the LATEST snapshot row in the window is pooled under another detachment. The cap applies per pool day, and
--   summing a main and its subs does not double count.
--   Catalog: SECURITY INVOKER, STABLE, empty search_path; EXECUTE = service_role only (anon / authenticated refused, 42501).
--   snapshot_kpis_for_date(d) and snapshot_kpis_for_today() store the SAME value as the function for that day; both stay SECURITY
--   DEFINER with search_path=public and service_role-only EXECUTE.
--   Backfill: the migration's UPDATE (copied below) recomputes only existing soundoff rows, nulls a day with no post data, leaves another
--   KPI's rows alone and inserts nothing. This copy is verbatim from the migration; keep the two in step.
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs, dedicated clients and stores); everything rolls back.
-- NOT RUN when written: the author had no database; the controller runs it on a private stack.
begin;
create extension if not exists pgtap with schema extensions;
select plan(62);

-- ---- fixtures ---------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('f1530000-0000-4000-8000-0000000000a1', 'pgtap-sovp-submitter@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values
  ('f1530000-0000-4000-8000-0000000000c1', 'McDonalds'),
  ('f1530000-0000-4000-8000-0000000000c2', 'PGTAP-SOVP other client');
-- A, B, E, F = McDonalds stores; C, D = another client's stores
insert into public.detachments (id, name, area, city, client_id) values
  ('f1530000-0000-4000-8000-0000000000d1', 'PGTAP-SOVP store A', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c1'),
  ('f1530000-0000-4000-8000-0000000000d2', 'PGTAP-SOVP store B', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c1'),
  ('f1530000-0000-4000-8000-0000000000d3', 'PGTAP-SOVP store C', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c2'),
  ('f1530000-0000-4000-8000-0000000000d4', 'PGTAP-SOVP store D', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c2'),
  ('f1530000-0000-4000-8000-0000000000d5', 'PGTAP-SOVP store E', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c1'),
  ('f1530000-0000-4000-8000-0000000000d6', 'PGTAP-SOVP store F', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c1');
insert into public.employees (id, employee_type) values
  ('f1530000-0000-4000-8000-0000000000f1', 'guard'), ('f1530000-0000-4000-8000-0000000000f2', 'guard'), ('f1530000-0000-4000-8000-0000000000f3', 'guard'), ('f1530000-0000-4000-8000-0000000000f4', 'guard'), ('f1530000-0000-4000-8000-0000000000f5', 'guard');

-- Posts (demand_snapshots). Dates are PHT dates.
--   A: 03-10 = 2 + 1 + 1 + 1 = 5 (all four columns count); 03-11 = 1; 03-12 none; 03-13 = 5; 03-14 = 5
--   B: 03-11 = 2;  C: 03-10 = 2;  D: 03-10 = 2;  E and F: none;  B also has 2 posts today (the today-KPI arm)
insert into public.demand_snapshots (detachment_id, snapshot_date, regular_ds_count, regular_ns_count, augment_ds_count, augment_ns_count) values
  ('f1530000-0000-4000-8000-0000000000d1', '2026-03-10', 2, 1, 1, 1),
  ('f1530000-0000-4000-8000-0000000000d1', '2026-03-11', 1, 0, 0, 0),
  ('f1530000-0000-4000-8000-0000000000d1', '2026-03-13', 5, 0, 0, 0),
  ('f1530000-0000-4000-8000-0000000000d1', '2026-03-14', 5, 0, 0, 0),
  ('f1530000-0000-4000-8000-0000000000d2', '2026-03-11', 2, 0, 0, 0),
  ('f1530000-0000-4000-8000-0000000000d3', '2026-03-10', 2, 0, 0, 0),
  ('f1530000-0000-4000-8000-0000000000d4', '2026-03-10', 2, 0, 0, 0),
  ('f1530000-0000-4000-8000-0000000000d2', (now() at time zone 'Asia/Manila')::date, 2, 0, 0, 0);

-- Sound-offs (+08 = PHT). Triggers are off for these rows: the KPI no longer reads DTR, and this one guard's DS and NS rows on one day
-- would make the DTR trigger compute negative hours.
set local session_replication_role = replica;
-- A on 03-10: G1 DS start twice (counts once), G1 NS start (same guard, other shift: counts), G1 DS end, G2 day_off (no shift), G3 trashed DS start.
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, deleted_at) values
  ('f1530000-0000-4000-8000-000000000101', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d1', 'DS', 'start',   '2026-03-10 09:00+08', null),
  ('f1530000-0000-4000-8000-000000000102', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d1', 'DS', 'start',   '2026-03-10 09:30+08', null),
  ('f1530000-0000-4000-8000-000000000103', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d1', 'NS', 'start',   '2026-03-10 20:00+08', null),
  ('f1530000-0000-4000-8000-000000000104', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d1', 'DS', 'end',     '2026-03-10 18:00+08', null),
  ('f1530000-0000-4000-8000-000000000105', 'f1530000-0000-4000-8000-0000000000f2', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d1', null, 'day_off', '2026-03-10 10:00+08', null),
  ('f1530000-0000-4000-8000-000000000106', 'f1530000-0000-4000-8000-0000000000f3', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d1', 'DS', 'start',   '2026-03-10 09:10+08', '2026-03-12 00:00+08'),
-- C on 03-10: one live start (another client with a sound-off in the window: on the system)
  ('f1530000-0000-4000-8000-000000000107', 'f1530000-0000-4000-8000-0000000000f4', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d3', 'DS', 'start',   '2026-03-10 09:00+08', null),
-- D: a TRASHED start on 03-10 and a live one on 03-20 (outside the 03-10 window)
  ('f1530000-0000-4000-8000-000000000108', 'f1530000-0000-4000-8000-0000000000f4', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d4', 'DS', 'start',   '2026-03-10 09:00+08', '2026-03-12 00:00+08'),
  ('f1530000-0000-4000-8000-000000000109', 'f1530000-0000-4000-8000-0000000000f5', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d4', 'DS', 'start',   '2026-03-20 09:00+08', null),
-- 03-11: three different guards start at A (3 starts against 1 post: capped at 1); B gets none
  ('f1530000-0000-4000-8000-000000000201', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d1', 'DS', 'start',   '2026-03-11 09:00+08', null),
  ('f1530000-0000-4000-8000-000000000202', 'f1530000-0000-4000-8000-0000000000f2', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d1', 'DS', 'start',   '2026-03-11 09:05+08', null),
  ('f1530000-0000-4000-8000-000000000203', 'f1530000-0000-4000-8000-0000000000f3', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d1', 'NS', 'start',   '2026-03-11 21:00+08', null),
-- 03-12: starts at A (no demand row that day for A) and at E (no demand rows at all)
  ('f1530000-0000-4000-8000-000000000301', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d1', 'DS', 'start',   '2026-03-12 09:00+08', null),
  ('f1530000-0000-4000-8000-000000000302', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d5', 'DS', 'start',   '2026-03-12 09:00+08', null),
-- PHT day edge: 23:59 PHT on 03-13 (15:59Z, 03-13 in UTC) and 00:01 PHT on 03-14 (16:01Z, 03-13 in UTC)
  ('f1530000-0000-4000-8000-000000000401', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d1', 'DS', 'start',   '2026-03-13 23:59+08', null),
  ('f1530000-0000-4000-8000-000000000402', 'f1530000-0000-4000-8000-0000000000f2', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d1', 'DS', 'start',   '2026-03-14 00:01+08', null);
-- today: one live start at B
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  ('f1530000-0000-4000-8000-000000000501', 'f1530000-0000-4000-8000-0000000000f4', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d2', 'DS', 'start', now());
set local session_replication_role = origin;

-- ---- pool fixtures (dates 2026-04-01..05, McDonalds stores) --------------------------------------------------------------------------
--   M (d7) = pool main; S1 (d8) and S2 (d9) = its subs on 04-01, 04-02 and 04-04; J (d10) = pooled under M on 04-03 only, then legacy (unstamped) on 04-05.
--   E (d5, no demand rows) is NOT a member: a start there never counts for M.
insert into public.detachments (id, name, area, city, client_id) values
  ('f1530000-0000-4000-8000-0000000000d7', 'PGTAP-SOVP pool main M', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c1'),
  ('f1530000-0000-4000-8000-0000000000d8', 'PGTAP-SOVP pool sub S1', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c1'),
  ('f1530000-0000-4000-8000-0000000000d9', 'PGTAP-SOVP pool sub S2', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c1'),
  ('f1530000-0000-4000-8000-0000000000da', 'PGTAP-SOVP store J', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c1');
-- M's pool_* posts differ from its own regular_* columns on purpose (9 there) so a read of the wrong columns shows.
--   04-01 pool posts 2+1+1+0 = 4; 04-02 pool posts 2; 04-04 pool posts 3. The subs carry stale figures of their own that must never be read.
insert into public.demand_snapshots (detachment_id, snapshot_date, regular_ds_count, regular_ns_count, augment_ds_count, augment_ns_count,
                                     pool_detachment_id, pool_reg_ds, pool_reg_ns, pool_aug_ds, pool_aug_ns) values
  ('f1530000-0000-4000-8000-0000000000d7', '2026-04-01', 9, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000d7', 2, 1, 1, null),
  ('f1530000-0000-4000-8000-0000000000d8', '2026-04-01', 7, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000d7', null, null, null, null),
  ('f1530000-0000-4000-8000-0000000000d9', '2026-04-01', 7, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000d7', null, null, null, null),
  ('f1530000-0000-4000-8000-0000000000d7', '2026-04-02', 9, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000d7', 2, 0, 0, 0),
  ('f1530000-0000-4000-8000-0000000000d8', '2026-04-02', 7, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000d7', null, null, null, null),
  ('f1530000-0000-4000-8000-0000000000d9', '2026-04-02', 7, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000d7', null, null, null, null),
  ('f1530000-0000-4000-8000-0000000000da', '2026-04-03', 3, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000d7', null, null, null, null),
  ('f1530000-0000-4000-8000-0000000000d7', '2026-04-04', 9, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000d7', 3, 0, 0, 0),
  ('f1530000-0000-4000-8000-0000000000d8', '2026-04-04', 7, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000d7', null, null, null, null);
-- J on 04-05 is a legacy row: its own columns 1 + 1 + 0 + 0 = 2 posts, pool_detachment_id NULL.
insert into public.demand_snapshots (detachment_id, snapshot_date, regular_ds_count, regular_ns_count, augment_ds_count, augment_ns_count) values
  ('f1530000-0000-4000-8000-0000000000da', '2026-04-05', 1, 1, 0, 0);

set local session_replication_role = replica;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
-- 04-01: (G1 DS) at M and again at S2 (counts once), (G2 DS) at S1, (G3 NS) at S2 -> 3 distinct; (G5 DS) at E, not a member -> not counted
  ('f1530000-0000-4000-8000-000000000601', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d7', 'DS', 'start', '2026-04-01 09:00+08'),
  ('f1530000-0000-4000-8000-000000000602', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d9', 'DS', 'start', '2026-04-01 09:05+08'),
  ('f1530000-0000-4000-8000-000000000603', 'f1530000-0000-4000-8000-0000000000f2', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d8', 'DS', 'start', '2026-04-01 09:10+08'),
  ('f1530000-0000-4000-8000-000000000604', 'f1530000-0000-4000-8000-0000000000f3', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d9', 'NS', 'start', '2026-04-01 20:00+08'),
  ('f1530000-0000-4000-8000-000000000605', 'f1530000-0000-4000-8000-0000000000f5', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d5', 'DS', 'start', '2026-04-01 09:00+08'),
-- 04-02: four distinct guards across M, S1, S2 against 2 pool posts -> capped at 2
  ('f1530000-0000-4000-8000-000000000611', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d7', 'DS', 'start', '2026-04-02 09:00+08'),
  ('f1530000-0000-4000-8000-000000000612', 'f1530000-0000-4000-8000-0000000000f2', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d8', 'DS', 'start', '2026-04-02 09:05+08'),
  ('f1530000-0000-4000-8000-000000000613', 'f1530000-0000-4000-8000-0000000000f3', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d9', 'DS', 'start', '2026-04-02 09:10+08'),
  ('f1530000-0000-4000-8000-000000000614', 'f1530000-0000-4000-8000-0000000000f4', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d9', 'NS', 'start', '2026-04-02 21:00+08'),
-- 04-03: J starts while pooled under M (skipped for J; M has no row that day, so nobody counts it)
  ('f1530000-0000-4000-8000-000000000621', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000da', 'DS', 'start', '2026-04-03 09:00+08'),
-- 04-04: (G1 DS) at M and at S1: one distinct start for the pool
  ('f1530000-0000-4000-8000-000000000631', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d7', 'DS', 'start', '2026-04-04 09:00+08'),
  ('f1530000-0000-4000-8000-000000000632', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000d8', 'DS', 'start', '2026-04-04 09:30+08'),
-- 04-05: J starts on its legacy day (counts, member = J only)
  ('f1530000-0000-4000-8000-000000000641', 'f1530000-0000-4000-8000-0000000000f2', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000da', 'DS', 'start', '2026-04-05 09:00+08');
set local session_replication_role = origin;

-- Shorthands. r = 'posts/started/on_soundoff' for one detachment; pct = the KPI over every McDonalds + Planet Sports store for one day.
create function pg_temp.r(p_id uuid, p_from date, p_to date) returns text language sql as
  $$ select s.posts || '/' || s.started || '/' || case when s.on_soundoff then 't' else 'f' end from public.soundoff_starts_vs_posts(array[p_id], p_from, p_to) s $$;
create function pg_temp.sub(p_id uuid, p_from date, p_to date) returns boolean language sql as
  $$ select s.is_sub from public.soundoff_starts_vs_posts(array[p_id], p_from, p_to) s $$;
create function pg_temp.pct(p_day date) returns numeric language sql as
  $$ select case when sum(s.posts) > 0 then 100.0 * sum(s.started) / sum(s.posts) else null end
       from public.soundoff_starts_vs_posts(array(select dd.id from public.detachments dd join public.clients c on c.id = dd.client_id
                                                   where c.name in ('McDonalds', 'Planet Sports')), p_day, p_day) s $$;

select is((select count(*)::int from public.guard_soundoffs where detachment_id = 'f1530000-0000-4000-8000-0000000000d1' and (submitted_at at time zone 'Asia/Manila')::date = '2026-03-10'), 6,
          'fixture: A has 6 rows on 03-10 (3 live starts, an end, a day_off, a trashed start)');

-- ===== the formula ================================================================================================================
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d1', '2026-03-10', '2026-03-10'), '5/2/t',
          'A 03-10: posts sum all four columns (5); started = 2 (G1 DS twice counts once, G1 NS counts again; end, day_off and the trashed start do not)');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d1', '2026-03-11', '2026-03-11'), '1/1/t', 'A 03-11: three starts against one post are capped at 1');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d2', '2026-03-11', '2026-03-11'), '2/0/t', 'B 03-11: a McDonalds store with posts and no starts reads 0 started');
select is((select s.posts || '/' || s.started from (select sum(posts) as posts, sum(started) as started from public.soundoff_starts_vs_posts(array['f1530000-0000-4000-8000-0000000000d1', 'f1530000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-11', '2026-03-11')) s), '3/1',
          'A + B 03-11: the surplus starts at A do not cover B''s miss (3 posts, 1 counted)');
select is((select round(100.0 * sum(started) / sum(posts), 4) from public.soundoff_starts_vs_posts(array['f1530000-0000-4000-8000-0000000000d1', 'f1530000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-11', '2026-03-11')), 33.3333,
          'A + B 03-11: 33.3333 %, not 100 %');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d1', '2026-03-10', '2026-03-11'), '6/3/t', 'A 03-10..03-11: window sums of posts and capped starts');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d1', '2026-03-10', '2026-03-12'), '6/3/t', 'A 03-10..03-12: the 03-12 start has no demand row that day and is left out of both sides');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d1', '2026-03-12', '2026-03-12'), '0/0/t', 'A 03-12 alone: no demand row, nothing counted');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d5', '2026-03-10', '2026-03-12'), '0/0/t', 'E (McDonalds, starts but no demand rows at all): 0 posts, 0 started, on sound-off');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d1', '2026-03-13', '2026-03-13'), '5/1/t', 'A 03-13: the 23:59 PHT start counts here, the 00:01 PHT start of 03-14 does not');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d1', '2026-03-14', '2026-03-14'), '5/1/t', 'A 03-14: the 00:01 PHT start counts here (UTC would have put it on 03-13)');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d1', '2026-03-13', '2026-03-14'), '10/2/t', 'A 03-13..03-14: both edge starts, each on its own PHT day');

-- ===== on_soundoff ================================================================================================================
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d3', '2026-03-10', '2026-03-10'), '2/1/t', 'C (another client) with a live sound-off in the window: on sound-off, 1 of 2');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d4', '2026-03-10', '2026-03-10'), '2/0/f',
          'D (another client): only a trashed start in the window and a live one outside it: NOT on sound-off (blank, not 0 %)');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d4', '2026-03-10', '2026-03-20'), '2/0/t', 'D with the 03-20 live sound-off inside the window: on sound-off (that day has no posts, so 2/0)');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d6', '2026-03-10', '2026-03-10'), '0/0/t', 'F (McDonalds, nothing at all): on sound-off by client');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000ff', '2026-03-10', '2026-03-10'), '0/0/f', 'an unknown id still gets a row: 0 / 0, not on sound-off');
select is((select count(*)::int from public.soundoff_starts_vs_posts(array['f1530000-0000-4000-8000-0000000000d1', 'f1530000-0000-4000-8000-0000000000d2', 'f1530000-0000-4000-8000-0000000000d3', 'f1530000-0000-4000-8000-0000000000d4', 'f1530000-0000-4000-8000-0000000000d5', 'f1530000-0000-4000-8000-0000000000d6', 'f1530000-0000-4000-8000-0000000000ff']::uuid[], '2026-03-10', '2026-03-14')), 7,
          'one row per id, including ids with nothing');
select is((select count(*)::int from public.soundoff_starts_vs_posts('{}'::uuid[], '2026-03-10', '2026-03-14')), 0, 'an empty id list returns no rows');

-- ===== pools (sub-detachments) =====================================================================================================
select is((select s.posts from public.soundoff_starts_vs_posts(array['f1530000-0000-4000-8000-0000000000d7']::uuid[], '2026-04-01', '2026-04-01') s), 4::bigint,
          'pool main M 04-01: posts come from the pool_* columns (2+1+1+0 = 4), not its own regular columns (9)');
select is((select s.started from public.soundoff_starts_vs_posts(array['f1530000-0000-4000-8000-0000000000d7']::uuid[], '2026-04-01', '2026-04-01') s), 3::bigint,
          'pool main M 04-01: starts are counted across M, S1 and S2 (3 distinct guard+shift); a start at E, not a member, is left out');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d7', '2026-04-04', '2026-04-04'), '3/1/t', 'M 04-04: the same guard + shift starting at two members counts once');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d7', '2026-04-02', '2026-04-02'), '2/2/t', 'M 04-02: four starts across the pool against 2 pool posts are capped at 2');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000d8', '2026-04-01', '2026-04-01'), '0/0/t', 'sub S1 04-01: its own row returns posts 0 and started 0 (its start counts for the main)');
select is(pg_temp.sub('f1530000-0000-4000-8000-0000000000d8', '2026-04-01', '2026-04-01'), true, 'sub S1 04-01: is_sub is true');
select is(pg_temp.sub('f1530000-0000-4000-8000-0000000000d7', '2026-04-01', '2026-04-04'), false, 'pool main M: is_sub is false');
select is(pg_temp.sub('f1530000-0000-4000-8000-0000000000d1', '2026-03-10', '2026-03-14'), false, 'legacy store A: is_sub is false');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000da', '2026-04-03', '2026-04-05'), '2/1/t',
          'J 04-03..04-05: the pooled 04-03 day is skipped (its start too); the legacy 04-05 day reads its own columns (2 posts, 1 start)');
select is(pg_temp.sub('f1530000-0000-4000-8000-0000000000da', '2026-04-03', '2026-04-05'), false, 'J: an older pooled row but a latest unpooled row -> is_sub false');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000da', '2026-04-03', '2026-04-03'), '0/0/t', 'J 04-03 alone: pooled under M, nothing counted');
select is(pg_temp.sub('f1530000-0000-4000-8000-0000000000da', '2026-04-03', '2026-04-03'), true, 'J 04-03 alone: its latest row is pooled -> is_sub true');
select is((select s.posts || '/' || s.started from (select sum(posts) as posts, sum(started) as started
             from public.soundoff_starts_vs_posts(array['f1530000-0000-4000-8000-0000000000d7', 'f1530000-0000-4000-8000-0000000000d8', 'f1530000-0000-4000-8000-0000000000d9']::uuid[], '2026-04-01', '2026-04-01')) s),
          '4/3', 'M + S1 + S2 04-01: summing a main and its subs does not double count (4 posts, 3 started)');
select is(round(pg_temp.pct('2026-04-01'), 4), 75.0000, 'the McDonalds + Planet Sports percentage for 04-01: 3 of 4, each pool counted once');

-- ===== catalog and grants ==========================================================================================================
select is((select not prosecdef and provolatile = 's' and proconfig = array['search_path=""'] from pg_proc where oid = 'public.soundoff_starts_vs_posts(uuid[], date, date)'::regprocedure), true,
          'soundoff_starts_vs_posts is SECURITY INVOKER, STABLE, search_path empty');
select is((select array[has_function_privilege('anon', 'public.soundoff_starts_vs_posts(uuid[], date, date)', 'execute'),
                        has_function_privilege('authenticated', 'public.soundoff_starts_vs_posts(uuid[], date, date)', 'execute'),
                        has_function_privilege('service_role', 'public.soundoff_starts_vs_posts(uuid[], date, date)', 'execute')]),
          array[false, false, true], 'soundoff_starts_vs_posts: EXECUTE = service_role only');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.soundoff_starts_vs_posts(uuid[], date, date)'::regprocedure and a.grantee = 0), 0,
          'soundoff_starts_vs_posts: no PUBLIC grant');

-- ===== real roles ==================================================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1530000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$select * from public.soundoff_starts_vs_posts(array['f1530000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-10', '2026-03-10')$$, '42501', null,
                 'authenticated cannot call soundoff_starts_vs_posts');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$select * from public.soundoff_starts_vs_posts(array['f1530000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-10', '2026-03-10')$$, '42501', null,
                 'anon cannot call soundoff_starts_vs_posts');
reset role;
set local role service_role;
select is((select s.posts || '/' || s.started || '/' || s.on_soundoff::text from public.soundoff_starts_vs_posts(array['f1530000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-10', '2026-03-10') s), '5/2/true',
          'service_role can call it and reads the demand and sound-off rows');
reset role;

-- ===== the two snapshot functions store the same figure ===========================================================================
select public.snapshot_kpis_for_date('2026-03-11');
select public.snapshot_kpis_for_date('2000-01-01');
select public.snapshot_kpis_for_today();
select is((select round(value, 4) from public.kpi_daily_snapshots where kpi_key = 'soundoff_compliance_pct_mcdo_ps' and day = '2026-03-11'), round(pg_temp.pct('2026-03-11'), 4),
          'snapshot_kpis_for_date(03-11) stores the function''s percentage for that day');
select isnt((select value from public.kpi_daily_snapshots where kpi_key = 'soundoff_compliance_pct_mcdo_ps' and day = '2026-03-11'), null, 'snapshot_kpis_for_date(03-11) is a number (posts exist that day)');
select is((select value from public.kpi_daily_snapshots where kpi_key = 'soundoff_compliance_pct_mcdo_ps' and day = '2000-01-01'), null, 'snapshot_kpis_for_date for a day with no post data stores NULL');
select is((select round(value, 4) from public.kpi_daily_snapshots where kpi_key = 'soundoff_compliance_pct_mcdo_ps' and day = (now() at time zone 'Asia/Manila')::date),
          round(pg_temp.pct((now() at time zone 'Asia/Manila')::date), 4), 'snapshot_kpis_for_today stores the function''s percentage for today');
select isnt((select value from public.kpi_daily_snapshots where kpi_key = 'soundoff_compliance_pct_mcdo_ps' and day = (now() at time zone 'Asia/Manila')::date), null,
            'snapshot_kpis_for_today is a number (B has posts today)');
select is((select prosecdef and proconfig = array['search_path=public'] from pg_proc where oid = v.fn::regprocedure), true, v.fn || ' is still SECURITY DEFINER with search_path=public')
  from (values ('public.snapshot_kpis_for_date(date)'), ('public.snapshot_kpis_for_today()')) v(fn);
select is((select array[has_function_privilege('anon', v.fn, 'execute'), has_function_privilege('authenticated', v.fn, 'execute'), has_function_privilege('service_role', v.fn, 'execute')]),
          array[false, false, true], v.fn || ': EXECUTE = service_role only')
  from (values ('public.snapshot_kpis_for_date(date)'), ('public.snapshot_kpis_for_today()')) v(fn);
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a where p.oid = v.fn::regprocedure and a.grantee = 0), 0, v.fn || ': no PUBLIC grant')
  from (values ('public.snapshot_kpis_for_date(date)'), ('public.snapshot_kpis_for_today()')) v(fn);

-- ===== the backfill statement =====================================================================================================
-- Rows that exist: soundoff 03-10 (stale 999), 03-11 (stale 999), 2000-01-01 (no post data); idof_coverage_pct on 03-10 and 2000-01-01 (must not move).
-- No soundoff row for 03-12: the statement must not create one.
insert into public.kpi_daily_snapshots (kpi_key, day, value) values
  ('soundoff_compliance_pct_mcdo_ps', '2026-03-10', 999),
  ('soundoff_compliance_pct_mcdo_ps', '2026-03-11', 999),
  ('soundoff_compliance_pct_mcdo_ps', '2000-01-01', 150),
  ('idof_coverage_pct', '2026-03-10', 42),
  ('idof_coverage_pct', '2000-01-01', 77)
on conflict (kpi_key, day) do update set value = excluded.value;
delete from public.kpi_daily_snapshots where kpi_key = 'soundoff_compliance_pct_mcdo_ps' and day = '2026-03-12';

UPDATE public.kpi_daily_snapshots k
   SET value = (SELECT CASE WHEN sum(s.posts) > 0
                            THEN 100.0 * sum(s.started) / sum(s.posts)
                            ELSE NULL END
                  FROM public.soundoff_starts_vs_posts(a.ids, k.day, k.day) s)
  FROM (SELECT COALESCE(array_agg(dd.id), '{}'::uuid[]) AS ids
          FROM public.detachments dd
          JOIN public.clients c ON c.id = dd.client_id
         WHERE c.name IN ('McDonalds', 'Planet Sports')) a
 WHERE k.kpi_key = 'soundoff_compliance_pct_mcdo_ps';

select is((select round(value, 4) from public.kpi_daily_snapshots where kpi_key = 'soundoff_compliance_pct_mcdo_ps' and day = '2026-03-10'), round(pg_temp.pct('2026-03-10'), 4),
          'backfill: 03-10 is recomputed to the new definition (not the stale 999)');
select is((select round(value, 4) from public.kpi_daily_snapshots where kpi_key = 'soundoff_compliance_pct_mcdo_ps' and day = '2026-03-11'), round(pg_temp.pct('2026-03-11'), 4),
          'backfill: 03-11 is recomputed to the new definition');
select is((select value from public.kpi_daily_snapshots where kpi_key = 'soundoff_compliance_pct_mcdo_ps' and day = '2000-01-01'), null, 'backfill: a day with no post data becomes NULL');
select is((select value from public.kpi_daily_snapshots where kpi_key = 'idof_coverage_pct' and day = '2026-03-10'), 42::numeric, 'backfill: another KPI''s row (03-10) is untouched');
select is((select value from public.kpi_daily_snapshots where kpi_key = 'idof_coverage_pct' and day = '2000-01-01'), 77::numeric, 'backfill: another KPI''s row (2000-01-01) is untouched');
select is((select count(*)::int from public.kpi_daily_snapshots where kpi_key = 'soundoff_compliance_pct_mcdo_ps' and day in ('2026-03-10', '2026-03-11', '2026-03-12', '2000-01-01')), 3,
          'backfill: touches existing rows only (no row was created for 03-12)');

-- ===== pool participation (on_soundoff) for a client that is NOT McDonalds / Planet Sports ========================================
-- The McDonalds arms above mask this: that client is always on_soundoff. Here every store belongs to c2 ('PGTAP-SOVP other client').
--   PM main (e1) + sub (e2): both stamped to PM on 05-01; the only sound-off is a START at the sub.
--   PN main (e3) + sub (e4): both stamped to PN on 05-01; nothing live (the sub has a TRASHED end).
--   PX main (e5): stamped main on 05-01 and 05-02; X6 (e6) is stamped to PX on 05-02 ONLY, but its sound-off is on 05-01.
--   PE main (e7) + sub (e8): both stamped to PE on 05-01; the only sound-off is an END at the sub (no start at all).
insert into public.detachments (id, name, area, city, client_id) values
  ('f1530000-0000-4000-8000-0000000000e1', 'PGTAP-SOVP other pool PM', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c2'),
  ('f1530000-0000-4000-8000-0000000000e2', 'PGTAP-SOVP other pool PM sub', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c2'),
  ('f1530000-0000-4000-8000-0000000000e3', 'PGTAP-SOVP other pool PN', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c2'),
  ('f1530000-0000-4000-8000-0000000000e4', 'PGTAP-SOVP other pool PN sub', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c2'),
  ('f1530000-0000-4000-8000-0000000000e5', 'PGTAP-SOVP other pool PX', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c2'),
  ('f1530000-0000-4000-8000-0000000000e6', 'PGTAP-SOVP other pool PX other-day member', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c2'),
  ('f1530000-0000-4000-8000-0000000000e7', 'PGTAP-SOVP other pool PE', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c2'),
  ('f1530000-0000-4000-8000-0000000000e8', 'PGTAP-SOVP other pool PE sub', 'NCR', 'Manila', 'f1530000-0000-4000-8000-0000000000c2');
insert into public.demand_snapshots (detachment_id, snapshot_date, regular_ds_count, regular_ns_count, augment_ds_count, augment_ns_count,
                                     pool_detachment_id, pool_reg_ds, pool_reg_ns, pool_aug_ds, pool_aug_ns) values
  ('f1530000-0000-4000-8000-0000000000e1', '2026-05-01', 9, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000e1', 2, 0, 0, 0),
  ('f1530000-0000-4000-8000-0000000000e2', '2026-05-01', 7, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000e1', null, null, null, null),
  ('f1530000-0000-4000-8000-0000000000e3', '2026-05-01', 9, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000e3', 2, 0, 0, 0),
  ('f1530000-0000-4000-8000-0000000000e4', '2026-05-01', 7, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000e3', null, null, null, null),
  ('f1530000-0000-4000-8000-0000000000e5', '2026-05-01', 9, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000e5', 2, 0, 0, 0),
  ('f1530000-0000-4000-8000-0000000000e5', '2026-05-02', 9, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000e5', 2, 0, 0, 0),
  ('f1530000-0000-4000-8000-0000000000e6', '2026-05-02', 7, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000e5', null, null, null, null),
  ('f1530000-0000-4000-8000-0000000000e7', '2026-05-01', 9, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000e7', 2, 0, 0, 0),
  ('f1530000-0000-4000-8000-0000000000e8', '2026-05-01', 7, 0, 0, 0, 'f1530000-0000-4000-8000-0000000000e7', null, null, null, null);
set local session_replication_role = replica;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, deleted_at) values
  ('f1530000-0000-4000-8000-000000000701', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000e2', 'DS', 'start', '2026-05-01 09:00+08', null),
  ('f1530000-0000-4000-8000-000000000702', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000e4', 'DS', 'end',   '2026-05-01 18:00+08', '2026-05-03 00:00+08'),
  ('f1530000-0000-4000-8000-000000000703', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000e6', 'DS', 'end',   '2026-05-01 18:00+08', null),
  ('f1530000-0000-4000-8000-000000000704', 'f1530000-0000-4000-8000-0000000000f1', 'f1530000-0000-4000-8000-0000000000a1', 'f1530000-0000-4000-8000-0000000000e8', 'DS', 'end',   '2026-05-01 18:00+08', null);
set local session_replication_role = origin;

select is(pg_temp.r('f1530000-0000-4000-8000-0000000000e1', '2026-05-01', '2026-05-01'), '2/1/t',
          'other client, pool main with a start only at its sub: posts and started right and on_soundoff is true');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000e3', '2026-05-01', '2026-05-01'), '2/0/f',
          'other client, non-participating pool (only a trashed end at a member): on_soundoff stays false');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000e5', '2026-05-01', '2026-05-01'), '2/0/f',
          'other client: a sound-off at a detachment that is a member only on a DIFFERENT day does not count');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000e5', '2026-05-01', '2026-05-02'), '4/0/f',
          'other client: still not counted when the window also covers the day it was a member (the sound-off is on 05-01)');
select is(pg_temp.r('f1530000-0000-4000-8000-0000000000e7', '2026-05-01', '2026-05-01'), '2/0/t',
          'other client, pool whose only sound-off is a non-start at a member: on_soundoff true, started 0');

select * from finish();
rollback;
