-- Proof for the "DAR not filed" morning-digest RPC (follow-up 8 of #1392, database half), executed as the real session
-- roles (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
--
-- Under test (supabase/migrations/20261013150000_dar_not_filed_digest.sql):
--   * public.dar_not_filed_digest(date)  STABLE SECURITY DEFINER, service_role only. One row per DAR-enrolled site that
--     the supervisor sweeper (cron_dar_check_deadlines) watches, with a category for the work date: filed /
--     cannot_file / not_yet_due / missed, plus the last date a DAR was submitted or amended on or before it.
--   * the registry row `admin / dar.not_filed_digest` and its cursor in app_settings.
--
-- Work date W is "today in Manila minus 5 days" so every fixture deadline has long passed; the not_yet_due arms use
-- today's Manila date, whose deadline (end of that day + the site's minutes + 60) is always still in the future.
--
-- Synthetic fixtures only (fixed UUIDs); everything rolls back. The detachments carry no duty windows, so dar_deadline_ts
-- falls back to the PHT midnight after the work date.
begin;
create extension if not exists pgtap with schema extensions;
select plan(37);

select set_config('dnf.w', ((now() at time zone 'Asia/Manila')::date - 5)::text, false);
select set_config('dnf.t', ((now() at time zone 'Asia/Manila')::date)::text, false);

insert into public.clients (id, name) values ('c5c5c5c5-0000-4000-8000-000000000001', 'pgTAP DNF Client');

-- 01 filed · 02 missed (draft + older filings + a LATER filing) · 03 no posts · 04 only post made after W
-- 05 only an inactive post · 06 not a DAR site · 07 terminated · (08 unused) · 09 filed via an amended row
-- 10 missed, never filed · 11 missed, only an amended row older than W · 12 post made early on W (PHT) · 13 draft only
insert into public.detachments (id, name, area, city, client_id, start_date, is_dar_enabled, status, dar_submit_deadline_minutes) values
  ('e5e5e5e5-0000-4000-8000-000000000001', 'pgTAP DNF 01 filed',        'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', true,  'operational', 120),
  ('e5e5e5e5-0000-4000-8000-000000000002', 'pgTAP DNF 02 missed',       'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', true,  'single_post', 120),
  ('e5e5e5e5-0000-4000-8000-000000000003', 'pgTAP DNF 03 no posts',     'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', true,  'operational', 120),
  ('e5e5e5e5-0000-4000-8000-000000000004', 'pgTAP DNF 04 late post',    'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', true,  'operational', 120),
  ('e5e5e5e5-0000-4000-8000-000000000005', 'pgTAP DNF 05 inactive post','NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', true,  'operational', 120),
  ('e5e5e5e5-0000-4000-8000-000000000006', 'pgTAP DNF 06 not DAR',      'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', false, 'operational', 120),
  ('e5e5e5e5-0000-4000-8000-000000000007', 'pgTAP DNF 07 terminated',   'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', true,  'operational', 120),
  ('e5e5e5e5-0000-4000-8000-000000000009', 'pgTAP DNF 09 amended',     'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', true,  'operational', 120),
  ('e5e5e5e5-0000-4000-8000-000000000010', 'pgTAP DNF 10 never filed',  'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', true,  'operational', 120),
  ('e5e5e5e5-0000-4000-8000-000000000011', 'pgTAP DNF 11 old amended',  'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', true,  'operational', 120),
  ('e5e5e5e5-0000-4000-8000-000000000012', 'pgTAP DNF 12 post on W',    'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', true,  'operational', 120),
  ('e5e5e5e5-0000-4000-8000-000000000013', 'pgTAP DNF 13 draft only',   'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', true,  'operational', 120);

-- 07 is terminated with its last day served (the termination guard refuses a terminated site without one).
update public.detachments set status = 'terminated', end_date = '2026-01-31' where id = 'e5e5e5e5-0000-4000-8000-000000000007';

-- Posts. created_at is explicit: the "encodable" rule compares its PHT date with the work date.
insert into public.detachment_posts (id, detachment_id, post_code, post_name, is_active, created_at) values
  ('f5f5f5f5-0000-4000-8000-000000000001', 'e5e5e5e5-0000-4000-8000-000000000001', 'P1', 'Post 1', true,  '2026-01-01T00:00:00Z'),
  ('f5f5f5f5-0000-4000-8000-000000000002', 'e5e5e5e5-0000-4000-8000-000000000002', 'P1', 'Post 1', true,  '2026-01-01T00:00:00Z'),
  -- 04: created at noon PHT on the day AFTER W, so it did not exist on W
  ('f5f5f5f5-0000-4000-8000-000000000004', 'e5e5e5e5-0000-4000-8000-000000000004', 'P1', 'Post 1', true,
     (((current_setting('dnf.w')::date + 1)::timestamp + interval '12 hours') at time zone 'Asia/Manila')),
  ('f5f5f5f5-0000-4000-8000-000000000005', 'e5e5e5e5-0000-4000-8000-000000000005', 'P1', 'Post 1', false, '2026-01-01T00:00:00Z'),
  ('f5f5f5f5-0000-4000-8000-000000000006', 'e5e5e5e5-0000-4000-8000-000000000006', 'P1', 'Post 1', true,  '2026-01-01T00:00:00Z'),
  ('f5f5f5f5-0000-4000-8000-000000000007', 'e5e5e5e5-0000-4000-8000-000000000007', 'P1', 'Post 1', true,  '2026-01-01T00:00:00Z'),
  ('f5f5f5f5-0000-4000-8000-000000000009', 'e5e5e5e5-0000-4000-8000-000000000009', 'P1', 'Post 1', true,  '2026-01-01T00:00:00Z'),
  ('f5f5f5f5-0000-4000-8000-000000000010', 'e5e5e5e5-0000-4000-8000-000000000010', 'P1', 'Post 1', true,  '2026-01-01T00:00:00Z'),
  ('f5f5f5f5-0000-4000-8000-000000000011', 'e5e5e5e5-0000-4000-8000-000000000011', 'P1', 'Post 1', true,  '2026-01-01T00:00:00Z'),
  -- 12: created at 00:30 PHT on W itself (that is the evening BEFORE in UTC): still exists on W
  ('f5f5f5f5-0000-4000-8000-000000000012', 'e5e5e5e5-0000-4000-8000-000000000012', 'P1', 'Post 1', true,
     ((current_setting('dnf.w')::date::timestamp + interval '30 minutes') at time zone 'Asia/Manila')),
  ('f5f5f5f5-0000-4000-8000-000000000013', 'e5e5e5e5-0000-4000-8000-000000000013', 'P1', 'Post 1', true,  '2026-01-01T00:00:00Z');

-- DAR rows (no guard: an unmanned submitted cell is enough, and it fires no DTR write).
insert into public.dar_entries (detachment_id, post_id, work_date, shift, status_code, draft_or_submitted) values
  ('e5e5e5e5-0000-4000-8000-000000000001', 'f5f5f5f5-0000-4000-8000-000000000001', current_setting('dnf.w')::date,     'DS', 'present', 'submitted'),
  -- 02: a draft on W (does not file it), filings 2 and 3 days before, and one DATED AFTER W (must not count as "last filed")
  ('e5e5e5e5-0000-4000-8000-000000000002', 'f5f5f5f5-0000-4000-8000-000000000002', current_setting('dnf.w')::date,     'DS', 'present', 'draft'),
  ('e5e5e5e5-0000-4000-8000-000000000002', 'f5f5f5f5-0000-4000-8000-000000000002', current_setting('dnf.w')::date - 2, 'DS', 'present', 'submitted'),
  ('e5e5e5e5-0000-4000-8000-000000000002', 'f5f5f5f5-0000-4000-8000-000000000002', current_setting('dnf.w')::date - 3, 'DS', 'present', 'amended'),
  ('e5e5e5e5-0000-4000-8000-000000000002', 'f5f5f5f5-0000-4000-8000-000000000002', current_setting('dnf.w')::date + 1, 'DS', 'present', 'submitted'),
  ('e5e5e5e5-0000-4000-8000-000000000009', 'f5f5f5f5-0000-4000-8000-000000000009', current_setting('dnf.w')::date,     'DS', 'present', 'amended'),
  ('e5e5e5e5-0000-4000-8000-000000000011', 'f5f5f5f5-0000-4000-8000-000000000011', current_setting('dnf.w')::date - 4, 'DS', 'present', 'amended'),
  ('e5e5e5e5-0000-4000-8000-000000000013', 'f5f5f5f5-0000-4000-8000-000000000013', current_setting('dnf.w')::date,     'DS', 'present', 'draft');

select has_function('public', 'dar_not_filed_digest', array['date'], 'the digest RPC exists');

-- ===== as service_role: the work date W (deadline long past) =================================================================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
create temp table dnf_w as
  select o.*
    from public.dar_not_filed_digest(current_setting('dnf.w')::date) with ordinality as o(detachment_id, detachment_name, category, deadline_at, last_filed_date, ord)
   where o.detachment_id::text like 'e5e5e5e5-0000-4000-8000-0000000000%';
create temp table dnf_t as
  select o.*
    from public.dar_not_filed_digest(current_setting('dnf.t')::date) as o
   where o.detachment_id::text like 'e5e5e5e5-0000-4000-8000-0000000000%';
reset role;

-- who is in the result at all: exactly the DAR sites the sweeper watches (not 06 non-DAR, 07 terminated; a zero-minute site cannot exist: detachments_dar_submit_deadline_minutes_positive_check)
select is((select count(*)::int from dnf_w), 10, 'ten enrolled sites are listed');
select is((select count(*)::int from dnf_w where detachment_id in
           ('e5e5e5e5-0000-4000-8000-000000000006', 'e5e5e5e5-0000-4000-8000-000000000007')), 0,
          'a non-DAR site and a terminated site are absent');
select is((select count(*)::int from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000002'), 1,
          'a single_post site is listed (once)');

-- categories
select is((select category from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000001'), 'filed', 'a submitted row for W: filed');
select is((select category from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000009'), 'filed', 'an amended row for W: filed');
select is((select category from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000002'), 'missed',
          'a draft on W plus filings on other dates: missed');
select is((select category from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000013'), 'missed', 'a draft-only site: missed');
select is((select category from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000010'), 'missed', 'never filed, deadline past: missed');
select is((select category from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000011'), 'missed', 'only an older amended row: missed');
select is((select category from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000012'), 'missed',
          'a post created at 00:30 PHT on W already existed on W: missed, not cannot_file');
select is((select category from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000003'), 'cannot_file', 'no posts at all: cannot_file');
select is((select category from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000004'), 'cannot_file',
          'the only active post was created after W: cannot_file');
select is((select category from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000005'), 'cannot_file',
          'an inactive post does not count: cannot_file');

-- last_filed_date
select is((select last_filed_date from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000001'), current_setting('dnf.w')::date,
          'last filed = W for a site that filed W');
select is((select last_filed_date from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000002'), current_setting('dnf.w')::date - 2,
          'last filed = the newest submitted/amended date on or before W (the draft on W and the filing after W are ignored)');
select is((select last_filed_date from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000011'), current_setting('dnf.w')::date - 4,
          'an amended row counts as a filing');
select is((select last_filed_date from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000010'), null::date, 'never filed: NULL');
select is((select last_filed_date from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000013'), null::date, 'a draft is not a filing: NULL');

-- deadline_at = the moment the supervisor alert fires
select is((select deadline_at from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000002'),
          public.dar_deadline_ts('e5e5e5e5-0000-4000-8000-000000000002', current_setting('dnf.w')::date) + interval '60 minutes',
          'deadline_at = dar_deadline_ts + 60 minutes');
select is((select deadline_at from dnf_w where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000002'),
          (((current_setting('dnf.w')::date + 1)::timestamp + interval '180 minutes') at time zone 'Asia/Manila'),
          'with no duty windows that is PHT midnight after W + the site''s 120 minutes + 60');

-- ===== today's Manila date: the deadline is still ahead ====================================================================
select is((select category from dnf_t where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000002'), 'not_yet_due',
          'today, not filed, deadline ahead: not_yet_due');
select is((select category from dnf_t where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000010'), 'not_yet_due',
          'a never-filed site is not_yet_due until its deadline');
select is((select category from dnf_t where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000003'), 'cannot_file',
          'cannot_file wins over not_yet_due');
select is((select category from dnf_t where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000004'), 'not_yet_due',
          'the post made after W exists today, so today it is encodable: not_yet_due');
select is((select last_filed_date from dnf_t where detachment_id = 'e5e5e5e5-0000-4000-8000-000000000002'), current_setting('dnf.w')::date + 1,
          'for today the filing dated W+1 is now on or before the work date and counts');

-- ===== ordering: missed, cannot_file, not_yet_due, filed; by name inside a category =========================================
select ok((select bool_and(rk >= coalesce(prev, 0)) from
            (select case category when 'missed' then 1 when 'cannot_file' then 2 when 'not_yet_due' then 3 else 4 end as rk,
                    lag(case category when 'missed' then 1 when 'cannot_file' then 2 when 'not_yet_due' then 3 else 4 end) over (order by ord) as prev
               from dnf_w) s),
          'rows come back missed, cannot_file, not_yet_due, filed');
select is((select array_agg(detachment_name order by ord) from dnf_w),
          (select array_agg(detachment_name order by case category when 'missed' then 1 when 'cannot_file' then 2 when 'not_yet_due' then 3 else 4 end,
                                                detachment_name) from dnf_w),
          'and by detachment name inside a category');
select is((select category from dnf_w order by ord limit 1), 'missed', 'missed sites are first');

-- ===== registry + cursor =====================================================================================================
select is((select count(*)::int from public.notification_registry where source = 'admin' and key = 'dar.not_filed_digest'), 1,
          'the registry row exists');
select is((select channels from public.notification_registry where source = 'admin' and key = 'dar.not_filed_digest'), array['in_app'],
          'in-app only');
select ok((select route_via_registry and enabled and not mandatory and action_required
             from public.notification_registry where source = 'admin' and key = 'dar.not_filed_digest'),
          'routed by the registry, enabled, mutable, action required');
select is((select count(*)::int from public.app_settings where key = 'dar.not_filed_digest.last_work_date' and value = ''), 1,
          'the last_work_date cursor starts empty');

-- ===== grants =================================================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"00000000-0000-4000-8000-000000000001"}', true);
select throws_ok($$select * from public.dar_not_filed_digest(current_date)$$, '42501', null, 'a signed-in session cannot call it');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$select * from public.dar_not_filed_digest(current_date)$$, '42501', null, 'anon cannot call it');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$select * from public.dar_not_filed_digest(current_date)$$, 'service_role can');
reset role;
select is((select provolatile::text from pg_proc where oid = 'public.dar_not_filed_digest(date)'::regprocedure), 's', 'the function is STABLE (read-only)');

select * from finish();
rollback;
