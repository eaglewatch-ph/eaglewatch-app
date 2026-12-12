-- Proof for the "days without DAR" rule (supabase/migrations/20261020100000_dar_days_without.sql), run by
-- `supabase test db` (scripts/verify.mjs `db` step) on the replayed schema.
--
-- Under test:
--   * public.dar_days_without_core(p_date, p_detachment_ids, p_now)  the rule; p_now is pinned explicitly below
--   * public.dar_days_without(p_date, p_detachment_ids)              admin-tier dashboard wrapper (now())
--   * public.dar_not_filed_digest_v2(p_work_date)                    digest read side (now()), service_role only
--   * public.dar_not_filed_digest(date)                              untouched: still the 5-column shape
--
-- W = today in Manila minus 10. The "pinned" scenarios evaluate the core at a fixed instant relative to W (NOW0 = W+1 12:00
-- PHT unless a case says otherwise), so they do not depend on the wall clock; the parity and dashboard-path scenarios use the
-- real now() through the two RPCs and a work date (W) whose deadlines have long passed.
--
-- Sites (e6e6...NN). Unless noted: DAR-enabled, operational, 120 deadline minutes, no duty windows (so dar_deadline_ts is
-- PHT midnight after the work date + 120 min, and the alert deadline is +60 more = D+1 03:00), one active post from 2020,
-- no recorded dar_enabled_at.
--   01 night-shift window ending 07:00 -> deadline for D = D+1 10:00      02 4320 deadline minutes, filing W-7
--   03 filed W                      04 last filing W-4                     05 never filed, enabled W-2
--   06 draft W + filing W-1         07 amended W                           08 enabled W-1, filing W-5 (before the anchor)
--   09 filings W-3 and W+1          11 no posts                            12 only post created after W
--   13 filed W, post deactivated    14 enabled W-20, filing W-6, old post deactivated and replaced at W-3
--   15 enabled 2026-03-01 23:30 UTC 17 527040 deadline minutes, filing W-400
--   19 terminated                   20 not a DAR site
--   21 enabled W-19, never filed, sole post created W (nothing to file before it)
--   22 enabled W-19, never filed, post deactivated and replaced: first post W-19, replacement W
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(83);

select set_config('dw.w', ((now() at time zone 'Asia/Manila')::date - 10)::text, false);

create function pg_temp.w() returns date language sql as $$ select current_setting('dw.w')::date $$;
create function pg_temp.sid(n int) returns uuid language sql
  as $$ select format('e6e6e6e6-0000-4000-8000-0000000000%s', lpad(n::text, 2, '0'))::uuid $$;
-- the instant "W + d days, at hh:mm PHT"
create function pg_temp.at(d int, t time) returns timestamptz language sql
  as $$ select ((pg_temp.w() + d)::timestamp + t) at time zone 'Asia/Manila' $$;

insert into public.clients (id, name) values ('c6c6c6c6-0000-4000-8000-000000000001', 'pgTAP DW Client');

insert into public.detachments (id, name, area, city, client_id, start_date, is_dar_enabled, status, dar_submit_deadline_minutes,
                                dar_enabled_at, duty_ns_start, duty_ns_end)
select pg_temp.sid(s.n), 'pgTAP DW ' || lpad(s.n::text, 2, '0') || ' ' || s.label, 'NCR', 'Pgtap City',
       'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01', true, 'operational', s.mins, s.enabled_at, s.ns_start, s.ns_end
  from (values
    (1,  'night shift',    120,    null::timestamptz,                  '19:00'::time, '07:00'::time),
    (2,  'offset 4320',    4320,   null,                               null,          null),
    (3,  'filed W',        120,    null,                               null,          null),
    (4,  'last W-4',       120,    null,                               null,          null),
    (5,  'never filed',    120,    pg_temp.at(-2, '12:00'),            null,          null),
    (6,  'draft W',        120,    null,                               null,          null),
    (7,  'amended W',      120,    null,                               null,          null),
    (8,  're-enabled',     120,    pg_temp.at(-1, '12:00'),            null,          null),
    (9,  'filing after',   120,    null,                               null,          null),
    (11, 'no posts',       120,    null,                               null,          null),
    (12, 'late post',      120,    null,                               null,          null),
    (13, 'posts gone',     120,    null,                               null,          null),
    (14, 'replaced posts', 120,    pg_temp.at(-20, '12:00'),           null,          null),
    (15, 'utc anchor',     120,    '2026-03-01T23:30:00Z'::timestamptz, null,         null),
    (17, 'offset 527040',  527040, null,                               null,          null),
    (19, 'terminated',     120,    null,                               null,          null),
    (21, 'first post late', 120,   pg_temp.at(-19, '12:00'),           null,          null),
    (22, 'replaced, never', 120,   pg_temp.at(-19, '12:00'),           null,          null),
    (20, 'not dar',        120,    null,                               null,          null)
  ) as s(n, label, mins, enabled_at, ns_start, ns_end);
-- the termination guard wants a last day served
update public.detachments set status = 'terminated', end_date = '2026-01-31' where id = pg_temp.sid(19);
update public.detachments set is_dar_enabled = false where id = pg_temp.sid(20);

-- Posts (created_at drives "could the site file on that date")
insert into public.detachment_posts (id, detachment_id, post_code, post_name, is_active, created_at)
select gen_random_uuid(), pg_temp.sid(s.n), 'P1', 'Post 1', s.active, s.created
  from (values
    (1,  true,  '2020-01-01T00:00:00Z'::timestamptz), (2,  true, '2020-01-01T00:00:00Z'), (3,  true, '2020-01-01T00:00:00Z'),
    (4,  true,  '2020-01-01T00:00:00Z'), (5,  true, '2020-01-01T00:00:00Z'), (6,  true, '2020-01-01T00:00:00Z'),
    (7,  true,  '2020-01-01T00:00:00Z'), (8,  true, '2020-01-01T00:00:00Z'), (9,  true, '2020-01-01T00:00:00Z'),
    (12, true,  pg_temp.at(1, '12:00')),
    (13, false, '2020-01-01T00:00:00Z'),
    (14, false, '2020-01-01T00:00:00Z'),
    (15, true,  '2020-01-01T00:00:00Z'), (17, true, '2020-01-01T00:00:00Z'), (19, true, '2020-01-01T00:00:00Z'),
    (20, true,  '2020-01-01T00:00:00Z'),
    (21, true,  pg_temp.at(0, '12:00')),
    (22, false, pg_temp.at(-19, '13:00'))
  ) as s(n, active, created);
insert into public.detachment_posts (id, detachment_id, post_code, post_name, is_active, created_at, display_order)
  values (gen_random_uuid(), pg_temp.sid(14), 'P2', 'Post 2 (replacement)', true, pg_temp.at(-3, '12:00'), 2),
         (gen_random_uuid(), pg_temp.sid(22), 'P2', 'Post 2 (replacement)', true, pg_temp.at(0, '12:00'), 2);

-- DAR rows: one post per site, shift DS; the post is looked up by site
insert into public.dar_entries (detachment_id, post_id, work_date, shift, status_code, draft_or_submitted)
select pg_temp.sid(f.n), (select p.id from public.detachment_posts p where p.detachment_id = pg_temp.sid(f.n) order by p.post_code limit 1),
       pg_temp.w() + f.d, 'DS', 'present', f.st
  from (values
    (2, -7, 'submitted'), (3, 0, 'submitted'), (4, -4, 'submitted'),
    (6, 0, 'draft'), (6, -1, 'submitted'),
    (7, 0, 'amended'),
    (8, -5, 'submitted'),
    (9, -3, 'submitted'), (9, 1, 'submitted'),
    (13, 0, 'submitted'),
    (14, -6, 'submitted'),
    (17, -400, 'submitted')
  ) as f(n, d, st);

select has_function('public', 'dar_days_without_core', array['date', 'uuid[]', 'timestamptz'], 'the core exists');
select has_function('public', 'dar_days_without', array['date', 'uuid[]'], 'the dashboard wrapper exists');
select has_function('public', 'dar_not_filed_digest_v2', array['date'], 'digest v2 exists');

-- ===== deadline boundary: night-shift site 01, deadline for D = D+1 10:00 PHT =================================================
select is((select cutoff_date from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(1)], pg_temp.at(1, '09:59'))),
          pg_temp.w() - 1, '09:59 on W+1: W has not passed its alert deadline yet, so the cutoff is W-1');
select is((select cutoff_date from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(1)], pg_temp.at(1, '10:00'))),
          pg_temp.w(), 'at exactly 10:00 the deadline has passed (<= p_now): the cutoff is W');
select is((select cutoff_date from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(1)], pg_temp.at(1, '10:01'))),
          pg_temp.w(), 'at 10:01 the cutoff is still W');
select is((select day_state from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(1)], pg_temp.at(1, '09:59'))),
          'not_yet_due', 'day W, unfiled, at 09:59: not_yet_due');
select is((select day_state from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(1)], pg_temp.at(1, '10:00'))),
          'missed', 'day W, unfiled, at exactly 10:00: missed');
select is((select day_state from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(1)], pg_temp.at(1, '10:01'))),
          'missed', 'day W, unfiled, at 10:01: missed');
select is((select deadline_at from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(1)], pg_temp.at(1, '10:00'))),
          pg_temp.at(1, '10:00'), 'deadline_at = shift end 07:00 + 120 + the 60-minute alert delay, on W+1');
select is((select day_state from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(1)], pg_temp.at(1, '10:00'))),
          'not_yet_due', 'day W+1 itself is not due until W+2 10:00');
select is((select days_without from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(1)], pg_temp.at(1, '10:00'))),
          null::int, 'legacy site (no dar_enabled_at) that never filed: no number, no error');
select is((select never_filed from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(1)], pg_temp.at(1, '10:00'))),
          true, 'legacy site that never filed: never_filed');
select is((select anchor_date from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(1)], pg_temp.at(1, '10:00'))),
          null::date, 'dar_enabled_at NULL: anchor_date NULL');

-- ===== huge deadline offsets: the cutoff search has no fixed walk-back cap ====================================================
-- 4320 min: the alert for D fires at D+4 01:00, so at W+1 12:00 the newest passed date is W-3.
select is((select cutoff_date from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(2)], pg_temp.at(1, '12:00'))),
          pg_temp.w() - 3, '4320-minute offset: cutoff found 4 days back');
select is((select days_without from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(2)], pg_temp.at(1, '12:00'))),
          4, '... and the streak runs from the W-7 filing to that cutoff');
select is((select cutoff_date from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(17)], pg_temp.at(1, '12:00'))),
          pg_temp.w() - 366, '527040-minute offset (> 366 days): cutoff found 366 days back');
select is((select days_without from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(17)], pg_temp.at(1, '12:00'))),
          34, '... NULL anchor, filing 400 days back: positive streak');

-- ===== streak arithmetic ======================================================================================================
select is((select days_without from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(3)], pg_temp.at(1, '12:00'))),
          0, 'filed on the cutoff date: 0 days without');
select is((select days_without from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(4)], pg_temp.at(1, '12:00'))),
          4, 'last filing W-4, cutoff W: 4');
select is((select last_filed_date from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(4)], pg_temp.at(1, '12:00'))),
          pg_temp.w() - 4, '... last_filed_date W-4');
select is((select days_without from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(5)], pg_temp.at(1, '12:00'))),
          3, 'never filed, enabled W-2, cutoff W: 3 (W-2, W-1, W)');
select is((select never_filed from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(5)], pg_temp.at(1, '12:00'))),
          true, '... and never_filed');
select is((select days_without from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(6)], pg_temp.at(1, '12:00'))),
          1, 'a draft on W is not a filing: the W-1 filing leaves 1 day without');
select is((select day_state from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(6)], pg_temp.at(1, '12:00'))),
          'missed', '... and day W is missed');
select is((select last_filed_date from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(6)], pg_temp.at(1, '12:00'))),
          pg_temp.w() - 1, '... last_filed_date ignores the draft');
select is((select day_state from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(7)], pg_temp.at(1, '12:00'))),
          'filed', 'an amended row counts as a filing: filed');
select is((select days_without from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(7)], pg_temp.at(1, '12:00'))),
          0, '... 0 days without');

-- ===== anchor: filings before it and after p_date are ignored =================================================================
select is((select last_filed_date from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(8)], pg_temp.at(1, '12:00'))),
          null::date, 're-enabled site: the filing dated before the anchor is ignored');
select is((select never_filed from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(8)], pg_temp.at(1, '12:00'))),
          true, '... so it reads never_filed');
select is((select days_without from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(8)], pg_temp.at(1, '12:00'))),
          2, '... and counts from the anchor: W-1 and W');
select is((select last_filed_date from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(9)], pg_temp.at(1, '12:00'))),
          pg_temp.w() - 3, 'a filing after p_date (W+1) is ignored');
select is((select days_without from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(9)], pg_temp.at(1, '12:00'))),
          3, '... streak W-3 to W is 3');
select is((select day_state from public.dar_days_without_core(pg_temp.w() - 3, array[pg_temp.sid(8)], pg_temp.at(1, '12:00'))),
          'not_counted', 'p_date before the anchor: not_counted');
select is((select days_without from public.dar_days_without_core(pg_temp.w() - 3, array[pg_temp.sid(8)], pg_temp.at(1, '12:00'))),
          null::int, '... no number');
select is((select day_state from public.dar_days_without_core(pg_temp.w() + 2, array[pg_temp.sid(3)], pg_temp.at(1, '12:00'))),
          'not_counted', 'p_date after today (PHT of p_now): not_counted');
select is((select anchor_date from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(15)], pg_temp.at(1, '12:00'))),
          '2026-03-02'::date, 'dar_enabled_at 2026-03-01 23:30 UTC is 07:30 PHT on 03-02: the anchor is the PHT date');

-- ===== never filed: the streak starts at the site's first post, not at enrolment ===========================================
-- 21: enabled W-19 but its only post appeared on W; the 19 earlier days could not have been filed, so W counts 1 (not 20).
select is((select days_without from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(21)], pg_temp.at(1, '12:00'))),
          1, 'enabled W-19, first post created on W: only W counts (1), not the 20 days since enrolment');
-- 22: the original post (inactive now) dates from W-19; replaced posts keep the history, so the streak still starts at W-19.
select is((select days_without from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(22)], pg_temp.at(1, '12:00'))),
          20, 'inactive first post at W-19 + replacement at W: the streak still counts from W-19 (20)');
-- cutoff W-2 (the alert for W-1 fires at W 03:00) is before the first post (W): nothing countable, clamped to 0 rather than -1
select is((select days_without from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(21)], pg_temp.at(0, '01:00'))),
          0, 'cutoff earlier than the first post: clamped to 0, never negative');

-- ===== cannot_file ============================================================================================================
select is((select day_state from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(11)], pg_temp.at(1, '12:00'))),
          'cannot_file', 'no posts: cannot_file');
select is((select days_without from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(11)], pg_temp.at(1, '12:00'))),
          null::int, '... no number');
select is((select day_state from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(12)], pg_temp.at(1, '12:00'))),
          'cannot_file', 'the only post was created after p_date: cannot_file');
select is((select day_state || ':' || days_without from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(13)], pg_temp.at(1, '12:00'))),
          'filed:0', 'filed on p_date with every post since deactivated: filed, 0');
select is((select last_filed_date || ':' || days_without from public.dar_days_without_core(pg_temp.w() + 1, array[pg_temp.sid(14)], pg_temp.at(1, '12:00'))),
          (pg_temp.w() - 6)::text || ':6', 'posts replaced after the last filing: history and count are kept (no anchor move)');

-- ===== scope ==================================================================================================================
select throws_ok(
  $$insert into public.detachments (id, name, area, city, client_id, start_date, is_dar_enabled, status, dar_submit_deadline_minutes)
    values ('e6e6e6e6-0000-4000-8000-000000000018', 'pgTAP DW 18 zero minutes', 'NCR', 'Pgtap City',
            'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01', true, 'operational', 0)$$,
  '23514', null, 'a zero-minute site cannot exist (CHECK), so the core never sees one');
select is((select day_state from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(19)], pg_temp.at(1, '12:00'))),
          'not_counted', 'a terminated site asked for by id: not_counted');
select is((select day_state from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(20)], pg_temp.at(1, '12:00'))),
          'not_counted', 'a non-DAR site asked for by id: not_counted');
select is((select count(*)::int from public.dar_days_without_core(pg_temp.w(), null, pg_temp.at(1, '12:00')) c
            where c.detachment_id in (pg_temp.sid(19), pg_temp.sid(20))), 0,
          'NULL ids = the sweeper scope: terminated and non-DAR sites are absent');

select is((select count(*)::int from public.dar_days_without_core(pg_temp.w(), null, pg_temp.at(1, '12:00')) c
            where c.detachment_id = any (array(select pg_temp.sid(n) from unnest(array[1,2,3,4,5,6,7,8,9,11,12,13,14,15,17,21,22]) n))), 17,
          '... while the 17 in-scope fixture sites are all present (the zero above is not vacuous)');

-- ===== no deadline has passed yet: cutoff NULL -> 0 ===========================================================================
-- site 08 was enabled W-1 12:00; at W 01:00 the alert for W-1 (W 03:00) has not fired, so there is nothing to count
select is((select cutoff_date from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(8)], pg_temp.at(0, '01:00'))),
          null::date, 'no passed deadline since the anchor: cutoff_date NULL');
select is((select days_without from public.dar_days_without_core(pg_temp.w(), array[pg_temp.sid(8)], pg_temp.at(0, '01:00'))),
          0, '... and days_without is 0, not NULL');

-- ===== a far-future p_date is not_counted and cheap ===========================================================================
select set_config('dw.t0', clock_timestamp()::text, false);
create temp table dw_far as
  select c.* from public.dar_days_without_core(pg_temp.w() + 1 + 3650, array[pg_temp.sid(17), pg_temp.sid(1)], pg_temp.at(1, '12:00')) c;
select ok(clock_timestamp() - current_setting('dw.t0')::timestamptz < interval '2 seconds',
          'a p_date ten years ahead returns at once (no long cutoff series)');
select is((select string_agg(distinct day_state, ',') from dw_far), 'not_counted', '... as not_counted');

-- ===== parity with the old digest RPC (real now(); sites whose history is unchanged by the anchor rule) =======================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
create temp table dw_old as
  select o.* from public.dar_not_filed_digest(current_setting('dw.w')::date) o
   where o.detachment_id::text like 'e6e6e6e6-0000-4000-8000-0000000000%';
create temp table dw_v2 as
  select o.* from public.dar_not_filed_digest_v2(current_setting('dw.w')::date) o
   where o.detachment_id::text like 'e6e6e6e6-0000-4000-8000-0000000000%';
create temp table dw_v2o as
  select o.* from public.dar_not_filed_digest_v2(current_setting('dw.w')::date) with ordinality as o(detachment_id, detachment_name, category, deadline_at, last_filed_date, days_without, never_filed, ord)
   where o.detachment_id::text like 'e6e6e6e6-0000-4000-8000-0000000000%';
-- bad input
select throws_ok($$select * from public.dar_not_filed_digest_v2(null)$$, '22023', null, 'v2 rejects a NULL work date');
select throws_ok($$select * from public.dar_not_filed_digest_v2('-infinity')$$, '22023', null, 'v2 rejects a non-finite work date');
reset role;

select is((select array_agg(detachment_id order by ord) from dw_v2o),
          (select array_agg(detachment_id order by case category when 'missed' then 1 when 'cannot_file' then 2 when 'not_yet_due' then 3 else 4 end,
                                                 detachment_name, detachment_id) from dw_v2o),
          'v2 rows come back missed, cannot_file, not_yet_due, filed, then by name');

select is((select array_agg(detachment_id order by detachment_id) from dw_old),
          (select array_agg(pg_temp.sid(n) order by pg_temp.sid(n)) from unnest(array[1,2,3,4,5,6,7,8,9,11,12,13,14,15,17,21,22]) n),
          'the old RPC returns exactly the 17 in-scope fixture sites');
select is((select array_agg(detachment_id order by detachment_id) from dw_v2),
          (select array_agg(detachment_id order by detachment_id) from dw_old),
          'v2 returns the same sites (terminated, non-DAR and not_counted ones are absent)');
select is((select count(*)::int from dw_v2), 17, 'seventeen rows in v2');
-- digest parity for the never-filed bound: v2 (real now()) reports the same numbers as the pinned core cases above
select is((select days_without from dw_v2 where detachment_id = pg_temp.sid(21)), 1,
          'v2: enabled W-19, first post on W: 1 day without (same as the core)');
select is((select days_without from dw_v2 where detachment_id = pg_temp.sid(22)), 20,
          'v2: replaced-post history kept: 20 days without (same as the core)');
select results_eq(
  $$select detachment_id, category, deadline_at, last_filed_date from dw_v2 where detachment_id <> pg_temp.sid(8) order by detachment_id$$,
  $$select detachment_id, category, deadline_at, last_filed_date from dw_old where detachment_id <> pg_temp.sid(8) order by detachment_id$$,
  'v2 and the old RPC agree on category, deadline_at and last_filed_date for every unchanged-history site');
select is((select last_filed_date from dw_old where detachment_id = pg_temp.sid(8)), pg_temp.w() - 5,
          'intentional difference: the old RPC reports the filing dated before the re-enable anchor');
select is((select last_filed_date from dw_v2 where detachment_id = pg_temp.sid(8)), null::date,
          '... v2 ignores it');
select is((select never_filed from dw_v2 where detachment_id = pg_temp.sid(8)), true, '... and reads never_filed');

-- ===== dashboard path = digest path ===========================================================================================
insert into auth.users (id, email, aud, role) values
  ('a6a6a6a6-0000-4000-8000-0000000000a1', 'pgtap-dw-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a6a6a6a6-0000-4000-8000-0000000000b1', 'pgtap-dw-guard@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a6a6a6a6-0000-4000-8000-0000000000c1', 'pgtap-dw-dm@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'a6a6a6a6-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard'], status = 'active' where id = 'a6a6a6a6-0000-4000-8000-0000000000b1';
-- profiles_elevated_implies_admin refuses an elevated role without the literal 'admin'; drop it for this transaction only so the
-- department manager really lacks it (rolled back at the end; harmless if already retired)
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['department_manager'], status = 'active' where id = 'a6a6a6a6-0000-4000-8000-0000000000c1';

select set_config('dw.ids', (select string_agg(detachment_id::text, ',') from dw_old), false);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a6a6a6a6-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
create temp table dw_dash as
  select o.* from public.dar_days_without(current_setting('dw.w')::date,
    string_to_array(current_setting('dw.ids'), ',')::uuid[]) o;
reset role;

select is((select count(*)::int from dw_dash), 17, 'an admin-tier session gets a row per requested site');
select results_eq(
  $$select detachment_id, day_state, days_without from dw_dash order by detachment_id$$,
  $$select detachment_id, category, days_without from dw_v2 order by detachment_id$$,
  'dashboard wrapper and digest v2 agree on state and days_without for every shared site');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a6a6a6a6-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select throws_ok($$select * from public.dar_days_without(current_date, null)$$, '42501', 'admin tier required',
                 'a signed-in non-admin session is refused by the wrapper (by the gate, not by a missing grant)');
reset role;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a6a6a6a6-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select is((select count(*)::int from public.dar_days_without(current_date, array['e6e6e6e6-0000-4000-8000-000000000001']::uuid[])), 1,
          'a department manager (admin tier, no literal admin role) gets rows from the wrapper');
reset role;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a6a6a6a6-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$select * from public.dar_days_without(null, null)$$, '22023', null, 'the wrapper rejects a NULL date');
select throws_ok($$select * from public.dar_days_without('-infinity', null)$$, '22023', null, 'the wrapper rejects a non-finite date');
reset role;

-- ===== the old RPC is untouched ===============================================================================================
select is(pg_get_function_result('public.dar_not_filed_digest(date)'::regprocedure),
          'TABLE(detachment_id uuid, detachment_name text, category text, deadline_at timestamp with time zone, last_filed_date date)',
          'the old digest RPC still returns its 5-column shape');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$select * from public.dar_not_filed_digest(current_date)$$, 'and service_role can still call it');
reset role;

-- ===== privileges =============================================================================================================
select ok(not has_function_privilege('anon', 'public.dar_days_without_core(date, uuid[], timestamptz)', 'execute'), 'core: anon cannot execute');
select ok(not has_function_privilege('authenticated', 'public.dar_days_without_core(date, uuid[], timestamptz)', 'execute'), 'core: authenticated cannot execute');
select ok(not has_function_privilege('service_role', 'public.dar_days_without_core(date, uuid[], timestamptz)', 'execute'), 'core: service_role cannot execute');
select ok(has_function_privilege('authenticated', 'public.dar_days_without(date, uuid[])', 'execute'), 'wrapper: authenticated can execute');
select ok(not has_function_privilege('anon', 'public.dar_days_without(date, uuid[])', 'execute'), 'wrapper: anon cannot execute');
select ok(not has_function_privilege('service_role', 'public.dar_days_without(date, uuid[])', 'execute'), 'wrapper: service_role cannot execute');
select ok(has_function_privilege('service_role', 'public.dar_not_filed_digest_v2(date)', 'execute'), 'v2: service_role can execute');
select ok(not has_function_privilege('authenticated', 'public.dar_not_filed_digest_v2(date)', 'execute'), 'v2: authenticated cannot execute');
select ok(not has_function_privilege('anon', 'public.dar_not_filed_digest_v2(date)', 'execute'), 'v2: anon cannot execute');

select * from finish();
rollback;
