-- Proof for 20261020100100_dar_enabled_at_restamp_and_metrics.sql, run by `supabase test db` (scripts/verify.mjs `db` step).
--
-- Under test:
--   * public.apply_post_proposal(uuid, uuid, boolean)  an OFF -> ON approval re-stamps dar_enabled_at / dar_enabled_by_user_id;
--     an already-ON site and a p_enable_dar = false approval leave both alone; grants unchanged (service_role only)
--   * public.dar_dashboard_metrics(date, date, uuid[]) eligibility starts on the PHT date of dar_enabled_at; a draft row stamped
--     by the sweeper (escalation_fired_at, no dar_escalations row) counts as escalated; grants: authenticated + service_role,
--     neither anon nor PUBLIC
--
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(28);

-- The old metrics body cast the timestamp with the SESSION zone; pin UTC so the 23:30 UTC case is decisive.
set local timezone = 'UTC';

insert into auth.users (id, email, aud, role) values
  ('a1a1a1a1-0000-4000-8000-0000000000a1', 'pgtap-rs-reviewer@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000b1', 'pgtap-rs-old-enabler@pgtap.invalid', 'authenticated', 'authenticated');

insert into public.clients (id, name) values ('c7c7c7c7-0000-4000-8000-000000000001', 'pgTAP RS Client');

-- 01 OFF with an old stamp + hand-set enabler   02 already ON, stamped   03 OFF, approved with the box unticked
-- 04 metrics site: enabled 2026-03-01 23:30 UTC = 2026-03-02 07:30 PHT
insert into public.detachments (id, name, area, city, client_id, start_date, is_dar_enabled, status, dar_enabled_at, dar_enabled_by_user_id)
values
  ('d7d7d7d7-0000-4000-8000-000000000001', 'pgTAP RS 01 off',     'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', false, 'operational', '2026-01-05T04:00:00Z', 'a1a1a1a1-0000-4000-8000-0000000000b1'),
  ('d7d7d7d7-0000-4000-8000-000000000002', 'pgTAP RS 02 on',      'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', true,  'operational', '2026-02-01T04:00:00Z', 'a1a1a1a1-0000-4000-8000-0000000000b1'),
  ('d7d7d7d7-0000-4000-8000-000000000003', 'pgTAP RS 03 stay off','NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', false, 'operational', '2026-01-05T04:00:00Z', 'a1a1a1a1-0000-4000-8000-0000000000b1'),
  ('d7d7d7d7-0000-4000-8000-000000000004', 'pgTAP RS 04 metrics', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', true,  'operational', '2026-03-01T23:30:00Z', null),
  ('d7d7d7d7-0000-4000-8000-000000000005', 'pgTAP RS 05 legacy',  'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', true,  'operational', null, null);

-- site 01 needs a post: DAR cannot be switched on without one (20270317100000)
insert into public.detachment_posts (id, detachment_id, post_code, post_name, is_active, created_at)
values ('f7f7f7f7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'P1', 'Post 1', true, '2020-01-01T00:00:00Z'),
       ('f7f7f7f7-0000-4000-8000-000000000004', 'd7d7d7d7-0000-4000-8000-000000000004', 'P1', 'Post 1', true, '2020-01-01T00:00:00Z');

-- empty proposals: no items, so the gates pass and only the status flip and the DAR branch run
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by, submitted_at) values
  ('b7b7b7b7-0000-4000-8000-000000000001', 'd7d7d7d7-0000-4000-8000-000000000001', 'submitted', 'a1a1a1a1-0000-4000-8000-0000000000b1', now()),
  ('b7b7b7b7-0000-4000-8000-000000000002', 'd7d7d7d7-0000-4000-8000-000000000002', 'submitted', 'a1a1a1a1-0000-4000-8000-0000000000b1', now()),
  ('b7b7b7b7-0000-4000-8000-000000000003', 'd7d7d7d7-0000-4000-8000-000000000003', 'submitted', 'a1a1a1a1-0000-4000-8000-0000000000b1', now());

-- ===== OFF -> ON re-stamps ==================================================================================================
select lives_ok($$select public.apply_post_proposal('b7b7b7b7-0000-4000-8000-000000000001', 'a1a1a1a1-0000-4000-8000-0000000000a1', true)$$,
                'approving with enable_dar on an OFF site succeeds');
select is((select is_dar_enabled from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000001'), true, 'the OFF site is now ON');
select is((select dar_enabled_at from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000001'), now(),
          'dar_enabled_at is re-stamped to this transaction''s now() (the old 2026-01-05 stamp is gone)');
select is((select dar_enabled_by_user_id from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000001'),
          'a1a1a1a1-0000-4000-8000-0000000000a1'::uuid, 'dar_enabled_by_user_id is the reviewer (the hand-set enabler is replaced)');
select is((select dar_owns_hours_from from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000001'),
          (now() at time zone 'Asia/Manila')::date, 'DAR ownership of hours starts today (PHT), exactly as the activation trigger sets it');

-- ===== already ON: untouched ================================================================================================
select lives_ok($$select public.apply_post_proposal('b7b7b7b7-0000-4000-8000-000000000002', 'a1a1a1a1-0000-4000-8000-0000000000a1', true)$$,
                'approving with enable_dar on an already-ON site succeeds');
select is((select dar_enabled_at from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000002'), '2026-02-01T04:00:00Z'::timestamptz,
          'an already-ON site keeps its stamp');
select is((select dar_enabled_by_user_id from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000002'),
          'a1a1a1a1-0000-4000-8000-0000000000b1'::uuid, 'an already-ON site keeps its enabler');

-- ===== enable_dar = false: stays OFF ========================================================================================
select lives_ok($$select public.apply_post_proposal('b7b7b7b7-0000-4000-8000-000000000003', 'a1a1a1a1-0000-4000-8000-0000000000a1', false)$$,
                'approving with enable_dar off succeeds');
select is((select is_dar_enabled from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000003'), false, 'the site stays OFF');
select is((select dar_enabled_at from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000003'), '2026-01-05T04:00:00Z'::timestamptz,
          'the OFF site keeps its old stamp');
select is((select dar_enabled_by_user_id from public.detachments where id = 'd7d7d7d7-0000-4000-8000-000000000003'),
          'a1a1a1a1-0000-4000-8000-0000000000b1'::uuid, 'the OFF site keeps its enabler');

-- ===== apply_post_proposal grants unchanged =================================================================================
select is((select has_function_privilege('service_role', 'public.apply_post_proposal(uuid, uuid, boolean)', 'execute')), true, 'apply_post_proposal: service_role may execute');
select is((select has_function_privilege('authenticated', 'public.apply_post_proposal(uuid, uuid, boolean)', 'execute')), false, 'apply_post_proposal: authenticated may not');
select is((select has_function_privilege('anon', 'public.apply_post_proposal(uuid, uuid, boolean)', 'execute')), false, 'apply_post_proposal: anon may not');
select is((select p.proacl is not null and not exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0)
             from pg_proc p where p.oid = 'public.apply_post_proposal(uuid, uuid, boolean)'::regprocedure),
          true, 'apply_post_proposal: an explicit ACL exists and PUBLIC is not in it');

-- ===== dar_dashboard_metrics ================================================================================================
-- Site 04 over 2026-03-01 .. 2026-03-04. Enabled 2026-03-01 23:30 UTC = 03-02 07:30 PHT, so 03-02 is the first eligible day
-- (the old ::date cast in a UTC session made 03-01 eligible: 4 days). 03-02: a sweeper-stamped draft, no escalation row.
-- 03-03: a dar_escalations row AND a sweeper-stamped draft (both sources for one day), nothing filed. 03-04: filed on time, with a stamp that must not count (it was filed).
insert into public.dar_entries (detachment_id, post_id, work_date, shift, status_code, draft_or_submitted, escalation_fired_at, is_late) values
  ('d7d7d7d7-0000-4000-8000-000000000004', 'f7f7f7f7-0000-4000-8000-000000000004', '2026-03-02', 'DS', 'present', 'draft',     '2026-03-03T01:00:00Z', false),
  ('d7d7d7d7-0000-4000-8000-000000000004', 'f7f7f7f7-0000-4000-8000-000000000004', '2026-03-04', 'DS', 'present', 'submitted', '2026-03-05T01:00:00Z', false),
  ('d7d7d7d7-0000-4000-8000-000000000004', 'f7f7f7f7-0000-4000-8000-000000000004', '2026-03-03', 'DS', 'present', 'draft',     '2026-03-04T01:00:00Z', false);
insert into public.dar_escalations (detachment_id, work_date) values ('d7d7d7d7-0000-4000-8000-000000000004', '2026-03-03');

select is((select total_eligible_days from public.dar_dashboard_metrics('2026-03-01', '2026-03-04', array['d7d7d7d7-0000-4000-8000-000000000004']::uuid[])),
          3, 'eligibility starts on the PHT enrol date: 03-02, 03-03, 03-04 (not 03-01)');
select is((select days_with_mismatch from public.dar_dashboard_metrics('2026-03-01', '2026-03-04', array['d7d7d7d7-0000-4000-8000-000000000004']::uuid[])),
          2, 'mismatch days: the sweeper-stamped draft day (03-02) and the day with both sources (03-03); the filed stamped day does not count');
select is((select on_time_submissions from public.dar_dashboard_metrics('2026-03-01', '2026-03-04', array['d7d7d7d7-0000-4000-8000-000000000004']::uuid[])),
          1, 'on-time submissions: 03-04');

select is((select days_with_mismatch from public.dar_dashboard_metrics('2026-03-03', '2026-03-03', array['d7d7d7d7-0000-4000-8000-000000000004']::uuid[])),
          1, 'a day with BOTH a dar_escalations row and a stamped draft counts once, not twice');
select is((select completion_pct from public.dar_dashboard_metrics('2026-03-01', '2026-03-04', array['d7d7d7d7-0000-4000-8000-000000000004']::uuid[])),
          33.3, 'completion_pct: 1 submitted of 3 eligible days = 33.3');

-- Legacy site 05: dar_enabled_at IS NULL means every day in the range is eligible (the old body''s NULL branch), nothing crashes.
select lives_ok($$select * from public.dar_dashboard_metrics('2026-03-01', '2026-03-02', array['d7d7d7d7-0000-4000-8000-000000000005']::uuid[])$$,
                'a legacy site with no dar_enabled_at does not crash the metrics');
select is((select total_eligible_days from public.dar_dashboard_metrics('2026-03-01', '2026-03-02', array['d7d7d7d7-0000-4000-8000-000000000005']::uuid[])),
          2, 'legacy site (dar_enabled_at IS NULL): every day in the range is eligible');
select is((select completion_pct from public.dar_dashboard_metrics('2026-03-01', '2026-03-02', array['d7d7d7d7-0000-4000-8000-000000000005']::uuid[])),
          0.0, 'legacy site with no filings: completion_pct 0');

-- ===== dar_dashboard_metrics grants =========================================================================================
select is((select has_function_privilege('authenticated', 'public.dar_dashboard_metrics(date, date, uuid[])', 'execute')), true, 'metrics: authenticated may execute');
select is((select has_function_privilege('service_role', 'public.dar_dashboard_metrics(date, date, uuid[])', 'execute')), true, 'metrics: service_role may execute');
select is((select has_function_privilege('anon', 'public.dar_dashboard_metrics(date, date, uuid[])', 'execute')), false, 'metrics: anon may not');
select is((select p.proacl is not null and not exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0)
             from pg_proc p where p.oid = 'public.dar_dashboard_metrics(date, date, uuid[])'::regprocedure),
          true, 'metrics: an explicit ACL exists and PUBLIC is not in it');

select * from finish();
rollback;
