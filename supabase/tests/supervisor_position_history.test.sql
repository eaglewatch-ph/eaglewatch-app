-- Supervisor position history and the Supervisors-tab writes: pgTAP for the supabase/migrations/202703281101* .. 1103* files, the history schema before them
-- and 20270409100100 (the list and the allowances are written through the functions).
-- Each assertion names the production failure it catches. Synthetic data only (fixed UUIDs, .invalid addresses); everything rolls back.
-- Fixtures are written under session_replication_role = replica (no triggers, no foreign keys); everything under test runs with triggers on.
-- "set constraints public.zz_supervisor_position_history immediate" stands for the commit. Cross-session proofs live in scripts/sql-arms.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('67400000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
-- n days before today (Manila); a negative n is in the future
create function pg_temp.d(n int) returns date language sql as $$ select (clock_timestamp() at time zone 'Asia/Manila')::date - n $$;
-- the periods of one person + site as "POS <started days ago>><ended days ago|now>"
create function pg_temp.hist(p_emp int, p_site int) returns text language sql as $$
  select coalesce(string_agg(
           case h.position when 'Detachment Commander' then 'DC' when 'Assistant Detachment Commander' then 'ADC' when 'Supervisor' then 'SUP'
                           when 'Security Assistant' then 'SA' else h.position end
           || ' ' || coalesce((pg_temp.d(0) - h.started_on)::text, '?') || '>' || coalesce((pg_temp.d(0) - h.ended_on)::text, 'now'),
           ', ' order by h.started_on nulls first, h.ended_on nulls last, h.id), '')
    from public.supervisor_position_history h where h.employee_id = pg_temp.u(p_emp) and h.detachment_id = pg_temp.u(p_site) $$;
-- run one statement as a signed-in user (NULL = anon, 0 = service_role) and return its single value, or "SQLSTATE nnnnn"
create function pg_temp.run(p_user int, p_sql text) returns text language plpgsql as $$
declare r text;
begin
  if p_user is null then
    perform set_config('request.jwt.claims', '', true);
    set local role anon;
  elsif p_user = 0 then
    perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
    set local role service_role;
  else
    perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(p_user), 'role', 'authenticated')::text, true);
    set local role authenticated;
  end if;
  execute p_sql into r;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  return r;
exception when others then
  return 'SQLSTATE ' || sqlstate;
end $$;
create function pg_temp.save(p_user int, p_site int, p_emp int, p_exp jsonb, p_new jsonb, p_also jsonb default '[]') returns text language sql as $$
  select pg_temp.run(p_user, format('select public.save_supervisor_assignment(%L, %L, %L, %L, %L) ->> ''result''', pg_temp.u(p_site), pg_temp.u(p_emp), p_exp, p_new, p_also)) $$;
-- the usual edit: from one position to another, with a reason
create function pg_temp.pos(p_site int, p_emp int, p_from text, p_to text) returns text language sql as $$
  select pg_temp.save(1, p_site, p_emp, jsonb_build_object('position', p_from), jsonb_build_object('position', p_to, 'reason', 'pgTAP change')) $$;
create function pg_temp.remove(p_site int, p_emp int) returns text language sql as $$
  select pg_temp.run(1, format('select public.remove_supervisor_assignment(%L, %L, %L, %L) ->> ''result''', pg_temp.u(p_site), pg_temp.u(p_emp),
    (select jsonb_build_object('position', ds.position, 'shift', ds.shift, 'promotion_order_label', ds.promotion_order_label, 'position_since', h.started_on)
       from public.detachment_supervisors ds
       left join public.supervisor_position_history h on h.detachment_id = ds.detachment_id and h.employee_id = ds.employee_id and h.ended_on is null
      where ds.detachment_id = pg_temp.u(p_site) and ds.employee_id = pg_temp.u(p_emp)), 'pgTAP removal')) $$;
create function pg_temp.has_sa_lock() returns boolean language sql as $$
  select exists (select 1 from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()
                  and ((classid::bigint << 32) | objid::bigint) = hashtext('sa_territory_write')::bigint) $$;
-- "held before>held after" for one statement, which is then undone
create function pg_temp.takes_lock(p_sql text) returns text language plpgsql as $$
declare v_before boolean := pg_temp.has_sa_lock(); v_after boolean;
begin
  begin
    execute p_sql;
    v_after := pg_temp.has_sa_lock();
    raise exception 'undo' using errcode = 'EWT01';
  exception when sqlstate 'EWT01' then null;
  end;
  return v_before::text || '>' || v_after::text;
end $$;

-- ===== fixtures =====================================================================================================================================================
-- users: 1 Clients-only editor, 2 read-only admin, 3 supervisor, 4 SA, 5 guard, 6 HR-only editor, 7 super admin, 8 admin who sees neither section
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-ph-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 8) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles p set status = 'active', roles = v.roles, admin_classifications = v.cls
  from (values (1, array['admin'], array['materials']), (2, array['admin'], array['manhour']), (3, array['supervisor'], array['materials']),
               (4, array['sa'], array['materials']), (5, array['guard'], '{}'::text[]), (6, array['admin'], array['discipline']),
               (7, array['super_admin', 'admin'], '{}'::text[]), (8, array['admin'], array['accounting'])) v(n, roles, cls)
 where p.id = pg_temp.u(v.n);
delete from public.admin_section_restrictions where section_key in ('clients', 'human-resources');
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('materials', 'human-resources', 'all'), ('manhour', 'clients', 'write'), ('manhour', 'human-resources', 'write'),
  ('discipline', 'clients', 'all'), ('accounting', 'clients', 'all'), ('accounting', 'human-resources', 'all');

set local session_replication_role = replica;
insert into public.clients (id, name) values (pg_temp.u(900), 'pgTAP history client');
insert into public.detachments (id, name, area, city, client_id)
select pg_temp.u(n), 'pgTAP history site ' || n, 'NCR', 'Pgtap City', pg_temp.u(900) from generate_series(201, 240) n;
insert into public.employees (id, employee_type, full_name, guard_code, start_date)
select pg_temp.u(n), case when n in (132) then 'sa' else 'supervisor' end, 'PH Person ' || n, 'PH-' || n, pg_temp.d(2000) from generate_series(101, 160) n;
-- guard-typed people: by job title, 161 and 163 cannot be a supervisor, 162 can; 164 to 166 are supervisors for the removal and amount cases
insert into public.employees (id, employee_type, full_name, guard_code, start_date, position)
select pg_temp.u(n), case when n < 164 then 'guard' else 'supervisor' end, 'PH Person ' || n, 'PH-' || n, pg_temp.d(2000),
       case n when 161 then 'Security Guard' when 162 then 'Safety Marshal' when 163 then 'Security Guard' end
  from generate_series(161, 166) n;

-- one assignment with its open period: (person, site, position, days since it started; NULL = not known)
create function pg_temp.assign(p_emp int, p_site int, p_position text, p_since int) returns void language sql as $$
  insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.u(p_site), pg_temp.u(p_emp), p_position);
  insert into public.supervisor_position_history (employee_id, detachment_id, detachment_name, position, started_on, source)
  values (pg_temp.u(p_emp), pg_temp.u(p_site), 'pgTAP history site ' || p_site, p_position,
          case when p_since is not null then pg_temp.d(p_since) end, case when p_since is null then 'opening' else 'app' end); $$;
create function pg_temp.past(p_emp int, p_site int, p_position text, p_from int, p_to int) returns void language sql as $$
  insert into public.supervisor_position_history (employee_id, detachment_id, detachment_name, position, started_on, ended_on, source)
  values (pg_temp.u(p_emp), pg_temp.u(p_site), 'pgTAP history site ' || p_site, p_position, pg_temp.d(p_from), pg_temp.d(p_to), 'manual'); $$;

select pg_temp.assign(101, 201, 'Assistant Detachment Commander', 365);   -- deleted employee
select pg_temp.assign(102, 202, 'Assistant Detachment Commander', 365);   -- deleted site
select pg_temp.assign(n, 100 + n, 'Assistant Detachment Commander', 365) from generate_series(103, 109) n;   -- sites 203..209
select pg_temp.assign(110, 210, 'Detachment Commander', 100);   -- cleared after leaving
select pg_temp.assign(111, 211, 'Detachment Commander', 100);   -- status change
select pg_temp.assign(112, 212, 'Detachment Commander', 100);   -- stint that ends later than today
select pg_temp.assign(113, 213, 'Detachment Commander', -5);    -- an open period that starts later than today
select pg_temp.assign(114, 214, 'Detachment Commander', 30);    -- known start
select pg_temp.assign(115, 215, 'Detachment Commander', null);  -- unknown start after a known period
select pg_temp.past(115, 215, 'Assistant Detachment Commander', 200, 30);
select pg_temp.assign(116, 216, 'Security Assistant', 40);      -- a supervisor listed as Security Assistant
select pg_temp.assign(117, 217, 'Supervisor', 50);              -- stale checks
select pg_temp.assign(118, 217, 'CCTV', 50);                    -- another person on the same site
select pg_temp.assign(117, 218, 'Supervisor', 50);
select pg_temp.assign(119, 219, 'Supervisor', 50);              -- amounts
insert into public.detachment_supervisor_allowance (detachment_id, employee_id, client_subsidized, count_override, effective_from)
values (pg_temp.u(219), pg_temp.u(119), 'pgTAP before', 2, pg_temp.d(10));
select pg_temp.assign(120, 220, 'Supervisor', 50);              -- allowance step that raises
select pg_temp.assign(121, 221, 'Supervisor', 50);              -- corrections
select pg_temp.past(121, 221, 'Assistant Detachment Commander', 200, 50);
select pg_temp.assign(122, 222, 'Supervisor', 50);              -- departed, still listed
select pg_temp.assign(163, 223, 'Supervisor', 50);              -- already listed, job title says guard
select pg_temp.assign(164, 224, 'Detachment Commander', 90), pg_temp.assign(164, 225, 'Supervisor', 90);   -- departed, still listed on two sites
insert into public.detachment_supervisor_allowance (detachment_id, employee_id, client_subsidized, effective_from)
values (pg_temp.u(224), pg_temp.u(164), 'pgTAP last rate', pg_temp.d(60));
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_at) values (pg_temp.u(164), 'deployed', 'resigned', now() - interval '20 days');
select pg_temp.assign(165, 219, 'Supervisor', 50);              -- amounts, a second person on the site
select pg_temp.assign(130, 230, 'Supervisor', 50);              -- start date cleared
select pg_temp.assign(134, 235, 'Assistant Detachment Commander', 50), pg_temp.assign(134, 236, 'Detachment Commander', 50);   -- promotion without a date
select pg_temp.assign(135, 237, 'Supervisor', null), pg_temp.assign(135, 238, 'Supervisor', 50);   -- start date left empty
-- periods of deleted sites (no id left, told apart by name)
insert into public.supervisor_position_history (employee_id, detachment_name, position, started_on, ended_on, source) values
  (pg_temp.u(126), 'pgTAP gone A', 'Supervisor', pg_temp.d(100), pg_temp.d(50), 'manual'),
  (pg_temp.u(126), 'pgTAP gone B', 'CCTV', pg_temp.d(50), pg_temp.d(20), 'manual'),
  (pg_temp.u(126), 'pgTAP gone C', 'Supervisor', pg_temp.d(20), pg_temp.d(10), 'manual'),
  (pg_temp.u(127), 'pgTAP gone B', 'Supervisor', pg_temp.d(50), pg_temp.d(40), 'manual'),
  (pg_temp.u(127), 'pgTAP gone A', 'Supervisor', pg_temp.d(100), pg_temp.d(50), 'manual'),
  (pg_temp.u(127), 'pgTAP gone A', 'Supervisor', pg_temp.d(50), pg_temp.d(30), 'manual');
-- two separate periods of one position, to be joined by a correction
select pg_temp.past(128, 228, 'CCTV', 300, 200), pg_temp.past(128, 228, 'CCTV', 100, 50), pg_temp.past(129, 229, 'CCTV', 300, 200), pg_temp.past(129, 229, 'CCTV', 100, 50);
-- the two paper references the corrections below carry: the column names a real order
insert into public.promotion_orders (id, kind, order_date, request_key, created_by)
select pg_temp.u(n), 'paper', pg_temp.d(400), pg_temp.u(n), pg_temp.u(1) from unnest(array[901, 902]) n;
update public.supervisor_position_history set evidence_order_id = pg_temp.u(901) where employee_id = pg_temp.u(129) and ended_on = pg_temp.d(200);
update public.employees set status = 'resigned' where id in (pg_temp.u(110), pg_temp.u(112), pg_temp.u(122), pg_temp.u(164));
insert into public.employees_status_audit (employee_id, old_status, new_status, changed_at) values (pg_temp.u(110), 'deployed', 'resigned', now() - interval '20 days');
insert into public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason, source) values (pg_temp.u(112), pg_temp.d(500), pg_temp.d(-10), 'resigned', 'manual');
insert into public.employee_classification_changes (id, employee_id, from_type, to_type, direction, reason) values
  (pg_temp.u(801), pg_temp.u(117), 'guard', 'supervisor', 'promote', null),
  (pg_temp.u(802), pg_temp.u(117), 'guard', 'supervisor', 'promote', 'pgTAP given at the time');
-- merges: (201+) 231 -> 232 with the trigger deferred, 233 -> 234 with it immediate. 131 / 141 are on both sites, 132 is an SA on both, 133 / 143 on the old one only
select pg_temp.assign(131, 231, 'Assistant Detachment Commander', 100), pg_temp.assign(131, 232, 'Detachment Commander', 50),
       pg_temp.assign(132, 231, 'Security Assistant', 90), pg_temp.assign(132, 232, 'Security Assistant', 60), pg_temp.assign(133, 231, 'Supervisor', 80);
select pg_temp.assign(141, 233, 'Assistant Detachment Commander', 100), pg_temp.assign(141, 234, 'Detachment Commander', 50),
       pg_temp.assign(132, 233, 'Security Assistant', 90), pg_temp.assign(132, 234, 'Security Assistant', 60), pg_temp.assign(143, 233, 'Supervisor', 80);
set local session_replication_role = origin;

-- ===== cascades (first, while this transaction does not hold the roster lock yet) =====================================================================================
-- catches: deleting a person or a site skipping the lock every roster writer takes, so the history is compared while another writer is half done
select is(pg_temp.takes_lock(format('delete from public.employees where id = %L', pg_temp.u(101))), 'false>true', 'deleting an employee waits for the roster lock');
select is(pg_temp.takes_lock(format('delete from public.detachments where id = %L', pg_temp.u(202))), 'false>true', 'deleting a detachment waits for the roster lock');
-- catches: the history trigger (or a foreign key) making a delete fail
select lives_ok(format('delete from public.employees where id = %L; set constraints public.zz_supervisor_position_history immediate', pg_temp.u(101)), 'deleting an employee works');
select is((select count(*)::int from public.supervisor_position_history where employee_id = pg_temp.u(101)), 0, 'their periods go with them');
set constraints public.zz_supervisor_position_history deferred;
-- catches: a deleted site leaving someone "currently" in a position there
select lives_ok(format('delete from public.detachments where id = %L; set constraints public.zz_supervisor_position_history immediate', pg_temp.u(202)), 'deleting a detachment works');
select is((select count(*) filter (where ended_on is null) || '/' || count(*) from public.supervisor_position_history where employee_id = pg_temp.u(102)), '0/1',
          'the deleted site''s period is kept and closed');
set constraints public.zz_supervisor_position_history deferred;

-- ===== the trigger ====================================================================================================================================================
-- catches: every "Save" of an unchanged roster closing and reopening everybody's period
create temp table before_sync as select * from public.supervisor_position_history where detachment_id = pg_temp.u(203);
select is(pg_temp.run(0, format('select public.sync_detachment_supervisors(%L, %L)::text', pg_temp.u(203),
            jsonb_build_array(jsonb_build_object('employee_id', pg_temp.u(103), 'position', 'Assistant Detachment Commander')))), '', 'sync of the unchanged roster runs');
set constraints public.zz_supervisor_position_history immediate;
select results_eq(format('select * from public.supervisor_position_history where detachment_id = %L', pg_temp.u(203)), 'select * from before_sync',
                  're-saving an unchanged roster through sync leaves the history untouched');
set constraints public.zz_supervisor_position_history deferred;
-- catches: the delete-and-reinsert of the same SA by sa_territory_apply / reclassify_employee reading as a change
do $$ begin
  delete from public.detachment_supervisors where detachment_id = pg_temp.u(216);
  insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.u(216), pg_temp.u(116), 'Security Assistant');
end $$;
set constraints public.zz_supervisor_position_history immediate;
select is(pg_temp.hist(116, 216), 'SA 40>now', 'the same SA put back in one transaction is no change');
set constraints public.zz_supervisor_position_history deferred;
-- catches: a writer other than the tab (reclassify, territory apply) changing a position without a trace
update public.detachment_supervisors set position = 'Supervisor' where detachment_id = pg_temp.u(203);
set constraints public.zz_supervisor_position_history immediate;
select is(pg_temp.hist(103, 203), 'ADC 365>0, SUP 0>now', 'a position changed by another writer closes one period and opens one today');
set constraints public.zz_supervisor_position_history deferred;

-- ===== the save: periods by day =======================================================================================================================================
-- catches: the date typed for a promotion being ignored, or the two periods not meeting
select is(pg_temp.save(1, 204, 104, '{"position":"Assistant Detachment Commander","position_since":null}', jsonb_build_object('position', 'Detachment Commander', 'position_since', pg_temp.d(365), 'reason', 'x')),
          'stale', 'a wrong expected start date is stale');
select is(pg_temp.save(1, 204, 104, jsonb_build_object('position', 'Assistant Detachment Commander', 'position_since', pg_temp.d(365)),
            jsonb_build_object('position', 'Detachment Commander', 'position_since', pg_temp.d(10), 'reason', 'pgTAP promotion')), 'saved', 'ADC to DC saves');
set constraints public.zz_supervisor_position_history immediate;
select is(pg_temp.hist(104, 204), 'ADC 365>10, DC 10>now', 'one period closes and one opens, meeting on the date given');
set constraints public.zz_supervisor_position_history deferred;
-- catches: a wrong position put right the same day losing the real start date
select is(pg_temp.pos(205, 105, 'Assistant Detachment Commander', 'Detachment Commander') || pg_temp.pos(205, 105, 'Detachment Commander', 'Assistant Detachment Commander'),
          'savedsaved', 'there and back on one day');
select is(pg_temp.hist(105, 205), 'ADC 365>now', 'A, B, A on one day keeps the first start');
-- catches: overlapping periods after a back-dated change is reverted
select is(pg_temp.save(1, 206, 106, jsonb_build_object('position', 'Assistant Detachment Commander', 'position_since', pg_temp.d(365)), jsonb_build_object('position', 'Detachment Commander', 'position_since', pg_temp.d(30), 'reason', 'x')), 'saved', 'B dated last month');
select is(pg_temp.pos(206, 106, 'Detachment Commander', 'Assistant Detachment Commander'), 'saved', 'back to A today');
select is(pg_temp.hist(106, 206), 'ADC 365>30, DC 30>0, ADC 0>now', 'B dated last month then A today: no overlap, A starts today');
-- catches: a zero-day period left in the history
select is(pg_temp.pos(207, 107, 'Assistant Detachment Commander', 'Detachment Commander') || pg_temp.pos(207, 107, 'Detachment Commander', 'Supervisor'), 'savedsaved', 'two changes on one day');
select is(pg_temp.hist(107, 207), 'ADC 365>0, SUP 0>now', 'a third position on one day leaves no zero-day period');
-- catches: removing someone by mistake and adding them back resetting "In this position since"
select is(pg_temp.remove(208, 108), 'saved', 'remove');
select is(pg_temp.hist(108, 208), 'ADC 365>0', 'a removal closes the period');
select is(pg_temp.save(1, 208, 108, '{"assigned":false}', '{"position":"Assistant Detachment Commander"}'), 'saved', 'add back');
select is(pg_temp.hist(108, 208), 'ADC 365>now', 'remove and add back on one day keeps the old start');
-- catches: a cleared position staying "current"
select is(pg_temp.pos(209, 109, 'Assistant Detachment Commander', null), 'saved', 'position cleared');
set constraints public.zz_supervisor_position_history immediate;
select is(pg_temp.hist(109, 209), 'ADC 365>0', 'position to none closes the period');
set constraints public.zz_supervisor_position_history deferred;
-- catches: an emptied "In this position since" answered as saved while the old date stays
select is(pg_temp.save(1, 230, 130, jsonb_build_object('position_since', pg_temp.d(50)), '{"position_since":null}') || ' ' || pg_temp.hist(130, 230), 'saved SUP ?>now',
          'an emptied start date on an unchanged position is cleared');
-- catches: a promotion saved without a date wiping the known start date of a ticked site already in that position
select is(pg_temp.save(1, 235, 134, jsonb_build_object('position', 'Assistant Detachment Commander', 'position_since', pg_temp.d(50)), '{"position":"Detachment Commander","position_since":null,"reason":"x"}',
            jsonb_build_array(jsonb_build_object('detachment_id', pg_temp.u(236), 'position', 'Detachment Commander', 'position_since', pg_temp.d(50))))
          || ' ' || pg_temp.hist(134, 236), 'saved DC 50>now', 'a ticked site keeps its start date when the edited position changes without a date');
-- catches: the rule that only an emptied known date clears being dropped, so a ticked site loses its start date with a change of shift
select is(pg_temp.save(1, 237, 135, '{"shift":null,"position_since":null}', '{"shift":"DS","position_since":null}',
            jsonb_build_array(jsonb_build_object('detachment_id', pg_temp.u(238), 'position', 'Supervisor', 'position_since', pg_temp.d(50))))
          || ' ' || pg_temp.hist(135, 238), 'saved SUP 50>now', 'a ticked site keeps its start date when the edited one stays empty');

-- ===== people who left =================================================================================================================================================
-- catches: the clean-up of a leftover assignment dating the end of the position at the day of the click
select is(pg_temp.run(1, format('select public.clear_permanent_out_assignments(%L)::text', jsonb_build_array(jsonb_build_object('employee_id', pg_temp.u(110), 'detachment_id', pg_temp.u(210)))))
          like 'SQLSTATE%', false, 'the clean-up of someone who left runs');
set constraints public.zz_supervisor_position_history immediate;
select is(pg_temp.hist(110, 210), 'DC 100>20', 'the period ends on the day the person left');
set constraints public.zz_supervisor_position_history deferred;
-- catches: removing someone who left losing their last post, position and rate
create function pg_temp.snaps(p_emp int) returns text language sql as $$
  select coalesce(string_agg(s.exit_status || ' ' || s.position || ' ' || coalesce(s.client_subsidized, '-'), ' | ' order by s.detachment_id), '')
    from public.supervisor_exit_snapshots s where s.employee_id = pg_temp.u(p_emp) $$;
select is(pg_temp.remove(224, 164) || ' ' || pg_temp.snaps(164), 'saved resigned Detachment Commander pgTAP last rate | resigned Supervisor -', 'every post is saved before the removal');
select is(pg_temp.remove(225, 164) || ' ' || (select count(*) from public.supervisor_exit_snapshots where employee_id = pg_temp.u(164)), 'saved 2', 'what is saved stays as it is');
select is(pg_temp.snaps(108), '', 'removing someone who has not left saves no last post');
-- catches: a resignation leaving the person in position, or being rolled back by the history
select lives_ok(format('update public.employees set status = ''resigned'' where id = %L', pg_temp.u(111)), 'a resignation commits');
set constraints public.zz_supervisor_position_history immediate;
select is(pg_temp.hist(111, 211), 'DC 100>0', 'their period closes');
set constraints public.zz_supervisor_position_history deferred;
-- catches: an employment stint with a later end date closing a period in the future
delete from public.detachment_supervisors where detachment_id = pg_temp.u(212);
set constraints public.zz_supervisor_position_history immediate;
select is(pg_temp.hist(112, 212), 'DC 100>0', 'no period ends after today');
set constraints public.zz_supervisor_position_history deferred;
-- catches: a bad start date in the table making the date check roll back a resignation
select lives_ok(format('update public.employees set status = ''resigned'' where id = %L; set constraints public.zz_supervisor_position_history immediate', pg_temp.u(113)),
                'an open period that starts later than today does not stop a resignation');
select is((select count(*)::int from public.supervisor_position_history where employee_id = pg_temp.u(113) and ended_on is null), 0, 'and no open row is left');
set constraints public.zz_supervisor_position_history deferred;

-- ===== the save: refusals ============================================================================================================================================
-- catches: a date after today getting into the history or the profile
select is(pg_temp.save(1, 214, 114, '{"position":"Detachment Commander","position_since":null}', '{"position":"Supervisor"}'), 'stale', 'expected start "none" against a known one is stale');
select is(pg_temp.save(1, 214, 114, jsonb_build_object('position_since', pg_temp.d(30)), jsonb_build_object('position_since', pg_temp.d(-1))), 'future', 'a later "since" date is refused by the save');
select is(pg_temp.save(1, 214, 114, '{"supervisor_since":null}', jsonb_build_object('supervisor_since', pg_temp.d(-1))), 'future', 'a later "Supervisor since" is refused by the save');
-- catches: a change dated into a period that is already known
select is(pg_temp.save(1, 214, 114, jsonb_build_object('position', 'Detachment Commander', 'position_since', pg_temp.d(30)), jsonb_build_object('position', 'Supervisor', 'position_since', pg_temp.d(60), 'reason', 'x')),
          'before_previous', 'a change dated before the current period began is refused');
select is(pg_temp.save(1, 215, 115, '{"position":"Detachment Commander","position_since":null}',jsonb_build_object('position', 'Supervisor', 'position_since', pg_temp.d(60), 'reason', 'x')),
          'overlap', 'also when the current start is not known and the date falls in an earlier period');
select is(pg_temp.hist(115, 215), 'DC ?>now, ADC 200>30', 'and nothing was written');
-- catches: a supervisor who is listed as Security Assistant being refused as "SA already taken" on every edit
select is(pg_temp.save(1, 216, 116, '{"shift":null}', '{"shift":"DS"}'), 'saved', 'a supervisor listed as Security Assistant can still be edited');
select is(pg_temp.save(1, 216, 123, '{"assigned":false}', '{"position":"Security Assistant"}'), 'sa_taken', 'a second Security Assistant on the site is refused');
-- catches: the other refusals silently writing
select is(pg_temp.save(1, 217, 117, '{"position":"Supervisor"}', '{"position":"Detachment Commander"}'), 'reason_needed', 'a position change needs a reason');
select is(pg_temp.save(1, 217, 117, '{"position":"Supervisor"}', '{"position":"Janitor","reason":"x"}'), 'invalid_position', 'only the listed positions');
select is(pg_temp.save(1, 217, 117, '{"supervisor_since":null}', jsonb_build_object('supervisor_since', pg_temp.d(3000))), 'before_joining', '"Supervisor since" cannot be before joining');
select is(pg_temp.save(1, 222, 122, '{"shift":null}', '{"shift":"DS"}'), 'departed', 'someone who left cannot be edited');
-- catches: a dialog opened before a demotion putting a guard back on the list, or the support roles being locked out
select is(pg_temp.save(1, 223, 161, '{"assigned":false}', '{"position":"Supervisor"}') || ' ' || (select count(*) from public.detachment_supervisors where employee_id = pg_temp.u(161)),
          'not_assignable 0', 'someone who cannot be a supervisor is not added');
select is(pg_temp.save(1, 223, 162, '{"assigned":false}', '{"position":"Safety Marshal"}'), 'saved', 'a support role is added by job title');
select is(pg_temp.save(1, 223, 163, '{"shift":null}', '{"shift":"DS"}'), 'saved', 'someone already listed can still be edited');
-- catches: a removal that says nothing about what was on screen deleting another editor's change
create function pg_temp.remove_with(p_site int, p_emp int, p_exp jsonb) returns text language sql as $$
  select pg_temp.run(1, format('select public.remove_supervisor_assignment(%L, %L, %L, %L) ->> ''result''', pg_temp.u(p_site), pg_temp.u(p_emp), p_exp, 'pgTAP removal')) $$;
select is(pg_temp.remove_with(217, 118, '{}') || ' ' || pg_temp.remove_with(217, 118, '{"assigned":false}') || ' '
          || (select count(*) from public.detachment_supervisors where detachment_id = pg_temp.u(217) and employee_id = pg_temp.u(118)),
          'SQLSTATE 22023 SQLSTATE 22023 1', 'a removal must say which position was on screen');
-- catches: the rule that a removal says everything it takes away (position, shift, wording, start date) being dropped
select is(pg_temp.remove_with(217, 118, '{"position":"CCTV"}') || ' '
          || (select count(*) from public.detachment_supervisors where detachment_id = pg_temp.u(217) and employee_id = pg_temp.u(118)),
          'SQLSTATE 22023 1', 'a removal with the position alone is an input error');
select is(pg_temp.remove_with(217, 118, jsonb_build_object('position', 'CCTV', 'shift', 'DS', 'promotion_order_label', null, 'position_since', pg_temp.d(50))) || ' '
          || (select count(*) from public.detachment_supervisors where detachment_id = pg_temp.u(217) and employee_id = pg_temp.u(118)),
          'stale 1', 'a removal with an old shift is stale and the assignment stays');
select is(pg_temp.save(1, 217, 117, '{"position":"Supervisor"}', '{"position":"Detachment Commander","reason":"x"}',
            jsonb_build_array(jsonb_build_object('detachment_id', pg_temp.u(219), 'position', 'Supervisor', 'position_since', pg_temp.d(50)))), 'not_assigned', 'a ticked site the person is not on');
-- catches: a stale screen overwriting someone else's change (the edited site, a ticked site, "Supervisor since")
select is(pg_temp.save(1, 217, 117, '{"position":"CCTV","shift":null}', '{"position":"Detachment Commander","shift":"NS","reason":"x"}'), 'stale', 'a stale edit is refused');
select is(pg_temp.save(1, 217, 117, '{"position":"Supervisor"}', '{"position":"Detachment Commander","reason":"x"}',
            jsonb_build_array(jsonb_build_object('detachment_id', pg_temp.u(218), 'position', 'CCTV', 'position_since', pg_temp.d(50)))), 'stale', 'a stale ticked site is refused');
select is(pg_temp.save(1, 217, 117, jsonb_build_object('position', 'Supervisor', 'supervisor_since', pg_temp.d(5)),
            jsonb_build_object('position', 'Detachment Commander', 'supervisor_since', pg_temp.d(4), 'reason', 'x')), 'stale', 'a stale "Supervisor since" is refused');
select is(pg_temp.hist(117, 217) || ' | ' || pg_temp.hist(117, 218) || ' | ' || (select coalesce(shift, '-') from public.detachment_supervisors where detachment_id = pg_temp.u(217) and employee_id = pg_temp.u(117))
            || ' | ' || (select count(*) from public.supervisor_profiles where employee_id = pg_temp.u(117)), 'SUP 50>now | SUP 50>now | - | 0', 'a stale edit writes nothing at all');
-- catches: saving one person rewriting the other people of the site; a ticked site not getting the position and date
update public.detachment_supervisors set shift = 'NS' where detachment_id = pg_temp.u(217) and employee_id = pg_temp.u(118);
select is(pg_temp.save(1, 217, 117, '{"position":"Supervisor","shift":null}', jsonb_build_object('position', 'Detachment Commander', 'shift', 'DS', 'position_since', null, 'reason', 'x') - 'position_since',
            jsonb_build_array(jsonb_build_object('detachment_id', pg_temp.u(218), 'position', 'Supervisor', 'position_since', pg_temp.d(50)))), 'saved', 'a save with a ticked site');
set constraints public.zz_supervisor_position_history immediate;
select is((select position || ' ' || shift from public.detachment_supervisors where detachment_id = pg_temp.u(217) and employee_id = pg_temp.u(118)), 'CCTV NS', 'another person''s edit survives');
select is(pg_temp.hist(117, 218) || ' | ' || (select coalesce(shift, '-') from public.detachment_supervisors where detachment_id = pg_temp.u(218) and employee_id = pg_temp.u(117)),
          'SUP 50>0, DC 0>now | -', 'the ticked site gets the position, not the shift');
set constraints public.zz_supervisor_position_history deferred;

-- ===== allowance ======================================================================================================================================================
-- catches: "Paste many" wiping a count or standard override that was set a moment before
select is(pg_temp.run(1, format('select public.save_supervisor_amounts(%L, %L)::text', pg_temp.u(219),
            jsonb_build_array(jsonb_build_object('employee_id', pg_temp.u(119), 'client_subsidized', 'pgTAP after', 'agency_subsidized', null,
              'expected_client_subsidized', 'pgTAP before', 'expected_agency_subsidized', null)))), '{"result": "saved", "changed": 1}', 'amounts save');
select is((select client_subsidized || '/' || count_override from public.detachment_supervisor_allowance where employee_id = pg_temp.u(119) and effective_to is null), 'pgTAP after/2',
          'the override kept');
create function pg_temp.amt(p_emp int, p_amount text, p_seen text) returns jsonb language sql as $$
  select jsonb_build_object('employee_id', pg_temp.u(p_emp), 'client_subsidized', p_amount, 'agency_subsidized', null, 'expected_client_subsidized', p_seen, 'expected_agency_subsidized', '') $$;
create function pg_temp.amounts(p_rows jsonb) returns text language sql as $$
  select pg_temp.run(1, format('select public.save_supervisor_amounts(%L, %L) ->> ''result''', pg_temp.u(219), p_rows)) $$;
create function pg_temp.rates() returns text language sql as $$
  select string_agg(right(employee_id::text, 3) || ' ' || client_subsidized, ', ' order by employee_id) from public.detachment_supervisor_allowance
   where detachment_id = pg_temp.u(219) and effective_to is null $$;
-- catches: a batch prepared from old amounts overwriting a newer one, or the rows before the old one staying written
select is(pg_temp.amounts(jsonb_build_array(pg_temp.amt(119, 'pgTAP third', 'pgTAP after') - 'expected_client_subsidized')), 'SQLSTATE 22023', 'every row says which amounts were on screen');
select is(pg_temp.amounts(jsonb_build_array(pg_temp.amt(119, 'pgTAP third', 'pgTAP after'), pg_temp.amt(165, 'pgTAP third', 'pgTAP never seen'))) || ' ' || pg_temp.rates(),
          'stale 119 pgTAP after', 'one old amount refuses the whole batch');
-- catches: an amount written for someone who was taken off the site, and inherited when they come back
select is(pg_temp.amounts(jsonb_build_array(pg_temp.amt(119, 'pgTAP third', 'pgTAP after'), pg_temp.amt(166, 'pgTAP third', null))) || ' ' || pg_temp.rates(),
          'stale 119 pgTAP after', 'someone no longer on the site refuses the whole batch');
-- catches: a save that fails at the allowance leaving the position, shift and history half written
create function pg_temp.boom() returns trigger language plpgsql as $$ begin raise exception 'pgTAP allowance failure'; end $$;
create trigger zzz_pgtap_boom before insert on public.detachment_supervisor_allowance for each row execute function pg_temp.boom();
select is(pg_temp.save(1, 220, 120, '{"position":"Supervisor","client_subsidized":null}', '{"position":"Detachment Commander","client_subsidized":"pgTAP x","reason":"x"}'),
          'SQLSTATE P0001', 'the failure surfaces');
drop trigger zzz_pgtap_boom on public.detachment_supervisor_allowance;
select is(pg_temp.hist(120, 220) || ' | ' || (select position from public.detachment_supervisors where detachment_id = pg_temp.u(220)), 'SUP 50>now | Supervisor', 'the whole save is undone');

-- ===== Supervisor since, corrections, reasons, signatories ================================================================================================================
create function pg_temp.since(p_user int, p_emp int, p_expected date, p_date date) returns text language sql as $$
  select pg_temp.run(p_user, format('select public.set_supervisor_since(%L) -> 0 ->> ''result''', jsonb_build_array(jsonb_build_object('employee_id', pg_temp.u(p_emp), 'expected', p_expected, 'date', p_date)))) $$;
-- catches: a Clients editor without HR rights unable to save the date the Supervisors tab shows
select is(pg_temp.since(1, 119, null, pg_temp.d(100)), 'saved', 'a Clients-only editor can save "Supervisor since"');
select is(pg_temp.since(6, 119, pg_temp.d(100), pg_temp.d(90)), 'saved', 'so can an HR-only editor');
select is(pg_temp.since(1, 119, pg_temp.d(100), pg_temp.d(80)) || ' ' || pg_temp.since(1, 119, null, pg_temp.d(80)) || ' ' || pg_temp.since(1, 119, pg_temp.d(90), pg_temp.d(-1))
          || ' ' || pg_temp.since(1, 119, pg_temp.d(90), pg_temp.d(3000)), 'stale stale future before_joining', 'stale, later than today and before joining are refused');
select is((select start_date from public.supervisor_profiles where employee_id = pg_temp.u(119)), pg_temp.d(90), 'refused rows write nothing');

create function pg_temp.pid(p_emp int, p_position text) returns bigint language sql as $$
  select id from public.supervisor_position_history where employee_id = pg_temp.u(p_emp) and position = p_position order by id limit 1 $$;
create function pg_temp.correct(p_id bigint, p_exp_start date, p_exp_end date, p_start date, p_end date) returns text language sql as $$
  select pg_temp.run(6, format('select public.correct_position_periods(%L) -> 0 ->> ''result''', jsonb_build_array(jsonb_build_object(
    'id', p_id, 'expected', jsonb_build_object('started_on', p_exp_start, 'ended_on', p_exp_end), 'started_on', p_start, 'ended_on', p_end)))) $$;
create temp table pid as select pg_temp.pid(121, 'Assistant Detachment Commander') as adc, pg_temp.pid(121, 'Supervisor') as sup;
-- catches: history corrections closing a current period, dating it after today, or overlapping the neighbour
select is(pg_temp.correct((select sup from pid), pg_temp.d(50), null, pg_temp.d(50), pg_temp.d(10)), 'not_allowed', 'a correction cannot close an open period');
select is(pg_temp.correct((select sup from pid), pg_temp.d(50), null, pg_temp.d(-1), null), 'future', 'a later date is refused by a correction');
select is(pg_temp.correct((select sup from pid), pg_temp.d(49), null, pg_temp.d(40), null), 'stale', 'a stale correction is refused');
select is(pg_temp.correct((select sup from pid), pg_temp.d(50), null, pg_temp.d(300), null), 'overlap', 'a start that would swallow the period before is refused');
select is(pg_temp.hist(121, 221), 'ADC 200>50, SUP 50>now', 'refused corrections write nothing');
select is(pg_temp.correct((select sup from pid), pg_temp.d(50), null, pg_temp.d(60), null), 'saved', 'a start moves');
select is(pg_temp.hist(121, 221), 'ADC 200>60, SUP 60>now', 'the shared boundary moves both periods');

-- the periods of one person at deleted sites as "<site letter> <started days ago>><ended days ago>"
create function pg_temp.gone(p_emp int) returns text language sql as $$
  select string_agg(right(detachment_name, 1) || ' ' || (pg_temp.d(0) - started_on) || '>' || (pg_temp.d(0) - ended_on), ', ' order by detachment_name, started_on)
    from public.supervisor_position_history where employee_id = pg_temp.u(p_emp) and detachment_id is null $$;
create function pg_temp.gid(p_emp int, p_site text, p_start int) returns bigint language sql as $$
  select id from public.supervisor_position_history where employee_id = pg_temp.u(p_emp) and detachment_name = 'pgTAP gone ' || p_site and started_on = pg_temp.d(p_start) $$;
-- catches: a date correction at one deleted site moving or removing the periods of another
select is(pg_temp.correct(pg_temp.gid(126, 'B', 50), pg_temp.d(50), pg_temp.d(20), pg_temp.d(60), pg_temp.d(15)) || ' ' || pg_temp.gone(126),
          'saved A 100>50, B 60>15, C 20>10', 'the neighbouring periods of other deleted sites stay');
select is(pg_temp.correct(pg_temp.gid(127, 'A', 100), pg_temp.d(100), pg_temp.d(50), pg_temp.d(110), pg_temp.d(50)) || ' ' || pg_temp.gone(127),
          'saved A 110>30, B 50>40', 'periods are joined within one deleted site only');

create function pg_temp.evidence(p_emp int, p_start int, p_end int, p_new_start int, p_new_end int) returns text language sql as $$
  select pg_temp.run(6, format('select public.correct_position_periods(%L) -> 0 ->> ''result''', jsonb_build_array(jsonb_build_object(
    'id', (select id from public.supervisor_position_history where employee_id = pg_temp.u(p_emp) and started_on = pg_temp.d(p_start)),
    'expected', jsonb_build_object('started_on', pg_temp.d(p_start), 'ended_on', pg_temp.d(p_end)),
    'started_on', pg_temp.d(p_new_start), 'ended_on', pg_temp.d(p_new_end), 'evidence_order_id', pg_temp.u(902))))) $$;
create function pg_temp.kept(p_emp int) returns text language sql as $$
  select string_agg((pg_temp.d(0) - started_on) || '>' || (pg_temp.d(0) - ended_on) || ' ' || coalesce(right(evidence_order_id::text, 3), '-'), ', ')
    from public.supervisor_position_history where employee_id = pg_temp.u(p_emp) $$;
-- catches: the evidence picked in a correction that joins two periods being dropped while the answer says saved
select is(pg_temp.evidence(128, 300, 200, 300, 100) || ' ' || pg_temp.kept(128), 'saved 300>50 902', 'the joined period keeps the evidence (the earlier one corrected)');
select is(pg_temp.evidence(129, 100, 50, 200, 50) || ' ' || pg_temp.kept(129), 'saved 300>50 902', 'the joined period keeps the evidence (the later one corrected)');

create function pg_temp.addp(p_from date, p_to date, p_position text default 'CCTV') returns text language sql as $$
  select pg_temp.run(6, format('select public.add_position_period(%L, %L, %L, %L, %L, %L, %L) ->> ''result''', pg_temp.u(121), pg_temp.u(221), p_position, p_from, p_to, 'pgTAP paper', 'paper')) $$;
-- catches: a typed earlier position overlapping a known one, staying open, or being dated after today
select is(pg_temp.addp(pg_temp.d(300), pg_temp.d(100)), 'overlap', 'an earlier position over a known one is refused');
select is(pg_temp.addp(pg_temp.d(300), null) || ' ' || pg_temp.addp(pg_temp.d(10), pg_temp.d(-1)) || ' ' || pg_temp.addp(pg_temp.d(300), pg_temp.d(200), 'Janitor'),
          'not_allowed future not_allowed', 'open, later than today and unknown positions are refused');
select is(pg_temp.addp(pg_temp.d(300), pg_temp.d(200)), 'saved', 'an earlier position is added');
select is(pg_temp.hist(121, 221), 'CCTV 300>200, ADC 200>60, SUP 60>now', 'as a closed period');

create function pg_temp.why(p_user int, p_id int, p_expected text, p_reason text) returns text language sql as $$
  select pg_temp.run(p_user, format('select public.add_classification_reason(%L, %L, %L) ->> ''result''', pg_temp.u(p_id), p_expected, p_reason)) $$;
-- catches: a reason written at the time of a promotion being overwritten later
select is(pg_temp.why(6, 802, 'pgTAP given at the time', 'pgTAP other'), 'given_at_time', 'a reason given at the time cannot be overwritten');
select is(pg_temp.why(6, 801, null, ' ') || ' ' || pg_temp.why(6, 801, null, 'pgTAP added') || ' ' || pg_temp.why(6, 801, null, 'pgTAP other') || ' ' || pg_temp.why(6, 801, 'pgTAP added', 'pgTAP corrected'),
          'reason_needed saved stale saved', 'a missing reason is added once and can then be corrected');
select is((select reason || '|' || (reason_added_by = pg_temp.u(6)) from public.employee_classification_changes where id = pg_temp.u(801)), 'pgTAP corrected|true', 'with who added it');

create function pg_temp.sigs() returns jsonb language sql as $$
  select coalesce(jsonb_agg(jsonb_build_object('role_label', role_label, 'name', name, 'title', title) order by sort_order, created_at, id), '[]') from public.promotion_order_signatories $$;
create function pg_temp.sign(p_user int, p_rows jsonb, p_expected jsonb) returns text language sql as $$
  select pg_temp.run(p_user, format('select public.save_promotion_signatories(%L, %L) ->> ''result''', p_rows, p_expected)) $$;
create temp table sig as select pg_temp.sigs() as was, '[{"role_label":"Noted by","name":"PGTAP Signer","title":""}]'::jsonb as new;
-- catches: two editors of the signatories replacing each other's list, or a half-filled row printing on a Promotion Order
select is(pg_temp.sign(7, (select new from sig), (select was from sig)), 'saved', 'a super admin replaces the list');
select is(pg_temp.sign(7, (select new from sig), (select was from sig)) || ' ' || pg_temp.sign(7, '[{"role_label":"Noted by","name":" "}]', pg_temp.sigs())
          || ' ' || pg_temp.sign(7, '[{"role_label":"","name":"X"}]', pg_temp.sigs()), 'stale name_needed role_needed', 'stale and incomplete lists are refused');
select is(pg_temp.sigs(), (select new from sig), 'the saved list is what was sent');

-- ===== merge ==========================================================================================================================================================
-- catches: a store merge losing the old site's history, or reading as if the people on both sites had left
select lives_ok(format('select public.merge_detachment(%L, %L); set constraints public.zz_supervisor_position_history immediate', pg_temp.u(231), pg_temp.u(232)), 'merge, trigger deferred');
set constraints public.zz_supervisor_position_history immediate;
select lives_ok(format('select public.merge_detachment(%L, %L)', pg_temp.u(233), pg_temp.u(234)), 'merge, trigger immediate');
set constraints public.zz_supervisor_position_history deferred;
select is(pg_temp.hist(131, 232) || ' | ' || pg_temp.hist(132, 232) || ' | ' || pg_temp.hist(133, 232), 'ADC 100>0, DC 50>now | SA 90>0, SA 60>now | SUP 80>now',
          'deferred: both lines of the people on both sites are kept, the single line moves open');
select is(pg_temp.hist(141, 234) || ' | ' || pg_temp.hist(132, 234) || ' | ' || pg_temp.hist(143, 234), 'ADC 100>0, DC 50>now | SA 90>0, SA 60>now | SUP 80>now', 'immediate: the same result');
select is((select string_agg(merged_away::text, ',' order by employee_id, detachment_id, started_on) from public.supervisor_position_history
            where employee_id in (pg_temp.u(131), pg_temp.u(132)) and detachment_id = pg_temp.u(232)), 'true,false,true,false', 'only the ends made by the merge are marked');

-- ===== access =========================================================================================================================================================
create temp table calls (fn text, q text);
insert into calls values
  ('save', format('select public.save_supervisor_assignment(%L, %L, %L, %L, %L)::text', pg_temp.u(219), pg_temp.u(119), '{"shift":null}', '{"shift":"DS"}', '[]')),
  ('remove', format('select public.remove_supervisor_assignment(%L, %L, %L, %L)::text', pg_temp.u(219), pg_temp.u(119), '{}', 'x')),
  ('amounts', format('select public.save_supervisor_amounts(%L, %L)::text', pg_temp.u(219), '[]')),
  ('since', format('select public.set_supervisor_since(%L)::text', '[]')),
  ('correct', format('select public.correct_position_periods(%L)::text', '[]')),
  ('add_period', format('select public.add_position_period(%L, %L, %L, %L, %L, %L, %L)::text', pg_temp.u(121), pg_temp.u(221), 'CCTV', pg_temp.d(900), pg_temp.d(800), 'x', 'manual')),
  ('reason', format('select public.add_classification_reason(%L, %L, %L)::text', pg_temp.u(801), 'pgTAP corrected', 'x')),
  ('signatories', format('select public.save_promotion_signatories(%L, %L)::text', '[]', '[]'));
-- catches: any write function being callable by someone without the section right (or by nobody signed in)
select is((select coalesce(string_agg(coalesce(w.n::text, 'anon') || ':' || c.fn || '=' || r.res, ', '), '')
             from (values (2), (3), (4), (5), (8), (null::int)) w(n), calls c, lateral (select pg_temp.run(w.n, c.q) as res) r
            where r.res is distinct from 'SQLSTATE 42501'), '', 'read-only admin, supervisor, SA, guard, no-section admin and anon are refused by every function');
select is((select string_agg(c.fn, ',' order by c.fn) from calls c where pg_temp.run(6, c.q) = 'SQLSTATE 42501'), 'amounts,remove,save,signatories', 'an HR-only editor cannot write the roster');
select is((select string_agg(c.fn, ',' order by c.fn) from calls c where c.fn in ('reason', 'signatories') and pg_temp.run(1, c.q) = 'SQLSTATE 42501'), 'reason,signatories',
          'a Clients-only editor cannot add HR reasons or change signatories');
-- catches: an internal helper (no caller check of its own) being callable over the API
select is((select coalesce(string_agg(p.proname || ' ' || r.rol, ', '), '') from pg_proc p, unnest(array['anon', 'authenticated', 'service_role']) r(rol)
            where p.pronamespace = 'public'::regnamespace
              and p.proname in ('supervisor_history_reconcile', 'supervisor_history_move', 'supervisor_periods_ok', 'supervisor_change_day', 'supervisor_doubled_days',
                                'supervisor_periods_normalize', 'supervisor_period_correct', 'supervisor_position_history_sync', 'apply_supervisor_allowance')
              and has_function_privilege(r.rol, p.oid, 'EXECUTE')), '', 'no session role can execute an internal helper');
select is(pg_temp.run(1, format('select public.supervisor_history_move(%L, %L, null, %L)::text', pg_temp.u(121), pg_temp.u(221), pg_temp.d(0))), 'SQLSTATE 42501', 'not even a Clients editor');
-- catches: the history or the promotions log (with reasons) being readable by accounts without Clients or HR
create function pg_temp.seen(p_user int) returns text language sql as $$
  select pg_temp.run(p_user, 'select (count(*) > 0)::text from public.supervisor_position_history') || '/' ||
         pg_temp.run(p_user, 'select (count(*) > 0)::text from public.employee_classification_changes') $$;
select is(pg_temp.seen(1) || ' ' || pg_temp.seen(2) || ' ' || pg_temp.seen(6), 'true/true true/true true/true', 'Clients or HR view reads both');
select is(pg_temp.seen(3) || ' ' || pg_temp.seen(4) || ' ' || pg_temp.seen(5) || ' ' || pg_temp.seen(8), 'false/false false/false false/false false/false',
          'supervisor, SA, guard and an admin without either section read neither');
select ok(pg_temp.seen(null) !~ 'true', 'anon reads neither');
-- catches: anything but the functions and the trigger writing the history
select is(pg_temp.run(1, 'with x as (delete from public.supervisor_position_history returning 1) select count(*)::text from x'), 'SQLSTATE 42501', 'no delete on the history');
select is(pg_temp.run(1, 'with x as (update public.supervisor_position_history set reason = ''x'' returning 1) select count(*)::text from x'), 'SQLSTATE 42501', 'no update on the history');
select ok(not has_table_privilege('service_role', 'public.supervisor_position_history', 'INSERT, UPDATE, DELETE'), 'service_role only reads the history');
-- catches: a read-only admin writing straight to the tables behind the screens
create function pg_temp.ins(p_table text) returns text language sql as $$
  select case p_table
    when 'roster' then format('with x as (insert into public.detachment_supervisors (detachment_id, employee_id) values (%L, %L) returning 1) select count(*)::text from x', pg_temp.u(240), pg_temp.u(150))
    when 'allowance' then format('with x as (insert into public.detachment_supervisor_allowance (detachment_id, employee_id, effective_from) values (%L, %L, current_date) returning 1) select count(*)::text from x', pg_temp.u(240), pg_temp.u(150))
    else 'with x as (insert into public.promotion_order_signatories (role_label, name, title) values (''pgTAP'', ''pgTAP'', '''') returning 1) select count(*)::text from x' end $$;
select is(pg_temp.run(2, pg_temp.ins('roster')) || ' ' || pg_temp.run(2, pg_temp.ins('allowance')) || ' ' || pg_temp.run(1, pg_temp.ins('signatories')),
          'SQLSTATE 42501 SQLSTATE 42501 SQLSTATE 42501', 'no insert without the right (signatories: not for a plain admin either)');
select is(pg_temp.run(2, 'with x as (update public.detachment_supervisors set shift = ''NS'' returning 1) select count(*)::text from x') || ' '
          || pg_temp.run(2, 'with x as (delete from public.detachment_supervisors returning 1) select count(*)::text from x') || ' '
          || pg_temp.run(2, 'with x as (delete from public.detachment_supervisor_allowance returning 1) select count(*)::text from x') || ' '
          || pg_temp.run(1, 'with x as (delete from public.promotion_order_signatories returning 1) select count(*)::text from x'),
          'SQLSTATE 42501 SQLSTATE 42501 SQLSTATE 42501 0', 'no update or delete either');
select is(pg_temp.run(7, pg_temp.ins('signatories')), '1', 'a super admin inserts a signatory');

-- ===== the list and the allowances are written through the functions ======================================================================================================
-- catches: the Clients editor losing a save through the functions (they run as their owner, the allowance step included) once sessions cannot write the tables
select is(pg_temp.save(1, 240, 150, '{"assigned":false}', '{"position":"Supervisor"}') || ' '
          || pg_temp.run(1, format('select public.save_supervisor_amounts(%L, %L) ->> ''result''', pg_temp.u(240), jsonb_build_array(jsonb_build_object(
               'employee_id', pg_temp.u(150), 'client_subsidized', 'pgTAP rate', 'agency_subsidized', null, 'expected_client_subsidized', null, 'expected_agency_subsidized', null)))),
          'saved saved', 'a Clients editor adds a person and an amount through the functions');
-- catches: the same editor writing the tables directly, past the checks, the reason and the history of the functions
select is(pg_temp.run(1, pg_temp.ins('roster')) || ' '
          || pg_temp.run(1, format('with x as (update public.detachment_supervisors set shift = ''NS'' where detachment_id = %L returning 1) select count(*)::text from x', pg_temp.u(240))) || ' '
          || pg_temp.run(1, format('with x as (delete from public.detachment_supervisors where detachment_id = %L returning 1) select count(*)::text from x', pg_temp.u(240))),
          'SQLSTATE 42501 SQLSTATE 42501 SQLSTATE 42501', 'a Clients editor cannot write the list directly');
select is(pg_temp.run(1, pg_temp.ins('allowance')) || ' '
          || pg_temp.run(1, format('with x as (update public.detachment_supervisor_allowance set client_subsidized = ''x'' where detachment_id = %L returning 1) select count(*)::text from x', pg_temp.u(240))) || ' '
          || pg_temp.run(1, format('with x as (delete from public.detachment_supervisor_allowance where detachment_id = %L returning 1) select count(*)::text from x', pg_temp.u(240))),
          'SQLSTATE 42501 SQLSTATE 42501 SQLSTATE 42501', 'nor the allowances');
select is(pg_temp.run(1, format('select public.apply_supervisor_allowance(%L, %L, %L, null, null, null)::text', pg_temp.u(240), pg_temp.u(150), 'x')),
          'SQLSTATE 42501', 'nor call the allowance step');
select is((select client_subsidized || '/' || (effective_to is null) from public.detachment_supervisor_allowance where detachment_id = pg_temp.u(240)), 'pgTAP rate/true',
          'and the saved amount stands');

-- one person saved as a detachment's whole list (NULL = an empty list)
create function pg_temp.first(p_user int, p_site int, p_emp int, p_position text default 'Supervisor') returns text language sql as $$
  select pg_temp.run(p_user, format('select public.sync_detachment_supervisors(%L, %L)::text', pg_temp.u(p_site),
    case when p_emp is null then '[]'::jsonb else jsonb_build_array(jsonb_build_object('employee_id', pg_temp.u(p_emp), 'position', p_position)) end)) $$;
create function pg_temp.listed(p_site int) returns text language sql as $$
  select coalesce(string_agg(right(employee_id::text, 3), ',' order by employee_id), '') from public.detachment_supervisors where detachment_id = pg_temp.u(p_site) $$;
-- catches: Add Detachment unable to save the first list of a new detachment
select is(pg_temp.first(1, 239, 151) || pg_temp.listed(239), '151', 'the first list of a detachment is saved');
-- catches: a whole-list save replacing or emptying a list that is already there
select is(pg_temp.first(1, 239, 152) || ' ' || pg_temp.first(1, 239, null) || ' ' || pg_temp.listed(239), 'SQLSTATE EWT01 SQLSTATE EWT01 151',
          'a second list from a signed-in caller is refused and nothing changes');
-- catches: the refusal reaching service_role, whose scripts replace a list
select is(pg_temp.first(0, 239, 152) || pg_temp.listed(239), '152', 'service_role replaces a list as before');
-- catches: a first list taking someone the per-person save refuses: a guard, someone who left, an unknown person or an unknown position
select is(pg_temp.first(1, 226, 161) || ' ' || pg_temp.first(1, 226, 122) || ' ' || pg_temp.first(1, 226, 999) || ' ' || pg_temp.first(1, 226, 153, 'pgTAP position')
            || ' ' || pg_temp.listed(226),
          'SQLSTATE EWT01 SQLSTATE EWT01 SQLSTATE EWT01 SQLSTATE EWT01 ', 'a first list with someone who cannot be added is refused and nothing is saved');
-- catches: Add Detachment losing a support role that is a guard by type, or a person saved without a position
select is(pg_temp.first(1, 226, 162, 'Safety Marshal') || pg_temp.listed(226) || ' ' || pg_temp.first(1, 227, 153, null) || pg_temp.listed(227), '162 153',
          'a support role by job title, and a row without a position, are saved');
-- catches: the eligibility check reaching service_role
select is(pg_temp.first(0, 227, 161) || pg_temp.listed(227), '161', 'service_role is not checked');
-- two rows of a first list, the first one a Security Assistant
create function pg_temp.pair(p_site int, p_a int, p_b int, p_b_position text default 'Security Assistant') returns text language sql as $$
  select pg_temp.run(1, format('select public.sync_detachment_supervisors(%L, %L)::text', pg_temp.u(p_site), jsonb_build_array(
    jsonb_build_object('employee_id', pg_temp.u(p_a), 'position', 'Security Assistant'),
    jsonb_build_object('employee_id', pg_temp.u(p_b), 'position', p_b_position)))) $$;
-- catches: a first list naming two Security Assistants (by position, or one by type), which the per-person save refuses
select is(pg_temp.pair(228, 152, 153) || ' ' || pg_temp.pair(228, 152, 132, 'Supervisor') || ' ' || pg_temp.listed(228),
          'SQLSTATE EWT01 SQLSTATE EWT01 ', 'a first list with two Security Assistants is refused and nothing is saved');
-- catches: the same person listed twice being counted as two, or one Security Assistant beside a supervisor being refused
select is(pg_temp.pair(228, 152, 152) || pg_temp.listed(228) || ' ' || pg_temp.pair(229, 152, 153, 'Supervisor') || pg_temp.listed(229), '152 152,153',
          'the same person listed twice counts once, and one Security Assistant passes');

-- ===== "Supervisor since" and the rest of the profile ==================================================================================================================
create function pg_temp.prof(p_user int, p_op text, p_emp int) returns text language sql as $$
  select pg_temp.run(p_user, format('with x as (%s returning 1) select count(*)::text from x', case p_op
    when 'insert' then format('insert into public.supervisor_profiles (employee_id) values (%L)', pg_temp.u(p_emp))
    when 'update' then format('update public.supervisor_profiles set start_date = %L where employee_id = %L', pg_temp.d(5), pg_temp.u(p_emp))
    else format('delete from public.supervisor_profiles where employee_id = %L', pg_temp.u(p_emp)) end)) $$;
-- catches: the profile table asking for less than the screens that edit it, or an editor of either section losing the write
select is(pg_temp.prof(2, 'insert', 151), 'SQLSTATE 42501', 'view of the sections only: no insert');
select is(pg_temp.prof(1, 'insert', 151) || ' ' || pg_temp.prof(2, 'update', 151) || ' ' || pg_temp.prof(2, 'delete', 151), '1 0 0', 'view of the sections only: no update, no delete');
select is(pg_temp.prof(1, 'update', 151) || ' ' || pg_temp.prof(1, 'delete', 151), '1 1', 'Clients edit alone writes the profile');
select is(pg_temp.prof(6, 'insert', 152) || ' ' || pg_temp.prof(6, 'update', 152) || ' ' || pg_temp.prof(6, 'delete', 152), '1 1 1', 'HR edit alone writes the profile');

select * from finish();
rollback;
