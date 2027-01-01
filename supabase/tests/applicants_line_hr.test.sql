-- The Human Resources functions of the applicants line (migration 20270405100000_applicants_line.sql), called as the real session role
-- (`set local role authenticated` + request.jwt.claims). Run by `supabase test db`. Everything rolls back; synthetic fixtures only.
--
-- Each assertion names the failure it catches. Blocks: LINE (calling), STATUS (stage moves and their demands), PEOPLE (matching, notes,
-- corrections, searches), DIRECT CALLS (bad input answers a code, never a database error).
--
-- A call that writes is always its own statement, its answer kept in a temp table: a read in the same statement would see the state from
-- before the call.
--
-- Users: 1 HR admin · 2 second HR admin · 3 admin barred from reading Human Resources.
begin;
create extension if not exists pgtap with schema extensions;
select plan(82);

-- the clock: a fixed midday instant, moved by the `applicants.now` setting
create or replace function public._applicant_clock() returns timestamptz language sql volatile security definer set search_path = ''
as $$ select coalesce(nullif(current_setting('applicants.now', true), ''), '2027-04-05 12:00:00+08')::timestamptz $$;
create function pg_temp.at(p text) returns void language sql as $$ select set_config('applicants.now', p, true) $$;

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('a9120000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('a9120000-0000-4000-8000-000000000d' || lpad(n::text, 2, '0'))::uuid $$;
create function pg_temp.emp(n int) returns uuid language sql immutable as $$ select ('a9120000-0000-4000-8000-000000000e' || lpad(n::text, 2, '0'))::uuid $$;

-- one function call as user p_who (-1 = the server's service role); {"error": SQLSTATE} when it raises
create function pg_temp.call(p_who int, p_sql text) returns jsonb language plpgsql as $$
declare v_out jsonb;
begin
  perform set_config('request.jwt.claims', case when p_who < 0 then '{"role":"service_role"}'
    else json_build_object('sub', pg_temp.u(p_who), 'role', 'authenticated')::text end, true);
  execute format('set local role %I', case when p_who < 0 then 'service_role' else 'authenticated' end);
  begin
    execute p_sql into v_out;
  exception when others then v_out := jsonb_build_object('error', sqlstate);
  end;
  reset role;
  return v_out;
end $$;
create function pg_temp.hr(p_sql text) returns jsonb language sql as $$ select pg_temp.call(1, p_sql) $$;
-- result code, or code:number / code:flag for the answers that carry one
create function pg_temp.code(j jsonb) returns text language sql immutable as $$ select coalesce(j ->> 'result', j ->> 'error') $$;

create function pg_temp.add(p_first text, p_last text, p_cell text default null, p_position text default 'security_guard',
                            p_force boolean default false, p_existing uuid default null, p_request uuid default null, p_who int default 1) returns jsonb language sql as $$
  select pg_temp.call(p_who, format('select public.applicant_add_by_hr(%L, %L, %L, %L, %L, %L, true, %L, %L)',
    coalesce(p_request, gen_random_uuid()), p_existing, p_first, p_last, p_cell, p_position, 'synthetic-v1', p_force)) $$;
create function pg_temp.app(p_first text) returns uuid language sql stable as $$ select id from public.applicants where first_name = p_first order by created_at, id limit 1 $$;
create function pg_temp.rev(p_first text) returns int language sql stable as $$ select rev from public.applicants where id = pg_temp.app(p_first) $$;
create function pg_temp.stage(p_first text) returns text language sql stable as $$ select stage from public.applicants where id = pg_temp.app(p_first) $$;
-- the person's latest visit
create function pg_temp.vis(p_first text) returns uuid language sql stable as $$
  select id from public.applicant_visits where applicant_id = pg_temp.app(p_first) order by visit_date desc limit 1 $$;
create function pg_temp.line(p_first text) returns text language sql stable as $$ select line_state from public.applicant_visits where id = pg_temp.vis(p_first) $$;
create function pg_temp.next(p_table int) returns jsonb language sql as $$ select pg_temp.hr(format('select public.applicant_call_next(%s)', p_table)) $$;
create function pg_temp.one(p_first text, p_table int) returns jsonb language sql as $$
  select pg_temp.hr(format('select public.applicant_call_one(%L, %s, %s)', pg_temp.vis(p_first), pg_temp.rev(p_first), p_table)) $$;
create function pg_temp.move(p_first text, p_to text, p_second boolean default false) returns jsonb language sql as $$
  select pg_temp.hr(format('select public.applicant_line_move(%L, %s, %L, %L)', pg_temp.vis(p_first), pg_temp.rev(p_first), p_to, p_second)) $$;
create function pg_temp.set(p_first text, p_to text, p_reason text default null, p_lacking text default null, p_det uuid default null,
                            p_rev int default null, p_who int default 1) returns jsonb language sql as $$
  select pg_temp.call(p_who, format('select public.applicant_set_stage(%L, %s, %L, %L, %L::text[], %L)',
    pg_temp.app(p_first), coalesce(p_rev, pg_temp.rev(p_first)), p_to, p_reason, p_lacking, p_det)) $$;
create function pg_temp.note(p_first text, p_rev int, p_text text, p_who int default 1) returns jsonb language sql as $$
  select pg_temp.call(p_who, format('select public.applicant_save_interview(%L, %s, %L, %L::text[], %L, %L, true)',
    pg_temp.vis(p_first), p_rev, p_text, '{guard duties}', 'synthetic impression', 'pass')) $$;
create function pg_temp.fix(p_first text, p_new_first text, p_new_last text, p_cell text, p_position text) returns jsonb language sql as $$
  select pg_temp.hr(format('select public.applicant_update_details(%L, %s, %L, %L, %L, %L)',
    pg_temp.app(p_first), pg_temp.rev(p_first), p_new_first, p_new_last, p_cell, p_position)) $$;
create function pg_temp.events(p_first text) returns int language sql stable as $$ select count(*)::int from public.applicant_events where applicant_id = pg_temp.app(p_first) $$;

-- ---- fixtures, as the privileged connection -----------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-aph-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 3) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['hr']        where id in (pg_temp.u(1), pg_temp.u(2));
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['materials'] where id = pg_temp.u(3);
delete from public.admin_section_restrictions where section_key = 'human-resources' and classification in ('hr', 'materials');
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('materials', 'human-resources', 'read');
insert into public.detachments (id, name, area, city, status, start_date) values
  (pg_temp.d(1), 'pgTAP APH Open Site',   'NCR', 'Pgtap City', 'operational',    '2025-01-01'),
  (pg_temp.d(2), 'pgTAP APH Single Post', 'NCR', 'Pgtap City', 'single_post',    '2025-01-01');
insert into public.detachments (id, name, area, city, status, start_date, end_date) values
  (pg_temp.d(3), 'pgTAP APH Closed Site', 'NCR', 'Pgtap City', 'terminated', '2025-01-01', '2026-10-31');

-- ---- LINE (Monday 2027-04-05) -------------------------------------------------------------------------------------------------
select pg_temp.add('Ana', 'Lineone'), pg_temp.add('Ben', 'Linetwo'), pg_temp.add('Carla', 'Linethree'), pg_temp.add('Dario', 'Linefour');
select is((select string_agg(number::text, ',' order by number) from public.applicant_visits), '1,2,3,4', 'four people added by HR take numbers 1 to 4');

select is(pg_temp.next(1) ->> 'number', '1', 'call next takes the lowest waiting number');
select is(pg_temp.code(pg_temp.next(1)) || ':' || (pg_temp.next(1) ->> 'number'), 'table_busy:1', 'a busy table is not given a second person, and the answer names who is there');
select pg_temp.one('Ben', 2);
select pg_temp.move('Ben', 'not_here');
select is(pg_temp.next(2) ->> 'number', '3', 'call next skips a person marked not here');
select pg_temp.at('2027-04-05 12:01:00+08');
create temp table again_call as select pg_temp.one('Carla', 2) as j;
select is((select pg_temp.code(j) from again_call) || ':' || (select (called_at = '2027-04-05 12:01:00+08')::text from public.applicant_visits where id = pg_temp.vis('Carla')),
  'ok:true', 'call again at the same table renews the called time');
select is(pg_temp.code(pg_temp.one('Carla', 3)), 'not_allowed', 'a called person cannot be called to a second table');
select pg_temp.move('Ana', 'with_interviewer');
select pg_temp.move('Ana', 'waiting', true);
select is(pg_temp.next(1) ->> 'number', '4', 'a second-interview person is not sent back to the table they came from');
select pg_temp.move('Dario', 'done');
select is(pg_temp.code(pg_temp.next(1)) || ':' || (pg_temp.next(1) ->> 'skipped_second_interview'), 'no_one_waiting:1', 'the table is told a second-interview person was skipped');
select pg_temp.move('Carla', 'done');
select is(pg_temp.next(2) ->> 'number', '1', 'another table gets the second-interview person');
select is(pg_temp.code(pg_temp.next(10)), 'bad_table', 'a table above the table count is refused');
select is((select pg_temp.code(j) || ':' || (j ->> 'number')
             from pg_temp.hr(format('select public.applicant_line_settings_save(%s, 1, false, false)', (select rev from public.applicant_line_settings))) j),
  'table_in_use:1', 'the table count cannot drop below a busy table');

select pg_temp.at('2027-04-05 23:55:00+08');
create temp table late_next as select pg_temp.next(3) as j;
create temp table late_one as select pg_temp.one('Ben', 3) as j;
create temp table late_move as select pg_temp.move('Ana', 'done') as j;
select is((select pg_temp.code(j) from late_next) || ',' || (select pg_temp.code(j) from late_one) || ',' || (select pg_temp.code(j) from late_move),
  'closed,closed,closed', 'from 23:55 nobody is called and no line changes');

select pg_temp.at('2027-04-06 12:00:00+08');
select is(pg_temp.code(pg_temp.one('Ben', 3)), 'not_today', 'yesterday''s visit cannot be called');

select pg_temp.add('Fay', 'Failcase');
select pg_temp.set('Fay', 'failed', 'synthetic reason');
select is(pg_temp.line('Fay'), 'done', 'setting a status ends today''s open visit');
select is(pg_temp.code(pg_temp.move('Fay', 'waiting')), 'not_allowed', 'a failed person cannot be put back in line');
select pg_temp.set('Fay', 'new', 'synthetic reason');
select is(pg_temp.code(pg_temp.move('Fay', 'waiting')), 'ok', 'once reopened they can be put back in line');

-- ---- STATUS (Wednesday 2027-04-07) --------------------------------------------------------------------------------------------
select pg_temp.at('2027-04-07 12:00:00+08');
select pg_temp.add('Stat', 'Matrix');
create function pg_temp.matrix() returns text language plpgsql as $$
declare
  v_keys text[] := array['new', 'requirement_completion', 'returned', 'passed', 'endorsed', 'failed', 'backout'];
  v_allowed text[] := array[
    'new>requirement_completion', 'new>passed', 'new>failed', 'new>backout',
    'requirement_completion>requirement_completion', 'requirement_completion>passed', 'requirement_completion>failed', 'requirement_completion>backout',
    'returned>requirement_completion', 'returned>passed', 'returned>failed', 'returned>backout',
    'passed>endorsed', 'passed>requirement_completion', 'passed>failed', 'passed>backout',
    'endorsed>passed', 'endorsed>backout',
    'failed>passed', 'failed>new',
    'backout>passed', 'backout>new'];
  f text; t text; v_got text; v_want text; v_wrong text := '';
begin
  foreach f in array v_keys loop
    foreach t in array v_keys loop
      update public.applicants set stage = f, lacking = '{}', proposed_post = null where id = pg_temp.app('Stat');
      v_got := pg_temp.code(pg_temp.set('Stat', t, 'synthetic reason', '{drug_test}', pg_temp.d(1)));
      v_want := case when (f || '>' || t) = any (v_allowed) then 'ok' else 'not_allowed' end;
      if v_got is distinct from v_want then v_wrong := v_wrong || f || '>' || t || '=' || coalesce(v_got, 'null') || ' '; end if;
    end loop;
  end loop;
  return v_wrong;
end $$;
select is(pg_temp.matrix(), '', 'of the 49 stage pairs exactly the listed 22 are allowed, the rest answer not_allowed');

update public.applicants set stage = 'new', lacking = '{}', proposed_post = null where id = pg_temp.app('Stat');
select is(pg_temp.code(pg_temp.set('Stat', 'failed')), 'reason_required', 'failing someone needs a reason');
select is(pg_temp.code(pg_temp.set('Stat', 'backout', '   ')), 'reason_required', 'backing someone out needs a reason, blanks are none');
select is(pg_temp.code(pg_temp.set('Stat', 'backout', E' \t\n' || chr(160))), 'reason_required',
  'a reason of only tabs, line breaks and no-break spaces would be saved as a blank reason');
update public.applicants set stage = 'failed' where id = pg_temp.app('Stat');
select is(pg_temp.code(pg_temp.set('Stat', 'passed')), 'reason_required', 'undoing Failed needs a reason');
update public.applicants set stage = 'backout' where id = pg_temp.app('Stat');
select is(pg_temp.code(pg_temp.set('Stat', 'new')), 'reason_required', 'undoing Backout needs a reason');
update public.applicants set stage = 'endorsed' where id = pg_temp.app('Stat');
select is(pg_temp.code(pg_temp.set('Stat', 'passed')), 'reason_required', 'taking back an endorsement needs a reason');
update public.applicants set stage = 'new' where id = pg_temp.app('Stat');
select is(pg_temp.code(pg_temp.set('Stat', 'requirement_completion', null, '{}')), 'lacking_required', 'Requirement completion needs at least one lacking paper');

update public.applicants set stage = 'passed' where id = pg_temp.app('Stat');
select is(pg_temp.code(pg_temp.set('Stat', 'endorsed')), 'post_required', 'endorsing needs a site');
select is(pg_temp.code(pg_temp.set('Stat', 'endorsed', null, null, pg_temp.d(3))), 'bad_post', 'a terminated site cannot be the proposed post');
update public.applicants set position = 'office' where id = pg_temp.app('Stat');
select is(pg_temp.code(pg_temp.set('Stat', 'endorsed', null, null, pg_temp.d(1))), 'not_allowed', 'an office applicant cannot be endorsed to a site');
update public.applicants set position = 'supervisor' where id = pg_temp.app('Stat');
select pg_temp.set('Stat', 'endorsed', null, null, pg_temp.d(2));
select is((select stage || ':' || proposed_post from public.applicants where id = pg_temp.app('Stat')), 'endorsed:pgTAP APH Single Post', 'endorsing saves the site name');
select pg_temp.set('Stat', 'passed', 'synthetic reason');
select is((select coalesce(proposed_post, 'none') from public.applicants where id = pg_temp.app('Stat'))
  || '|' || (select proposed_post from public.applicant_events where applicant_id = pg_temp.app('Stat') and to_stage = 'endorsed' order by id desc limit 1),
  'none|pgTAP APH Single Post', 'leaving Endorsed clears the post, the history keeps it');

select pg_temp.add('Gina', 'Stale');
create temp table stale as select pg_temp.rev('Gina') as rev, pg_temp.events('Gina') as events;
create temp table old_rev as select pg_temp.set('Gina', 'passed', null, null, null, (select rev - 1 from stale)) as j;
select is((select pg_temp.code(j) from old_rev) || ':' || (pg_temp.events('Gina') - (select events from stale)),
  'changed:0', 'an old rev answers changed and writes no history');
select pg_temp.set('Gina', 'requirement_completion', null, '{nbi_clearance}');
update stale set rev = pg_temp.rev('Gina');
select pg_temp.set('Gina', 'requirement_completion', null, '{drug_test}', null, null, 2);
select is(pg_temp.code(pg_temp.set('Gina', 'passed', null, null, null, (select rev from stale))), 'changed',
  'a lacking list changed by someone else makes an older dialog stale');

select pg_temp.add('Hana', 'Comesback');
update stale set rev = pg_temp.rev('Hana');
select pg_temp.add('Jo', 'Reopen');
select pg_temp.set('Jo', 'failed', 'synthetic reason');
select pg_temp.at('2027-04-08 12:00:00+08');
select pg_temp.add('Hana', 'Comesback', null, 'security_guard', false, pg_temp.app('Hana'));
select is(pg_temp.code(pg_temp.set('Hana', 'passed', null, null, null, (select rev from stale))), 'changed',
  'a new visit alone makes a dialog opened yesterday stale');
select pg_temp.add('Jo', 'Reopen', null, 'security_guard', false, pg_temp.app('Jo'));
select pg_temp.set('Jo', 'new', 'synthetic reason');
select is(pg_temp.line('Jo'), 'waiting', 'reopening to New leaves today''s visit in line');
select pg_temp.at('2027-04-08 23:56:00+08');
create temp table late_set as select pg_temp.set('Jo', 'passed') as j;
select is((select pg_temp.code(j) from late_set) || ':' || pg_temp.line('Jo'), 'ok:waiting', 'after 23:55 a status is saved but the visit is left alone');

-- ---- PEOPLE (Friday 2027-04-09) -----------------------------------------------------------------------------------------------
select pg_temp.at('2027-04-09 12:00:00+08');
select pg_temp.add('Kim', 'Samename');
select is((select pg_temp.code(j) || ':' || (j ->> 'can_add_new') from pg_temp.add('Kim', 'Samename') j), 'exists:true', 'the same name without a cell number asks HR');
select pg_temp.add('Kim', 'Samename', null, 'security_guard', true);
select is((select count(*)::int from public.applicants where name_key = 'kim|samename'), 2, 'two same-name people stay two when HR says so');

create temp table req as select pg_temp.add('Lou', 'Retry', null, 'office', false, null, pg_temp.d(9)) as first_answer;
select is(pg_temp.add('Lou', 'Retry', null, 'office', false, null, pg_temp.d(9)), (select first_answer from req), 'the same request id twice gives the same answer');
select is((select count(*)::int from public.applicants where name_key = 'lou|retry'), 1, 'and adds one person');
select pg_temp.set('Lou', 'passed');
create temp table req_late as select pg_temp.add('Lou', 'Retry', null, 'office', false, null, pg_temp.d(9)) as answer;
select is((select answer from req_late), (select first_answer from req),
  'a retry after someone else changed the person gives the first rev, so the retrying screen is told "changed"');

update public.applicant_line_settings set code = '1234', code_day = '2027-04-09';
select pg_temp.call(-1, $q$select public.applicant_register('Lea', 'Phonefirst', '09000000021', 'security_guard', 'synthetic-v1', '1234', 'pgtap-aph-token')$q$);
create temp table lea as select pg_temp.add('Lea', 'Phonefirst', '09000000021', 'security_guard', false, pg_temp.app('Lea'), pg_temp.d(8)) as first_answer;
select is((select first_answer ->> 'number' from lea), (select number::text from public.applicant_visits where applicant_id = pg_temp.app('Lea')),
  'HR adding a person who signed up by phone gets the number they already hold');
select is(pg_temp.add('Lea', 'Phonefirst', '09000000021', 'security_guard', false, pg_temp.app('Lea'), pg_temp.d(8)), (select first_answer from lea),
  'the retry of that add gives the same answer');
select pg_temp.at('2027-04-10 12:00:00+08');
select is(pg_temp.add('Lea', 'Phonefirst', '09000000021', 'security_guard', false, pg_temp.app('Lea'), pg_temp.d(8)), (select first_answer from lea),
  'a retry the next day still gives the first answer');
select is((select count(*)::int from public.applicant_visits where applicant_id = pg_temp.app('Lea')), 1, 'and takes no new number');
select is(pg_temp.code(pg_temp.add('Lea', 'Phonefirst', '09000000022', 'security_guard', false, pg_temp.app('Lea'), pg_temp.d(8))), 'invalid',
  'the same request id with other details is refused');
select is(pg_temp.code(pg_temp.add('Lea', 'Phonefirst', '09000000021', 'security_guard', false, pg_temp.app('Lea'), pg_temp.d(8), 2)), 'invalid',
  'another HR user cannot replay someone''s request id');

select is((select pg_temp.code(j) || ':' || (j ->> 'can_add_new') from pg_temp.add('LEA', 'Phonefirst', '0900 000 0021') j), 'exists:false',
  'an exact name and cell match is never reused silently');
select is((select pg_temp.code(j) || ':' || (j ->> 'can_add_new') from pg_temp.add('Lea', 'Phonefirst', '09000000021', 'security_guard', true) j), 'exists:false',
  'add as new on an exact match answers exists, not a unique-key error');

select pg_temp.add('Mia', 'Moved', '09000000031');
create temp table moved as select pg_temp.app('Mia') as id;
select pg_temp.fix('Mia', 'Mira', 'Moved', '09000000032', 'security_guard');
select is(pg_temp.code(pg_temp.add('Mia', 'Moved', '09000000031', 'security_guard', false, (select id from moved))), 'changed',
  'a chosen person who no longer matches is not reused');
select pg_temp.add('Noa', 'Relative', '09000000032');
create temp table onto as select pg_temp.fix('Noa', 'Mira', 'Moved', '09000000032', 'security_guard') as j;
select is((select pg_temp.code(j) || ':' || ((j ->> 'applicant_id')::uuid = (select id from moved))::text from onto),
  'already_exists:true', 'correcting a name onto an existing person is refused and names them');
select is((select string_agg(x ->> 'name', ',') from jsonb_array_elements(pg_temp.hr(format('select public.applicant_same_person(%L)', pg_temp.app('Noa'))) -> 'rows') x),
  'Mira Moved', 'HR is shown the other person with the same cell number');

create temp table ver as select pg_temp.hr('select public.applicant_line_version()') ->> 'version' as v;
select pg_temp.note('Noa', 0, 'first note');
select isnt(pg_temp.hr('select public.applicant_line_version()') ->> 'version', (select v from ver), 'saved interview notes change the line version');
update ver set v = pg_temp.hr('select public.applicant_line_version()') ->> 'version';
select is(pg_temp.note('Noa', 1, 'second note') ->> 'rev', '2', 'an interviewer updates their own notes');
select is(pg_temp.code(pg_temp.note('Noa', 1, 'stale tab')) || ',' || pg_temp.code(pg_temp.note('Noa', 0, 'new tab')), 'changed,changed',
  'a second tab cannot overwrite notes it did not load');
select is((select training from public.applicant_interviews where visit_id = pg_temp.vis('Noa') and interviewer_id = pg_temp.u(1)), 'second note', 'the saved notes are the last accepted ones');
update stale set rev = pg_temp.rev('Noa');
select pg_temp.note('Noa', 0, 'other interviewer', 2);
select is(pg_temp.code(pg_temp.set('Noa', 'passed', null, null, null, (select rev from stale))), 'ok', 'saving notes then Passed works: notes do not move the person''s rev');
select pg_temp.one('Mira', 4);
update ver set v = pg_temp.hr('select public.applicant_line_version()') ->> 'version';
select pg_temp.add('Pia', 'Caller');
select isnt(pg_temp.hr('select public.applicant_line_version()') ->> 'version', (select v from ver), 'a new person in line changes the line version');

create temp table kept as select (select count(*) from public.applicant_visits) as visits, (select count(*) from public.applicant_events) as events;
delete from auth.users where id = pg_temp.u(2);
select is((select count(*)::int from public.applicant_interviews where training = 'other interviewer' and interviewer_id is null)
  || ':' || ((select count(*) from public.applicant_visits) = (select visits from kept))::text || ':' || ((select count(*) from public.applicant_events) = (select events from kept))::text,
  '1:true:true', 'deleting an interviewer''s account keeps their notes, the visits and the history');

select pg_temp.add('Gus', 'Endorsed');
select pg_temp.set('Gus', 'passed');
select pg_temp.set('Gus', 'endorsed', null, null, pg_temp.d(1));
select is(pg_temp.code(pg_temp.fix('Gus', 'Gus', 'Endorsed', null, 'office')), 'not_allowed', 'an endorsed guard cannot be changed to office');

insert into public.employees (id, employee_type, status, linked_user_ids, full_name, contact_number) values
  (pg_temp.emp(1), 'guard', 'resigned', '{}', 'Married-Name, Rosa', '0900 000 0041');
insert into public.employees (id, employee_type, status, linked_user_ids, full_name)
select pg_temp.emp(n), 'guard', 'resigned', '{}', 'Sampleson, Person ' || chr(64 + n - 9) from generate_series(10, 34) n;
insert into public.employees (id, employee_type, status, linked_user_ids, full_name) values
  (pg_temp.emp(99), 'guard', 'resigned', '{}', 'SAMPLESON, Rosa M.');
select pg_temp.add('Rosa', 'Sampleson', '09000000041');
select is(
  (select string_agg((x ->> 'why') || '=' || (x ->> 'employee_id'), ',' order by ord)
     from jsonb_array_elements(pg_temp.hr(format('select public.applicant_employee_matches(%L)', pg_temp.app('Rosa'))) -> 'rows') with ordinality as t(x, ord)),
  'cell=' || pg_temp.emp(1) || ',name=' || pg_temp.emp(99),
  'a former employee is found by cell under a married name, and by name even far down a common surname');

select pg_temp.add('50%_', 'Literal');
select pg_temp.add('50X', 'Literal');
select is((select (j ->> 'total') || ':' || (j -> 'rows' -> 0 ->> 'name') from pg_temp.hr($q$select public.applicant_find('50%_', null, null, 10, 0)$q$) j),
  '1:50%_ Literal', 'search treats % and _ as plain text');
select is((select j ->> 'total' from pg_temp.hr($q$select public.applicant_find('000000041', array['new'], null, 10, 0)$q$) j), '1', 'search finds a person by part of the cell number');
select is(pg_temp.code(pg_temp.call(3, $q$select public.applicant_find(null, null, null, 10, 0)$q$)), '42501', 'search refuses a caller barred from reading Human Resources');

create temp table st as select pg_temp.hr('select public.applicant_line_settings_read()') as j;
select is((select (j ->> 'table_count') || ':' || length(j ->> 'screen_key') || ':' || length(j ->> 'code') from st), '9:8:4', 'HR reads the table count, the screen key and today''s code');
create temp table saved as select pg_temp.hr(format('select public.applicant_line_settings_save(%s, 12, true, true)', (select j ->> 'rev' from st))) as j;
select is((select (j ->> 'table_count') || ':' || ((j ->> 'screen_key') <> (select j ->> 'screen_key' from st))::text || ':' || ((j ->> 'code') <> (select j ->> 'code' from st))::text
             from saved),
  '12:true:true', 'saving can set the table count and make a new screen key and a new code');
create temp table stale_save as select pg_temp.hr(format('select public.applicant_line_settings_save(%s, 9, false, true)', (select j ->> 'rev' from st))) as j;
select is((select pg_temp.code(j) from stale_save)
  || (select ':' || s.table_count || ':' || (s.code = (select j ->> 'code' from saved))::text || ':' || (s.rev::text = (select j ->> 'rev' from saved))::text
        from public.applicant_line_settings s),
  'changed:12:true:true', 'a dialog loaded before another save must not put the old table count back, and a save returns the rev it left');

-- ---- SECOND INTERVIEW AFTER A NO-SHOW (Monday 2027-04-12) ---------------------------------------------------------------------
select pg_temp.at('2027-04-12 12:00:00+08');
select pg_temp.add('Sol', 'Noshow');
select pg_temp.next(1);
select pg_temp.move('Sol', 'with_interviewer');
select pg_temp.move('Sol', 'waiting', true);
select pg_temp.next(2);
select pg_temp.move('Sol', 'not_here');
select pg_temp.move('Sol', 'waiting');
create temp table first_table as select pg_temp.next(1) as j;
select is((select pg_temp.code(j) || ':' || coalesce(j ->> 'skipped_second_interview', '') from first_table), 'no_one_waiting:1',
  'a no-show at the second table must not be handed back to the first interviewer');
select is(pg_temp.next(2) ->> 'number', '1', 'the table that found them absent did not interview them and still takes them');
select pg_temp.move('Sol', 'with_interviewer');
select pg_temp.move('Sol', 'waiting');
select is(pg_temp.next(2) ->> 'number', '1', 'a plain back in line after an interview ends the second-interview routing');

select pg_temp.at('2027-04-13 12:00:00+08');
select pg_temp.add('Uri', 'Undone');
select pg_temp.next(1);
select pg_temp.move('Uri', 'with_interviewer');
select pg_temp.move('Uri', 'waiting', true);
select pg_temp.next(2);
select pg_temp.move('Uri', 'waiting');
create temp table undone_first as select pg_temp.next(1) as j;
select is((select pg_temp.code(j) || ':' || coalesce(j ->> 'skipped_second_interview', '') from undone_first), 'no_one_waiting:1',
  'an undone second call must not hand the person back to the first interviewer');
select is(pg_temp.next(2) ->> 'number', '1', 'the table whose call was undone still takes them');

select pg_temp.at('2027-04-14 12:00:00+08');
select pg_temp.add('Vic', 'Midcall');
select pg_temp.next(1);
select pg_temp.move('Vic', 'with_interviewer');
select pg_temp.move('Vic', 'waiting', true);
select pg_temp.next(2);
select pg_temp.set('Vic', 'requirement_completion', null, '{drug_test}');
select pg_temp.move('Vic', 'waiting', true);
create temp table status_second as select pg_temp.next(2) as j;
select is((select pg_temp.code(j) || ':' || coalesce(j ->> 'skipped_second_interview', '') from status_second), 'no_one_waiting:1',
  'a second interview ended by a status from called must keep the person away from that table');

select pg_temp.at('2027-04-15 12:00:00+08');
select pg_temp.add('Wen', 'Absent');
select pg_temp.next(1);
select pg_temp.move('Wen', 'with_interviewer');
select pg_temp.move('Wen', 'waiting');
select pg_temp.next(2);
select pg_temp.move('Wen', 'not_here');
select pg_temp.set('Wen', 'requirement_completion', null, '{drug_test}');
select pg_temp.move('Wen', 'waiting', true);
create temp table done_first as select pg_temp.next(1) as j;
select is((select pg_temp.code(j) || ':' || coalesce(j ->> 'skipped_second_interview', '') from done_first), 'no_one_waiting:1',
  'a second interview asked from done must not overwrite the interviewer with a table they never sat at');
select is(pg_temp.next(2) ->> 'number', '1', 'the table they never sat at may take them');

select pg_temp.at('2027-04-16 12:00:00+08');
select pg_temp.add('Xan', 'Repeat');
select pg_temp.next(1);
select pg_temp.move('Xan', 'with_interviewer');
select pg_temp.move('Xan', 'waiting', true);
select pg_temp.next(2);
select pg_temp.move('Xan', 'waiting', true);
create temp table repeat_second as select pg_temp.next(2) as j;
select is((select pg_temp.code(j) || ':' || coalesce(j ->> 'skipped_second_interview', '') from repeat_second), 'no_one_waiting:1',
  'a second interview asked again from called must not hand the person back to the table that just saw them');
select is(pg_temp.next(1) ->> 'number', '1', 'after a repeat request the earlier table may take them');

-- ---- DIRECT CALLS -------------------------------------------------------------------------------------------------------------
select is(
  concat_ws(',',
    pg_temp.code(pg_temp.hr($q$select public.applicant_add_by_hr(null, null, 'A', 'B', null, 'office', true, 'v', false)$q$)),
    pg_temp.code(pg_temp.hr($q$select public.applicant_call_next(null)$q$)),
    pg_temp.code(pg_temp.hr($q$select public.applicant_call_one(null, 1, 1)$q$)),
    pg_temp.code(pg_temp.hr($q$select public.applicant_line_move(null, 1, 'done')$q$)),
    pg_temp.code(pg_temp.hr($q$select public.applicant_set_stage(null, 1, 'passed', null, null, null)$q$)),
    pg_temp.code(pg_temp.hr($q$select public.applicant_save_interview(null, 0, null, null, null, null, null)$q$)),
    pg_temp.code(pg_temp.hr($q$select public.applicant_update_details(null, 1, 'A', 'B', null, 'office')$q$)),
    pg_temp.code(pg_temp.hr($q$select public.applicant_line_settings_save(1, null, false, false)$q$)),
    pg_temp.code(pg_temp.hr($q$select public.applicant_line_settings_save(null, 9, false, false)$q$)),
    pg_temp.code(pg_temp.hr($q$select public.applicant_employee_matches(null)$q$)),
    pg_temp.code(pg_temp.hr($q$select public.applicant_same_person(null)$q$)),
    pg_temp.code(pg_temp.hr($q$select public.applicant_call_one(gen_random_uuid(), 1, 1)$q$))),
  'invalid,invalid,invalid,invalid,invalid,invalid,invalid,invalid,invalid,invalid,invalid,invalid',
  'a missing row or argument answers invalid from every function');
select is(pg_temp.code(pg_temp.set('Rosa', 'requirement_completion', null, '{drivers_license}')), 'invalid', 'an unknown lacking key answers invalid');
select is(pg_temp.code(pg_temp.next(0)), 'bad_table', 'table 0 answers bad_table');
select is(pg_temp.code(pg_temp.hr($q$select public.applicant_add_by_hr(gen_random_uuid(), null, 'No', 'Consent', null, 'office', true, ' ', false)$q$)), 'invalid',
  'an empty consent version answers invalid');
select is(pg_temp.code(pg_temp.hr($q$select public.applicant_add_by_hr(gen_random_uuid(), null, 'No', 'Consent', null, 'office', true, E'\t', false)$q$)), 'invalid',
  'a consent version of only a tab would be recorded as consent');
select is(pg_temp.code(pg_temp.hr(format($q$select public.applicant_save_interview(%L, 0, null, '{{x}}'::text[], null, null, null)$q$, pg_temp.vis('Rosa')))), 'invalid',
  'a nested subject list answers a code, never a database error');
select is(pg_temp.code(pg_temp.add('No', 'Cellshape', '12345')) || ',' || pg_temp.code(pg_temp.add('---', 'Nokey')), 'bad_cell,bad_name', 'a wrong cell number and an empty name are named');

select * from finish();
rollback;
