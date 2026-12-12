-- EW #3259: pgTAP for supabase/migrations/20270125100300_dtr_own_record_guard.sql. A SESSION non-admin may not insert, update, confirm, unconfirm or DELETE a dtr_entries cell on an employee
-- they own (employees.user_id or a linked_user_ids alias): refused 42501 / dtr_own_record_refused (the message tells it apart from an RLS 42501). Allowed: the same SA on another guard's cell
-- (delete included), the admin tier on its own cell, a SECURITY DEFINER path (an own sound-off derives the own cell), the service role. The same user's writes to a dar_entries line on their own record
-- are ALLOWED in an OPEN payroll period since migration 20270126100100 (owner 2026-12-09: the supervisor makes the DAR and may put themselves on a line): a non-admin SA (and their alias login) can add, amend, move, demote and whole-sheet-upsert their own DAR line, directly and through dar_save_entry_locked.
-- The dar_entries trigger stays for a CLOSED period (#3354 R1-B1): an own line cannot be added, changed, moved into or out of a closed day by a non-admin (42501 dar_own_line_refused); the admin tier and another guard's line pass. The DTR arms
-- above and resolve_dtr_conflict, which still refuses a non-admin actor who owns the guard (R2-B5), are unchanged. Each case names the failure it catches.
-- Synthetic data only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(60);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('26590000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('26590000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
-- rows touched by an UPDATE / DELETE of one cell (RLS hides a denied row: 0 rows, no error)
create function pg_temp.upd(p_id text, p_hours numeric) returns int language plpgsql as $$ declare n int; begin update public.dtr_entries set hours_rendered = p_hours, hours_worked = p_hours where id = p_id::uuid; get diagnostics n = row_count; return n; end $$;
create function pg_temp.del(p_id text) returns int language plpgsql as $$ declare n int; begin delete from public.dtr_entries where id = p_id::uuid; get diagnostics n = row_count; return n; end $$;
grant execute on function pg_temp.u(int), pg_temp.e(int), pg_temp.upd(text, numeric), pg_temp.del(text) to public;

-- users: 1 SA (owns employee 1) · 2 SA whose login is a linked alias of employee 1 · 3 admin (owns employee 3)
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-own-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 3) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['sa', 'supervisor'], status = 'active' where id in (pg_temp.u(1), pg_temp.u(2));
-- resolve_dtr_conflict also judges the actor's authority since #3250 (migration 20270211100100): the admin needs a classification that may edit Manhour (so the own-record allow below reaches the stale line)
delete from public.admin_section_restrictions where section_key = 'manhour';
update public.profiles set roles = array['admin'], admin_classifications = array['operations'], status = 'active' where id = pg_temp.u(3);
insert into public.employees (id, employee_type, status, user_id, linked_user_ids) values
  (pg_temp.e(1), 'sa', 'on_duty', pg_temp.u(1), array[pg_temp.u(2)]),
  (pg_temp.e(3), 'sa', 'on_duty', pg_temp.u(3), '{}'::uuid[]);
insert into public.employees (id, employee_type, status, linked_user_ids) values (pg_temp.e(10), 'guard', 'on_duty', '{}'::uuid[]);
insert into public.detachments (id, name, area, city, start_date) values ('26590000-0000-4000-8000-0000000d0001', 'pgTAP OWN A', 'NCR', 'Pgtap City', '2025-01-01');
-- employee 1 is a Security Assistant of the site: both of their logins reach the site's cells through the existing DTR policies
insert into public.detachment_supervisors (detachment_id, employee_id, position) values ('26590000-0000-4000-8000-0000000d0001', pg_temp.e(1), 'Security Assistant');
-- fixtures written as the owner role (not a session write): 701 own / 702 own to confirm / 703 other guard / 704 other guard / 705 own to delete / 706 the admin's own / 707 own for the service role / 708 own, confirmed
insert into public.dtr_entries (id, guard_id, detachment_id, work_date, status, shift, hours_rendered, hours_worked, confirmed_by, confirmed_at) values
  ('26590000-0000-4000-8000-000000000701', pg_temp.e(1),  '26590000-0000-4000-8000-0000000d0001', '2026-11-02', 'present', 'DS', 8, 8, null, null),
  ('26590000-0000-4000-8000-000000000702', pg_temp.e(1),  '26590000-0000-4000-8000-0000000d0001', '2026-11-03', 'present', 'DS', 8, 8, null, null),
  ('26590000-0000-4000-8000-000000000703', pg_temp.e(10), '26590000-0000-4000-8000-0000000d0001', '2026-11-02', 'present', 'DS', 8, 8, null, null),
  ('26590000-0000-4000-8000-000000000704', pg_temp.e(10), '26590000-0000-4000-8000-0000000d0001', '2026-11-03', 'present', 'DS', 8, 8, null, null),
  ('26590000-0000-4000-8000-000000000705', pg_temp.e(1),  '26590000-0000-4000-8000-0000000d0001', '2026-11-04', 'present', 'DS', 8, 8, null, null),
  ('26590000-0000-4000-8000-000000000706', pg_temp.e(3),  '26590000-0000-4000-8000-0000000d0001', '2026-11-05', 'present', 'DS', 8, 8, null, null),
  ('26590000-0000-4000-8000-000000000707', pg_temp.e(1),  '26590000-0000-4000-8000-0000000d0001', '2026-11-06', 'present', 'DS', 8, 8, null, null),
  ('26590000-0000-4000-8000-000000000708', pg_temp.e(1),  '26590000-0000-4000-8000-0000000d0001', '2026-11-07', 'present', 'DS', 8, 8, pg_temp.u(3), now());

-- DAR fixtures (owner role): posts, 801 own submitted line / 802 another guard's draft line / 803 own draft line (a colleague entered it) with times / 804 the admin's own and 805 another guard's submitted line
-- on the resolve date (the resolver reads the actor's tier only after its line lock, so the own-record cases of the resolve below need a submitted line to reach it)
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order) values
  ('26590000-0000-4000-8000-0000000c0001', '26590000-0000-4000-8000-0000000d0001', 'OWN1', 'pgTAP own post 1', 1),
  ('26590000-0000-4000-8000-0000000c0002', '26590000-0000-4000-8000-0000000d0001', 'OWN2', 'pgTAP own post 2', 2),
  ('26590000-0000-4000-8000-0000000c0003', '26590000-0000-4000-8000-0000000d0001', 'OWN3', 'pgTAP own post 3', 3);
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted) values
  ('26590000-0000-4000-8000-000000000801', '26590000-0000-4000-8000-0000000d0001', '26590000-0000-4000-8000-0000000c0001', '2026-11-20', 'DS', pg_temp.e(1),  '2026-11-20 08:00:00+08', '2026-11-20 20:00:00+08', 'present', 'submitted'),
  ('26590000-0000-4000-8000-000000000802', '26590000-0000-4000-8000-0000000d0001', '26590000-0000-4000-8000-0000000c0002', '2026-11-20', 'DS', pg_temp.e(10), '2026-11-20 08:00:00+08', '2026-11-20 20:00:00+08', 'present', 'draft'),
  ('26590000-0000-4000-8000-000000000803', '26590000-0000-4000-8000-0000000d0001', '26590000-0000-4000-8000-0000000c0003', '2026-11-21', 'DS', pg_temp.e(1),  '2026-11-21 08:00:00+08', '2026-11-21 20:00:00+08', 'present', 'draft'),
  ('26590000-0000-4000-8000-000000000804', '26590000-0000-4000-8000-0000000d0001', '26590000-0000-4000-8000-0000000c0003', '2026-11-20', 'DS', pg_temp.e(3),  '2026-11-20 08:00:00+08', '2026-11-20 20:00:00+08', 'present', 'submitted'),
  ('26590000-0000-4000-8000-000000000805', '26590000-0000-4000-8000-0000000d0001', '26590000-0000-4000-8000-0000000c0003', '2026-11-20', 'NS', pg_temp.e(10), '2026-11-20 20:00:00+08', '2026-11-20 23:00:00+08', 'present', 'submitted');
-- site B (#3354 R1-B1): in a payroll batch with an OPEN period for November and a CLOSED one for December 2026; site A above has no batch (open). Own lines are drafts (they claim nothing):
-- 811 own, closed day · 812 own, open day · 813 own, closed day (moved OUT to an open day below) · 814 another guard's, closed day
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day) values ('26590000-0000-4000-8000-0000000e0001', 9941, 1, 31, 1, 1);
insert into public.detachments (id, name, area, city, start_date, batch_id) values ('26590000-0000-4000-8000-0000000d0002', 'pgTAP OWN B', 'NCR', 'Pgtap City', '2025-01-01', '26590000-0000-4000-8000-0000000e0001');
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status) values
  ('PGTAP-OWN-NOV-open', '2026-11-01', '2026-11-30', '26590000-0000-4000-8000-0000000e0001', 'open'),
  ('PGTAP-OWN-DEC-closed', '2026-12-01', '2026-12-31', '26590000-0000-4000-8000-0000000e0001', 'closed');
insert into public.detachment_supervisors (detachment_id, employee_id, position) values ('26590000-0000-4000-8000-0000000d0002', pg_temp.e(1), 'Security Assistant');
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order) values
  ('26590000-0000-4000-8000-0000000c0011', '26590000-0000-4000-8000-0000000d0002', 'OWNB1', 'pgTAP own B post 1', 1),
  ('26590000-0000-4000-8000-0000000c0012', '26590000-0000-4000-8000-0000000d0002', 'OWNB2', 'pgTAP own B post 2', 2),
  ('26590000-0000-4000-8000-0000000c0013', '26590000-0000-4000-8000-0000000d0002', 'OWNB3', 'pgTAP own B post 3', 3);
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted) values
  ('26590000-0000-4000-8000-000000000811', '26590000-0000-4000-8000-0000000d0002', '26590000-0000-4000-8000-0000000c0011', '2026-12-10', 'DS', pg_temp.e(1),  '2026-12-10 08:00:00+08', '2026-12-10 20:00:00+08', 'present', 'draft'),
  ('26590000-0000-4000-8000-000000000812', '26590000-0000-4000-8000-0000000d0002', '26590000-0000-4000-8000-0000000c0012', '2026-11-10', 'DS', pg_temp.e(1),  '2026-11-10 08:00:00+08', '2026-11-10 20:00:00+08', 'present', 'draft'),
  ('26590000-0000-4000-8000-000000000813', '26590000-0000-4000-8000-0000000d0002', '26590000-0000-4000-8000-0000000c0013', '2026-12-12', 'DS', pg_temp.e(1),  '2026-12-12 08:00:00+08', '2026-12-12 20:00:00+08', 'present', 'draft'),
  ('26590000-0000-4000-8000-000000000814', '26590000-0000-4000-8000-0000000d0002', '26590000-0000-4000-8000-0000000c0013', '2026-12-10', 'DS', pg_temp.e(10), '2026-12-10 08:00:00+08', '2026-12-10 20:00:00+08', 'present', 'draft');
-- the amendment of 801 through the real RPC path, with the line's own optimistic lock (a changed time out)
create function pg_temp.amend801() returns void language plpgsql as $$
begin
  perform public.dar_save_entry_locked('26590000-0000-4000-8000-0000000d0001', '2026-11-20', '26590000-0000-4000-8000-0000000c0001', 'DS', pg_temp.e(1), 'present',
    '2026-11-20 08:00:00+08', '2026-11-20 23:00:00+08', null, '{}', pg_temp.u(1), false,
    (select updated_at from public.dar_entries where id = '26590000-0000-4000-8000-000000000801'), false);
end $$;
grant execute on function pg_temp.amend801() to public;

-- #3354 R2-B2: the deferred own-line check. pgTAP runs in ONE transaction, so a commit never comes: this helper writes an own-line row as the caller (the BEFORE trigger judges it against the OPEN period and
-- passes), then optionally CLOSES the November period of site B (as the table owner, after that BEFORE read: the close that commits between the read and the writer's commit), then fires the deferred trigger with
-- SET CONSTRAINTS ... IMMEDIATE. Returns 'sqlstate:message' of what raised; 'P0001:deferred_ok' = the deferred check passed. It always raises, so the savepoint of its exception block rolls back the row, the
-- close and the queued events of the helper: no residue for the cases that follow.
create function pg_temp.deferred_msg(p_sub uuid, p_guard uuid, p_kind text, p_close boolean) returns text language plpgsql as $$
begin
  -- the deferred events the earlier statements of this file queued are judged first, against the period as it is before the helper closes it (their failure would be reported as 'flush ...')
  begin
    set constraints zz_dar_entries_own_line_final_trg immediate;
    set constraints zz_dar_entries_own_line_final_trg deferred;
  exception when others then return 'flush ' || sqlstate || ':' || sqlerrm;
  end;
  perform set_config('request.jwt.claims', json_build_object('sub', p_sub, 'role', 'authenticated')::text, true);
  if p_kind = 'update' then
    update public.dar_entries set time_out = '2026-11-10 23:30:00+08' where id = '26590000-0000-4000-8000-000000000812';
  else
    insert into public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
      values ('26590000-0000-4000-8000-0000000d0002', '26590000-0000-4000-8000-0000000c0011', '2026-11-16', 'DS', p_guard, 'present', 'draft');
  end if;
  if p_close then
    reset role;
    update public.payroll_periods set status = 'closed' where period_code = 'PGTAP-OWN-NOV-open';
    set local role authenticated;
  end if;
  set constraints zz_dar_entries_own_line_final_trg immediate;
  raise exception 'deferred_ok';
exception when others then return sqlstate || ':' || sqlerrm;
end $$;
grant execute on function pg_temp.deferred_msg(uuid, uuid, text, boolean) to public;

-- resolve_dtr_conflict (service role only): the explicit actor is judged inside the RPC. The helper returns the error text of a refused call, 'ok' when the call went through.
create function pg_temp.resolve_msg(p_actor uuid, p_guard uuid) returns text language plpgsql as $$
begin
  perform public.resolve_dtr_conflict(p_guard, '2026-11-20'::date, '26590000-0000-4000-8000-0000000d0001'::uuid, '26590000-0000-4000-8000-000000000801'::uuid, 'keep_dar', p_actor, '{}'::jsonb, null);
  return 'ok';
exception when others then return sqlerrm;
end $$;
grant execute on function pg_temp.resolve_msg(uuid, uuid) to public;
select ok(exists (select 1 from pg_trigger t where t.tgrelid = 'public.dtr_entries'::regclass and t.tgname = 'dtr_entries_own_record_guard_trg' and t.tgenabled = 'O'),
  'the own-record guard trigger is installed and enabled (FAILS IF the migration did not take effect)');

-- the fixtures above queued deferred own-line events (the owner-role inserts, no JWT claims): fire them now, while no session claims are set, so that they are not judged later under the SA's claims
set constraints zz_dar_entries_own_line_final_trg immediate;
set constraints zz_dar_entries_own_line_final_trg deferred;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26590000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);

-- deny: the SA is the owner of employee 1
select throws_ok($$insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_rendered, hours_worked)
  values ('26590000-0000-4000-8000-0000000b0001', '26590000-0000-4000-8000-0000000d0001', '2026-11-10', 'present', 'DS', 8, 8)$$,
  '42501', 'dtr_own_record_refused', 'deny: an SA cannot add a cell on their own record through PostgREST (FAILS IF the app refusal is the only guard)');
select throws_ok($$update public.dtr_entries set hours_rendered = 12, hours_worked = 12 where id = '26590000-0000-4000-8000-000000000701'$$,
  '42501', 'dtr_own_record_refused', 'deny: an SA cannot raise the hours on their own cell (FAILS IF an SA pads their own DTR)');
select throws_ok($$update public.dtr_entries set confirmed_by = '26590000-0000-4000-8000-0000000a0001', confirmed_at = now() where id = '26590000-0000-4000-8000-000000000702'$$,
  '42501', 'dtr_own_record_refused', 'deny: an SA cannot confirm their own cell (FAILS IF the confirmer approves their own hours)');
select throws_ok($$update public.dtr_entries set confirmed_by = null, confirmed_at = null where id = '26590000-0000-4000-8000-000000000708'$$,
  '42501', 'dtr_own_record_refused', 'deny: an SA cannot unconfirm their own cell (FAILS IF a confirmed own cell can be reopened and edited)');
select throws_ok($$update public.dtr_entries set guard_id = '26590000-0000-4000-8000-0000000b0001' where id = '26590000-0000-4000-8000-000000000704'$$,
  '42501', 'dtr_own_record_refused', 'deny: an SA cannot move another guard''s cell onto their own record (FAILS IF only the old guard_id is judged)');
select throws_ok($$update public.dtr_entries set guard_id = '26590000-0000-4000-8000-0000000b0010' where id = '26590000-0000-4000-8000-000000000701'$$,
  '42501', 'dtr_own_record_refused', 'deny: an SA cannot move their own cell to another guard (FAILS IF only the new guard_id is judged)');

-- allow: the same SA on another guard's cell
select is(pg_temp.upd('26590000-0000-4000-8000-000000000703', 9), 1, 'allow: the same SA edits another guard''s cell (FAILS IF the rule blocks every write by an owner of any record)');
select lives_ok($$insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_rendered, hours_worked)
  values ('26590000-0000-4000-8000-0000000b0010', '26590000-0000-4000-8000-0000000d0001', '2026-11-10', 'present', 'DS', 8, 8)$$,
  'allow: the same SA adds a cell for another guard');
select is(pg_temp.upd('26590000-0000-4000-8000-000000000704', 8), 1, 'allow: the same SA confirms or updates another guard''s cell');
select throws_ok($$delete from public.dtr_entries where id = '26590000-0000-4000-8000-000000000705'$$,
  '42501', 'dtr_own_record_refused', 'deny: an SA cannot DELETE their own cell (FAILS IF a delete can drop a colleague''s hand-correction stamp and let the self-filed source re-derive the cell)');
select is(pg_temp.del('26590000-0000-4000-8000-000000000703'), 1, 'allow: the same SA deletes another guard''s cell (FAILS IF the delete rule blocks every delete by an owner of any record)');
-- a definer path: an own sound-off (SECURITY DEFINER derive trigger) writes the own cell; the caller is still the SA's session
select lives_ok($$insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at)
  values ('26590000-0000-4000-8000-0000000b0001', '26590000-0000-4000-8000-0000000a0001', '26590000-0000-4000-8000-0000000d0001', 'DS', 'start', now())$$,
  'allow: an own sound-off by the SA is accepted');
select is((select count(*)::int from public.dtr_entries where guard_id = pg_temp.e(1) and work_date = (now() at time zone 'Asia/Manila')::date), 1,
  'allow: the SECURITY DEFINER derive wrote the SA''s own DTR cell (FAILS IF the guard blocks the derive paths: a supervisor''s own sound-off would stop making their DTR)');

-- ---- DAR lines (owner 2026-12-09: the supervisor makes the DAR, so a supervisor MAY put themselves on a line and enter its times in an OPEN period; migration 20270126100100 narrowed the #3302 R1-B1 trigger to a CLOSED period): same SA, session role ----
select ok(exists (select 1 from pg_trigger t where t.tgrelid = 'public.dar_entries'::regclass and t.tgname = 'dar_entries_own_line_guard_trg' and t.tgenabled = 'O' and t.tgfoid = to_regprocedure('public.dar_entries_own_line_guard()'))
          and strpos((select p.prosrc from pg_proc p where p.oid = 'public.dar_entries_own_line_guard()'::regprocedure), 'dar__closed_sites') > 0,
  'the own-line guard trigger on dar_entries is enabled and judges the closed period (FAILS IF the migration dropped it: a supervisor could change their own line after the period closed)');
select lives_ok($$insert into public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
  values ('26590000-0000-4000-8000-0000000d0001', '26590000-0000-4000-8000-0000000c0002', '2026-11-22', 'NS', '26590000-0000-4000-8000-0000000b0001', 'present', 'draft')$$,
  'allow: an SA adds a DAR line for their own record through the API (FAILS IF an own-line refusal comes back: a supervisor could not put himself on his own post)');
select lives_ok($$update public.dar_entries set time_out = '2026-11-20 22:00:00+08' where id = '26590000-0000-4000-8000-000000000801'$$,
  'allow: an SA changes the time out of their own submitted DAR line directly (FAILS IF an own-line refusal comes back)');
select lives_ok($$select public.dar_save_entry_locked('26590000-0000-4000-8000-0000000d0001', '2026-11-23', '26590000-0000-4000-8000-0000000c0001', 'DS', '26590000-0000-4000-8000-0000000b0001', 'present',
  '2026-11-23 08:00:00+08', '2026-11-23 20:00:00+08', null, '{}', '26590000-0000-4000-8000-0000000a0001', false, null, false)$$,
  'allow: the save RPC takes a NEW line for the caller''s own record (FAILS IF dar_save_entry_locked refuses the supervisor''s own line)');
select lives_ok($$select pg_temp.amend801()$$,
  'allow: the save RPC takes an AMENDMENT of the caller''s own submitted line (FAILS IF the supervisor can no longer correct their own line through the DAR card)');
select lives_ok($$select public.dar_save_entry_locked('26590000-0000-4000-8000-0000000d0001', '2026-11-23', '26590000-0000-4000-8000-0000000c0002', 'DS', '26590000-0000-4000-8000-0000000b0010', 'present',
  '2026-11-23 08:00:00+08', '2026-11-23 20:00:00+08', null, '{}', '26590000-0000-4000-8000-0000000a0001', false, null, false)$$,
  'allow: the same SA saves a DAR line for another guard through the RPC (FAILS IF a save by an owner of any record is blocked)');
select lives_ok($$update public.dar_entries set time_out = '2026-11-20 19:00:00+08' where id = '26590000-0000-4000-8000-000000000802'$$,
  'allow: the same SA changes another guard''s DAR line');
select lives_ok($$update public.dar_entries set draft_or_submitted = 'submitted', is_late = true, photo_urls = array['x'] where id = '26590000-0000-4000-8000-000000000803'$$,
  'allow: the SA signs / submits a line a colleague entered for them without touching its hours (FAILS IF every supervisor listed on their own site''s sheet can no longer submit it)');
select lives_ok($$insert into public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
  values ('26590000-0000-4000-8000-0000000d0001', '26590000-0000-4000-8000-0000000c0003', '2026-11-21', 'DS', '26590000-0000-4000-8000-0000000b0001', '2026-11-21 08:00:00+08', '2026-11-21 20:00:00+08', 'present', 'submitted')
  on conflict (detachment_id, work_date, post_id, shift) do update set draft_or_submitted = excluded.draft_or_submitted, time_in = excluded.time_in, time_out = excluded.time_out$$,
  'allow: a whole-sheet upsert that re-sends the own line unchanged passes (FAILS IF the BEFORE INSERT of the upsert refuses before the conflict is known)');
select lives_ok($$insert into public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
  values ('26590000-0000-4000-8000-0000000d0001', '26590000-0000-4000-8000-0000000c0003', '2026-11-21', 'DS', '26590000-0000-4000-8000-0000000b0001', '2026-11-21 08:00:00+08', '2026-11-21 23:00:00+08', 'present', 'submitted')
  on conflict (detachment_id, work_date, post_id, shift) do update set time_out = excluded.time_out$$,
  'allow: a whole-sheet upsert that CHANGES the own line''s time out passes (FAILS IF the supervisor''s whole-sheet submit of their own line is refused)');
select lives_ok($$update public.dar_entries set work_date = '2026-11-25' where id = '26590000-0000-4000-8000-000000000803'$$,
  'allow: an SA moves their own DAR line to another work date (FAILS IF an own-line key-change refusal comes back)');
select lives_ok($$update public.dar_entries set draft_or_submitted = 'draft' where id = '26590000-0000-4000-8000-000000000803'$$,
  'allow: an SA takes their own filed DAR line back to draft (FAILS IF an own-line demotion refusal comes back)');
select lives_ok($$update public.dar_entries set guard_id = '26590000-0000-4000-8000-0000000b0001' where detachment_id = '26590000-0000-4000-8000-0000000d0001' and work_date = '2026-11-23' and post_id = '26590000-0000-4000-8000-0000000c0002' and shift = 'DS'$$,
  'allow: an SA moves another guard''s DAR line onto their own record (FAILS IF the old own-line move refusal comes back)');

-- site B, open November / closed December (#3354 R1-B1)
select lives_ok($$insert into public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
  values ('26590000-0000-4000-8000-0000000d0002', '26590000-0000-4000-8000-0000000c0011', '2026-11-11', 'DS', '26590000-0000-4000-8000-0000000b0001', 'present', 'draft')$$,
  'allow: an SA adds their own DAR line on a day of an OPEN period (FAILS IF the closed-period rule is applied to every period)');
select lives_ok($$update public.dar_entries set time_out = '2026-11-10 22:00:00+08' where id = '26590000-0000-4000-8000-000000000812'$$,
  'allow: an SA changes the hours of their own DAR line in an OPEN period (FAILS IF the closed-period rule refuses every own-line hours change)');
select throws_ok($$insert into public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
  values ('26590000-0000-4000-8000-0000000d0002', '26590000-0000-4000-8000-0000000c0012', '2026-12-10', 'DS', '26590000-0000-4000-8000-0000000b0001', '2026-12-10 08:00:00+08', '2026-12-10 20:00:00+08', 'present', 'draft')$$,
  '42501', 'dar_own_line_refused', 'deny: an SA cannot add their own DAR line on a day of a CLOSED period (FAILS IF a supervisor can put hours on their own record after the period closed)');
select throws_ok($$update public.dar_entries set time_out = '2026-12-10 23:00:00+08' where id = '26590000-0000-4000-8000-000000000811'$$,
  '42501', 'dar_own_line_refused', 'deny: an SA cannot change the hours of their own DAR line in a CLOSED period directly (FAILS IF the supervisor UPDATE policy, which has no period predicate, is the only guard)');
select throws_ok($$update public.dar_entries set work_date = '2026-12-11' where id = '26590000-0000-4000-8000-000000000812'$$,
  '42501', 'dar_own_line_refused', 'deny: an SA cannot move their own line from an open day INTO a closed day (FAILS IF only the old key is judged)');
select throws_ok($$update public.dar_entries set work_date = '2026-11-12' where id = '26590000-0000-4000-8000-000000000813'$$,
  '42501', 'dar_own_line_refused', 'deny: an SA cannot move their own line OUT of a closed day (FAILS IF only the new key is judged: the closed day''s hours could be withdrawn)');
select throws_ok($$update public.dar_entries set draft_or_submitted = 'submitted' where id = '26590000-0000-4000-8000-000000000811'$$,
  '42501', 'dar_own_line_refused', 'deny: an SA cannot file their own draft line of a CLOSED period by changing only draft_or_submitted (FAILS IF the no-change bypass lets a draft become payable after the close)');
select throws_ok($$insert into public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, time_in, time_out, status_code, draft_or_submitted)
  values ('26590000-0000-4000-8000-0000000d0002', '26590000-0000-4000-8000-0000000c0011', '2026-12-10', 'DS', '26590000-0000-4000-8000-0000000b0001', '2026-12-10 08:00:00+08', '2026-12-10 20:00:00+08', 'present', 'submitted')
  on conflict (detachment_id, work_date, post_id, shift) do update set draft_or_submitted = excluded.draft_or_submitted$$,
  '42501', 'dar_own_line_refused', 'deny: the same filing as an upsert of an identical own draft of a CLOSED period is refused (FAILS IF the INSERT re-send exemption lets the ON CONFLICT DO UPDATE file it)');
select lives_ok($$update public.dar_entries set draft_or_submitted = 'submitted' where id = '26590000-0000-4000-8000-000000000812'$$,
  'allow: an SA files their own draft line of an OPEN period (FAILS IF the closed-period rule refuses every draft -> filed change)');
select lives_ok($$update public.dar_entries set time_out = '2026-12-10 19:00:00+08' where id = '26590000-0000-4000-8000-000000000814'$$,
  'allow: the same SA changes ANOTHER guard''s DAR line in a closed period (FAILS IF the closed-period rule reaches lines that are not the caller''s own)');

-- the deferred check at commit (#3354 R2-B2): the BEFORE trigger's read is unlocked, so a close that commits after it must still be seen when the writer commits
select ok(exists (select 1 from pg_trigger t where t.tgrelid = 'public.dar_entries'::regclass and t.tgname = 'zz_dar_entries_own_line_final_trg' and t.tgenabled = 'O' and not t.tgisinternal
                    and t.tgfoid = to_regprocedure('public.dar_entries_own_line_guard()') and t.tgconstraint <> 0 and t.tgdeferrable and t.tginitdeferred)
          and strpos((select p.prosrc from pg_proc p where p.oid = 'public.dar_entries_own_line_guard()'::regprocedure), 'new.work_date, v_lock)') > 0
          and strpos((select p.prosrc from pg_proc p where p.oid = 'public.dar_entries_own_line_guard()'::regprocedure), 'v_lock boolean := (tg_when = ''AFTER'')') > 0,
  'the deferred own-line check is an enabled, deferrable initially deferred constraint trigger bound to the guard, and its AFTER call takes the locking read (FAILS IF the lock arg is dropped: a close committing after the BEFORE read is not seen)');
-- R3-B1: an isolation level cannot be changed inside pgTAP's one transaction (SET TRANSACTION ISOLATION LEVEL must come before any query), so the refusal is asserted from the function source, not by running it under REPEATABLE READ
select ok(length((select p.prosrc from pg_proc p where p.oid = 'public.dar_entries_own_line_guard()'::regprocedure)) - length(replace((select p.prosrc from pg_proc p where p.oid = 'public.dar_entries_own_line_guard()'::regprocedure), 'transaction_isolation', '')) = 2 * length('transaction_isolation')
          and strpos((select p.prosrc from pg_proc p where p.oid = 'public.dar_entries_own_line_guard()'::regprocedure), 'v_lock and current_setting(''transaction_isolation'') <> ''read committed''') > 0
          and strpos((select p.prosrc from pg_proc p where p.oid = 'public.dar_entries_own_line_guard()'::regprocedure), 'transaction_isolation') < strpos((select p.prosrc from pg_proc p where p.oid = 'public.dar_entries_own_line_guard()'::regprocedure), 'dar__closed_sites'),
  'the deferred own-line check refuses a non-READ COMMITTED transaction before it takes any lock, in the UPDATE and the INSERT branch (source inspection; FAILS IF the isolation check is dropped: under REPEATABLE READ the locking read would use a snapshot older than the lock and miss a close committed meanwhile)');
select is(pg_temp.deferred_msg(pg_temp.u(1), pg_temp.e(1), 'update', true), '42501:dar_own_line_refused',
  'deny: a time-out amendment of an own line that passed the BEFORE check is refused at commit once the period closed meanwhile (FAILS IF only the unlocked BEFORE read judges it: the amendment commits after the close)');
select is(pg_temp.deferred_msg(pg_temp.u(1), pg_temp.e(1), 'insert', true), '42501:dar_own_line_refused',
  'deny: a new own line that passed the BEFORE check is refused at commit once the period closed meanwhile (FAILS IF the deferred INSERT applies the re-send exemption to the row itself)');
select is(pg_temp.deferred_msg(pg_temp.u(1), pg_temp.e(1), 'update', false), 'P0001:deferred_ok',
  'allow: the same amendment commits when the period stays open (FAILS IF the deferred check refuses every own-line change)');
select is(pg_temp.deferred_msg(pg_temp.u(1), pg_temp.e(10), 'insert', true), 'P0001:deferred_ok',
  'allow: another guard''s new line passes the deferred check although the period closed (FAILS IF the deferred check reaches lines that are not the caller''s own)');
select is(pg_temp.deferred_msg(pg_temp.u(3), pg_temp.e(3), 'insert', true), 'P0001:deferred_ok',
  'allow: an admin-tier user''s own new line passes the deferred check in a closed period (FAILS IF the admin exemption is missing from the deferred call)');

-- allow: the owner through a linked alias login
select set_config('request.jwt.claims', '{"sub":"26590000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select lives_ok($$update public.dar_entries set time_out = '2026-11-20 21:30:00+08' where id = '26590000-0000-4000-8000-000000000801'$$,
  'allow: the linked-alias login of the employee changes their DAR line too (FAILS IF an own-line refusal comes back for an alias login)');
select throws_ok($$update public.dtr_entries set hours_rendered = 12, hours_worked = 12 where id = '26590000-0000-4000-8000-000000000701'$$,
  '42501', 'dtr_own_record_refused', 'deny: the linked-alias login of the employee cannot edit their cell either (FAILS IF only user_id is compared)');

-- allow: the admin tier on its own record
select set_config('request.jwt.claims', '{"sub":"26590000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is(pg_temp.upd('26590000-0000-4000-8000-000000000706', 10), 1, 'allow: an admin-tier user edits their own cell (FAILS IF the admin exemption is lost)');
select lives_ok($$insert into public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
  values ('26590000-0000-4000-8000-0000000d0001', '26590000-0000-4000-8000-0000000c0001', '2026-11-22', 'DS', '26590000-0000-4000-8000-0000000b0003', 'present', 'draft')$$,
  'allow: an admin-tier user adds a DAR line for their own record');

select lives_ok($$insert into public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
  values ('26590000-0000-4000-8000-0000000d0002', '26590000-0000-4000-8000-0000000c0011', '2026-12-14', 'DS', '26590000-0000-4000-8000-0000000b0003', 'present', 'draft')$$,
  'allow: an admin-tier user adds a DAR line for their own record in a CLOSED period (FAILS IF the admin exemption is lost)');

reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(pg_temp.upd('26590000-0000-4000-8000-000000000707', 11), 1, 'allow: the service role writes an own-employee cell (FAILS IF correction RPCs / server actions on the admin client are blocked)');
select lives_ok($$insert into public.dar_entries (detachment_id, post_id, work_date, shift, guard_id, status_code, draft_or_submitted)
  values ('26590000-0000-4000-8000-0000000d0001', '26590000-0000-4000-8000-0000000c0001', '2026-11-22', 'NS', '26590000-0000-4000-8000-0000000b0001', 'present', 'draft')$$,
  'allow: the service role writes an own-employee DAR line');

select is(pg_temp.resolve_msg(pg_temp.u(1), pg_temp.e(1)), 'dar_own_line_refused', 'deny: a non-admin actor resolving a conflict on the record they own is refused (FAILS IF an account linked after the app check can still pick its own paid hours)');
select is(pg_temp.resolve_msg(pg_temp.u(2), pg_temp.e(1)), 'dar_own_line_refused', 'deny: a linked-alias actor is refused on the same record (FAILS IF only employees.user_id is compared)');
select is(pg_temp.resolve_msg(pg_temp.u(3), pg_temp.e(3)), 'This cell changed while you were looking.', 'allow: an admin-tier actor passes the own-record check on the record they own and fails only at the stale line id (FAILS IF the admin exemption is lost: the message would be dar_own_line_refused)');
select isnt(pg_temp.resolve_msg(pg_temp.u(1), pg_temp.e(10)), 'dar_own_line_refused', 'allow: the same non-admin actor passes the own-record check for another guard (FAILS IF every resolve by an owner of any record is refused)');

reset role;
select set_config('request.jwt.claims', '', true);
select is((select hours_rendered from public.dtr_entries where id = '26590000-0000-4000-8000-000000000701'), 8::numeric, 'the refused updates left the own cell untouched');
select is((select guard_id from public.dtr_entries where id = '26590000-0000-4000-8000-000000000704'), pg_temp.e(10), 'the refused move left the other guard''s cell on its guard');
select is((select count(*)::int from public.dtr_entries where id = '26590000-0000-4000-8000-000000000705'), 1, 'the refused delete left the own cell in place');
select is((select time_out from public.dar_entries where id = '26590000-0000-4000-8000-000000000801'), '2026-11-20 21:30:00+08'::timestamptz, 'the own DAR line''s last amendment (the alias login) landed (FAILS IF an allowed own-line write is silently swallowed)');
select is((select time_out from public.dar_entries where id = '26590000-0000-4000-8000-000000000811'), '2026-12-10 20:00:00+08'::timestamptz, 'the refused change left the own line of the closed period untouched');
select * from finish();
rollback;
