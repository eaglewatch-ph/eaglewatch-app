-- #2715: pgTAP for supabase/migrations/20270119110000_report_review_column_update.sql, executed as the real session roles against the fully replayed schema.
-- Run by `supabase test db`.
--
-- Under test: public.duty_extensions and public.undertime_reports.
--   * authenticated holds UPDATE on exactly the seven review / audit columns (review_status, reviewer_id, reviewed_at, reviewer_notes, audit_notes, audited_at, audited_by_user_id);
--     anon holds no column UPDATE; service_role keeps its table UPDATE
--   * ALLOW: an sa, a supervisor and an admin-tier session still decide a pending claim (reviewExtension / reviewUndertime); an admin that may edit 'manhour' audit-approves a denied one
--   * R1 guard (guard_report_review_session_writes): the failure caught is "a hand-made PATCH on the granted columns": an sa audit-approves a denial or names another user as the auditor
--     (R1-B1), a second reviewer overwrites or resets a decided claim or decides as someone else (R1-B2), an admin whose classification is read-only on 'manhour' decides (R1-B3);
--     service_role is not judged; R2: a guard cannot file a claim already decided (B1), the decision / audit time is the server's now() (B2), an audit-approve needs a non-blank reason (B3)
--   * DENY: the failure caught is "a reviewer unlinks a claim with a direct PATCH soundoff_id = null and the sound-off then moves without it"; the same session cannot write the
--     hours, the post, the store or the work date either, alone or next to a review field; a guard (the submitter) can write no column of a claim and no row of it; anon nothing
--   * the unlink / relink / post triggers are still reached by service_role (proved in guard_soundoff_locked_writes.test.sql), so a bypass of the grant stays caught
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(69);

-- rows an UPDATE touched (a data-modifying WITH cannot sit inside a sub-select)
create function pg_temp.rows_updated(p_sql text) returns int language plpgsql as $$ declare n int; begin execute p_sql; get diagnostics n = row_count; return n; end $$;

insert into auth.users (id, email, aud, role) values
  ('27150000-0000-4000-8000-0000000000a1', 'pgtap-rrc-sa@pgtap.invalid',    'authenticated', 'authenticated'),
  ('27150000-0000-4000-8000-0000000000a2', 'pgtap-rrc-sup@pgtap.invalid',   'authenticated', 'authenticated'),
  ('27150000-0000-4000-8000-0000000000a3', 'pgtap-rrc-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('27150000-0000-4000-8000-0000000000a4', 'pgtap-rrc-guard@pgtap.invalid', 'authenticated', 'authenticated'),
  ('27150000-0000-4000-8000-0000000000a5', 'pgtap-rrc-ro-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('27150000-0000-4000-8000-0000000000a6', 'pgtap-rrc-rw-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'],                   status = 'active' where id = '27150000-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['supervisor'],           status = 'active' where id = '27150000-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['super_admin', 'admin'], status = 'active' where id = '27150000-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['guard'],                status = 'active' where id = '27150000-0000-4000-8000-0000000000a4';
-- a5: an admin whose only classification is write-restricted on 'manhour'; a6: an admin whose classification is not
delete from public.admin_section_restrictions where section_key = 'manhour';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'manhour', 'write');
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['accounting'] where id = '27150000-0000-4000-8000-0000000000a5';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['operations'] where id = '27150000-0000-4000-8000-0000000000a6';

insert into public.employees (id, employee_type, full_name, guard_code) values
  ('27150000-0000-4000-8000-0000000000e1', 'guard', 'RRC Guard 1', 'RRC-1');
insert into public.detachments (id, name, area, city, start_date) values
  ('27150000-0000-4000-8000-0000000000d1', 'pgTAP RRC A', 'NCR', 'Pgtap City', '2025-01-01'),
  ('27150000-0000-4000-8000-0000000000d2', 'pgTAP RRC B', 'NCR', 'Pgtap City', '2025-01-01');

-- One sound-off with a linked claim of each kind (row 1: the unlink target); rows 2 and 3 are the supervisor's and the admin's (unlinked, so the review write is all they touch).
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  ('27150000-0000-4000-8000-000000500001', '27150000-0000-4000-8000-0000000000e1', '27150000-0000-4000-8000-0000000000a4', '27150000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-06-21 08:00+08');
insert into public.duty_extensions (id, guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours, review_status) values
  ('27150000-0000-4000-8000-0000000e0001', '27150000-0000-4000-8000-0000000000e1', '27150000-0000-4000-8000-0000000000a4', '27150000-0000-4000-8000-0000000000d1', '27150000-0000-4000-8000-000000500001', '2026-06-21', 8, 10, 2, 'pending'),
  ('27150000-0000-4000-8000-0000000e0002', '27150000-0000-4000-8000-0000000000e1', '27150000-0000-4000-8000-0000000000a4', '27150000-0000-4000-8000-0000000000d1', null, '2026-06-22', 8, 10, 2, 'pending'),
  ('27150000-0000-4000-8000-0000000e0003', '27150000-0000-4000-8000-0000000000e1', '27150000-0000-4000-8000-0000000000a4', '27150000-0000-4000-8000-0000000000d1', null, '2026-06-23', 8, 10, 2, 'pending'),
  ('27150000-0000-4000-8000-0000000e0004', '27150000-0000-4000-8000-0000000000e1', '27150000-0000-4000-8000-0000000000a4', '27150000-0000-4000-8000-0000000000d1', null, '2026-06-24', 8, 10, 2, 'pending'),
  ('27150000-0000-4000-8000-0000000e0005', '27150000-0000-4000-8000-0000000000e1', '27150000-0000-4000-8000-0000000000a4', '27150000-0000-4000-8000-0000000000d1', null, '2026-06-25', 8, 10, 2, 'pending');
-- R4-S1: a denial stamped in the future (clock skew / a repair), seeded by the owner connection: the audit-approve must not land before it
insert into public.duty_extensions (id, guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours, review_status, reviewer_id, reviewed_at, reviewer_notes) values
  ('27150000-0000-4000-8000-0000000e0006', '27150000-0000-4000-8000-0000000000e1', '27150000-0000-4000-8000-0000000000a4', '27150000-0000-4000-8000-0000000000d1', null, '2026-06-27', 8, 10, 2, 'denied', '27150000-0000-4000-8000-0000000000a1', now() + interval '1 hour', 'no');
insert into public.undertime_reports (id, guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, shortage_hours, review_status) values
  ('27150000-0000-4000-8000-0000000f0001', '27150000-0000-4000-8000-0000000000e1', '27150000-0000-4000-8000-0000000000a4', '27150000-0000-4000-8000-0000000000d1', '27150000-0000-4000-8000-000000500001', '2026-06-21', 8, 6, 2, 'pending'),
  ('27150000-0000-4000-8000-0000000f0002', '27150000-0000-4000-8000-0000000000e1', '27150000-0000-4000-8000-0000000000a4', '27150000-0000-4000-8000-0000000000d1', null, '2026-06-22', 8, 6, 2, 'pending'),
  ('27150000-0000-4000-8000-0000000f0003', '27150000-0000-4000-8000-0000000000e1', '27150000-0000-4000-8000-0000000000a4', '27150000-0000-4000-8000-0000000000d1', null, '2026-06-23', 8, 6, 2, 'pending'),
  ('27150000-0000-4000-8000-0000000f0004', '27150000-0000-4000-8000-0000000000e1', '27150000-0000-4000-8000-0000000000a4', '27150000-0000-4000-8000-0000000000d1', null, '2026-06-24', 8, 6, 2, 'pending'),
  ('27150000-0000-4000-8000-0000000f0005', '27150000-0000-4000-8000-0000000000e1', '27150000-0000-4000-8000-0000000000a4', '27150000-0000-4000-8000-0000000000d1', null, '2026-06-25', 8, 6, 2, 'pending');

-- ===== catalog: the grant is exactly the review / audit columns ============================================================
select is((select array_agg(a.attname::text order by a.attname::text) from pg_attribute a
            where a.attrelid = 'public.duty_extensions'::regclass and a.attnum > 0 and not a.attisdropped and has_column_privilege('authenticated', a.attrelid, a.attnum, 'UPDATE')),
          array['audit_notes', 'audited_at', 'audited_by_user_id', 'review_status', 'reviewed_at', 'reviewer_id', 'reviewer_notes'],
          'duty_extensions: authenticated may UPDATE exactly the seven review / audit columns');
select is((select array_agg(a.attname::text order by a.attname::text) from pg_attribute a
            where a.attrelid = 'public.undertime_reports'::regclass and a.attnum > 0 and not a.attisdropped and has_column_privilege('authenticated', a.attrelid, a.attnum, 'UPDATE')),
          array['audit_notes', 'audited_at', 'audited_by_user_id', 'review_status', 'reviewed_at', 'reviewer_id', 'reviewer_notes'],
          'undertime_reports: authenticated may UPDATE exactly the seven review / audit columns');
select ok(not exists (select 1 from pg_attribute a, (values ('public.duty_extensions'::regclass), ('public.undertime_reports'::regclass)) t(rel)
                       where a.attrelid = t.rel and a.attnum > 0 and not a.attisdropped and has_column_privilege('anon', a.attrelid, a.attnum, 'UPDATE')),
          'anon holds no column UPDATE on either table');
select ok(has_table_privilege('service_role', 'public.duty_extensions', 'UPDATE') and has_table_privilege('service_role', 'public.undertime_reports', 'UPDATE'),
          'service_role keeps the table-wide UPDATE (the bulk review actions, recalc, merge_detachment)');

-- ===== ALLOW: an sa reviews, then audit-approves, a claim of each kind =====================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"27150000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

select lives_ok($$update public.duty_extensions set review_status = 'denied', reviewer_id = '27150000-0000-4000-8000-0000000000a1', reviewed_at = now(), reviewer_notes = 'no relief'
                  where id = '27150000-0000-4000-8000-0000000e0001' and review_status = 'pending'$$,
                'allow: an sa writes the review fields of an extension (reviewExtension)');
select lives_ok($$update public.undertime_reports set review_status = 'denied', reviewer_id = '27150000-0000-4000-8000-0000000000a1', reviewed_at = now(), reviewer_notes = 'no relief'
                  where id = '27150000-0000-4000-8000-0000000f0001' and review_status = 'pending'$$,
                'allow: an sa writes the review fields of an undertime report (reviewUndertime)');
-- R1-B1: an sa may not audit-approve (an admin action in the app), whoever it names as the auditor
select throws_ok($$update public.duty_extensions set review_status = 'audited_approved', audit_notes = 'relief late', audited_at = now(), audited_by_user_id = '27150000-0000-4000-8000-0000000000a3'
                  where id = '27150000-0000-4000-8000-0000000e0001' and review_status = 'denied'$$,
                 '42501', 'report_review_refused', 'deny: an sa cannot audit-approve a denied extension, not even crediting the admin');
select throws_ok($$update public.undertime_reports set review_status = 'audited_approved', audit_notes = 'relief late', audited_at = now(), audited_by_user_id = '27150000-0000-4000-8000-0000000000a1'
                  where id = '27150000-0000-4000-8000-0000000f0001' and review_status = 'denied'$$,
                 '42501', 'report_review_refused', 'deny: an sa cannot audit-approve a denied undertime report, not even crediting itself');
-- R1-B2: the reviewer is the caller
select throws_ok($$update public.duty_extensions set review_status = 'approved', reviewer_id = '27150000-0000-4000-8000-0000000000a2', reviewed_at = now() where id = '27150000-0000-4000-8000-0000000e0004' and review_status = 'pending'$$,
                 '42501', 'report_review_refused', 'deny: an sa cannot decide an extension in the name of another reviewer');
select throws_ok($$update public.undertime_reports set review_status = 'approved', reviewer_id = '27150000-0000-4000-8000-0000000000a2', reviewed_at = now() where id = '27150000-0000-4000-8000-0000000f0004' and review_status = 'pending'$$,
                 '42501', 'report_review_refused', 'deny: an sa cannot decide an undertime report in the name of another reviewer');
select ok((select review_status = 'denied' and reviewer_id = '27150000-0000-4000-8000-0000000000a1' and reviewer_notes = 'no relief' and audit_notes is null and audited_at is null and audited_by_user_id is null
             from public.duty_extensions where id = '27150000-0000-4000-8000-0000000e0001')
          and (select review_status = 'denied' and reviewer_id = '27150000-0000-4000-8000-0000000000a1' and reviewer_notes = 'no relief' and audit_notes is null and audited_at is null and audited_by_user_id is null
             from public.undertime_reports where id = '27150000-0000-4000-8000-0000000f0001')
          and (select count(*) = 2 from public.duty_extensions where id in ('27150000-0000-4000-8000-0000000e0004', '27150000-0000-4000-8000-0000000e0005') and review_status = 'pending' and reviewer_id is null),
          'the refused writes left both denials un-audited and the spoofed pending claims pending');

-- ===== DENY (the sa session again): nothing but the review / audit columns ==============================================
select throws_ok($$update public.duty_extensions set soundoff_id = null where id = '27150000-0000-4000-8000-0000000e0001'$$,
                 '42501', 'permission denied for table duty_extensions',
                 'deny: a reviewer cannot unlink an extension with a direct PATCH soundoff_id = null (the sound-off would then move without it)');
select throws_ok($$update public.undertime_reports set soundoff_id = null where id = '27150000-0000-4000-8000-0000000f0001'$$,
                 '42501', 'permission denied for table undertime_reports',
                 'deny: a reviewer cannot unlink an undertime report with a direct PATCH soundoff_id = null');
select throws_ok($$update public.duty_extensions set extension_hours = 0 where id = '27150000-0000-4000-8000-0000000e0001'$$,
                 '42501', 'permission denied for table duty_extensions', 'deny: a reviewer cannot rewrite extension_hours');
select throws_ok($$update public.duty_extensions set actual_hours = 8 where id = '27150000-0000-4000-8000-0000000e0001'$$,
                 '42501', 'permission denied for table duty_extensions', 'deny: a reviewer cannot rewrite actual_hours of an extension');
select throws_ok($$update public.undertime_reports set shortage_hours = 0 where id = '27150000-0000-4000-8000-0000000f0001'$$,
                 '42501', 'permission denied for table undertime_reports', 'deny: a reviewer cannot rewrite shortage_hours');
select throws_ok($$update public.undertime_reports set actual_hours = 8 where id = '27150000-0000-4000-8000-0000000f0001'$$,
                 '42501', 'permission denied for table undertime_reports', 'deny: a reviewer cannot rewrite actual_hours of an undertime report');
select throws_ok($$update public.duty_extensions set detachment_id = '27150000-0000-4000-8000-0000000000d2' where id = '27150000-0000-4000-8000-0000000e0001'$$,
                 '42501', 'permission denied for table duty_extensions', 'deny: a reviewer cannot move an extension to another post (detachment_id)');
select throws_ok($$update public.undertime_reports set detachment_id = '27150000-0000-4000-8000-0000000000d2' where id = '27150000-0000-4000-8000-0000000f0001'$$,
                 '42501', 'permission denied for table undertime_reports', 'deny: a reviewer cannot move an undertime report to another post (detachment_id)');
select throws_ok($$update public.duty_extensions set work_date = '2026-01-01' where id = '27150000-0000-4000-8000-0000000e0001'$$,
                 '42501', 'permission denied for table duty_extensions', 'deny: a reviewer cannot change the work_date of an extension');
select throws_ok($$update public.undertime_reports set work_date = '2026-01-01' where id = '27150000-0000-4000-8000-0000000f0001'$$,
                 '42501', 'permission denied for table undertime_reports', 'deny: a reviewer cannot change the work_date of an undertime report');
select throws_ok($$update public.duty_extensions set store_id = null where id = '27150000-0000-4000-8000-0000000e0001'$$,
                 '42501', 'permission denied for table duty_extensions', 'deny: a reviewer cannot change the store of an extension');
select throws_ok($$update public.undertime_reports set store_id = null where id = '27150000-0000-4000-8000-0000000f0001'$$,
                 '42501', 'permission denied for table undertime_reports', 'deny: a reviewer cannot change the store of an undertime report');
select throws_ok($$update public.duty_extensions set reviewer_notes = 'x', soundoff_id = null where id = '27150000-0000-4000-8000-0000000e0001'$$,
                 '42501', 'permission denied for table duty_extensions', 'deny: a review field next to soundoff_id in one statement is refused as a whole');
select throws_ok($$update public.undertime_reports set reviewer_notes = 'x', soundoff_id = null where id = '27150000-0000-4000-8000-0000000f0001'$$,
                 '42501', 'permission denied for table undertime_reports', 'deny: a review field next to soundoff_id in one statement is refused as a whole (undertime)');

-- ===== ALLOW: a supervisor and an admin-tier session review too ============================================================
select set_config('request.jwt.claims', '{"sub":"27150000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select lives_ok($$update public.duty_extensions set review_status = 'approved', reviewer_id = '27150000-0000-4000-8000-0000000000a2', reviewed_at = now(), reviewer_notes = 'ok'
                  where id = '27150000-0000-4000-8000-0000000e0002' and review_status = 'pending'$$,
                'allow: a supervisor writes the review fields of an extension');
select lives_ok($$update public.undertime_reports set review_status = 'approved', reviewer_id = '27150000-0000-4000-8000-0000000000a2', reviewed_at = now(), reviewer_notes = 'ok'
                  where id = '27150000-0000-4000-8000-0000000f0002' and review_status = 'pending'$$,
                'allow: a supervisor writes the review fields of an undertime report');
select throws_ok($$update public.duty_extensions set soundoff_id = null where id = '27150000-0000-4000-8000-0000000e0002'$$,
                 '42501', 'permission denied for table duty_extensions', 'deny: a supervisor cannot write soundoff_id either');
-- R1-B2: a decided claim is final for a session (the sa denied e0001 / f0001 above)
select throws_ok($$update public.duty_extensions set review_status = 'approved', reviewer_id = '27150000-0000-4000-8000-0000000000a2', reviewed_at = now(), reviewer_notes = 'overruled' where id = '27150000-0000-4000-8000-0000000e0001'$$,
                 '42501', 'report_review_refused', 'deny: a second reviewer cannot overwrite the decision of an extension');
select throws_ok($$update public.undertime_reports set review_status = 'approved', reviewer_id = '27150000-0000-4000-8000-0000000000a2', reviewed_at = now(), reviewer_notes = 'overruled' where id = '27150000-0000-4000-8000-0000000f0001'$$,
                 '42501', 'report_review_refused', 'deny: a second reviewer cannot overwrite the decision of an undertime report');
select throws_ok($$update public.duty_extensions set review_status = 'pending' where id = '27150000-0000-4000-8000-0000000e0001'$$,
                 '42501', 'report_review_refused', 'deny: a reviewer cannot reset a decided extension to pending');
select throws_ok($$update public.undertime_reports set review_status = 'audited_approved', audit_notes = 'x', audited_at = now(), audited_by_user_id = '27150000-0000-4000-8000-0000000000a2' where id = '27150000-0000-4000-8000-0000000f0001'$$,
                 '42501', 'report_review_refused', 'deny: a supervisor cannot audit-approve either');
select ok((select review_status = 'denied' and reviewer_id = '27150000-0000-4000-8000-0000000000a1' and reviewer_notes = 'no relief' from public.duty_extensions where id = '27150000-0000-4000-8000-0000000e0001')
          and (select review_status = 'denied' and reviewer_id = '27150000-0000-4000-8000-0000000000a1' and reviewer_notes = 'no relief' from public.undertime_reports where id = '27150000-0000-4000-8000-0000000f0001'),
          'the first decision of both claims is intact after the second attempts');

select set_config('request.jwt.claims', '{"sub":"27150000-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select lives_ok($$update public.duty_extensions set review_status = 'approved', reviewer_id = '27150000-0000-4000-8000-0000000000a3', reviewed_at = now(), reviewer_notes = 'ok'
                  where id = '27150000-0000-4000-8000-0000000e0003' and review_status = 'pending'$$,
                'allow: an admin-tier session writes the review fields of an extension');
select lives_ok($$update public.undertime_reports set review_status = 'approved', reviewer_id = '27150000-0000-4000-8000-0000000000a3', reviewed_at = now(), reviewer_notes = 'ok'
                  where id = '27150000-0000-4000-8000-0000000f0003' and review_status = 'pending'$$,
                'allow: an admin-tier session writes the review fields of an undertime report');
select throws_ok($$update public.undertime_reports set soundoff_id = null where id = '27150000-0000-4000-8000-0000000f0003'$$,
                 '42501', 'permission denied for table undertime_reports', 'deny: an admin-tier session cannot write soundoff_id either');
-- R1-B1: the audit-approve is the admin's, credited to the admin
select throws_ok($$update public.duty_extensions set review_status = 'audited_approved', audit_notes = 'relief late', audited_at = now(), audited_by_user_id = '27150000-0000-4000-8000-0000000000a1' where id = '27150000-0000-4000-8000-0000000e0001' and review_status = 'denied'$$,
                 '42501', 'report_review_refused', 'deny: an admin cannot audit-approve an extension in the name of another auditor');
select throws_ok($$update public.undertime_reports set review_status = 'audited_approved', audit_notes = 'relief late', audited_at = now(), audited_by_user_id = '27150000-0000-4000-8000-0000000000a1' where id = '27150000-0000-4000-8000-0000000f0001' and review_status = 'denied'$$,
                 '42501', 'report_review_refused', 'deny: an admin cannot audit-approve an undertime report in the name of another auditor');
select lives_ok($$update public.duty_extensions set review_status = 'audited_approved', audit_notes = 'relief late', audited_at = '2000-01-01', audited_by_user_id = '27150000-0000-4000-8000-0000000000a3' where id = '27150000-0000-4000-8000-0000000e0001' and review_status = 'denied'$$,
                'allow: an admin-tier session audit-approves a denied extension as itself (auditApproveExtension)');
select lives_ok($$update public.undertime_reports set review_status = 'audited_approved', audit_notes = 'relief late', audited_at = '2000-01-01', audited_by_user_id = '27150000-0000-4000-8000-0000000000a3' where id = '27150000-0000-4000-8000-0000000f0001' and review_status = 'denied'$$,
                'allow: an admin-tier session audit-approves a denied undertime report as itself (auditApproveUndertime)');
select ok((select review_status = 'audited_approved' and reviewer_id = '27150000-0000-4000-8000-0000000000a1' and reviewed_at is not null and reviewer_notes = 'no relief'
                  and audit_notes = 'relief late' and audited_at = now() and audited_by_user_id = '27150000-0000-4000-8000-0000000000a3'
             from public.duty_extensions where id = '27150000-0000-4000-8000-0000000e0001')
          and (select review_status = 'audited_approved' and reviewer_id = '27150000-0000-4000-8000-0000000000a1' and reviewed_at is not null and reviewer_notes = 'no relief'
                  and audit_notes = 'relief late' and audited_at = now() and audited_by_user_id = '27150000-0000-4000-8000-0000000000a3'
             from public.undertime_reports where id = '27150000-0000-4000-8000-0000000f0001'),
          'allow: the original denial is kept next to the audit fields on both claims');

-- R1-B3: an admin read-only on 'manhour' (a5) decides nothing, an admin of another classification (a6) decides
select set_config('request.jwt.claims', '{"sub":"27150000-0000-4000-8000-0000000000a5","role":"authenticated"}', true);
select throws_ok($$update public.duty_extensions set review_status = 'approved', reviewer_id = '27150000-0000-4000-8000-0000000000a5', reviewed_at = now() where id = '27150000-0000-4000-8000-0000000e0004' and review_status = 'pending'$$,
                 '42501', 'report_review_refused', 'deny: an admin whose classification is write-restricted on manhour cannot decide an extension');
select throws_ok($$update public.undertime_reports set review_status = 'approved', reviewer_id = '27150000-0000-4000-8000-0000000000a5', reviewed_at = now() where id = '27150000-0000-4000-8000-0000000f0004' and review_status = 'pending'$$,
                 '42501', 'report_review_refused', 'deny: an admin whose classification is write-restricted on manhour cannot decide an undertime report');
select set_config('request.jwt.claims', '{"sub":"27150000-0000-4000-8000-0000000000a6","role":"authenticated"}', true);
-- R2-B2: the sent reviewed_at is ignored, the guard stamps now() (here a backdated one is sent)
select is(pg_temp.rows_updated($$update public.duty_extensions set review_status = 'denied', reviewer_id = '27150000-0000-4000-8000-0000000000a6', reviewed_at = '2000-01-01', reviewer_notes = 'no' where id = '27150000-0000-4000-8000-0000000e0005' and review_status = 'pending'$$), 1,
          'allow: an admin with a manhour-writable classification decides an extension');
select is(pg_temp.rows_updated($$update public.undertime_reports set review_status = 'denied', reviewer_id = '27150000-0000-4000-8000-0000000000a6', reviewed_at = '2000-01-01', reviewer_notes = 'no' where id = '27150000-0000-4000-8000-0000000f0005' and review_status = 'pending'$$), 1,
          'allow: an admin with a manhour-writable classification decides an undertime report');
select ok((select reviewed_at = now() from public.duty_extensions where id = '27150000-0000-4000-8000-0000000e0005')
          and (select reviewed_at = now() from public.undertime_reports where id = '27150000-0000-4000-8000-0000000f0005'),
          'R2-B2: the decision time is the server''s now(), not the one the session sent');
-- R2-B3: overturning a denial needs a recorded reason (null and whitespace-only are both refused)
select throws_ok($$update public.duty_extensions set review_status = 'audited_approved', audit_notes = '   ', audited_at = now(), audited_by_user_id = '27150000-0000-4000-8000-0000000000a6' where id = '27150000-0000-4000-8000-0000000e0005' and review_status = 'denied'$$,
                 '42501', 'report_review_refused', 'deny: an admin cannot audit-approve an extension with a whitespace-only reason');
-- R3-B1: btrim strips spaces only; a tab / newline-only reason is blank too
select throws_ok($$update public.undertime_reports set review_status = 'audited_approved', audit_notes = E'\t\n', audited_at = now(), audited_by_user_id = '27150000-0000-4000-8000-0000000000a6' where id = '27150000-0000-4000-8000-0000000f0005' and review_status = 'denied'$$,
                 '42501', 'report_review_refused', 'deny: an admin cannot audit-approve an undertime report with a tab / newline-only reason');
select throws_ok($$update public.undertime_reports set review_status = 'audited_approved', audited_at = now(), audited_by_user_id = '27150000-0000-4000-8000-0000000000a6' where id = '27150000-0000-4000-8000-0000000f0005' and review_status = 'denied'$$,
                 '42501', 'report_review_refused', 'deny: an admin cannot audit-approve an undertime report with no reason');
-- R4-B1: an invisible-only reason (U+FEFF, U+200B) is blank to the app's trim() and refused here too
select throws_ok($$update public.duty_extensions set review_status = 'audited_approved', audit_notes = chr(65279), audited_at = now(), audited_by_user_id = '27150000-0000-4000-8000-0000000000a6' where id = '27150000-0000-4000-8000-0000000e0005' and review_status = 'denied'$$,
                 '42501', 'report_review_refused', 'deny: an admin cannot audit-approve an extension with a U+FEFF-only reason');
select throws_ok($$update public.undertime_reports set review_status = 'audited_approved', audit_notes = chr(8203) || ' ' || chr(8203), audited_at = now(), audited_by_user_id = '27150000-0000-4000-8000-0000000000a6' where id = '27150000-0000-4000-8000-0000000f0005' and review_status = 'denied'$$,
                 '42501', 'report_review_refused', 'deny: an admin cannot audit-approve an undertime report with a U+200B-only reason');
-- R5-B1: a direction mark (U+200E) is not a letter or digit either: the rule is positive, not a list of invisible characters
select throws_ok($$update public.duty_extensions set review_status = 'audited_approved', audit_notes = chr(8206), audited_at = now(), audited_by_user_id = '27150000-0000-4000-8000-0000000000a6' where id = '27150000-0000-4000-8000-0000000e0005' and review_status = 'denied'$$,
                 '42501', 'report_review_refused', 'deny: an admin cannot audit-approve an extension with a U+200E-only reason');
-- R6-B1: the Hangul filler U+3164 is classed as a letter yet renders blank: refused too
select throws_ok($$update public.duty_extensions set review_status = 'audited_approved', audit_notes = chr(12644), audited_at = now(), audited_by_user_id = '27150000-0000-4000-8000-0000000000a6' where id = '27150000-0000-4000-8000-0000000e0005' and review_status = 'denied'$$,
                 '42501', 'report_review_refused', 'deny: an admin cannot audit-approve an extension with a U+3164-only reason');
-- R3-B2 / R4-S1: the audit time is never earlier than the denial it overturns (here the denial is an hour ahead of now())
select lives_ok($$update public.duty_extensions set review_status = 'audited_approved', audit_notes = 'relief late', audited_at = now(), audited_by_user_id = '27150000-0000-4000-8000-0000000000a6' where id = '27150000-0000-4000-8000-0000000e0006' and review_status = 'denied'$$,
                'allow: an admin audit-approves a denial stamped in the future');
select ok((select audited_at = reviewed_at and reviewed_at > now() from public.duty_extensions where id = '27150000-0000-4000-8000-0000000e0006'),
          'R3-B2: audited_at is raised to the denial''s reviewed_at, not now()');

-- ===== DENY: the submitting guard may write no claim, anon nothing =========================================================
select set_config('request.jwt.claims', '{"sub":"27150000-0000-4000-8000-0000000000a4","role":"authenticated"}', true);
select throws_ok($$update public.duty_extensions set soundoff_id = null where id = '27150000-0000-4000-8000-0000000e0001'$$,
                 '42501', 'permission denied for table duty_extensions', 'deny: the guard who filed an extension cannot unlink it');
select throws_ok($$update public.undertime_reports set shortage_hours = 0 where id = '27150000-0000-4000-8000-0000000f0001'$$,
                 '42501', 'permission denied for table undertime_reports', 'deny: the guard who filed an undertime report cannot shrink its shortage');
-- R2-B1: the INSERT policies admit the submitter, so a claim filed already decided (or with audit data) is refused by the guard
select throws_ok($$insert into public.duty_extensions (guard_id, submitted_by, detachment_id, work_date, prescribed_hours, actual_hours, extension_hours, review_status)
                   values ('27150000-0000-4000-8000-0000000000e1', '27150000-0000-4000-8000-0000000000a4', '27150000-0000-4000-8000-0000000000d1', '2026-06-26', 8, 10, 2, 'approved')$$,
                 '42501', 'report_review_refused', 'deny: a guard cannot file an extension that is already approved');
select throws_ok($$insert into public.undertime_reports (guard_id, submitted_by, detachment_id, work_date, prescribed_hours, actual_hours, shortage_hours, review_status, audited_by_user_id)
                   values ('27150000-0000-4000-8000-0000000000e1', '27150000-0000-4000-8000-0000000000a4', '27150000-0000-4000-8000-0000000000d1', '2026-06-26', 8, 6, 2, 'pending', '27150000-0000-4000-8000-0000000000a3')$$,
                 '42501', 'report_review_refused', 'deny: a guard cannot file an undertime report that carries audit data');
select is(pg_temp.rows_updated($$update public.duty_extensions set review_status = 'approved' where id = '27150000-0000-4000-8000-0000000e0001'$$), 0,
          'deny: a guard session updates no row of an extension (RLS still chooses the rows)');
select is(pg_temp.rows_updated($$update public.undertime_reports set review_status = 'approved' where id = '27150000-0000-4000-8000-0000000f0001'$$), 0,
          'deny: a guard session updates no row of an undertime report (RLS still chooses the rows)');

reset role;
set local role anon;
select set_config('request.jwt.claims', '', true);
select throws_ok($$update public.duty_extensions set review_status = 'approved' where id = '27150000-0000-4000-8000-0000000e0002'$$,
                 '42501', 'permission denied for table duty_extensions', 'deny: anon cannot UPDATE an extension, not even a review field');
select throws_ok($$update public.undertime_reports set review_status = 'approved' where id = '27150000-0000-4000-8000-0000000f0002'$$,
                 '42501', 'permission denied for table undertime_reports', 'deny: anon cannot UPDATE an undertime report, not even a review field');

-- service_role is not judged (the bulk actions, a repair): it may reopen a decision a session cannot
reset role;
set local role service_role;
select lives_ok($$update public.duty_extensions set review_status = 'pending', reviewer_id = null, reviewed_at = null, audit_notes = null, audited_at = null, audited_by_user_id = null where id = '27150000-0000-4000-8000-0000000e0001'$$,
                'allow: service_role resets a decided extension, whatever the transition');
reset role;
select ok((select review_status = 'pending' and reviewer_id is null and audited_by_user_id is null from public.duty_extensions where id = '27150000-0000-4000-8000-0000000e0001'), 'the service_role reset landed');

-- ===== nothing but the allowed writes changed, read as the privileged connection ==========================================
reset role;
select set_config('request.jwt.claims', '', true);
select ok((select soundoff_id = '27150000-0000-4000-8000-000000500001' and extension_hours = 2 and actual_hours = 10 and work_date = '2026-06-21'
                  and detachment_id = '27150000-0000-4000-8000-0000000000d1'
             from public.duty_extensions where id = '27150000-0000-4000-8000-0000000e0001')
          and (select soundoff_id = '27150000-0000-4000-8000-000000500001' and shortage_hours = 2 and actual_hours = 6 and work_date = '2026-06-21'
                  and detachment_id = '27150000-0000-4000-8000-0000000000d1'
             from public.undertime_reports where id = '27150000-0000-4000-8000-0000000f0001'),
          'the refused writes left both linked claims on their sound-off, hours, post and date');
select is((select count(*)::int from public.duty_extensions where review_status = 'pending' and id in ('27150000-0000-4000-8000-0000000e0002', '27150000-0000-4000-8000-0000000e0003')), 0,
          'the supervisor and admin-tier review writes of the extensions landed');
select is((select count(*)::int from public.undertime_reports where review_status = 'approved' and id in ('27150000-0000-4000-8000-0000000f0002', '27150000-0000-4000-8000-0000000f0003')), 2,
          'the supervisor and admin-tier review writes of the undertime reports landed');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename in ('duty_extensions', 'undertime_reports') and cmd = 'UPDATE'), 2,
          'the two UPDATE policies are kept (they choose the rows, the column grants choose what may change)');

select * from finish();
rollback;
