-- The public side of the applicants line and the nightly close (migration 20270405100000_applicants_line.sql). The six functions are called
-- as the server's service role; HR steps as a real HR session. Run by `supabase test db`. Everything rolls back; synthetic fixtures only.
--
-- Each assertion names the failure it catches. Blocks: SIGN-UP, DAYS (the 23:55 end of day, returning people), STOP (the paused switch),
-- CLOSE (the nightly counts), RIGHTS. Dates: Monday 2027-04-05 onwards.
--
-- A call that writes is always its own statement, its answer kept in a temp table: a read in the same statement would see the state from
-- before the call.
begin;
create extension if not exists pgtap with schema extensions;
select plan(47);

create or replace function public._applicant_clock() returns timestamptz language sql volatile security definer set search_path = ''
as $$ select coalesce(nullif(current_setting('applicants.now', true), ''), '2027-04-05 12:00:00+08')::timestamptz $$;
create function pg_temp.at(p text) returns void language sql as $$ select set_config('applicants.now', p, true) $$;

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('a9130000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid $$;
create temp table replies (r jsonb);
-- one function call as user p_who (-1 = the server's service role, 0 = anon); {"error": SQLSTATE} when it raises
create function pg_temp.call(p_who int, p_sql text) returns jsonb language plpgsql as $$
declare v_out jsonb;
begin
  perform set_config('request.jwt.claims', case when p_who < 0 then '{"role":"service_role"}' when p_who = 0 then ''
    else json_build_object('sub', pg_temp.u(p_who), 'role', 'authenticated')::text end, true);
  execute format('set local role %I', case when p_who < 0 then 'service_role' when p_who = 0 then 'anon' else 'authenticated' end);
  begin
    execute p_sql into v_out;
  exception when others then v_out := jsonb_build_object('error', sqlstate);
  end;
  reset role;
  if p_who < 0 and v_out is not null then insert into replies values (v_out); end if;
  return v_out;
end $$;
create function pg_temp.code(j jsonb) returns text language sql immutable as $$ select coalesce(j ->> 'result', j ->> 'error') $$;
create function pg_temp.screen() returns jsonb language sql as $$
  select pg_temp.call(-1, format('select public.applicant_screen_state(%L)', (select screen_key from public.applicant_line_settings))) $$;
create function pg_temp.today_code() returns text language sql as $$ select pg_temp.screen() ->> 'code' $$;
create function pg_temp.reg(p_first text, p_last text, p_cell text, p_token text, p_code text default null) returns jsonb language plpgsql as $$
declare v_code text := coalesce(p_code, pg_temp.today_code());
begin
  return pg_temp.call(-1, format('select public.applicant_register(%L, %L, %L, %L, %L, %L, %L)', p_first, p_last, p_cell, 'security_guard', 'synthetic-v1', v_code, p_token));
end $$;
create function pg_temp.take(p_token text, p_code text default null) returns jsonb language plpgsql as $$
declare v_code text := coalesce(p_code, pg_temp.today_code());
begin
  return pg_temp.call(-1, format('select public.applicant_take_number(%L, %L)', p_token, v_code));
end $$;
create function pg_temp.state(p_token text) returns jsonb language sql as $$ select pg_temp.call(-1, format('select public.applicant_line_state(%L)', p_token)) $$;
create function pg_temp.sid(p_token text) returns text language plpgsql as $$
declare v_id uuid;
begin
  set local role service_role;
  v_id := public.applicant_session_id(p_token);
  reset role;
  return v_id::text;
end $$;
create function pg_temp.close() returns int language plpgsql as $$
declare v_n int;
begin
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  set local role service_role;
  v_n := public.applicants_day_close();
  reset role;
  return v_n;
end $$;
create function pg_temp.add(p_first text, p_last text, p_existing uuid default null, p_request uuid default null) returns jsonb language sql as $$
  select pg_temp.call(1, format('select public.applicant_add_by_hr(%L, %L, %L, %L, null, %L, true, %L)',
    coalesce(p_request, gen_random_uuid()), p_existing, p_first, p_last, 'security_guard', 'synthetic-v1')) $$;
create function pg_temp.app(p_first text) returns uuid language sql stable as $$ select id from public.applicants where first_name = p_first order by created_at, id limit 1 $$;
create function pg_temp.vis(p_first text, p_day date default null) returns uuid language sql stable as $$
  select id from public.applicant_visits where applicant_id = pg_temp.app(p_first) and (p_day is null or visit_date = p_day) order by visit_date desc limit 1 $$;
create function pg_temp.set(p_first text, p_to text) returns jsonb language sql as $$
  select pg_temp.call(1, format('select public.applicant_set_stage(%L, %s, %L, %L, %L::text[], %L)',
    pg_temp.app(p_first), (select rev from public.applicants where id = pg_temp.app(p_first)), p_to, 'synthetic reason', '{drug_test}',
    'a9130000-0000-4000-8000-000000000d01')) $$;
create function pg_temp.sizes() returns text language sql stable as $$
  select concat_ws(',', (select count(*) from public.applicants), (select count(*) from public.applicant_visits),
                        (select count(*) from public.applicant_events), (select count(*) from public.applicant_sessions)) $$;

insert into auth.users (id, email, aud, role) values (pg_temp.u(1), 'pgtap-app-1@pgtap.invalid', 'authenticated', 'authenticated');
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['hr'] where id = pg_temp.u(1);
delete from public.admin_section_restrictions where section_key = 'human-resources' and classification = 'hr';
insert into public.detachments (id, name, area, city, status, start_date) values
  ('a9130000-0000-4000-8000-000000000d01', 'pgTAP APP Site', 'NCR', 'Pgtap City', 'operational', '2025-01-01');

-- ---- SIGN-UP (Monday) ---------------------------------------------------------------------------------------------------------
create temp table bad_code as select pg_temp.reg('Ana', 'Synthetic', '09000000001', 'tok-ana', 'nope') as j;
select is((select pg_temp.code(j) from bad_code) || ':' || pg_temp.sizes(), 'wrong_code:0,0,0,0', 'a wrong room code creates nothing');

-- yesterday's code, with a random draw that produces the same four digits again first
update public.applicant_line_settings set code = '1111', code_day = '2027-04-04';
create temp sequence draws;
create temp table real_random as select pg_get_functiondef('public._applicant_random(int, text)'::regprocedure) as def;
create or replace function public._applicant_random(p_len int, p_alphabet text) returns text language sql volatile security definer set search_path = ''
as $$ select case when nextval('pg_temp.draws') = 1 then '1111' else '2222' end $$;
create temp table old_code as select pg_temp.reg('Ana', 'Synthetic', '09000000001', 'tok-ana', '1111') as j;
select is((select pg_temp.code(j) from old_code) || ':' || (select code from public.applicant_line_settings), 'wrong_code:2222',
  'yesterday''s code is refused even when the random draw repeats it');
do $$ begin execute (select def from real_random); end $$;

create temp table first_reply as select pg_temp.reg('Ana', 'Synthetic', '09000000001', 'tok-ana') as j;
select is((select pg_temp.code(j) || ':' || (j ->> 'number') from first_reply), 'ok:1', 'the first sign-up of the day takes number 1');
create temp table again_reply as select pg_temp.reg('aNA', 'SYNTHETIC', '0900 000 0001', 'tok-ana2') as j;
select is((select j ->> 'number' from again_reply) || ':' || (select count(*) from public.applicants), '1:1', 'the same person twice in a day holds one number');
select is((select j ->> 'first_name' from again_reply), 'aNA', 'the reply shows the typed spelling, not the saved one');
select is((select string_agg(k, ',' order by k) from again_reply, jsonb_object_keys(j) k), (select string_agg(k, ',' order by k) from first_reply, jsonb_object_keys(j) k),
  'a known and a new person get a reply with the same keys');
select is(pg_temp.state('tok-ana') ->> 'number' || (pg_temp.state('tok-ana2') ->> 'number'), '11', 'both phones follow that number');

select pg_temp.reg('Ben', 'Synthetic', '09000000001', 'tok-ben');
select is((select count(*)::int from public.applicants), 2, 'same last name and cell number but another first name is another person');
select pg_temp.reg('Maria', 'Dela Peña', '09000000002', 'tok-maria');
select pg_temp.reg('MARIA', 'DELA PENA', '09000000002', 'tok-maria2');
select is((select count(*)::int from public.applicants where name_key = 'maria|delapena'), 1, 'Peña and PENA are one person');

select is(concat_ws(',',
    pg_temp.code(pg_temp.reg('Cara', 'Synthetic', '12345', 'tok-bad')),
    pg_temp.code(pg_temp.reg('---', 'Synthetic', '09000000003', 'tok-bad')),
    pg_temp.code(pg_temp.reg('Cara', 'Synthetic', null, 'tok-bad')),
    pg_temp.code(pg_temp.call(-1, $q$select public.applicant_line_state(null)$q$))),
  'bad_cell,bad_name,invalid,invalid', 'bad input answers a code, never a database error');
select is(pg_temp.code(pg_temp.call(-1, format($q$select public.applicant_register('Cara', 'Synthetic', '09000000003', 'security_guard', E'\t', %L, 'tok-bad')$q$, pg_temp.today_code()))),
  'invalid', 'a phone sending only a tab as its consent version would be recorded as consenting');

select is((select concat_ws(':', j ->> 'kind', j ->> 'number', j ->> 'line_state', j ->> 'ahead') from pg_temp.state('tok-ben') j), 'in_line:2:waiting:1',
  'the phone shows its number and how many wait ahead');
select is(pg_temp.state('tok-unknown') ->> 'kind', 'none', 'an unknown phone has no place in line');
select ok(pg_temp.sid('tok-ben') is not null and pg_temp.sid('tok-unknown') is null, 'the session id is found for a known phone only');

select pg_temp.call(1, 'select public.applicant_call_next(1)');
select is((select concat_ws(':', j -> 'calling' -> 0 ->> 'number', j -> 'calling' -> 0 ->> 'table_no', j ->> 'next') from pg_temp.screen() j), '1:1:[2, 3]',
  'the room screen shows who is called where, and who is next');
select is(pg_temp.code(pg_temp.call(-1, $q$select public.applicant_screen_state('wrongkey')$q$)), 'bad_key', 'the room screen needs the screen key');

-- ---- DAYS ---------------------------------------------------------------------------------------------------------------------
select pg_temp.at('2027-04-06 09:00:00+08');
select is((select (j ->> 'kind') || ':' || (j ? 'number')::text from pg_temp.state('tok-ana') j), 'welcome_back:false', 'a phone with only yesterday''s visit shows no number');
select pg_temp.reg('Ana', 'Synthetic', '09000000001', 'tok-other');
select pg_temp.call(1, format('select public.applicant_update_details(%L, %s, %L, %L, %L, %L)', pg_temp.app('Ana'),
  (select rev from public.applicants where id = pg_temp.app('Ana')), 'Anabel', 'Synthetic', '09000000001', 'security_guard'));
select is((select concat_ws(':', j ->> 'kind', j ->> 'first_name', j ->> 'number') from pg_temp.state('tok-ana') j), 'welcome_back:Ana',
  'still so after another phone signed them up today and HR corrected the name');
create temp table ben_take as select pg_temp.take('tok-ben') as j;
select is((select pg_temp.code(j) from ben_take) || ':' || (pg_temp.state('tok-ben') ->> 'kind'), 'ok:in_line', 'the old phone gets today''s number with today''s code');

select pg_temp.at('2027-04-06 23:54:00+08');
select is(pg_temp.code(pg_temp.reg('Dina', 'Synthetic', '09000000004', 'tok-dina')), 'ok', 'at 23:54 a number is still given');
create temp table late as select pg_temp.today_code() as code;
select pg_temp.at('2027-04-06 23:55:00+08');
select is(pg_temp.code(pg_temp.reg('Eli', 'Synthetic', '09000000005', 'tok-eli', (select code from late))) || ',' || pg_temp.code(pg_temp.take('tok-maria', (select code from late))),
  'closed,closed', 'at 23:55:00 nobody gets a number');
select pg_temp.at('2027-04-06 23:56:00+08');
select is(pg_temp.code(pg_temp.reg('Eli', 'Synthetic', '09000000005', 'tok-eli', (select code from late))), 'closed', 'and not at 23:56');

-- the clock passes midnight while the sign-up runs: only the first reading may count
select pg_temp.at('2027-04-06 12:00:00+08');
create temp table tick_code as select pg_temp.today_code() as code;
create temp sequence ticks;
create or replace function public._applicant_clock() returns timestamptz language sql volatile security definer set search_path = ''
as $$ select case when nextval('pg_temp.ticks') = 1 then timestamptz '2027-04-06 23:54:59+08' else timestamptz '2027-04-07 00:00:05+08' end $$;
create temp table wholly as select pg_temp.reg('Faye', 'Synthetic', '09000000006', 'tok-faye', (select code from tick_code)) as j;
create or replace function public._applicant_clock() returns timestamptz language sql volatile security definer set search_path = ''
as $$ select coalesce(nullif(current_setting('applicants.now', true), ''), '2027-04-05 12:00:00+08')::timestamptz $$;
select is(
  (select pg_temp.code(j) from wholly) || ':' || (select visit_date from public.applicant_visits where id = pg_temp.vis('Faye'))
    || ':' || (select count(distinct at) from public.applicant_events where applicant_id = pg_temp.app('Faye'))
    || ':' || (select (last_used_at = '2027-04-06 23:54:59+08')::text from public.applicant_sessions where token_hash = 'tok-faye'),
  'ok:2027-04-06:1:true', 'a sign-up that straddles the cutoff is wholly inside its day');

select pg_temp.at('2027-04-07 00:01:00+08');
create temp table gio as select pg_temp.today_code() as code;
create temp table gio_reply as select pg_temp.reg('Gio', 'Synthetic', '09000000007', 'tok-gio') as j;
select is(((select code from gio) <> (select code from tick_code))::text || ':' || (select j ->> 'number' from gio_reply),
  'true:1', 'after midnight there is a new code and the numbers start at 1');

select pg_temp.set('Ben', 'requirement_completion');
select pg_temp.set('Maria', 'failed');
select pg_temp.at('2027-04-08 09:00:00+08');
select pg_temp.take('tok-ben');
select pg_temp.take('tok-maria');
select is((select a.stage || ':' || v.came_back || ':' || (select count(*) from public.applicant_events e where e.applicant_id = a.id and e.to_stage = 'returned')
             from public.applicants a join public.applicant_visits v on v.id = pg_temp.vis('Ben') where a.id = pg_temp.app('Ben')),
  'returned:false:1', 'someone sent home for papers who comes back becomes Returned');
select is((select a.stage || ':' || v.came_back from public.applicants a join public.applicant_visits v on v.id = pg_temp.vis('Maria') where a.id = pg_temp.app('Maria')),
  'failed:true', 'someone who failed stays Failed and is marked as come back');

select pg_temp.at('2027-05-09 09:00:00+08');
select is((pg_temp.state('tok-gio') ->> 'kind') || ':' || coalesce(pg_temp.sid('tok-gio'), 'null') || ':' || pg_temp.code(pg_temp.take('tok-gio')),
  'none:null:no_session', 'a phone is forgotten 31 days after its last number');

-- ---- STOP (Monday 2027-05-10) -------------------------------------------------------------------------------------------------
select pg_temp.at('2027-05-10 09:00:00+08');
select pg_temp.reg('Hal', 'Synthetic', '09000000008', 'tok-hal');
create temp table stop_first as select pg_temp.add('Ivy', 'Synthetic', null, 'a9130000-0000-4000-8000-000000000a01') as j;
create temp table stop_code as select pg_temp.today_code() as code;
update public.applicant_line_settings set paused = true, rev = rev + 1;
create temp table stop_size as select pg_temp.sizes() as s;
select is(concat_ws(',',
    pg_temp.code(pg_temp.reg('Jon', 'Synthetic', '09000000009', 'tok-jon', (select code from stop_code))),
    pg_temp.code(pg_temp.take('tok-hal', (select code from stop_code))),
    pg_temp.code(pg_temp.add('Kay', 'Synthetic'))),
  'closed,closed,closed', 'while paused nobody gets a number, by phone or by HR');
select is(pg_temp.sizes(), (select s from stop_size), 'and nothing is written');
select is(pg_temp.add('Ivy', 'Synthetic', null, 'a9130000-0000-4000-8000-000000000a01'), (select j from stop_first), 'a repeated HR add still gets its first answer');
create temp table paused_call as select pg_temp.call(1, 'select public.applicant_call_next(1)') as j;
create temp table paused_set as select pg_temp.set('Hal', 'passed') as j;
select is((select pg_temp.code(j) from paused_call) || ',' || (select pg_temp.code(j) from paused_set), 'ok,ok',
  'calling and status changes keep working while paused');
select pg_temp.at('2027-05-10 23:55:00+08');
select ok(pg_temp.close() > 0, 'the day still closes while paused');

-- ---- CLOSE --------------------------------------------------------------------------------------------------------------------
delete from public.applicants;
delete from public.applicant_daily_counts;
update public.applicant_line_settings set paused = false;

select pg_temp.at('2027-04-04 12:00:00+08');
select pg_temp.add('Rhea', 'Returns');
select pg_temp.set('Rhea', 'requirement_completion');
select pg_temp.at('2027-04-05 12:00:00+08');
select pg_temp.add('Rhea', 'Returns', pg_temp.app('Rhea'));
select pg_temp.add('Nadia', 'New'), pg_temp.add('Paz', 'Passed'), pg_temp.add('Fe', 'Failed'), pg_temp.add('Rico', 'Lacking'),
       pg_temp.add('Ed', 'Endorsed'), pg_temp.add('Bo', 'Backout'), pg_temp.add('Ina', 'Interviewing'), pg_temp.add('Noel', 'Notedlate');
update public.applicants set cell = '09000000010', cell_key = '9000000010' where id = pg_temp.app('Paz');
select pg_temp.set('Paz', 'passed');
select pg_temp.set('Fe', 'failed');
select pg_temp.set('Rico', 'requirement_completion');
select pg_temp.set('Ed', 'passed');
select pg_temp.set('Ed', 'endorsed');
select pg_temp.set('Bo', 'backout');
-- Ina is with an interviewer at the end of the day; Noel waits, their note is only saved on Tuesday; Nadia just waits
update public.applicant_visits set line_state = 'with_interviewer', table_no = 1 where id = pg_temp.vis('Ina');
-- a status set after 23:55 belongs to the next day
select pg_temp.at('2027-04-05 23:57:00+08');
select pg_temp.set('Nadia', 'passed');
-- Monday night is missed; on Tuesday a status changes, a note is written for Monday and a new person signs up
select pg_temp.at('2027-04-06 12:00:00+08');
select pg_temp.set('Rico', 'passed');
select pg_temp.call(1, format('select public.applicant_save_interview(%L, 0, %L, null, null, null, null)', pg_temp.vis('Noel'), 'written on Tuesday'));
select pg_temp.at('2027-04-07 12:00:00+08');
select pg_temp.add('Late', 'Comer');

select is(pg_temp.close(), 3, 'a late run closes every missed day, oldest first');
select is((select string_agg(count_date || '=' || n, ' ' order by count_date) from (select count_date, count(*) n from public.applicant_daily_counts group by 1) x),
  '2027-04-04=7 2027-04-05=7 2027-04-06=7', 'each closed day has all seven statuses, zeros included');
create function pg_temp.counts(p_day date, p_col text) returns text language plpgsql as $$
declare v text;
begin
  execute format('select string_agg(stage || ''='' || %I, '','' order by stage) from public.applicant_daily_counts where count_date = $1', p_col) into v using p_day;
  return v;
end $$;
select is(pg_temp.counts('2027-04-05', 'seen_count'), 'backout=1,endorsed=1,failed=1,new=3,passed=1,requirement_completion=1,returned=1',
  'Monday counts Monday''s statuses, not what was set at 23:57 or on Tuesday');
select is(pg_temp.counts('2027-04-05', 'open_count'), 'backout=1,endorsed=1,failed=1,new=3,passed=1,requirement_completion=1,returned=1',
  'a person added on Wednesday is in no earlier count');
select is(pg_temp.counts('2027-04-06', 'seen_count') || ' | ' || pg_temp.counts('2027-04-06', 'open_count'),
  'backout=0,endorsed=0,failed=0,new=0,passed=0,requirement_completion=0,returned=0 | backout=1,endorsed=1,failed=1,new=2,passed=3,requirement_completion=0,returned=1',
  'a day with no visits still gets its open counts, and the 23:57 status counts from then');
select is(
  (select count(*)::int from public.applicant_daily_counts c
    where c.seen_count <> (select count(*) from public.applicant_visits v where v.visit_date = c.count_date and v.stage_at_close = c.stage)),
  0, 'for every day and status, the count equals the visits closed with that status');
select is(
  (select string_agg(t.n || '=' || v.line_state, ',' order by t.n)
     from unnest(array['Ina', 'Nadia', 'Noel']) as t(n) join public.applicant_visits v on v.id = pg_temp.vis(t.n, '2027-04-05')),
  'Ina=done,Nadia=left,Noel=left', 'open visits close as done when with an interviewer, else left; a note written later changes nothing');

create temp table snapshot as
  select (select jsonb_agg(to_jsonb(c) order by c.count_date, c.stage) from public.applicant_daily_counts c) as counts,
         (select jsonb_agg(to_jsonb(v) order by v.id) from public.applicant_visits v) as visits,
         (select jsonb_agg(to_jsonb(a) order by a.id) from public.applicants a) as people;
select is(pg_temp.close(), 0, 'a second run closes no day');
select ok((select s.counts = (select jsonb_agg(to_jsonb(c) order by c.count_date, c.stage) from public.applicant_daily_counts c)
              and s.visits = (select jsonb_agg(to_jsonb(v) order by v.id) from public.applicant_visits v)
              and s.people = (select jsonb_agg(to_jsonb(a) order by a.id) from public.applicants a) from snapshot s),
  'and changes nothing');

-- an interview saved before the cutoff closes a waiting visit as done; a Passed person who signs up again stays Passed; old phones are deleted
select pg_temp.at('2027-04-07 13:00:00+08');
select pg_temp.call(1, format('select public.applicant_save_interview(%L, 0, %L, null, null, null, null)', pg_temp.vis('Late'), 'written the same day'));
select pg_temp.reg('Paz', 'Passed', '09000000010', 'tok-paz-new');
select pg_temp.add('Paz', 'Passed', pg_temp.app('Paz'));
select pg_temp.add('Paz', 'Passed', pg_temp.app('Paz'));
insert into public.applicant_sessions (applicant_id, token_hash, typed_first_name, created_at, last_used_at)
  values (pg_temp.app('Paz'), 'tok-ancient', 'Paz', '2027-03-01 09:00+08', '2027-03-01 09:00+08');
select pg_temp.at('2027-04-07 23:55:00+08');
select pg_temp.close();
select is((select seen_count from public.applicant_daily_counts where count_date = '2027-04-07' and stage = 'passed')
  || ':' || (select stage_at_close from public.applicant_visits where id = pg_temp.vis('Paz', '2027-04-07')), '1:passed',
  'a Passed person who signs up again is counted once, as Passed');
select is((select line_state from public.applicant_visits where id = pg_temp.vis('Late', '2027-04-07')), 'done',
  'a visit with interview notes from that day closes as done');
select is((select count(*)::int from public.applicant_sessions where token_hash = 'tok-ancient'), 0, 'the close deletes phone sessions older than 30 days');
select is((select schedule || ' ' || (command like '%applicants_day_close()%')::text from cron.job where jobname = 'applicants-day-close'), '55 15 * * * true',
  'the close is scheduled for 23:55 Manila');

-- ---- what no reply may hold, and RIGHTS ---------------------------------------------------------------------------------------
select is((select count(*)::int from replies where r::text ~ '"(stage|requirement_completion|returned|passed|endorsed|failed|backout|new)"'), 0,
  'no reply of a public function contains a stage');
select is(
  (select string_agg(pg_temp.code(pg_temp.call(who, q)), ',' order by who, ord)
     from unnest(array[0, 1]) who,
          unnest(array[
            $q$select public.applicant_register('A', 'B', '09000000011', 'office', 'v', '1234', 't')$q$,
            $q$select to_jsonb(public.applicant_session_id('t'))$q$,
            $q$select public.applicant_take_number('t', '1234')$q$,
            $q$select public.applicant_line_state('t')$q$,
            $q$select public.applicant_screen_state('k')$q$,
            $q$select to_jsonb(public.applicants_day_close())$q$]) with ordinality as f(q, ord)),
  array_to_string(array_fill('42501'::text, array[12]), ','), 'neither anon nor a signed-in account can run the public functions or the close');

select * from finish();
rollback;
