-- RLS proof for the inactive-admin sweep (issue #2069, migrations 20261128090000..20261128090300): a deactivated ('inactive') or
-- 'pending' account that still holds a role passes NO database role gate. Executed as the REAL session roles (`set local role` +
-- request.jwt.claims). Run by `supabase test db`.
--   A  helpers   : is_admin_tier / is_admin / is_admin_or_supervisor / is_sa_supervisor_or_admin
--   B  policies  : the 24 policies that had no active-user gate (21 literal-role, 3 through a helper)
--   C  functions : the caller gates inside db_txn_counters, get_cron_job_recent_runs, ci_viewer_detachment_ids, uir_stats_caller_is_admin
--                  and the five guard triggers (detachments x2, post_proposals, ci_guard_ownership, ci_guard_sharing), plus three RPCs
--                  that are fixed through the helpers alone (dar_days_without, admin_orphaned_auth_users, roster_import_open_runs)
-- Matrix: identity tag (admin, super, dm, supervisor, sa) x status (active, inactive, pending), plus a tier holder WITHOUT the literal
-- 'admin' (super_nolit, dm_nolit) and a guard. For every case the active role-holders in `allow` get through and every other identity,
-- every inactive and pending one included, is refused. Cases that cannot be isolated from the table's RLS (the guard triggers) run with RLS
-- switched off on that table for this transaction only, so the trigger's own caller gate is what decides.
-- profiles_elevated_implies_admin (20261012200100) refuses an elevated role without the literal admin: dropped for this transaction only
-- (rolled back at the end) so the tier-without-literal fixtures can exist. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(980);

-- ---------------------------------------------------------------------------------------------------------------------------------
-- identities: one auth user + profile per (tag, status)
-- ---------------------------------------------------------------------------------------------------------------------------------
create temp table tt_id (id uuid primary key, tag text not null, status text not null, roles text[] not null);
insert into tt_id (id, tag, status, roles)
select ('20690000-0000-4000-8000-' || lpad(row_number() over (order by t.tag, s.status)::text, 12, '0'))::uuid, t.tag, s.status, t.roles
  from (values ('admin', array['admin']), ('super', array['super_admin', 'admin']), ('dm', array['department_manager', 'admin']),
               ('supervisor', array['supervisor']), ('sa', array['sa'])) as t(tag, roles)
 cross join (values ('active'), ('inactive'), ('pending')) as s(status);
insert into tt_id (id, tag, status, roles) values
  ('20690000-0000-4000-8000-0000000000e1', 'super_nolit', 'active', array['super_admin']),
  ('20690000-0000-4000-8000-0000000000e2', 'dm_nolit',    'active', array['department_manager']),
  ('20690000-0000-4000-8000-0000000000e3', 'guard',       'active', array['guard']);
insert into auth.users (id, email, aud, role)
select id, 'pgtap-sweep-' || tag || '-' || status || '@pgtap.invalid', 'authenticated', 'authenticated' from tt_id;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles p set roles = i.roles, status = i.status from tt_id i where p.id = i.id;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- the harness: run one statement as one identity and report what happened.
--   'rows:N'  = a SELECT returned N rows, or a DML statement affected N rows;  'err:XXXXX' = it raised that SQLSTATE
-- `{uid}` in a statement is the identity's id. Defined in pg_temp, run by the table owner, which switches to `authenticated` only for the
-- statement itself. (A DELETE on storage.objects needs storage.allow_delete_query, which only lifts Supabase's own guard trigger; the RLS
-- policy still decides.)
-- ---------------------------------------------------------------------------------------------------------------------------------
create function pg_temp.tt_try(p_uid uuid, p_stmt text) returns text language plpgsql as $f$
declare
  v_sql text := replace(p_stmt, '{uid}', p_uid::text);
  n bigint;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
  perform set_config('storage.allow_delete_query', 'true', true);
  set local role authenticated;
  begin
    if v_sql ~* '^\s*select' then
      execute 'select count(*) from (' || v_sql || ') q' into n;
    else
      execute v_sql;
      get diagnostics n = row_count;
    end if;
  exception when others then
    reset role;
    return 'err:' || sqlstate;
  end;
  reset role;
  return 'rows:' || n;
end $f$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- fixtures (seeded with triggers and foreign keys off, then switched back on: the rows only have to exist)
-- ---------------------------------------------------------------------------------------------------------------------------------
set local session_replication_role = replica;

insert into public.clients (id, name) values ('c2069c20-0000-4000-8000-000000000001', 'pgTAP sweep client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d2069d20-0000-4000-8000-000000000001', 'pgTAP sweep D1', 'NCR', 'Pgtap City', 'c2069c20-0000-4000-8000-000000000001', '2025-01-01');
-- every supervisor identity (active, inactive, pending) is linked to D1: the link alone must not be enough
insert into public.employees (id, employee_type, status, detachment_id, user_id)
select md5('emp' || i.id)::uuid, 'supervisor', 'on_duty', 'd2069d20-0000-4000-8000-000000000001', i.id from tt_id i where i.tag = 'supervisor';
insert into public.detachment_supervisors (detachment_id, employee_id)
select 'd2069d20-0000-4000-8000-000000000001', md5('emp' || i.id)::uuid from tt_id i where i.tag = 'supervisor';

-- a guard of D1 (the linked supervisors' detachment): the employee-documents scans (policy employee_documents_obj_select, #2697) are read per guard
insert into public.employees (id, employee_type, status, detachment_id) values ('f2069f20-0000-4000-8000-0000000000a1', 'guard', 'on_duty', 'd2069d20-0000-4000-8000-000000000001');

-- the SA who owns the critical incidents (rows made in this transaction have their foreign keys re-checked when they are updated)
insert into public.employees (id, employee_type, status, detachment_id) values ('e2069e20-0000-4000-8000-000000000001', 'sa', 'on_duty', 'd2069d20-0000-4000-8000-000000000001');
-- critical incident, UIR, DTR entries for the three token / review tables
insert into public.sa_critical_incidents (id, sa_id, submitted_by, risk_category, incident_date)
  values ('c1c1c1c1-0000-4000-8000-000000000001', 'e2069e20-0000-4000-8000-000000000001', '20690000-0000-4000-8000-0000000000e3', 'blue', now());
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date)
  values ('a1a1a1a1-0000-4000-8000-000000000001', md5('guard')::uuid, '20690000-0000-4000-8000-0000000000e3', now());
insert into public.ci_share_tokens (token, critical_incident_id, expires_at) values ('tok-seed', 'c1c1c1c1-0000-4000-8000-000000000001', now() + interval '1 day');
insert into public.sa_critical_incidents (id, sa_id, submitted_by, risk_category, incident_date)
select md5(k.k || i.id)::uuid, 'e2069e20-0000-4000-8000-000000000001', '20690000-0000-4000-8000-0000000000e3', 'blue', now() from tt_id i cross join (values ('ci-ins'), ('ci-del')) k(k);
insert into public.ci_share_tokens (token, critical_incident_id, expires_at)
select 'del-' || id, md5('ci-del' || id)::uuid, now() + interval '1 day' from tt_id;
insert into public.uir_share_tokens (token, uir_id, expires_at) values ('tok-seed', 'a1a1a1a1-0000-4000-8000-000000000001', now() + interval '1 day');
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date)
select md5(k.k || i.id)::uuid, md5('guard')::uuid, '20690000-0000-4000-8000-0000000000e3', now() from tt_id i cross join (values ('uir-ins'), ('uir-del')) k(k);
insert into public.uir_share_tokens (token, uir_id, expires_at)
select 'del-' || id, md5('uir-del' || id)::uuid, now() + interval '1 day' from tt_id;
-- the reviewed DTR row sits at D1: since #2101 (20261201100100) sa_coverup_reviews follows its parent DTR row's RLS, so the supervisors
-- linked to D1 read it and an SA without D1 in scope or a guard (no DTR read) do not; the admin tier reads it everywhere
insert into public.dtr_entries (id, guard_id, work_date, detachment_id) values ('d7d7d7d7-0000-4000-8000-000000000001', md5('guard')::uuid, '2026-11-01', 'd2069d20-0000-4000-8000-000000000001');
insert into public.dtr_entries (id, guard_id, work_date)
select md5('dtr-ins' || id)::uuid, md5('guard' || id)::uuid, '2026-11-02' from tt_id;
insert into public.dtr_entries (id, guard_id, work_date)
select md5('dtr-del' || id)::uuid, md5('guard' || id)::uuid, '2026-11-03' from tt_id;
-- #2968 fixture correction (no assertion changed): replica mode skips the stamping trigger, so the row carries the stamp the real trigger writes = the cell's site (D1).
-- #305: a review now carries its cell's guard (a foreign key to employees): the guards of the fixture cells must exist
insert into public.employees (id, employee_type, full_name)
select distinct d.guard_id, 'guard', 'pgTAP sweep guard' from public.dtr_entries d where d.id = 'd7d7d7d7-0000-4000-8000-000000000001' or d.id in (select md5('dtr-ins' || id)::uuid from tt_id union select md5('dtr-del' || id)::uuid from tt_id) on conflict (id) do nothing;
insert into public.sa_coverup_reviews (dtr_entry_id, pay_status, recorded_detachment_id) values ('d7d7d7d7-0000-4000-8000-000000000001', 'resolved', 'd2069d20-0000-4000-8000-000000000001');
insert into public.sa_coverup_reviews (dtr_entry_id, pay_status) select md5('dtr-del' || id)::uuid, 'resolved' from tt_id;

-- one row for each admin-read table
insert into public.email_delivery_events (id, svix_id, provider_message_id, event_type, recipients, payload, occurred_at)
  values ('ede00000-0000-4000-8000-000000000001', 'svix-2069', 'msg-2069', 'delivered', array['x@pgtap.invalid'], '{}'::jsonb, now());
insert into public.email_send_log (id, to_email, status) values ('e5e00000-0000-4000-8000-000000000001', 'x@pgtap.invalid', 'sent');
insert into public.guard_page_views (user_id, page_key, view_date) values ('20690000-0000-4000-8000-0000000000e3', 'pgtap-sweep', '2026-11-01');
insert into public.manhour_period_totals (detachment_id, period_start, period_end) values ('d2069d20-0000-4000-8000-000000000001', '2026-11-01', '2026-11-15');
insert into public.training_recert_compliance_snapshots (id, day, scope, compliant, due_soon, overdue, total)
  values ('7c700000-0000-4000-8000-000000000001', '2026-11-01', 'global', 1, 1, 1, 3);
insert into public.notification_registry (source, key, label, topic, severity) values ('admin', 'pgtap-sweep-2069', 'pgTAP sweep', 'test', 'low');

-- storage objects (select / delete targets; one delete target per identity)
insert into storage.objects (bucket_id, name)
select b.bucket_id, 'seed/shared.pdf' from (values ('mcdo-org-charts'), ('employee-documents'), ('applicant-documents')) b(bucket_id);
insert into storage.objects (bucket_id, name)
select b.bucket_id, 'del/' || i.id from (values ('mcdo-org-charts'), ('employee-documents'), ('applicant-documents')) b(bucket_id) cross join tt_id i;
insert into storage.objects (bucket_id, name) select 'employee-documents', 'renewals/f2069f20-0000-4000-8000-0000000000a1/pgtap_sweep/del-' || id from tt_id;
insert into storage.objects (bucket_id, name) values ('employee-documents', 'f2069f20-0000-4000-8000-0000000000a1/f2069f20-0000-4000-8000-0000000000d1/seed.pdf');
insert into storage.objects (bucket_id, name) values ('employee-documents', 'renewals/seed.pdf');

-- inspection answers: per identity one submission they filed and one a guard filed; one question
insert into public.inspection_questions (id, version_id, label, type) values ('91000000-0000-4000-8000-000000000001', md5('ver')::uuid, 'q', 'short_text');
insert into public.inspection_submissions (id, detachment_id, post_id, shift, inspection_date, template_version_id, submitted_by)
select md5('own' || id)::uuid, 'd2069d20-0000-4000-8000-000000000001', md5('post')::uuid, 'DS', '2026-11-01', md5('ver')::uuid, id from tt_id;
insert into public.inspection_submissions (id, detachment_id, post_id, shift, inspection_date, template_version_id, submitted_by)
select md5('other' || id)::uuid, 'd2069d20-0000-4000-8000-000000000001', md5('post')::uuid, 'DS', '2026-11-01', md5('ver')::uuid, '20690000-0000-4000-8000-0000000000e3' from tt_id;

-- post proposals: a draft at D1 with one shared item and one delete target per identity
insert into public.detachment_posts (id, detachment_id, post_code, post_name) values ('b2069b20-0000-4000-8000-000000000001', 'd2069d20-0000-4000-8000-000000000001', 'P1', 'Post 1');
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by)
  values ('f2069f20-0000-4000-8000-000000000001', 'd2069d20-0000-4000-8000-000000000001', 'draft', '20690000-0000-4000-8000-0000000000e3');
insert into public.detachment_post_proposal_items (id, proposal_id, op, post_id, expected_updated_at, note)
  values ('f1f1f1f1-0000-4000-8000-000000000001', 'f2069f20-0000-4000-8000-000000000001', 'deactivate', 'b2069b20-0000-4000-8000-000000000001', now(), 'resolved');
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order)
select md5(k.k || i.id)::uuid, 'd2069d20-0000-4000-8000-000000000001', k.k || substr(i.id::text, 25), 'p', 10 + row_number() over () from tt_id i cross join (values ('post-ins'), ('post-del')) k(k);
insert into public.detachment_post_proposal_items (proposal_id, op, post_id, expected_updated_at, note)
select 'f2069f20-0000-4000-8000-000000000001', 'deactivate', md5('post-del' || id)::uuid, now(), 'del-' || id from tt_id;

-- the via-helper RPC fixtures: an auth user with no profile; an open roster import run
insert into auth.users (id, email, aud, role) values ('20690000-0000-4000-8000-0000000000f0', 'pgtap-sweep-orphan@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.roster_import_runs (run_id, run_day, started_at) overriding system value values (2069000001, '2026-11-01', now());

set local session_replication_role = origin;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- the case table: tags in `allow` get through WHEN ACTIVE; everyone else (every inactive / pending identity included) gets `deny`
-- ---------------------------------------------------------------------------------------------------------------------------------
create temp table tt_case (n serial primary key, grp text not null, label text not null, stmt text not null, allow text[] not null, ok text not null default 'rows:1', deny text not null default 'rows:0');

-- groups of allowed tags
-- tier  : admin super dm super_nolit dm_nolit     supdm : the two policies written for super_admin / department_manager only
insert into tt_case (grp, label, stmt, allow, ok, deny)
select 'A', c.label, c.stmt, c.allow, c.ok, c.deny from (values
  ('is_admin_tier()',               'select 1 where (select public.is_admin_tier())',               array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('is_admin()',                    'select 1 where (select public.is_admin())',                    array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('is_admin_or_supervisor()',      'select 1 where (select public.is_admin_or_supervisor())',      array['admin','super','dm','super_nolit','dm_nolit','supervisor'], 'rows:1', 'rows:0'),
  ('is_sa_supervisor_or_admin()',   'select 1 where (select public.is_sa_supervisor_or_admin())',   array['admin','super','dm','super_nolit','dm_nolit','supervisor','sa'], 'rows:1', 'rows:0')
) c(label, stmt, allow, ok, deny);

insert into tt_case (grp, label, stmt, allow, ok, deny) values
  -- B: the literal-role policies
  ('B', 'ci_share_tokens_admin_all select',  $$select 1 from public.ci_share_tokens where token = 'tok-seed'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'ci_share_tokens_admin_all insert',  $$insert into public.ci_share_tokens (token, critical_incident_id, expires_at) values ('ins-{uid}', md5('ci-ins{uid}')::uuid, now() + interval '1 day')$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'err:42501'),
  ('B', 'ci_share_tokens_admin_all update',  $$update public.ci_share_tokens set last_seen_at = now() where token = 'tok-seed'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'ci_share_tokens_admin_all delete',  $$delete from public.ci_share_tokens where token = 'del-{uid}'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'uir_share_tokens_admin_all select', $$select 1 from public.uir_share_tokens where token = 'tok-seed'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'uir_share_tokens_admin_all insert', $$insert into public.uir_share_tokens (token, uir_id, expires_at) values ('ins-{uid}', md5('uir-ins{uid}')::uuid, now() + interval '1 day')$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'err:42501'),
  ('B', 'uir_share_tokens_admin_all update', $$update public.uir_share_tokens set last_seen_at = now() where token = 'tok-seed'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'uir_share_tokens_admin_all delete', $$delete from public.uir_share_tokens where token = 'del-{uid}'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'sa_coverup_reviews_admin_write select', $$select 1 from public.sa_coverup_reviews where dtr_entry_id = 'd7d7d7d7-0000-4000-8000-000000000001'$$, array['admin','super','dm','super_nolit','dm_nolit','supervisor'], 'rows:1', 'rows:0'),
  ('B', 'sa_coverup_reviews_admin_write insert', $$insert into public.sa_coverup_reviews (dtr_entry_id, pay_status) values (md5('dtr-ins{uid}')::uuid, 'resolved')$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'err:42501'),
  ('B', 'sa_coverup_reviews_admin_write update', $$update public.sa_coverup_reviews set notes = 'n' where dtr_entry_id = 'd7d7d7d7-0000-4000-8000-000000000001'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'sa_coverup_reviews_admin_write delete', $$delete from public.sa_coverup_reviews where dtr_entry_id = md5('dtr-del{uid}')::uuid$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'email_delivery_events: admin read (super_admin / department_manager only)', $$select 1 from public.email_delivery_events where svix_id = 'svix-2069'$$, array['super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'email_send_log: admin read (super_admin / department_manager only)', $$select 1 from public.email_send_log where to_email = 'x@pgtap.invalid'$$, array['super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'guard_page_views_select_admin', $$select 1 from public.guard_page_views where page_key = 'pgtap-sweep'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'manhour_period_totals_admin_read', $$select 1 from public.manhour_period_totals where detachment_id = 'd2069d20-0000-4000-8000-000000000001'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'training_recert_compliance_snapshots_admin_read', $$select 1 from public.training_recert_compliance_snapshots where scope = 'global'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'notification_registry_select', $$select 1 from public.notification_registry where key = 'pgtap-sweep-2069'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'notification_registry_update (super_admin / department_manager only)', $$update public.notification_registry set label = 'pgTAP sweep' where key = 'pgtap-sweep-2069'$$, array['super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  -- B: storage.objects
  ('B', 'mcdo_org_charts_select', $$select 1 from storage.objects where bucket_id = 'mcdo-org-charts' and name = 'seed/shared.pdf'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'mcdo_org_charts_insert', $$insert into storage.objects (bucket_id, name) values ('mcdo-org-charts', 'ins/{uid}')$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'err:42501'),
  ('B', 'mcdo_org_charts_delete', $$delete from storage.objects where bucket_id = 'mcdo-org-charts' and name = 'del/{uid}'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'employee_documents_obj_select (admin tier or supervisor of the guard''s detachment)', $$select 1 from storage.objects where bucket_id = 'employee-documents' and name = 'f2069f20-0000-4000-8000-0000000000a1/f2069f20-0000-4000-8000-0000000000d1/seed.pdf'$$, array['admin','super','dm','super_nolit','dm_nolit','supervisor'], 'rows:1', 'rows:0'),
  ('B', 'employee_documents_obj_insert', $$insert into storage.objects (bucket_id, name) values ('employee-documents', 'ins/{uid}')$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'err:42501'),
  ('B', 'employee_documents_obj_delete', $$delete from storage.objects where bucket_id = 'employee-documents' and name = 'del/{uid}'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'employee_documents_renewals_insert (supervisor; the admin tier passes through employee_documents_obj_insert)', $$insert into storage.objects (bucket_id, name) values ('employee-documents', 'renewals/ins/{uid}')$$, array['admin','super','dm','super_nolit','dm_nolit','supervisor'], 'rows:1', 'err:42501'),
  ('B', 'employee_documents_renewals_delete (supervisor of the guard''s detachment, who must also see the scan; the admin tier passes through employee_documents_obj_delete)', $$delete from storage.objects where bucket_id = 'employee-documents' and name = 'renewals/f2069f20-0000-4000-8000-0000000000a1/pgtap_sweep/del-{uid}'$$, array['admin','super','dm','super_nolit','dm_nolit','supervisor'], 'rows:1', 'rows:0'),
  ('B', 'awol_letters_insert', $$insert into storage.objects (bucket_id, name) values ('awol-letters', 'ins/{uid}')$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'err:42501'),
  ('B', 'applicant_documents_select', $$select 1 from storage.objects where bucket_id = 'applicant-documents' and name = 'seed/shared.pdf'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('B', 'applicant_documents_delete', $$delete from storage.objects where bucket_id = 'applicant-documents' and name = 'del/{uid}'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  -- B: the three policies that gated through a helper that had no active check
  ('B', 'inspection_answers_insert (own submission arm: the filer, who can see their submission)', $$insert into public.inspection_answers (submission_id, question_id, question_key, value_text) values (md5('own{uid}')::uuid, '91000000-0000-4000-8000-000000000001', md5('qk')::uuid, 'a')$$, array['admin','super','dm','super_nolit','dm_nolit','supervisor'], 'rows:1', 'err:42501'),
  ('B', 'inspection_answers_insert (is_admin() arm: a submission somebody else filed)', $$insert into public.inspection_answers (submission_id, question_id, question_key, value_text) values (md5('other{uid}')::uuid, '91000000-0000-4000-8000-000000000001', md5('qk')::uuid, 'a')$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'err:42501'),
  ('B', 'post_proposal_items_supervisor_select', $$select 1 from public.detachment_post_proposal_items where id = 'f1f1f1f1-0000-4000-8000-000000000001'$$, array['admin','super','dm','super_nolit','dm_nolit','supervisor'], 'rows:1', 'rows:0'),
  ('B', 'post_proposal_items_supervisor_write insert', $$insert into public.detachment_post_proposal_items (proposal_id, op, post_id, expected_updated_at, note) values ('f2069f20-0000-4000-8000-000000000001', 'deactivate', md5('post-ins{uid}')::uuid, now(), 'ins-{uid}')$$, array['admin','super','dm','super_nolit','dm_nolit','supervisor'], 'rows:1', 'err:42501'),
  ('B', 'post_proposal_items_supervisor_write update', $$update public.detachment_post_proposal_items set note = 'upd' where id = 'f1f1f1f1-0000-4000-8000-000000000001'$$, array['admin','super','dm','super_nolit','dm_nolit','supervisor'], 'rows:1', 'rows:0'),
  ('B', 'post_proposal_items_supervisor_write delete', $$delete from public.detachment_post_proposal_items where note = 'del-{uid}'$$, array['admin','super','dm','super_nolit','dm_nolit','supervisor'], 'rows:1', 'rows:0'),
  -- C: caller gates inside functions
  ('C', 'db_txn_counters()', $$select 1 from public.db_txn_counters()$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'err:P0001'),
  ('C', 'get_cron_job_meta() (its prod text drifted from the repo: comments only)', $$select 1 from public.get_cron_job_meta('pgtap-sweep')$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'err:P0001'),
  ('C', 'get_cron_job_recent_runs()', $$select 1 from public.get_cron_job_recent_runs('pgtap-sweep', 1)$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:0', 'err:P0001'),
  ('C', 'ci_viewer_detachment_ids() (supervisor linked to D1)', $$select 1 where cardinality(public.ci_viewer_detachment_ids()) > 0$$, array['supervisor'], 'rows:1', 'rows:0'),
  ('C', 'uir_stats_caller_is_admin()', $$select 1 where public.uir_stats_caller_is_admin()$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('C', 'via helper: dar_days_without()', $$select 1 from public.dar_days_without('2026-11-01', array[]::uuid[])$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:0', 'err:42501'),
  ('C', 'via helper: admin_orphaned_auth_users()', $$select 1 from public.admin_orphaned_auth_users() where id = '20690000-0000-4000-8000-0000000000f0'$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0'),
  ('C', 'via helper: roster_import_open_runs()', $$select 1 from public.roster_import_open_runs() where run_id = 2069000001$$, array['admin','super','dm','super_nolit','dm_nolit'], 'rows:1', 'rows:0');

-- the matrix: one TAP line per (case, identity)
select is(pg_temp.tt_try(i.id, c.stmt),
          case when i.status = 'active' and i.tag = any (c.allow) then c.ok else c.deny end,
          format('[%s] %s: %s %s -> %s', c.grp, c.label, i.status, i.tag, case when i.status = 'active' and i.tag = any (c.allow) then 'allowed' else 'refused' end))
  from tt_case c cross join tt_id i
 where c.grp <> 'X'
 order by c.n, i.tag, i.status;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- C: the guard triggers. RLS is switched off on the table (this transaction only) so the trigger's own caller gate decides.
-- ---------------------------------------------------------------------------------------------------------------------------------
set constraints all immediate;
alter table public.detachments disable row level security;
alter table public.detachment_post_proposals disable row level security;
alter table public.sa_critical_incidents disable row level security;
insert into public.clients (id, name) values ('c2069c20-0000-4000-8000-000000000002', 'pgTAP sweep client 2');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d2069d20-0000-4000-8000-000000000002', 'pgTAP sweep D2', 'NCR', 'Pgtap City', 'c2069c20-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by)
  values ('f2069f20-0000-4000-8000-000000000002', 'd2069d20-0000-4000-8000-000000000002', 'draft', '20690000-0000-4000-8000-0000000000e3');

-- every other trigger on the three tables is switched off for this transaction, so a refusal can only come from the guard under test
do $iso$
declare r record;
begin
  for r in select c.oid::regclass as rel, t.tgname from pg_trigger t join pg_class c on c.oid = t.tgrelid
            where not t.tgisinternal and t.tgrelid in ('public.detachments'::regclass, 'public.detachment_post_proposals'::regclass, 'public.sa_critical_incidents'::regclass)
              and t.tgfoid::regproc::text not in ('detachments_guard_client_id_change', 'detachments_dar_hours_guard', 'post_proposals_pin_workflow', 'ci_guard_ownership', 'ci_guard_sharing')
  loop
    execute format('alter table %s disable trigger %I', r.rel, r.tgname);
  end loop;
end $iso$;

create temp table tt_trg (n serial primary key, label text not null, stmt text not null, allow text[] not null, deny text not null);
insert into tt_trg (label, stmt, allow, deny) values
  ('detachments_guard_client_id_change: change a detachment''s client',
   $$update public.detachments set client_id = case when client_id = 'c2069c20-0000-4000-8000-000000000001' then 'c2069c20-0000-4000-8000-000000000002'::uuid else 'c2069c20-0000-4000-8000-000000000001'::uuid end where id = 'd2069d20-0000-4000-8000-000000000001'$$,
   array['admin','super','dm','super_nolit','dm_nolit'], 'err:42501'),
  ('detachments_dar_hours_guard: switch DAR on or off',
   $$update public.detachments set is_dar_enabled = not coalesce(is_dar_enabled, false) where id = 'd2069d20-0000-4000-8000-000000000001'$$,
   array['admin','super','dm','super_nolit','dm_nolit'], 'err:42501'),
  ('post_proposals_pin_workflow: set a review column',
   $$update public.detachment_post_proposals set reviewed_by = '{uid}' where id = 'f2069f20-0000-4000-8000-000000000002'$$,
   array['admin','super','dm','super_nolit','dm_nolit'], 'err:42501'),
  ('ci_guard_ownership: assign a case to somebody else',
   $$update public.sa_critical_incidents set assigned_to = '20690000-0000-4000-8000-0000000000e1' where id = md5('ci-ins{uid}')::uuid$$,
   array['admin','super','dm','super_nolit','dm_nolit'], 'err:42501'),
  ('ci_guard_sharing: change who a case is shared with',
   $$update public.sa_critical_incidents set shared_audience = 'admins_sa' where id = md5('ci-ins{uid}')::uuid$$,
   array['admin','super','dm','super_nolit','dm_nolit'], 'err:42501');

select is(pg_temp.tt_try(i.id, c.stmt),
          case when i.status = 'active' and i.tag = any (c.allow) then 'rows:1' else c.deny end,
          format('[C] %s: %s %s -> %s', c.label, i.status, i.tag, case when i.status = 'active' and i.tag = any (c.allow) then 'allowed' else 'refused' end))
  from tt_trg c cross join tt_id i
 order by c.n, i.tag, i.status;

-- enforce_biometric_violation_supervisor_columns (prod text, comments only drift): its table has foreign keys, and a row made in this
-- transaction has them re-checked on update, so the seed row and the updates run with session_replication_role = replica while the guard
-- trigger is set ENABLE ALWAYS (a trigger the guard under test must still fire). RLS is off on the table, so only the guard decides.
alter table public.biometric_violations disable row level security;
alter table public.biometric_violations enable always trigger trg_biometric_violations_supervisor_columns;
set local session_replication_role = replica;
insert into public.biometric_violations (id, import_batch_id, detachment_id, guard_id, work_date, shift, violation_type)
  values ('b10b10b1-0000-4000-8000-000000000001', md5('batch')::uuid, 'd2069d20-0000-4000-8000-000000000001', md5('guardemp')::uuid, '2026-11-01', 'DS', 'no_time_in');
select is(pg_temp.tt_try(i.id, $$update public.biometric_violations set violation_type = case when violation_type = 'no_time_in' then 'no_time_out' else 'no_time_in' end where id = 'b10b10b1-0000-4000-8000-000000000001'$$),
          case when i.status = 'active' and i.tag in ('admin','super','dm','super_nolit','dm_nolit') then 'rows:1' else 'err:P0001' end,
          format('[C] enforce_biometric_violation_supervisor_columns: change a protected column: %s %s -> %s', i.status, i.tag,
                 case when i.status = 'active' and i.tag in ('admin','super','dm','super_nolit','dm_nolit') then 'allowed' else 'refused' end))
  from tt_id i order by i.tag, i.status;
select set_config('request.jwt.claims', '', true);
select lives_ok($$update public.biometric_violations set violation_type = 'undertime' where id = 'b10b10b1-0000-4000-8000-000000000001'$$,
  '[C] enforce_biometric_violation_supervisor_columns: a no-JWT session still changes a protected column');
set local session_replication_role = origin;

-- No-JWT sessions (the service role, a migration, a cron) keep today's behaviour: the triggers let them through. The role is reset to the
-- table owner with no claims, which is what `auth.uid() IS NULL` looks like to the trigger.
select set_config('request.jwt.claims', '', true);
select lives_ok($$update public.detachments set client_id = 'c2069c20-0000-4000-8000-000000000002' where id = 'd2069d20-0000-4000-8000-000000000001'$$,
  '[C] detachments_guard_client_id_change: a no-JWT session still changes a detachment client');
select lives_ok($$update public.detachments set is_dar_enabled = true where id = 'd2069d20-0000-4000-8000-000000000001'$$,
  '[C] detachments_dar_hours_guard: a no-JWT session still switches DAR on');
select lives_ok($$update public.detachment_post_proposals set reviewed_by = '20690000-0000-4000-8000-0000000000e3' where id = 'f2069f20-0000-4000-8000-000000000002'$$,
  '[C] post_proposals_pin_workflow: a no-JWT session still sets a review column');
select lives_ok($$update public.sa_critical_incidents set assigned_to = '20690000-0000-4000-8000-0000000000e3', shared_audience = 'admins_sa_supervisors' where id = 'c1c1c1c1-0000-4000-8000-000000000001'$$,
  '[C] ci_guard_ownership + ci_guard_sharing: a no-JWT session still assigns and shares');
-- the claims role is service_role (a cron through PostgREST with the service key): same path
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$update public.detachments set client_id = 'c2069c20-0000-4000-8000-000000000001' where id = 'd2069d20-0000-4000-8000-000000000001'$$,
  '[C] detachments_guard_client_id_change: the service role still changes a detachment client');

-- ---------------------------------------------------------------------------------------------------------------------------------
-- shape: the replaced helpers keep their grants and pinned search_path
-- ---------------------------------------------------------------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.is_admin_tier()', 'EXECUTE') and has_function_privilege('authenticated', 'public.is_admin_tier()', 'EXECUTE')
          and not has_function_privilege('anon', 'public.is_admin_or_supervisor()', 'EXECUTE') and has_function_privilege('authenticated', 'public.is_admin_or_supervisor()', 'EXECUTE')
          and not has_function_privilege('anon', 'public.is_sa_supervisor_or_admin()', 'EXECUTE') and has_function_privilege('authenticated', 'public.is_sa_supervisor_or_admin()', 'EXECUTE'),
  'the three replaced helpers: authenticated may execute, anon may not');
select is((select count(*)::int from pg_policies where schemaname in ('public', 'storage')
            and policyname in ('ci_share_tokens_admin_all', 'email_delivery_events: admin read', 'email_send_log: admin read', 'guard_page_views_select_admin',
                               'manhour_period_totals_admin_read', 'notification_registry_select', 'notification_registry_update', 'sa_coverup_reviews_admin_write',
                               'training_recert_compliance_snapshots_admin_read', 'uir_share_tokens_admin_all', 'mcdo_org_charts_insert', 'mcdo_org_charts_select',
                               'mcdo_org_charts_delete', 'employee_documents_renewals_delete', 'employee_documents_renewals_insert', 'employee_documents_obj_select',
                               'employee_documents_obj_delete', 'employee_documents_obj_insert', 'awol_letters_insert', 'applicant_documents_select',
                               'applicant_documents_delete', 'inspection_answers_insert', 'post_proposal_items_supervisor_write', 'post_proposal_items_supervisor_select')
            and coalesce(qual, '') || ' ' || coalesce(with_check, '') !~ 'is_active_user'), 0,
  'all 24 policies of the sweep now carry the active-user gate');

select * from finish();
rollback;
