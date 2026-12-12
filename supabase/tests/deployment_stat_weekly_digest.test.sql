-- Proof for the weekly deployment-statistics digest tables (PR 5b, Task 6): public.deployment_stat_digest_weeks, ..._sends and ..._attachments,
-- and the two notification_registry kinds. Executed as the real session roles (`set local role` + request.jwt.claims). Run by `supabase test db`.
--   weeks + attachments : ONE SELECT policy each, authenticated, gated on is_active_user() AND is_admin_tier(); no session write
--   sends               : no policy and no session privilege at all
--   service_role        : weeks/attachments SELECT + INSERT only; sends SELECT + INSERT + UPDATE of the four claim/outcome columns only
--   constraints         : Monday, scope, covered range, state, attachment shape and size, primary keys and the weeks foreign key
--   in-app dedupe       : a partial unique index allows ONE admin_notifications row per digest week (the overlapping-cron race), scoped to its kind
--   control             : a USING (true) policy lets a supervisor read, which proves the deny assertions can fail
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(46);

insert into auth.users (id, email, aud, role) values
  ('a3a3a3a3-0000-4000-8000-0000000000a1', 'pgtap-digest-super@pgtap.invalid',        'authenticated', 'authenticated'),
  ('a3a3a3a3-0000-4000-8000-0000000000a2', 'pgtap-digest-dm@pgtap.invalid',           'authenticated', 'authenticated'),
  ('a3a3a3a3-0000-4000-8000-0000000000b1', 'pgtap-digest-sup@pgtap.invalid',          'authenticated', 'authenticated'),
  ('a3a3a3a3-0000-4000-8000-0000000000f1', 'pgtap-digest-admin-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a3a3a3a3-0000-4000-8000-0000000000f2', 'pgtap-digest-dm-inactive@pgtap.invalid',  'authenticated', 'authenticated');
-- Same fixture rule as rls_deployment_stats_read: the elevated-role constraint would force the literal 'admin' onto the department manager.
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['super_admin'],        status = 'active'   where id = 'a3a3a3a3-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['department_manager'], status = 'active'   where id = 'a3a3a3a3-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['supervisor'],         status = 'active'   where id = 'a3a3a3a3-0000-4000-8000-0000000000b1';
-- Inactive admin-tier accounts: the profile is deactivated while the JWT stays valid (is_active_user() reads the profile).
update public.profiles set roles = array['admin'],              status = 'inactive' where id = 'a3a3a3a3-0000-4000-8000-0000000000f1';
update public.profiles set roles = array['department_manager'], status = 'inactive' where id = 'a3a3a3a3-0000-4000-8000-0000000000f2';

-- Seed rows (as the table owner), far-future Mondays so no real data can collide.
insert into public.deployment_stat_digest_weeks (week_start, scope, sunday_computed_at, provisional, figures, subject, html, text_body)
values ('2099-01-05', 'owner', now(), false, '{"this":[],"prev":[]}'::jsonb, 'pgtap subject', '<p>pgtap</p>', 'pgtap');
insert into public.deployment_stat_digest_attachments (week_start, month, status, failure_reason)
values ('2099-01-05', '2098-12', 'failed', 'render');
insert into public.deployment_stat_digest_sends (week_start, scope, recipient_id, to_email, from_email)
values ('2099-01-05', 'owner', 'a3a3a3a3-0000-4000-8000-0000000000a1', 'pgtap-digest-super@pgtap.invalid', 'noreply@pgtap.invalid');

-- Structure
select is((select relrowsecurity from pg_class where oid = 'public.deployment_stat_digest_weeks'::regclass), true,
  'row level security is enabled on deployment_stat_digest_weeks');
select is((select relrowsecurity from pg_class where oid = 'public.deployment_stat_digest_sends'::regclass), true,
  'row level security is enabled on deployment_stat_digest_sends');
select is((select relrowsecurity from pg_class where oid = 'public.deployment_stat_digest_attachments'::regclass), true,
  'row level security is enabled on deployment_stat_digest_attachments');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'deployment_stat_digest_weeks'), 1,
  'deployment_stat_digest_weeks has exactly one policy');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'deployment_stat_digest_attachments'), 1,
  'deployment_stat_digest_attachments has exactly one policy');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'deployment_stat_digest_sends'), 0,
  'deployment_stat_digest_sends has no policy');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'deployment_stat_digest_weeks'
             and cmd = 'SELECT' and roles = '{authenticated}'::name[] and qual like '%is_active_user%' and qual like '%is_admin_tier%'), 1,
  'the weeks policy is a SELECT for authenticated gated on is_active_user and is_admin_tier');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'deployment_stat_digest_attachments'
             and cmd = 'SELECT' and roles = '{authenticated}'::name[] and qual like '%is_active_user%' and qual like '%is_admin_tier%'), 1,
  'the attachments policy is a SELECT for authenticated gated on is_active_user and is_admin_tier');

-- Privileges (has_*_privilege reads the ACLs, so no role switch is needed)
select ok(has_table_privilege('authenticated', 'public.deployment_stat_digest_weeks', 'SELECT'), 'authenticated can SELECT deployment_stat_digest_weeks');
select ok(has_table_privilege('authenticated', 'public.deployment_stat_digest_attachments', 'SELECT'), 'authenticated can SELECT deployment_stat_digest_attachments');
select ok(not (has_table_privilege('authenticated', 'public.deployment_stat_digest_weeks', 'INSERT') or has_table_privilege('authenticated', 'public.deployment_stat_digest_weeks', 'UPDATE')
               or has_table_privilege('authenticated', 'public.deployment_stat_digest_weeks', 'DELETE')),
  'authenticated has no INSERT/UPDATE/DELETE on deployment_stat_digest_weeks');
select ok(not (has_table_privilege('authenticated', 'public.deployment_stat_digest_sends', 'INSERT') or has_table_privilege('authenticated', 'public.deployment_stat_digest_sends', 'UPDATE')
               or has_table_privilege('authenticated', 'public.deployment_stat_digest_sends', 'DELETE')),
  'authenticated has no INSERT/UPDATE/DELETE on deployment_stat_digest_sends');
select ok(not (has_table_privilege('authenticated', 'public.deployment_stat_digest_attachments', 'INSERT') or has_table_privilege('authenticated', 'public.deployment_stat_digest_attachments', 'UPDATE')
               or has_table_privilege('authenticated', 'public.deployment_stat_digest_attachments', 'DELETE')),
  'authenticated has no INSERT/UPDATE/DELETE on deployment_stat_digest_attachments');
select ok(not has_table_privilege('authenticated', 'public.deployment_stat_digest_sends', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_any_column_privilege('authenticated', 'public.deployment_stat_digest_sends', 'SELECT, INSERT, UPDATE, REFERENCES'),
  'authenticated has no privilege at all on deployment_stat_digest_sends (table or column level)');
select ok(not has_any_column_privilege('anon', 'public.deployment_stat_digest_weeks', 'SELECT, INSERT, UPDATE, REFERENCES')
          and not has_table_privilege('anon', 'public.deployment_stat_digest_weeks', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
  'anon has nothing on deployment_stat_digest_weeks');
select ok(not has_any_column_privilege('anon', 'public.deployment_stat_digest_sends', 'SELECT, INSERT, UPDATE, REFERENCES')
          and not has_table_privilege('anon', 'public.deployment_stat_digest_sends', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
  'anon has nothing on deployment_stat_digest_sends');
select ok(not has_any_column_privilege('anon', 'public.deployment_stat_digest_attachments', 'SELECT, INSERT, UPDATE, REFERENCES')
          and not has_table_privilege('anon', 'public.deployment_stat_digest_attachments', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
  'anon has nothing on deployment_stat_digest_attachments');
select ok(has_table_privilege('service_role', 'public.deployment_stat_digest_weeks', 'SELECT') and has_table_privilege('service_role', 'public.deployment_stat_digest_weeks', 'INSERT')
          and not has_table_privilege('service_role', 'public.deployment_stat_digest_weeks', 'UPDATE') and not has_table_privilege('service_role', 'public.deployment_stat_digest_weeks', 'DELETE'),
  'service_role has SELECT and INSERT on deployment_stat_digest_weeks, not UPDATE or DELETE (immutable)');
select ok(has_table_privilege('service_role', 'public.deployment_stat_digest_attachments', 'SELECT') and has_table_privilege('service_role', 'public.deployment_stat_digest_attachments', 'INSERT')
          and not has_table_privilege('service_role', 'public.deployment_stat_digest_attachments', 'UPDATE') and not has_table_privilege('service_role', 'public.deployment_stat_digest_attachments', 'DELETE'),
  'service_role has SELECT and INSERT on deployment_stat_digest_attachments, not UPDATE or DELETE (immutable)');
select ok(has_table_privilege('service_role', 'public.deployment_stat_digest_sends', 'SELECT') and has_table_privilege('service_role', 'public.deployment_stat_digest_sends', 'INSERT')
          and has_column_privilege('service_role', 'public.deployment_stat_digest_sends', 'claim_token', 'UPDATE')
          and has_column_privilege('service_role', 'public.deployment_stat_digest_sends', 'claimed_at', 'UPDATE')
          and has_column_privilege('service_role', 'public.deployment_stat_digest_sends', 'sent_at', 'UPDATE')
          and has_column_privilege('service_role', 'public.deployment_stat_digest_sends', 'skipped_reason', 'UPDATE'),
  'service_role has SELECT, INSERT and UPDATE (claim_token, claimed_at, sent_at, skipped_reason) on deployment_stat_digest_sends');
select ok(not has_column_privilege('service_role', 'public.deployment_stat_digest_sends', 'to_email', 'UPDATE')
          and not has_column_privilege('service_role', 'public.deployment_stat_digest_sends', 'from_email', 'UPDATE')
          and not has_column_privilege('service_role', 'public.deployment_stat_digest_sends', 'week_start', 'UPDATE')
          and not has_table_privilege('service_role', 'public.deployment_stat_digest_sends', 'DELETE'),
  'service_role cannot UPDATE to_email, from_email or week_start on deployment_stat_digest_sends, and cannot DELETE');

-- Registry seed
select ok(exists (select 1 from public.notification_registry where source = 'admin' and key = 'deployment_stats.weekly_digest'
                    and audience = '[{"t":"owner"}]'::jsonb and channels = '{email}'::text[]),
  'the owner registry kind exists with the owner audience and the email channel only');
select ok(exists (select 1 from public.notification_registry where source = 'admin' and key = 'deployment_stats.weekly_digest_department'
                    and audience = '[{"t":"department_manager_global"}]'::jsonb and channels = '{email}'::text[]),
  'the department registry kind exists with the department-manager audience and the email channel only');

-- ALLOWED: the active admin tier reads the stored week and the attachment decision
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a3a3a3a3-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_digest_weeks where week_start = '2099-01-05')::int,
            (select count(*) from public.deployment_stat_digest_attachments where week_start = '2099-01-05')::int $$,
  $$ values (1, 1) $$, 'an active super admin reads the stored week and the attachment decision');
select set_config('request.jwt.claims', '{"sub":"a3a3a3a3-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_digest_weeks where week_start = '2099-01-05')::int,
            (select count(*) from public.deployment_stat_digest_attachments where week_start = '2099-01-05')::int $$,
  $$ values (1, 1) $$, 'an active department manager (admin tier) reads the stored week and the attachment decision');

-- DENIED: a non-admin-tier user, and inactive admin-tier users whose JWT is still valid (counts: a denied read is an empty result)
select set_config('request.jwt.claims', '{"sub":"a3a3a3a3-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_digest_weeks)::int, (select count(*) from public.deployment_stat_digest_attachments)::int $$,
  $$ values (0, 0) $$, 'a supervisor reads nothing from the weeks or the attachments');
select set_config('request.jwt.claims', '{"sub":"a3a3a3a3-0000-4000-8000-0000000000f1","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_digest_weeks)::int, (select count(*) from public.deployment_stat_digest_attachments)::int $$,
  $$ values (0, 0) $$, 'an inactive literal admin reads nothing from the weeks or the attachments');
select set_config('request.jwt.claims', '{"sub":"a3a3a3a3-0000-4000-8000-0000000000f2","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_digest_weeks)::int, (select count(*) from public.deployment_stat_digest_attachments)::int $$,
  $$ values (0, 0) $$, 'an inactive department manager (admin tier) reads nothing from the weeks or the attachments');

-- DENIED at the privilege level for sessions: no write on the readable tables, no read of sends
select set_config('request.jwt.claims', '{"sub":"a3a3a3a3-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok(
  $$ insert into public.deployment_stat_digest_weeks (week_start, scope, sunday_computed_at, provisional, figures, subject, html, text_body)
     values ('2099-01-12', 'owner', now(), false, '{}'::jsonb, 's', 'h', 't') $$,
  '42501', null, 'an active super admin session cannot insert a week (no grant)');
select throws_ok($$ select 1 from public.deployment_stat_digest_sends $$, '42501', null, 'an active super admin session cannot read the sends (no grant, no policy)');

-- CONTROL (as the owner): a USING (true) policy lets a supervisor read the week, so the deny assertions above can fail
reset role;
create policy deployment_stat_digest_weeks_pgtap_control on public.deployment_stat_digest_weeks for select to authenticated using (true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a3a3a3a3-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select results_eq($$ select count(*)::int from public.deployment_stat_digest_weeks where week_start = '2099-01-05' $$,
  $$ values (1) $$, 'control: with a USING (true) policy added, a supervisor reads the week (the deny assertions can fail)');
reset role;
drop policy deployment_stat_digest_weeks_pgtap_control on public.deployment_stat_digest_weeks;

-- Constraints (as the table owner)
select throws_ok(
  $$ insert into public.deployment_stat_digest_attachments (week_start, month, status, filename, sha256) values ('2099-01-12', '2098-12', 'attached', 'a.pdf', 'abc') $$,
  '23514', null, 'an attached decision with no pdf violates the shape check');
select throws_ok(
  $$ insert into public.deployment_stat_digest_attachments (week_start, month, status, failure_reason, pdf) values ('2099-01-12', '2098-12', 'failed', 'render', '\x01'::bytea) $$,
  '23514', null, 'a failed decision that carries a pdf violates the shape check');
select throws_ok(
  $$ insert into public.deployment_stat_digest_attachments (week_start, month, status, filename, sha256, pdf)
     values ('2099-01-12', '2098-12', 'attached', 'a.pdf', 'abc', decode(repeat('ab', 3145729), 'hex')) $$,
  '23514', null, 'a pdf of 3 MB + 1 byte violates the size check');
select lives_ok(
  $$ insert into public.deployment_stat_digest_attachments (week_start, month, status, filename, sha256, pdf)
     values ('2099-01-12', '2098-12', 'attached', 'a.pdf', 'abc', decode(repeat('ab', 3145728), 'hex')) $$,
  'a pdf of exactly 3 MB is accepted');
select throws_ok(
  $$ insert into public.deployment_stat_digest_weeks (week_start, scope, sunday_computed_at, provisional, figures, subject, html, text_body, attachment)
     values ('2099-01-12', 'owner', now(), false, '{}'::jsonb, 's', 'h', 't', 'maybe') $$,
  '23514', null, 'a week with attachment maybe violates its check');
select throws_ok(
  $$ insert into public.deployment_stat_digest_weeks (week_start, scope, sunday_computed_at, provisional, figures, subject, html, text_body)
     values ('2099-01-06', 'owner', now(), false, '{}'::jsonb, 's', 'h', 't') $$,
  '23514', null, 'a Tuesday week_start violates the Monday check');
select throws_ok(
  $$ insert into public.deployment_stat_digest_weeks (week_start, scope, sunday_computed_at, provisional, figures, subject, html, text_body)
     values ('2099-01-12', 'medical', now(), false, '{}'::jsonb, 's', 'h', 't') $$,
  '23514', null, 'the scope medical violates the scope check');
select throws_ok(
  $$ update public.deployment_stat_digest_sends set sent_at = now(), skipped_reason = 'inactive' where week_start = '2099-01-05' $$,
  '23514', null, 'a send with both sent_at and skipped_reason violates the state check');
select throws_ok(
  $$ insert into public.deployment_stat_digest_sends (week_start, scope, recipient_id, to_email, from_email)
     values ('2099-01-05', 'owner', 'a3a3a3a3-0000-4000-8000-0000000000a1', 'x@pgtap.invalid', 'y@pgtap.invalid') $$,
  '23505', null, 'a second send for the same week, scope and recipient violates the primary key');
select throws_ok(
  $$ insert into public.deployment_stat_digest_sends (week_start, scope, recipient_id, to_email, from_email)
     values ('2099-01-12', 'hr', 'a3a3a3a3-0000-4000-8000-0000000000a1', 'x@pgtap.invalid', 'y@pgtap.invalid') $$,
  '23503', null, 'a send for a week and scope without a weeks row violates the foreign key');
select throws_ok(
  $$ delete from public.deployment_stat_digest_weeks where week_start = '2099-01-05' and scope = 'owner' $$,
  '23503', null, 'deleting a week that has a send is refused (ON DELETE RESTRICT)');

-- In-app notice: one per digest week (R2-B1). admin_notifications has no pgTAP fixtures elsewhere in this file; rows below are synthetic and roll back.
select ok(exists (select 1 from pg_indexes where schemaname = 'public' and tablename = 'admin_notifications'
                    and indexname = 'admin_notifications_stats_weekly_digest_dedupe_idx'
                    and indexdef like 'CREATE UNIQUE INDEX%' and indexdef like '%week_start%' and indexdef like '%deployment_stats.weekly_digest%'),
  'admin_notifications has the partial unique index for the weekly digest in-app notice');
insert into public.admin_notifications (type, priority, title, body, payload)
values ('deployment_stats.weekly_digest', 'low', 'pgtap', 'pgtap', '{"week_start":"2099-01-05"}'::jsonb);
select throws_ok(
  $$ insert into public.admin_notifications (type, priority, title, body, payload)
     values ('deployment_stats.weekly_digest', 'low', 'pgtap', 'pgtap', '{"week_start":"2099-01-05"}'::jsonb) $$,
  '23505', null, 'a second weekly-digest notice for the same week violates the unique index');
select lives_ok(
  $$ insert into public.admin_notifications (type, priority, title, body, payload)
     values ('deployment_stats.weekly_digest', 'low', 'pgtap', 'pgtap', '{"week_start":"2099-01-12"}'::jsonb) $$,
  'a weekly-digest notice for another week is accepted');
select lives_ok(
  $$ insert into public.admin_notifications (type, priority, title, body, payload)
     values ('pgtap.other_kind', 'low', 'pgtap', 'pgtap', '{"week_start":"2099-01-05"}'::jsonb),
            ('pgtap.other_kind', 'low', 'pgtap', 'pgtap', '{"week_start":"2099-01-05"}'::jsonb) $$,
  'the index is scoped to its kind: other kinds with the same payload stay unconstrained');

select * from finish();
rollback;
