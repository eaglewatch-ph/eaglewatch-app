-- RLS, grants and RPC proof for the master sheet check (migration 20261229100100), executed as the real session roles
-- (set local role + request.jwt.claims). Run by `supabase test db` (scripts/verify.mjs db step). GENERATED SHAPE: the helper matrix
-- and the table-read checks below repeat once per fixture user.
--   * master_sheet_can_view / master_sheet_can_edit mirror canViewSection / canEditSection('clients') + the admin tier (B2/C8 matrix)
--   * sessions hold SELECT only on the five session-readable tables; the backfill log admits no session; anon nothing
--   * master_sheet_set_link: the only link write path; edit gate, latest-read check, unique target, several sites per sheet row
--     (pair = row has no link; add_site = one more site; skip only on a row with no site; unpair removes one link)
--   * master_sheet_auto_pair: service role only; skips (never raises for) every pair that breaks a set_link rule, a slash name, a stale run or a block;
--     removing an automatic link blocks that pair from automatic pairing (a person can still pair it)
--   * apply_master_sheet_import: SECURITY DEFINER proven as the real authenticated role; claim, freshness, link identity,
--     lady-guard group per (row, site), typed values, all-or-nothing, one log row per applied field, picks per site
--     (legacy pick without detachment_id only when the preview names one site)
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(409);

-- ---- fixtures: users
insert into auth.users (id, email, aud, role) values
  ('f5000000-0000-4000-8000-000000000001', 'pgtap-ms-sa@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f5000000-0000-4000-8000-000000000002', 'pgtap-ms-dm@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f5000000-0000-4000-8000-000000000003', 'pgtap-ms-free@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f5000000-0000-4000-8000-000000000004', 'pgtap-ms-ro@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f5000000-0000-4000-8000-000000000005', 'pgtap-ms-wo@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f5000000-0000-4000-8000-000000000006', 'pgtap-ms-all@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f5000000-0000-4000-8000-000000000007', 'pgtap-ms-mix@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f5000000-0000-4000-8000-000000000008', 'pgtap-ms-nocls@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f5000000-0000-4000-8000-000000000009', 'pgtap-ms-sup@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f5000000-0000-4000-8000-000000000010', 'pgtap-ms-inact@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f5000000-0000-4000-8000-000000000011', 'pgtap-ms-guard@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f5000000-0000-4000-8000-000000000012', 'pgtap-ms-ed2@pgtap.invalid', 'authenticated', 'authenticated');
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin','super_admin'], status = 'active' where id = 'f5000000-0000-4000-8000-000000000001';
update public.profiles set roles = array['admin','department_manager'], status = 'active' where id = 'f5000000-0000-4000-8000-000000000002';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment'] where id = 'f5000000-0000-4000-8000-000000000003';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['hr'] where id = 'f5000000-0000-4000-8000-000000000004';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['accounting'] where id = 'f5000000-0000-4000-8000-000000000005';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['materials'] where id = 'f5000000-0000-4000-8000-000000000006';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['operations','medical'] where id = 'f5000000-0000-4000-8000-000000000007';
update public.profiles set roles = array['admin'], status = 'active' where id = 'f5000000-0000-4000-8000-000000000008';
update public.profiles set roles = array['supervisor'], status = 'active', admin_classifications = array['deployment'] where id = 'f5000000-0000-4000-8000-000000000009';
update public.profiles set roles = array['admin','super_admin'], status = 'inactive' where id = 'f5000000-0000-4000-8000-000000000010';
update public.profiles set roles = array['guard'], status = 'active' where id = 'f5000000-0000-4000-8000-000000000011';
update public.profiles set roles = array['admin','super_admin'], status = 'active' where id = 'f5000000-0000-4000-8000-000000000012';
-- the clients-section restriction matrix this file reasons about, nothing else
delete from public.admin_section_restrictions where section_key = 'clients';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('hr', 'clients', 'read'), ('accounting', 'clients', 'write'), ('materials', 'clients', 'all'), ('operations', 'clients', 'all');

-- ---- fixtures: detachments (DA main with sub DB, DC / DD / DE plain, DT terminated) and two payroll batches
insert into public.clients (id, name) values ('c5000000-0000-4000-8000-000000000001', 'pgTAP MS client');
insert into public.detachments (id, name, area, city, client_id, start_date, education_req, lady_guard_required) values
  ('d5000000-0000-4000-8000-000000000001', 'pgTAP MS Main', 'NCR', 'Pgtap City', 'c5000000-0000-4000-8000-000000000001', '2025-01-01', null, false),
  ('d5000000-0000-4000-8000-000000000003', 'pgTAP MS Plain C', 'NCR', 'Pgtap City', 'c5000000-0000-4000-8000-000000000001', '2025-01-01', 'HS', false),
  ('d5000000-0000-4000-8000-000000000004', 'pgTAP MS Plain D', 'NCR', 'Pgtap City', 'c5000000-0000-4000-8000-000000000001', '2025-01-01', null, false),
  ('d5000000-0000-4000-8000-000000000005', 'pgTAP MS Plain E', 'NCR', 'Pgtap City', 'c5000000-0000-4000-8000-000000000001', '2025-01-01', null, false);
insert into public.detachments (id, name, area, city, client_id, start_date, parent_detachment_id, lady_guard_required) values
  ('d5000000-0000-4000-8000-000000000002', 'pgTAP MS Sub', 'NCR', 'Pgtap City', 'c5000000-0000-4000-8000-000000000001', '2025-01-01', 'd5000000-0000-4000-8000-000000000001', false);
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('d5000000-0000-4000-8000-000000000006', 'pgTAP MS Terminated', 'NCR', 'Pgtap City', 'c5000000-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2025-06-30');
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day, active) values
  ('b5000000-0000-4000-8000-000000000001', 9901, 1, 15, 16, 20, true),
  ('b5000000-0000-4000-8000-000000000002', 9902, 1, 15, 16, 20, false);

-- Sheet data of one row as the parser writes it (camelCase JSON); nr = rowNumber, batch = the sheet's batch number.
create function public._pgtap_ms_data(p_name text, p_nr int, p_batch int, p_status text default 'operational') returns jsonb language sql as $$
  select jsonb_build_object('name', p_name, 'status', p_status, 'isLive', true, 'rowNumber', p_nr, 'batch', p_batch, 'relieverRatio', '5:1',
                            'weekly', jsonb_build_object('ds', jsonb_build_array(1,1,1,1,1,1,1)), 'specs', jsonb_build_object('heightSg', '5''6') || case p_name when 'Plain C' then jsonb_build_object('uniform', 'Type A') when 'Plain D' then jsonb_build_object('uniform', 'pgTAP Alias') else '{}'::jsonb end)
$$;
-- A read run with the three import rows (RID-C, RID-A, RID-D) in it.
create function public._pgtap_ms_run(p_id uuid, p_kind text, p_trigger text, p_user uuid, p_outcome text, p_started timestamptz, p_batch_a int default 16, p_shift int default 0)
returns void language plpgsql as $$
begin
  -- rows are saved while the run is still 'running' (the rows trigger refuses any other state), then the run is finished
  insert into public.master_sheet_runs (id, kind, trigger, triggered_by, outcome, started_at)
  values (p_id, p_kind, p_trigger, p_user, 'running', p_started);
  insert into public.master_sheet_rows (run_id, row_number, sheet_row_id, is_live, name, data) values
    (p_id, 10 + p_shift, 'RID-C', true, 'Plain C', public._pgtap_ms_data('Plain C', 10 + p_shift, 9901)),
    (p_id, 11 + p_shift, 'RID-A', true, 'Alpha / Beta', public._pgtap_ms_data('Alpha / Beta', 11 + p_shift, p_batch_a)),
    (p_id, 12 + p_shift, 'RID-D', true, 'Plain D', public._pgtap_ms_data('Plain D', 12 + p_shift, 16));
  update public.master_sheet_runs set outcome = p_outcome, finished_at = now(), row_count = 3 where id = p_id;
end $$;
-- A preview item as the app writes it.
create function public._pgtap_ms_item(p_sid text, p_det uuid, p_field text, p_old jsonb, p_new jsonb, p_group text default null) returns jsonb language sql as $$
  select jsonb_build_object('sheet_row_id', p_sid, 'detachment_id', p_det, 'field', p_field, 'old', p_old, 'new', p_new, 'group', p_group)
$$;
create table public._pgtap_ms_result (k text primary key, r jsonb not null);
grant select, insert on public._pgtap_ms_result to authenticated;

-- ---- structure and privileges (superuser catalog reads)
select is((select count(*)::int from pg_class where oid in ('public.master_sheet_runs'::regclass, 'public.master_sheet_rows'::regclass, 'public.master_sheet_links'::regclass,
    'public.master_sheet_import_previews'::regclass, 'public.master_sheet_import_log'::regclass, 'public.master_sheet_backfill_log'::regclass) and relrowsecurity), 6, 'RLS is enabled on all six master_sheet tables');
select ok(not has_table_privilege('anon', 'public.master_sheet_runs', 'SELECT'), 'anon cannot read master_sheet_runs');
select ok(has_table_privilege('authenticated', 'public.master_sheet_runs', 'SELECT') and not has_table_privilege('authenticated', 'public.master_sheet_runs', 'INSERT, UPDATE, DELETE'), 'sessions hold SELECT only on master_sheet_runs');
select ok(not has_table_privilege('anon', 'public.master_sheet_rows', 'SELECT'), 'anon cannot read master_sheet_rows');
select ok(has_table_privilege('authenticated', 'public.master_sheet_rows', 'SELECT') and not has_table_privilege('authenticated', 'public.master_sheet_rows', 'INSERT, UPDATE, DELETE'), 'sessions hold SELECT only on master_sheet_rows');
select ok(not has_table_privilege('anon', 'public.master_sheet_links', 'SELECT'), 'anon cannot read master_sheet_links');
select ok(has_table_privilege('authenticated', 'public.master_sheet_links', 'SELECT') and not has_table_privilege('authenticated', 'public.master_sheet_links', 'INSERT, UPDATE, DELETE'), 'sessions hold SELECT only on master_sheet_links');
select ok(has_table_privilege('service_role', 'public.master_sheet_links', 'SELECT') and not has_table_privilege('service_role', 'public.master_sheet_links', 'INSERT') and not has_table_privilege('service_role', 'public.master_sheet_links', 'UPDATE') and not has_table_privilege('service_role', 'public.master_sheet_links', 'DELETE'), 'the service role reads master_sheet_links but cannot write it (a direct insert would put a skip next to a site)');
select ok(not has_table_privilege('anon', 'public.master_sheet_import_previews', 'SELECT'), 'anon cannot read master_sheet_import_previews');
select ok(has_table_privilege('authenticated', 'public.master_sheet_import_previews', 'SELECT') and not has_table_privilege('authenticated', 'public.master_sheet_import_previews', 'INSERT, UPDATE, DELETE'), 'sessions hold SELECT only on master_sheet_import_previews');
select ok(not has_table_privilege('anon', 'public.master_sheet_import_log', 'SELECT'), 'anon cannot read master_sheet_import_log');
select ok(has_table_privilege('authenticated', 'public.master_sheet_import_log', 'SELECT') and not has_table_privilege('authenticated', 'public.master_sheet_import_log', 'INSERT, UPDATE, DELETE'), 'sessions hold SELECT only on master_sheet_import_log');
select ok(not has_table_privilege('authenticated', 'public.master_sheet_backfill_log', 'SELECT') and not has_table_privilege('anon', 'public.master_sheet_backfill_log', 'SELECT'), 'no session role reads the backfill log');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename like 'master_sheet_%' and cmd <> 'SELECT'), 0, 'no master_sheet table has a write policy for sessions');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename like 'master_sheet_%' and (coalesce(qual, '') || coalesce(with_check, '')) like '%ARRAY[''admin''%'), 0, 'no master_sheet policy uses the literal admin array');
select ok(not has_function_privilege('anon', 'public.apply_master_sheet_import(uuid, uuid, jsonb)', 'EXECUTE') and has_function_privilege('authenticated', 'public.apply_master_sheet_import(uuid, uuid, jsonb)', 'EXECUTE'), 'the import RPC: anon denied, authenticated may execute (the gate is inside)');
select ok(not has_function_privilege('anon', 'public.master_sheet_set_link(text, text, uuid, text, uuid)', 'EXECUTE') and has_function_privilege('authenticated', 'public.master_sheet_set_link(text, text, uuid, text, uuid)', 'EXECUTE'), 'the link RPC: anon denied, authenticated may execute (the gate is inside)');
select ok(not has_function_privilege('anon', 'public.master_sheet_can_edit()', 'EXECUTE') and not has_function_privilege('anon', 'public.master_sheet_can_view()', 'EXECUTE'), 'anon cannot execute the gate helpers');
select is((select count(*)::int from pg_proc where oid in ('public.apply_master_sheet_import(uuid, uuid, jsonb)'::regprocedure, 'public.master_sheet_set_link(text, text, uuid, text, uuid)'::regprocedure)
            and prosecdef and proconfig @> array['search_path=""']), 2, 'both write RPCs are SECURITY DEFINER with an empty search_path');
select ok((select proconfig @> array['statement_timeout=120s', 'lock_timeout=10s'] from pg_proc where oid = 'public.apply_master_sheet_import(uuid, uuid, jsonb)'::regprocedure), 'the import RPC pins statement_timeout and lock_timeout');
select is((select prosecdef from pg_proc where oid = 'public.master_sheet_import_projection(jsonb)'::regprocedure), false, 'the projection helper is a plain IMMUTABLE function');
select is((select provolatile from pg_proc where oid = 'public.master_sheet_can_edit()'::regprocedure), 's', 'the edit gate is STABLE, never IMMUTABLE (a cached answer would serve the next user)');
select is((select count(*)::int from pg_trigger t where t.tgrelid = 'public.detachments'::regclass and not t.tgisinternal and t.tgname like '%master_sheet%'), 0, 'no master_sheet trigger sits on detachments');

-- ---- fixtures for the matrix: one read run, rows, a link, a log row, previews of u01 and u12 (superuser inserts)
select public._pgtap_ms_run('f5000000-0000-4000-8000-0000000000e1', 'read', 'manual', 'f5000000-0000-4000-8000-000000000001', 'ok', now() - interval '1 minute');
insert into public.master_sheet_links (sheet_row_id, detachment_id, paired_by) values ('RID-C', 'd5000000-0000-4000-8000-000000000003', 'f5000000-0000-4000-8000-000000000001');
insert into public.master_sheet_import_log (preview_id, detachment_id, field, old_value, new_value, applied_by) values (null, 'd5000000-0000-4000-8000-000000000003', 'ojt_days', 'null'::jsonb, '3'::jsonb, 'f5000000-0000-4000-8000-000000000001');
insert into public.master_sheet_backfill_log (detachment_id, column_name, old_value, new_value) values ('d5000000-0000-4000-8000-000000000003', 'height_req', 'x', 'y');

-- ---- the gate matrix: view / edit helper answers and a real SELECT on four tables (the policy, not just the helper)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select public.master_sheet_can_view()), true, 'super admin, no classification: can_view = true');
select is((select public.master_sheet_can_edit()), true, 'super admin, no classification: can_edit = true');
select is((select count(*)::int from public.master_sheet_runs) + (select count(*)::int from public.master_sheet_rows) + (select count(*)::int from public.master_sheet_links) + (select count(*)::int from public.master_sheet_import_log) > 0, true, 'super admin, no classification: reads runs/rows/links/import_log = true');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select is((select public.master_sheet_can_view()), true, 'department manager: can_view = true');
select is((select public.master_sheet_can_edit()), true, 'department manager: can_edit = true');
select is((select count(*)::int from public.master_sheet_runs) + (select count(*)::int from public.master_sheet_rows) + (select count(*)::int from public.master_sheet_links) + (select count(*)::int from public.master_sheet_import_log) > 0, true, 'department manager: reads runs/rows/links/import_log = true');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
select is((select public.master_sheet_can_view()), true, 'admin, one unrestricted classification: can_view = true');
select is((select public.master_sheet_can_edit()), true, 'admin, one unrestricted classification: can_edit = true');
select is((select count(*)::int from public.master_sheet_runs) + (select count(*)::int from public.master_sheet_rows) + (select count(*)::int from public.master_sheet_links) + (select count(*)::int from public.master_sheet_import_log) > 0, true, 'admin, one unrestricted classification: reads runs/rows/links/import_log = true');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is((select public.master_sheet_can_view()), false, 'admin, read restriction on clients only: can_view = false');
select is((select public.master_sheet_can_edit()), true, 'admin, read restriction on clients only: can_edit = true');
select is((select count(*)::int from public.master_sheet_runs) + (select count(*)::int from public.master_sheet_rows) + (select count(*)::int from public.master_sheet_links) + (select count(*)::int from public.master_sheet_import_log) > 0, false, 'admin, read restriction on clients only: reads runs/rows/links/import_log = false');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
select is((select public.master_sheet_can_view()), true, 'admin, write restriction on clients only: can_view = true');
select is((select public.master_sheet_can_edit()), false, 'admin, write restriction on clients only: can_edit = false');
select is((select count(*)::int from public.master_sheet_runs) + (select count(*)::int from public.master_sheet_rows) + (select count(*)::int from public.master_sheet_links) + (select count(*)::int from public.master_sheet_import_log) > 0, true, 'admin, write restriction on clients only: reads runs/rows/links/import_log = true');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000006","role":"authenticated"}', true);
select is((select public.master_sheet_can_view()), false, 'admin, all restriction on clients: can_view = false');
select is((select public.master_sheet_can_edit()), false, 'admin, all restriction on clients: can_edit = false');
select is((select count(*)::int from public.master_sheet_runs) + (select count(*)::int from public.master_sheet_rows) + (select count(*)::int from public.master_sheet_links) + (select count(*)::int from public.master_sheet_import_log) > 0, false, 'admin, all restriction on clients: reads runs/rows/links/import_log = false');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000007","role":"authenticated"}', true);
select is((select public.master_sheet_can_view()), true, 'admin, one restricted and one free classification: can_view = true');
select is((select public.master_sheet_can_edit()), true, 'admin, one restricted and one free classification: can_edit = true');
select is((select count(*)::int from public.master_sheet_runs) + (select count(*)::int from public.master_sheet_rows) + (select count(*)::int from public.master_sheet_links) + (select count(*)::int from public.master_sheet_import_log) > 0, true, 'admin, one restricted and one free classification: reads runs/rows/links/import_log = true');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000008","role":"authenticated"}', true);
select is((select public.master_sheet_can_view()), false, 'admin with no classification: can_view = false');
select is((select public.master_sheet_can_edit()), false, 'admin with no classification: can_edit = false');
select is((select count(*)::int from public.master_sheet_runs) + (select count(*)::int from public.master_sheet_rows) + (select count(*)::int from public.master_sheet_links) + (select count(*)::int from public.master_sheet_import_log) > 0, false, 'admin with no classification: reads runs/rows/links/import_log = false');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000009","role":"authenticated"}', true);
select is((select public.master_sheet_can_view()), false, 'supervisor carrying an unrestricted classification: can_view = false');
select is((select public.master_sheet_can_edit()), false, 'supervisor carrying an unrestricted classification: can_edit = false');
select is((select count(*)::int from public.master_sheet_runs) + (select count(*)::int from public.master_sheet_rows) + (select count(*)::int from public.master_sheet_links) + (select count(*)::int from public.master_sheet_import_log) > 0, false, 'supervisor carrying an unrestricted classification: reads runs/rows/links/import_log = false');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000010","role":"authenticated"}', true);
select is((select public.master_sheet_can_view()), false, 'inactive super admin: can_view = false');
select is((select public.master_sheet_can_edit()), false, 'inactive super admin: can_edit = false');
select is((select count(*)::int from public.master_sheet_runs) + (select count(*)::int from public.master_sheet_rows) + (select count(*)::int from public.master_sheet_links) + (select count(*)::int from public.master_sheet_import_log) > 0, false, 'inactive super admin: reads runs/rows/links/import_log = false');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000011","role":"authenticated"}', true);
select is((select public.master_sheet_can_view()), false, 'guard: can_view = false');
select is((select public.master_sheet_can_edit()), false, 'guard: can_edit = false');
select is((select count(*)::int from public.master_sheet_runs) + (select count(*)::int from public.master_sheet_rows) + (select count(*)::int from public.master_sheet_links) + (select count(*)::int from public.master_sheet_import_log) > 0, false, 'guard: reads runs/rows/links/import_log = false');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000012","role":"authenticated"}', true);
select is((select public.master_sheet_can_view()), true, 'second super admin: can_view = true');
select is((select public.master_sheet_can_edit()), true, 'second super admin: can_edit = true');
select is((select count(*)::int from public.master_sheet_runs) + (select count(*)::int from public.master_sheet_rows) + (select count(*)::int from public.master_sheet_links) + (select count(*)::int from public.master_sheet_import_log) > 0, true, 'second super admin: reads runs/rows/links/import_log = true');
set local role anon;
select throws_ok($$ select count(*) from public.master_sheet_runs $$, '42501', null, 'anon is refused on master_sheet_runs');
select throws_ok($$ select count(*) from public.master_sheet_links $$, '42501', null, 'anon is refused on master_sheet_links');
select throws_ok($$ select public.master_sheet_set_link('unpair', 'RID-C', null, null) $$, '42501', null, 'anon cannot call the link RPC');
select throws_ok($$ select public.master_sheet_set_link('add_site', 'RID-C', 'd5000000-0000-4000-8000-000000000004', null) $$, '42501', null, 'anon cannot add a site through the link RPC');
select throws_ok($$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000ff', null, '[]'::jsonb) $$, '42501', null, 'anon cannot call the import RPC');
reset role;

-- ---- the editor (super admin, can_edit) has NO direct write path: only the RPCs write
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($$ insert into public.master_sheet_links (sheet_row_id, detachment_id, paired_by) values ('RID-X', 'd5000000-0000-4000-8000-000000000004', 'f5000000-0000-4000-8000-000000000001') $$, '42501', null, 'an editor cannot INSERT into master_sheet_links directly');
select throws_ok($$ delete from public.master_sheet_links where sheet_row_id = 'RID-C' $$, '42501', null, 'an editor cannot DELETE from master_sheet_links directly');
select throws_ok($$ insert into public.master_sheet_import_log (detachment_id, field) values ('d5000000-0000-4000-8000-000000000003', 'ojt_days') $$, '42501', null, 'an editor cannot INSERT into master_sheet_import_log (a forged history)');
select throws_ok($$ update public.master_sheet_import_previews set consumed_at = null $$, '42501', null, 'an editor cannot reset a preview to unused');
select throws_ok($$ insert into public.master_sheet_runs (trigger, triggered_by, outcome) values ('import', 'f5000000-0000-4000-8000-000000000001', 'ok') $$, '42501', null, 'an editor cannot forge a read run');
select throws_ok($$ insert into public.master_sheet_rows (run_id, row_number, is_live, name, data) values ('f5000000-0000-4000-8000-0000000000e1', 99, true, 'x', '{}'::jsonb) $$, '42501', null, 'an editor cannot add rows to a run');
reset role;

-- ---- master_sheet_set_link (the latest ok read is run e1: RID-C, RID-A, RID-D; RID-DUP twice; RID-OFF not live)
update public.master_sheet_runs set outcome = 'running' where id = 'f5000000-0000-4000-8000-0000000000e1'; -- rows only go into a running run
insert into public.master_sheet_rows (run_id, row_number, sheet_row_id, is_live, name, data) values
  ('f5000000-0000-4000-8000-0000000000e1', 20, 'RID-DUP', true, 'Dup one', public._pgtap_ms_data('Dup one', 20, 16)),
  ('f5000000-0000-4000-8000-0000000000e1', 21, 'RID-DUP', true, 'Dup two', public._pgtap_ms_data('Dup two', 21, 16)),
  ('f5000000-0000-4000-8000-0000000000e1', 22, 'RID-OFF', false, 'Off', public._pgtap_ms_data('Off', 22, 16, 'terminated'));
update public.master_sheet_runs set outcome = 'ok' where id = 'f5000000-0000-4000-8000-0000000000e1';
delete from public.master_sheet_links;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
select throws_ok($$ select public.master_sheet_set_link('pair', 'RID-C', 'd5000000-0000-4000-8000-000000000003', null) $$, '42501', null, 'a view-only admin (write restricted) cannot pair through the RPC');
select throws_ok($$ select public.master_sheet_set_link('unpair', 'RID-C', null, null) $$, '42501', null, 'a view-only admin cannot unpair through the RPC');
select throws_ok($$ select public.master_sheet_set_link('add_site', 'RID-C', 'd5000000-0000-4000-8000-000000000004', null) $$, '42501', null, 'a view-only admin cannot add a site through the RPC');
reset role;
-- #2802: an admin who can EDIT clients but not VIEW them (read restriction: can_edit = true, can_view = false) is refused by both RPCs; the
-- allow side (an editor with view pairs, unpairs, skips and applies an import) is covered by the lives_ok cases below
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select throws_ok($$ select public.master_sheet_set_link('pair', 'RID-C', 'd5000000-0000-4000-8000-000000000003', null) $$, '42501', null, 'an edit-without-view admin cannot pair through the RPC');
select throws_ok($$ select public.master_sheet_set_link('unpair', 'RID-C', null, null) $$, '42501', null, 'an edit-without-view admin cannot unpair through the RPC');
select throws_ok($$ select public.master_sheet_set_link('add_site', 'RID-C', 'd5000000-0000-4000-8000-000000000004', null) $$, '42501', null, 'an edit-without-view admin cannot add a site through the RPC');
select throws_ok($$ select public.master_sheet_set_link('skip', 'RID-C', null, 'blind skip') $$, '42501', null, 'an edit-without-view admin cannot skip a row through the RPC');
select throws_ok($$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000ff', null, '[]'::jsonb) $$, '42501', null, 'an edit-without-view admin cannot call the import RPC');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000011","role":"authenticated"}', true);
select throws_ok($$ select public.master_sheet_set_link('pair', 'RID-C', 'd5000000-0000-4000-8000-000000000003', null) $$, '42501', null, 'an ordinary signed-in user cannot call the link RPC');
select throws_ok($$ select public.master_sheet_set_link('add_site', 'RID-C', 'd5000000-0000-4000-8000-000000000004', null) $$, '42501', null, 'an ordinary signed-in user cannot add a site through the link RPC');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select lives_ok($$ select public.master_sheet_set_link('pair', 'RID-C', 'd5000000-0000-4000-8000-000000000003', null) $$, 'an editor pairs a live row to an operational detachment');
select is((select detachment_id from public.master_sheet_links where sheet_row_id = 'RID-C'), 'd5000000-0000-4000-8000-000000000003'::uuid, 'the link points at the chosen detachment');
select is((select paired_by from public.master_sheet_links where sheet_row_id = 'RID-C'), 'f5000000-0000-4000-8000-000000000001'::uuid, 'paired_by is the caller');
select throws_ok($$ select public.master_sheet_set_link('pair', 'RID-D', 'd5000000-0000-4000-8000-000000000003', null) $$, '23505', null, 'a second sheet row cannot take a detachment that is already paired');
select throws_ok($$ select public.master_sheet_set_link('pair', 'RID-D', 'd5000000-0000-4000-8000-000000000006', null) $$, 'P0001', 'master_sheet_pair_bad_target', 'a terminated detachment cannot be paired');
select throws_ok($$ select public.master_sheet_set_link('pair', 'RID-D', 'd5000000-0000-4000-8000-0000000000ee', null) $$, 'P0001', 'master_sheet_pair_bad_target', 'an unknown detachment cannot be paired');
select throws_ok($$ select public.master_sheet_set_link('pair', 'RID-D', 'd5000000-0000-4000-8000-000000000004', null, 'f5000000-0000-4000-8000-0000000000f9') $$, 'P0001', 'master_sheet_run_stale', 'a pair that decided on an older read (a stale expected run id) is refused');
select is((select count(*)::int from public.master_sheet_links where sheet_row_id = 'RID-D'), 0, 'the refused stale pair wrote no link');
select is((select count(*)::int from pg_proc where proname = 'master_sheet_set_link' and pronamespace = 'public'::regnamespace), 1, 'one master_sheet_set_link only (a leftover 4-argument overload would make every 4-argument call ambiguous)');
select lives_ok($$ select public.master_sheet_set_link('pair', 'RID-A', 'd5000000-0000-4000-8000-000000000002', null, 'f5000000-0000-4000-8000-0000000000e1') $$, 'with the matching expected run id, a combined "A / B" operational row pairs to a sub (the main-only rule is gone: one row covers several sites)');
select throws_ok($$ select public.master_sheet_set_link('pair', 'RID-A', 'd5000000-0000-4000-8000-000000000001', null) $$, 'P0001', 'master_sheet_link_exists', 'pair on a row that already has a site is refused (an old page or a lost bulk race never adds a second site by accident)');
select lives_ok($$ select public.master_sheet_set_link('add_site', 'RID-A', 'd5000000-0000-4000-8000-000000000001', null) $$, 'add_site adds the combined row''s other site');
select throws_ok($$ select public.master_sheet_set_link('pair', 'RID-NOPE', 'd5000000-0000-4000-8000-000000000004', null) $$, 'P0001', 'master_sheet_row_not_in_latest_read', 'a Row ID absent from the latest read cannot be paired');
select throws_ok($$ select public.master_sheet_set_link('pair', 'RID-DUP', 'd5000000-0000-4000-8000-000000000004', null) $$, 'P0001', 'master_sheet_row_not_in_latest_read', 'a duplicated Row ID cannot be paired (both occurrences are excluded)');
select throws_ok($$ select public.master_sheet_set_link('pair', 'RID-OFF', 'd5000000-0000-4000-8000-000000000004', null) $$, 'P0001', 'master_sheet_row_not_in_latest_read', 'a terminated (not live) row cannot be paired');
select throws_ok($$ select public.master_sheet_set_link('skip', 'RID-D', null, '  ') $$, 'P0001', 'master_sheet_link_bad_input', 'skipping needs a reason');
select throws_ok($$ select public.master_sheet_set_link('bogus', 'RID-D', null, 'x') $$, 'P0001', 'master_sheet_link_bad_input', 'an unknown action is refused');
select lives_ok($$ select public.master_sheet_set_link('skip', 'RID-D', null, 'no app detachment') $$, 'an editor marks a row "no app detachment"');
select is((select skip_reason from public.master_sheet_links where sheet_row_id = 'RID-D'), 'no app detachment', 'the skip reason is stored');
select throws_ok($$ select public.master_sheet_set_link('pair', 'RID-D', 'd5000000-0000-4000-8000-000000000004', null) $$, 'P0001', 'master_sheet_link_exists', 'a stale page cannot pair over a skipped row');
select throws_ok($$ select public.master_sheet_set_link('skip', 'RID-C', null, 'stale skip') $$, 'P0001', 'master_sheet_link_exists', 'a stale page cannot skip over a paired row');
select is((select skip_reason from public.master_sheet_links where sheet_row_id = 'RID-D'), 'no app detachment', 'the refused pair left the skip in place');
select throws_ok($$ select public.master_sheet_set_link('unpair', 'RID-D', null, 'another reason') $$, 'P0001', 'master_sheet_link_changed', 'an unpair from a page that showed another skip reason cannot delete the skip saved since');
select lives_ok($$ select public.master_sheet_set_link('unpair', 'RID-D', null, 'no app detachment') $$, 'unpairing the skipped row with the reason the page showed is the explicit way to change it');
select lives_ok($$ select public.master_sheet_set_link('pair', 'RID-D', 'd5000000-0000-4000-8000-000000000004', null) $$, 'after the unpair the row pairs to a detachment');
select is((select skip_reason from public.master_sheet_links where sheet_row_id = 'RID-D'), null, 'the skip reason is cleared by the pair');
select throws_ok($$ select public.master_sheet_set_link('unpair', 'RID-D', null, null) $$, 'P0001', 'master_sheet_link_changed', 'an unpair from a page that showed this row skipped cannot delete the pairing made since');
select throws_ok($$ select public.master_sheet_set_link('unpair', 'RID-D', 'd5000000-0000-4000-8000-000000000003', null) $$, 'P0001', 'master_sheet_link_changed', 'an unpair from a page that showed another detachment cannot delete the replacement pairing');
select is((select count(*)::int from public.master_sheet_links where sheet_row_id = 'RID-D'), 1, 'the refused unpairs left the link in place');
select lives_ok($$ select public.master_sheet_set_link('unpair', 'RID-D', 'd5000000-0000-4000-8000-000000000004', null) $$, 'an editor unpairs the target the page showed');
select is((select count(*)::int from public.master_sheet_links where sheet_row_id = 'RID-D'), 0, 'the link row is gone');
select throws_ok($$ select public.master_sheet_set_link('unpair', 'RID-D', 'd5000000-0000-4000-8000-000000000004', null) $$, 'P0001', 'master_sheet_link_missing', 'unpairing a row that is not linked says so');
reset role;
select is((select count(*)::int from public.audit_log where action = 'detachment.master_sheet.pair' and metadata ->> 'op' = 'unpair'), 2, 'only the two successful unpairs left a trail (refused callers and a missing link write none)');
select ok(exists (select 1 from public.audit_log where action = 'detachment.master_sheet.pair' and metadata ->> 'op' = 'unpair' and actor_id = 'f5000000-0000-4000-8000-000000000001'
                    and metadata ->> 'sheetRowId' = 'RID-D' and metadata ->> 'previousDetachmentId' = 'd5000000-0000-4000-8000-000000000004'), 'the unpair trail names who, the sheet row and the target it had');

-- ---- several sites on one sheet row (owner decision D1): RID-A now holds the sub d2 and the main d1; RID-C holds d3; RID-D holds nothing
select is((select count(*)::int from public.master_sheet_links where sheet_row_id = 'RID-A'), 2, 'a second site on a paired row gives two links of ONE sheet row');
select is((select count(distinct id)::int from public.master_sheet_links), (select count(*)::int from public.master_sheet_links), 'every link row carries its own id');
select ok(exists (select 1 from public.audit_log where metadata ->> 'op' = 'add_site' and metadata ->> 'sheetRowId' = 'RID-A' and metadata ->> 'detachmentId' = 'd5000000-0000-4000-8000-000000000001' and (metadata ->> 'siteCount')::int = 2), 'add_site leaves a trail naming the site and how many sites the row has now');
select throws_ok($$ insert into public.master_sheet_links (sheet_row_id, detachment_id, skip_reason) values ('RID-SK2', null, 'one'), ('RID-SK2', null, 'two') $$, '23505', null, 'the database holds at most one skip per sheet row');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($$ select public.master_sheet_set_link('add_site', 'RID-C', 'd5000000-0000-4000-8000-000000000001', null) $$, '23505', null, 'a site already linked to another sheet row cannot be added (23505)');
select throws_ok($$ select public.master_sheet_set_link('add_site', 'RID-A', 'd5000000-0000-4000-8000-000000000001', null) $$, 'P0001', 'master_sheet_link_exists', 'adding a site the row already has is refused');
select throws_ok($$ select public.master_sheet_set_link('add_site', 'RID-D', 'd5000000-0000-4000-8000-000000000004', null) $$, 'P0001', 'master_sheet_link_missing', 'add_site on a row with no site is refused (pair is the way in)');
select throws_ok($$ select public.master_sheet_set_link('add_site', 'RID-A', 'd5000000-0000-4000-8000-000000000006', null) $$, 'P0001', 'master_sheet_pair_bad_target', 'a terminated site cannot be added');
select throws_ok($$ select public.master_sheet_set_link('add_site', 'RID-A', null, null) $$, 'P0001', 'master_sheet_link_bad_input', 'add_site needs a detachment');
select throws_ok($$ select public.master_sheet_set_link('skip', 'RID-A', null, 'both sites are wrong') $$, 'P0001', 'master_sheet_link_exists', 'skip on a row that has sites is refused');
select lives_ok($$ select public.master_sheet_set_link('skip', 'RID-D', null, 'no app detachment') $$, 'a row with no site can be skipped');
select throws_ok($$ select public.master_sheet_set_link('add_site', 'RID-D', 'd5000000-0000-4000-8000-000000000004', null) $$, 'P0001', 'master_sheet_link_exists', 'add_site on a skipped row is refused');
select throws_ok($$ select public.master_sheet_set_link('skip', 'RID-D', null, 'a second skip') $$, 'P0001', 'master_sheet_link_exists', 'a second skip on a skipped row is refused');
select lives_ok($$ select public.master_sheet_set_link('unpair', 'RID-D', null, 'no app detachment') $$, 'the skip is removed again');
select lives_ok($$ select public.master_sheet_set_link('unpair', 'RID-A', 'd5000000-0000-4000-8000-000000000002', null) $$, 'removing one site of a two-site row');
select is((select string_agg(detachment_id::text, ',') from public.master_sheet_links where sheet_row_id = 'RID-A'), 'd5000000-0000-4000-8000-000000000001', 'the other site stays linked');
select throws_ok($$ select public.master_sheet_set_link('unpair', 'RID-A', 'd5000000-0000-4000-8000-000000000002', null) $$, 'P0001', 'master_sheet_link_changed', 'removing a site the row no longer has says the pairing changed');
select is((select count(*)::int from public.master_sheet_links where sheet_row_id = 'RID-A'), 1, 'and takes nothing else away');
select lives_ok($$ select public.master_sheet_set_link('pair', 'RID-D', 'd5000000-0000-4000-8000-000000000004', null) $$, 'two old pages pair one row: the first pair succeeds');
select throws_ok($$ select public.master_sheet_set_link('pair', 'RID-D', 'd5000000-0000-4000-8000-000000000005', null) $$, 'P0001', 'master_sheet_link_exists', 'the second old page pair for the same row is refused (never a second site by accident)');
select is((select count(*)::int from public.master_sheet_links where detachment_id = 'd5000000-0000-4000-8000-000000000005'), 0, 'and the second page''s site was not linked');
select lives_ok($$ select public.master_sheet_set_link('unpair', 'RID-D', 'd5000000-0000-4000-8000-000000000004', null) $$, 'cleanup: the row is unpaired');
reset role;

-- ---- import fixtures (superuser): links, the preview's read PR, the fresh read FOK, previews
delete from public.master_sheet_links;
insert into public.master_sheet_links (sheet_row_id, detachment_id, paired_by) values
  ('RID-C', 'd5000000-0000-4000-8000-000000000003', 'f5000000-0000-4000-8000-000000000001'), ('RID-A', 'd5000000-0000-4000-8000-000000000001', 'f5000000-0000-4000-8000-000000000001'), ('RID-D', 'd5000000-0000-4000-8000-000000000004', 'f5000000-0000-4000-8000-000000000001'),
  ('RID-A', 'd5000000-0000-4000-8000-000000000002', 'f5000000-0000-4000-8000-000000000001');
select public._pgtap_ms_run('f5000000-0000-4000-8000-0000000000a0', 'read', 'import', 'f5000000-0000-4000-8000-000000000001', 'ok', now() - interval '10 minutes');
select public._pgtap_ms_run('f5000000-0000-4000-8000-0000000000a1', 'read', 'import', 'f5000000-0000-4000-8000-000000000001', 'ok', now());
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000c1', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'batch_id', 'null'::jsonb, '"b5000000-0000-4000-8000-000000000001"'::jsonb),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'height_req', 'null'::jsonb, '"5''6"'::jsonb),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'lady_guard_required', 'false'::jsonb, 'true'::jsonb, 'lg'),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'lg_height_req', 'null'::jsonb, '"5''3"'::jsonb, 'lg'),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'education_req', '"HS"'::jsonb, '"HS, 3rd Yr"'::jsonb),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'ppe_exposed', 'null'::jsonb, 'false'::jsonb),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'ojt_allowance', 'null'::jsonb, 'true'::jsonb),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'ojt_days', 'null'::jsonb, '0'::jsonb),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'min_years_experience', 'null'::jsonb, '0'::jsonb),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'reliever_ratio', '"5:1"'::jsonb, '"4:1"'::jsonb),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'uniform_type', 'null'::jsonb, '"Type A"'::jsonb),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'additional_req', 'null'::jsonb, '"Client"'::jsonb),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'final_interview_by', 'null'::jsonb, '"Supervisor"'::jsonb),
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000001', 'ojt_days', 'null'::jsonb, '10'::jsonb)));
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000c3', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000004', 'lady_guard_required', 'false'::jsonb, 'true'::jsonb, 'lg'),
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000004', 'lg_height_req', 'null'::jsonb, '"5''4"'::jsonb, 'lg')));
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000c4', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000004', 'lg_height_req', '"5''4"'::jsonb, '"5''2"'::jsonb, 'lg')));
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000c5', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'height_req', '"5''6"'::jsonb, '"5''7"'::jsonb),
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000004', 'min_years_experience', '9'::jsonb, '1'::jsonb)));
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000c6', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'additional_req', '"Client"'::jsonb, '"Property Manager"'::jsonb)));
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000c7', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000004', 'ojt_days', 'null'::jsonb, '5'::jsonb)));
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000c8', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'height_req', '"5''6"'::jsonb, '"5''8"'::jsonb),
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000001', 'ojt_days', '10'::jsonb, '11'::jsonb)));
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000c9', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'ojt_days', '0'::jsonb, '99'::jsonb),
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000001', 'batch_id', 'null'::jsonb, '"b5000000-0000-4000-8000-000000000002"'::jsonb),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'min_years_experience', '0'::jsonb, 'null'::jsonb),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'ppe_exposed', 'false'::jsonb, '"yes"'::jsonb),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'reliever_ratio', '"4:1"'::jsonb, '"7:1"'::jsonb),
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'final_interview_by', '"Supervisor"'::jsonb, '"  "'::jsonb)));
insert into public.master_sheet_import_previews (id, run_id, created_by, items, expires_at) values ('f5000000-0000-4000-8000-0000000000ca', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'height_req', '"5''6"'::jsonb, '"5''9"'::jsonb)), now() - interval '1 minute');
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000cb', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000012', jsonb_build_array(
  public._pgtap_ms_item('RID-C', 'd5000000-0000-4000-8000-000000000003', 'height_req', '"5''6"'::jsonb, '"5''9"'::jsonb)));
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000cc', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000001', 'ojt_days', '10'::jsonb, '20'::jsonb)));
-- the combined row RID-A covers two sites (d1 main, d2 sub): previews that name one or both
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000d3', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000001', 'final_interview_by', 'null'::jsonb, '"Alpha"'::jsonb),
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000002', 'final_interview_by', 'null'::jsonb, '"Beta"'::jsonb)));
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000d4', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000001', 'additional_req', 'null'::jsonb, '"X1"'::jsonb),
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000002', 'additional_req', 'null'::jsonb, '"X2"'::jsonb)));
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000d5', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000001', 'ojt_allowance', 'null'::jsonb, 'true'::jsonb)));
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000d6', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000001', 'ppe_exposed', 'null'::jsonb, 'true'::jsonb)));
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000d7', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000001', 'additional_req', 'null'::jsonb, '"X1"'::jsonb),
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000002', 'ppe_exposed', 'null'::jsonb, 'false'::jsonb)));
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000d8', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000001', 'lady_guard_required', 'false'::jsonb, 'true'::jsonb, 'lg'),
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000001', 'lg_height_req', 'null'::jsonb, '"5''3"'::jsonb, 'lg'),
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000002', 'lady_guard_required', 'false'::jsonb, 'true'::jsonb, 'lg'),
  public._pgtap_ms_item('RID-A', 'd5000000-0000-4000-8000-000000000002', 'lg_height_req', 'null'::jsonb, '"5''3"'::jsonb, 'lg')));

-- ---- the import as the real authenticated editor (super admin): the DEFINER function writes what the session cannot
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select lives_ok($q$ insert into public._pgtap_ms_result (k, r) select 'p1', public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c1', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["batch_id","height_req","lady_guard_required","lg_height_req","education_req","ppe_exposed","ojt_allowance","ojt_days","min_years_experience","reliever_ratio","uniform_type","additional_req","final_interview_by"]},{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, 'an editor applies a full preview (uuid, text, boolean, numeric, integer fields, a lady-guard group)');
select is((select r ->> 'fields' from public._pgtap_ms_result where k = 'p1'), '14', 'the payload counts the 14 applied fields');
select is((select r ->> 'detachments' from public._pgtap_ms_result where k = 'p1'), '2', 'the payload counts the 2 changed detachments');
select is((select batch_id from public.detachments where id = 'd5000000-0000-4000-8000-000000000003'), 'b5000000-0000-4000-8000-000000000001'::uuid, 'batch_id was applied');
select is((select height_req from public.detachments where id = 'd5000000-0000-4000-8000-000000000003'), '5''6', 'height_req was applied');
select ok((select lady_guard_required from public.detachments where id = 'd5000000-0000-4000-8000-000000000003') and (select lg_height_req from public.detachments where id = 'd5000000-0000-4000-8000-000000000003') = '5''3', 'the lady-guard group was applied together');
select is((select education_req from public.detachments where id = 'd5000000-0000-4000-8000-000000000003'), 'HS, 3rd Yr', 'education_req was applied');
select is((select ppe_exposed from public.detachments where id = 'd5000000-0000-4000-8000-000000000003'), false, 'an explicit false is applied, not treated as blank');
select is((select ojt_days from public.detachments where id = 'd5000000-0000-4000-8000-000000000003'), 0, 'an explicit 0 is applied, not treated as blank');
select is((select min_years_experience from public.detachments where id = 'd5000000-0000-4000-8000-000000000003'), 0::numeric, 'min_years_experience 0 is applied');
select is((select reliever_ratio from public.detachments where id = 'd5000000-0000-4000-8000-000000000003') || (select uniform_type from public.detachments where id = 'd5000000-0000-4000-8000-000000000003') || (select additional_req from public.detachments where id = 'd5000000-0000-4000-8000-000000000003') || (select final_interview_by from public.detachments where id = 'd5000000-0000-4000-8000-000000000003'), '4:1Type AClientSupervisor', 'the text fields were applied');
select is((select ojt_days from public.detachments where id = 'd5000000-0000-4000-8000-000000000001'), 10, 'the second detachment was applied in the same call');
select is((select count(*)::int from public.master_sheet_import_log where preview_id = 'f5000000-0000-4000-8000-0000000000c1'), 14, 'one log row per applied field');
select is((select new_value from public.master_sheet_import_log where preview_id = 'f5000000-0000-4000-8000-0000000000c1' and field = 'ppe_exposed'), 'false'::jsonb, 'the log keeps the typed new value (false)');
select is((select old_value from public.master_sheet_import_log where preview_id = 'f5000000-0000-4000-8000-0000000000c1' and field = 'height_req'), 'null'::jsonb, 'the log keeps the old value (null) for a restore');
select is((select applied_by from public.master_sheet_import_log where preview_id = 'f5000000-0000-4000-8000-0000000000c1' limit 1), 'f5000000-0000-4000-8000-000000000001'::uuid, 'the log records who applied');
select ok((select consumed_at is not null and consumed_run_id = 'f5000000-0000-4000-8000-0000000000a1' from public.master_sheet_import_previews where id = 'f5000000-0000-4000-8000-0000000000c1'), 'the preview is marked used and names the fresh read');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c1', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_used', 'a second apply of a used preview is refused');
select is((select count(*)::int from public.master_sheet_import_previews where id = 'f5000000-0000-4000-8000-0000000000c1'), 1, 'the creator sees their own preview');
select is((select count(*)::int from public.master_sheet_import_previews where id = 'f5000000-0000-4000-8000-0000000000cb'), 0, 'another admin''s preview is invisible');

-- one combined row, several sites (D3): picks name the site
select lives_ok($q$ insert into public._pgtap_ms_result (k, r) select 'p2', public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000d3', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-A","detachment_id":"d5000000-0000-4000-8000-000000000001","fields":["final_interview_by"]},{"sheet_row_id":"RID-A","detachment_id":"d5000000-0000-4000-8000-000000000002","fields":["final_interview_by"]}]'::jsonb) $q$, 'an editor applies picks for BOTH sites of one combined row in one call');
select is((select final_interview_by from public.detachments where id = 'd5000000-0000-4000-8000-000000000001') || (select final_interview_by from public.detachments where id = 'd5000000-0000-4000-8000-000000000002'), 'AlphaBeta', 'each site got its own value');
select is((select r ->> 'detachments' from public._pgtap_ms_result where k = 'p2'), '2', 'the payload counts both sites');
select is((select count(distinct detachment_id)::int from public.master_sheet_import_log where preview_id = 'f5000000-0000-4000-8000-0000000000d3'), 2, 'each site has its own import log row');
-- a site unpaired since the preview makes the whole apply stale, the other site untouched
reset role;
delete from public.master_sheet_links where sheet_row_id = 'RID-A' and detachment_id = 'd5000000-0000-4000-8000-000000000002';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000d4', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-A","detachment_id":"d5000000-0000-4000-8000-000000000001","fields":["additional_req"]},{"sheet_row_id":"RID-A","detachment_id":"d5000000-0000-4000-8000-000000000002","fields":["additional_req"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a pick for a site unpaired since the preview is stale');
select is((select additional_req from public.detachments where id = 'd5000000-0000-4000-8000-000000000001'), null, 'the site that is still linked was not written either (all or nothing)');
select ok((select consumed_at is null from public.master_sheet_import_previews where id = 'f5000000-0000-4000-8000-0000000000d4'), 'and the preview stays unused');
reset role;
insert into public.master_sheet_links (sheet_row_id, detachment_id, paired_by) values ('RID-A', 'd5000000-0000-4000-8000-000000000002', 'f5000000-0000-4000-8000-000000000001');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
-- legacy picks (no detachment_id key): only when the preview names ONE site for the row
select lives_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000d5', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-A","fields":["ojt_allowance"]}]'::jsonb) $q$, 'a legacy pick on a one-site preview applies, also after a second site was linked since the preview');
select is((select ojt_allowance from public.detachments where id = 'd5000000-0000-4000-8000-000000000001'), true, 'and wrote that one site');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000d7', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-A","fields":["additional_req"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_picks', 'a legacy pick where the preview names two sites is refused, even when only one of them holds that field');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000d7', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-A","detachment_id":null,"fields":["additional_req"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_picks', 'an explicit null detachment_id is refused');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000d7', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-A","detachment_id":"not-a-uuid","fields":["additional_req"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_picks', 'a detachment_id that is not a uuid is refused');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000d6', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-A","fields":["ppe_exposed"]},{"sheet_row_id":"RID-A","detachment_id":"d5000000-0000-4000-8000-000000000001","fields":["ppe_exposed"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_picks', 'a legacy pick and an explicit pick of the same item cannot select it twice');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000d6', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-A","detachment_id":"d5000000-0000-4000-8000-000000000002","fields":["ppe_exposed"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_picks', 'a pick for a site the preview did not name is refused');
select is((select ppe_exposed from public.detachments where id = 'd5000000-0000-4000-8000-000000000001'), null, 'the refused picks changed nothing');
-- the lady-guard group is one unit per site
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000d8', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-A","detachment_id":"d5000000-0000-4000-8000-000000000001","fields":["lady_guard_required"]},{"sheet_row_id":"RID-A","detachment_id":"d5000000-0000-4000-8000-000000000002","fields":["lg_height_req"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_partial_group', 'picking one site''s flag and the other site''s height is refused');
select is((select count(*)::int from public.detachments where id in ('d5000000-0000-4000-8000-000000000001', 'd5000000-0000-4000-8000-000000000002') and (lady_guard_required or lg_height_req is not null)), 0, 'and both sites stay unchanged');

-- lady-guard group: all or none
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c3', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["lady_guard_required"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_partial_group', 'picking one member of the lady-guard group alone is refused');
select is((select lady_guard_required from public.detachments where id = 'd5000000-0000-4000-8000-000000000004'), false, 'a refused partial group changed nothing');
select ok((select consumed_at is null from public.master_sheet_import_previews where id = 'f5000000-0000-4000-8000-0000000000c3'), 'a refused apply leaves the preview unused');
select lives_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c3', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["lady_guard_required","lg_height_req"]}]'::jsonb) $q$, 'the whole lady-guard group applies');
select ok((select lady_guard_required from public.detachments where id = 'd5000000-0000-4000-8000-000000000004') and (select lg_height_req from public.detachments where id = 'd5000000-0000-4000-8000-000000000004') = '5''4', 'both lady-guard columns changed');
select lives_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c4', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["lg_height_req"]}]'::jsonb) $q$, 'a lone lg-height item applies when the flag was not offered');
select is((select lg_height_req from public.detachments where id = 'd5000000-0000-4000-8000-000000000004'), '5''2', 'the lone lg height changed');
-- a lone lg height was only offered because the flag was true: another editor switching the flag off after the preview makes it stale
reset role;
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000ce', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000004', 'lg_height_req', '"5''2"'::jsonb, '"5''1"'::jsonb, 'lg')));
update public.detachments set lady_guard_required = false where id = 'd5000000-0000-4000-8000-000000000004';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000ce', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["lg_height_req"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a lone lg height is refused when the lady-guard flag was switched off after the preview');
select is((select lg_height_req from public.detachments where id = 'd5000000-0000-4000-8000-000000000004'), '5''2', 'and the height was not written');
reset role;
update public.detachments set lady_guard_required = true where id = 'd5000000-0000-4000-8000-000000000004';
-- the sheet's uniform is an old spelling (fixture data): the preview carries the resolved label, which is stored and logged
insert into public.option_list_values (id, list_key, label) values ('0b000000-0000-4000-8000-000000000001', 'uniform_type', 'pgTAP Canon');
insert into public.option_list_aliases (list_key, alias_norm, option_id) values ('uniform_type', 'pgtap alias', '0b000000-0000-4000-8000-000000000001');
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000cf', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000004', 'uniform_type', 'null'::jsonb, '"pgTAP Canon"'::jsonb)));
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select lives_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cf', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["uniform_type"]}]'::jsonb) $q$, 'a uniform the sheet gives as an old spelling applies as its resolved label');
select is((select uniform_type from public.detachments where id = 'd5000000-0000-4000-8000-000000000004'), 'pgTAP Canon', 'the option list stored the canonical label');
select is((select new_value from public.master_sheet_import_log where preview_id = 'f5000000-0000-4000-8000-0000000000cf'), '"pgTAP Canon"'::jsonb, 'the import log records the label the row now holds');

-- a lone flag pick was offered because the saved height already equalled the sheet: a height changed since makes it stale, an unchanged one applies
reset role;
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000d1', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000004', 'lady_guard_required', 'false'::jsonb, 'true'::jsonb, 'lg') || jsonb_build_object('lg_height_app', '5''2'::text)));
update public.detachments set lady_guard_required = false, lg_height_req = '5''9' where id = 'd5000000-0000-4000-8000-000000000004';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000d1', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["lady_guard_required"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a lone flag is refused when the saved lady-guard height changed after the preview');
select is((select lady_guard_required from public.detachments where id = 'd5000000-0000-4000-8000-000000000004'), false, 'and the requirement was not switched on at the other height');
reset role;
update public.detachments set lg_height_req = '5''2' where id = 'd5000000-0000-4000-8000-000000000004';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select lives_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000d1', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["lady_guard_required"]}]'::jsonb) $q$, 'the lone flag applies while the saved height is still the one the preview saw');

-- a NULL flag (follows the client): the preview's old is null, and the pair applies and is logged like any other value
reset role;
update public.detachments set lady_guard_required = null, lg_height_req = null where id = 'd5000000-0000-4000-8000-000000000004';
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000009e1', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000004', 'lady_guard_required', 'null'::jsonb, 'true'::jsonb, 'lg'),
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000004', 'lg_height_req', 'null'::jsonb, '"5''2"'::jsonb, 'lg')));
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select lives_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000009e1', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["lady_guard_required","lg_height_req"]}]'::jsonb) $q$, 'an import over a NULL lady-guard flag applies');
select is((select lady_guard_required from public.detachments where id = 'd5000000-0000-4000-8000-000000000004'), true, 'and the flag is now stored');
select is((select old_value from public.master_sheet_import_log where preview_id = 'f5000000-0000-4000-8000-0000000009e1' and field = 'lady_guard_required'), 'null'::jsonb, 'and the log keeps the NULL it replaced');

-- the preview also pins the client and its requirements version: a move, a new default or a changed one makes it stale
reset role;
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000009f1', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000004', 'ojt_days', 'null'::jsonb, '5'::jsonb) || jsonb_build_object('client_id', 'c5000000-0000-4000-8000-000000000001', 'client_version', 0)));
insert into public.clients (id, name) values ('c5000000-0000-4000-8000-000000000002', 'pgTAP MS other client');
update public.detachments set client_id = 'c5000000-0000-4000-8000-000000000002' where id = 'd5000000-0000-4000-8000-000000000004';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000009f1', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a site moved to another client after the preview is stale');
reset role;
update public.detachments set client_id = 'c5000000-0000-4000-8000-000000000001' where id = 'd5000000-0000-4000-8000-000000000004';
insert into public.client_requirements (client_id, ojt_days) values ('c5000000-0000-4000-8000-000000000001', 3);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000009f1', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a client default created after the preview is stale');
reset role;
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000009f2', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000004', 'ojt_days', 'null'::jsonb, '5'::jsonb) || jsonb_build_object('client_id', 'c5000000-0000-4000-8000-000000000001', 'client_version', 1)));
update public.client_requirements set ojt_days = 4 where client_id = 'c5000000-0000-4000-8000-000000000001';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000009f2', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a client default changed after the preview is stale');
reset role;
select is((select ojt_days from public.detachments where id = 'd5000000-0000-4000-8000-000000000004'), null, 'and none of the three wrote anything');
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000009f4', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000004', 'ojt_days', 'null'::jsonb, '5'::jsonb)));
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000009f4', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a preview saved without the client keys is stale once the client has a default');
reset role;
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000009f3', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000004', 'ojt_days', 'null'::jsonb, '5'::jsonb) || jsonb_build_object('client_id', 'c5000000-0000-4000-8000-000000000001', 'client_version', 2)));
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select lives_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000009f3', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["ojt_days"]}]'::jsonb) $q$, 'the import applies while the client and the version are still the ones the preview saw');
reset role;
select is((select ojt_days from public.detachments where id = 'd5000000-0000-4000-8000-000000000004'), 5, 'and writes the value');
update public.detachments set ojt_days = null where id = 'd5000000-0000-4000-8000-000000000004';
delete from public.client_requirements where client_id = 'c5000000-0000-4000-8000-000000000001';
delete from public.clients where id = 'c5000000-0000-4000-8000-000000000002';

-- the preview stored the alias-resolved uniform label; an option-list merge undone since means the sheet's own label resolves elsewhere
reset role;
update public.detachments set uniform_type = null where id = 'd5000000-0000-4000-8000-000000000004';
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000d2', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000004', 'uniform_type', 'null'::jsonb, '"pgTAP Canon"'::jsonb)));
delete from public.option_list_aliases where list_key = 'uniform_type' and alias_norm = 'pgtap alias';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000d2', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["uniform_type"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a uniform whose alias was undone after the preview is stale (the sheet label no longer resolves to the previewed one)');
select is((select uniform_type from public.detachments where id = 'd5000000-0000-4000-8000-000000000004'), null, 'and the resolved label was not written');
reset role;
insert into public.option_list_aliases (list_key, alias_norm, option_id) values ('uniform_type', 'pgtap alias', '0b000000-0000-4000-8000-000000000001');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select lives_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000d2', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["uniform_type"]}]'::jsonb) $q$, 'the same uniform applies while the alias still resolves to the previewed label');

-- all or nothing, stale values
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c5', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["height_req"]},{"sheet_row_id":"RID-D","fields":["min_years_experience"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a second row whose old value no longer holds makes the whole import stale');
select is((select height_req from public.detachments where id = 'd5000000-0000-4000-8000-000000000003'), '5''6', 'the first row was not changed either (all or nothing)');
reset role;
update public.detachments set additional_req = 'Other' where id = 'd5000000-0000-4000-8000-000000000003';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c6', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["additional_req"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'an app-only edit between preview and apply makes it stale');
select is((select additional_req from public.detachments where id = 'd5000000-0000-4000-8000-000000000003'), 'Other', 'the app-side edit is not overwritten');
reset role;
update public.master_sheet_links set detachment_id = 'd5000000-0000-4000-8000-000000000005' where sheet_row_id = 'RID-D';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c7', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a row re-paired between preview and apply is stale (never written to the old target)');
reset role;
delete from public.master_sheet_links where sheet_row_id = 'RID-D';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c7', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a row unpaired between preview and apply is stale');
select is((select ojt_days from public.detachments where id = 'd5000000-0000-4000-8000-000000000004'), null, 'nothing was written to the old target');
reset role;
-- a link that survives its detachment's termination (the pairing RPC refuses a terminated target, so the link is made directly)
insert into public.master_sheet_links (sheet_row_id, detachment_id, paired_by) values ('RID-D', 'd5000000-0000-4000-8000-000000000006', 'f5000000-0000-4000-8000-000000000001');
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000cd', 'f5000000-0000-4000-8000-0000000000a0', 'f5000000-0000-4000-8000-000000000001', jsonb_build_array(
  public._pgtap_ms_item('RID-D', 'd5000000-0000-4000-8000-000000000006', 'ojt_days', 'null'::jsonb, '5'::jsonb)));
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cd', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-D","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a detachment terminated after it was paired is not written (stale)');
reset role;
select is((select ojt_days from public.detachments where id = 'd5000000-0000-4000-8000-000000000006'), null, 'nothing was written to the terminated detachment');
delete from public.master_sheet_links where sheet_row_id = 'RID-D';
insert into public.master_sheet_links (sheet_row_id, detachment_id, paired_by) values ('RID-D', 'd5000000-0000-4000-8000-000000000004', 'f5000000-0000-4000-8000-000000000001');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- malformed picks
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c8', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["height_req"]},{"sheet_row_id":"RID-A","fields":["name"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_field', 'a field outside the allowlist is refused');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c8', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["height_req"]},{"sheet_row_id":"RID-A","fields":["height_req"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_picks', 'a field the preview did not offer is refused');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c8', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["height_req","height_req"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_picks', 'a duplicated field pick is refused');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c8', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["height_req"]},{"sheet_row_id":"RID-C","fields":["height_req"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_picks', 'a duplicated row pick is refused');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c8', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["height_req"]},{"sheet_row_id":"RID-A"}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_picks', 'a pick with no fields key next to a valid pick is refused (not silently skipped)');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c8', 'f5000000-0000-4000-8000-0000000000a1', '[]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_picks', 'an empty pick list is refused');
select is((select height_req from public.detachments where id = 'd5000000-0000-4000-8000-000000000003'), '5''6', 'a malformed later pick changed nothing');
select ok((select consumed_at is null from public.master_sheet_import_previews where id = 'f5000000-0000-4000-8000-0000000000c8'), 'and left the preview unused');

-- typed values
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c9', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_value', 'OJT days 99 is refused');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c9', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-A","fields":["batch_id"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_value', 'an inactive payroll batch is refused');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c9', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["min_years_experience"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_value', 'a null new value is refused');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c9', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["ppe_exposed"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_value', 'a string for a boolean is refused');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c9', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["reliever_ratio"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_value', 'a reliever ratio outside 4:1/5:1/6:1 is refused');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000c9', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["final_interview_by"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_bad_value', 'a blank text is refused');

-- preview ownership and expiry
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000ca', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["height_req"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_used', 'an expired preview is refused');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cb', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["height_req"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_used', 'a preview made by another admin is refused');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000fe', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-C","fields":["height_req"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_used', 'an unknown preview is refused');

-- Each refused read is created and tried while it is the NEWEST successful one, so only its own defect can refuse it (a1 stays newest until here);
-- the supersede case comes last.
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cc', null, '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'no fresh read at all is stale');
reset role;
select public._pgtap_ms_run('f5000000-0000-4000-8000-0000000000b1', 'read', 'import', 'f5000000-0000-4000-8000-000000000001', 'ok', now() - interval '1 hour');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cc', 'f5000000-0000-4000-8000-0000000000b1', '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a read older than the preview is stale');
reset role;
select public._pgtap_ms_run('f5000000-0000-4000-8000-0000000000b2', 'read', 'import', 'f5000000-0000-4000-8000-000000000012', 'ok', now());
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cc', 'f5000000-0000-4000-8000-0000000000b2', '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'another user''s read is stale');
reset role;
select public._pgtap_ms_run('f5000000-0000-4000-8000-0000000000b3', 'read', 'manual', 'f5000000-0000-4000-8000-000000000001', 'ok', now());
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cc', 'f5000000-0000-4000-8000-0000000000b3', '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a manual read (not an import read) is stale');
reset role;
select public._pgtap_ms_run('f5000000-0000-4000-8000-0000000000b4', 'read', 'import', 'f5000000-0000-4000-8000-000000000001', 'failed', now());
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cc', 'f5000000-0000-4000-8000-0000000000b4', '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a failed read is stale');
reset role;
select public._pgtap_ms_run('f5000000-0000-4000-8000-0000000000b5', 'read', 'import', 'f5000000-0000-4000-8000-000000000001', 'ok', now(), 17);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cc', 'f5000000-0000-4000-8000-0000000000b5', '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a row whose batch changed in the sheet is stale');
reset role;
select public._pgtap_ms_run('f5000000-0000-4000-8000-0000000000b6', 'read', 'import', 'f5000000-0000-4000-8000-000000000001', 'ok', now());
update public.master_sheet_runs set finished_at = now() - interval '6 minutes' where id = 'f5000000-0000-4000-8000-0000000000b6';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cc', 'f5000000-0000-4000-8000-0000000000b6', '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a read finished more than 5 minutes ago is stale');
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cc', 'f5000000-0000-4000-8000-0000000000b9', '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'an unknown read id is stale');
select is((select ojt_days from public.detachments where id = 'd5000000-0000-4000-8000-000000000001'), 10, 'no stale call changed anything');
reset role;
select public._pgtap_ms_run('f5000000-0000-4000-8000-0000000000b7', 'read', 'import', 'f5000000-0000-4000-8000-000000000001', 'ok', now(), 16, 5);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cc', 'f5000000-0000-4000-8000-0000000000a1', '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_stale', 'a read that a newer successful read has superseded is stale');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cc', 'f5000000-0000-4000-8000-0000000000b7', '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, '42501', null, 'a view-only admin cannot call the import RPC');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000006","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cc', 'f5000000-0000-4000-8000-0000000000b7', '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, '42501', null, 'a section-denied admin cannot call the import RPC');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000011","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cc', 'f5000000-0000-4000-8000-0000000000b7', '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, '42501', null, 'an ordinary signed-in user cannot call the import RPC');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000012","role":"authenticated"}', true);
select throws_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cc', 'f5000000-0000-4000-8000-0000000000b7', '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, 'P0001', 'master_sheet_import_used', 'another editor cannot use a preview they did not create');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select lives_ok($q$ select public.apply_master_sheet_import('f5000000-0000-4000-8000-0000000000cc', 'f5000000-0000-4000-8000-0000000000b7', '[{"sheet_row_id":"RID-A","fields":["ojt_days"]}]'::jsonb) $q$, 'a row that only moved down five lines in the sheet is still the same row (import projection)');
select is((select ojt_days from public.detachments where id = 'd5000000-0000-4000-8000-000000000001'), 20, 'and its value was applied');
reset role;

-- ---- PR 3: the differences table, the check claim / publish RPCs and the prune (migration 20270104100000)
-- structure and privileges: nothing but the publish RPC writes differences (a direct write would skip its atomicity and newest-wins check)
select is((select count(*)::int from pg_class where oid = 'public.master_sheet_differences'::regclass and relrowsecurity), 1, 'RLS is enabled on master_sheet_differences');
select ok(not has_table_privilege('anon', 'public.master_sheet_differences', 'SELECT'), 'anon cannot read master_sheet_differences');
select ok(has_table_privilege('authenticated', 'public.master_sheet_differences', 'SELECT') and not has_table_privilege('authenticated', 'public.master_sheet_differences', 'INSERT, UPDATE, DELETE'), 'sessions hold SELECT only on master_sheet_differences');
select ok(has_table_privilege('service_role', 'public.master_sheet_differences', 'SELECT') and not has_table_privilege('service_role', 'public.master_sheet_differences', 'INSERT, UPDATE, DELETE'), 'the service role reads master_sheet_differences but cannot write it (publish RPC only)');
select ok(not has_function_privilege('authenticated', 'public.claim_master_sheet_check(text, uuid)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.publish_master_sheet_check(uuid, jsonb)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.prune_master_sheet_runs(integer)', 'EXECUTE'), 'no signed-in session can run the check RPCs');
select ok(not has_function_privilege('anon', 'public.claim_master_sheet_check(text, uuid)', 'EXECUTE') and not has_function_privilege('anon', 'public.publish_master_sheet_check(uuid, jsonb)', 'EXECUTE') and not has_function_privilege('anon', 'public.prune_master_sheet_runs(integer)', 'EXECUTE'), 'anon cannot run the check RPCs');
select ok(has_function_privilege('service_role', 'public.claim_master_sheet_check(text, uuid)', 'EXECUTE') and has_function_privilege('service_role', 'public.publish_master_sheet_check(uuid, jsonb)', 'EXECUTE') and has_function_privilege('service_role', 'public.prune_master_sheet_runs(integer)', 'EXECUTE'), 'the service role runs the check RPCs');

-- the error kind is a fixed set: a typo'd kind would put an unknown word on the Tools page
select throws_ok($$ insert into public.master_sheet_runs (trigger, outcome, error_kind) values ('manual', 'failed', 'bogus-kind') $$, '23514', null, 'an error kind outside the fixed set is refused');

-- claim: whole-check exclusion
set local role service_role;
select lives_ok($$ select public.claim_master_sheet_check('manual', 'f5000000-0000-4000-8000-000000000001') $$, 'the service role claims a check');
select is((select public.claim_master_sheet_check('cron', null)), null::uuid, 'a second claim while the first check runs returns NULL (never two checks at once)');
select throws_ok($$ select public.claim_master_sheet_check('import', null) $$, 'P0001', null, 'a claim with a trigger the check does not use is refused');
reset role;
select set_config('ms.a', (select id::text from public.master_sheet_runs where kind = 'check' and check_outcome = 'running'), true);
select is((select count(*)::int from public.master_sheet_runs where kind = 'check' and check_outcome = 'running'), 1, 'exactly one check is running');

-- a publish while the read is still running is refused: an empty payload would resolve every open difference
set local role service_role;
select is((select public.publish_master_sheet_check(current_setting('ms.a')::uuid, '[]'::jsonb) ->> 'reason'), 'read_not_ok', 'a publish on a run whose read has not finished is refused (skipped)');
reset role;
select is((select check_outcome from public.master_sheet_runs where id = current_setting('ms.a')::uuid), 'running', 'and the refused publish left the claim running');
update public.master_sheet_runs set outcome = 'ok' where id = current_setting('ms.a')::uuid;

-- publish run A: two differences (RID-A headcount repeated twice in the payload: still one row)
set local role service_role;
select is((select public.publish_master_sheet_check(current_setting('ms.a')::uuid, $j$[
  {"sheet_row_id":"RID-A","detachment_id":null,"kind":"headcount","field":"Tue DS","sheet_value":"3","app_value":"2","contributors":[{"detachment_id":"d5000000-0000-4000-8000-000000000001","value":2,"stand_in":false}]},
  {"sheet_row_id":"RID-A","detachment_id":null,"kind":"headcount","field":"Tue DS","sheet_value":"3","app_value":"2","contributors":[]},
  {"sheet_row_id":"RID-C","detachment_id":"d5000000-0000-4000-8000-000000000003","kind":"spec","field":"ojt_days","sheet_value":"5","app_value":"10","contributors":null}
]$j$::jsonb) ->> 'open'), '2', 'publish A opens two differences (the repeated payload entry is one row)');
reset role;
select is((select check_outcome from public.master_sheet_runs where id = current_setting('ms.a')::uuid), 'ok', 'run A is marked published ok');
select isnt((select published_at from public.master_sheet_runs where id = current_setting('ms.a')::uuid), null, 'run A has a published_at');

-- run B: the headcount difference stays (new numbers, first_seen kept), the spec difference is gone (resolved, not deleted)
set local role service_role;
select lives_ok($$ select public.claim_master_sheet_check('cron', null) $$, 'claim B after A finished');
reset role;
select set_config('ms.b', (select id::text from public.master_sheet_runs where kind = 'check' and check_outcome = 'running'), true);
update public.master_sheet_runs set outcome = 'ok' where id = current_setting('ms.b')::uuid;
set local role service_role;
select is((select public.publish_master_sheet_check(current_setting('ms.b')::uuid, $j$[
  {"sheet_row_id":"RID-A","detachment_id":null,"kind":"headcount","field":"Tue DS","sheet_value":"4","app_value":"3","contributors":[{"detachment_id":"d5000000-0000-4000-8000-000000000002","value":3,"stand_in":true}]}
]$j$::jsonb) ->> 'resolved'), '1', 'publish B resolves the one difference the sheet no longer shows');
reset role;
select is((select count(*)::int from public.master_sheet_differences where sheet_row_id = 'RID-A' and kind = 'headcount'), 1, 'the repeated headcount difference is still ONE row (upsert, not a duplicate)');
select is((select first_seen_run::text || '/' || last_seen_run::text from public.master_sheet_differences where sheet_row_id = 'RID-A' and resolved_at is null), current_setting('ms.a') || '/' || current_setting('ms.b'), 'the open difference keeps first_seen_run (A) and bumps last_seen_run (B)');
select is((select sheet_value || '|' || app_value || '|' || (contributors->0->>'detachment_id') from public.master_sheet_differences where sheet_row_id = 'RID-A' and resolved_at is null), '4|3|d5000000-0000-4000-8000-000000000002', 'the upsert refreshes the values AND the contributors (links changed between the checks)');
select isnt((select resolved_at from public.master_sheet_differences where sheet_row_id = 'RID-C' and kind = 'spec'), null, 'the spec difference that stopped being true is resolved, not left open');

-- a difference that comes back is a NEW open row
set local role service_role;
select lives_ok($$ select public.claim_master_sheet_check('cron', null) $$, 'claim C');
reset role;
select set_config('ms.c', (select id::text from public.master_sheet_runs where kind = 'check' and check_outcome = 'running'), true);
update public.master_sheet_runs set outcome = 'ok' where id = current_setting('ms.c')::uuid;
set local role service_role;
select lives_ok($$ select public.publish_master_sheet_check(current_setting('ms.c')::uuid, '[{"sheet_row_id":"RID-A","detachment_id":null,"kind":"headcount","field":"Tue DS","sheet_value":"4","app_value":"3"},{"sheet_row_id":"RID-C","detachment_id":"d5000000-0000-4000-8000-000000000003","kind":"spec","field":"ojt_days","sheet_value":"5","app_value":"10"}]'::jsonb) $$, 'publish C brings the spec difference back (the headcount one stays)');
reset role;
select is((select count(*)::int from public.master_sheet_differences where sheet_row_id = 'RID-C' and kind = 'spec' and field = 'ojt_days'), 2, 'the returned difference is a second row: the resolved one stays as history');
select is((select first_seen_run::text from public.master_sheet_differences where sheet_row_id = 'RID-C' and resolved_at is null), current_setting('ms.c'), 'and the new open row starts at run C');
select throws_ok($$ insert into public.master_sheet_differences (sheet_row_id, detachment_id, kind, field) values ('RID-C', 'd5000000-0000-4000-8000-000000000003', 'spec', 'ojt_days') $$, '23505', null, 'two OPEN rows for one key are refused (the upsert target)');

-- an expired claim is taken over; the old run can never publish
set local role service_role;
select lives_ok($$ select public.claim_master_sheet_check('manual', null) $$, 'claim D');
reset role;
select set_config('ms.d', (select id::text from public.master_sheet_runs where kind = 'check' and check_outcome = 'running'), true);
update public.master_sheet_runs set started_at = now() - interval '7 minutes' where id = current_setting('ms.d')::uuid;
insert into public.master_sheet_rows (run_id, row_number, sheet_row_id, is_live, name, data)
  values (current_setting('ms.d')::uuid, 1, 'RID-PARTIAL', true, 'Partial', '{}'::jsonb);
set local role service_role;
select isnt((select public.claim_master_sheet_check('cron', null)), null::uuid, 'a claim past 6 minutes is taken over by the next caller');
reset role;
select is((select check_outcome || '/' || error_kind from public.master_sheet_runs where id = current_setting('ms.d')::uuid), 'failed/abandoned', 'the expired check is marked failed (abandoned)');
select is((select count(*)::int from public.master_sheet_rows where run_id = current_setting('ms.d')::uuid), 0, 'taking over a check whose read was still running drops that read''s partial rows');
select set_config('ms.e', (select id::text from public.master_sheet_runs where kind = 'check' and check_outcome = 'running'), true);
update public.master_sheet_runs set outcome = 'ok' where id = current_setting('ms.e')::uuid;
set local role service_role;
select is((select public.publish_master_sheet_check(current_setting('ms.d')::uuid, '[]'::jsonb) ->> 'reason'), 'claim_expired', 'the abandoned run publishing late is refused, as skipped (an empty payload would have resolved everything)');
reset role;
select is((select count(*)::int from public.master_sheet_differences where resolved_at is null), 2, 'and nothing was resolved by the refused publish');
set local role service_role;
select is((select public.publish_master_sheet_check(current_setting('ms.e')::uuid, '[{"sheet_row_id":"RID-A","detachment_id":null,"kind":"headcount","field":"Tue DS","sheet_value":"4","app_value":"3"},{"sheet_row_id":"RID-C","detachment_id":"d5000000-0000-4000-8000-000000000003","kind":"spec","field":"ojt_days","sheet_value":"5","app_value":"10"}]'::jsonb) ->> 'published'), 'true', 'the run that took over publishes normally');
reset role;

-- a takeover of an expired check whose read the worker already finished keeps that read: still ok, rows kept; only the check is abandoned
insert into public.master_sheet_runs (id, trigger, kind, outcome, check_outcome, started_at, finished_at, row_count)
  values ('f5000000-0000-4000-8000-0000000000ea', 'cron', 'check', 'running', 'running', now() - interval '7 minutes', now() - interval '6 minutes', 1);
insert into public.master_sheet_rows (run_id, row_number, sheet_row_id, is_live, name, data)
  values ('f5000000-0000-4000-8000-0000000000ea', 1, 'RID-KEPT', true, 'Kept', '{}'::jsonb);
update public.master_sheet_runs set outcome = 'ok' where id = 'f5000000-0000-4000-8000-0000000000ea';
set local role service_role;
select isnt((select public.claim_master_sheet_check('cron', null)), null::uuid, 'a claim takes over an expired check whose read had finished');
reset role;
select is((select outcome || '/' || check_outcome || '/' || error_kind from public.master_sheet_runs where id = 'f5000000-0000-4000-8000-0000000000ea'), 'ok/failed/abandoned', 'the finished read stays ok; only the check is abandoned');
select is((select count(*)::int from public.master_sheet_rows where run_id = 'f5000000-0000-4000-8000-0000000000ea'), 1, 'and the finished read keeps its rows');
update public.master_sheet_runs set check_outcome = 'failed', outcome = 'failed' where kind = 'check' and check_outcome = 'running';

-- an older check cannot overwrite a newer published one
set local role service_role;
select lives_ok($$ select public.claim_master_sheet_check('cron', null) $$, 'claim F');
reset role;
select set_config('ms.f', (select id::text from public.master_sheet_runs where kind = 'check' and check_outcome = 'running'), true);
update public.master_sheet_runs set outcome = 'ok' where id = current_setting('ms.f')::uuid;
insert into public.master_sheet_runs (trigger, kind, outcome, check_outcome, published_at, finished_at) values ('manual', 'check', 'ok', 'ok', now(), now());
set local role service_role;
select is((select public.publish_master_sheet_check(current_setting('ms.f')::uuid, '[]'::jsonb) ->> 'reason'), 'newer_published', 'a check that finishes after a NEWER published check is refused');
reset role;
update public.master_sheet_runs set check_outcome = 'failed', outcome = 'failed' where id = current_setting('ms.f')::uuid;
select is((select count(*)::int from public.master_sheet_differences where resolved_at is null), 2, 'the newer check''s differences are untouched');

-- a bad payload changes nothing and leaves the claim to be failed by the caller
set local role service_role;
select lives_ok($$ select public.claim_master_sheet_check('cron', null) $$, 'claim H');
reset role;
select set_config('ms.h', (select id::text from public.master_sheet_runs where kind = 'check' and check_outcome = 'running'), true);
update public.master_sheet_runs set outcome = 'ok' where id = current_setting('ms.h')::uuid;
set local role service_role;
select throws_ok($$ select public.publish_master_sheet_check(current_setting('ms.h')::uuid, '[{"sheet_row_id":"RID-A","detachment_id":null,"kind":"not-a-kind","field":"x"}]'::jsonb) $$, '23514', null, 'a payload row with an unknown kind fails the whole publish');
select throws_ok($$ select public.publish_master_sheet_check(current_setting('ms.h')::uuid, '{}'::jsonb) $$, 'P0001', null, 'a payload that is not an array is refused');
reset role;
select is((select count(*)::int from public.master_sheet_differences where resolved_at is null), 2, 'the failed publishes left the open differences as they were');
select is((select check_outcome from public.master_sheet_runs where id = current_setting('ms.h')::uuid), 'running', 'and did not mark the run published');
update public.master_sheet_runs set check_outcome = 'failed', outcome = 'failed' where id = current_setting('ms.h')::uuid;

-- who can read the differences: allow (a clients viewer) and deny (restricted, inactive, non-admin, anon)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select count(*)::int from public.master_sheet_differences where resolved_at is null), 2, 'a clients editor reads the open differences');
select throws_ok($$ insert into public.master_sheet_differences (sheet_row_id, kind, field) values ('RID-X', 'spec', 'x') $$, '42501', null, 'an editor cannot INSERT a difference directly');
select throws_ok($$ update public.master_sheet_differences set resolved_at = now() $$, '42501', null, 'an editor cannot resolve a difference directly');
select throws_ok($$ select public.publish_master_sheet_check(gen_random_uuid(), '[]'::jsonb) $$, '42501', null, 'an editor cannot call the publish RPC');
select throws_ok($$ select public.prune_master_sheet_runs(30) $$, '42501', null, 'an editor cannot call the prune RPC');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
select is((select count(*)::int from public.master_sheet_differences), 3, 'a write-restricted admin can still read differences (view = allowed)');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is((select count(*)::int from public.master_sheet_differences), 0, 'an admin whose Clients read is restricted sees no differences');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000006","role":"authenticated"}', true);
select is((select count(*)::int from public.master_sheet_differences), 0, 'an admin restricted from all of Clients sees no differences');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000010","role":"authenticated"}', true);
select is((select count(*)::int from public.master_sheet_differences), 0, 'an inactive super admin sees no differences');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000011","role":"authenticated"}', true);
select is((select count(*)::int from public.master_sheet_differences), 0, 'a guard sees no differences');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.master_sheet_differences $$, '42501', null, 'anon is refused on master_sheet_differences');
reset role;

-- prune: old reads go (rows with them), the keepers stay, a read left running is failed
insert into public.master_sheet_runs (id, trigger, kind, outcome, started_at, finished_at) values
  ('f5000000-0000-4000-8000-0000000000f1', 'manual', 'read', 'ok', now() - interval '40 days', now() - interval '40 days'),
  ('f5000000-0000-4000-8000-0000000000f2', 'manual', 'read', 'ok', now() - interval '35 days', now() - interval '35 days');
insert into public.master_sheet_runs (id, trigger, kind, outcome, check_outcome, published_at, started_at, finished_at) values
  ('f5000000-0000-4000-8000-0000000000f3', 'cron', 'check', 'ok', 'ok', now() - interval '39 days', now() - interval '40 days', now() - interval '40 days');
insert into public.master_sheet_runs (id, trigger, kind, outcome, started_at, finished_at) values
  ('f5000000-0000-4000-8000-0000000000f4', 'import', 'read', 'ok', now() - interval '45 days', now() - interval '45 days');
insert into public.master_sheet_import_previews (id, run_id, created_by, items) values ('f5000000-0000-4000-8000-0000000000f9', 'f5000000-0000-4000-8000-0000000000f4', 'f5000000-0000-4000-8000-000000000001', '[]'::jsonb);
insert into public.master_sheet_runs (id, trigger, kind, outcome, started_at) values
  ('f5000000-0000-4000-8000-0000000000f6', 'manual', 'read', 'running', now() - interval '20 minutes'),
  ('f5000000-0000-4000-8000-0000000000f7', 'manual', 'read', 'running', now() - interval '1 minute');
insert into public.master_sheet_runs (id, trigger, kind, outcome, started_at, finished_at) values
  ('f5000000-0000-4000-8000-0000000000f5', 'manual', 'read', 'ok', now(), now());
update public.master_sheet_runs set outcome = 'running' where id = 'f5000000-0000-4000-8000-0000000000f1'; -- rows only go into a running run
insert into public.master_sheet_rows (run_id, row_number, sheet_row_id, is_live, name, data) values
  ('f5000000-0000-4000-8000-0000000000f1', 1, 'RID-C', true, 'old', '{}'::jsonb),
  ('f5000000-0000-4000-8000-0000000000f6', 1, 'RID-C', true, 'partial', '{}'::jsonb),
  ('f5000000-0000-4000-8000-0000000000f7', 1, 'RID-C', true, 'in progress', '{}'::jsonb);
update public.master_sheet_runs set outcome = 'ok' where id = 'f5000000-0000-4000-8000-0000000000f1';
set local role service_role;
select is((select public.prune_master_sheet_runs(30)), '{"deleted": 2, "abandoned": 1}'::jsonb, 'prune deletes the two old reads and fails the one read left running');
select throws_ok($$ select public.prune_master_sheet_runs(0) $$, 'P0001', null, 'a keep window under a day is refused (it could delete everything)');
reset role;
select is((select count(*)::int from public.master_sheet_runs where id in ('f5000000-0000-4000-8000-0000000000f1', 'f5000000-0000-4000-8000-0000000000f2')), 0, 'the old reads are gone');
select is((select count(*)::int from public.master_sheet_rows where run_id = 'f5000000-0000-4000-8000-0000000000f1'), 0, 'and their saved rows went with them');
select is((select count(*)::int from public.master_sheet_runs where id in ('f5000000-0000-4000-8000-0000000000f3', 'f5000000-0000-4000-8000-0000000000f4', 'f5000000-0000-4000-8000-0000000000f5')), 3, 'the newest published check, the run an unused preview needs and the newest read stay');
select is((select outcome || '/' || error_kind from public.master_sheet_runs where id = 'f5000000-0000-4000-8000-0000000000f6'), 'failed/abandoned', 'the read left running for 20 minutes is failed (abandoned)');
select is((select count(*)::int from public.master_sheet_rows where run_id = 'f5000000-0000-4000-8000-0000000000f6'), 0, 'and its partial rows are dropped');
select is((select outcome || '/' || (select count(*) from public.master_sheet_rows where run_id = 'f5000000-0000-4000-8000-0000000000f7')::text from public.master_sheet_runs where id = 'f5000000-0000-4000-8000-0000000000f7'), 'running/1', 'a read that started a minute ago is left alone');

-- rows are saved only into a run that is still running (a batch that outlives its run's failure must not leave rows behind)
select lives_ok($$ insert into public.master_sheet_rows (run_id, row_number, is_live, name, data) values ('f5000000-0000-4000-8000-0000000000f7', 2, true, 'more', '{}'::jsonb) $$, 'a batch into a run that is still running is saved');
select throws_ok($$ insert into public.master_sheet_rows (run_id, row_number, is_live, name, data) values ('f5000000-0000-4000-8000-0000000000f6', 2, true, 'late', '{}'::jsonb) $$, 'P0001', 'master_sheet_run_not_running', 'a late batch into a run that was failed (abandoned) is refused');
select throws_ok($$ insert into public.master_sheet_rows (run_id, row_number, is_live, name, data) values ('f5000000-0000-4000-8000-0000000000f5', 2, true, 'late', '{}'::jsonb) $$, 'P0001', 'master_sheet_run_not_running', 'a batch into a finished (ok) run is refused');
select throws_ok($$ insert into public.master_sheet_rows (run_id, row_number, is_live, name, data) values ('f5000000-0000-4000-8000-0000000000ff', 1, true, 'x', '{}'::jsonb) $$, 'P0001', 'master_sheet_run_not_running', 'a batch into a run that does not exist is refused by the trigger as well');
select is((select count(*)::int from public.master_sheet_rows where run_id in ('f5000000-0000-4000-8000-0000000000f6', 'f5000000-0000-4000-8000-0000000000f5') and row_number = 2), 0, 'and the refused batches saved nothing');

-- fail_master_sheet_read: the worker's catch fails a running read and drops its rows in one call; an ok or already failed run is left alone; service role only
insert into public.master_sheet_runs (id, trigger, kind, outcome, started_at) values ('f5000000-0000-4000-8000-0000000000fa', 'manual', 'read', 'running', now());
insert into public.master_sheet_rows (run_id, row_number, is_live, name, data) values ('f5000000-0000-4000-8000-0000000000fa', 1, true, 'a', '{}'::jsonb), ('f5000000-0000-4000-8000-0000000000fa', 2, true, 'b', '{}'::jsonb);
set local role service_role;
select is((select public.fail_master_sheet_read('f5000000-0000-4000-8000-0000000000fa', 'boom', 'unknown')), true, 'a running read is failed by the worker''s catch');
select is((select public.fail_master_sheet_read('f5000000-0000-4000-8000-0000000000ea', 'boom', 'unknown')), false, 'a read that already finished ok is not touched');
reset role;
select is((select outcome || '/' || error_kind || '/' || error || '/' || (select count(*) from public.master_sheet_rows where run_id = 'f5000000-0000-4000-8000-0000000000fa')::text from public.master_sheet_runs where id = 'f5000000-0000-4000-8000-0000000000fa'), 'failed/unknown/boom/0', 'the failed read keeps the text and kind and its partial rows are gone with it');
select is((select outcome || '/' || (select count(*) from public.master_sheet_rows where run_id = 'f5000000-0000-4000-8000-0000000000ea')::text from public.master_sheet_runs where id = 'f5000000-0000-4000-8000-0000000000ea'), 'ok/1', 'and the finished read stays ok with its rows');
select ok(has_function_privilege('service_role', 'public.fail_master_sheet_read(uuid, text, text)', 'EXECUTE') and not has_function_privilege('anon', 'public.fail_master_sheet_read(uuid, text, text)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.fail_master_sheet_read(uuid, text, text)', 'EXECUTE'), 'only the service role can fail a read (a session could otherwise fail anyone''s run and drop its rows)');

-- ---- master_sheet_auto_pair (migration 20270112100100): the daily check pairs strict exact matches itself; service role only; removed auto links are blocked
-- Reads: c1 (older, ok) holds RID-C; c2 (the latest ok read) holds RID-C, RID-D, RID-E, RID-T, RID-S (a slash name), RID-K, RID-L.
delete from public.master_sheet_links;
insert into public.master_sheet_runs (id, kind, trigger, triggered_by, outcome, started_at) values
  ('f5000000-0000-4000-8000-0000000000c1', 'read', 'manual', null, 'running', now()),
  ('f5000000-0000-4000-8000-0000000000c2', 'read', 'manual', null, 'running', now());
insert into public.master_sheet_rows (run_id, row_number, sheet_row_id, is_live, name, data) values
  ('f5000000-0000-4000-8000-0000000000c1', 1, 'RID-C', true, 'Plain C', public._pgtap_ms_data('Plain C', 1, 9901)),
  ('f5000000-0000-4000-8000-0000000000c2', 1, 'RID-C', true, 'Plain C', public._pgtap_ms_data('Plain C', 1, 9901)),
  ('f5000000-0000-4000-8000-0000000000c2', 2, 'RID-D', true, 'Plain D', public._pgtap_ms_data('Plain D', 2, 9901)),
  ('f5000000-0000-4000-8000-0000000000c2', 3, 'RID-E', true, 'Plain E', public._pgtap_ms_data('Plain E', 3, 9901)),
  ('f5000000-0000-4000-8000-0000000000c2', 4, 'RID-T', true, 'Terminated site', public._pgtap_ms_data('Terminated site', 4, 9901)),
  ('f5000000-0000-4000-8000-0000000000c2', 5, 'RID-S', true, 'Alpha / Beta', public._pgtap_ms_data('Alpha / Beta', 5, 9901)),
  ('f5000000-0000-4000-8000-0000000000c2', 6, 'RID-K', true, 'Skipped row', public._pgtap_ms_data('Skipped row', 6, 9901)),
  ('f5000000-0000-4000-8000-0000000000c2', 7, 'RID-L', true, 'Linked elsewhere', public._pgtap_ms_data('Linked elsewhere', 7, 9901));
update public.master_sheet_runs set outcome = 'ok', finished_at = now(), row_count = 1 where id = 'f5000000-0000-4000-8000-0000000000c1';
update public.master_sheet_runs set outcome = 'ok', finished_at = now(), row_count = 7 where id = 'f5000000-0000-4000-8000-0000000000c2';
-- d5 is already linked to another sheet row (RID-L, by hand), RID-K is skipped, and (RID-D, d4) was an automatic link a person removed.
insert into public.master_sheet_links (sheet_row_id, detachment_id, skip_reason) values ('RID-L', 'd5000000-0000-4000-8000-000000000005', null), ('RID-K', null, 'no app site');
insert into public.master_sheet_links (sheet_row_id, detachment_id, skip_reason, auto_paired) values ('RID-D', 'd5000000-0000-4000-8000-000000000004', null, true);
delete from public.master_sheet_links where sheet_row_id = 'RID-D';
select is((select count(*)::int from public.master_sheet_auto_pair_blocks where sheet_row_id = 'RID-D' and detachment_id = 'd5000000-0000-4000-8000-000000000004'), 1, 'deleting an automatic link writes a block for that pair');
insert into public.master_sheet_links (sheet_row_id, detachment_id, skip_reason) values ('RID-M', 'd5000000-0000-4000-8000-000000000001', null);
delete from public.master_sheet_links where sheet_row_id = 'RID-M';
select is((select count(*)::int from public.master_sheet_auto_pair_blocks where sheet_row_id = 'RID-M'), 0, 'deleting a manual link writes no block (only an automatic one is remembered)');

select ok(not has_function_privilege('authenticated', 'public.master_sheet_auto_pair(uuid, jsonb)', 'EXECUTE') and not has_function_privilege('anon', 'public.master_sheet_auto_pair(uuid, jsonb)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.master_sheet_auto_pair(uuid, jsonb)', 'EXECUTE'), 'only the service role may execute master_sheet_auto_pair');
select ok(not has_table_privilege('authenticated', 'public.master_sheet_auto_pair_blocks', 'SELECT, INSERT, UPDATE, DELETE') and not has_table_privilege('anon', 'public.master_sheet_auto_pair_blocks', 'SELECT, INSERT, UPDATE, DELETE')
          and (select relrowsecurity from pg_class where oid = 'public.master_sheet_auto_pair_blocks'::regclass), 'the blocks table has RLS on and admits no session role');
-- deny: not even the super admin editor can call it from a session (a session could otherwise mass-pair without the page's checks)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($$ select public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-C","detachment_id":"d5000000-0000-4000-8000-000000000003","detachment_name":"pgTAP MS Plain C"}]'::jsonb) $$, '42501', null, 'an editor session cannot call master_sheet_auto_pair');
reset role;
set local role anon;
select throws_ok($$ select public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-C","detachment_id":"d5000000-0000-4000-8000-000000000003","detachment_name":"pgTAP MS Plain C"}]'::jsonb) $$, '42501', null, 'anon cannot call master_sheet_auto_pair');
reset role;

-- #2769: master_sheet_auto_pair share-locks public.detachments for the rest of the transaction (a rename / insert / reactivation of any site then waits for the batch's
-- commit, so the duplicate-name set built at the start stays valid through the write). Not held before the first call that gets past the latest-read check, held after it.
-- (A true two-session race is not reachable from one pgTAP transaction; the lock mode is asserted instead.)
select ok(not exists (select 1 from pg_locks where relation = 'public.detachments'::regclass and mode = 'ShareLock' and pid = pg_backend_pid()), 'before the first auto-pair call this session holds no SHARE lock on detachments');
-- refusals: each pair fails ONE rule and is skipped silently (0 paired, no error, no link)
set local role service_role;
select is((select jsonb_array_length(public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-T","detachment_id":"d5000000-0000-4000-8000-000000000006","detachment_name":"pgTAP MS Terminated"}]'::jsonb))), 0, 'a terminated detachment is not paired');
select ok(exists (select 1 from pg_locks where relation = 'public.detachments'::regclass and mode = 'ShareLock' and granted and pid = pg_backend_pid()), 'an auto-pair call holds a SHARE lock on detachments until commit (a concurrent rename of any site waits, so the namesake set cannot go stale)');
select is((select jsonb_array_length(public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-E","detachment_id":"d5000000-0000-4000-8000-000000000005","detachment_name":"pgTAP MS Plain E"}]'::jsonb))), 0, 'a detachment already linked to another sheet row is not paired');
select is((select jsonb_array_length(public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-K","detachment_id":"d5000000-0000-4000-8000-000000000002","detachment_name":"pgTAP MS Sub"}]'::jsonb))), 0, 'a sheet row that is skipped is not paired');
select is((select jsonb_array_length(public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-S","detachment_id":"d5000000-0000-4000-8000-000000000001","detachment_name":"pgTAP MS Main"}]'::jsonb))), 0, 'a combined (slash) sheet name is never paired automatically');
select is((select jsonb_array_length(public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-D","detachment_id":"d5000000-0000-4000-8000-000000000004","detachment_name":"pgTAP MS Plain D"}]'::jsonb))), 0, 'a pair staff removed before is blocked');
select is((select jsonb_array_length(public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c1', '[{"sheet_row_id":"RID-C","detachment_id":"d5000000-0000-4000-8000-000000000003","detachment_name":"pgTAP MS Plain C"}]'::jsonb))), 0, 'a stale run id (a newer ok read exists) pairs nothing');
select is((select jsonb_array_length(public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-NOPE","detachment_id":"d5000000-0000-4000-8000-000000000003","detachment_name":"pgTAP MS Plain C"},{"sheet_row_id":"RID-C","detachment_id":"d5000000-0000-4000-8000-0000000000ee","detachment_name":"No such detachment"},{"sheet_row_id":"RID-C","detachment_id":"not-a-uuid"},{"sheet_row_id":"RID-C"},7]'::jsonb))), 0, 'a Row ID not in the read, an unknown detachment and malformed entries are skipped without an error');
select is((select jsonb_array_length(public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '{"sheet_row_id":"RID-C"}'::jsonb))), 0, 'pairs that are not an array pair nothing');
reset role;
select is((select count(*)::int from public.master_sheet_links where auto_paired), 0, 'none of the refused calls wrote a link');
select is((select count(*)::int from public.audit_log where action = 'detachment.master_sheet.auto_pair'), 0, 'a call that wrote nothing leaves no audit row');
-- allow: one valid pair among the refused ones pairs, and only it
set local role service_role;
select is((select public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-T","detachment_id":"d5000000-0000-4000-8000-000000000006","detachment_name":"pgTAP MS Terminated"},{"sheet_row_id":"RID-C","detachment_id":"d5000000-0000-4000-8000-000000000003","detachment_name":"pgTAP MS Plain C"},{"sheet_row_id":"RID-S","detachment_id":"d5000000-0000-4000-8000-000000000001","detachment_name":"pgTAP MS Main"},{"sheet_row_id":"RID-D","detachment_id":"d5000000-0000-4000-8000-000000000004","detachment_name":"pgTAP MS Plain D"}]'::jsonb)), '[{"sheet_row_id":"RID-C","detachment_id":"d5000000-0000-4000-8000-000000000003"}]'::jsonb, 'the service role pairs the one exact row and returns exactly the pair it wrote (the audit records this, not the offer)');
reset role;
select is((select detachment_id::text || '/' || coalesce(paired_by::text, 'none') || '/' || auto_paired::text from public.master_sheet_links where sheet_row_id = 'RID-C'), 'd5000000-0000-4000-8000-000000000003/none/true', 'the automatic link has no paired_by and auto_paired true');
select is((select count(*)::int from public.master_sheet_links where auto_paired), 1, 'and it is the only automatic link');
select is((select count(*)::int || '/' || min(metadata ->> 'count') || '/' || min(actor_role) || '/' || min(metadata -> 'pairs' -> 0 ->> 'sheetRowId') from public.audit_log where action = 'detachment.master_sheet.auto_pair'), '1/1/system/RID-C', 'the call that wrote one link left exactly one audit row (count 1, system actor, the pair written) in the same transaction');
-- an editor removes the automatic link through the normal unpair; the same call the next morning does not bring it back
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select lives_ok($$ select public.master_sheet_set_link('unpair', 'RID-C', 'd5000000-0000-4000-8000-000000000003', null) $$, 'an editor unpairs the automatic link');
reset role;
select is((select count(*)::int from public.master_sheet_auto_pair_blocks where sheet_row_id = 'RID-C' and detachment_id = 'd5000000-0000-4000-8000-000000000003'), 1, 'the unpair left a block for that pair');
set local role service_role;
select is((select jsonb_array_length(public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-C","detachment_id":"d5000000-0000-4000-8000-000000000003","detachment_name":"pgTAP MS Plain C"}]'::jsonb))), 0, 'the next automatic run does not pair the removed pair again');
reset role;
-- a block stops only the automatic pairing: staff can still pair it by hand
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select lives_ok($$ select public.master_sheet_set_link('pair', 'RID-C', 'd5000000-0000-4000-8000-000000000003', null) $$, 'a blocked pair can still be paired by hand');
reset role;
select is((select coalesce(paired_by::text, 'none') || '/' || auto_paired::text from public.master_sheet_links where sheet_row_id = 'RID-C'), 'f5000000-0000-4000-8000-000000000001/false', 'the hand pair carries the person and is not automatic');

-- the match was made on the app-side name: a rename after the offer, or a second live namesake, makes the pair skipped
update public.detachments set name = 'pgTAP MS Main renamed' where id = 'd5000000-0000-4000-8000-000000000001';
set local role service_role;
select is((select jsonb_array_length(public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-E","detachment_id":"d5000000-0000-4000-8000-000000000001","detachment_name":"pgTAP MS Main"}]'::jsonb))), 0, 'a detachment renamed after the offer is not paired');
reset role;
update public.detachments set name = 'pgTAP MS Main' where id = 'd5000000-0000-4000-8000-000000000001';
insert into public.detachments (id, name, area, city, client_id, start_date) values ('d5000000-0000-4000-8000-0000000000a1', 'pgtap ms main', 'NCR', 'Pgtap City', 'c5000000-0000-4000-8000-000000000001', '2025-01-01');
set local role service_role;
select is((select jsonb_array_length(public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-E","detachment_id":"d5000000-0000-4000-8000-000000000001","detachment_name":"pgTAP MS Main"}]'::jsonb))), 0, 'a name that gained a second live namesake (case-insensitive) is no longer an exact match and is not paired');
reset role;
delete from public.detachments where id = 'd5000000-0000-4000-8000-0000000000a1';

-- a read published while the call runs (here: by a trigger on the link insert) supersedes the one the pair was decided on: the call raises and writes nothing
create function public._pgtap_ms_supersede() returns trigger language plpgsql as $$
begin
  insert into public.master_sheet_runs (kind, trigger, outcome, started_at, finished_at) values ('read', 'manual', 'ok', now(), now());
  return new;
end $$;
create trigger _pgtap_ms_supersede before insert on public.master_sheet_links for each row execute function public._pgtap_ms_supersede();
set local role service_role;
select throws_ok($$ select public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-E","detachment_id":"d5000000-0000-4000-8000-000000000001","detachment_name":"pgTAP MS Main"}]'::jsonb) $$, 'P0001', 'master_sheet_run_stale', 'a read published during the call makes it raise stale instead of pairing from the superseded read');
reset role;
drop trigger _pgtap_ms_supersede on public.master_sheet_links;
select is((select count(*)::int from public.master_sheet_links where sheet_row_id = 'RID-E'), 0, 'and the superseded call wrote no link');

-- master_sheet_norm_name must agree with normalizeStoreName on the SAME tricky names (fixture: lib/master-sheet/__tests__/fixtures/norm-name-parity.json;
-- the vitest norm-name-parity.test.ts asserts normalizeStoreName on it and that these rows are present, so the two cannot drift apart)
select is((select coalesce(array_agg(v.i order by v.i), '{}'::text[]) from (values
  ('Harbor (Annex)', 'harbor'),
  ('(North)', ''),
  ('McDo (Kia) Foo', 'foo'),
  ('(Kia) McDo Foo', 'foo'),
  ('McDonald''s Cubao', 'cubao'),
  ('McDonald’s Cubao', 'cubao'),
  ('Mc Do Alabang', 'alabang'),
  ('McDonaldsville', 'mcdonaldsville'),
  ('Sta. Rosa Depot', 'santa rosa depot'),
  ('Sto Nino', 'santo nino'),
  ('St. Luke''s', 'saint luke s'),
  ('Stable Yard', 'stable yard'),
  ('Ayala & Sons', 'ayala and sons'),
  ('Foo—Bar  Baz', 'foo bar baz'),
  ('A_B Plaza', 'a b plaza'),
  ('  Padded  ', 'padded'),
  ('Café Sto.', 'caf santo'),
  (E'\u0009McDo Harbor', 'harbor'),
  (E'\u000b\u000c\u000d\u000aMcDonald''s Cubao', 'cubao'),
  (E'\u00a0McDo Harbor\u00a0', 'harbor'),
  (E'\ufeff\u2003\u3000McDo Harbor', 'harbor'),
  (E'Mc\u00a0Do Alabang', 'alabang'),
  (E'\u2028(Kia)\u2029McDo Foo', 'foo'),
  (E'Mc\ufeffDo Harbor', 'harbor'),
  (E'Mc\u00a0\u2003Do Harbor', 'harbor')
) as v(i, e) where public.master_sheet_norm_name(v.i) is distinct from v.e), '{}'::text[], 'master_sheet_norm_name gives the same output as normalizeStoreName for every fixture name');

-- the offered name must still be the ONLY live, unlinked detachment with that normalised name: another site renamed to "Harbor (Annex)" after the offer makes "Harbor" ambiguous
update public.detachments set name = 'Harbor' where id = 'd5000000-0000-4000-8000-000000000001';
update public.detachments set name = 'Harbor (Annex)' where id = 'd5000000-0000-4000-8000-000000000002';
set local role service_role;
select is((select jsonb_array_length(public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-E","detachment_id":"d5000000-0000-4000-8000-000000000001","detachment_name":"Harbor"}]'::jsonb))), 0, 'a second site renamed to "Harbor (Annex)" after the offer makes the "Harbor" pair ambiguous: skipped');
reset role;
update public.detachments set name = 'pgTAP MS Main' where id = 'd5000000-0000-4000-8000-000000000001';
update public.detachments set name = 'pgTAP MS Sub' where id = 'd5000000-0000-4000-8000-000000000002';

-- a read published while the AUDIT insert runs also supersedes the call: the stale check is the last statement, so links and audit row both roll back
create trigger _pgtap_ms_supersede before insert on public.audit_log for each row when (new.action = 'detachment.master_sheet.auto_pair') execute function public._pgtap_ms_supersede();
set local role service_role;
select throws_ok($$ select public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-E","detachment_id":"d5000000-0000-4000-8000-000000000001","detachment_name":"pgTAP MS Main"}]'::jsonb) $$, 'P0001', 'master_sheet_run_stale', 'a read published while the audit row is written makes the call raise stale');
reset role;
drop trigger _pgtap_ms_supersede on public.audit_log;
select is((select count(*)::int from public.master_sheet_links where sheet_row_id = 'RID-E') + (select count(*)::int from public.audit_log where action = 'detachment.master_sheet.auto_pair' and metadata -> 'pairs' -> 0 ->> 'sheetRowId' = 'RID-E'), 0, 'and it left neither a link nor an audit row');
drop function public._pgtap_ms_supersede();

-- a LINKED namesake is excluded from the ambiguity, so its link row is locked (FOR SHARE) until the call commits: a concurrent unpair under another sheet row's lock cannot
-- make the pair ambiguous after the fact. d5 (linked to RID-L) is renamed to the offered name; the pair is still written, d5's link row now carries this transaction's lock
-- (xmax is 0 for a row only inserted in this transaction), and the runs table is held in SHARE mode (it conflicts with the ROW EXCLUSIVE of a publishing read) until commit.
update public.detachments set name = 'pgTAP MS Main' where id = 'd5000000-0000-4000-8000-000000000005';
set local role service_role;
select is((select jsonb_array_length(public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-E","detachment_id":"d5000000-0000-4000-8000-000000000001","detachment_name":"pgTAP MS Main"}]'::jsonb))), 1, 'a linked namesake does not make the pair ambiguous: written');
reset role;
select isnt((select xmax::text from public.master_sheet_links where sheet_row_id = 'RID-L' and detachment_id = 'd5000000-0000-4000-8000-000000000005'), '0', 'the linked namesake''s link row is locked until the call commits (an unpair would wait)');
select ok(exists (select 1 from pg_locks where relation = 'public.master_sheet_runs'::regclass and mode = 'ShareLock' and granted and pid = pg_backend_pid()), 'a call that wrote pairs holds the runs table in SHARE mode until commit (a publishing read waits)');

-- ---- migration 20270113110000 (master_sheet_pair_hardening)
-- The setup of the check-state tests below uses RID-D / RID-T, so their links are cleared first.
delete from public.master_sheet_links where sheet_row_id in ('RID-D', 'RID-T');

-- "Looks right" (#2758): master_sheet_mark_auto_pairs_checked. RID-D -> Check A and RID-T -> Check B are automatic links; RID-C -> Plain C (above) is a manual one.
delete from public.master_sheet_links where sheet_row_id in ('RID-D', 'RID-T');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d5000000-0000-4000-8000-0000000000c1', 'pgTAP MS Check A', 'NCR', 'Pgtap City', 'c5000000-0000-4000-8000-000000000001', '2025-01-01'),
  ('d5000000-0000-4000-8000-0000000000c2', 'pgTAP MS Check B', 'NCR', 'Pgtap City', 'c5000000-0000-4000-8000-000000000001', '2025-01-01');
insert into public.master_sheet_links (sheet_row_id, detachment_id, skip_reason, auto_paired) values
  ('RID-D', 'd5000000-0000-4000-8000-0000000000c1', null, true), ('RID-T', 'd5000000-0000-4000-8000-0000000000c2', null, true);
select ok(has_function_privilege('authenticated', 'public.master_sheet_mark_auto_pairs_checked(jsonb)', 'EXECUTE') and not has_function_privilege('anon', 'public.master_sheet_mark_auto_pairs_checked(jsonb)', 'EXECUTE')
          and not has_function_privilege('public', 'public.master_sheet_mark_auto_pairs_checked(jsonb)', 'EXECUTE'), 'signed-in sessions may execute the mark-checked RPC; anon and PUBLIC may not');
-- deny: anon, a view-only admin (write restricted) and an ordinary signed-in user change nothing
set local role anon;
select throws_ok($$ select public.master_sheet_mark_auto_pairs_checked('[{"sheet_row_id":"RID-D","detachment_id":"d5000000-0000-4000-8000-0000000000c1"}]'::jsonb) $$, '42501', null, 'anon cannot mark an automatic pair checked');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
select throws_ok($$ select public.master_sheet_mark_auto_pairs_checked('[{"sheet_row_id":"RID-D","detachment_id":"d5000000-0000-4000-8000-0000000000c1"}]'::jsonb) $$, '42501', null, 'a view-only admin (write restricted) cannot mark an automatic pair checked');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000011","role":"authenticated"}', true);
select throws_ok($$ select public.master_sheet_mark_auto_pairs_checked('[{"sheet_row_id":"RID-D","detachment_id":"d5000000-0000-4000-8000-0000000000c1"}]'::jsonb) $$, '42501', null, 'an ordinary signed-in user cannot mark an automatic pair checked');
reset role;
select is((select count(*)::int from public.master_sheet_links where auto_pair_checked_at is not null), 0, 'the refused calls checked nothing');
-- deny: an editor restricted from READING Clients (can_edit true, can_view false) must not mark or learn anything through the RPC
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select throws_ok($$ select public.master_sheet_mark_auto_pairs_checked('[{"sheet_row_id":"RID-D","detachment_id":"d5000000-0000-4000-8000-0000000000c1"}]'::jsonb) $$, '42501', null, 'an editor with a Clients read restriction (can_view false) cannot mark an automatic pair checked');
reset role;
-- allow: an editor marks the automatic pair; the manual link and an unknown pair in the same list are ignored
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select (public.master_sheet_mark_auto_pairs_checked(jsonb_build_array(jsonb_build_object('id', (select id from public.master_sheet_links where sheet_row_id = 'RID-D'), 'sheet_row_id', 'RID-D', 'detachment_id', 'd5000000-0000-4000-8000-0000000000c1'), jsonb_build_object('id', (select id from public.master_sheet_links where sheet_row_id = 'RID-C'), 'sheet_row_id', 'RID-C', 'detachment_id', 'd5000000-0000-4000-8000-000000000003'), jsonb_build_object('id', 'a0000000-0000-4000-8000-000000000001', 'sheet_row_id', 'RID-NOPE', 'detachment_id', 'd5000000-0000-4000-8000-0000000000ee'), jsonb_build_object('bad', 1)))->>'count')::int), 1, 'an editor marks one automatic pair checked; a manual link, an unknown pair and a malformed item are ignored');
select throws_ok($$ select public.master_sheet_mark_auto_pairs_checked('{"sheet_row_id":"RID-D"}'::jsonb) $$, 'P0001', 'master_sheet_link_bad_input', 'a list that is not an array is refused');
reset role;
select is((select string_agg(sheet_row_id || '=' || (auto_pair_checked_at is not null)::text || '/' || coalesce(auto_pair_checked_by::text, 'none'), ' ' order by sheet_row_id) from public.master_sheet_links where sheet_row_id in ('RID-C', 'RID-D', 'RID-T')),
  'RID-C=false/none RID-D=true/f5000000-0000-4000-8000-000000000001 RID-T=false/none', 'only the listed automatic link is checked, by the caller; the manual link and the unlisted automatic link are not');
create temp table _pgtap_ms_checked_at as select auto_pair_checked_at as at from public.master_sheet_links where sheet_row_id = 'RID-D';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000012","role":"authenticated"}', true);
select is((select (public.master_sheet_mark_auto_pairs_checked(jsonb_build_array(jsonb_build_object('id', (select id from public.master_sheet_links where sheet_row_id = 'RID-D'), 'sheet_row_id', 'RID-D', 'detachment_id', 'd5000000-0000-4000-8000-0000000000c1')))->>'count')::int), 0, 'a pair that is already checked is not marked again');
reset role;
select is((select (l.auto_pair_checked_at = c.at)::text || '/' || l.auto_pair_checked_by::text from public.master_sheet_links l, _pgtap_ms_checked_at c where l.sheet_row_id = 'RID-D'), 'true/f5000000-0000-4000-8000-000000000001', 'and the first checker and time stay');
select throws_ok($$ update public.master_sheet_links set auto_pair_checked_at = now() where sheet_row_id = 'RID-C' $$, '23514', null, 'a manual link can never carry a checked state');
-- unpair + a new automatic pair of the same pair starts unchecked, and a confirmation that names the replaced link (its old id) marks nothing
create temp table _pgtap_ms_old_link as select id from public.master_sheet_links where sheet_row_id = 'RID-D';
grant select on _pgtap_ms_old_link to authenticated;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select lives_ok($$ select public.master_sheet_set_link('unpair', 'RID-D', 'd5000000-0000-4000-8000-0000000000c1', null) $$, 'an editor unpairs a checked automatic pair');
reset role;
delete from public.master_sheet_auto_pair_blocks where sheet_row_id = 'RID-D' and detachment_id = 'd5000000-0000-4000-8000-0000000000c1';
set local role service_role;
select is((select jsonb_array_length(public.master_sheet_auto_pair('f5000000-0000-4000-8000-0000000000c2', '[{"sheet_row_id":"RID-D","detachment_id":"d5000000-0000-4000-8000-0000000000c1","detachment_name":"pgTAP MS Check A"}]'::jsonb))), 1, 'the pair is automatically paired again');
reset role;
select is((select (auto_paired and auto_pair_checked_at is null and auto_pair_checked_by is null)::text from public.master_sheet_links where sheet_row_id = 'RID-D'), 'true', 'and the new automatic link starts unchecked (no stale checked state)');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select (public.master_sheet_mark_auto_pairs_checked(jsonb_build_array(jsonb_build_object('id', (select id from _pgtap_ms_old_link), 'sheet_row_id', 'RID-D', 'detachment_id', 'd5000000-0000-4000-8000-0000000000c1')))->>'count')::int), 0, 'a stale confirmation naming the replaced link (old id) marks nothing');
reset role;
select is((select (auto_pair_checked_at is null)::text from public.master_sheet_links where sheet_row_id = 'RID-D'), 'true', 'and the recreated link stays unchecked');

-- ---- migration 20270116100400 (master_sheet_pair_undo_audit): the mark-checked audit row (#2803) and the undo RPC (#2804)
-- State here: RID-D -> Check A and RID-T -> Check B are automatic and unchecked (RID-D's link is the recreated one), RID-C is manual. The audit checks count the rows
-- of each op written since this point (earlier tests in this file already marked once).
create temp table _pgtap_ms_audit0 as
  select id from public.audit_log where action = 'detachment.master_sheet.pair' and metadata ->> 'op' in ('mark_checked', 'unmark_checked');
create temp table _pgtap_ms_pairs as select id, sheet_row_id, detachment_id from public.master_sheet_links where sheet_row_id in ('RID-C', 'RID-D', 'RID-T');
grant select on _pgtap_ms_pairs, _pgtap_ms_audit0 to authenticated;

-- audit on mark: ONE row for the whole call, with the pairs actually marked (the manual RID-C in the same list is not among them)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select set_config('pgtap.ms_mark1', public.master_sheet_mark_auto_pairs_checked((select jsonb_agg(jsonb_build_object('id', id, 'sheet_row_id', sheet_row_id, 'detachment_id', detachment_id)) from _pgtap_ms_pairs))::text, true);
select is((current_setting('pgtap.ms_mark1')::jsonb ->> 'count')::int, 2, 'marking two automatic pairs (and a manual link in the same list) returns count 2');
reset role;
select is((select count(*) from public.audit_log where action = 'detachment.master_sheet.pair' and metadata ->> 'op' = 'mark_checked' and id not in (select id from _pgtap_ms_audit0)), 1::bigint, 'a bulk mark writes exactly one audit row');
select is((select a.actor_id::text || '/' || a.actor_role || '/' || a.resource_type || '/' || (a.metadata ->> 'count') from public.audit_log a where a.action = 'detachment.master_sheet.pair' and a.metadata ->> 'op' = 'mark_checked' and a.id not in (select id from _pgtap_ms_audit0)),
  'f5000000-0000-4000-8000-000000000001/super_admin/master_sheet/2', 'the mark audit row names the caller, the role, the resource and the count (as set_link fills them)');
select is((select string_agg((p ->> 'sheetRowId') || '=' || (p ->> 'detachmentId') || '=' || (p ->> 'linkId'), ' ' order by p ->> 'sheetRowId')
             from public.audit_log a, jsonb_array_elements(a.metadata -> 'pairs') p where a.metadata ->> 'op' = 'mark_checked' and a.id not in (select id from _pgtap_ms_audit0)),
  (select string_agg(sheet_row_id || '=' || detachment_id || '=' || id, ' ' order by sheet_row_id) from _pgtap_ms_pairs where sheet_row_id in ('RID-D', 'RID-T')), 'the mark audit row lists exactly the marked pairs with their link ids');
-- nothing marked (all already checked) -> returns 0 and writes NO audit row
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select (public.master_sheet_mark_auto_pairs_checked((select jsonb_agg(jsonb_build_object('id', id, 'sheet_row_id', sheet_row_id, 'detachment_id', detachment_id)) from _pgtap_ms_pairs))->>'count')::int), 0, 'marking pairs that are already checked returns 0');
reset role;
select is((select count(*) from public.audit_log where action = 'detachment.master_sheet.pair' and metadata ->> 'op' = 'mark_checked' and id not in (select id from _pgtap_ms_audit0)), 1::bigint, 'a call that marked nothing writes no audit row');

-- undo RPC: grants and deny (anon, write-restricted viewer, ordinary user, editor without view): nothing is unchecked
select ok(has_function_privilege('authenticated', 'public.master_sheet_unmark_auto_pairs_checked(jsonb, text, boolean)', 'EXECUTE') and not has_function_privilege('anon', 'public.master_sheet_unmark_auto_pairs_checked(jsonb, text, boolean)', 'EXECUTE')
          and not has_function_privilege('public', 'public.master_sheet_unmark_auto_pairs_checked(jsonb, text, boolean)', 'EXECUTE'), 'signed-in sessions may execute the unmark RPC; anon and PUBLIC may not');
set local role anon;
select throws_ok($$ select public.master_sheet_unmark_auto_pairs_checked('[]'::jsonb, '2027-01-01 00:00:00+00') $$, '42501', null, 'anon cannot send a checked pair back to review');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
select throws_ok($$ select public.master_sheet_unmark_auto_pairs_checked('[]'::jsonb, '2027-01-01 00:00:00+00') $$, '42501', null, 'a view-only admin (write restricted) cannot send a checked pair back to review');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000011","role":"authenticated"}', true);
select throws_ok($$ select public.master_sheet_unmark_auto_pairs_checked('[]'::jsonb, '2027-01-01 00:00:00+00') $$, '42501', null, 'an ordinary signed-in user cannot send a checked pair back to review');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select throws_ok($$ select public.master_sheet_unmark_auto_pairs_checked('[]'::jsonb, '2027-01-01 00:00:00+00') $$, '42501', null, 'an editor with a Clients read restriction (can_view false) cannot send a checked pair back to review');
reset role;
select is((select count(*)::int from public.master_sheet_links where auto_pair_checked_at is not null), 2, 'the refused calls unchecked nothing');

-- allow: an editor with view. A stale id (the link RID-D had before it was replaced) and the manual link change nothing
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select public.master_sheet_unmark_auto_pairs_checked(jsonb_build_array(jsonb_build_object('id', (select id from _pgtap_ms_old_link), 'sheet_row_id', 'RID-D', 'detachment_id', 'd5000000-0000-4000-8000-0000000000c1'),
                                                                                    jsonb_build_object('id', (select id from _pgtap_ms_pairs where sheet_row_id = 'RID-C'), 'sheet_row_id', 'RID-C', 'detachment_id', (select detachment_id from _pgtap_ms_pairs where sheet_row_id = 'RID-C'))), (current_setting('pgtap.ms_mark1')::jsonb ->> 'checkedAt'))),
  0, 'a stale link id and a manual link sent back to review change nothing');
reset role;
select is((select count(*) from public.audit_log where action = 'detachment.master_sheet.pair' and metadata ->> 'op' = 'unmark_checked' and id not in (select id from _pgtap_ms_audit0)), 0::bigint, 'and write no audit row');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select public.master_sheet_unmark_auto_pairs_checked((select jsonb_agg(jsonb_build_object('id', id, 'sheet_row_id', sheet_row_id, 'detachment_id', detachment_id)) from _pgtap_ms_pairs where sheet_row_id in ('RID-C', 'RID-D')), (current_setting('pgtap.ms_mark1')::jsonb ->> 'checkedAt'))), 1, 'sending the checked automatic pair (and a manual link in the list) back to review returns 1');
select throws_ok($$ select public.master_sheet_unmark_auto_pairs_checked('{"sheet_row_id":"RID-D"}'::jsonb, '2027-01-01 00:00:00+00') $$, 'P0001', 'master_sheet_link_bad_input', 'a list that is not an array is refused');
reset role;
select is((select string_agg(sheet_row_id || '=' || (auto_pair_checked_at is not null)::text || '/' || coalesce(auto_pair_checked_by::text, 'none'), ' ' order by sheet_row_id) from public.master_sheet_links where sheet_row_id in ('RID-C', 'RID-D', 'RID-T')),
  'RID-C=false/none RID-D=false/none RID-T=true/f5000000-0000-4000-8000-000000000001', 'only the listed checked automatic link is unchecked (columns NULL); the other checked pair stays checked');
select is((select count(*) from public.audit_log where action = 'detachment.master_sheet.pair' and metadata ->> 'op' = 'unmark_checked' and id not in (select id from _pgtap_ms_audit0)), 1::bigint, 'an undo that changed a link writes exactly one audit row');
select is((select a.actor_id::text || '/' || a.actor_role || '/' || (a.metadata ->> 'count') || '/' || (a.metadata -> 'pairs' -> 0 ->> 'sheetRowId') || '/' || (a.metadata -> 'pairs' -> 0 ->> 'linkId')
             from public.audit_log a where a.action = 'detachment.master_sheet.pair' and a.metadata ->> 'op' = 'unmark_checked' and a.id not in (select id from _pgtap_ms_audit0)),
  'f5000000-0000-4000-8000-000000000001/super_admin/1/RID-D/' || (select id from _pgtap_ms_pairs where sheet_row_id = 'RID-D'), 'the unmark audit row names the caller, the count and the pair sent back');
-- an unchecked link offered again: 0 and no new audit row
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select public.master_sheet_unmark_auto_pairs_checked((select jsonb_agg(jsonb_build_object('id', id, 'sheet_row_id', sheet_row_id, 'detachment_id', detachment_id)) from _pgtap_ms_pairs where sheet_row_id = 'RID-D'), (current_setting('pgtap.ms_mark1')::jsonb ->> 'checkedAt'))), 0, 'an unchecked link offered for undo returns 0');
reset role;
select is((select count(*) from public.audit_log where action = 'detachment.master_sheet.pair' and metadata ->> 'op' = 'unmark_checked' and id not in (select id from _pgtap_ms_audit0)), 1::bigint, 'and writes no further audit row');

-- Undo must clear only the checks ITS mark call made (R1-B1/R1-B2). State now: RID-D unchecked, RID-T checked by editor 1 (the first mark above).
-- Failure caught: a second editor's "Mark all" skips RID-T (already checked by editor 1), then its Undo erases editor 1's "Looks right" too.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000012","role":"authenticated"}', true);
select set_config('pgtap.ms_mark2', public.master_sheet_mark_auto_pairs_checked((select jsonb_agg(jsonb_build_object('id', id, 'sheet_row_id', sheet_row_id, 'detachment_id', detachment_id)) from _pgtap_ms_pairs where sheet_row_id in ('RID-D', 'RID-T')))::text, true);
reset role;
select is((current_setting('pgtap.ms_mark2')::jsonb ->> 'count')::int, 1, 'a mark of two pairs, one already checked by another editor, returns count 1');
select is((select string_agg((l ->> 'sheetRowId') || '=' || (l ->> 'linkId'), ',') from jsonb_array_elements(current_setting('pgtap.ms_mark2')::jsonb -> 'links') l),
  (select 'RID-D=' || id from _pgtap_ms_pairs where sheet_row_id = 'RID-D'), 'and returns only the link it marked');
select is(current_setting('pgtap.ms_mark2')::jsonb ->> 'checkedAt', (select auto_pair_checked_at::text from public.master_sheet_links where sheet_row_id = 'RID-D'), 'and the stored check instant as text, microseconds kept');
-- the Undo is handed BOTH pairs here on purpose (the old, wrong behaviour): the database still clears only the caller's own check
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000012","role":"authenticated"}', true);
select is((select public.master_sheet_unmark_auto_pairs_checked((select jsonb_agg(jsonb_build_object('id', id, 'sheet_row_id', sheet_row_id, 'detachment_id', detachment_id)) from _pgtap_ms_pairs where sheet_row_id in ('RID-D', 'RID-T')), current_setting('pgtap.ms_mark2')::jsonb ->> 'checkedAt', true)), 1, 'an Undo (own checks only) that also names a pair checked by another editor clears only its own');
reset role;
select is((select string_agg(sheet_row_id || '=' || (auto_pair_checked_at is not null)::text || '/' || coalesce(auto_pair_checked_by::text, 'none'), ' ' order by sheet_row_id) from public.master_sheet_links where sheet_row_id in ('RID-D', 'RID-T')), 'RID-D=false/none RID-T=true/f5000000-0000-4000-8000-000000000001', 'the other editor''s check survives the Undo');

-- Failure caught (R2-B2): two marks of one link in ONE transaction (mark, send back, mark again) shared the transaction-start instant, so the first mark's Undo cleared the second check.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select set_config('pgtap.ms_mark3', public.master_sheet_mark_auto_pairs_checked((select jsonb_agg(jsonb_build_object('id', id, 'sheet_row_id', sheet_row_id, 'detachment_id', detachment_id)) from _pgtap_ms_pairs where sheet_row_id = 'RID-D'))::text, true);
select public.master_sheet_unmark_auto_pairs_checked((select jsonb_agg(jsonb_build_object('id', id, 'sheet_row_id', sheet_row_id, 'detachment_id', detachment_id)) from _pgtap_ms_pairs where sheet_row_id = 'RID-D'), current_setting('pgtap.ms_mark3')::jsonb ->> 'checkedAt', true);
select set_config('pgtap.ms_mark4', public.master_sheet_mark_auto_pairs_checked((select jsonb_agg(jsonb_build_object('id', id, 'sheet_row_id', sheet_row_id, 'detachment_id', detachment_id)) from _pgtap_ms_pairs where sheet_row_id = 'RID-D'))::text, true);
select isnt(current_setting('pgtap.ms_mark3')::jsonb ->> 'checkedAt', current_setting('pgtap.ms_mark4')::jsonb ->> 'checkedAt', 'two marks of one link in one transaction get different check instants');
select is((select public.master_sheet_unmark_auto_pairs_checked((select jsonb_agg(jsonb_build_object('id', id, 'sheet_row_id', sheet_row_id, 'detachment_id', detachment_id)) from _pgtap_ms_pairs where sheet_row_id = 'RID-D'), current_setting('pgtap.ms_mark3')::jsonb ->> 'checkedAt', true)), 0, 'an Undo with the first mark''s instant clears nothing on the link marked again in the same transaction');
-- put RID-D back to unchecked (the second mark's own Undo) so the cases below start from the state they expect
select public.master_sheet_unmark_auto_pairs_checked((select jsonb_agg(jsonb_build_object('id', id, 'sheet_row_id', sheet_row_id, 'detachment_id', detachment_id)) from _pgtap_ms_pairs where sheet_row_id = 'RID-D'), current_setting('pgtap.ms_mark4')::jsonb ->> 'checkedAt', true);
reset role;

-- Failure caught: an old Undo / stale "Send back to review" erasing a NEWER check on the same link (a send back and a re-check keep the link id).
update public.master_sheet_links set auto_pair_checked_at = auto_pair_checked_at + interval '1 second', auto_pair_checked_by = 'f5000000-0000-4000-8000-000000000001'
 where sheet_row_id = 'RID-T';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select public.master_sheet_unmark_auto_pairs_checked((select jsonb_agg(jsonb_build_object('id', id, 'sheet_row_id', sheet_row_id, 'detachment_id', detachment_id)) from _pgtap_ms_pairs where sheet_row_id in ('RID-D', 'RID-T')), current_setting('pgtap.ms_mark1')::jsonb ->> 'checkedAt')), 0, 'an old check instant clears nothing on a link that was re-checked since (even by the same editor)');
reset role;
select is((select string_agg(sheet_row_id || '=' || (auto_pair_checked_at is not null)::text || '/' || coalesce(auto_pair_checked_by::text, 'none'), ' ' order by sheet_row_id) from public.master_sheet_links where sheet_row_id in ('RID-D', 'RID-T')), 'RID-D=false/none RID-T=true/f5000000-0000-4000-8000-000000000001', 'the newer check stays');
-- allow: a send back may clear another editor's check when it names the check the page showed
select set_config('pgtap.ms_t', (select auto_pair_checked_at::text from public.master_sheet_links where sheet_row_id = 'RID-T'), true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000012","role":"authenticated"}', true);
select is((select public.master_sheet_unmark_auto_pairs_checked((select jsonb_agg(jsonb_build_object('id', id, 'sheet_row_id', sheet_row_id, 'detachment_id', detachment_id)) from _pgtap_ms_pairs where sheet_row_id in ('RID-D', 'RID-T')), current_setting('pgtap.ms_t'))), 1, 'a send back naming the current check clears it, whoever made it');
reset role;
select is((select string_agg(sheet_row_id || '=' || (auto_pair_checked_at is not null)::text || '/' || coalesce(auto_pair_checked_by::text, 'none'), ' ' order by sheet_row_id) from public.master_sheet_links where sheet_row_id in ('RID-D', 'RID-T')), 'RID-D=false/none RID-T=false/none', 'and the pair is back in review');
-- deny: an Undo (own checks only) never clears a check somebody else made, even with the right instant
update public.master_sheet_links set auto_pair_checked_at = now(), auto_pair_checked_by = 'f5000000-0000-4000-8000-000000000001' where sheet_row_id = 'RID-T';
select set_config('pgtap.ms_t', (select auto_pair_checked_at::text from public.master_sheet_links where sheet_row_id = 'RID-T'), true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f5000000-0000-4000-8000-000000000012","role":"authenticated"}', true);
select is((select public.master_sheet_unmark_auto_pairs_checked((select jsonb_agg(jsonb_build_object('id', id, 'sheet_row_id', sheet_row_id, 'detachment_id', detachment_id)) from _pgtap_ms_pairs where sheet_row_id in ('RID-D', 'RID-T')), current_setting('pgtap.ms_t'), true)), 0, 'an Undo with the right instant but another editor''s check clears nothing');
-- the instant is required and must parse
select throws_ok($$ select public.master_sheet_unmark_auto_pairs_checked('[]'::jsonb, null) $$, 'P0001', 'master_sheet_link_bad_input', 'a send back without the check it saw is refused');
select throws_ok($$ select public.master_sheet_unmark_auto_pairs_checked('[]'::jsonb, 'not a time') $$, 'P0001', 'master_sheet_link_bad_input', 'an unparseable check instant is refused as bad input');
reset role;
select is((select string_agg(sheet_row_id || '=' || (auto_pair_checked_at is not null)::text || '/' || coalesce(auto_pair_checked_by::text, 'none'), ' ' order by sheet_row_id) from public.master_sheet_links where sheet_row_id in ('RID-D', 'RID-T')), 'RID-D=false/none RID-T=true/f5000000-0000-4000-8000-000000000001', 'the refused and no-op calls changed nothing');

select * from finish();
rollback;
