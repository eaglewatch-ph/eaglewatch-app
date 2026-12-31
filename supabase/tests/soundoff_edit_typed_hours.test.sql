-- EW #703: pgTAP for supabase/migrations/20270404100000_typed_hours_edit_keeps_confirmation.sql (edit_guard_soundoff_locked keeps the confirmation of a DTR record whose hours staff typed).
-- A file of its own, not an extension of guard_soundoff_locked_writes.test.sql: the open PR #700 changes that file's plan() line, so extending it would guarantee a merge conflict.
-- Each assertion names the production failure it catches. Synthetic data only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(11);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('70300000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid $$;
create function pg_temp.so(n int) returns uuid language sql immutable as $$ select ('70300000-0000-4000-8000-00000050' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.g(n int) returns uuid language sql immutable as $$ select ('70300000-0000-4000-8000-000000e0' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('70300000-0000-4000-8000-000000d0' || lpad(n::text, 4, '0'))::uuid $$;
-- the expected-row JSON of a stored row, and the judged neighbourhood [t-31d, t+2d] + predecessors, exactly as the app would send them
create function pg_temp.exp(p_id uuid) returns jsonb language sql stable as $$
  select jsonb_build_object('guard_id', guard_id, 'type', type, 'detachment_id', detachment_id,
           'submitted_at', to_char(submitted_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), 'submitted_by', submitted_by, 'filed_on_behalf', filed_on_behalf)
    from public.guard_soundoffs where id = p_id $$;
create function pg_temp.snap(p_id uuid) returns jsonb language sql stable as $$
  with t as (select guard_id g, submitted_at ts from public.guard_soundoffs where id = p_id),
  live as (
    select s.id, s.type, s.submitted_at, s.detachment_id from public.guard_soundoffs s, t
     where s.guard_id = t.g and s.deleted_at is null and s.type in ('start','end') and s.submitted_at between t.ts - interval '31 days' and t.ts + interval '2 days'
    union all (select s.id, s.type, s.submitted_at, s.detachment_id from public.guard_soundoffs s, t where s.guard_id = t.g and s.deleted_at is null and s.type = 'start' and s.submitted_at < t.ts - interval '31 days' order by s.submitted_at desc, s.id desc limit 1)
    union all (select s.id, s.type, s.submitted_at, s.detachment_id from public.guard_soundoffs s, t where s.guard_id = t.g and s.deleted_at is null and s.type = 'end' and s.submitted_at < t.ts - interval '31 days' order by s.submitted_at desc, s.id desc limit 1))
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'type', type, 'detachment_id', detachment_id,
           'submitted_at', to_char(submitted_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))), '[]'::jsonb) from live $$;
create function pg_temp.cells(p_det uuid, p_date text) returns jsonb language sql immutable as $$ select jsonb_build_array(jsonb_build_object('detachment_id', p_det, 'work_date', p_date)) $$;
create function pg_temp.edit(p_actor uuid, p_id uuid, p_right text, p_patch jsonb, p_cells jsonb default '[]', p_unconfirm date default null) returns text language sql as $$
  select (public.edit_guard_soundoff_locked(p_actor, p_id, p_right, p_patch, pg_temp.exp(p_id), pg_temp.snap(p_id), p_cells, '{}', p_unconfirm))->>'status' $$;

-- u(1) admin, u(2) sa assigned to the store, u(3) the guard login that filed the sound-offs
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-th-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 3) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active' where id = pg_temp.u(1);
update public.profiles set roles = array['sa'], status = 'active' where id = pg_temp.u(2);
update public.profiles set roles = array['guard'], status = 'active' where id = pg_temp.u(3);
insert into public.employees (id, employee_type, full_name, guard_code, user_id) values (pg_temp.g(10), 'guard', 'TH Staff 2', 'TH-10', pg_temp.u(2));
insert into public.employees (id, employee_type, full_name, guard_code) select pg_temp.g(n), 'guard', 'TH Guard ' || n, 'TH-' || n from generate_series(1, 6) n;
insert into public.detachments (id, name, area, city, start_date, batch_id) values (pg_temp.d(1), 'pgTAP TH (no batch: open)', 'NCR', 'Pgtap City', '2025-01-01', null);
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.d(1), pg_temp.g(10));

-- one End per guard on 2026-06-10 (guard 3: a Day-Off; guard 6: a Start alone, so no hours_worked), each deriving its DTR cell
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values
  (pg_temp.so(1), pg_temp.g(1), pg_temp.u(3), pg_temp.d(1), 'DS', 'end', '2026-06-10 17:00+08', 8),
  (pg_temp.so(2), pg_temp.g(2), pg_temp.u(3), pg_temp.d(1), 'DS', 'end', '2026-06-10 17:00+08', 8),
  (pg_temp.so(3), pg_temp.g(3), pg_temp.u(3), pg_temp.d(1), null, 'day_off', '2026-06-10 08:00+08', null),
  (pg_temp.so(4), pg_temp.g(4), pg_temp.u(3), pg_temp.d(1), 'DS', 'end', '2026-06-10 17:00+08', 8),
  (pg_temp.so(5), pg_temp.g(5), pg_temp.u(3), pg_temp.d(1), 'DS', 'end', '2026-06-10 17:00+08', 8),
  (pg_temp.so(6), pg_temp.g(6), pg_temp.u(3), pg_temp.d(1), 'DS', 'start', '2026-06-10 07:00+08', null);
-- what staff did by hand: guards 1 and 2 typed hours; guard 3 a hand-set day off (0 worked, nothing counted); guard 4 a hand edit without hours; guard 5 nothing;
-- guard 6 typed hours into hours_rendered only (what editDtrEntry leaves on a record made from a Start alone)
update public.dtr_entries set hours_worked = 10, hours_rendered = 9.5, manually_edited_at = '2026-06-11 08:00+08' where guard_id in (pg_temp.g(1), pg_temp.g(2)) and work_date = '2026-06-10';
update public.dtr_entries set hours_worked = 0, hours_rendered = null, manually_edited_at = '2026-06-11 08:00+08' where guard_id = pg_temp.g(3) and work_date = '2026-06-10';
update public.dtr_entries set hours_worked = null, hours_rendered = null, manually_edited_at = '2026-06-11 08:00+08' where guard_id = pg_temp.g(4) and work_date = '2026-06-10';
update public.dtr_entries set hours_rendered = 9.5, manually_edited_at = '2026-06-11 08:00+08' where guard_id = pg_temp.g(6) and work_date = '2026-06-10';
update public.dtr_entries set confirmed_by = pg_temp.u(1), confirmed_at = '2026-06-11 09:00+08' where guard_id in (select pg_temp.g(n) from generate_series(1, 6) n) and work_date = '2026-06-10';

-- deny: reason-only edit, own-site right, the cell judged
select is(pg_temp.edit(pg_temp.u(2), pg_temp.so(1), 'own-site', '{"edit_reason_code":"forgot"}', pg_temp.cells(pg_temp.d(1), '2026-06-10'), '2026-06-10'), 'ok', 'typed hours, reason-only edit: the edit itself is applied');
select ok((select hours_worked = 10 and hours_rendered = 9.5 and confirmed_by = pg_temp.u(1) and confirmed_at = '2026-06-11 09:00+08' from public.dtr_entries where guard_id = pg_temp.g(1) and work_date = '2026-06-10'),
  'deny: a reason-only staff edit of a confirmed typed-hours day keeps the hours and the confirmation (else DMC must re-confirm a figure that did not change)');

-- deny: a data change by the admin tier (no judged cells)
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(2), 'admin', '{"hours_rendered":6,"edit_reason_code":"incorrect_soundoff_data"}', '[]', '2026-06-10'), 'ok', 'typed hours, admin hours edit: the edit itself is applied');
select ok((select hours_rendered = 6 from public.guard_soundoffs where id = pg_temp.so(2))
      and (select hours_worked = 10 and hours_rendered = 9.5 and confirmed_by = pg_temp.u(1) and confirmed_at = '2026-06-11 09:00+08' from public.dtr_entries where guard_id = pg_temp.g(2) and work_date = '2026-06-10'),
  'deny: an admin edit that changes the End''s hours changes the sound-off and keeps the typed hours and the confirmation (the admin arm must not skip the exclusion)');

-- deny: the coalesce arm (hours_rendered null, 0 worked hours)
select is(pg_temp.edit(pg_temp.u(2), pg_temp.so(3), 'own-site', '{"edit_reason_code":"forgot"}', pg_temp.cells(pg_temp.d(1), '2026-06-10'), '2026-06-10'), 'ok', 'hand-set day off: the edit itself is applied');
select ok((select hours_worked = 0 and hours_rendered is null and confirmed_by = pg_temp.u(1) and confirmed_at = '2026-06-11 09:00+08' from public.dtr_entries where guard_id = pg_temp.g(3) and work_date = '2026-06-10'),
  'deny: a hand-set day off with 0 worked hours and nothing counted keeps its confirmation (0 is a typed figure; testing hours_rendered alone would drop it)');

-- deny: the other side of the coalesce (hours_rendered typed, hours_worked null)
select is(pg_temp.edit(pg_temp.u(2), pg_temp.so(6), 'own-site', '{"edit_reason_code":"forgot"}', pg_temp.cells(pg_temp.d(1), '2026-06-10'), '2026-06-10'), 'ok', 'typed hours over a Start alone: the edit itself is applied');
select ok((select hours_rendered = 9.5 and hours_worked is null and confirmed_by = pg_temp.u(1) and confirmed_at = '2026-06-11 09:00+08' from public.dtr_entries where guard_id = pg_temp.g(6) and work_date = '2026-06-10'),
  'deny: typed hours kept only in hours_rendered keep their confirmation (testing hours_worked alone would drop it)');

-- allow: still un-confirmed as before
select is(array[pg_temp.edit(pg_temp.u(2), pg_temp.so(4), 'own-site', '{"edit_reason_code":"forgot"}', pg_temp.cells(pg_temp.d(1), '2026-06-10'), '2026-06-10'),
                pg_temp.edit(pg_temp.u(2), pg_temp.so(5), 'own-site', '{"edit_reason_code":"forgot"}', pg_temp.cells(pg_temp.d(1), '2026-06-10'), '2026-06-10')],
  array['ok', 'ok'], 'no typed hours: both edits are applied');
select ok((select confirmed_by is null and confirmed_at is null from public.dtr_entries where guard_id = pg_temp.g(4) and work_date = '2026-06-10'),
  'allow: a hand-edited record with no hours is still un-confirmed (manually_edited_at alone must not keep it)');
select ok((select confirmed_by is null and confirmed_at is null from public.dtr_entries where guard_id = pg_temp.g(5) and work_date = '2026-06-10'),
  'allow: a confirmed record that was never hand-edited is still un-confirmed by a reason-only edit (hours alone must not keep it)');

select * from finish();
rollback;
