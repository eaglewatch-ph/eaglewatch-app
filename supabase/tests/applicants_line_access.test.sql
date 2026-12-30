-- Who reaches the applicants line (migration 20270405100000_applicants_line.sql), executed as the REAL session roles
-- (`set local role` + request.jwt.claims). Run by `supabase test db`. Everything rolls back; synthetic fixtures only.
--
-- What each block catches (the production failure):
--   PRIVILEGES  a session can write a table directly (skipping the functions), anon reaches anything, a signed-in account reads phone sessions or the room code.
--   HELPERS     a browser calls an internal helper (moves the clock, changes the room code, takes a number without a code).
--   READS       anyone but Human Resources (view or edit) reads an applicant row: a guard, an inactive HR account, an HR account barred from reading, a guard
--               who carries an HR classification.
--
-- Users: 1 HR admin · 2 view-only (writes barred) · 3 reading barred, writing allowed · 4 guard with the HR class · 5 guard · 6 inactive HR admin · 0 anon.
begin;
create extension if not exists pgtap with schema extensions;
select plan(37);

create or replace function public._applicant_clock() returns timestamptz language sql volatile security definer set search_path = ''
as $$ select timestamptz '2027-04-05 12:00:00+08' $$;

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('a9110000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid $$;
create function pg_temp.id(n int) returns uuid language sql immutable as $$ select ('a9110000-0000-4000-8000-000000000a' || lpad(n::text, 2, '0'))::uuid $$;
-- run one single-value statement as user n (0 = anon); the error's SQLSTATE when it fails
create function pg_temp.run(p_who int, p_sql text) returns text language plpgsql as $$
declare v_out text;
begin
  perform set_config('request.jwt.claims', case when p_who = 0 then '' else json_build_object('sub', pg_temp.u(p_who), 'role', 'authenticated')::text end, true);
  execute format('set local role %I', case when p_who = 0 then 'anon' else 'authenticated' end);
  begin
    execute p_sql into v_out;
  exception when others then v_out := sqlstate;
  end;
  reset role;
  return v_out;
end $$;
create function pg_temp.rows(p_who int, p_table text) returns text language sql as $$ select pg_temp.run(p_who, format('select count(*)::text from public.%I', p_table)) $$;
-- the privileges a role holds on a table, as one string
create function pg_temp.privs(p_role text, p_table text) returns text language sql stable as $$
  select coalesce(string_agg(p, ',' order by p), '')
    from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
   where has_table_privilege(p_role, ('public.' || p_table)::regclass, p) $$;

-- ---- fixtures, as the privileged connection -----------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-apa-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 6) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active',   admin_classifications = array['hr']         where id = pg_temp.u(1);
update public.profiles set roles = array['admin'], status = 'active',   admin_classifications = array['operations'] where id = pg_temp.u(2);
update public.profiles set roles = array['admin'], status = 'active',   admin_classifications = array['materials']  where id = pg_temp.u(3);
update public.profiles set roles = array['guard'], status = 'active',   admin_classifications = array['hr']         where id = pg_temp.u(4);
update public.profiles set roles = array['guard'], status = 'active',   admin_classifications = '{}'               where id = pg_temp.u(5);
update public.profiles set roles = array['admin'], status = 'inactive', admin_classifications = array['hr']         where id = pg_temp.u(6);
delete from public.admin_section_restrictions where section_key = 'human-resources' and classification in ('hr', 'operations', 'materials');
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('operations', 'human-resources', 'write'), ('materials', 'human-resources', 'read');

insert into public.applicants (id, source, first_name, last_name, name_key, position, last_visit_date, created_at, updated_at)
  values (pg_temp.id(1), 'hr', 'Ana', 'Synthetic', 'ana|synthetic', 'security_guard', '2027-04-05', '2027-04-05 09:00+08', '2027-04-05 09:00+08');
insert into public.applicant_visits (id, applicant_id, visit_date, number, signed_up_at, updated_at)
  values (pg_temp.id(2), pg_temp.id(1), '2027-04-05', 1, '2027-04-05 09:00+08', '2027-04-05 09:00+08');
insert into public.applicant_interviews (visit_id, interviewer_id, training, created_at, updated_at)
  values (pg_temp.id(2), pg_temp.u(1), 'synthetic note', '2027-04-05 10:00+08', '2027-04-05 10:00+08');
insert into public.applicant_events (applicant_id, visit_id, kind, to_stage, at)
  values (pg_temp.id(1), pg_temp.id(2), 'created', 'new', '2027-04-05 09:00+08');
insert into public.applicant_daily_counts (count_date, stage, seen_count, open_count, counted_at)
  values ('2027-04-04', 'new', 0, 0, '2027-04-04 23:55+08');
insert into public.applicant_sessions (applicant_id, visit_id, token_hash, typed_first_name, created_at, last_used_at)
  values (pg_temp.id(1), pg_temp.id(2), 'synthetic-token-hash', 'Ana', '2027-04-05 09:00+08', '2027-04-05 09:00+08');
insert into public.applicant_hr_requests (request_id, actor_id, args_hash, applicant_id, visit_id, rev, at)
  values (pg_temp.id(3), pg_temp.u(1), 'synthetic-args-hash', pg_temp.id(1), pg_temp.id(2), 1, '2027-04-05 09:00+08');

-- ---- PRIVILEGES --------------------------------------------------------------------------------------------------------------
select is(pg_temp.privs('authenticated', 'applicants'), 'SELECT', 'applicants: a signed-in session may only read');
select is(pg_temp.privs('authenticated', 'applicant_visits'), 'SELECT', 'visits: a signed-in session may only read');
select is(pg_temp.privs('authenticated', 'applicant_interviews'), 'SELECT', 'interviews: a signed-in session may only read');
select is(pg_temp.privs('authenticated', 'applicant_events'), 'SELECT', 'events: a signed-in session may only read');
select is(pg_temp.privs('authenticated', 'applicant_daily_counts'), 'SELECT', 'daily counts: a signed-in session may only read');
select is(pg_temp.privs('authenticated', 'applicant_sessions'), '', 'phone sessions: no session right at all');
select is(pg_temp.privs('authenticated', 'applicant_hr_requests'), '', 'HR request keys: no session right at all');
select is(pg_temp.privs('authenticated', 'applicant_line_settings'), '', 'line settings (room code, screen key): no session right at all');
select is(
  (select coalesce(string_agg(t || ':' || pg_temp.privs('anon', t), ' '), '') from unnest(array['applicants', 'applicant_visits', 'applicant_interviews', 'applicant_events',
     'applicant_daily_counts', 'applicant_sessions', 'applicant_hr_requests', 'applicant_line_settings']) t where pg_temp.privs('anon', t) <> ''),
  '', 'anon holds nothing on any applicants table');
select is(
  pg_temp.run(1, $q$insert into public.applicants (source, first_name, last_name, name_key, position, created_at, updated_at)
                    values ('hr', 'B', 'C', 'b|c', 'office', now(), now()) returning 'written'$q$),
  '42501', 'even an HR admin cannot insert an applicant directly');

-- ---- HELPERS -----------------------------------------------------------------------------------------------------------------
select is(
  (select coalesce(string_agg(r || ' ' || p.proname, ', ' order by r, p.proname), '')
     from pg_proc p, unnest(array['anon', 'authenticated', 'service_role']) r
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('_applicant_clock', '_applicant_begin', '_applicant_day', '_applicant_cutoff', '_applicant_key', '_applicant_cell_key',
                        '_applicant_random', '_applicant_room_code', '_applicant_require_view', '_applicant_require_edit', '_applicant_take_number')
      and has_function_privilege(r, p.oid, 'EXECUTE')),
  '', 'no API role can run an internal applicants helper');
select ok((select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like '\_applicant\_%') >= 10, 'the helpers exist (the check above saw something)');

-- ---- READS -------------------------------------------------------------------------------------------------------------------
select is(pg_temp.rows(1, 'applicants'), '1', 'HR admin reads applicants');
select is(pg_temp.rows(1, 'applicant_visits') || pg_temp.rows(1, 'applicant_interviews') || pg_temp.rows(1, 'applicant_events') || pg_temp.rows(1, 'applicant_daily_counts'), '1111',
  'HR admin reads visits, interviews, events and counts');
select is(pg_temp.rows(2, 'applicants') || pg_temp.rows(2, 'applicant_visits') || pg_temp.rows(2, 'applicant_interviews') || pg_temp.rows(2, 'applicant_events') || pg_temp.rows(2, 'applicant_daily_counts'), '11111',
  'view-only reads all five');
select is(pg_temp.rows(3, 'applicants') || pg_temp.rows(3, 'applicant_visits') || pg_temp.rows(3, 'applicant_interviews') || pg_temp.rows(3, 'applicant_events') || pg_temp.rows(3, 'applicant_daily_counts'), '00000',
  'an admin barred from reading Human Resources sees no row, though writing is not barred');
select is(pg_temp.rows(4, 'applicants') || pg_temp.rows(4, 'applicant_visits') || pg_temp.rows(4, 'applicant_interviews') || pg_temp.rows(4, 'applicant_events') || pg_temp.rows(4, 'applicant_daily_counts'), '00000',
  'a guard carrying the HR classification sees no row');
select is(pg_temp.rows(5, 'applicants') || pg_temp.rows(5, 'applicant_visits') || pg_temp.rows(5, 'applicant_interviews') || pg_temp.rows(5, 'applicant_events') || pg_temp.rows(5, 'applicant_daily_counts'), '00000',
  'a guard sees no row');
select is(pg_temp.rows(6, 'applicants') || pg_temp.rows(6, 'applicant_visits') || pg_temp.rows(6, 'applicant_interviews') || pg_temp.rows(6, 'applicant_events') || pg_temp.rows(6, 'applicant_daily_counts'), '00000',
  'an inactive HR admin sees no row');
select is(pg_temp.rows(0, 'applicants'), '42501', 'anon cannot read applicants');
select is(pg_temp.rows(0, 'applicant_visits'), '42501', 'anon cannot read visits');
select is(pg_temp.rows(0, 'applicant_interviews'), '42501', 'anon cannot read interviews');
select is(pg_temp.rows(0, 'applicant_events'), '42501', 'anon cannot read events');
select is(pg_temp.rows(0, 'applicant_daily_counts'), '42501', 'anon cannot read counts');
select is(pg_temp.rows(1, 'applicant_sessions'), '42501', 'HR cannot read phone sessions');
select is(pg_temp.rows(1, 'applicant_hr_requests'), '42501', 'HR cannot read request keys');
select is(pg_temp.rows(1, 'applicant_line_settings'), '42501', 'HR cannot read the settings table (the code goes through a function)');
select is(pg_temp.rows(5, 'applicant_line_settings'), '42501', 'a guard cannot read the room code or screen key');
select is(pg_temp.run(0, $q$select public.can_view_admin_section('human-resources')::text$q$), '42501', 'anon cannot run can_view_admin_section');
select is((select count(*)::int from public.applicant_line_settings), 1, 'the migration leaves exactly one settings row');

-- ---- FUNCTIONS ---------------------------------------------------------------------------------------------------------------
-- Catches: a view-only account changes the line or reads the room code; an account barred from reading gets a person or the code back from
-- a write function; anyone else runs any HR function. Each row is the functions the caller was NOT refused (42501).
create temp table fns (name text, call text);
insert into fns values
  ('add_by_hr', $q$select public.applicant_add_by_hr(gen_random_uuid(), null, 'Added', 'Synthetic', null, 'office', true, 'v1', false)::text$q$),
  ('call_next', 'select public.applicant_call_next(1)::text'),
  ('call_one', format('select public.applicant_call_one(%L, 1, 2)::text', pg_temp.id(2))),
  ('line_move', format($q$select public.applicant_line_move(%L, 1, 'done')::text$q$, pg_temp.id(2))),
  ('set_stage', format($q$select public.applicant_set_stage(%L, 1, 'passed', null, null, null)::text$q$, pg_temp.id(1))),
  ('save_interview', format($q$select public.applicant_save_interview(%L, 0, 't', null, 'i', null, null)::text$q$, pg_temp.id(2))),
  ('update_details', format($q$select public.applicant_update_details(%L, 1, 'Ana', 'Synthetic', null, 'office')::text$q$, pg_temp.id(1))),
  ('settings_read', 'select public.applicant_line_settings_read()::text'),
  ('settings_save', 'select public.applicant_line_settings_save(1, 9, false, false)::text'),
  ('line_version', 'select public.applicant_line_version()::text'),
  ('employee_matches', format('select public.applicant_employee_matches(%L)::text', pg_temp.id(1))),
  ('find', 'select public.applicant_find(null, null, null, 10, 0)::text'),
  ('same_person', format('select public.applicant_same_person(%L)::text', pg_temp.id(1)));
create function pg_temp.admitted(p_who int) returns text language sql as $$
  select coalesce(string_agg(name, ',' order by name), '') from (select name, pg_temp.run(p_who, call) as got from fns) f where got is distinct from '42501' $$;

select is(pg_temp.admitted(2), 'employee_matches,find,line_version,same_person', 'view-only runs the reads and no write, and never gets the room code');
select is(pg_temp.admitted(3), '', 'an admin barred from reading runs none, though writing is not barred');
select is(pg_temp.admitted(4), '', 'a guard carrying the HR classification runs none');
select is(pg_temp.admitted(5), '', 'a guard runs none');
select is(pg_temp.admitted(6), '', 'an inactive HR admin runs none');
select is(pg_temp.admitted(0), '', 'anon runs none');
select is(pg_temp.admitted(1), 'add_by_hr,call_next,call_one,employee_matches,find,line_move,line_version,same_person,save_interview,set_stage,settings_read,settings_save,update_details',
  'HR admin runs all thirteen');

select * from finish();
rollback;
