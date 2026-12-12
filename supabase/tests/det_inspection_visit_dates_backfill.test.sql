-- Proof for the det visit-date backfill (migrations 20261218100100 + 20261218100200), run by `supabase test db` against the fully replayed schema.
--   * public.det_visit_dates_from_filing returns, for every case of the shared fixture (KEEP IN SYNC with
--     lib/sa-inspections/__tests__/fixtures/det-backfill-cases.json), the same outcome as the TypeScript twin deriveDetVisitFromFiling
--     (incl. the 15th/16th period-boundary cases and a same-day row whose time_out is later than the filing clock, which IS dated);
--   * the migration's inline predicate (candidate set) equals "category IS NULL" of the function for every case;
--   * the migration's per-table statement (copied into pg_temp.run_backfill, KEEP IN SYNC with the migration) dates exactly the same-day rows,
--     logs exactly those with prev NULL / new values, leaves overnight rows, exceptions, already-dated rows and a row an admin dated in the
--     meantime alone, dates soft-deleted rows, never touches submitted_at / review_status, is idempotent;
--   * owner decision 2026-11-17: every row the backfill dates ALSO gets time_spent_mins = its span in minutes (an independent literal table, not the
--     migration's formula), prev/new time_spent_mins are logged, undated and already-dated rows keep their time_spent_mins;
--   * the ROLLBACK recipe (copied from the migration header) restores only rows still equal to the logged values (dates AND time_spent_mins), restores the
--     old time_spent_mins, leaves a row whose time_spent_mins an admin changed afterwards alone, and a second run changes 0;
--   * 20261218100200: an approved overnight row is dated, gets the OVERNIGHT span as time_spent_mins and is logged `overnight_approved` with prev/new;
--     one whose time_out changed, or an empty list, is skipped;
--   * the log table is unreachable by authenticated and anon.
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(42);

insert into auth.users (id, email, aud, role) values ('f1800000-0000-4000-8000-0000000000a1', 'pgtap-detbf-sa@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.employees (id, employee_type, user_id, linked_user_ids) values ('f1800000-0000-4000-8000-0000000000e1', 'sa', 'f1800000-0000-4000-8000-0000000000a1', '{}');

-- the shared case table (n, submitted_at, time_in, time_out, expected category (null = dated), expected visit/end date when dated, proposal when overnight)
create temp table cases (n int, submitted_at timestamptz, time_in time, time_out time, exp_cat text, exp_vd date, exp_pv date, exp_pe date) on commit drop;
insert into cases values
  (1, '2026-10-30T08:00:00Z'::timestamptz, '14:00:00'::time, '15:30:00'::time, null, '2026-10-30'::date, null::date, null::date),
  (2, '2026-10-30T08:00:00Z'::timestamptz, '15:00:00'::time, '17:30:00'::time, null, '2026-10-30'::date, null::date, null::date),
  (3, '2026-10-30T08:00:00Z'::timestamptz, '17:00:00'::time, '18:00:00'::time, null, '2026-10-30'::date, null::date, null::date),
  (4, '2026-10-30T17:30:00Z'::timestamptz, '00:10:00'::time, '00:50:00'::time, null, '2026-10-31'::date, null::date, null::date),
  (5, '2026-10-30T14:00:00Z'::timestamptz, '08:00:00'::time, '20:00:00'::time, null, '2026-10-30'::date, null::date, null::date),
  (6, '2026-10-30T08:00:00Z'::timestamptz, '10:00:00'::time, '10:00:00'::time, 'zero_span', null::date, null::date, null::date),
  (7, '2026-10-30T14:00:00Z'::timestamptz, '06:00:00'::time, '19:00:00'::time, 'span_over_12h', null::date, null::date, null::date),
  (8, '2026-10-30T14:00:00Z'::timestamptz, '20:00:00'::time, '09:00:00'::time, 'span_over_12h', null::date, null::date, null::date),
  (9, '2026-10-30T08:00:00Z'::timestamptz, null::time, '10:00:00'::time, 'missing_times', null::date, null::date, null::date),
  (10, '2026-10-30T08:00:00Z'::timestamptz, '10:00:00'::time, null::time, 'missing_times', null::date, null::date, null::date),
  (11, '2026-10-30T08:00:00Z'::timestamptz, null::time, null::time, 'missing_times', null::date, null::date, null::date),
  (12, '2026-11-01T17:40:00Z'::timestamptz, '23:00:00'::time, '01:00:00'::time, 'overnight_proposed', null::date, '2026-11-01'::date, '2026-11-02'::date),
  (13, '2026-11-01T16:30:00Z'::timestamptz, '23:00:00'::time, '01:00:00'::time, 'overnight_proposed', null::date, '2026-11-02'::date, '2026-11-03'::date),
  (14, '2026-10-30T14:00:00Z'::timestamptz, '20:00:00'::time, '08:00:00'::time, 'overnight_proposed', null::date, '2026-10-29'::date, '2026-10-30'::date),
  (15, '2026-05-15T17:40:00Z'::timestamptz, '23:30:00'::time, '00:30:00'::time, 'overnight_proposed', null::date, '2026-05-15'::date, '2026-05-16'::date),
  (16, '2026-05-15T15:50:00Z'::timestamptz, '23:00:00'::time, '23:40:00'::time, null, '2026-05-15'::date, null::date, null::date),
  (17, '2026-05-15T16:20:00Z'::timestamptz, '00:00:00'::time, '00:10:00'::time, null, '2026-05-16'::date, null::date, null::date),
  (18, '2026-05-15T14:00:00Z'::timestamptz, '23:00:00'::time, '23:40:00'::time, null, '2026-05-15'::date, null::date, null::date),
  -- a legacy 24:00 time: the span CHECK refuses it on a dated row, so it is an exception (never a candidate, never a proposal)
  (19, '2026-10-30T14:00:00Z'::timestamptz, '13:00:00'::time, '24:00:00'::time, 'time_24h', null::date, null::date, null::date),
  (20, '2026-10-30T14:00:00Z'::timestamptz, '24:00:00'::time, '01:00:00'::time, 'time_24h', null::date, null::date, null::date);

-- expected time_spent_mins of every dated case = its span in minutes (independent of the migration's SQL expression; KEEP IN SYNC with the cases above)
create temp table exp_mins (n int, mins int) on commit drop;
insert into exp_mins values (1, 90), (2, 150), (3, 60), (4, 40), (5, 720), (16, 40), (17, 10), (18, 40);

-- the migration's per-table statement (20261218100100), run as the privileged connection
create function pg_temp.run_backfill() returns int language plpgsql as $f$
declare v_t text; n int; total int := 0;
begin
  foreach v_t in array array['sa_inspections_det', 'sa_inspections_planet_sports_det'] loop
    execute format($q$
      with cand as (
        select id, time_spent_mins as prev_mins from public.%1$I
         where visit_date is null and time_in is not null and time_out is not null and time_in < time_out and (time_out - time_in) <= interval '12 hours'
           and time_in < time '24:00' and time_out < time '24:00'
           for update
      ), upd as (
        update public.%1$I t
           set visit_date = (t.submitted_at at time zone 'Asia/Manila')::date, end_date = (t.submitted_at at time zone 'Asia/Manila')::date,
               time_spent_mins = ((extract(hour from t.time_out) * 60 + extract(minute from t.time_out))
                                - (extract(hour from t.time_in) * 60 + extract(minute from t.time_in)))::int
          from cand where t.id = cand.id
        returning t.id, t.time_in, t.time_out, t.submitted_at, t.visit_date, t.end_date, cand.prev_mins, t.time_spent_mins
      ), ins as (
        insert into public.det_visit_backfill_log (migration, tbl, row_id, category, prev_visit_date, prev_end_date, new_visit_date, new_end_date, time_in, time_out, submitted_at,
                                                   prev_time_spent_mins, new_time_spent_mins)
        select '20261218100100', %1$L, id, 'same_day', null, null, visit_date, end_date, time_in, time_out, submitted_at, prev_mins, time_spent_mins from upd returning 1
      ) select count(*) from ins $q$, v_t) into n;
    total := total + n;
  end loop;
  return total;
end $f$;
-- the rollback recipe (header of the migration)
create function pg_temp.run_rollback() returns int language plpgsql as $f$
declare v_t text; n int; total int := 0;
begin
  foreach v_t in array array['sa_inspections_det', 'sa_inspections_planet_sports_det'] loop
    execute format($q$
      with r as (
        update public.%1$I t set visit_date = l.prev_visit_date, end_date = l.prev_end_date, time_spent_mins = l.prev_time_spent_mins
          from public.det_visit_backfill_log l
         where l.tbl = %1$L and l.row_id = t.id
           and t.visit_date is not distinct from l.new_visit_date and t.end_date is not distinct from l.new_end_date
           and t.time_spent_mins is not distinct from l.new_time_spent_mins
           and t.time_in is not distinct from l.time_in and t.time_out is not distinct from l.time_out
        returning 1) select count(*) from r $q$, v_t) into n;
    total := total + n;
  end loop;
  return total;
end $f$;
create function pg_temp.cnt(p_tbl text, p_where text) returns int language plpgsql as $f$
declare n int;
begin execute format('select count(*)::int from public.%I where %s', p_tbl, p_where) into n; return n; end $f$;

-- ===== the function == the shared case table =================================================================================
select is((select count(*)::int from cases c cross join lateral public.det_visit_dates_from_filing(c.submitted_at, c.time_in, c.time_out) f
            where f.category is distinct from c.exp_cat or f.visit_date is distinct from c.exp_vd or f.end_date is distinct from c.exp_vd
               or f.proposed_visit_date is distinct from c.exp_pv or f.proposed_end_date is distinct from c.exp_pe),
          0, 'det_visit_dates_from_filing matches every case of the shared fixture (twin of deriveDetVisitFromFiling)');
select is((select count(*)::int from cases c cross join lateral public.det_visit_dates_from_filing(c.submitted_at, c.time_in, c.time_out) f
            where (f.category is null) is distinct from
                  (c.time_in is not null and c.time_out is not null and c.time_in < c.time_out and (c.time_out - c.time_in) <= interval '12 hours'
                   and c.time_in < time '24:00' and c.time_out < time '24:00')),
          0, 'the migration''s inline candidate predicate equals "category IS NULL" for every case');
select is((select count(*)::int from cases where exp_cat is null), (select count(*)::int from cases where exp_vd is not null), 'every dated case has an expected date');
select ok(not has_function_privilege('anon', 'public.det_visit_dates_from_filing(timestamptz, time, time)', 'execute')
          and not has_function_privilege('authenticated', 'public.det_visit_dates_from_filing(timestamptz, time, time)', 'execute'),
          'the pure function is not callable by anon or authenticated');

-- ===== fixture rows in BOTH tables ===========================================================================================
-- one row per case (id ...01nn), + P = already dated before the apply (its own dates), + A = a candidate an admin dated between listing and apply
-- (modelled by the privileged connection setting a DIFFERENT date first), + D = a clean soft-deleted candidate
do $seed$
declare t text; r record;
begin
  foreach t in array array['sa_inspections_det', 'sa_inspections_planet_sports_det'] loop
    for r in select * from cases loop
      execute format($q$ insert into public.%I (id, submitted_by, sa_id, submitted_at, time_in, time_out, time_spent_mins)
        values (%L, 'f1800000-0000-4000-8000-0000000000a1', 'f1800000-0000-4000-8000-0000000000e1', %L, %L, %L, 77) $q$, t,
        'f1800000-0000-4000-8000-0000000001' || lpad(r.n::text, 2, '0'), r.submitted_at, r.time_in, r.time_out);
    end loop;
    execute format($q$ insert into public.%I (id, submitted_by, sa_id, submitted_at, time_in, time_out, visit_date, end_date) values
      ('f1800000-0000-4000-8000-000000000201', 'f1800000-0000-4000-8000-0000000000a1', 'f1800000-0000-4000-8000-0000000000e1', '2026-10-30T08:00:00Z', '14:00', '15:30', '2026-09-01', '2026-09-01'),
      ('f1800000-0000-4000-8000-000000000202', 'f1800000-0000-4000-8000-0000000000a1', 'f1800000-0000-4000-8000-0000000000e1', '2026-10-30T08:00:00Z', '14:00', '15:30', '2026-10-01', '2026-10-01') $q$, t);
    execute format($q$ insert into public.%I (id, submitted_by, sa_id, submitted_at, time_in, time_out, deleted_at) values
      ('f1800000-0000-4000-8000-000000000203', 'f1800000-0000-4000-8000-0000000000a1', 'f1800000-0000-4000-8000-0000000000e1', '2026-10-30T08:00:00Z', '14:00', '15:30', now()) $q$, t);
  end loop;
end $seed$;

select is(pg_temp.run_backfill(), 2 * ((select count(*)::int from cases where exp_cat is null) + 1),
          'the backfill dated every same-day case row + the soft-deleted row, on both tables (already-dated rows are not candidates)');
select is((select count(*)::int from public.det_visit_backfill_log where migration = '20261218100100' and category = 'same_day'
             and prev_visit_date is null and prev_end_date is null),
          2 * ((select count(*)::int from cases where exp_cat is null) + 1), 'the log holds exactly the changed rows with prev NULL');
select is((select count(*)::int from public.sa_inspections_det d join cases c on d.id = ('f1800000-0000-4000-8000-0000000001' || lpad(c.n::text, 2, '0'))::uuid
            where d.visit_date is distinct from c.exp_vd or d.end_date is distinct from c.exp_vd),
          0, 'every case row holds its expected date (same-day rows dated to the Manila filing date, all others still NULL)');
select is((select count(*)::int from public.sa_inspections_planet_sports_det d join cases c on d.id = ('f1800000-0000-4000-8000-0000000001' || lpad(c.n::text, 2, '0'))::uuid
            where d.visit_date is distinct from c.exp_vd or d.end_date is distinct from c.exp_vd),
          0, 'same on the Planet Sports table');
select is((select visit_date from public.sa_inspections_det where id = 'f1800000-0000-4000-8000-000000000203'), '2026-10-30'::date, 'a soft-deleted clean row is dated too');
select is((select visit_date from public.sa_inspections_det where id = 'f1800000-0000-4000-8000-000000000201'), '2026-09-01'::date, 'an ALREADY-DATED row keeps its date');
select is((select visit_date from public.sa_inspections_det where id = 'f1800000-0000-4000-8000-000000000202'), '2026-10-01'::date, 'a row dated meanwhile (admin correction) keeps the corrected date');
select is((select count(*)::int from public.det_visit_backfill_log where row_id in ('f1800000-0000-4000-8000-000000000201', 'f1800000-0000-4000-8000-000000000202')),
          0, 'neither already-dated row has a log entry');
select is((select count(*)::int from public.sa_inspections_det where id::text like 'f1800000-0000-4000-8000-0000000001%' and review_status = 'pending'
             and submitted_at is not null),
          (select count(*)::int from cases), 'submitted_at and review_status are untouched');
-- owner decision 2026-11-17. Failure caught: a dated row keeps a stale Time Spent (the 77 here, like ~18 old prod rows) that disagrees with its
-- time_in -> time_out span, so the list/CSV/payroll show two different durations for the same visit.
select is((select count(*)::int from public.sa_inspections_det d join exp_mins e on d.id = ('f1800000-0000-4000-8000-0000000001' || lpad(e.n::text, 2, '0'))::uuid
            where d.time_spent_mins is distinct from e.mins),
          0, 'every row the backfill dated holds its span in minutes as time_spent_mins (a stale 77 is overwritten)');
select is((select count(*)::int from public.sa_inspections_planet_sports_det d join exp_mins e on d.id = ('f1800000-0000-4000-8000-0000000001' || lpad(e.n::text, 2, '0'))::uuid
            where d.time_spent_mins is distinct from e.mins),
          0, 'same on the Planet Sports table');
-- Failure caught: the overwrite leaks onto rows the backfill must not touch (undated exceptions / overnight rows, already-dated rows).
select is((select count(*)::int from public.sa_inspections_det d join cases c on d.id = ('f1800000-0000-4000-8000-0000000001' || lpad(c.n::text, 2, '0'))::uuid
            where c.exp_cat is not null and d.time_spent_mins is distinct from 77),
          0, 'undated rows (overnight proposals, exceptions) keep their time_spent_mins');
select is((select count(*)::int from public.sa_inspections_det where id in ('f1800000-0000-4000-8000-000000000201', 'f1800000-0000-4000-8000-000000000202') and time_spent_mins is not null),
          0, 'already-dated rows keep their (NULL) time_spent_mins');
-- Failure caught: the rollback cannot restore the old Time Spent because the log did not keep it.
select is((select count(*)::int from public.det_visit_backfill_log l join exp_mins e on l.row_id = ('f1800000-0000-4000-8000-0000000001' || lpad(e.n::text, 2, '0'))::uuid
            where l.migration = '20261218100100' and l.prev_time_spent_mins = 77 and l.new_time_spent_mins = e.mins),
          2 * (select count(*)::int from exp_mins), 'the log holds prev (77) and new (span) time_spent_mins for every dated case row');
-- Failure caught: a legacy 13:00 -> 24:00 row (11 h, time_in < time_out) stays a backfill candidate, its UPDATE trips det_visit_span_valid (23514)
-- and the WHOLE backfill rolls back, dating no row. The run above completing proves the candidate predicate skips it; this is the migration's
-- own leftover assertion (same predicate): no candidate may remain, and the 24:00 rows must not count as one.
select is((select count(*)::int from public.sa_inspections_det
            where visit_date is null and time_in is not null and time_out is not null
              and time_in < time_out and (time_out - time_in) <= interval '12 hours' and time_in < time '24:00' and time_out < time '24:00'),
          0, 'no backfill candidate is left undated (the leftover assertion holds with 24:00 rows present)');
select is(pg_temp.run_backfill(), 0, 'idempotent: a second run changes nothing');
select is((select count(*)::int from public.det_visit_backfill_log), 2 * ((select count(*)::int from cases where exp_cat is null) + 1), 'and logs nothing more');

-- ===== rollback: conditional on the logged values =============================================================================
-- an admin moves one dated row (case 1) one day AFTER the backfill (end_date kept in the CHECK window): the rollback must leave it alone
update public.sa_inspections_det set visit_date = visit_date + 1, end_date = end_date + 1 where id = 'f1800000-0000-4000-8000-000000000101';
-- and one row whose Time Spent an admin corrected afterwards (case 2): its logged new_time_spent_mins no longer matches -> left alone
update public.sa_inspections_det set time_spent_mins = 55 where id = 'f1800000-0000-4000-8000-000000000102';
select is(pg_temp.run_rollback(), 2 * ((select count(*)::int from cases where exp_cat is null) + 1) - 2,
          'the rollback restores every logged row except the two an admin changed afterwards');
-- Failure caught: a rollback that restores dates but leaves the overwritten Time Spent (or overwrites a later admin correction).
select is((select count(*)::int from public.sa_inspections_det d join exp_mins e on d.id = ('f1800000-0000-4000-8000-0000000001' || lpad(e.n::text, 2, '0'))::uuid
            where d.visit_date is null and d.time_spent_mins is distinct from 77),
          0, 'every rolled-back row holds its OLD time_spent_mins again (77)');
select is((select time_spent_mins from public.sa_inspections_det where id = 'f1800000-0000-4000-8000-000000000102'), 55,
          'a row whose time_spent_mins was edited after the backfill is not rolled back (the admin value stays)');
select is((select time_spent_mins from public.sa_inspections_det where id = 'f1800000-0000-4000-8000-000000000101'), 90,
          'a row whose dates were edited after the backfill keeps its span minutes too');
select isnt((select visit_date from public.sa_inspections_det where id = 'f1800000-0000-4000-8000-000000000101'), null, 'the admin-corrected row was NOT reverted');
select is((select visit_date from public.sa_inspections_det where id = 'f1800000-0000-4000-8000-000000000203'), null, 'a restored row is undated again');
select is((select visit_date from public.sa_inspections_det where id = 'f1800000-0000-4000-8000-000000000201'), '2026-09-01'::date, 'rows the backfill never touched are not rolled back');
select is(pg_temp.run_rollback(), 0, 'the rollback is idempotent: a second run changes 0 rows');

-- ===== 20261218100200: owner-approved overnight rows ==========================================================================
-- case rows whose category is overnight_proposed: use the first two
create temp table ov on commit drop as
  select c.n, c.submitted_at, c.time_in, c.time_out, c.exp_pv, c.exp_pe, row_number() over (order by c.n) as rn from cases c where c.exp_cat = 'overnight_proposed';
create function pg_temp.run_approved(v_approved jsonb) returns int language plpgsql as $f$
declare v_t text; n int; total int := 0;
begin
  foreach v_t in array array['sa_inspections_det', 'sa_inspections_planet_sports_det'] loop
    execute format($q$
      with ap as (select * from jsonb_to_recordset($1) as a(tbl text, id uuid, visit_date date, end_date date, time_in time, time_out time, submitted_at timestamptz) where a.tbl = %1$L),
      cand as (
        select t.id, t.time_spent_mins as prev_mins from public.%1$I t join ap on t.id = ap.id
         where t.visit_date is null and t.time_in = ap.time_in and t.time_out = ap.time_out and t.submitted_at = ap.submitted_at
           and t.time_in < time '24:00' and t.time_out < time '24:00'
           for update of t
      ), upd as (
        update public.%1$I t set visit_date = ap.visit_date, end_date = ap.end_date,
               time_spent_mins = ((ap.end_date - ap.visit_date) * 1440
                                + (extract(hour from t.time_out) * 60 + extract(minute from t.time_out))
                                - (extract(hour from t.time_in) * 60 + extract(minute from t.time_in)))::int
          from ap, cand
         where t.id = ap.id and t.id = cand.id
        returning t.id, t.time_in, t.time_out, t.submitted_at, t.visit_date, t.end_date, cand.prev_mins, t.time_spent_mins
      ), ins as (
        insert into public.det_visit_backfill_log (migration, tbl, row_id, category, prev_visit_date, prev_end_date, new_visit_date, new_end_date, time_in, time_out, submitted_at,
                                                   prev_time_spent_mins, new_time_spent_mins)
        select '20261218100200', %1$L, id, 'overnight_approved', null, null, visit_date, end_date, time_in, time_out, submitted_at, prev_mins, time_spent_mins from upd returning 1
      ) select count(*) from ins $q$, v_t) into n using v_approved;
    total := total + n;
  end loop;
  return total;
end $f$;
select is(pg_temp.run_approved('[]'::jsonb), 0, 'an EMPTY approved list is a no-op');
select is(pg_temp.run_approved((select jsonb_agg(x) from (
            select 'sa_inspections_det' as tbl, ('f1800000-0000-4000-8000-0000000001' || lpad(n::text, 2, '0'))::uuid as id, exp_pv as visit_date, exp_pe as end_date, time_in, time_out, submitted_at
              from ov where rn = 1
            union all   -- the second row: the approved time_out no longer matches the stored one -> skipped
            select 'sa_inspections_det', ('f1800000-0000-4000-8000-0000000001' || lpad(n::text, 2, '0'))::uuid, exp_pv, exp_pe, time_in, time_out + interval '1 minute', submitted_at
              from ov where rn = 2) x)),
          1, 'an approved row that still matches is dated; one whose time_out changed is skipped');
select is((select count(*)::int from public.det_visit_backfill_log where category = 'overnight_approved'), 1, 'only the matching approved row is logged overnight_approved');
select is((select count(*)::int from public.sa_inspections_det d join ov on d.id = ('f1800000-0000-4000-8000-0000000001' || lpad(ov.n::text, 2, '0'))::uuid where ov.rn = 2 and d.visit_date is null),
          1, 'the skipped approved row is still undated');
-- Failure caught: an approved overnight row is dated but credited the same-day (negative / wrong) minutes, or keeps the stale Time Spent.
-- First overnight case (n = 12): 23:00 -> 01:00 next day = 120 min; the seed's stale value was 77.
select is((select time_spent_mins from public.sa_inspections_det where id = 'f1800000-0000-4000-8000-000000000112'), 120,
          'an approved overnight row gets the overnight span (time_out + 24 h - time_in) as time_spent_mins');
select is((select count(*)::int from public.det_visit_backfill_log where category = 'overnight_approved' and row_id = 'f1800000-0000-4000-8000-000000000112'
             and prev_time_spent_mins = 77 and new_time_spent_mins = 120),
          1, 'the overnight log row holds prev (77) and new (120) time_spent_mins');
select is((select time_spent_mins from public.sa_inspections_det d join ov on d.id = ('f1800000-0000-4000-8000-0000000001' || lpad(ov.n::text, 2, '0'))::uuid where ov.rn = 2),
          77, 'the skipped approved row keeps its time_spent_mins');
select is(pg_temp.run_approved((select jsonb_agg(x) from (select 'sa_inspections_det' as tbl, ('f1800000-0000-4000-8000-0000000001' || lpad(n::text, 2, '0'))::uuid as id,
            exp_pv as visit_date, exp_pe as end_date, time_in, time_out, submitted_at from ov where rn = 1) x)), 0, 'approving an already-dated row again changes nothing');

-- Failure caught: an owner-approved tuple for a row holding a 24:00 time (the listing used to class 24:00 -> 01:00 as overnight_proposed) reaches the
-- UPDATE, trips det_visit_span_valid (23514) and aborts the whole approved-overnight migration. It must be skipped and the row stay undated.
select is(pg_temp.run_approved((select jsonb_agg(x) from (select 'sa_inspections_det' as tbl, 'f1800000-0000-4000-8000-000000000120'::uuid as id,
            '2026-10-30'::date as visit_date, '2026-10-31'::date as end_date, '24:00:00'::time as time_in, '01:00:00'::time as time_out,
            '2026-10-30T14:00:00Z'::timestamptz as submitted_at) x)), 0, 'an approved tuple for a 24:00 row is skipped, the migration completes');
select is((select count(*)::int from public.sa_inspections_det where id = 'f1800000-0000-4000-8000-000000000120' and visit_date is null), 1, 'the 24:00 row stays undated');

-- ===== privileges ===========================================================================================================
set local role authenticated;
select throws_ok($$ select count(*) from public.det_visit_backfill_log $$, '42501', null, 'authenticated cannot read the backfill log');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.det_visit_backfill_log $$, '42501', null, 'anon cannot read the backfill log');
reset role;
select ok((select relrowsecurity from pg_class where oid = 'public.det_visit_backfill_log'::regclass)
          and not exists (select 1 from pg_policies where tablename = 'det_visit_backfill_log'), 'the log table has RLS on and no policies');

select * from finish();
rollback;
