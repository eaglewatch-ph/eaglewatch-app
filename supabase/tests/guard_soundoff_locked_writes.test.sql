-- EW #2355: pgTAP for supabase/migrations/20261223100000_guard_soundoff_locked_writes.sql (trash / edit / restore RPCs, the pin helper, the three restated
-- duplicates tools, the restated period backstop). Each assertion names the production failure it catches. Synthetic data only (.invalid addresses, fixed
-- UUIDs); everything rolls back. The cross-session races are proved by scripts/sql-arms/20261223100000-guard-soundoff-locked-writes.mjs.
begin;
create extension if not exists pgtap with schema extensions;
select plan(616);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('27700000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid $$;
create function pg_temp.so(n int) returns uuid language sql immutable as $$ select ('27700000-0000-4000-8000-00000050' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.g(n int) returns uuid language sql immutable as $$ select ('27700000-0000-4000-8000-000000e0' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('27700000-0000-4000-8000-000000d0' || lpad(n::text, 4, '0'))::uuid $$;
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
-- trash with the judgment taken from the CURRENT state; p_cells / p_dates are what the app would judge
create function pg_temp.trash(p_actor uuid, p_id uuid, p_right text, p_cells jsonb, p_dates date[]) returns text language sql as $$
  select (public.trash_guard_soundoff_locked(p_actor, p_id, p_right, pg_temp.exp(p_id), pg_temp.snap(p_id), p_cells, p_dates))->>'status' $$;
create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'no error'; exception when others then return sqlstate; end $$;

insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-lw-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 8) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active' where id = pg_temp.u(1);
update public.profiles set roles = array['sa'], status = 'active' where id = pg_temp.u(2);
update public.profiles set roles = array['guard'], status = 'active' where id = pg_temp.u(3);
update public.profiles set roles = array['sa'], status = 'inactive' where id = pg_temp.u(4);
update public.profiles set roles = array['supervisor'], status = 'active' where id = pg_temp.u(5);
update public.profiles set roles = array['admin'], status = 'inactive' where id = pg_temp.u(6);
update public.profiles set roles = array['guard'], status = 'active' where id = pg_temp.u(7);
update public.profiles set roles = array['super_admin'], status = 'active' where id = pg_temp.u(8);
-- R1-B4 fixtures: u(2) is assigned to both stores (detachment_supervisors); u(5) is a supervisor with dated coverage of store 2 (April 2026)
insert into public.employees (id, employee_type, full_name, guard_code, user_id) values
  (pg_temp.g(10), 'guard', 'LW Staff 2', 'LW-10', pg_temp.u(2)), (pg_temp.g(11), 'guard', 'LW Staff 5', 'LW-11', pg_temp.u(5)),
  (pg_temp.g(12), 'guard', 'LW Guard 12', 'LW-12', null), (pg_temp.g(13), 'guard', 'LW Guard 13', 'LW-13', null),
  (pg_temp.g(14), 'guard', 'LW Guard 14', 'LW-14', null), (pg_temp.g(15), 'guard', 'LW Guard 15', 'LW-15', null),
  (pg_temp.g(16), 'guard', 'LW Guard 16', 'LW-16', null), (pg_temp.g(17), 'guard', 'LW Guard 17', 'LW-17', null),
  (pg_temp.g(18), 'guard', 'LW Guard 18', 'LW-18', null), (pg_temp.g(19), 'guard', 'LW Guard 19', 'LW-19', null),
  (pg_temp.g(20), 'guard', 'LW Guard 20', 'LW-20', null), (pg_temp.g(21), 'guard', 'LW Guard 21', 'LW-21', null);
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day) values ('27700000-0000-4000-8000-0000000b0001', 9902, 1, 15, 16, 20);
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status) values
  ('PGTAP-LW-P1', '2026-03-01', '2026-03-15', '27700000-0000-4000-8000-0000000b0001', 'closed'),
  ('PGTAP-LW-P2', '2026-03-16', '2026-03-31', '27700000-0000-4000-8000-0000000b0001', 'open');
insert into public.detachments (id, name, area, city, start_date, batch_id) values
  (pg_temp.d(1), 'pgTAP LW A', 'NCR', 'Pgtap City', '2025-01-01', '27700000-0000-4000-8000-0000000b0001'),
  (pg_temp.d(2), 'pgTAP LW B (no batch)', 'NCR', 'Pgtap City', '2025-01-01', null);
-- R1-B3 fixture (inserted here: the termination guard refuses a status write once session claims are set)
insert into public.detachments (id, name, area, city, start_date, status, end_date) values (pg_temp.d(3), 'pgTAP LW C (closed)', 'NCR', 'Pgtap City', '2025-01-01', 'terminated', '2026-03-20');
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.d(3), pg_temp.g(10));
insert into public.employees (id, employee_type, full_name, guard_code) select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n from generate_series(1, 9) n;
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.d(1), pg_temp.g(10)), (pg_temp.d(2), pg_temp.g(10));
insert into public.dar_supervisor_coverage (id, detachment_id, covering_employee_id, covering_from, covering_until) values
  ('27700000-0000-4000-8000-0000000c0001', pg_temp.d(2), pg_temp.g(11), '2026-04-01', '2026-04-30');

-- guard 1: THE #2355 SCENARIO. Start 14 Mar (closed period), Starts 17 and 18 Mar, End 18 Mar evening.
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(14), pg_temp.g(1), pg_temp.u(3), pg_temp.d(1), 'DS', 'start', '2026-03-14 08:00+08'),
  (pg_temp.so(17), pg_temp.g(1), pg_temp.u(3), pg_temp.d(1), 'DS', 'start', '2026-03-17 08:00+08'),
  (pg_temp.so(18), pg_temp.g(1), pg_temp.u(3), pg_temp.d(1), 'DS', 'start', '2026-03-18 08:00+08'),
  (pg_temp.so(19), pg_temp.g(1), pg_temp.u(3), pg_temp.d(1), 'DS', 'end', '2026-03-18 17:00+08');

-- ---- allow / gone ------------------------------------------------------------------------------------------------------------
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(18), 'admin', '[]'::jsonb, '{}'), 'ok', 'trash: a matching snapshot moves the row (a valid delete is never refused)');
select ok((select deleted_at is not null and deleted_by = pg_temp.u(1) from public.guard_soundoffs where id = pg_temp.so(18)), 'trash: deleted_at and deleted_by are stamped by the server');
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(18), 'admin', '[]'::jsonb, '{}'), 'gone', 'trash: an already-trashed row is gone, never a second write');
select is((public.trash_guard_soundoff_locked(pg_temp.u(1), pg_temp.so(9999), 'admin', '{}', '[]', '[]', '{}'))->>'status', 'gone', 'trash: an unknown id is gone');

-- ---- the #2355 sequence: a snapshot judged BEFORE another delete must not commit AFTER it -------------------------------------
select is((public.trash_guard_soundoff_locked(pg_temp.u(1), pg_temp.so(17), 'admin', pg_temp.exp(pg_temp.so(17)),
            (select jsonb_agg(x) from (select * from jsonb_array_elements(pg_temp.snap(pg_temp.so(17)))) y(x)) || jsonb_build_array(jsonb_build_object('id', pg_temp.so(18), 'type', 'start', 'detachment_id', pg_temp.d(1), 'submitted_at', '2026-03-18T00:00:00.000000Z')),
            '[]', '{}'))->>'status', 'conflict', 'trash: a neighbourhood that still holds an already-deleted row is a conflict (two deletes judged together would re-anchor the End onto a closed cell)');
select ok((select deleted_at is null from public.guard_soundoffs where id = pg_temp.so(17)), 'conflict: nothing was written');
select is((public.trash_guard_soundoff_locked(pg_temp.u(1), pg_temp.so(17), 'admin', pg_temp.exp(pg_temp.so(17)), '[]'::jsonb, '[]', '{}'))->>'status', 'conflict', 'trash: an empty / partial judged set is a conflict (the neighbours were never read)');
select is((public.trash_guard_soundoff_locked(pg_temp.u(1), pg_temp.so(17), 'admin', pg_temp.exp(pg_temp.so(17)) || '{"submitted_by": "27700000-0000-4000-8000-000000000099"}', pg_temp.snap(pg_temp.so(17)), '[]', '{}'))->>'status', 'conflict', 'trash: a target that is not the row that was judged is a conflict');

-- ---- DTR-cell pin: null-detachment cell ok, an unjudged detachment cell conflicts -----------------------------------------------
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(19), 'admin', '[]'::jsonb, array['2026-03-17'::date]), 'conflict', 'dtr pin: a touched date whose cell carries an unjudged non-null detachment is a conflict (the 17-Mar cell the derive left at D1)');
update public.dtr_entries set detachment_id = null where guard_id = pg_temp.g(1) and work_date = '2026-03-17';
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(19), 'admin', '[]'::jsonb, array['2026-03-17'::date]), 'ok', 'dtr pin: an unchanged no-detachment cell is open by the owner rule, so ok');

-- ---- rights, period, unknown ------------------------------------------------------------------------------------------------
-- fixture: these rows stand for a guard's OWN reports at the default marker; the derive trigger (every writer, R5-B3) would stamp a no-session row of a login that owns no guard row as filed on behalf, so it is off for this insert only
alter table public.guard_soundoffs disable trigger guard_soundoffs_derive_filed_on_behalf_trg;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf) values
  (pg_temp.so(31), pg_temp.g(2), pg_temp.u(3), pg_temp.d(1), 'DS', 'start', '2026-03-10 08:00+08', false),
  (pg_temp.so(32), pg_temp.g(2), pg_temp.u(2), pg_temp.d(1), 'DS', 'start', '2026-03-20 08:00+08', true),
  (pg_temp.so(33), pg_temp.g(2), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-04-20 08:00+08', false);
alter table public.guard_soundoffs enable trigger guard_soundoffs_derive_filed_on_behalf_trg;
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(31), 'own-site', pg_temp.cells(pg_temp.d(1), '2026-03-10'), array['2026-03-10'::date]), 'period_closed', 'deny: a non-admin right on a cell of a closed payroll period is refused (own-site)');
select is(pg_temp.trash(pg_temp.u(3), pg_temp.so(31), 'own-report', pg_temp.cells(pg_temp.d(1), '2026-03-10'), array['2026-03-10'::date]), 'period_closed', 'deny: a guard''s OWN report in a closed period is refused in the RPC too (bulk used to skip this check)');
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(32), 'own-site', pg_temp.cells(pg_temp.d(1), '2026-03-20'), array['2026-03-20'::date]), 'ok', 'allow: own-site in an OPEN period');
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(33), 'own-site', pg_temp.cells('27700000-0000-4000-8000-0000000dffff', '2026-04-20'), '{}'), 'unknown', 'deny: a judged cell whose detachment row is missing is unknown (fail closed)');
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(33), 'own-site', pg_temp.cells(pg_temp.d(2), '2026-04-20'), array['2026-04-20'::date]), 'ok', 'allow: a detachment with no payroll batch is open');
update public.guard_soundoffs set deleted_at = null, deleted_by = null where id = pg_temp.so(33);
select is(pg_temp.trash(pg_temp.u(4), pg_temp.so(33), 'own-site', pg_temp.cells(pg_temp.d(2), '2026-04-20'), array['2026-04-20'::date]), 'refused', 'deny: an actor deactivated between judge and write is refused');
select is(pg_temp.trash(pg_temp.u(6), pg_temp.so(33), 'admin', '[]'::jsonb, '{}'), 'refused', 'deny: an INACTIVE admin-tier profile is not an admin');
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(33), 'admin', '[]'::jsonb, '{}'), 'refused', 'deny: a caller claiming the admin right without the admin tier is refused (the right is re-verified in SQL)');
select is(pg_temp.trash(pg_temp.u(7), pg_temp.so(33), 'own-report', pg_temp.cells(pg_temp.d(2), '2026-04-20'), array['2026-04-20'::date]), 'refused', 'deny: own-report by someone who is not the row''s submitter is refused');
select is(pg_temp.trash(pg_temp.u(3), pg_temp.so(33), 'own-site', '[]'::jsonb, '{}'), 'refused', 'deny: own-site for a plain guard profile (no sa / supervisor role) is refused');
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(33), 'own-site', pg_temp.cells(pg_temp.d(2), '2026-04-20'), array['2026-04-20'::date]), 'ok', 'allow: an active sa trashes an own-site row');
update public.guard_soundoffs set deleted_at = null, deleted_by = null where id = pg_temp.so(33);
-- an own-report on-behalf row has no own-report right even for its filer
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(32), 'own-report', '[]'::jsonb, '{}'), 'gone', 'sanity: so(32) was already trashed above');
update public.guard_soundoffs set deleted_at = null, deleted_by = null where id = pg_temp.so(32);
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(32), 'own-report', '[]'::jsonb, '{}'), 'refused', 'deny: a staff member keeps no own-report right over a row they filed on behalf (filed_on_behalf)');
select is(pg_temp.sqlstate_of(format('select public.trash_guard_soundoff_locked(%L, %L, ''cover'', ''{}'', ''[]'', ''[]'', ''{}'')', pg_temp.u(5), pg_temp.so(32))), '22023', 'deny: cover is an edit-only right, a trash with it is a bad argument');

-- ---- microsecond window, predecessor ----------------------------------------------------------------------------------------
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(41), pg_temp.g(3), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-05-20 08:00:00.000500+08'),
  (pg_temp.so(42), pg_temp.g(3), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-05-22 08:00:00.000500+08'),
  (pg_temp.so(43), pg_temp.g(3), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-05-22 08:00:00.000501+08'),
  (pg_temp.so(44), pg_temp.g(3), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-03-01 08:00+08');
select is((select count(*)::int from jsonb_array_elements(pg_temp.snap(pg_temp.so(41))) e where e ->> 'id' = pg_temp.so(42)::text), 1, 'fixture: a Start at exactly +2 days (microsecond-equal) is inside the window');
select is((select count(*)::int from jsonb_array_elements(pg_temp.snap(pg_temp.so(41))) e where e ->> 'id' = pg_temp.so(43)::text), 0, 'fixture: a Start at +2 days +1 microsecond is outside it (ms-truncation would have put it inside)');
select is((public.trash_guard_soundoff_locked(pg_temp.u(1), pg_temp.so(41), 'admin', pg_temp.exp(pg_temp.so(41)), pg_temp.snap(pg_temp.so(41)), '[]', '{}'))->>'status', 'ok', 'microsecond round trip: a 6-digit timestamp string compares equal as timestamptz');
update public.guard_soundoffs set deleted_at = null, deleted_by = null where id = pg_temp.so(41);
select is((public.trash_guard_soundoff_locked(pg_temp.u(1), pg_temp.so(41), 'admin', pg_temp.exp(pg_temp.so(41)), pg_temp.snap(pg_temp.so(41)) - 1, '[]', '{}'))->>'status', 'conflict', 'a window missing its +2-day boundary row is a conflict (the app read a narrower set than the trigger rebuilds)');
select is((select count(*)::int from jsonb_array_elements(pg_temp.snap(pg_temp.so(41))) e where e ->> 'id' = pg_temp.so(44)::text), 1, 'predecessor: the latest Start more than 31 days back is part of the judged set');

-- ---- edit ------------------------------------------------------------------------------------------------------------------
-- item 8 fixture: one store per post, and the edited row starts at post 2 WITH its store (so a move can be seen to re-stamp it)
insert into public.stores (id, name, area, detachment_id) values
  ('27700000-0000-4000-8000-0000000a0001', 'pgTAP LW store 1', 'NCR', pg_temp.d(1)),
  ('27700000-0000-4000-8000-0000000a0002', 'pgTAP LW store 2', 'NCR', pg_temp.d(2));
-- fixture: these rows stand for a guard's OWN reports at the default marker; the derive trigger (every writer, R5-B3) would stamp a no-session row of a login that owns no guard row as filed on behalf, so it is off for this insert only
alter table public.guard_soundoffs disable trigger guard_soundoffs_derive_filed_on_behalf_trg;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, store_id, shift, type, submitted_at) values
  (pg_temp.so(51), pg_temp.g(4), pg_temp.u(3), pg_temp.d(2), '27700000-0000-4000-8000-0000000a0002', 'DS', 'start', '2026-06-10 08:00+08');
alter table public.guard_soundoffs enable trigger guard_soundoffs_derive_filed_on_behalf_trg;
create function pg_temp.edit(p_actor uuid, p_id uuid, p_right text, p_patch jsonb, p_cells jsonb default '[]', p_unconfirm date default null) returns text language sql as $$
  select (public.edit_guard_soundoff_locked(p_actor, p_id, p_right, p_patch, pg_temp.exp(p_id), pg_temp.snap(p_id), p_cells, '{}', p_unconfirm))->>'status' $$;
select is(pg_temp.edit(pg_temp.u(2), pg_temp.so(51), 'own-site', '{"shift":"NS","hours_rendered":8.5,"edit_reason_code":"forgot","edit_reason_detail":"x"}'), 'ok', 'edit allow: an own-site patch of shift / hours / reason is applied');
select ok((select shift = 'NS' and hours_rendered = 8.5 and last_edited_by = pg_temp.u(2) and updated_at is not null from public.guard_soundoffs where id = pg_temp.so(51)), 'edit: the server sets updated_at and last_edited_by');
update public.dtr_entries set confirmed_by = pg_temp.u(1), confirmed_at = now() where guard_id = pg_temp.g(4) and work_date = '2026-06-10';
-- R1-B4 (reason-only patches: a data change makes the re-derive recreate the cell unconfirmed by itself): the un-confirm touches only a cell the app judged; a cell now at another store (a DAR reassignment after the pin) keeps its confirmation
select is(pg_temp.edit(pg_temp.u(2), pg_temp.so(51), 'own-site', '{"edit_reason_code":"forgot"}', pg_temp.cells(pg_temp.d(1), '2026-06-10'), '2026-06-10'), 'ok', 'edit: with an un-confirm date it still applies');
select ok((select confirmed_by is not null from public.dtr_entries where guard_id = pg_temp.g(4) and work_date = '2026-06-10'), 'un-confirm deny (R1-B4): a non-admin edit leaves the confirmation of a cell whose store is not among the judged cells (a cell DAR moved to another store after the pin)');
select is(pg_temp.edit(pg_temp.u(2), pg_temp.so(51), 'own-site', '{"edit_reason_code":"forgot"}', pg_temp.cells(pg_temp.d(2), '2026-06-10'), '2026-06-10'), 'ok', 'edit: with the cell judged and an un-confirm date it applies');
select ok((select confirmed_by is null and confirmed_at is null from public.dtr_entries where guard_id = pg_temp.g(4) and work_date = '2026-06-10'), 'edit: the DMC un-confirm of a judged cell happens in the same transaction (a failed edit can no longer leave a confirmed stale cell)');
update public.dtr_entries set confirmed_by = pg_temp.u(1), confirmed_at = now() where guard_id = pg_temp.g(4) and work_date = '2026-06-10';
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(51), 'admin', '{"edit_reason_code":"forgot"}', '[]', '2026-06-10'), 'ok', 'edit: an admin edit with an un-confirm date applies');
select ok((select confirmed_by is null from public.dtr_entries where guard_id = pg_temp.g(4) and work_date = '2026-06-10'), 'un-confirm allow (R1-B4): the admin tier (no judged cells, no period lock) still un-confirms the anchored cell');
select is(pg_temp.sqlstate_of(format('select pg_temp.edit(%L, %L, ''own-site'', ''{"type":"end"}'')', pg_temp.u(2), pg_temp.so(51))), '22023', 'edit deny: own-site may not change type');
select is(pg_temp.sqlstate_of(format('select pg_temp.edit(%L, %L, ''own-site'', ''{"detachment_id":null}'')', pg_temp.u(2), pg_temp.so(51))), '22023', 'edit deny: own-site may not re-point the detachment');
select is(pg_temp.sqlstate_of(format('select pg_temp.edit(%L, %L, ''cover'', ''{"type":"end"}'')', pg_temp.u(5), pg_temp.so(51))), '22023', 'edit deny: cover may not change type');
select is(pg_temp.sqlstate_of(format('select pg_temp.edit(%L, %L, ''cover'', ''{"detachment_id":null}'')', pg_temp.u(5), pg_temp.so(51))), '22023', 'edit deny: cover may not re-point the detachment');
select is(pg_temp.sqlstate_of(format('select pg_temp.edit(%L, %L, ''own-report'', ''{"type":"end"}'')', pg_temp.u(3), pg_temp.so(51))), '22023', 'edit deny: own-report may not change type (admin only)');
select is(pg_temp.sqlstate_of(format('select pg_temp.edit(%L, %L, ''admin'', ''{"deleted_at":"2026-01-01"}'')', pg_temp.u(1), pg_temp.so(51))), '22023', 'edit deny: a key outside the allow-list (deleted_at) is refused even for the admin tier');
select is(pg_temp.sqlstate_of(format('select pg_temp.edit(%L, %L, ''admin'', ''{}'')', pg_temp.u(1), pg_temp.so(51))), '22023', 'edit deny: an empty patch is a bad argument');
-- item 8 (20270105110400): the DATABASE sets a sound-off's store from its post (guard_soundoffs_store_from_post_trg); the edit RPC takes no store_id key (20270105110300). Fixtures: d21 has no store, d22 two ACTIVE stores, d23 one inactive and one active.
insert into public.detachments (id, name, area, city, start_date) values
  (pg_temp.d(21), 'pgTAP LW no store', 'NCR', 'Pgtap City', '2025-01-01'), (pg_temp.d(22), 'pgTAP LW two stores', 'NCR', 'Pgtap City', '2025-01-01'), (pg_temp.d(23), 'pgTAP LW inactive+active', 'NCR', 'Pgtap City', '2025-01-01');
insert into public.stores (id, name, area, detachment_id, status) values
  ('27700000-0000-4000-8000-0000000a0003', 'pgTAP LW store 3', 'NCR', pg_temp.d(22), 'active'), ('27700000-0000-4000-8000-0000000a0004', 'pgTAP LW store 4', 'NCR', pg_temp.d(22), 'active'),
  ('27700000-0000-4000-8000-0000000a0005', 'pgTAP LW store 5 (inactive, sorts first)', 'NCR', pg_temp.d(23), 'inactive'), ('27700000-0000-4000-8000-0000000a0006', 'pgTAP LW store 6', 'NCR', pg_temp.d(23), 'active');
insert into public.employees (id, employee_type, full_name, guard_code) select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n from generate_series(90, 96) n;
create function pg_temp.store_of(p_so int) returns uuid language sql stable as $$ select store_id from public.guard_soundoffs where id = pg_temp.so(p_so) $$;
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(51), 'admin', '{"detachment_id":"27700000-0000-4000-8000-000000d00001"}'), 'ok', 'move: the admin tier moves a row to another post with NO store in the patch');
select ok((select detachment_id = pg_temp.d(1) and store_id = '27700000-0000-4000-8000-0000000a0001' from public.guard_soundoffs where id = pg_temp.so(51)), 'move (item 8): the PERSISTED row carries the new post AND the new post''s store, set by the trigger (an app-side lookup went stale when a store was relinked in between)');
select is(pg_temp.sqlstate_of(format('select pg_temp.edit(%L, %L, ''admin'', ''{"store_id":null}'')', pg_temp.u(1), pg_temp.so(51))), '22023', 'edit deny (item 8): even the admin tier may not send store_id (the database decides it)');
select is(pg_temp.sqlstate_of(format('select pg_temp.edit(%L, %L, ''own-site'', ''{"store_id":null}'')', pg_temp.u(2), pg_temp.so(51))), '22023', 'edit deny (item 8): own-site may not set the store');
select is(pg_temp.sqlstate_of(format('select pg_temp.edit(%L, %L, ''cover'', ''{"store_id":null}'')', pg_temp.u(5), pg_temp.so(51))), '22023', 'edit deny (item 8): cover may not set the store');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(51), 'admin', jsonb_build_object('detachment_id', pg_temp.d(21))), 'ok', 'move to a post with no store applies');
select ok(pg_temp.store_of(51) is null, 'no store at the new post: the old post''s store is cleared, never kept');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(51), 'admin', jsonb_build_object('detachment_id', pg_temp.d(22))), 'ok', 'move to a post with two active stores applies');
select ok(pg_temp.store_of(51) is null, 'two active stores at the post: none is stamped (never one picked by id order)');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(51), 'admin', jsonb_build_object('detachment_id', pg_temp.d(23))), 'ok', 'move to a post with one inactive and one active store applies');
select is(pg_temp.store_of(51), '27700000-0000-4000-8000-0000000a0006'::uuid, 'only the ACTIVE store counts (the inactive one sorts first by id and must not win)');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, store_id, shift, type, submitted_at) values
  (pg_temp.so(7001), pg_temp.g(90), pg_temp.u(3), pg_temp.d(1), '27700000-0000-4000-8000-0000000a0002', 'DS', 'start', '2026-06-20 08:00+08'),
  (pg_temp.so(7005), pg_temp.g(94), pg_temp.u(3), pg_temp.d(21), '27700000-0000-4000-8000-0000000a0001', 'DS', 'start', '2026-06-20 08:00+08');
select is(pg_temp.store_of(7001), '27700000-0000-4000-8000-0000000a0001'::uuid, 'insert: a store_id sent by the writer (another post''s store) is overwritten by the post''s own store');
select ok(pg_temp.store_of(7005) is null, 'insert: a writer-sent store at a post that has none is cleared');
update public.guard_soundoffs set store_id = '27700000-0000-4000-8000-0000000a0002' where id = pg_temp.so(7001);
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(7001), 'admin', '{"shift":"NS"}'), 'ok', 'a shift-only edit applies');
select is(pg_temp.store_of(7001), '27700000-0000-4000-8000-0000000a0002'::uuid, 'the store is only re-decided when the POST changes (a shift edit leaves it)');
-- #2669 (20270112100400): a sound-off with NO post (only a Day-Off can be) carries the guard's HOME store (employees.store_id), so the site SA / supervisor read arm
-- (detachment_id is null and store_id = any(viewer_scope_store_ids())) can match it. g(97) is homed at store 2; g(98) has no home store; the post's store still wins whenever there is a post.
insert into public.employees (id, employee_type, full_name, guard_code, store_id) values
  (pg_temp.g(97), 'guard', 'LW Guard 97', 'LW-97', '27700000-0000-4000-8000-0000000a0002'), (pg_temp.g(98), 'guard', 'LW Guard 98', 'LW-98', null);
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(7101), pg_temp.g(97), pg_temp.u(3), null, null, 'day_off', '2026-06-27 09:00+08'),
  (pg_temp.so(7102), pg_temp.g(98), pg_temp.u(3), null, null, 'day_off', '2026-06-27 09:00+08'),
  (pg_temp.so(7103), pg_temp.g(97), pg_temp.u(3), pg_temp.d(1), null, 'day_off', '2026-06-28 09:00+08');
select is(pg_temp.store_of(7101), '27700000-0000-4000-8000-0000000a0002'::uuid, 'no-post Day-Off insert (#2669): the row carries the guard''s home store (it was stamped NULL, so no site SA could read it)');
select is((select store_id from public.dtr_entries where guard_id = pg_temp.g(97) and work_date = '2026-06-27' and status = 'day_off'), '27700000-0000-4000-8000-0000000a0002'::uuid, 'no-post Day-Off insert (#2669): the derived day_off DTR cell carries the same home store');
select ok(pg_temp.store_of(7102) is null, 'no-post Day-Off insert (#2669): a guard with no home store gets NULL, as before');
select is(pg_temp.store_of(7103), '27700000-0000-4000-8000-0000000a0001'::uuid, 'Day-Off WITH a post (#2669): the post''s one active store is stamped, not the guard''s home store');
update public.guard_soundoffs set detachment_id = null where id = pg_temp.so(7103);
select is(pg_temp.store_of(7103), '27700000-0000-4000-8000-0000000a0002'::uuid, 'post cleared by an UPDATE (#2669): the row is re-stamped with the guard''s home store');
select is((select store_id from public.dtr_entries where guard_id = pg_temp.g(97) and work_date = '2026-06-28' and status = 'day_off'), '27700000-0000-4000-8000-0000000a0002'::uuid, 'post cleared by an UPDATE (#2669): the re-derived day_off DTR cell carries the home store too');
-- R1-B1: only a DAY-OFF takes the home store; a no-post Start (a guard's own INSERT policy does not require a post) keeps NULL, so its derived 'present' cell stays unreadable below the admin tier.
-- R1-B3: a no-post Day-Off cell (home store 2) replaced the same day by a Start at a post with no single active store (d21 has none) must not keep the Day-Off's store on the worked cell.
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(7104), pg_temp.g(97), pg_temp.u(3), null, 'DS', 'start', '2026-06-30 09:00+08'),
  (pg_temp.so(7105), pg_temp.g(97), pg_temp.u(3), null, null, 'day_off', '2026-07-01 09:00+08');
select ok(pg_temp.store_of(7104) is null and (select store_id is null from public.dtr_entries where guard_id = pg_temp.g(97) and work_date = '2026-06-30' and status = 'present'), 'no-post Start (R1-B1): the row AND its derived present cell keep a NULL store (only a Day-Off takes the home store)');
select is((select store_id from public.dtr_entries where guard_id = pg_temp.g(97) and work_date = '2026-07-01'), '27700000-0000-4000-8000-0000000a0002'::uuid, 'no-post Day-Off (R1-B3 setup): the day_off cell carries the home store');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(7106), pg_temp.g(97), pg_temp.u(3), pg_temp.d(21), 'DS', 'start', '2026-07-01 15:00+08');
select ok((select status = 'present' and detachment_id = pg_temp.d(21) and store_id is null from public.dtr_entries where guard_id = pg_temp.g(97) and work_date = '2026-07-01'), 'Start replaces a no-post Day-Off cell (R1-B3): the worked cell takes the Start''s (null) store, not the Day-Off''s home store');
-- R2-B1: a type change with the post staying NULL (the admin edit does this) re-decides the home store, and an UPDATE naming ONLY type must fire the stamp; a row WITH a post is left alone by a type change.
update public.guard_soundoffs set type = 'day_off', shift = null where id = pg_temp.so(7104);
select is(pg_temp.store_of(7104), '27700000-0000-4000-8000-0000000a0002'::uuid, 'no-post Start corrected to Day-Off (R2-B1): the row takes the guard''s home store');
update public.guard_soundoffs set type = 'start', shift = 'DS' where id = pg_temp.so(7101);
select ok(pg_temp.store_of(7101) is null, 'no-post Day-Off corrected to Start (R2-B1): the row drops the home store (a worked report is not readable by the home-store SA)');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(7109), pg_temp.g(97), pg_temp.u(3), pg_temp.d(1), null, 'day_off', '2026-07-02 09:00+08');
update public.guard_soundoffs set store_id = '27700000-0000-4000-8000-0000000a0002' where id = pg_temp.so(7109);
update public.guard_soundoffs set type = 'start', shift = 'DS' where id = pg_temp.so(7109);
select is(pg_temp.store_of(7109), '27700000-0000-4000-8000-0000000a0002'::uuid, 'type change WITH a post (R2-B1): the stored store is untouched (only a post change re-decides it)');
-- R2-B2 (guard 99, homed at store 2, no other sound-off: an orphan End anchors to its own date): a no-post End that replaces an unedited no-post Day-Off cell takes the End's (null) store, as the Start branch does
insert into public.employees (id, employee_type, full_name, guard_code, store_id) values (pg_temp.g(99), 'guard', 'LW Guard 99', 'LW-99', '27700000-0000-4000-8000-0000000a0002');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(7107), pg_temp.g(99), pg_temp.u(3), null, null, 'day_off', '2026-07-03 09:00+08');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (pg_temp.so(7108), pg_temp.g(99), pg_temp.u(3), null, 'DS', 'end', '2026-07-03 17:00+08', 8);
select ok((select status = 'present' and store_id is null from public.dtr_entries where guard_id = pg_temp.g(99) and work_date = '2026-07-03'), 'End replaces a no-post Day-Off cell (R2-B2): the worked cell takes the End''s (null) store, not the Day-Off''s home store');
-- R3-B1: the store of a replaced unedited Day-Off cell follows the detachment the cell KEEPS: a Day-Off AT a post (cell = post 2 + its store) then a NO-post End / Start the same day keeps both (guards 100 / 101 have no other sound-off)
insert into public.employees (id, employee_type, full_name, guard_code) select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n from generate_series(100, 101) n;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(7110), pg_temp.g(100), pg_temp.u(3), pg_temp.d(2), null, 'day_off', '2026-07-04 09:00+08'),
  (pg_temp.so(7112), pg_temp.g(101), pg_temp.u(3), pg_temp.d(2), null, 'day_off', '2026-07-05 09:00+08');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (pg_temp.so(7111), pg_temp.g(100), pg_temp.u(3), null, 'DS', 'end', '2026-07-04 17:00+08', 8);
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(7113), pg_temp.g(101), pg_temp.u(3), null, 'DS', 'start', '2026-07-05 15:00+08');
select ok((select status = 'present' and detachment_id = pg_temp.d(2) and store_id = '27700000-0000-4000-8000-0000000a0002' from public.dtr_entries where guard_id = pg_temp.g(100) and work_date = '2026-07-04'), 'posted Day-Off then a no-post End (R3-B1): the worked cell keeps the post AND the post''s store together');
select ok((select status = 'present' and detachment_id = pg_temp.d(2) and store_id = '27700000-0000-4000-8000-0000000a0002' from public.dtr_entries where guard_id = pg_temp.g(101) and work_date = '2026-07-05'), 'posted Day-Off then a no-post Start (R3-B1): the worked cell keeps the post AND the post''s store together');
-- R4-B1: the Day-Off conflict branch sets the store from the detachment the cell keeps too. Worked cells (post 1 + store 1, no sound-off behind them) get a Day-Off at post 2; guards 102 / 103 / 104 have no other sound-off (104 is homed at store 2).
insert into public.employees (id, employee_type, full_name, guard_code, store_id) select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n, case when n = 104 then '27700000-0000-4000-8000-0000000a0002'::uuid end from generate_series(102, 104) n;
insert into public.dtr_entries (guard_id, detachment_id, store_id, work_date, status, source) values
  (pg_temp.g(102), pg_temp.d(1), '27700000-0000-4000-8000-0000000a0001', '2026-07-06', 'present', 'soundoff'), (pg_temp.g(103), pg_temp.d(1), '27700000-0000-4000-8000-0000000a0001', '2026-07-07', 'present', 'soundoff'), (pg_temp.g(104), pg_temp.d(1), '27700000-0000-4000-8000-0000000a0001', '2026-07-08', 'present', 'soundoff');
-- #2763 R1-B3: the worked cell carries a shift; the Day-Off cell must not (the insert branch writes none)
update public.dtr_entries set shift = 'NS' where guard_id = pg_temp.g(104) and work_date = '2026-07-08';
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(7120), pg_temp.g(102), pg_temp.u(3), pg_temp.d(2), null, 'day_off', '2026-07-06 09:00+08'),
  (pg_temp.so(7121), pg_temp.g(103), pg_temp.u(3), pg_temp.d(2), null, 'day_off', '2026-07-07 09:00+08'),
  (pg_temp.so(7122), pg_temp.g(104), pg_temp.u(3), null, null, 'day_off', '2026-07-08 09:00+08');
select ok((select status = 'day_off' and detachment_id = pg_temp.d(2) and store_id = '27700000-0000-4000-8000-0000000a0002' from public.dtr_entries where guard_id = pg_temp.g(102) and work_date = '2026-07-06'), 'Day-Off at post 2 over a post-1 / store-1 cell (R4-B1): the cell becomes post 2 with post 2''s store, not post 2 + store 1');
-- #2763 (20270117100700, owner 2026-11-28): the replaced cell takes the Day-Off's OWN scope: a no-post Day-Off over a worked post-1 / store-1 cell leaves a day_off cell with NO post and the guard's HOME store (it used to keep post 1 + store 1, so the home-store SA never saw it)
select ok((select status = 'day_off' and detachment_id is null and store_id = '27700000-0000-4000-8000-0000000a0002' and shift is null from public.dtr_entries where guard_id = pg_temp.g(104) and work_date = '2026-07-08'), 'no-post Day-Off over a worked post-1 cell (#2763): the cell takes the Day-Off''s scope (no post, the guard''s home store), not post 1 + its store, and drops the worked cell''s shift (R1-B3)');
-- #2763 R1-F1: post 25 authorizes 1 guard; guards 107 (homed at store 2) and 108 both hold an unedited present cell there on 07-11, so both carry 'duplicate_soundoff'. 107's no-post Day-Off moves its cell off post 25:
-- the moved cell must lose the flag and post 25's remaining cell must be recomputed (1 present of 1 authorized: cleared), not stay flagged until some other write lands on (post 25, 07-11)
insert into public.detachments (id, name, area, city, start_date) values (pg_temp.d(25), 'pgTAP LW one authorized', 'NCR', 'Pgtap City', '2025-01-01');
insert into public.idof_entries (id, detachment_id, request_type, shift, post_type, start_date, end_date,
  sun_ds_count, mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count,
  sun_ns_count, mon_ns_count, tue_ns_count, wed_ns_count, thu_ns_count, fri_ns_count, sat_ns_count) values
  ('27700000-0000-4000-8000-0000000f0001', pg_temp.d(25), 'increase', 'day', 'permanent', '2026-01-01', null, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0);
insert into public.employees (id, employee_type, full_name, guard_code, store_id) select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n, case when n = 107 then '27700000-0000-4000-8000-0000000a0002'::uuid end from generate_series(107, 108) n;
insert into public.dtr_entries (guard_id, detachment_id, store_id, work_date, status, source) values
  (pg_temp.g(107), pg_temp.d(25), '27700000-0000-4000-8000-0000000a0001', '2026-07-11', 'present', 'soundoff'), (pg_temp.g(108), pg_temp.d(25), '27700000-0000-4000-8000-0000000a0001', '2026-07-11', 'present', 'soundoff');
select is((select count(*)::int from public.dtr_entries where detachment_id = pg_temp.d(25) and work_date = '2026-07-11' and flag_type = 'duplicate_soundoff'), 2, 'fixture (#2763 R1-F1): two present cells at a one-guard post are both flagged duplicate_soundoff');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(7127), pg_temp.g(107), pg_temp.u(3), null, null, 'day_off', '2026-07-11 09:00+08');
select ok((select status = 'day_off' and detachment_id is null and flag_type is null from public.dtr_entries where guard_id = pg_temp.g(107) and work_date = '2026-07-11'), 'no-post Day-Off over a flagged worked cell (#2763 R1-F1): the moved day_off cell carries no stale flag (a no-post cell is never recomputed)');
select ok((select flag_type is null from public.dtr_entries where guard_id = pg_temp.g(108) and work_date = '2026-07-11'), 'the cell moved off post 25 (#2763 R1-F1): the post''s remaining cell is recomputed (1 present of 1 authorized), its duplicate_soundoff flag is cleared');
-- #3014: the flag trigger used to recompute only the NEW site of a cell that changed detachment_id (a DAR cross-site overwrite, a #2923 claim move, a DMC resolve, merge_detachment), so the cells left behind at the OLD site kept a
-- stale duplicate_soundoff. Plain UPDATE here (any path that moves a cell goes through the same trigger): post 25 authorizes 1 guard; guards 190 / 191 hold a present cell there on 07-13, both flagged; 191's cell moves to post 26 (no authorization: never judged)
insert into public.detachments (id, name, area, city, start_date) values (pg_temp.d(26), 'pgTAP LW second post', 'NCR', 'Pgtap City', '2025-01-01');
insert into public.employees (id, employee_type, full_name, guard_code, store_id) select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n, '27700000-0000-4000-8000-0000000a0001' from generate_series(190, 193) n;
insert into public.dtr_entries (guard_id, detachment_id, store_id, work_date, status, source) values
  (pg_temp.g(190), pg_temp.d(25), '27700000-0000-4000-8000-0000000a0001', '2026-07-13', 'present', 'soundoff'), (pg_temp.g(191), pg_temp.d(25), '27700000-0000-4000-8000-0000000a0001', '2026-07-13', 'present', 'soundoff'),
  (pg_temp.g(192), pg_temp.d(25), '27700000-0000-4000-8000-0000000a0001', '2026-07-14', 'present', 'soundoff'), (pg_temp.g(193), pg_temp.d(25), '27700000-0000-4000-8000-0000000a0001', '2026-07-14', 'present', 'soundoff');
select is((select count(*)::int from public.dtr_entries where detachment_id = pg_temp.d(25) and work_date in ('2026-07-13', '2026-07-14') and flag_type = 'duplicate_soundoff'), 4, 'fixture (#3014): two present cells on each of two dates at a one-guard post are all flagged duplicate_soundoff');
update public.dtr_entries set detachment_id = pg_temp.d(26) where guard_id = pg_temp.g(191) and work_date = '2026-07-13';
select ok((select flag_type is null from public.dtr_entries where guard_id = pg_temp.g(190) and work_date = '2026-07-13'), 'a cell moved to another post (#3014): the cell left behind at the old post is recomputed (1 present of 1 authorized), its stale duplicate_soundoff flag is cleared');
select ok((select flag_type is null and detachment_id = pg_temp.d(26) from public.dtr_entries where guard_id = pg_temp.g(191) and work_date = '2026-07-13'), 'a cell moved to another post (#3014): the moved cell is judged at its NEW post (nothing authorized there, no flag)');
-- control: an UPDATE that keeps detachment_id still recomputes its own post (193 leaves 'present'; 192 is the only one left, cleared)
update public.dtr_entries set status = 'day_off' where guard_id = pg_temp.g(193) and work_date = '2026-07-14';
select ok((select flag_type is null from public.dtr_entries where guard_id = pg_temp.g(192) and work_date = '2026-07-14'), 'control (#3014): an UPDATE that does not change detachment_id still recomputes the cell''s own post (the sibling cell''s duplicate flag is cleared)');
-- #2763 R1-B2 (owner 2026-12-02): a worked post-1 / store-1 cell that already has old-site history (a confirmation audit row / a cover-up review) KEEPS its post and store; the other resets still apply (guards 109 / 110, homed at store 2)
insert into public.employees (id, employee_type, full_name, guard_code, store_id) select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n, '27700000-0000-4000-8000-0000000a0002' from generate_series(109, 110) n;
insert into public.dtr_entries (guard_id, detachment_id, store_id, work_date, status, source, shift) values
  (pg_temp.g(109), pg_temp.d(1), '27700000-0000-4000-8000-0000000a0001', '2026-07-12', 'present', 'soundoff', 'NS'), (pg_temp.g(110), pg_temp.d(1), '27700000-0000-4000-8000-0000000a0001', '2026-07-13', 'present', 'soundoff', 'NS');
insert into public.dtr_confirmation_audit (dtr_entry_id, work_date, action) select id, work_date, 'confirmed' from public.dtr_entries where guard_id = pg_temp.g(109);
insert into public.sa_coverup_reviews (dtr_entry_id) select id from public.dtr_entries where guard_id = pg_temp.g(110);
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(7128), pg_temp.g(109), pg_temp.u(3), null, null, 'day_off', '2026-07-12 09:00+08'),
  (pg_temp.so(7129), pg_temp.g(110), pg_temp.u(3), null, null, 'day_off', '2026-07-13 09:00+08');
select ok((select status = 'day_off' and detachment_id = pg_temp.d(1) and store_id = '27700000-0000-4000-8000-0000000a0001' and shift is null and hours_worked = 0 and time_in is null from public.dtr_entries where guard_id = pg_temp.g(109) and work_date = '2026-07-12'), 'no-post Day-Off over a worked cell with a confirmation audit row (#2763 R1-B2): the cell keeps post 1 + store 1 (the audit row must not move to the home store''s readers), the other resets apply');
select ok((select status = 'day_off' and detachment_id = pg_temp.d(1) and store_id = '27700000-0000-4000-8000-0000000a0001' and shift is null and hours_worked = 0 and time_in is null from public.dtr_entries where guard_id = pg_temp.g(110) and work_date = '2026-07-13'), 'no-post Day-Off over a worked cell with a cover-up review row (#2763 R1-B2): the cell keeps post 1 + store 1 (the review notes must not move to the home store''s readers), the other resets apply');
-- #2763 R2-F1 (owner 2026-12-02): the old-site-history exception is not limited to no-post Day-Offs. Guard 111 (homed at store 2): a worked post-1 / store-1 cell with a confirmation audit row, then a Day-Off filed AT post 2: the cell keeps post 1 + store 1 (history-free cells, guard 102 above, move to post 2)
insert into public.employees (id, employee_type, full_name, guard_code, store_id) values (pg_temp.g(111), 'guard', 'LW Guard 111', 'LW-111', '27700000-0000-4000-8000-0000000a0002');
insert into public.dtr_entries (guard_id, detachment_id, store_id, work_date, status, source) values (pg_temp.g(111), pg_temp.d(1), '27700000-0000-4000-8000-0000000a0001', '2026-07-14', 'present', 'soundoff');
insert into public.dtr_confirmation_audit (dtr_entry_id, work_date, action) select id, work_date, 'confirmed' from public.dtr_entries where guard_id = pg_temp.g(111);
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(7130), pg_temp.g(111), pg_temp.u(3), pg_temp.d(2), null, 'day_off', '2026-07-14 09:00+08');
select ok((select status = 'day_off' and detachment_id = pg_temp.d(1) and store_id = '27700000-0000-4000-8000-0000000a0001' from public.dtr_entries where guard_id = pg_temp.g(111) and work_date = '2026-07-14'), 'Day-Off AT post 2 over a post-1 cell with a confirmation audit row (#2763 R2-F1): the cell keeps post 1 + store 1 (the audit row must not move to post 2''s readers)');
-- #2763 R2-B2: a cover-up review saved after a no-post Day-Off moved the cell to the home store would hand the old site's pay notes to the home store's readers. Guards 112 (homed at store 2; its history-free post-1 cell is moved) and 113 (a worked cell that stays)
insert into public.employees (id, employee_type, full_name, guard_code, store_id) select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n, '27700000-0000-4000-8000-0000000a0002' from generate_series(112, 113) n;
insert into public.dtr_entries (guard_id, detachment_id, store_id, work_date, status, source) values
  (pg_temp.g(112), pg_temp.d(1), '27700000-0000-4000-8000-0000000a0001', '2026-07-15', 'present', 'soundoff'), (pg_temp.g(113), pg_temp.d(1), '27700000-0000-4000-8000-0000000a0001', '2026-07-16', 'present', 'soundoff');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(7131), pg_temp.g(112), pg_temp.u(3), null, null, 'day_off', '2026-07-15 09:00+08');
select ok((select status = 'day_off' and detachment_id is null and store_id = '27700000-0000-4000-8000-0000000a0002' from public.dtr_entries where guard_id = pg_temp.g(112) and work_date = '2026-07-15'), 'fixture (#2763 R2-B2): the history-free post-1 cell was moved to the home store by the no-post Day-Off');
select is(pg_temp.sqlstate_of(format('insert into public.sa_coverup_reviews (dtr_entry_id, pay_status, notes) select id, ''needs_adjustment'', ''old-site note'' from public.dtr_entries where guard_id = %L and work_date = ''2026-07-15''', pg_temp.g(112))), 'P0001', 'review deny (#2763 R2-B2): a cover-up review on a cell the Day-Off already moved to the home store is refused, so old-site notes never attach to it');
select is(pg_temp.sqlstate_of(format('insert into public.sa_coverup_reviews (dtr_entry_id, pay_status, notes) select id, ''needs_adjustment'', ''ok'' from public.dtr_entries where guard_id = %L and work_date = ''2026-07-16''', pg_temp.g(113))), 'no error', 'review allow (#2763 R2-B2): a cover-up review on a worked cell at its post is still saved');
-- #2763 R2-B2: editing an EXISTING review stays allowed after a Day-Off turned its cell into day_off (guard 110 above: a history cell keeps its old site, so the edit leaks nothing); setCoverupReview upserts, so the insert-time trigger runs on an edit too
select is(pg_temp.sqlstate_of(format('insert into public.sa_coverup_reviews (dtr_entry_id, pay_status, notes) select id, ''resolved'', ''edited'' from public.dtr_entries where guard_id = %L and work_date = ''2026-07-13'' on conflict (dtr_entry_id) do update set pay_status = excluded.pay_status, notes = excluded.notes', pg_temp.g(110))), 'no error', 'review edit allow (#2763 R2-B2): an existing review on a history cell a Day-Off turned into day_off can still be edited (upsert)');
-- #2763 R3-B1: a review carries the scope (detachment|store) the admin opened. Guard 114 (homed at store 2): a worked post-1 / store-1 cell, a no-post Day-Off moves it to the home store, then a Start at post 2 makes the SAME cell 'present' again at post 2 / store 2.
-- The status check alone passes a save of the review opened at post 1 (site 2's readers would read site 1's pay notes); the carried scope refuses it
insert into public.employees (id, employee_type, full_name, guard_code, store_id) values (pg_temp.g(114), 'guard', 'LW Guard 114', 'LW-114', '27700000-0000-4000-8000-0000000a0002');
insert into public.dtr_entries (guard_id, detachment_id, store_id, work_date, status, source) values (pg_temp.g(114), pg_temp.d(1), '27700000-0000-4000-8000-0000000a0001', '2026-07-17', 'present', 'soundoff');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(7132), pg_temp.g(114), pg_temp.u(3), null, null, 'day_off', '2026-07-17 09:00+08');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(7133), pg_temp.g(114), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-07-17 15:00+08');
select ok((select status = 'present' and detachment_id = pg_temp.d(2) and store_id = '27700000-0000-4000-8000-0000000a0002' from public.dtr_entries where guard_id = pg_temp.g(114) and work_date = '2026-07-17'), 'fixture (#2763 R3-B1): the post-1 cell was moved by the Day-Off and is present again at post 2 / store 2 after the Start');
select is(pg_temp.sqlstate_of(format('insert into public.sa_coverup_reviews (dtr_entry_id, pay_status, notes, reviewed_scope) select id, ''needs_adjustment'', ''post-1 note'', %L from public.dtr_entries where guard_id = %L and work_date = ''2026-07-17''', pg_temp.d(1)::text || '|27700000-0000-4000-8000-0000000a0001', pg_temp.g(114))), 'P0001', 'review deny (#2763 R3-B1): a review opened at post 1 / store 1 is refused once the cell is a worked cell at post 2 / store 2 (a status check alone passes it)');
select is(pg_temp.sqlstate_of(format('insert into public.sa_coverup_reviews (dtr_entry_id, pay_status, notes, reviewed_scope) select id, ''needs_adjustment'', ''post-2 note'', %L from public.dtr_entries where guard_id = %L and work_date = ''2026-07-17''', pg_temp.d(2)::text || '|27700000-0000-4000-8000-0000000a0002', pg_temp.g(114))), 'no error', 'review allow (#2763 R3-B1): a review that carries the cell''s current scope is saved');
select ok((select reviewed_scope is null from public.sa_coverup_reviews r join public.dtr_entries d on d.id = r.dtr_entry_id where d.guard_id = pg_temp.g(114) and d.work_date = '2026-07-17'), 'the carried scope is only checked, never stored (#2763 R3-B1)');
select is(pg_temp.sqlstate_of(format('insert into public.sa_coverup_reviews (dtr_entry_id, pay_status, notes, reviewed_scope) select id, ''resolved'', ''stale edit'', %L from public.dtr_entries where guard_id = %L and work_date = ''2026-07-17'' on conflict (dtr_entry_id) do update set pay_status = excluded.pay_status, notes = excluded.notes, reviewed_scope = excluded.reviewed_scope', pg_temp.d(1)::text || '|27700000-0000-4000-8000-0000000a0001', pg_temp.g(114))), 'P0001', 'review edit deny (#2763 R3-B1): an EXISTING review edited with a stale scope is refused too (the upsert path)');
select is(pg_temp.sqlstate_of(format('insert into public.sa_coverup_reviews (dtr_entry_id, pay_status, notes, reviewed_scope) select id, ''resolved'', ''edited again'', %L from public.dtr_entries where guard_id = %L and work_date = ''2026-07-13'' on conflict (dtr_entry_id) do update set pay_status = excluded.pay_status, notes = excluded.notes, reviewed_scope = excluded.reviewed_scope', pg_temp.d(1)::text || '|27700000-0000-4000-8000-0000000a0001', pg_temp.g(110))), 'no error', 'review edit allow (#2763 R3-B1 / R2-B2): an existing review on a history cell a Day-Off turned into day_off, carrying the scope it kept (post 1 / store 1), can still be edited');
-- #2763: the edited-cell and DAR-owned-cell guards still hold: those cells are untouched by a no-post Day-Off (guards 105 / 106, homed at store 2; d24 is DAR-owned from 2026-01-01)
insert into public.detachments (id, name, area, city, start_date, is_dar_enabled, dar_owns_hours_from) values (pg_temp.d(24), 'pgTAP LW DAR owned', 'NCR', 'Pgtap City', '2025-01-01', true, '2026-01-01');
insert into public.employees (id, employee_type, full_name, guard_code, store_id) select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n, '27700000-0000-4000-8000-0000000a0002' from generate_series(105, 106) n;
insert into public.dtr_entries (guard_id, detachment_id, store_id, work_date, status, source, manually_edited_at) values (pg_temp.g(105), pg_temp.d(1), '27700000-0000-4000-8000-0000000a0001', '2026-07-09', 'present', 'manual', now());
insert into public.dtr_entries (guard_id, detachment_id, store_id, work_date, status, source) values (pg_temp.g(106), pg_temp.d(24), '27700000-0000-4000-8000-0000000a0001', '2026-07-10', 'present', 'soundoff');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(7125), pg_temp.g(105), pg_temp.u(3), null, null, 'day_off', '2026-07-09 09:00+08'),
  (pg_temp.so(7126), pg_temp.g(106), pg_temp.u(3), null, null, 'day_off', '2026-07-10 09:00+08');
select ok((select status = 'present' and detachment_id = pg_temp.d(1) and store_id = '27700000-0000-4000-8000-0000000a0001' from public.dtr_entries where guard_id = pg_temp.g(105) and work_date = '2026-07-09'), 'no-post Day-Off over a hand-edited cell (#2763): the cell is untouched (status, post and store)');
select ok((select status = 'present' and detachment_id = pg_temp.d(24) and store_id = '27700000-0000-4000-8000-0000000a0001' from public.dtr_entries where guard_id = pg_temp.g(106) and work_date = '2026-07-10'), 'no-post Day-Off over a DAR-owned cell (#2763): the cell is untouched (status, post and store)');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (pg_temp.so(7123), pg_temp.g(102), pg_temp.u(3), null, 'DS', 'end', '2026-07-06 17:00+08', 8);
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(7124), pg_temp.g(103), pg_temp.u(3), null, 'DS', 'start', '2026-07-07 15:00+08');
select ok((select status = 'present' and detachment_id = pg_temp.d(2) and store_id = '27700000-0000-4000-8000-0000000a0002' from public.dtr_entries where guard_id = pg_temp.g(102) and work_date = '2026-07-06'), 'worked store-1 cell, Day-Off at post 2, then a no-post End (R4-B1): the cell ends post 2 + post 2''s store');
select ok((select status = 'present' and detachment_id = pg_temp.d(2) and store_id = '27700000-0000-4000-8000-0000000a0002' from public.dtr_entries where guard_id = pg_temp.g(103) and work_date = '2026-07-07'), 'worked store-1 cell, Day-Off at post 2, then a no-post Start (R4-B1): the cell ends post 2 + post 2''s store');
-- owner decision 2026-11-28 (20270105110300 / 110500): a sound-off with ANY linked report (pending or decided) cannot change post, nothing is written; a report is filed at its sound-off's post and takes its store
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(7002), pg_temp.g(91), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-06-21 08:00+08'),
  (pg_temp.so(7003), pg_temp.g(92), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-06-22 08:00+08'),
  (pg_temp.so(7004), pg_temp.g(93), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-06-23 08:00+08'),
  (pg_temp.so(7006), pg_temp.g(96), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-06-24 08:00+08');
insert into public.duty_extensions (id, guard_id, submitted_by, detachment_id, store_id, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours, review_status) values
  ('27700000-0000-4000-8000-0000000e0002', pg_temp.g(91), pg_temp.u(3), pg_temp.d(2), '27700000-0000-4000-8000-0000000a0002', pg_temp.so(7002), '2026-06-21', 8, 10, 2, 'pending'),
  ('27700000-0000-4000-8000-0000000e0003', pg_temp.g(92), pg_temp.u(3), pg_temp.d(2), '27700000-0000-4000-8000-0000000a0002', pg_temp.so(7003), '2026-06-22', 8, 10, 2, 'approved'),
  ('27700000-0000-4000-8000-0000000e0004', pg_temp.g(93), pg_temp.u(3), pg_temp.d(2), '27700000-0000-4000-8000-0000000a0002', pg_temp.so(7004), '2026-06-23', 8, 10, 2, 'pending');
insert into public.undertime_reports (id, guard_id, submitted_by, detachment_id, store_id, soundoff_id, work_date, prescribed_hours, actual_hours, shortage_hours, review_status) values
  ('27700000-0000-4000-8000-0000000f0002', pg_temp.g(91), pg_temp.u(3), pg_temp.d(2), '27700000-0000-4000-8000-0000000a0002', pg_temp.so(7002), '2026-06-21', 8, 6, 2, 'pending'),
  ('27700000-0000-4000-8000-0000000f0004', pg_temp.g(93), pg_temp.u(3), pg_temp.d(2), '27700000-0000-4000-8000-0000000a0002', pg_temp.so(7004), '2026-06-23', 8, 6, 2, 'denied');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(7002), 'admin', jsonb_build_object('detachment_id', pg_temp.d(1))), 'report_linked', 'report move deny (owner 2026-11-28): a sound-off with a PENDING extension and a pending undertime report cannot change post');
select ok((select s.detachment_id = pg_temp.d(2) and s.store_id = '27700000-0000-4000-8000-0000000a0002' from public.guard_soundoffs s where s.id = pg_temp.so(7002))
      and (select detachment_id = pg_temp.d(2) and store_id = '27700000-0000-4000-8000-0000000a0002' from public.duty_extensions where id = '27700000-0000-4000-8000-0000000e0002')
      and (select detachment_id = pg_temp.d(2) and store_id = '27700000-0000-4000-8000-0000000a0002' from public.undertime_reports where id = '27700000-0000-4000-8000-0000000f0002'), 'report move deny: nothing written (sound-off and both pending reports keep post and store)');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(7003), 'admin', jsonb_build_object('detachment_id', pg_temp.d(1))), 'report_linked', 'report move deny: an already-approved extension refuses the move');
select ok((select detachment_id = pg_temp.d(2) and store_id = '27700000-0000-4000-8000-0000000a0002' from public.guard_soundoffs where id = pg_temp.so(7003)), 'report move deny: the refused sound-off is untouched (post and store)');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(7004), 'admin', jsonb_build_object('detachment_id', pg_temp.d(1))), 'report_linked', 'report move deny: a DENIED undertime report refuses the move even next to a pending extension');
select ok((select detachment_id = pg_temp.d(2) and store_id = '27700000-0000-4000-8000-0000000a0002' from public.duty_extensions where id = '27700000-0000-4000-8000-0000000e0004')
      and (select detachment_id = pg_temp.d(2) from public.guard_soundoffs where id = pg_temp.so(7004)), 'report move deny: the pending extension and its sound-off were not moved');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(7003), 'admin', jsonb_build_object('detachment_id', pg_temp.d(2), 'shift', 'NS')), 'ok', 'report move allow: a patch that keeps the same post is not a move, so a decided report does not block it');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(7006), 'admin', jsonb_build_object('detachment_id', pg_temp.d(1))), 'ok', 'report move allow: a sound-off with NO linked report moves');
select ok((select detachment_id = pg_temp.d(1) and store_id = '27700000-0000-4000-8000-0000000a0001' from public.guard_soundoffs where id = pg_temp.so(7006)), 'report move allow: the moved sound-off carries the new post and its store');
-- a report filed for the sound-off at a post it is no longer at is refused (B1: the End moved between its insert and its report's insert); filed as the guard, whose session cannot lock guard_soundoffs itself
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(3), 'role', 'authenticated')::text, true);
select is(pg_temp.sqlstate_of(format('insert into public.duty_extensions (guard_id, submitted_by, detachment_id, store_id, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours) values (%L, %L, %L, %L, %L, ''2026-06-24'', 8, 10, 2)', pg_temp.g(96), pg_temp.u(3), pg_temp.d(2), '27700000-0000-4000-8000-0000000a0002', pg_temp.so(7006))), 'EWR01', 'report insert deny: an extension at a post the sound-off is no longer at is refused');
select is(pg_temp.sqlstate_of(format('insert into public.undertime_reports (guard_id, submitted_by, detachment_id, store_id, soundoff_id, work_date, prescribed_hours, actual_hours, shortage_hours) values (%L, %L, %L, %L, %L, ''2026-06-24'', 8, 6, 2)', pg_temp.g(96), pg_temp.u(3), pg_temp.d(2), '27700000-0000-4000-8000-0000000a0002', pg_temp.so(7006))), 'EWR01', 'report insert deny: an undertime report at a post the sound-off is no longer at is refused');
select is(pg_temp.sqlstate_of(format('insert into public.duty_extensions (id, guard_id, submitted_by, detachment_id, store_id, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours) values (%L, %L, %L, %L, %L, %L, ''2026-06-24'', 8, 10, 2)', '27700000-0000-4000-8000-0000000e0006', pg_temp.g(96), pg_temp.u(3), pg_temp.d(1), '27700000-0000-4000-8000-0000000a0002', pg_temp.so(7006))), 'no error', 'report insert allow: an extension at the sound-off''s own post is filed by the guard');
reset role;
select set_config('request.jwt.claims', '', true);
select is((select store_id from public.duty_extensions where id = '27700000-0000-4000-8000-0000000e0006'), '27700000-0000-4000-8000-0000000a0001'::uuid, 'report insert: the report takes the sound-off''s store, whatever store the writer sent');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(7006), 'admin', jsonb_build_object('detachment_id', pg_temp.d(2))), 'report_linked', 'report move deny: the report just filed now blocks the move');
-- R3-B1: a report may only hang on its OWN guard's sound-off (same guard and same submitter); the insert policies check the submitter only, and any linked report blocks every later post correction
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(7008), pg_temp.g(93), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-06-25 08:00+08');
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(3), 'role', 'authenticated')::text, true);
select is(pg_temp.sqlstate_of(format('insert into public.duty_extensions (guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours) values (%L, %L, %L, %L, ''2026-06-24'', 8, 10, 2)', pg_temp.g(95), pg_temp.u(3), pg_temp.d(1), pg_temp.so(7006))), 'EWR01', 'report insert deny (R3-B1): an extension for ANOTHER guard''s sound-off (right post, own submitter) is refused');
select is(pg_temp.sqlstate_of(format('insert into public.undertime_reports (guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, shortage_hours) values (%L, %L, %L, %L, ''2026-06-24'', 8, 6, 2)', pg_temp.g(95), pg_temp.u(3), pg_temp.d(1), pg_temp.so(7006))), 'EWR01', 'report insert deny (R3-B1): an undertime report for ANOTHER guard''s sound-off is refused');
select is(pg_temp.sqlstate_of(format('insert into public.undertime_reports (id, guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, shortage_hours) values (%L, %L, %L, %L, %L, ''2026-06-24'', 8, 6, 2)', '27700000-0000-4000-8000-0000000f0006', pg_temp.g(96), pg_temp.u(3), pg_temp.d(1), pg_temp.so(7006))), 'no error', 'report insert allow (R3-B1): an undertime report with the sound-off''s own guard, submitter and post is filed');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(7), 'role', 'authenticated')::text, true);
select is(pg_temp.sqlstate_of(format('insert into public.duty_extensions (guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours) values (%L, %L, %L, %L, ''2026-06-24'', 8, 10, 2)', pg_temp.g(96), pg_temp.u(7), pg_temp.d(1), pg_temp.so(7006))), 'EWR01', 'report insert deny (R3-B1): the right guard but ANOTHER filer (a different submitter than the sound-off''s) is refused');
-- R3-B3: the same check on UPDATE of the post or the sound-off link (the report UPDATE policies let an active sa / supervisor change any column)
-- #2715 (20270119110000): a session role now holds UPDATE on the review / audit columns only (proved in report_review_column_update.test.sql), so these trigger checks run as service_role, the writer that still reaches the columns (a bulk action, a repair, a bypass of the grant); the sa-session denials are 42501 there.
reset role;
set local role service_role;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
select is(pg_temp.sqlstate_of(format('update public.duty_extensions set detachment_id = %L where id = %L', pg_temp.d(2), '27700000-0000-4000-8000-0000000e0006')), 'EWR01', 'report update deny (R3-B3): an sa moving an extension to a post its sound-off is not at is refused');
select is(pg_temp.sqlstate_of(format('update public.undertime_reports set detachment_id = %L where id = %L', pg_temp.d(1), '27700000-0000-4000-8000-0000000f0002')), 'EWR01', 'report update deny (R3-B3): an sa moving an undertime report to a post its sound-off is not at is refused');
select is(pg_temp.sqlstate_of(format('update public.duty_extensions set soundoff_id = %L where id = %L', pg_temp.so(7001), '27700000-0000-4000-8000-0000000e0006')), 'EWR02', 'report update deny (R3-B3, #2713): an sa pointing an extension at ANOTHER guard''s sound-off (same post) is refused (any relink now stops at EWR02 first; the other-guard EWR01 check is the guard_id update below)');
select is(pg_temp.sqlstate_of(format('update public.duty_extensions set soundoff_id = %L where id = %L', pg_temp.so(7008), '27700000-0000-4000-8000-0000000e0004')), 'EWR02', 'report update deny (#2713): an sa relinking an extension to another sound-off, even of the same guard, submitter and post, is refused');
select is(pg_temp.sqlstate_of(format('update public.undertime_reports set soundoff_id = %L where id = %L', pg_temp.so(7008), '27700000-0000-4000-8000-0000000f0004')), 'EWR02', 'report update deny (#2713): an sa relinking an undertime report to another sound-off of the same guard, submitter and post is refused');
select is(pg_temp.sqlstate_of(format('update public.undertime_reports set guard_id = %L where id = %L', pg_temp.g(95), '27700000-0000-4000-8000-0000000f0006')), 'EWR01', 'report update deny (R3-B3): an sa re-pointing a report to ANOTHER guard (guard_id only) is refused');
reset role;
set local role authenticated;
select is(pg_temp.sqlstate_of(format('update public.duty_extensions set review_status = ''approved'', reviewer_id = %L, reviewed_at = now(), reviewer_notes = ''ok'' where id = %L and review_status = ''pending''', pg_temp.u(2), '27700000-0000-4000-8000-0000000e0004')), 'no error', 'report update allow (R3-B3): a review decision (pending -> approved, as the caller) is not judged by the post / link trigger');
reset role;
select set_config('request.jwt.claims', '', true);
select ok((select detachment_id = pg_temp.d(1) and soundoff_id = pg_temp.so(7006) from public.duty_extensions where id = '27700000-0000-4000-8000-0000000e0006')
      and (select detachment_id = pg_temp.d(2) from public.undertime_reports where id = '27700000-0000-4000-8000-0000000f0002'), 'report update deny: the refused updates left the reports where they were');
select ok((select soundoff_id = pg_temp.so(7004) and detachment_id = pg_temp.d(2) and store_id = '27700000-0000-4000-8000-0000000a0002'::uuid from public.duty_extensions where id = '27700000-0000-4000-8000-0000000e0004')
      and (select soundoff_id = pg_temp.so(7004) from public.undertime_reports where id = '27700000-0000-4000-8000-0000000f0004'), 'report update deny (#2713): the refused relinks left both claims on their own sound-off, store unchanged');
-- #2782 (owner 2026-12-07: refuse it for everyone): a linked claim cannot be unlinked while its sound-off exists, with or without a store write in the same statement; only the sound-off's
-- own deletion clears the link (the ON DELETE SET NULL cascade). Unlinking used to be allowed, which let a writer park the claim at a store its guard never reported from.
-- #2715 (20270119110000): a session role now holds UPDATE on the review / audit columns only (proved in report_review_column_update.test.sql), so these trigger checks run as service_role, the writer that still reaches the columns (a bulk action, a repair, a bypass of the grant); the sa-session denials are 42501 there.
set local role service_role;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
select is(pg_temp.sqlstate_of(format('update public.duty_extensions set soundoff_id = null where id = %L', '27700000-0000-4000-8000-0000000e0004')), 'EWR02', 'report update deny (#2782): service_role clearing the sound-off link of an extension is refused');
select is(pg_temp.sqlstate_of(format('update public.duty_extensions set soundoff_id = null, store_id = %L where id = %L', '27700000-0000-4000-8000-0000000a0001', '27700000-0000-4000-8000-0000000e0004')), 'EWR02', 'report update deny (#2782): service_role unlinking an extension and moving it to another store in one statement is refused');
select is(pg_temp.sqlstate_of(format('update public.undertime_reports set soundoff_id = null, store_id = %L where id = %L', '27700000-0000-4000-8000-0000000a0001', '27700000-0000-4000-8000-0000000f0004')), 'EWR02', 'report update deny (#2782): service_role unlinking an undertime report and moving it to another store in one statement is refused');
reset role;
select set_config('request.jwt.claims', '', true);
-- the table owner (this session after reset role; the role merge_detachment and repairs run as) is refused too: the rule sits before the merge exemption
select is(pg_temp.sqlstate_of(format('update public.undertime_reports set soundoff_id = null where id = %L', '27700000-0000-4000-8000-0000000f0004')), 'EWR02', 'report update deny (#2782): the table owner clearing a linked claim''s link is refused too (every role)');
select ok((select soundoff_id = pg_temp.so(7004) and store_id = '27700000-0000-4000-8000-0000000a0002'::uuid from public.duty_extensions where id = '27700000-0000-4000-8000-0000000e0004')
      and (select soundoff_id = pg_temp.so(7004) and store_id = '27700000-0000-4000-8000-0000000a0002'::uuid from public.undertime_reports where id = '27700000-0000-4000-8000-0000000f0004'), 'report update deny (#2782): the refused unlinks left both claims on their sound-off and at its store');
delete from public.guard_soundoffs where id = pg_temp.so(7004);
select ok((select soundoff_id is null from public.undertime_reports where id = '27700000-0000-4000-8000-0000000f0004') and (select soundoff_id is null from public.duty_extensions where id = '27700000-0000-4000-8000-0000000e0004'), 'sound-off delete (#2713, #2782): the cascade still clears the claims'' link (the unlink rule does not refuse the sound-off''s own deletion)');
-- #2713: a claim the cascade unlinked cannot be linked to another sound-off (null -> value). service_role, as above (#2715: an sa session is refused by the column grant first).
set local role service_role;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
select is(pg_temp.sqlstate_of(format('update public.undertime_reports set soundoff_id = %L where id = %L', pg_temp.so(7008), '27700000-0000-4000-8000-0000000f0004')), 'EWR02', 'report update deny (#2713): a claim unlinked by its sound-off''s deletion cannot be linked to another sound-off');
reset role;
select set_config('request.jwt.claims', '', true);
-- #2712 (owner 2026-11-28): a store-only edit of a LINKED report is put back to its sound-off's store (the UPDATE trigger used to skip it, so the claim sat at another store than its sound-off).
-- e0006 / f0006 hang on so(7006) (post d(1), store A = a0001); the unlinked pair (soundoff_id null) proves the same role may write the store and that an unlinked claim keeps what it is sent.
insert into public.duty_extensions (id, guard_id, submitted_by, detachment_id, store_id, work_date, prescribed_hours, actual_hours, extension_hours) values ('27700000-0000-4000-8000-0000000e0007', pg_temp.g(96), pg_temp.u(3), pg_temp.d(1), '27700000-0000-4000-8000-0000000a0001', '2026-06-30', 8, 10, 2);
insert into public.undertime_reports (id, guard_id, submitted_by, detachment_id, store_id, work_date, prescribed_hours, actual_hours, shortage_hours) values ('27700000-0000-4000-8000-0000000f0007', pg_temp.g(96), pg_temp.u(3), pg_temp.d(1), '27700000-0000-4000-8000-0000000a0001', '2026-06-30', 8, 6, 2);
-- #2715 (20270119110000): a session role now holds UPDATE on the review / audit columns only (proved in report_review_column_update.test.sql), so these trigger checks run as service_role, the writer that still reaches the columns (a bulk action, a repair, a bypass of the grant); the sa-session denials are 42501 there.
set local role service_role;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
select is(pg_temp.sqlstate_of(format('update public.duty_extensions set store_id = %L where id = %L', '27700000-0000-4000-8000-0000000a0002', '27700000-0000-4000-8000-0000000e0006')), 'no error', 'report store allow (#2712): an sa changing only the store of a linked extension is not refused');
select is(pg_temp.sqlstate_of(format('update public.undertime_reports set store_id = %L where id = %L', '27700000-0000-4000-8000-0000000a0002', '27700000-0000-4000-8000-0000000f0006')), 'no error', 'report store allow (#2712): an sa changing only the store of a linked undertime report is not refused');
select is(pg_temp.sqlstate_of(format('update public.duty_extensions set store_id = %L where id = %L', '27700000-0000-4000-8000-0000000a0002', '27700000-0000-4000-8000-0000000e0007')), 'no error', 'report store allow (#2712): an sa changing the store of an unlinked extension');
select is(pg_temp.sqlstate_of(format('update public.undertime_reports set store_id = %L where id = %L', '27700000-0000-4000-8000-0000000a0002', '27700000-0000-4000-8000-0000000f0007')), 'no error', 'report store allow (#2712): an sa changing the store of an unlinked undertime report');
reset role;
select set_config('request.jwt.claims', '', true);
select is((select store_id from public.duty_extensions where id = '27700000-0000-4000-8000-0000000e0006'), '27700000-0000-4000-8000-0000000a0001'::uuid, 'report store put back (#2712): a store-only edit of a linked extension ends at its sound-off''s store, not the store sent');
select is((select store_id from public.undertime_reports where id = '27700000-0000-4000-8000-0000000f0006'), '27700000-0000-4000-8000-0000000a0001'::uuid, 'report store put back (#2712): a store-only edit of a linked undertime report ends at its sound-off''s store, not the store sent');
select ok((select store_id = '27700000-0000-4000-8000-0000000a0002' from public.duty_extensions where id = '27700000-0000-4000-8000-0000000e0007')
      and (select store_id = '27700000-0000-4000-8000-0000000a0002' from public.undertime_reports where id = '27700000-0000-4000-8000-0000000f0007'), 'report store (#2712 deny side): an UNLINKED extension and undertime report keep the store they are sent (no sound-off, nothing to follow)');
-- R1-B1: the merge exemption (the owner role of merge_detachment, soundoff unchanged) must not skip the put-back on a STORE-ONLY write; this session is that owner role (reset role above)
update public.duty_extensions set store_id = '27700000-0000-4000-8000-0000000a0002' where id = '27700000-0000-4000-8000-0000000e0006';
select is((select store_id from public.duty_extensions where id = '27700000-0000-4000-8000-0000000e0006'), '27700000-0000-4000-8000-0000000a0001'::uuid, 'report store put back (#2712 R1-B1): a store-only write by the owner of merge_detachment is still put back to the sound-off''s store');
-- R2-B1: the exemption is for a detachment-only relabel; the owner role writing detachment_id AND store_id together on a linked claim is judged like any other role (here the post differs from the sound-off's d(1): refused)
select is(pg_temp.sqlstate_of(format('update public.duty_extensions set detachment_id = %L, store_id = %L where id = %L', pg_temp.d(2), '27700000-0000-4000-8000-0000000a0002', '27700000-0000-4000-8000-0000000e0006')), 'EWR01', 'report update deny (#2712 R2-B1): the owner of merge_detachment changing post and store together on a linked claim is refused, not left at the sent store');
-- R1-S1: a legacy linked claim at another post than its sound-off (relabelled by the owner role = the merge exemption lets a detachment_id change through; f0002 hangs on so(7002) at d(2) / store a0002):
-- an sa's store-only edit is not refused (EWR01 is for changes of post / guard / submitter), ends at the sound-off's store, and the claim's own post is left alone
update public.undertime_reports set detachment_id = pg_temp.d(1) where id = '27700000-0000-4000-8000-0000000f0002';
-- #2715 (20270119110000): a session role now holds UPDATE on the review / audit columns only (proved in report_review_column_update.test.sql), so these trigger checks run as service_role, the writer that still reaches the columns (a bulk action, a repair, a bypass of the grant); the sa-session denials are 42501 there.
set local role service_role;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
select is(pg_temp.sqlstate_of(format('update public.undertime_reports set store_id = %L where id = %L', '27700000-0000-4000-8000-0000000a0001', '27700000-0000-4000-8000-0000000f0002')), 'no error', 'report store allow (#2712 R1-S1): an sa''s store-only edit of a legacy claim at another post than its sound-off is not refused');
reset role;
select set_config('request.jwt.claims', '', true);
select ok((select store_id = '27700000-0000-4000-8000-0000000a0002' and detachment_id = pg_temp.d(1) from public.undertime_reports where id = '27700000-0000-4000-8000-0000000f0002'), 'report store put back (#2712 R1-S1): that legacy claim ends at its sound-off''s store and keeps its own post');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(51), 'admin', '{"type":"end","detachment_id":null,"edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'edit allow: the admin tier may change type and detachment (#3342: a change that makes or changes an End now carries its reason, so this assertion sends one; it changed from a reasonless patch on purpose)');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(51), 'super-admin', '{"hours_rendered":2}'), 'refused', 'super-admin deny: an ordinary admin-tier profile claiming the super-admin right (a super admin demoted after the app gate) is refused under the lock (R2-B4)');
select is(pg_temp.edit(pg_temp.u(8), pg_temp.so(51), 'super-admin', '{"type":"start","hours_rendered":2,"edit_reason_code":"duplicate_or_system_error"}'), 'ok', 'super-admin allow: an active super admin may retype (the duplicates retag) (R2-B4; #3342: the retag sends the fixed reason code, so this assertion sends one)');
select is(pg_temp.edit(pg_temp.u(3), pg_temp.so(51), 'own-report', '{"hours_rendered":1}', pg_temp.cells(pg_temp.d(1), '2026-03-10')), 'period_closed', 'edit deny: an own-report edit touching a cell of a closed payroll period is refused (new behaviour: updateGuardSoundoff checked no period lock before)');

select is(pg_temp.edit(pg_temp.u(5), pg_temp.so(33), 'cover', '{"hours_rendered":7}'), 'ok', 'cover allow: an active supervisor with unrevoked coverage of the store on the anchored date (R1-B4)');
update public.dar_supervisor_coverage set revoked_at = now() where id = '27700000-0000-4000-8000-0000000c0001';
select is(pg_temp.edit(pg_temp.u(5), pg_temp.so(33), 'cover', '{"hours_rendered":8}'), 'refused', 'cover deny: coverage revoked between the judgment and the write is refused under the lock (R1-B4)');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(90), pg_temp.g(12), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-08-10 08:00+08');
delete from public.detachment_supervisors where employee_id = pg_temp.g(10) and detachment_id = pg_temp.d(2);
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(90), 'own-site', pg_temp.cells(pg_temp.d(2), '2026-08-10'), array['2026-08-10'::date]), 'refused', 'own-site deny: a site assignment revoked between the judgment and the write is refused under the lock (R1-B4)');
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.d(2), pg_temp.g(10));
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(90), 'own-site', pg_temp.cells(pg_temp.d(2), '2026-08-10'), array['2026-08-10'::date]), 'ok', 'own-site allow: the same delete with the assignment in place is accepted (R1-B4)');
-- R2-B1: an End at store 2 anchored to a Start at store 1: the own-site edit needs BOTH stores (the app's right does)
alter table public.guard_soundoffs disable trigger guard_soundoffs_one_store_ins_trg;
alter table public.guard_soundoffs disable trigger guard_soundoffs_one_store_upd_trg;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(103), pg_temp.g(16), pg_temp.u(3), pg_temp.d(1), 'DS', 'start', '2026-03-25 08:00+08'),
  (pg_temp.so(104), pg_temp.g(16), pg_temp.u(3), pg_temp.d(2), 'DS', 'end', '2026-03-25 17:00+08'),
  (pg_temp.so(105), pg_temp.g(17), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-03-25 08:00+08');
alter table public.guard_soundoffs enable trigger guard_soundoffs_one_store_ins_trg;
alter table public.guard_soundoffs enable trigger guard_soundoffs_one_store_upd_trg;
select is(pg_temp.edit(pg_temp.u(2), pg_temp.so(104), 'own-site', '{"hours_rendered":8,"edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'own-site allow: an End edit with BOTH the End''s store and its anchoring Start''s store in scope (R2-B1; #3342: an hours change of an End carries a reason, so this sends one)');
delete from public.detachment_supervisors where employee_id = pg_temp.g(10) and detachment_id = pg_temp.d(1);
select is(pg_temp.edit(pg_temp.u(2), pg_temp.so(104), 'own-site', '{"hours_rendered":7}'), 'refused', 'own-site deny: the assignment to the ANCHORING Start''s store revoked after the judgment (the End''s own store still held) is refused (R2-B1)');
-- R2-F1: a trash whose target store is still assigned but one JUDGED cell is at a store that no longer is
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(105), 'own-site', pg_temp.cells(pg_temp.d(2), '2026-03-25') || pg_temp.cells(pg_temp.d(1), '2026-03-25'), array['2026-03-25'::date]), 'refused', 'own-site deny: a delete that would rewrite a cell at a store no longer in the actor''s scope is refused even though the target''s own store is (R2-F1, the every-judged-cell re-check)');
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.d(1), pg_temp.g(10));

-- R1-B2: a Start at store 2 and a day-off at store 1 on one legacy day: the re-derive would replay the day-off
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(91), pg_temp.g(13), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-03-10 08:00+08'),
  (pg_temp.so(93), pg_temp.g(14), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-04-22 08:00+08');
alter table public.guard_soundoffs disable trigger guard_soundoffs_one_store_ins_trg;
alter table public.guard_soundoffs disable trigger guard_soundoffs_one_store_upd_trg;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(92), pg_temp.g(13), pg_temp.u(3), pg_temp.d(1), null, 'day_off', '2026-03-10 09:00+08'),
  (pg_temp.so(94), pg_temp.g(14), pg_temp.u(3), pg_temp.d(2), null, 'day_off', '2026-04-22 09:00+08');
alter table public.guard_soundoffs enable trigger guard_soundoffs_one_store_ins_trg;
alter table public.guard_soundoffs enable trigger guard_soundoffs_one_store_upd_trg;
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(91), 'own-site', pg_temp.cells(pg_temp.d(2), '2026-03-10'), array['2026-03-10'::date]), 'conflict', 'day-off deny: a day-off on a rebuilt date that the app did not judge is a conflict (R1-B2)');
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(91), 'own-site', pg_temp.cells(pg_temp.d(2), '2026-03-10') || pg_temp.cells(pg_temp.d(1), '2026-03-10'), array['2026-03-10'::date]), 'period_closed', 'day-off deny: judged, the day-off store''s CLOSED period refuses the delete (R1-B2)');
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(93), 'own-site', pg_temp.cells(pg_temp.d(2), '2026-04-22'), array['2026-04-22'::date]), 'ok', 'day-off allow: a judged day-off in an open period does not block the delete (R1-B2)');
-- R1-B3: the next End is more than 2 days after the Start: its re-anchored cell is outside the rebuild window
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(95), pg_temp.g(15), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-08-01 08:00+08'),
  (pg_temp.so(96), pg_temp.g(15), pg_temp.u(3), pg_temp.d(2), 'DS', 'end', '2026-08-05 17:00+08');
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(95), 'own-site', pg_temp.cells(pg_temp.d(2), '2026-08-01'), array['2026-08-01'::date]), 'unknown', 'far-End deny: a non-admin delete that re-anchors an End outside the +/- 2-day rebuild window fails closed (R1-B3)');
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(95), 'admin', '[]'::jsonb, '{}'), 'ok', 'far-End allow: the admin tier (no period lock) still deletes it (R1-B3)');
-- R2-B3: a tied End at the Start's own instant neither anchors to it nor closes it, so the End 3 days later still depends on the Start
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(106), pg_temp.g(19), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-09-01 08:00+08'),
  (pg_temp.so(107), pg_temp.g(19), pg_temp.u(3), pg_temp.d(2), 'DS', 'end', '2026-09-01 08:00+08'),
  (pg_temp.so(108), pg_temp.g(19), pg_temp.u(3), pg_temp.d(2), 'DS', 'end', '2026-09-04 17:00+08');
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(106), 'own-site', pg_temp.cells(pg_temp.d(2), '2026-09-01'), array['2026-09-01'::date]), 'unknown', 'far-End deny, tie: an End tied with the Start must not hide the far End behind it (the next row is judged by time, not (time, id)) (R2-B3)');
-- R3-B1: a Start and an End tied at the first later instant (the Start has the lower id): judging one row of the tie would pick the Start and pass, while the tied End still anchors to the target
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(109), pg_temp.g(20), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-09-01 08:00+08'),
  (pg_temp.so(110), pg_temp.g(20), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-09-04 17:00+08'),
  (pg_temp.so(111), pg_temp.g(20), pg_temp.u(3), pg_temp.d(2), 'DS', 'end', '2026-09-04 17:00+08');
select is(pg_temp.trash(pg_temp.u(2), pg_temp.so(109), 'own-site', pg_temp.cells(pg_temp.d(2), '2026-09-01'), array['2026-09-01'::date]), 'unknown', 'far-End deny, Start+End tie: an End tied with a lower-id Start at the first later instant must still fail closed (R3-B1)');
-- R3-B2: two Starts tied at one instant at two stores; the app's anchorAt keeps the FIRST (lowest id) one, store 1, which the actor no longer holds (the higher id is inserted first)
alter table public.guard_soundoffs disable trigger guard_soundoffs_one_store_ins_trg;
alter table public.guard_soundoffs disable trigger guard_soundoffs_one_store_upd_trg;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(113), pg_temp.g(21), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-10-05 08:00+08'),
  (pg_temp.so(112), pg_temp.g(21), pg_temp.u(3), pg_temp.d(1), 'DS', 'start', '2026-10-05 08:00+08'),
  (pg_temp.so(114), pg_temp.g(21), pg_temp.u(3), pg_temp.d(2), 'DS', 'end', '2026-10-05 17:00+08');
alter table public.guard_soundoffs enable trigger guard_soundoffs_one_store_ins_trg;
alter table public.guard_soundoffs enable trigger guard_soundoffs_one_store_upd_trg;
delete from public.detachment_supervisors where employee_id = pg_temp.g(10) and detachment_id = pg_temp.d(1);
select is(pg_temp.edit(pg_temp.u(2), pg_temp.so(114), 'own-site', '{"hours_rendered":8}'), 'refused', 'own-site deny, tied Starts: the End anchors to the lowest-id Start (store 1, out of scope), as the app judges it, never the other tied Start (R3-B2)');
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.d(1), pg_temp.g(10));
-- R4-B1: tied Starts at two stores MORE than 31 days before the End: the loader / pin keep the highest id (store 2) there, the old recheck judged the lowest id (store 1); an actor who
-- holds only the End's store 1 passed the old recheck although the app judged store 2. One rule now: ANY tied Start outside the actor's scope refuses. (End at store 1; actor holds store 1 only.)
insert into public.employees (id, employee_type, full_name, guard_code) values (pg_temp.g(22), 'guard', 'LW Guard 22', 'LW-22');
alter table public.guard_soundoffs disable trigger guard_soundoffs_one_store_ins_trg;
alter table public.guard_soundoffs disable trigger guard_soundoffs_one_store_upd_trg;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(116), pg_temp.g(22), pg_temp.u(3), pg_temp.d(1), 'DS', 'start', '2026-09-10 08:00+08'),
  (pg_temp.so(117), pg_temp.g(22), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-09-10 08:00+08'),
  (pg_temp.so(118), pg_temp.g(22), pg_temp.u(3), pg_temp.d(1), 'DS', 'end', '2026-10-20 17:00+08');
alter table public.guard_soundoffs enable trigger guard_soundoffs_one_store_ins_trg;
alter table public.guard_soundoffs enable trigger guard_soundoffs_one_store_upd_trg;
delete from public.detachment_supervisors where employee_id = pg_temp.g(10) and detachment_id = pg_temp.d(2);
select is(pg_temp.edit(pg_temp.u(2), pg_temp.so(118), 'own-site', '{"hours_rendered":8}'), 'refused', 'own-site deny, tied Starts outside the 31-day window: an actor missing ANY tied Start''s store (store 2) is refused, whichever tied row the app judged (R4-B1)');
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.d(2), pg_temp.g(10));
select is(pg_temp.edit(pg_temp.u(2), pg_temp.so(118), 'own-site', '{"hours_rendered":8,"edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'own-site allow, tied Starts outside the 31-day window: an actor holding every tied Start''s store is not refused (R4-B1; #3342: carries a reason)');

-- R1-B9 / R1-B2 fixtures
insert into public.employees (id, employee_type, full_name, guard_code) values (pg_temp.g(31), 'guard', 'LW Guard 31', 'LW-31'), (pg_temp.g(32), 'guard', 'LW Guard 32', 'LW-32');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, hours_rendered, type, submitted_at) values
  (pg_temp.so(210), pg_temp.g(31), pg_temp.u(3), pg_temp.d(2), 'DS', null, 'start', '2026-10-05 08:00+08'),
  (pg_temp.so(211), pg_temp.g(31), pg_temp.u(3), pg_temp.d(2), 'DS', 9, 'end', '2026-10-05 17:00+08'),
  (pg_temp.so(212), pg_temp.g(31), pg_temp.u(3), pg_temp.d(2), 'DS', 6, 'end', '2026-10-06 17:00+08');
select ok(exists (select 1 from public.dtr_entries where guard_id = pg_temp.g(31) and work_date = '2026-10-06'), 'fixture (R1-B2): the Tuesday End first has its own Tuesday cell');
select is((public.trash_guard_soundoff_locked(pg_temp.u(1), pg_temp.so(211), 'admin', pg_temp.exp(pg_temp.so(211)), pg_temp.snap(pg_temp.so(211)), '[]', '{}', 'admin', '203.0.113.9', 'pgtap-agent/3.0'))->>'status', 'ok', 'trash (R1-B9): the Monday End goes to Trash');
select ok(not exists (select 1 from public.dtr_entries where guard_id = pg_temp.g(31) and work_date = '2026-10-06'), 'rederive (R1-B2): trashing the Monday End also rebuilds the Tuesday End''s OLD own-date cell (it now closes Monday''s Start), so one End is never credited on two days');
select is((select count(*)::int from public.audit_log where action = 'soundoff.soft_delete' and resource_type = 'guard_soundoffs' and resource_id = pg_temp.so(211)::text and actor_id = pg_temp.u(1) and actor_role = 'admin' and ip = '203.0.113.9' and user_agent = 'pgtap-agent/3.0' and metadata ->> 'guard_id' = pg_temp.g(31)::text), 1, 'trash audit (R1-B9): the soft_delete audit row commits with the delete, carrying the actor, role, ip and user agent');
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(211), 'admin', '[]'::jsonb, '{}'), 'gone', 'trash: a repeated call finds the row in Trash');
select is((select count(*)::int from public.audit_log where action = 'soundoff.soft_delete' and resource_id = pg_temp.so(211)::text), 1, 'trash audit (R1-B9): the repeated call (gone) writes no second audit row');

-- R2-B1 fixture: a Sunday noon End (the one trashed), a Monday night Start, its Tuesday-morning End (anchors to Monday before AND after the trash), and a Tuesday evening Start whose
-- confirmed sound-off cell the app never judged (Tuesday is not an anchored date of the trash).
insert into public.employees (id, employee_type, full_name, guard_code) values (pg_temp.g(50), 'guard', 'LW Guard 50', 'LW-50');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, hours_rendered, type, submitted_at) values
  (pg_temp.so(260), pg_temp.g(50), pg_temp.u(3), pg_temp.d(2), 'DS', 8, 'end', '2026-10-11 12:00+08'),
  (pg_temp.so(261), pg_temp.g(50), pg_temp.u(3), pg_temp.d(2), 'NS', null, 'start', '2026-10-12 20:00+08'),
  (pg_temp.so(262), pg_temp.g(50), pg_temp.u(3), pg_temp.d(2), 'NS', 8, 'end', '2026-10-13 04:00+08'),
  (pg_temp.so(263), pg_temp.g(50), pg_temp.u(3), pg_temp.d(2), 'NS', null, 'start', '2026-10-13 20:00+08');
update public.dtr_entries set confirmed_by = pg_temp.u(1), confirmed_at = now() where guard_id = pg_temp.g(50) and work_date = '2026-10-13';
select ok((select confirmed_by is not null from public.dtr_entries where guard_id = pg_temp.g(50) and work_date = '2026-10-13'), 'fixture (R2-B1): the Tuesday-evening Start has a confirmed sound-off cell');
select is((public.trash_guard_soundoff_locked(pg_temp.u(1), pg_temp.so(260), 'admin', pg_temp.exp(pg_temp.so(260)), pg_temp.snap(pg_temp.so(260)), '[]', '{}', 'admin', null, null))->>'status', 'ok', 'trash (R2-B1): the Sunday End goes to Trash');
select ok((select confirmed_by is not null from public.dtr_entries where guard_id = pg_temp.g(50) and work_date = '2026-10-13'), 'rederive (R2-B1): a neighbouring End whose anchor did not move does not rebuild its own date, so a cell the app never judged keeps its confirmation');

-- R3-B1 fixture: the same four rows, but the Tuesday-evening cell is a LEGACY stale cell: it still holds the Tuesday-morning End's time-out (the old rebuild left it there) and is confirmed.
-- The Tuesday-morning End anchors to Monday before AND after the trash of the Sunday End, so Tuesday is not a date the app judged and must not be rebuilt.
insert into public.employees (id, employee_type, full_name, guard_code) values (pg_temp.g(51), 'guard', 'LW Guard 51', 'LW-51');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, hours_rendered, type, submitted_at) values
  (pg_temp.so(270), pg_temp.g(51), pg_temp.u(3), pg_temp.d(2), 'DS', 8, 'end', '2026-10-11 12:00+08'),
  (pg_temp.so(271), pg_temp.g(51), pg_temp.u(3), pg_temp.d(2), 'NS', null, 'start', '2026-10-12 20:00+08'),
  (pg_temp.so(272), pg_temp.g(51), pg_temp.u(3), pg_temp.d(2), 'NS', 8, 'end', '2026-10-13 04:00+08'),
  (pg_temp.so(273), pg_temp.g(51), pg_temp.u(3), pg_temp.d(2), 'NS', null, 'start', '2026-10-13 20:00+08');
update public.dtr_entries set time_out = '2026-10-13 04:00+08', confirmed_by = pg_temp.u(1), confirmed_at = now() where guard_id = pg_temp.g(51) and work_date = '2026-10-13';
select ok((select confirmed_by is not null and time_out = '2026-10-13 04:00+08' from public.dtr_entries where guard_id = pg_temp.g(51) and work_date = '2026-10-13'), 'fixture (R3-B1): the Tuesday cell is confirmed and still holds the Tuesday-morning End''s time-out');
select is((public.trash_guard_soundoff_locked(pg_temp.u(1), pg_temp.so(270), 'admin', pg_temp.exp(pg_temp.so(270)), pg_temp.snap(pg_temp.so(270)), '[]', '{}', 'admin', null, null))->>'status', 'ok', 'trash (R3-B1): the Sunday End goes to Trash');
select ok((select confirmed_by is not null from public.dtr_entries where guard_id = pg_temp.g(51) and work_date = '2026-10-13'), 'rederive (R3-B1): a legacy stale own-date cell of an End whose anchor did not move is not rebuilt (that date was never judged), so its confirmation survives');

-- R4-B1 fixture: an SA backfill stamps a Start and an End of one work date at the SAME instant (Monday noon). Trashing the backfilled End must not treat its live twin Start as
-- changed: the Tuesday-morning End anchors to that Start before and after, so Tuesday (a confirmed legacy cell, no Tuesday Start) is not a date the app judged.
insert into public.employees (id, employee_type, full_name, guard_code) values (pg_temp.g(52), 'guard', 'LW Guard 52', 'LW-52');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, hours_rendered, type, submitted_at) values
  (pg_temp.so(280), pg_temp.g(52), pg_temp.u(3), pg_temp.d(2), 'DS', null, 'start', '2026-10-12 12:00+08'),
  (pg_temp.so(281), pg_temp.g(52), pg_temp.u(3), pg_temp.d(2), 'DS', 8, 'end', '2026-10-12 12:00+08'),
  (pg_temp.so(282), pg_temp.g(52), pg_temp.u(3), pg_temp.d(2), 'NS', 8, 'end', '2026-10-13 04:00+08');
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, source, confirmed_by, confirmed_at)
  values (pg_temp.g(52), pg_temp.d(2), '2026-10-13', 'present', 'soundoff', pg_temp.u(1), now());
select ok((select confirmed_by is not null from public.dtr_entries where guard_id = pg_temp.g(52) and work_date = '2026-10-13'), 'fixture (R4-B1): the Tuesday legacy cell is confirmed');
select is((public.trash_guard_soundoff_locked(pg_temp.u(1), pg_temp.so(281), 'admin', pg_temp.exp(pg_temp.so(281)), pg_temp.snap(pg_temp.so(281)), '[]', '{}', 'admin', null, null))->>'status', 'ok', 'trash (R4-B1): the backfilled End goes to Trash');
select ok((select confirmed_by is not null from public.dtr_entries where guard_id = pg_temp.g(52) and work_date = '2026-10-13'), 'rederive (R4-B1): the live twin Start at the same instant is not part of the change, so the later End that never moved leaves its date alone');

-- R4-F1 fixture: an open Sunday Start, an End filed at Monday 20:00 by mistake, a real End at Tuesday 04:00 (an orphan: its hours sit on the Tuesday cell). An admin turns the Monday End into a Start:
-- the Tuesday End now anchors to Monday, so the Tuesday cell it used to own must be rebuilt (one End is never credited on two days).
insert into public.employees (id, employee_type, full_name, guard_code) values (pg_temp.g(53), 'guard', 'LW Guard 53', 'LW-53');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, hours_rendered, type, submitted_at) values
  (pg_temp.so(290), pg_temp.g(53), pg_temp.u(3), pg_temp.d(2), 'DS', null, 'start', '2026-10-11 12:00+08'),
  (pg_temp.so(291), pg_temp.g(53), pg_temp.u(3), pg_temp.d(2), 'NS', 8, 'end', '2026-10-12 20:00+08'),
  (pg_temp.so(292), pg_temp.g(53), pg_temp.u(3), pg_temp.d(2), 'NS', 8, 'end', '2026-10-13 04:00+08');
select ok(exists (select 1 from public.dtr_entries where guard_id = pg_temp.g(53) and work_date = '2026-10-13' and time_out = '2026-10-13 04:00+08'), 'fixture (R4-F1): the Tuesday End first owns its Tuesday cell');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(291), 'admin', '{"type":"start","edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'edit (R4-F1): an admin turns the Monday End into a Start (#3342: leaving the End type is a material change and carries a reason)');
select ok(not exists (select 1 from public.dtr_entries where guard_id = pg_temp.g(53) and work_date = '2026-10-13' and time_out = '2026-10-13 04:00+08'), 'rederive (R4-F1): after a TYPE change the Tuesday End''s old own-date cell is rebuilt (it now closes Monday''s Start), so one End is never credited on two days');

-- R5-B1 fixture: a Monday Start, its Tuesday End, and a confirmed WEDNESDAY soundoff cell no soundoff of the change judged (a legacy stale credit). A timestamp correction moves the End from Tuesday
-- to Wednesday: its work date stays Monday before and after, so Wednesday is not a date anyone judged. Reading the End at its NEW time against the "before" rows (where it still sits on Tuesday)
-- made its own old self an intervening End, dropped the Monday Start and rebuilt (deleted, confirmation included) the Wednesday cell. Guard 55 holds a confirmed day-off cell on Wednesday instead.
insert into public.employees (id, employee_type, full_name, guard_code) values (pg_temp.g(54), 'guard', 'LW Guard 54', 'LW-54'), (pg_temp.g(55), 'guard', 'LW Guard 55', 'LW-55');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, hours_rendered, type, submitted_at) values
  (pg_temp.so(900), pg_temp.g(54), pg_temp.u(3), pg_temp.d(2), 'DS', null, 'start', '2026-10-19 08:00+08'),
  (pg_temp.so(901), pg_temp.g(54), pg_temp.u(3), pg_temp.d(2), 'DS', 9, 'end', '2026-10-20 17:00+08'),
  (pg_temp.so(302), pg_temp.g(55), pg_temp.u(3), pg_temp.d(2), 'DS', null, 'start', '2026-10-19 08:00+08'),
  (pg_temp.so(303), pg_temp.g(55), pg_temp.u(3), pg_temp.d(2), 'DS', 9, 'end', '2026-10-20 17:00+08');
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, source, confirmed_by, confirmed_at)
  values (pg_temp.g(54), pg_temp.d(2), '2026-10-21', 'present', 'soundoff', pg_temp.u(1), now()),
         (pg_temp.g(55), pg_temp.d(2), '2026-10-21', 'day_off', 'soundoff', pg_temp.u(1), now());
update public.guard_soundoffs set submitted_at = '2026-10-21 17:00+08' where id in (pg_temp.so(901), pg_temp.so(303));
select ok((select confirmed_by is not null from public.dtr_entries where guard_id = pg_temp.g(54) and work_date = '2026-10-21'), 'rederive (R5-B1): an End corrected from Tuesday to Wednesday keeps the confirmed Wednesday cell nobody judged (its work date stays Monday)');
select ok((select confirmed_by is not null from public.dtr_entries where guard_id = pg_temp.g(55) and work_date = '2026-10-21' and status = 'day_off'), 'rederive (R5-B1): a confirmed day-off cell on the End''s new date is not cleared by the correction');

-- R6-B1 fixture (the mirror of R5-B1): a Monday Start, a Wednesday End and a confirmed Wednesday soundoff cell no soundoff of the change judged. A timestamp correction moves the End EARLIER, from
-- Wednesday to Tuesday: its work date is Monday before and after. Resolving the End's OLD date against the post-update rows put its new Tuesday self between Monday's Start and the old Wednesday instant,
-- so the old date fell to Wednesday and the trigger rebuilt (deleted, confirmation included) the Wednesday cell. The old date is now read over the other live rows, never the row itself.
insert into public.employees (id, employee_type, full_name, guard_code) values (pg_temp.g(56), 'guard', 'LW Guard 56', 'LW-56');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, hours_rendered, type, submitted_at) values
  (pg_temp.so(304), pg_temp.g(56), pg_temp.u(3), pg_temp.d(2), 'DS', null, 'start', '2026-10-26 08:00+08'),
  (pg_temp.so(305), pg_temp.g(56), pg_temp.u(3), pg_temp.d(2), 'DS', 9, 'end', '2026-10-28 17:00+08');
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, source, confirmed_by, confirmed_at)
  values (pg_temp.g(56), pg_temp.d(2), '2026-10-28', 'present', 'soundoff', pg_temp.u(1), now());
update public.guard_soundoffs set submitted_at = '2026-10-27 17:00+08' where id = pg_temp.so(305);
select ok((select confirmed_by is not null from public.dtr_entries where guard_id = pg_temp.g(56) and work_date = '2026-10-28'), 'rederive (R6-B1): an End corrected from Wednesday to Tuesday keeps the confirmed Wednesday cell nobody judged (its work date stays Monday)');

-- ---- restore ----------------------------------------------------------------------------------------------------------------
select is((public.restore_guard_soundoff_locked(pg_temp.u(8), pg_temp.so(18), null, null))->>'status', 'ok', 'restore allow: a trashed row comes back (deleted_at / deleted_by cleared)');
select is((select count(*)::int from public.audit_log where action = 'soundoff.restore' and resource_type = 'guard_soundoffs' and resource_id = pg_temp.so(18)::text and actor_id = pg_temp.u(8) and actor_role = 'super_admin' and metadata = jsonb_build_object('count', 1, 'ids', jsonb_build_array(pg_temp.so(18)))), 1,
  'restore audit (R6-B4): the soundoff.restore audit row commits with the restore, so a lost response can never leave a committed restore unaudited');
select is((public.restore_guard_soundoff_locked(pg_temp.u(8), pg_temp.so(18), null, null))->>'status', 'gone', 'restore: a row that is not in Trash any more is gone');
select is((select count(*)::int from public.audit_log where action = 'soundoff.restore' and resource_id = pg_temp.so(18)::text), 1, 'restore audit: a retry that finds the row live (gone) writes no second audit row');
select is((public.restore_guard_soundoff_locked(pg_temp.u(4), pg_temp.so(19), null, null))->>'status', 'refused', 'restore deny: an inactive actor is refused');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, deleted_at) values
  (pg_temp.so(61), pg_temp.g(5), pg_temp.u(3), pg_temp.d(2), null, 'day_off', '2026-07-01 08:00+08', null),
  (pg_temp.so(62), pg_temp.g(5), pg_temp.u(3), pg_temp.d(2), null, 'day_off', '2026-07-01 20:00+08', now());
select is((public.restore_guard_soundoff_locked(pg_temp.u(1), pg_temp.so(62), null, null))->>'status', 'refused', 'restore deny: an active ADMIN who is not a super admin is refused under the lock (the app gate alone was the only check)');
select is(pg_temp.sqlstate_of(format('select public.restore_guard_soundoff_locked(%L, %L, null, null)', pg_temp.u(8), pg_temp.so(62))), '23505', 'restore: the one-day-off unique index still refuses a second live day-off (the app keeps its message)');

-- ---- R6-B2: an edit form's loaded shift / hours are pinned ------------------------------------------------------------------------
insert into public.employees (id, employee_type, full_name, guard_code) select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n from generate_series(23, 23) n;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, hours_rendered, type, submitted_at) values
  (pg_temp.so(130), pg_temp.g(23), pg_temp.u(3), pg_temp.d(1), 'DS', 8, 'end', '2026-06-20 17:00+08');
select is((public.edit_guard_soundoff_locked(pg_temp.u(1), pg_temp.so(130), 'admin', '{"shift":"NS","hours_rendered":8}', pg_temp.exp(pg_temp.so(130)) || '{"shift":"DS","hours_rendered":9}', pg_temp.snap(pg_temp.so(130)), '[]', '{}', null))->>'status', 'conflict',
  'edit pin (R6-B2): a form that loaded 9 h while the row now holds 8 h is a conflict, so its stale hours cannot overwrite the other correction');
select is((public.edit_guard_soundoff_locked(pg_temp.u(1), pg_temp.so(130), 'admin', '{"shift":"DS","hours_rendered":8}', pg_temp.exp(pg_temp.so(130)) || '{"shift":"NS","hours_rendered":8}', pg_temp.snap(pg_temp.so(130)), '[]', '{}', null))->>'status', 'conflict',
  'edit pin (R6-B2): a form that loaded the NS shift while the row now holds DS is a conflict');
select ok((select shift = 'DS' and hours_rendered = 8 and last_edited_by is null from public.guard_soundoffs where id = pg_temp.so(130)), 'edit pin: a conflicting edit wrote nothing');
select is((public.edit_guard_soundoff_locked(pg_temp.u(1), pg_temp.so(130), 'admin', '{"shift":"NS","hours_rendered":10,"edit_reason_code":"incorrect_soundoff_data"}', pg_temp.exp(pg_temp.so(130)) || '{"shift":"DS","hours_rendered":8.00}', pg_temp.snap(pg_temp.so(130)), '[]', '{}', null))->>'status', 'ok',
  'edit pin allow: a form that still matches the row (hours 8 = 8.00) is applied; a caller that sends no loaded values keeps working (every other edit test above)');

insert into public.employees (id, employee_type, full_name, guard_code) values (pg_temp.g(30), 'guard', 'LW Guard 30', 'LW-30');
-- R7-B7: the restore's audit row carries the request's ip and user agent; a malformed ip is stored as NULL, never an abort.
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, deleted_at) values
  (pg_temp.so(200), pg_temp.g(30), pg_temp.u(3), pg_temp.d(1), null, 'day_off', '2026-11-02 09:00+08', now()),
  (pg_temp.so(201), pg_temp.g(30), pg_temp.u(3), pg_temp.d(1), null, 'day_off', '2026-11-03 09:00+08', now());
select is((public.restore_guard_soundoff_locked(pg_temp.u(8), pg_temp.so(200), ' 203.0.113.7 ', 'pgtap-agent/1.0'))->>'status', 'ok', 'restore audit (R7-B7): a restore with a client ip and user agent succeeds');
select ok(exists (select 1 from public.audit_log where action = 'soundoff.restore' and resource_id = pg_temp.so(200)::text and ip = '203.0.113.7' and user_agent = 'pgtap-agent/1.0'),
  'restore audit (R7-B7): the audit row carries the passed ip and user agent (the transactional write had stamped NULL for both)');
select is((public.restore_guard_soundoff_locked(pg_temp.u(8), pg_temp.so(201), 'not-an-ip', 'pgtap-agent/2.0'))->>'status', 'ok', 'restore audit (R7-B7): a malformed ip does not abort the restore');
select ok(exists (select 1 from public.audit_log where action = 'soundoff.restore' and resource_id = pg_temp.so(201)::text and ip is null and user_agent = 'pgtap-agent/2.0'),
  'restore audit (R7-B7): a malformed ip is stored as NULL and the user agent is kept');

-- ---- the restated duplicates tools still work on the guard branch -------------------------------------------------------------
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(71), pg_temp.g(6), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-07-10 08:00:00+08'),
  (pg_temp.so(72), pg_temp.g(6), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-07-10 08:00:20+08');
select is(public.soundoff_delete_duplicate_copy('guard', pg_temp.so(72), pg_temp.u(1)), 'deleted', 'duplicates: delete-one-copy still deletes a true copy (guard branch under the new lock)');
select is(public.soundoff_delete_duplicate_copy('guard', pg_temp.so(71), pg_temp.u(1)), 'last_copy', 'duplicates: the last copy is never deleted');
select is(public.soundoff_delete_duplicate_copy('guard', pg_temp.so(9999), pg_temp.u(1)), 'not_found', 'duplicates: an unknown id is not_found (the pre-lock read returns before any lock)');

-- ---- backstop: the lock and the staff-filed End check -------------------------------------------------------------------------
-- fixture: these rows stand for a guard's OWN reports at the default marker; the derive trigger (every writer, R5-B3) would stamp a no-session row of a login that owns no guard row as filed on behalf, so it is off for this insert only
alter table public.guard_soundoffs disable trigger guard_soundoffs_derive_filed_on_behalf_trg;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(81), pg_temp.g(7), pg_temp.u(3), pg_temp.d(1), 'DS', 'start', '2026-03-12 08:00+08'),
  (pg_temp.so(97), pg_temp.g(8), pg_temp.u(3), pg_temp.d(1), 'DS', 'start', '2026-03-13 08:00+08'),
  (pg_temp.so(98), pg_temp.g(9), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', '2026-04-13 08:00+08');
alter table public.guard_soundoffs enable trigger guard_soundoffs_derive_filed_on_behalf_trg;
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
select is(pg_temp.sqlstate_of(format('insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf, hours_rendered) values (%L, %L, %L, ''DS'', ''end'', ''2026-03-12 17:00+08'', true, 8)', pg_temp.g(7), pg_temp.u(2), pg_temp.d(1))), 'P0001', 'backstop: a staff-filed End that anchors to a Start of a CLOSED period is refused (soundoff_period_closed)');
reset role;
select is((select count(*)::int from public.guard_soundoffs where guard_id = pg_temp.g(7) and type = 'end'), 0, 'backstop: the refused End was not written');
-- R1-B7 (fixtures so(97) / so(98) are inserted above, BEFORE the session claims are set: a claim set with is_local survives reset role and would make the fixture insert look staff-filed)
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
select is(pg_temp.sqlstate_of(format('insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf) values (%L, %L, %L, ''DS'', ''start'', ''2026-03-13 09:00+08'', true)', pg_temp.g(8), pg_temp.u(2), pg_temp.d(2))), 'P0001', 'backstop deny: a staff-filed row whose day''s EXISTING cell is at a closed-period store is refused (soundoff_period_closed) (R1-B7)');
select isnt(pg_temp.sqlstate_of(format('insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf) values (%L, %L, %L, ''DS'', ''start'', ''2026-04-13 09:00+08'', true)', pg_temp.g(9), pg_temp.u(2), pg_temp.d(2))), 'P0001', 'backstop allow: the same row over an existing cell of an OPEN store is not refused by the period check (R1-B7)');
select is(pg_temp.sqlstate_of(format('insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, type, submitted_at, filed_on_behalf) values (%L, %L, %L, ''day_off'', ''2026-09-10 09:00+08'', true)', pg_temp.g(18), pg_temp.u(2), pg_temp.d(2))), 'no error', 'fixture: a staff-filed day-off at an open store is inserted by the session');
reset role;
select ok(exists (select 1 from pg_locks l where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.objsubid = 1
                   and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('guard_soundoff_guard:' || pg_temp.g(18)::text, 0)),
  'backstop: a session DAY-OFF insert takes the per-guard lock too, so it cannot commit inside a locked delete whose re-derive replays it (R2-B2)');
select ok(not has_function_privilege('authenticated', 'public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)', 'EXECUTE')
      and not has_function_privilege('anon', 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.restore_guard_soundoff_locked(uuid, uuid, text, text)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.guard_soundoff_pin_check(uuid, uuid, uuid, text, jsonb, jsonb, jsonb, date[])', 'EXECUTE'),
  'grants: no session role may EXECUTE any of the four new functions (a session could otherwise delete any guard''s row with a self-chosen right)');
select ok(has_function_privilege('service_role', 'public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)', 'EXECUTE')
      and has_function_privilege('service_role', 'public.guard_soundoff_pin_check(uuid, uuid, uuid, text, jsonb, jsonb, jsonb, date[])', 'EXECUTE'), 'grants: service_role can execute (the app calls them with the admin client)');
select is(pg_temp.sqlstate_of(format('set local role authenticated; select public.trash_guard_soundoff_locked(%L, %L, ''admin'', ''{}'', ''[]'', ''[]'', ''{}'')', pg_temp.u(2), pg_temp.so(81))), '42501', 'grants: calling the trash RPC as authenticated is permission denied');
reset role;
select ok((select bool_and(not p.prosecdef and p.proconfig @> array['search_path=""']) from pg_proc p where p.proname in ('guard_soundoff_pin_check', 'trash_guard_soundoff_locked', 'edit_guard_soundoff_locked', 'restore_guard_soundoff_locked') and p.pronamespace = 'public'::regnamespace),
  'the four functions are SECURITY INVOKER with an empty search_path (a mutable path would let a caller shadow public.profiles)');

-- R1-B3: a terminated store (last served day 20 Mar) and a guard whose Start was trashed: the staff-filed End falls back to its own day (22 Mar), which the store did not serve
insert into public.employees (id, employee_type, full_name, guard_code) values (pg_temp.g(33), 'guard', 'LW Guard 33', 'LW-33'), (pg_temp.g(34), 'guard', 'LW Guard 34', 'LW-34');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(220), pg_temp.g(34), pg_temp.u(3), pg_temp.d(3), 'DS', 'start', '2026-03-19 08:00+08');
create function pg_temp.msg_of(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'no error'; exception when others then return sqlerrm; end $$;
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
select is(pg_temp.msg_of(format('insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf, hours_rendered) values (%L, %L, %L, ''DS'', ''end'', ''2026-03-22 17:00+08'', true, 8)', pg_temp.g(33), pg_temp.u(2), pg_temp.d(3))), 'soundoff_store_not_served', 'backstop deny (R1-B3): a staff-filed End that anchors (no Start) to a day after the terminated store''s last served day is refused');
select is(pg_temp.msg_of(format('insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf, hours_rendered) values (%L, %L, %L, ''DS'', ''end'', ''2026-03-22 17:00+08'', true, 8)', pg_temp.g(34), pg_temp.u(2), pg_temp.d(3))), 'no error', 'backstop allow (R1-B3): the same End anchored to a Start on a served day (19 Mar, before the last day) is accepted');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1), 'role', 'authenticated')::text, true);
select is(pg_temp.msg_of(format('insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf, hours_rendered) values (%L, %L, %L, ''DS'', ''end'', ''2026-03-23 17:00+08'', true, 8)', pg_temp.g(33), pg_temp.u(1), pg_temp.d(3))), 'soundoff_store_not_served', 'backstop deny (R1-B3): the admin tier is refused too (the app backfill refuses an admin as well; only the period check exempts it)');
reset role;

-- boundary pinned (stated in the migration header): an OWN-REPORT End in a closed period is still allowed today (submitGuardSoundoff has no period check)
update public.employees set user_id = pg_temp.u(3) where id = pg_temp.g(7);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(3), 'role', 'authenticated')::text, true);
select is(pg_temp.sqlstate_of(format('insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf, hours_rendered) values (%L, %L, %L, ''DS'', ''end'', now(), false, 8)', pg_temp.g(7), pg_temp.u(3), pg_temp.d(1))), 'no error', 'boundary: a guard''s OWN End anchored to a closed-period Start is not refused by the backstop (it only judges staff filings)');
reset role;

-- ============================================================================================================================
-- #2573 (+ #1543, #2497): one store per day judged in the database (migration 20270105110100). Stores: A = d(1), B = d(2), C = d(4); merge stores d(5), d(6).
-- Legacy two-store fixtures are seeded with the statement triggers disabled; every assertion below runs with them enabled.
-- ============================================================================================================================
insert into public.detachments (id, name, area, city, start_date) select pg_temp.d(n), 'pgTAP OS ' || n, 'NCR', 'Pgtap City', '2025-01-01' from generate_series(4, 7) n;
insert into public.employees (id, employee_type, full_name, guard_code) select pg_temp.g(n), 'guard', 'OS Guard ' || n, 'OS-' || n from generate_series(150, 175) n;
-- #3224: the set-up inserts below are the table owner's with NO claim (reset role keeps the earlier claim, and the own-filing rule reads auth.uid() from it): the historical times are fixtures, not own filings
select set_config('request.jwt.claims', '', true);
create function pg_temp.ins(p_id int, p_g int, p_d int, p_type text, p_ts text, p_trashed boolean default false) returns void language sql as $$
  select set_config('request.jwt.claims', '', true);
  insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, hours_rendered, submitted_at, deleted_at)
  values (pg_temp.so(5000 + p_id), pg_temp.g(100 + p_g), pg_temp.u(3), case when p_d is null then null else pg_temp.d(p_d) end, 'DS', p_type, case when p_type = 'end' then 8 end, p_ts::timestamptz, case when p_trashed then now() end) $$;
alter table public.guard_soundoffs disable trigger guard_soundoffs_one_store_ins_trg;
alter table public.guard_soundoffs disable trigger guard_soundoffs_one_store_upd_trg;
select pg_temp.ins(321, 54, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(322, 54, 2, 'start', '2026-11-02 09:00+08');   -- T5 legacy Monday clash
select pg_temp.ins(331, 55, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(332, 55, 2, 'start', '2026-11-02 09:00+08');   -- T6 legacy pair
select pg_temp.ins(411, 69, 5, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(412, 69, 7, 'start', '2026-11-02 09:00+08');   -- T14 legacy M1-C pair
select pg_temp.ins(431, 62, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(432, 62, 2, 'start', '2026-11-02 09:00+08'); select pg_temp.ins(433, 62, 1, 'end', '2026-11-02 17:00+08');
select pg_temp.ins(434, 62, 2, 'end', '2026-11-03 01:00+08'); select pg_temp.ins(435, 62, 4, 'end', '2026-11-09 17:00+08'); select pg_temp.ins(436, 62, null, 'start', '2026-11-05 08:00+08'); select pg_temp.ins(437, 62, 1, 'end', '2026-11-06 08:00+08');   -- T10 mixed legacy history
alter table public.guard_soundoffs enable trigger guard_soundoffs_one_store_ins_trg;
alter table public.guard_soundoffs enable trigger guard_soundoffs_one_store_upd_trg;
-- T5 (R7-B6): a legacy Monday clash exempts neither the Tuesday clash this edit creates
select pg_temp.ins(323, 54, 2, 'start', '2026-11-03 06:00+08'); select pg_temp.ins(324, 54, 2, 'day_off', '2026-11-03 09:00+08');
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set detachment_id = %L where id = %L', pg_temp.d(1), pg_temp.so(5323))), 'EWS01', 'R7-B6 deny: a legacy Monday clash does not exempt the NEW Tuesday clash an edit creates');
-- T6: a shift correction, and a COUNTED edit (type), on a day that already held two stores go through
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set shift = ''NS'' where id = %L', pg_temp.so(5331))), 'no error', 'legacy allow: a shift correction on a day that already held two stores goes through');
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set type = ''day_off'' where id = %L', pg_temp.so(5331))), 'no error', 'legacy allow, counted: a type edit on one row of a legacy pair is the same pair, not a new clash');
-- T1 (R6-B3): an edit moving a Start to store 2 after a store-1 day-off that day
select pg_temp.ins(301, 50, 1, 'day_off', '2026-11-03 09:00+08'); select pg_temp.ins(302, 50, 1, 'start', '2026-11-03 06:00+08');
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set detachment_id = %L where id = %L', pg_temp.d(2), pg_temp.so(5302))), 'EWS01', 'R6-B3 deny: moving a Start to store 2 on a day holding a store-1 day-off is refused');
select is((select detachment_id from public.guard_soundoffs where id = pg_temp.so(5302)), pg_temp.d(1), 'R6-B3 deny: the refused edit wrote nothing');
-- T2 (R6-B3): Restore of a store-1 day-off while the live Start that day is at store 2
select pg_temp.ins(303, 51, 2, 'start', '2026-11-03 06:00+08'); select pg_temp.ins(304, 51, 1, 'day_off', '2026-11-03 09:00+08', true);
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set deleted_at = null, deleted_by = null where id = %L', pg_temp.so(5304))), 'EWS01', 'R6-B3 deny: Restore of a store-1 day-off beside a live store-2 Start is refused');
select ok((select deleted_at is not null from public.guard_soundoffs where id = pg_temp.so(5304)), 'R6-B3 deny: the refused row stays in Trash');
-- T3 (R7-B4): restoring a Monday End re-anchors Tuesday's End onto a Tuesday holding another store
select pg_temp.ins(311, 52, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(312, 52, 1, 'end', '2026-11-02 17:00+08', true);
select pg_temp.ins(313, 52, 1, 'end', '2026-11-03 06:00+08'); select pg_temp.ins(314, 52, 2, 'day_off', '2026-11-03 09:00+08');
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set deleted_at = null, deleted_by = null where id = %L', pg_temp.so(5312))), 'EWS01', 'R7-B4 deny: Restore of the Monday End re-anchors Tuesday''s End onto a Tuesday that holds another store');
-- T4 (R7-B5): an End 3 days later at store 2 closing a Monday Start at store 1
select pg_temp.ins(315, 53, 1, 'start', '2026-11-02 08:00+08');
select is(pg_temp.sqlstate_of(format('select pg_temp.ins(316, 53, 2, ''end'', ''2026-11-05 17:00+08'')')), 'EWS01', 'R7-B5 deny: an End three days later at store 2 that closes a Monday store-1 Start is refused');
select is((select count(*)::int from public.guard_soundoffs where id = pg_temp.so(5316)), 0, 'R7-B5 deny: the refused End was not written');
-- T7 (#1543): the guard's OWN session; RLS hides the SA-filed store-1 Start, so only a definer trigger can see the clash
-- #3224: the guard's own filings below must be the server's now, so all three rows (this set-up Start and the two inserts) sit at one instant, now() being fixed in the transaction: always the same Manila date, even at midnight (set-up insert: owner, no claim)
select set_config('request.jwt.claims', '', true);
select pg_temp.ins(341, 56, 1, 'start', now()::text);
update public.guard_soundoffs set filed_on_behalf = true, submitted_by = pg_temp.u(2) where id = pg_temp.so(5341);
update public.employees set user_id = pg_temp.u(7) where id = pg_temp.g(156);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(7), 'role', 'authenticated')::text, true);
select is((select count(*)::int from public.guard_soundoffs where id = pg_temp.so(5341)), 0, '#1543 fixture: the guard cannot SELECT the SA-filed store-1 Start (RLS)');
select is(pg_temp.sqlstate_of(format('insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, ''DS'', ''day_off'', now())', pg_temp.g(156), pg_temp.u(7), pg_temp.d(1))), 'no error', '#1543 allow: the guard''s own same-store filing that day is accepted');
select is(pg_temp.sqlstate_of(format('insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, ''DS'', ''start'', now())', pg_temp.g(156), pg_temp.u(7), pg_temp.d(2))), 'EWS01', '#1543 deny: the guard''s own store-2 filing that day is refused with EWS01 (not an authorization error, not a vacuous pass under RLS)');
reset role;
-- T8: inserts that stay at one store per day are accepted
select pg_temp.ins(351, 57, 1, 'start', '2026-11-02 08:00+08');
select is(pg_temp.sqlstate_of(format('select pg_temp.ins(352, 57, 1, ''start'', ''2026-11-02 09:00+08'')')), 'no error', 'insert allow: the same store again on the same day');
select is(pg_temp.sqlstate_of(format('select pg_temp.ins(353, 57, 2, ''start'', ''2026-11-03 08:00+08'')')), 'no error', 'insert allow: a different store on another day');
-- T9: deletes are exempt (C5 / F7)
select pg_temp.ins(361, 58, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(362, 58, 1, 'end', '2026-11-03 03:00+08'); select pg_temp.ins(363, 58, 2, 'day_off', '2026-11-03 09:00+08');
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set deleted_at = now() where id = %L', pg_temp.so(5361))), 'no error', 'trash allow: a soft delete that re-anchors an End into a clash goes through');
select pg_temp.ins(371, 59, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(372, 59, 1, 'end', '2026-11-03 03:00+08'); select pg_temp.ins(373, 59, 2, 'day_off', '2026-11-03 09:00+08');
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set deleted_at = now(), submitted_at = submitted_at + interval ''1 hour'' where id = %L', pg_temp.so(5371))), 'no error', 'trash allow: a soft delete that also changes submitted_at on the same row goes through');
select pg_temp.ins(381, 60, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(382, 60, 1, 'end', '2026-11-03 03:00+08'); select pg_temp.ins(383, 60, 2, 'day_off', '2026-11-03 09:00+08'); select pg_temp.ins(384, 60, 2, 'start', '2026-11-08 08:00+08');
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set deleted_at = case when id = %L then now() end, submitted_at = case when id = %L then submitted_at + interval ''1 minute'' else submitted_at end where id in (%L, %L)', pg_temp.so(5381), pg_temp.so(5384), pg_temp.so(5381), pg_temp.so(5384))), 'no error', 'trash allow: a batch that trashes one row and makes a counted harmless edit to another is judged on the baseline without the trashed row');
-- T10: the pairs function agrees with soundoff_work_date on an unchanged guard (a drift in the End anchoring CASE would show here)
select is(array(select public.guard_soundoff_one_store_pairs((select jsonb_agg(jsonb_build_object('id', id, 'type', type, 'submitted_at', submitted_at, 'detachment_id', detachment_id)) from public.guard_soundoffs where guard_id = pg_temp.g(162) and deleted_at is null)) order by 1),
  array(select a.id::text || '@' || a.detachment_id::text || '|' || b.id::text || '@' || b.detachment_id::text || '|' || public.soundoff_work_date(a.guard_id, a.type, a.submitted_at)::text
          from public.guard_soundoffs a join public.guard_soundoffs b on b.guard_id = a.guard_id and b.deleted_at is null and b.detachment_id <> a.detachment_id and a.id < b.id
           and public.soundoff_work_date(b.guard_id, b.type, b.submitted_at) = public.soundoff_work_date(a.guard_id, a.type, a.submitted_at)
         where a.guard_id = pg_temp.g(162) and a.deleted_at is null and a.detachment_id is not null order by 1),
  'parity: the before-set work dates equal soundoff_work_date');
-- T11 (C6): an End anchored to Monday must not be misdated by a new Tuesday Start at the same store as the Tuesday noon Start
select pg_temp.ins(391, 63, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(392, 63, 1, 'end', '2026-11-03 06:00+08'); select pg_temp.ins(393, 63, 2, 'start', '2026-11-03 12:00+08');
select is(pg_temp.sqlstate_of(format('select pg_temp.ins(394, 63, 2, ''start'', ''2026-11-03 15:00+08'')')), 'no error', 'anchor history: a new Tuesday Start next to a morning End that closes Monday''s Start is allowed');
select pg_temp.ins(395, 64, 1, 'start', '2026-11-02 22:00+08'); select pg_temp.ins(396, 64, 1, 'end', '2026-11-03 02:00+08'); select pg_temp.ins(397, 64, 2, 'start', '2026-11-03 08:00+08');
select is(pg_temp.sqlstate_of(format('select pg_temp.ins(398, 64, 2, ''start'', ''2026-11-03 12:00+08'')')), 'no error', 'anchor history across Manila midnight: the 02:00 End still anchors to Monday''s 22:00 Start');
-- T12 (C6): re-pointing a row to another guard re-anchors the OLD guard's End onto a clash
-- The guard_id change is only accepted from the service role (the BEFORE UPDATE OF guard_id trigger refuses a session with 42501), and earlier blocks leave an authenticated
-- request.jwt.claims behind: set the service_role claim first, so the statement trigger's old-AND-new-guard branch is what answers.
select set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
select pg_temp.ins(401, 65, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(402, 65, 1, 'end', '2026-11-03 05:00+08'); select pg_temp.ins(403, 65, 2, 'day_off', '2026-11-03 09:00+08');
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set guard_id = %L where id = %L', pg_temp.g(166), pg_temp.so(5401))), 'EWS01', 'guard re-point: moving a Start to guard 66 re-anchors guard 65''s End onto another store''s day and is refused');
select is((select guard_id from public.guard_soundoffs where id = pg_temp.so(5401)), pg_temp.g(165), 'guard re-point: the refused move left the row with guard 65');
-- T13 (F1 / F2): statement-local before-state composes within a transaction; a mixed upsert is refused
select pg_temp.ins(421, 67, 1, 'start', '2026-11-02 08:00+08');
update public.guard_soundoffs set submitted_at = '2026-11-02 09:00+08' where id = pg_temp.so(5421);
select is(pg_temp.sqlstate_of(format('select pg_temp.ins(422, 67, 2, ''end'', ''2026-11-04 17:00+08'')')), 'EWS01', 'same transaction: an earlier write to the Start does not hide the clash an End closing it creates (no xmin shortcut)');
select pg_temp.ins(423, 68, 1, 'start', '2026-11-02 08:00+08');
select is(pg_temp.msg_of(format('insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, ''DS'', ''start'', ''2026-11-02 09:00+08''), (%L, %L, %L, %L, ''DS'', ''start'', ''2026-11-02 10:00+08'') on conflict (id) do update set submitted_at = excluded.submitted_at',
  pg_temp.so(5423), pg_temp.g(168), pg_temp.u(3), pg_temp.d(1), pg_temp.so(5424), pg_temp.g(168), pg_temp.u(3), pg_temp.d(1))), 'one_store_mixed_statement', 'mixed statement: an upsert that inserts one row and changes another is refused with its own token');
select is(pg_temp.sqlstate_of(format('insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, ''DS'', ''start'', ''2026-11-02 08:00+08'') on conflict (id) do update set submitted_at = excluded.submitted_at', pg_temp.so(5423), pg_temp.g(168), pg_temp.u(3), pg_temp.d(1))), 'no error', 'mixed statement: an all-conflict upsert passes (the flag does not leak between statements)');
-- T13b (Fable's sequence): shift-edit S1, then insert an End that closes S1: the Wednesday End E1 re-anchors from Monday to Wednesday, where another store has a day-off
select pg_temp.ins(451, 71, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(452, 71, 1, 'end', '2026-11-04 17:00+08'); select pg_temp.ins(453, 71, 2, 'day_off', '2026-11-04 10:00+08');
update public.guard_soundoffs set submitted_at = '2026-11-02 09:00+08' where id = pg_temp.so(5451);
select is(pg_temp.sqlstate_of(format('select pg_temp.ins(454, 71, 1, ''end'', ''2026-11-02 18:00+08'')')), 'EWS01', 'same transaction, shift-edit then closing End: E1 re-anchoring to Wednesday is seen (statement-local before-state)');
-- all-insert upsert passes (neither half is mixed)
select is(pg_temp.sqlstate_of(format('insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, ''DS'', ''start'', ''2026-11-02 08:00+08''), (%L, %L, %L, %L, ''DS'', ''start'', ''2026-11-02 09:00+08'') on conflict (id) do update set submitted_at = excluded.submitted_at',
  pg_temp.so(5461), pg_temp.g(172), pg_temp.u(3), pg_temp.d(1), pg_temp.so(5462), pg_temp.g(172), pg_temp.u(3), pg_temp.d(1))), 'no error', 'mixed statement: an all-insert upsert passes');
-- R1-B2: an UPDATE that changes a row's id has no old row to compare with and must not slip past the check
select pg_temp.ins(491, 74, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(492, 74, 2, 'start', '2026-11-03 08:00+08');
select is(pg_temp.msg_of(format('update public.guard_soundoffs set id = %L, submitted_at = ''2026-11-02 10:00+08'' where id = %L', pg_temp.so(5499), pg_temp.so(5492))), 'one_store_id_change', 'id change: a new id plus a move onto Monday''s other store is refused, not waved through');
-- R1-B3: a writable CTE that updates (retags the Monday Start) and inserts (a Monday evening End) in one command is one mixed statement, whichever statement trigger fires first
select pg_temp.ins(471, 75, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(472, 75, 1, 'end', '2026-11-04 17:00+08'); select pg_temp.ins(473, 75, 2, 'day_off', '2026-11-04 10:00+08');
select is(pg_temp.msg_of(format('with up as (update public.guard_soundoffs set type = ''day_off'' where id = %L returning id) insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, ''DS'', ''end'', ''2026-11-02 20:00+08'')', pg_temp.so(5471), pg_temp.so(5474), pg_temp.g(175), pg_temp.u(3), pg_temp.d(1))), 'one_store_mixed_statement', 'writable CTE: an update and an insert in one command are refused together (no order-dependent miss)');
-- R1-B4: a session that sets the relabel setting itself does not get the merge exception (legacy Monday A / C pair; moving A's row to B is a new pair unless a real merge does it)
alter table public.guard_soundoffs disable trigger guard_soundoffs_one_store_ins_trg;
alter table public.guard_soundoffs disable trigger guard_soundoffs_one_store_upd_trg;
select pg_temp.ins(481, 73, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(482, 73, 4, 'start', '2026-11-02 09:00+08');
alter table public.guard_soundoffs enable trigger guard_soundoffs_one_store_ins_trg;
alter table public.guard_soundoffs enable trigger guard_soundoffs_one_store_upd_trg;
-- R3: two more legacy A / C Monday pairs and an owner-run SECURITY DEFINER function that updates a sound-off (stands for selfie_retention_mark and the like)
insert into public.employees (id, employee_type, full_name, guard_code) values (pg_temp.g(176), 'guard', 'OS Guard 176', 'OS-176'), (pg_temp.g(177), 'guard', 'OS Guard 177', 'OS-177'), (pg_temp.g(178), 'guard', 'OS Guard 178', 'OS-178'),
  (pg_temp.g(179), 'guard', 'OS Guard 179', 'OS-179'), (pg_temp.g(181), 'guard', 'OS Guard 181', 'OS-181'), (pg_temp.g(182), 'guard', 'OS Guard 182', 'OS-182');
alter table public.guard_soundoffs disable trigger guard_soundoffs_one_store_ins_trg;
alter table public.guard_soundoffs disable trigger guard_soundoffs_one_store_upd_trg;
select pg_temp.ins(483, 76, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(484, 76, 4, 'start', '2026-11-02 09:00+08');
select pg_temp.ins(485, 77, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(486, 77, 4, 'start', '2026-11-02 09:00+08');
select pg_temp.ins(487, 78, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(488, 78, 4, 'start', '2026-11-02 09:00+08');
select pg_temp.ins(493, 81, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(494, 81, 4, 'start', '2026-11-02 09:00+08');   -- R5-S1: legacy A / C pair of guard 81
select pg_temp.ins(495, 82, 1, 'start', '2026-11-02 08:00+08');   -- R5-S1: guard 82's lone row (cannot pair with anything)
alter table public.guard_soundoffs enable trigger guard_soundoffs_one_store_ins_trg;
alter table public.guard_soundoffs enable trigger guard_soundoffs_one_store_upd_trg;
select pg_temp.ins(489, 79, 1, 'start', '2026-11-02 08:00+08');
create function public.pgtap_owner_touch() returns int language sql security definer set search_path = public as $f$
  update public.guard_soundoffs set shift = shift where id = '27700000-0000-4000-8000-000000505486' returning 1 $f$;
create function public.pgtap_noop_trg() returns trigger language plpgsql as $f$ begin return null; end $f$;
-- the writer is a service-role SQL session (the realistic forger); the merge's own UPDATE runs under the owner of merge_detachment (it is SECURITY DEFINER)
set local role service_role;
select set_config('ew.one_store_relabel', pg_temp.d(1)::text || '>' || pg_temp.d(2)::text, true);
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set detachment_id = %L where id = %L ', pg_temp.d(2), pg_temp.so(5481))), 'EWS01', 'forged relabel: a session-set ew.one_store_relabel is not honoured outside merge_detachment');
-- R2-B1: statement text is the writer's own: a comment that names the merge frame (even one that imitates a whole call-stack line) must not earn the exception
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set detachment_id = %L where id = %L /* PL/pgSQL function merge_detachment(uuid,uuid) line 1 at SQL statement */', pg_temp.d(2), pg_temp.so(5481))), 'EWS01', 'forged relabel: statement text naming the merge frame is not honoured');
select is(pg_temp.sqlstate_of(format(E'update public.guard_soundoffs set detachment_id = %L where id = %L /*\nPL/pgSQL function merge_detachment(uuid,uuid) line 1 at SQL statement\n*/', pg_temp.d(2), pg_temp.so(5481))), 'EWS01', 'forged relabel: a multi-line comment imitating a call-stack line is not honoured');
-- R3-B1: the mark cannot be written from inside the statement (a WHERE expression runs after the statement's own BEFORE trigger)
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set detachment_id = %L where id = %L and set_config(''ew.one_store_merge'', %L, true) is not null', pg_temp.d(2), pg_temp.so(5483), pg_temp.d(1)::text || '>' || pg_temp.d(2)::text)), 'EWS01', 'forged relabel: setting ew.one_store_merge from a WHERE expression is not honoured');
-- R3-F1: with the relabel setting pre-set, a nested UPDATE by an owner-run definer function must not leave a mark for the OUTER service-role statement
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set detachment_id = %L where id = %L and public.pgtap_owner_touch() is not null', pg_temp.d(2), pg_temp.so(5485))), 'EWS01', 'forged relabel: an owner-run function updating a sound-off inside the statement does not arm the outer statement');
-- R4-B1: an empty search_path still searches the session's temp schema first for relation names: a writer's temp pg_proc / pg_roles must not be what the mark function reads
discard plans;  -- earlier statements cached the mark function's plans; a fresh writer session has none
create temp table pg_proc (oid oid, proowner oid);
create temp table pg_roles (oid oid, rolname name);
insert into pg_proc values ('public.merge_detachment(uuid,uuid)'::regprocedure::oid, 1);
insert into pg_roles values (1, current_user);
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set detachment_id = %L where id = %L', pg_temp.d(2), pg_temp.so(5487))), 'EWS01', 'forged relabel: temp tables named pg_proc / pg_roles do not make the writer the merge owner');
drop table pg_temp.pg_proc;
drop table pg_temp.pg_roles;
-- R5-F1: an empty search_path still searches the session's temp schema first for TYPE names: a writer's temp domain named date must not blind the pairs function
discard plans;
create domain pg_temp.date as text;
select is(pg_temp.sqlstate_of(format('insert into public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, ''DS'', ''start'', ''2026-11-02 12:00+08'')', pg_temp.g(179), pg_temp.u(3), pg_temp.d(2))), 'EWS01', 'temp domain named date: a clashing service-role insert is still refused');
drop domain pg_temp.date;
-- R4-F1: no session role may add a trigger that sorts between the merge mark and the check (service_role held TRIGGER by default)
select is(has_table_privilege('service_role', 'public.guard_soundoffs', 'TRIGGER'), false, 'service_role holds no TRIGGER privilege on guard_soundoffs');
select is(pg_temp.sqlstate_of('create trigger guard_soundoffs_one_store_m_trg after update on public.guard_soundoffs for each statement execute function public.pgtap_noop_trg()'), '42501', 'deny: service_role cannot create a trigger on guard_soundoffs');
select set_config('ew.one_store_relabel', '', true);
reset role;
-- R5-S1: a statement inside the merge shape (run by the owner, relabel set) that ALSO moves a lone row src -> NULL is not a merge: the mapping is dropped and the legacy A / C pair's move is a new pair
select set_config('ew.one_store_relabel', pg_temp.d(1)::text || '>' || pg_temp.d(2)::text, true);
select is(pg_temp.sqlstate_of(format('update public.guard_soundoffs set detachment_id = case when id = %L then %L::uuid else null end where id in (%L, %L)', pg_temp.so(5493), pg_temp.d(2), pg_temp.so(5493), pg_temp.so(5495))), 'EWS01', 'merge shape: a src -> NULL row in the same statement drops the relabel (NULL-safe shape check)');
select set_config('ew.one_store_relabel', '', true);
-- T14 (F3 / F4): merge relabels store M1 as M2; a legacy M1-C pair is the same pair afterwards
-- R2-F1: the merge's own relabel keeps each moved sound-off's store (dst has no store of its own yet at that moment; the store moves later in the same function)
insert into public.stores (id, name, area, detachment_id, status) values ('27700000-0000-4000-8000-0000000a0008', 'pgTAP LW merge store', 'NCR', pg_temp.d(5), 'active');
update public.guard_soundoffs set store_id = '27700000-0000-4000-8000-0000000a0008' where id = pg_temp.so(5411);
-- R3-B3: reports linked to a moved sound-off ride the merge: the extension is relabelled BEFORE its sound-off and the undertime report AFTER it, and neither is refused by the report-post check
insert into public.duty_extensions (id, guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours) values ('27700000-0000-4000-8000-0000000e0b11', pg_temp.g(169), pg_temp.u(3), pg_temp.d(5), pg_temp.so(5411), '2026-11-02', 8, 10, 2);
insert into public.undertime_reports (id, guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, shortage_hours) values ('27700000-0000-4000-8000-0000000f0b11', pg_temp.g(169), pg_temp.u(3), pg_temp.d(5), pg_temp.so(5411), '2026-11-02', 8, 6, 2);
select is(pg_temp.sqlstate_of(format('select public.merge_detachment(%L, %L)', pg_temp.d(5), pg_temp.d(6))), 'no error', 'merge: a guard with a legacy src-C pair merges without a one-store refusal');
select ok((select detachment_id = pg_temp.d(6) and soundoff_id = pg_temp.so(5411) and store_id = '27700000-0000-4000-8000-0000000a0008' from public.duty_extensions where id = '27700000-0000-4000-8000-0000000e0b11'), 'merge (R3-B3): a linked extension follows its sound-off to the destination post, keeping link and store');
select ok((select detachment_id = pg_temp.d(6) and soundoff_id = pg_temp.so(5411) and store_id = '27700000-0000-4000-8000-0000000a0008' from public.undertime_reports where id = '27700000-0000-4000-8000-0000000f0b11'), 'merge (R3-B3): a linked undertime report follows its sound-off to the destination post, keeping link and store');
select is((select store_id from public.guard_soundoffs where id = pg_temp.so(5411)), '27700000-0000-4000-8000-0000000a0008'::uuid, 'merge (R2-F1): a moved sound-off keeps its store (it was nulled / switched when the stamp trigger ran on the relabel)');
select is((select detachment_id from public.guard_soundoffs where id = pg_temp.so(5411)), pg_temp.d(6), 'merge (R2-F1): the sound-off moved to the destination post');
select is((select count(*)::int from public.guard_soundoff_one_store_pairs((select jsonb_agg(jsonb_build_object('id', id, 'type', type, 'submitted_at', submitted_at, 'detachment_id', detachment_id)) from public.guard_soundoffs where guard_id = pg_temp.g(169)))) , 1, 'merge: the legacy pair is still exactly one pair afterwards');
-- T24 (#2497): the duplicates retag's real RPC call across Manila midnight answers EWS01 from the trigger, never conflict
select pg_temp.ins(441, 70, 1, 'start', '2026-11-02 08:00+08'); select pg_temp.ins(442, 70, 1, 'start', '2026-11-02 20:00+08'); select pg_temp.ins(443, 70, 1, 'end', '2026-11-03 05:00+08'); select pg_temp.ins(444, 70, 2, 'day_off', '2026-11-03 09:00+08');
select is(pg_temp.sqlstate_of(format('select pg_temp.edit(%L, %L, ''super-admin'', ''{"type":"end","hours_rendered":12,"edit_reason_code":"duplicate_or_system_error"}'')', pg_temp.u(8), pg_temp.so(5442))), 'EWS01', '#2497: retagging the later Monday Start as End answers EWS01 from the trigger on the first attempt');
select is((select type from public.guard_soundoffs where id = pg_temp.so(5442)), 'start', '#2497: the refused retag left the row a Start');

-- #2695 / R1-B3 (20270111100400): the service-role edit RPC rechecks, on the employee row it locks by id (FOR SHARE), that an out-of-range hours patch does not land on an End of the ACTOR's own employee
-- record (an account link can commit between the app's check and this write). u(2) is the sa of g(10) (user_id); g(12) is a colleague.
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(950), pg_temp.g(10), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', '2026-07-10 08:00+08'),
  (pg_temp.so(951), pg_temp.g(12), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', '2026-07-10 08:00+08');
select is(pg_temp.sqlstate_of(format('select pg_temp.edit(%L, %L, ''own-site'', ''{"hours_rendered":30}'')', pg_temp.u(2), pg_temp.so(950))), '23514',
  'deny: an edit of 30 h on a row of the ACTOR''S OWN employee record is refused inside the RPC (a link committed after the app check cannot slip it through)');
select is(pg_temp.edit(pg_temp.u(2), pg_temp.so(951), 'own-site', '{"hours_rendered":30}'), 'ok',
  'allow: the same actor correcting a COLLEAGUE''S row at 30 h keeps the 0-48 range');
select is(pg_temp.edit(pg_temp.u(2), pg_temp.so(950), 'own-site', '{"hours_rendered":24}'), 'ok',
  'allow: 24 h on the actor''s own record is inside the filing range');

-- ---- #3210 R2-B3 (20270123100100): a guard's OWN Start is refused by the database while their earlier own Start has no later End --------------
-- Fixture: u(9) is a plain active guard who owns employee g(400) (caller_owns_employee); everything at d(2) (no batch, so no period backstop). The concurrency is proved by
-- scripts/sql-arms/20270123100100-dtr-resolve-period-open-start-db.mjs; these are the allow / deny arms under real roles.
insert into auth.users (id, email, aud, role) values (pg_temp.u(9), 'pgtap-lw-9@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['guard'], status = 'active' where id = pg_temp.u(9);
insert into public.employees (id, employee_type, full_name, guard_code, user_id) values (pg_temp.g(400), 'guard', 'LW Own Guard 400', 'LW-400', pg_temp.u(9));
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(9101), pg_temp.g(400), pg_temp.u(9), pg_temp.d(2), 'DS', 'start', now() - interval '26 hours'); -- #3554: the first stint is on an earlier work date, so the guard's second Start is not a same-day replacement
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(9), 'role', 'authenticated')::text, true);
-- FAILS IF a guard's own second Start lands while their first Start has no End (two live Starts: the DTR pairs the wrong one)
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '30 seconds') $q$, pg_temp.so(9102), pg_temp.g(400), pg_temp.u(9), pg_temp.d(2)),
  'EWS02', 'open_start_exists', 'deny: the guard''s own Start while their earlier own Start has no later End is refused EWS02 open_start_exists');
reset role;
select set_config('request.jwt.claims', '', true);
-- FAILS IF the refused Start left a row behind (the refusal is a half write)
select is((select count(*)::int from public.guard_soundoffs where guard_id = pg_temp.g(400) and type = 'start'), 1, 'deny: the refused Start wrote nothing (still the one open Start)');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (pg_temp.so(9103), pg_temp.g(400), pg_temp.u(9), pg_temp.d(2), 'DS', 'end', now() - interval '25 hours', 9);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(9), 'role', 'authenticated')::text, true);
-- FAILS IF the trigger refuses a guard's new Start after their Start + End pair is closed (a guard could never start a second shift)
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, client_submission_id) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '20 seconds', %L) $q$, pg_temp.so(9104), pg_temp.g(400), pg_temp.u(9), pg_temp.d(2), '27700000-0000-4000-8000-0000000c9104'),
  'allow: the guard''s own Start after their Start + End pair lands');
-- the guard now has an open Start again (9104): the next three arms are the exempt writers
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
-- FAILS IF staff cannot file a Start on behalf of a guard whose Start is open (the open-Start rule judges only the guard's own filing)
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf) values (%L, %L, %L, %L, 'DS', 'start', '2026-08-05 08:00+08', true) $q$, pg_temp.so(9105), pg_temp.g(400), pg_temp.u(2), pg_temp.d(2)),
  'allow: a staff-filed (on behalf) Start for the guard lands over an open Start');
reset role;
set local role service_role;
select set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
-- FAILS IF a service-role write (repair, import, bulk action) over an open Start is refused by the guard's own-filing rule
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', '2026-08-06 08:00+08') $q$, pg_temp.so(9106), pg_temp.g(400), pg_temp.u(9), pg_temp.d(2)),
  'allow: a service-role Start over an open Start lands');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(9), 'role', 'authenticated')::text, true);
-- FAILS IF a replay of an already-stored submission answers EWS02 instead of the unique-index 23505 (the app maps 23505 to "already saved"; EWS02 would show a false open-session error)
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, client_submission_id) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '10 seconds', %L) $q$, pg_temp.so(9107), pg_temp.g(400), pg_temp.u(9), pg_temp.d(2), '27700000-0000-4000-8000-0000000c9104'),
  '23505', null::text, 'allow: a replay with the same client_submission_id answers 23505 (the idempotent path), not EWS02');
reset role;
select set_config('request.jwt.claims', '', true);
-- u(10) owns g(401); the only open Start is one staff (u(2)) filed on the guard's behalf, which the guard's own session cannot see (RLS: a plain guard reads only the rows they filed).
insert into auth.users (id, email, aud, role) values (pg_temp.u(10), 'pgtap-lw-10@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['guard'], status = 'active' where id = pg_temp.u(10);
insert into public.employees (id, employee_type, full_name, guard_code, user_id) values (pg_temp.g(401), 'guard', 'LW Own Guard 401', 'LW-401', pg_temp.u(10));
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf) values (pg_temp.so(9108), pg_temp.g(401), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', '2026-08-10 08:00+08', true);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(10), 'role', 'authenticated')::text, true);
-- FAILS IF an open Start staff filed on the guard's behalf (invisible to the guard's app) makes the database refuse the guard's own Start: the app finds no open Start to explain it and answers busy on every resend
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '15 seconds') $q$, pg_temp.so(9109), pg_temp.g(401), pg_temp.u(10), pg_temp.d(2)),
  'allow: the guard''s own Start lands when the only open Start was filed on their behalf by staff (the app''s readOpenStart cannot see it either)');
reset role;
select set_config('request.jwt.claims', '', true);
-- #3210 R3-B3 / R3-F1: u(11) is an active sa who owns g(402) and has an open own Start; u(12) is a plain guard who owns g(403), whose own Start was closed by an End that staff (u(2)) filed on their behalf.
insert into auth.users (id, email, aud, role) values (pg_temp.u(11), 'pgtap-lw-11@pgtap.invalid', 'authenticated', 'authenticated'), (pg_temp.u(12), 'pgtap-lw-12@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'], status = 'active' where id = pg_temp.u(11);
update public.profiles set roles = array['guard'], status = 'active' where id = pg_temp.u(12);
insert into public.employees (id, employee_type, full_name, guard_code, user_id) values (pg_temp.g(402), 'guard', 'LW Own SA 402', 'LW-402', pg_temp.u(11)), (pg_temp.g(403), 'guard', 'LW Own Guard 403', 'LW-403', pg_temp.u(12));
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(9110), pg_temp.g(402), pg_temp.u(11), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes'), (pg_temp.so(9111), pg_temp.g(403), pg_temp.u(12), pg_temp.d(2), 'DS', 'start', now() - interval '27 hours'); -- #3554: the first stint is on an earlier work date, so the guard's second Start is not a same-day replacement
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered, filed_on_behalf) values (pg_temp.so(9112), pg_temp.g(403), pg_temp.u(2), pg_temp.d(2), 'DS', 'end', now() - interval '26 hours', 9, true);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(11), 'role', 'authenticated')::text, true);
-- FAILS IF an SA backfilling their OWN forgotten Start (the staff backfill writer sends an edit_reason_code) while a live Start of theirs is open is refused with the raw open_start_exists
-- #3224 D2 (was allow R3-F1): a non-admin SA no longer backfills their OWN Start at all (in-window time, so the marker rule answers apart from the time rule)
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, edit_reason_code) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '25 seconds', 'no_soundoff_submitted') $q$, pg_temp.so(9113), pg_temp.g(402), pg_temp.u(11), pg_temp.d(2)),
  '42501', 'soundoff_self_backfill_refused', 'deny (S6, was allow R3-F1): an SA''s own backfilled Start (edit_reason_code set) is refused: own filings are never backfills');
-- FAILS IF the exemption covers the SA's own LIVE Start too (no marker): the one-open-Start rule would be off for every staff-owned guard row
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '24 seconds') $q$, pg_temp.so(9114), pg_temp.g(402), pg_temp.u(11), pg_temp.d(2)),
  'EWS02', 'open_start_exists', 'deny (R3-F1): the same SA''s own live Start (no edit_reason_code) over an open Start is still refused EWS02');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(9), 'role', 'authenticated')::text, true);
-- FAILS IF a plain guard can skip the rule by sending an edit_reason_code of their own
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, edit_reason_code) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '23 seconds', 'no_soundoff_submitted') $q$, pg_temp.so(9115), pg_temp.g(400), pg_temp.u(9), pg_temp.d(2)),
  '42501', 'soundoff_self_backfill_refused', 'deny (S6, was R3-F1): a plain guard sending an edit_reason_code is refused (it cannot skip the open-Start rule by the marker)');
-- the same guard WITHOUT the marker still reaches the open-Start rule (the marker is not what protects it)
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '22 seconds') $q$, pg_temp.so(9130), pg_temp.g(400), pg_temp.u(9), pg_temp.d(2)),
  'EWS02', 'open_start_exists', 'deny (R3-F1): the same guard''s unmarked in-window own Start over its open Start is still refused EWS02');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(12), 'role', 'authenticated')::text, true);
-- FAILS IF an End staff filed on the guard's behalf (visible to the app's readOpenStart) does not close the guard's own Start for the database: the guard is stranded, the app answers busy on every resend
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '21 seconds') $q$, pg_temp.so(9116), pg_temp.g(403), pg_temp.u(12), pg_temp.d(2)),
  'allow (R3-B3): the guard''s own Start lands when their Start was closed by an End staff filed on their behalf');
reset role;
select set_config('request.jwt.claims', '', true);
-- #3210 R4-B3 / R4-F1. u(13) and u(14) are plain guards owning g(404) / g(405): each has an own Start at 08-15 08:00 and a staff End (u(2), on their behalf).
-- g(404)'s End is stamped 3 hours in the FUTURE (a staff backfill stamps the work date's noon, so it can lie after now); g(405)'s is at 08-15 noon (past).
-- u(15) is an active admin owning g(406) with an open own Start; u(6) is an INACTIVE admin owning g(407) with an open own Start.
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-lw-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(13, 15) n;
update public.profiles set roles = array['guard'], status = 'active' where id in (pg_temp.u(13), pg_temp.u(14));
update public.profiles set roles = array['admin'], status = 'active' where id = pg_temp.u(15);
insert into public.employees (id, employee_type, full_name, guard_code, user_id) values
  (pg_temp.g(404), 'guard', 'LW Own Guard 404', 'LW-404', pg_temp.u(13)), (pg_temp.g(405), 'guard', 'LW Own Guard 405', 'LW-405', pg_temp.u(14)),
  (pg_temp.g(406), 'guard', 'LW Own Admin 406', 'LW-406', pg_temp.u(15)), (pg_temp.g(407), 'guard', 'LW Own Admin 407', 'LW-407', pg_temp.u(6));
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(9120), pg_temp.g(404), pg_temp.u(13), pg_temp.d(2), 'DS', 'start', now() - interval '180 minutes'),
  (pg_temp.so(9121), pg_temp.g(405), pg_temp.u(14), pg_temp.d(2), 'DS', 'start', now() - interval '28 hours'),
  (pg_temp.so(9124), pg_temp.g(406), pg_temp.u(15), pg_temp.d(2), 'DS', 'start', now() - interval '180 minutes'),
  (pg_temp.so(9125), pg_temp.g(407), pg_temp.u(6), pg_temp.d(2), 'DS', 'start', now() - interval '180 minutes');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered, filed_on_behalf) values
  (pg_temp.so(9122), pg_temp.g(404), pg_temp.u(2), pg_temp.d(2), 'DS', 'end', now() + interval '3 hours', 9, true),
  (pg_temp.so(9123), pg_temp.g(405), pg_temp.u(2), pg_temp.d(2), 'DS', 'end', now() - interval '27 hours', 9, true); -- #3554: the first stint is on an earlier work date, so the guard's second Start is not a same-day replacement
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(13), 'role', 'authenticated')::text, true);
-- FAILS IF a future-dated staff End (the backfill stamps the work date's noon) closes the open Start for the database: two same-site Starts both land with no End between them
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now()) $q$, pg_temp.so(9126), pg_temp.g(404), pg_temp.u(13), pg_temp.d(2)),
  'EWS02', 'open_start_exists', 'deny (R4-B3): a staff End dated in the future does not close the open Start');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(14), 'role', 'authenticated')::text, true);
-- FAILS IF an End already in effect stops closing the open Start (the bound is too tight: a guard is stranded after a staff-filed End)
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '19 seconds') $q$, pg_temp.so(9127), pg_temp.g(405), pg_temp.u(14), pg_temp.d(2)),
  'allow (R4-B3): a staff End already in effect still closes the open Start');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(15), 'role', 'authenticated')::text, true);
-- FAILS IF an admin-tier caller who owns an employee row and backfills an earlier own Start over their open Start is refused with the raw open_start_exists (the backfill writer is open to admins)
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, edit_reason_code) values (%L, %L, %L, %L, 'DS', 'start', '2026-08-01 12:00+08', 'no_soundoff_submitted') $q$, pg_temp.so(9128), pg_temp.g(406), pg_temp.u(15), pg_temp.d(2)),
  '42501', 'soundoff_self_backfill_refused', 'deny (#170, was allow R4-F1): an active admin''s own backfilled Start (edit_reason_code set) is refused: nobody back-fills their own record');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(6), 'role', 'authenticated')::text, true);
-- FAILS IF the admin-tier exemption ignores the profile being active: a deactivated admin could skip the one-open-Start rule with a marker
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, edit_reason_code) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '18 seconds', 'no_soundoff_submitted') $q$, pg_temp.so(9129), pg_temp.g(407), pg_temp.u(6), pg_temp.d(2)),
  '42501', 'soundoff_self_backfill_refused', 'deny (S6, was R4-F1): an inactive admin (not admin tier) sending an edit_reason_code is refused');
reset role;
select set_config('request.jwt.claims', '', true);
-- #3240 / #3241 / #3252 (20270125090000_own_open_start_any_login.sql): one open shift per guard across every linked login; an own End lands only on a live open Start; an End dated after the
-- incoming Start does not close the earlier Start for it. u(16) is the primary login and u(17) a LINKED login (employees.linked_user_ids) of g(410); u(18) owns another guard, g(411).
create function pg_temp.q(p_sql text) returns text language plpgsql as $$ declare r text; begin execute p_sql into r; return r; exception when others then return 'ERR ' || sqlstate; end $$;
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-lw-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(16, 27) n;
update public.profiles set roles = array['guard'], status = 'active' where id in (select pg_temp.u(n) from generate_series(16, 27) n);
insert into public.employees (id, employee_type, full_name, guard_code, user_id, linked_user_ids) values (pg_temp.g(410), 'guard', 'LW Linked Guard 410', 'LW-410', pg_temp.u(16), array[pg_temp.u(17)]);
insert into public.employees (id, employee_type, full_name, guard_code, user_id) values (pg_temp.g(411), 'guard', 'LW Own Guard 411', 'LW-411', pg_temp.u(18));
insert into public.employees (id, employee_type, full_name, guard_code, user_id) select pg_temp.g(n), 'guard', 'LW Own Guard ' || n, 'LW-' || n, pg_temp.u(n - 393) from generate_series(412, 420) n;
insert into public.employees (id, employee_type, full_name, guard_code) values (pg_temp.g(421), 'guard', 'LW Unowned Guard 421', 'LW-421');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(9201), pg_temp.g(410), pg_temp.u(16), pg_temp.d(2), 'DS', 'start', now() - interval '26 hours'); -- #3554: the first stint is on an earlier work date, so the guard's second Start is not a same-day replacement
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(17), 'role', 'authenticated')::text, true);
-- FAILS IF a linked login can open a second Start while the primary login's Start is open (two live Starts for one guard: the DTR pairs the wrong one; the app is blind to the other login's shift)
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '30 seconds') $q$, pg_temp.so(9202), pg_temp.g(410), pg_temp.u(17), pg_temp.d(2)),
  'EWS02', 'open_start_exists', 'deny (#3240): a linked login''s own Start while the primary login''s own Start is open is refused EWS02 open_start_exists');
-- my_open_start: both logins of the guard see the open Start; another guard's login sees nothing
-- FAILS IF the linked login cannot see the open Start the primary login filed (the app would show a free guard and file a second Start / the End check could not name its Start)
select is(pg_temp.q(format($q$ select id::text from public.my_open_start(%L) $q$, pg_temp.g(410))), pg_temp.so(9201)::text, 'allow (#3240): my_open_start gives the linked login the Start the primary login filed');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(16), 'role', 'authenticated')::text, true);
select is(pg_temp.q(format($q$ select id::text from public.my_open_start(%L) $q$, pg_temp.g(410))), pg_temp.so(9201)::text, 'allow (#3240): my_open_start gives the primary login its own open Start');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(18), 'role', 'authenticated')::text, true);
-- FAILS IF my_open_start leaks another guard's open shift (the definer function reads past RLS: the ownership gate is the only guard)
select is(pg_temp.q(format($q$ select id::text from public.my_open_start(%L) $q$, pg_temp.g(410))), null, 'deny (#3240): another guard''s login gets no row from my_open_start (no other guard''s shift leaks)');
select is(pg_temp.q(format($q$ select count(*)::text from public.my_open_start(%L) $q$, pg_temp.g(411))), '0', 'allow (#3240): a guard with no Start gets no row (not an error)');
reset role;
select set_config('request.jwt.claims', '', true);
-- FAILS IF a deactivated login keeps reading a guard's open shift through my_open_start
update public.profiles set status = 'inactive' where id = pg_temp.u(17);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(17), 'role', 'authenticated')::text, true);
select is(pg_temp.q(format($q$ select id::text from public.my_open_start(%L) $q$, pg_temp.g(410))), null, 'deny (#3240): a deactivated linked login gets no row from my_open_start');
reset role;
select set_config('request.jwt.claims', '', true);
update public.profiles set status = 'active' where id = pg_temp.u(17);
-- FAILS IF my_open_start or its helper are callable by the wrong role: anon / PUBLIC reading shifts, or any session role running the helper (it takes a guard id and a time, with no ownership gate)
select is(pg_temp.q($q$ select has_function_privilege('anon', 'public.my_open_start(uuid)', 'EXECUTE')::text $q$), 'false', 'deny (#3240): anon has no EXECUTE on my_open_start');
select is(pg_temp.q($q$ select has_function_privilege('authenticated', 'public.my_open_start(uuid)', 'EXECUTE')::text $q$), 'true', 'allow (#3240): authenticated has EXECUTE on my_open_start');
select is(pg_temp.q($q$ select (has_function_privilege('authenticated', 'public.guard_soundoffs__own_open_start(uuid, timestamptz)', 'EXECUTE') or has_function_privilege('anon', 'public.guard_soundoffs__own_open_start(uuid, timestamptz)', 'EXECUTE'))::text $q$), 'false', 'deny (#3240): the helper guard_soundoffs__own_open_start is not executable by authenticated or anon');
-- the primary login's Start now has an End (so(9203)): the linked login may start its own shift
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (pg_temp.so(9203), pg_temp.g(410), pg_temp.u(16), pg_temp.d(2), 'DS', 'end', now() - interval '25 seconds', 9);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(17), 'role', 'authenticated')::text, true);
-- FAILS IF a linked login's own Start is refused after the primary login's Start has a live End (a guard with two logins could never start a second shift)
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '10 seconds') $q$, pg_temp.so(9204), pg_temp.g(410), pg_temp.u(17), pg_temp.d(2)),
  'allow (#3240): the linked login''s own Start lands after the primary login''s Start has a live End');
-- FAILS IF the End branch refuses a linked login's own End over that login's own open Start (the new End rule must not lock a guard's second login out of closing a shift)
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (%L, %L, %L, %L, 'DS', 'end', now() - interval '5 seconds', 9) $q$, pg_temp.so(9205), pg_temp.g(410), pg_temp.u(17), pg_temp.d(2)),
  'allow (#3241): the linked login''s own End lands over its own open Start');
reset role;
select set_config('request.jwt.claims', '', true);

-- #3241: an own End lands only on a live open Start. u(19) owns g(412): its only Start is trashed by staff between the app's read and the End insert.
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(9210), pg_temp.g(412), pg_temp.u(19), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes');
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(9210), 'admin', '[]'::jsonb, '{}'), 'ok', 'fixture (#3241): staff trash the guard''s only Start (the same RPC, the same guard lock the End insert waits on)');
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(19), 'role', 'authenticated')::text, true);
select set_config('request.headers', json_build_object('x-ew-expected-start', pg_temp.so(9210))::text, true);
-- FAILS IF an own End lands on a Start staff trashed after the app read it (the extension / undertime report anchors to a trashed Start)
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (%L, %L, %L, %L, 'DS', 'end', now() - interval '27 seconds', 9) $q$, pg_temp.so(9211), pg_temp.g(412), pg_temp.u(19), pg_temp.d(2)),
  'EWS03', 'no_open_start', 'deny (#3241): an own End carrying the trashed Start''s id is refused EWS03 no_open_start');
select set_config('request.headers', '', true);
-- FAILS IF a direct API caller (no header) can file an own End with no live Start at all
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (%L, %L, %L, %L, 'DS', 'end', now() - interval '26 seconds', 9) $q$, pg_temp.so(9212), pg_temp.g(412), pg_temp.u(19), pg_temp.d(2)),
  'EWS03', 'no_open_start', 'deny (#3241): an own End with no header and no open own Start is refused EWS03 no_open_start');
reset role;
select set_config('request.jwt.claims', '', true);
-- u(20) owns g(413) with an open Start so(9220): the End names a different Start (the shift changed under the app)
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(9220), pg_temp.g(413), pg_temp.u(20), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes');
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(20), 'role', 'authenticated')::text, true);
select set_config('request.headers', json_build_object('x-ew-expected-start', pg_temp.so(9210))::text, true);
-- FAILS IF an End that was judged against another Start (the header names a Start that is not the open one) lands on the open one: the report anchors to the wrong shift
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (%L, %L, %L, %L, 'DS', 'end', now() - interval '25 seconds', 9) $q$, pg_temp.so(9221), pg_temp.g(413), pg_temp.u(20), pg_temp.d(2)),
  'EWS03', 'open_start_changed', 'deny (#3241): an own End whose header names a different Start than the open one is refused EWS03 open_start_changed');
select set_config('request.headers', json_build_object('x-ew-expected-start', 'not-a-uuid')::text, true);
-- FAILS IF a malformed header value raises a raw cast error (22P02) or lets the End land
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (%L, %L, %L, %L, 'DS', 'end', now() - interval '24 seconds', 9) $q$, pg_temp.so(9222), pg_temp.g(413), pg_temp.u(20), pg_temp.d(2)),
  'EWS03', 'open_start_changed', 'deny (#3241): a header that is not a uuid counts as a mismatch (EWS03 open_start_changed), never a cast error');
select set_config('request.headers', '', true);
reset role;
select set_config('request.jwt.claims', '', true);
select is((select count(*)::int from public.guard_soundoffs where guard_id in (pg_temp.g(412), pg_temp.g(413)) and type = 'end'), 0, 'deny (#3241): none of the refused Ends left a row behind');
-- allow: an own End with the matching header lands (u(21) / g(414)); its replay answers 23505, never EWS03
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(9230), pg_temp.g(414), pg_temp.u(21), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes');
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(21), 'role', 'authenticated')::text, true);
select set_config('request.headers', json_build_object('x-ew-expected-start', pg_temp.so(9230))::text, true);
-- FAILS IF the End branch refuses an End that names the live open Start (no guard could ever close a shift)
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered, client_submission_id) values (%L, %L, %L, %L, 'DS', 'end', now() - interval '23 seconds', 9, %L) $q$, pg_temp.so(9231), pg_temp.g(414), pg_temp.u(21), pg_temp.d(2), '27700000-0000-4000-8000-0000000c9231'),
  'allow (#3241): an own End carrying the open Start''s id lands');
-- FAILS IF a replay of a stored End (its Start is now closed) answers EWS03 instead of the unique-index 23505 (the app maps 23505 to "already saved"; EWS03 would show a false "no open Start")
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered, client_submission_id) values (%L, %L, %L, %L, 'DS', 'end', now() - interval '22 seconds', 9, %L) $q$, pg_temp.so(9232), pg_temp.g(414), pg_temp.u(21), pg_temp.d(2), '27700000-0000-4000-8000-0000000c9231'),
  '23505', null::text, 'allow (#3241): a replay of the stored End (same client_submission_id) answers 23505, not EWS03');
select set_config('request.headers', '', true);
reset role;
select set_config('request.jwt.claims', '', true);
-- allow: an own End with no header over an open own Start (a direct caller / an older app version)
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(9240), pg_temp.g(415), pg_temp.u(22), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes');
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(22), 'role', 'authenticated')::text, true);
-- FAILS IF an End with no header is refused over an open Start (an app version that does not send the header yet could never close a shift)
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (%L, %L, %L, %L, 'DS', 'end', now() - interval '21 seconds', 9) $q$, pg_temp.so(9241), pg_temp.g(415), pg_temp.u(22), pg_temp.d(2)),
  'allow (#3241): an own End with no header lands over the open own Start');
reset role;
select set_config('request.jwt.claims', '', true);
-- allow: a staff End on a guard's behalf is not judged by the End branch (g(421) has no Start at all); u(2) is the sa of d(2)
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
-- FAILS IF the End branch judges a staff filing on behalf (staff correcting a guard's day with no live Start would be refused)
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered, filed_on_behalf) values (%L, %L, %L, %L, 'DS', 'end', now() - interval '5 minutes', 9, true) $q$, pg_temp.so(9250), pg_temp.g(421), pg_temp.u(2), pg_temp.d(2)),
  'allow (#3241): a staff End filed on a guard''s behalf lands with no open Start (not judged)');
reset role;
select set_config('request.jwt.claims', '', true);

-- File End for ONE Start (20270412100100): a staff End that names its Start (x-ew-expected-start) is judged under the guard lock. g(480..484) are unowned guards; u(2) is the sa of d(2).
insert into public.employees (id, employee_type, full_name, guard_code) select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n from generate_series(480, 484) n;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(9800), pg_temp.g(480), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes'),
  (pg_temp.so(9810), pg_temp.g(481), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes'),
  (pg_temp.so(9820), pg_temp.g(482), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes'),
  (pg_temp.so(9830), pg_temp.g(483), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes'),
  (pg_temp.so(9831), pg_temp.g(483), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', now() - interval '60 minutes'),
  (pg_temp.so(9840), pg_temp.g(484), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes');
update public.guard_soundoffs set detachment_id = null where id = pg_temp.so(9840);
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(9810), 'admin', '[]'::jsonb, '{}'), 'ok', 'fixture (File End): the named Start of g(481) is moved to Trash');
create function pg_temp.file_end(p_so int, p_guard int, p_start int, p_ago interval) returns void language plpgsql as $$
begin
  perform set_config('request.headers', case when p_start is null then '' else json_build_object('x-ew-expected-start', upper(pg_temp.so(p_start)::text))::text end, true);
  insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered, filed_on_behalf)
  values (pg_temp.so(p_so), pg_temp.g(p_guard), pg_temp.u(2), pg_temp.d(2), 'DS', 'end', now() - p_ago, 1, true);
end $$;
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
-- FAILS IF a File End that names the guard's one open Start is refused (no SA could close a forgotten shift)
select lives_ok($q$ select pg_temp.file_end(9801, 480, 9800, interval '6 minutes') $q$, 'allow (File End): a staff End naming the open Start lands');
-- FAILS IF two SAs filing the same Start at once both land: the second is judged after the first, under the guard lock
select throws_ok($q$ select pg_temp.file_end(9802, 480, 9800, interval '5 minutes') $q$, 'EWS03', 'open_start_changed', 'deny (File End): a second End for the same Start is refused');
-- FAILS IF a Start moved to Trash after the app read it still takes an End
select throws_ok($q$ select pg_temp.file_end(9811, 481, 9810, interval '5 minutes') $q$, 'EWS03', 'open_start_changed', 'deny (File End): a Start in the Trash is refused');
-- FAILS IF the named Start is not tied to the End's own guard
select throws_ok($q$ select pg_temp.file_end(9821, 482, 9830, interval '5 minutes') $q$, 'EWS03', 'open_start_changed', 'deny (File End): another guard''s Start is refused');
-- FAILS IF an End named for an earlier Start lands although the guard started again (the DTR would pair it with the later one)
select throws_ok($q$ select pg_temp.file_end(9832, 483, 9830, interval '5 minutes') $q$, 'EWS03', 'open_start_changed', 'deny (File End): a Start with a later Start after it is refused');
-- FAILS IF an End stamped before the Start it names lands (it would not close it)
select throws_ok($q$ select pg_temp.file_end(9833, 483, 9831, interval '90 minutes') $q$, 'EWS03', 'open_start_changed', 'deny (File End): an End stamped before the named Start is refused');
-- FAILS IF a Start whose store was cleared after the app read it still takes an End at the old store
select throws_ok($q$ select pg_temp.file_end(9841, 484, 9840, interval '5 minutes') $q$, 'EWS03', 'open_start_changed', 'deny (File End): a Start no longer at the End''s store is refused');
-- FAILS IF a staff End with no header (the date-stamped backfill, and the app before this change) is judged at all
select lives_ok($q$ select pg_temp.file_end(9834, 483, null, interval '5 minutes') $q$, 'allow (File End): a staff End without the header lands as before');
select set_config('request.headers', '', true);
reset role;
select set_config('request.jwt.claims', '', true);
select is((select count(*)::int from public.guard_soundoffs where guard_id in (pg_temp.g(480), pg_temp.g(481), pg_temp.g(482), pg_temp.g(483), pg_temp.g(484)) and type = 'end'), 2, 'deny (File End): no refused End left a row behind');

-- #3252: an End dated AFTER the incoming Start (but <= now()) must not close the earlier Start for it. u(26) owns g(419): Start at -120 min, a staff End at -20 s; u(27) owns g(420): a staff End at -50 s.
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(9260), pg_temp.g(419), pg_temp.u(26), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes'),
  (pg_temp.so(9270), pg_temp.g(420), pg_temp.u(27), pg_temp.d(2), 'DS', 'start', now() - interval '26 hours'); -- #3554: the first stint is on an earlier work date, so the guard's second Start is not a same-day replacement
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered, filed_on_behalf) values
  (pg_temp.so(9261), pg_temp.g(419), pg_temp.u(2), pg_temp.d(2), 'DS', 'end', now() - interval '20 seconds', 9, true),
  (pg_temp.so(9271), pg_temp.g(420), pg_temp.u(2), pg_temp.d(2), 'DS', 'end', now() - interval '50 seconds', 9, true);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(26), 'role', 'authenticated')::text, true);
-- FAILS IF an End dated after the incoming Start's own time closes the earlier Start for it (a Start filed at 08:00 lands over a Start whose only End is dated 08:01: two shifts, one End)
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '40 seconds') $q$, pg_temp.so(9262), pg_temp.g(419), pg_temp.u(26), pg_temp.d(2)),
  'EWS02', 'open_start_exists', 'deny (#3252): a Start whose time precedes a staff End (that is <= now()) does not count that End as closing the earlier Start');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(27), 'role', 'authenticated')::text, true);
-- FAILS IF the bound is too tight: an End dated before the incoming Start no longer closes the earlier Start
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '40 seconds') $q$, pg_temp.so(9272), pg_temp.g(420), pg_temp.u(27), pg_temp.d(2)),
  'allow (#3252): a Start filed after the staff End closes the earlier Start still lands');
reset role;
select set_config('request.jwt.claims', '', true);
-- Review round 1 (R1-B1 / B2 / B4 / B6) of 20270125090000: u(28) owns g(422); u(29) owns g(423) with u(30) LINKED; u(31) owns g(424); u(32) owns g(425); u(33) owns g(426); u(34) owns g(427) with u(35) linked (R2-B1).
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-lw-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(28, 35) n;
update public.profiles set roles = array['guard'], status = 'active' where id in (select pg_temp.u(n) from generate_series(28, 35) n);
insert into public.employees (id, employee_type, full_name, guard_code, user_id) values
  (pg_temp.g(422), 'guard', 'LW Own Guard 422', 'LW-422', pg_temp.u(28)), (pg_temp.g(424), 'guard', 'LW Own Guard 424', 'LW-424', pg_temp.u(31)),
  (pg_temp.g(425), 'guard', 'LW Own Guard 425', 'LW-425', pg_temp.u(32)), (pg_temp.g(426), 'guard', 'LW Own Guard 426', 'LW-426', pg_temp.u(33));
insert into public.employees (id, employee_type, full_name, guard_code, user_id, linked_user_ids) values (pg_temp.g(423), 'guard', 'LW Linked Guard 423', 'LW-423', pg_temp.u(29), array[pg_temp.u(30)]);
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(9300), pg_temp.g(422), pg_temp.u(28), pg_temp.d(2), 'DS', 'start', now() - interval '10 seconds'),
  (pg_temp.so(9310), pg_temp.g(423), pg_temp.u(29), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes'),
  (pg_temp.so(9320), pg_temp.g(424), pg_temp.u(31), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes'),
  (pg_temp.so(9330), pg_temp.g(425), pg_temp.u(32), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes');
-- a Start staff filed on behalf of g(424) between the guard's own Start and the End (the DTR would pair the End with it), and one stamped AFTER the End (-20 s) on g(425) (it does not affect the pairing)
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf) values
  (pg_temp.so(9321), pg_temp.g(424), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', now() - interval '60 minutes', true),
  (pg_temp.so(9331), pg_temp.g(425), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', now() - interval '10 seconds', true);
-- a legacy staff-filed Start: the row predates filed_on_behalf (before its 2026-11-16 18:36:57+00 production apply stamp), so it carries the column default (false) although u(2) is no login of g(426)
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(9340), pg_temp.g(426), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', timestamptz '2026-11-01 08:00+00');
-- R2-B1: a Start filed by the LINKED login u(35) of g(427), which is unlinked afterwards (the marker was derived false at filing time: the row is the guard's own whoever is linked today)
insert into public.employees (id, employee_type, full_name, guard_code, user_id, linked_user_ids) values (pg_temp.g(427), 'guard', 'LW Linked Guard 427', 'LW-427', pg_temp.u(34), array[pg_temp.u(35)]);
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(9350), pg_temp.g(427), pg_temp.u(35), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes');
update public.employees set linked_user_ids = '{}' where id = pg_temp.g(427);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(28), 'role', 'authenticated')::text, true);
-- FAILS IF an own End stamped at or before its Start lands (the DTR pairs an End only with an earlier Start: the End is stored and the shift stays open)
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (%L, %L, %L, %L, 'DS', 'end', now() - interval '20 seconds', 9) $q$, pg_temp.so(9301), pg_temp.g(422), pg_temp.u(28), pg_temp.d(2)),
  'EWS03', 'end_not_after_start', 'deny (R1-B1): an own End stamped before its open Start is refused EWS03 end_not_after_start');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(29), 'role', 'authenticated')::text, true);
-- FAILS IF the End filed first is not counted because its stamp is ahead of now() (an own filing time may be 60 s ahead): the second login then closes the same Start again
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (%L, %L, %L, %L, 'DS', 'end', now() + interval '10 seconds', 9) $q$, pg_temp.so(9311), pg_temp.g(423), pg_temp.u(29), pg_temp.d(2)),
  'allow (R1-B2): the first End of the shift, stamped 10 s ahead of the database clock, lands');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(30), 'role', 'authenticated')::text, true);
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (%L, %L, %L, %L, 'DS', 'end', now() + interval '11 seconds', 9) $q$, pg_temp.so(9312), pg_temp.g(423), pg_temp.u(30), pg_temp.d(2)),
  'EWS03', 'no_open_start', 'deny (R1-B2): the linked login''s End for the same Start is refused once an End stamped ahead of now() is recorded');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(31), 'role', 'authenticated')::text, true);
-- FAILS IF the End lands on the guard's own open Start while the DTR (latest live Start before the End, whoever filed it) pairs it with the Start staff filed later: two shifts, one End
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (%L, %L, %L, %L, 'DS', 'end', now() - interval '20 seconds', 9) $q$, pg_temp.so(9322), pg_temp.g(424), pg_temp.u(31), pg_temp.d(2)),
  'EWS03', 'later_start_by_staff', 'deny (R1-B4): an own End with a live Start of staff between the own open Start and the End is refused EWS03 later_start_by_staff');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(32), 'role', 'authenticated')::text, true);
-- FAILS IF the later-Start rule is too wide: a staff Start stamped AFTER the End does not take the End in the DTR pairing
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (%L, %L, %L, %L, 'DS', 'end', now() - interval '20 seconds', 9) $q$, pg_temp.so(9332), pg_temp.g(425), pg_temp.u(32), pg_temp.d(2)),
  'allow (R1-B4): a staff Start stamped after the End does not block the End');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(33), 'role', 'authenticated')::text, true);
-- FAILS IF a legacy staff-filed Start (filed_on_behalf false by default, submitted_by not a login of the guard) blocks the guard's own first Start
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '10 seconds') $q$, pg_temp.so(9341), pg_temp.g(426), pg_temp.u(33), pg_temp.d(2)),
  'deny (R1-B6): a legacy staff-filed Start (submitted_by is no login of the guard) does not block the guard''s own Start');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(34), 'role', 'authenticated')::text, true);
-- FAILS IF unlinking the login that filed a Start hides it (the primary login could then file a second Start over the open shift)
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '10 seconds') $q$, pg_temp.so(9351), pg_temp.g(427), pg_temp.u(34), pg_temp.d(2)),
  'EWS02', 'open_start_exists', 'deny (R2-B1): a Start filed by a login that is unlinked since still blocks the guard''s second Start');
-- FAILS IF the End cannot close that Start (no_open_start although the shift is open and unclosed)
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (%L, %L, %L, %L, 'DS', 'end', now() - interval '5 seconds', 9) $q$, pg_temp.so(9352), pg_temp.g(427), pg_temp.u(34), pg_temp.d(2)),
  'allow (R2-B1): the primary login''s End lands on the Start the since-unlinked login filed');
reset role;
select set_config('request.jwt.claims', '', true);
-- R3-B3: u(36) owns g(428) and u(37) owns g(429). An admin-tier Start (u(1) is admin, no session: the derive trigger now stamps filed_on_behalf = true since u(1) owns no login of the guard; before R5-B3 it kept the default false) and a staff Start (u(2) is an sa) that kept the default marker are
-- both dated after the 2026-11-16 cutoff, so the marker alone would count them as the guard's own open Start.
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-lw-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(36, 37) n;
update public.profiles set roles = array['guard'], status = 'active' where id in (select pg_temp.u(n) from generate_series(36, 37) n);
insert into public.employees (id, employee_type, full_name, guard_code, user_id) values (pg_temp.g(428), 'guard', 'LW Own Guard 428', 'LW-428', pg_temp.u(36)), (pg_temp.g(429), 'guard', 'LW Own Guard 429', 'LW-429', pg_temp.u(37));
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(9360), pg_temp.g(428), pg_temp.u(1), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes');
set local role authenticated;
-- R4-B1: the staff Start is filed through a session, so the derive trigger runs and stamps filed_on_behalf = true (u(2) is an sa and owns no login of g(429))
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(9370), pg_temp.g(429), pg_temp.u(2), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(36), 'role', 'authenticated')::text, true);
-- FAILS IF an admin-tier Start left at the default marker blocks the guard's own Start
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '10 seconds') $q$, pg_temp.so(9361), pg_temp.g(428), pg_temp.u(36), pg_temp.d(2)),
  'allow (R3-B3): an admin-tier Start with the default marker is not the guard''s open Start, so the guard''s own Start lands');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(37), 'role', 'authenticated')::text, true);
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '10 seconds') $q$, pg_temp.so(9371), pg_temp.g(429), pg_temp.u(37), pg_temp.d(2)),
  'allow (R3-B3): a staff Start with the default marker (not a login of the guard) is not the guard''s open Start either');
reset role;
select set_config('request.jwt.claims', '', true);
-- R4-B1: u(38) is an sa whose login is LINKED to g(430) (owner u(39)); it files the guard's own Start through a session (the derive trigger sets filed_on_behalf = false: the staff login owns the guard), then the link is removed (an own filing must carry the server time, 50 s back here).
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-lw-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(38, 39) n;
update public.profiles set roles = array['sa'], status = 'active' where id = pg_temp.u(38);
update public.profiles set roles = array['guard'], status = 'active' where id = pg_temp.u(39);
insert into public.employees (id, employee_type, full_name, guard_code, user_id, linked_user_ids) values (pg_temp.g(430), 'guard', 'LW Own Guard 430', 'LW-430', pg_temp.u(39), array[pg_temp.u(38)]);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(38), 'role', 'authenticated')::text, true);
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(9380), pg_temp.g(430), pg_temp.u(38), pg_temp.d(2), 'DS', 'start', now() - interval '50 seconds');
reset role;
select set_config('request.jwt.claims', '', true);
select ok((select not filed_on_behalf from public.guard_soundoffs where id = pg_temp.so(9380)), 'fixture (R4-B1): the staff-role login''s own Start was derived filed_on_behalf = false');
update public.employees set linked_user_ids = '{}' where id = pg_temp.g(430);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(39), 'role', 'authenticated')::text, true);
-- FAILS IF unlinking a staff-role login hides the own Start it filed (the primary login could then open a second shift over it, the double-shift #3240 stops)
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '10 seconds') $q$, pg_temp.so(9381), pg_temp.g(430), pg_temp.u(39), pg_temp.d(2)),
  'EWS02', 'open_start_exists', 'deny (R4-B1): an own Start filed by a staff-role login that is unlinked since still blocks the guard''s second Start');
reset role;
select set_config('request.jwt.claims', '', true);
-- R5-B3: the marker is derived for EVERY writer, including no session / service role / admin tier (those used to keep it "as sent", the column default false). u(40) is an sa that owns no login of g(431); u(41), u(42), u(43) own
-- g(431), g(432), g(433).
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-lw-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(40, 43) n;
update public.profiles set roles = array['sa'], status = 'active' where id = pg_temp.u(40);
update public.profiles set roles = array['guard'], status = 'active' where id in (select pg_temp.u(n) from generate_series(41, 43) n);
insert into public.employees (id, employee_type, full_name, guard_code, user_id) values
  (pg_temp.g(431), 'guard', 'LW Own Guard 431', 'LW-431', pg_temp.u(41)), (pg_temp.g(432), 'guard', 'LW Own Guard 432', 'LW-432', pg_temp.u(42)), (pg_temp.g(433), 'guard', 'LW Own Guard 433', 'LW-433', pg_temp.u(43));
-- no session: a non-own submitter (g(431)), an own-login submitter (g(432), marker left at the default), an own-login submitter that sends true (g(433))
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf) values
  (pg_temp.so(9390), pg_temp.g(431), pg_temp.u(40), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes', false),
  (pg_temp.so(9391), pg_temp.g(432), pg_temp.u(42), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes', false),
  (pg_temp.so(9392), pg_temp.g(433), pg_temp.u(43), pg_temp.d(2), 'DS', 'start', now() - interval '120 minutes', true);
-- FAILS IF a Start written with no session (service role, a script) for a staff-role login that does not own the guard keeps the default marker false: it would count as the guard's own open Start
select is((select filed_on_behalf from public.guard_soundoffs where id = pg_temp.so(9390)), true, 'derive (R5-B3): a no-session Start whose submitter is not a login of the guard is stored filed_on_behalf = true');
select is((select filed_on_behalf from public.guard_soundoffs where id = pg_temp.so(9391)), false, 'derive (R5-B3): a no-session Start whose submitter is the guard''s own login keeps the value as sent (false)');
select is((select filed_on_behalf from public.guard_soundoffs where id = pg_temp.so(9392)), true, 'derive (R5-B3): an explicit true stays true');
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(41), 'role', 'authenticated')::text, true);
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '10 seconds') $q$, pg_temp.so(9393), pg_temp.g(431), pg_temp.u(41), pg_temp.d(2)),
  'allow (R5-B3): a no-session Start credited to an unlinked staff-role login does not block the guard''s own Start');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(42), 'role', 'authenticated')::text, true);
-- FAILS IF deriving the marker for every writer also hides a no-session Start of the guard's own login (a second shift could open over it)
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '10 seconds') $q$, pg_temp.so(9394), pg_temp.g(432), pg_temp.u(42), pg_temp.d(2)),
  'EWS02', 'open_start_exists', 'deny (R5-B3): a no-session Start of the guard''s own login still blocks the guard''s second Start');
reset role;
select set_config('request.jwt.claims', '', true);
-- #3099 / #3114 / #2963 (20270123090000_dtr_flags_wait_then_queue.sql): the flag recompute waits at most 200 ms and queues a site-date it cannot get; the per-minute drain repairs it. The two-session proof is
-- scripts/sql-arms/20270123090000-dtr-flags-wait-then-queue.mjs; this is the real-trigger side: post 25 authorizes 1 guard (the fixture above).
insert into public.employees (id, employee_type, full_name, guard_code, store_id) select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n, '27700000-0000-4000-8000-0000000a0001' from generate_series(300, 305) n;
-- allow: an uncontended write is exact at commit (nothing waits, nothing is queued): two present cells at the one-guard post are both flagged at once
insert into public.dtr_entries (guard_id, detachment_id, store_id, work_date, status, source, time_in, time_out, hours_rendered, hours_worked) values
  (pg_temp.g(300), pg_temp.d(25), '27700000-0000-4000-8000-0000000a0001', '2026-07-20', 'present', 'soundoff', '2026-07-20 08:00+08', '2026-07-20 17:00+08', 9, 9),
  (pg_temp.g(301), pg_temp.d(25), '27700000-0000-4000-8000-0000000a0001', '2026-07-20', 'present', 'soundoff', '2026-07-20 08:00+08', '2026-07-20 17:00+08', 9, 9);
select is((select count(*)::int from public.dtr_entries where detachment_id = pg_temp.d(25) and work_date = '2026-07-20' and flag_type = 'duplicate_soundoff'), 2, 'an uncontended write is exact at commit (the synchronous path is unchanged): both cells at the one-guard post are flagged duplicate_soundoff');
select is((select count(*)::int from public.dtr_flags_dirty), 0, 'an uncontended write queues nothing (a short or absent overlap leaves no lag)');
-- allow: a queued key is recomputed by the drain, with no JWT (the cron job role), and the queue empties. The deferral is simulated as production leaves it: the other cell is gone without a recompute (trigger off), a ticket for the site-date is queued
alter table public.dtr_entries disable trigger trg_dtr_recompute_flags;
delete from public.dtr_entries where guard_id = pg_temp.g(301) and work_date = '2026-07-20';
alter table public.dtr_entries enable trigger trg_dtr_recompute_flags;
insert into public.dtr_flags_dirty (detachment_id, work_date) values (pg_temp.d(25), '2026-07-20');
create temp table pre_drain as select id, guard_id, detachment_id, store_id, work_date, status, time_in, time_out, hours_rendered, hours_worked, confirmed_by, confirmed_at from public.dtr_entries where guard_id = pg_temp.g(300) and work_date = '2026-07-20';
select is((select flag_type from public.dtr_entries where guard_id = pg_temp.g(300) and work_date = '2026-07-20'), 'duplicate_soundoff', 'fixture: the cell left at the one-guard post still carries a stale duplicate_soundoff (a deferred recompute)');
select set_config('request.jwt.claims', '', true);
select is(public.drain_dtr_flags_dirty(), 1, 'allow: the drain, with no JWT, repairs the queued site-date (a deferred site-date is never left unrecomputed)');
select ok((select flag_type is null from public.dtr_entries where guard_id = pg_temp.g(300) and work_date = '2026-07-20'), 'allow: after the drain the one guard at the one-guard post is not a duplicate');
select is((select count(*)::int from public.dtr_flags_dirty), 0, 'allow: the drain empties the queue');
select ok(not exists (select 1 from pre_drain p join public.dtr_entries d using (id) where (p.guard_id, p.detachment_id, p.store_id, p.work_date, p.status, p.time_in, p.time_out, p.hours_rendered, p.hours_worked, p.confirmed_by, p.confirmed_at) is distinct from (d.guard_id, d.detachment_id, d.store_id, d.work_date, d.status, d.time_in, d.time_out, d.hours_rendered, d.hours_worked, d.confirmed_by, d.confirmed_at)), 'the drain run without a JWT changes only flag_type: hours, times, status and confirmation are untouched (no other DTR trigger refuses or stamps it)');
-- a DELETE recomputes the site it left (D5): the cell left behind is exact at once
insert into public.dtr_entries (guard_id, detachment_id, store_id, work_date, status, source) values
  (pg_temp.g(302), pg_temp.d(25), '27700000-0000-4000-8000-0000000a0001', '2026-07-21', 'present', 'soundoff'), (pg_temp.g(303), pg_temp.d(25), '27700000-0000-4000-8000-0000000a0001', '2026-07-21', 'present', 'soundoff');
select is((select count(*)::int from public.dtr_entries where detachment_id = pg_temp.d(25) and work_date = '2026-07-21' and flag_type = 'duplicate_soundoff'), 2, 'fixture: two present cells at the one-guard post are both flagged');
delete from public.dtr_entries where guard_id = pg_temp.g(303) and work_date = '2026-07-21';
select ok((select flag_type is null from public.dtr_entries where guard_id = pg_temp.g(302) and work_date = '2026-07-21'), 'a DELETE (D5): the cell left behind at the post is recomputed at once, its false duplicate_soundoff is cleared');
select is((select count(*)::int from public.dtr_flags_dirty), 0, 'an uncontended delete queues nothing');
-- a date-only move recomputes both dates (C1): the trigger now also fires on work_date
insert into public.dtr_entries (guard_id, detachment_id, store_id, work_date, status, source) values
  (pg_temp.g(304), pg_temp.d(25), '27700000-0000-4000-8000-0000000a0001', '2026-07-22', 'present', 'soundoff'), (pg_temp.g(305), pg_temp.d(25), '27700000-0000-4000-8000-0000000a0001', '2026-07-22', 'present', 'soundoff');
select is((select count(*)::int from public.dtr_entries where detachment_id = pg_temp.d(25) and work_date = '2026-07-22' and flag_type = 'duplicate_soundoff'), 2, 'fixture: two present cells at the one-guard post are both flagged');
update public.dtr_entries set work_date = '2026-07-23' where guard_id = pg_temp.g(305) and work_date = '2026-07-22';
select ok((select flag_type is null from public.dtr_entries where guard_id = pg_temp.g(304) and work_date = '2026-07-22'), 'a date-only move (C1): the cell left behind on the old date is recomputed, its false duplicate_soundoff is cleared');
select ok((select flag_type is null from public.dtr_entries where guard_id = pg_temp.g(305) and work_date = '2026-07-23'), 'a date-only move (C1): the moved cell is judged on its new date (alone there: no duplicate)');
-- deny: no session role can read or write the queue or run the drain / _try / the recompute / the trigger function; service_role can; one active job; RLS on without policies; the trigger fires on DELETE and work_date
select ok(not exists (select 1 from unnest(array['public.drain_dtr_flags_dirty(integer)', 'public.recompute_dtr_flags_try(uuid, date)', 'public.recompute_dtr_flags(uuid, date)', 'public.trg_recompute_dtr_flags()']) f, unnest(array['anon', 'authenticated']) r where has_function_privilege(r, f, 'EXECUTE')), 'deny: anon / authenticated cannot execute the drain, _try, the recompute or the trigger function (the cross-site write path stays closed)');
select ok((select bool_and(has_function_privilege('service_role', f, 'EXECUTE')) from unnest(array['public.drain_dtr_flags_dirty(integer)', 'public.recompute_dtr_flags_try(uuid, date)', 'public.recompute_dtr_flags(uuid, date)', 'public.trg_recompute_dtr_flags()']) f), 'allow: service_role can execute all four');
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
select is(pg_temp.sqlstate_of('select count(*) from public.dtr_flags_dirty'), '42501', 'deny: an authenticated session cannot read the queue');
select is(pg_temp.sqlstate_of(format('insert into public.dtr_flags_dirty (detachment_id, work_date) values (%L, ''2026-07-20'')', pg_temp.d(25))), '42501', 'deny: an authenticated session cannot insert into the queue');
select is(pg_temp.sqlstate_of('select public.drain_dtr_flags_dirty()'), '42501', 'deny: an authenticated session cannot run the drain');
-- EW #70 (20270210120000_dtr_flags_queue_errors.sql): Cron Health reads the queue through dtr_flags_queue_health with the service role only
select is(pg_temp.sqlstate_of('select * from public.dtr_flags_queue_health()'), '42501', 'deny: an authenticated session cannot read the queue health');
reset role;
select set_config('request.jwt.claims', '', true);
set local role service_role;
select is(pg_temp.sqlstate_of('select public.drain_dtr_flags_dirty()'), 'no error', 'allow: service_role can run the drain');
select is(pg_temp.sqlstate_of('select count(*) from public.dtr_flags_dirty'), 'no error', 'allow: service_role can read the queue');
select is(pg_temp.sqlstate_of('select * from public.dtr_flags_queue_health()'), 'no error', 'allow: service_role can read the queue health');
reset role;
-- FAILS IF an empty queue reads as a problem (a false page every hour) or the function is open to a session role / PUBLIC
select is((select row(pending, oldest, failing_keys, first_sqlstate)::text from public.dtr_flags_queue_health()), '(0,,0,)', 'allow: an empty queue reads pending 0, no oldest, no failing key, no code');
select ok(not has_function_privilege('anon', 'public.dtr_flags_queue_health(integer)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.dtr_flags_queue_health(integer)', 'EXECUTE') and not has_function_privilege('public', 'public.dtr_flags_queue_health(integer)', 'EXECUTE'), 'deny: anon, authenticated and PUBLIC have no EXECUTE on the queue health');
select ok((select c.relrowsecurity from pg_class c where c.oid = 'public.dtr_flags_dirty'::regclass) and not exists (select 1 from pg_policy p where p.polrelid = 'public.dtr_flags_dirty'::regclass), 'the queue has RLS on and no policy (nothing but the definer functions and service_role touch it)');
select ok(exists (select 1 from pg_trigger t where t.tgname = 'trg_dtr_recompute_flags' and t.tgrelid = 'public.dtr_entries'::regclass and t.tgenabled = 'O' and pg_get_triggerdef(t.oid) like '%DELETE%' and pg_get_triggerdef(t.oid) like '%work_date%'), 'the flag trigger is enabled and fires on DELETE and on work_date');
select is((select count(*)::int from cron.job where jobname = 'dtr-flags-drain' and schedule = '* * * * *' and active), 1, 'exactly one active every-minute job runs the drain');

-- #2806 (20270126110000_soundoff_report_store_and_home_read.sql): a sound-off with NO post (detachment_id null) is also "moved" while a report is linked when the patch turns it into, or out of, a day_off.
-- g(434) End + claim, g(435) End without a claim, g(436) day_off + claim. The refusal is the same 'report_linked' and nothing is written.
insert into public.employees (id, employee_type, full_name, guard_code) select pg_temp.g(n), 'guard', 'LW Own Guard ' || n, 'LW-' || n from generate_series(434, 436) n;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values
  (pg_temp.so(9610), pg_temp.g(434), pg_temp.u(3), null, 'DS', 'end', '2026-05-04 17:00+08', 10),
  (pg_temp.so(9611), pg_temp.g(435), pg_temp.u(3), null, 'DS', 'end', '2026-05-04 17:00+08', 10);
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(9612), pg_temp.g(436), pg_temp.u(3), null, null, 'day_off', '2026-05-04 12:00+08');
insert into public.duty_extensions (guard_id, submitted_by, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours, review_status) values
  (pg_temp.g(434), pg_temp.u(3), pg_temp.so(9610), '2026-05-04', 8, 10, 2, 'pending'),
  (pg_temp.g(436), pg_temp.u(3), pg_temp.so(9612), '2026-05-04', 8, 10, 2, 'pending');
-- FAILS IF an admin can turn a no-post End into a Day-Off under its extension claim (the claim would then hang on a day that was not worked)
-- #3342: the End -> day_off patch is a material change of an End, so staff now meet the reason rule and then the PENDING-report rule BEFORE report_linked: with a reason and a pending claim the answer is end_report_pending (changed on purpose);
-- the #2806 refusal itself is kept by deciding the claim first (a decided claim is history for rule 4, but still a linked report: report_linked)
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9610), 'admin', '{"type":"day_off","edit_reason_code":"incorrect_soundoff_data"}'), 'end_report_pending', 'no-post report deny (#2806, #3342): a no-post End with a PENDING extension is refused while the report is undecided');
update public.duty_extensions set review_status = 'approved' where soundoff_id = pg_temp.so(9610);
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9610), 'admin', '{"type":"day_off","edit_reason_code":"incorrect_soundoff_data"}'), 'report_linked', 'no-post report deny (#2806): a no-post End with a linked (decided) extension cannot become a day_off');
select ok((select type = 'end' and hours_rendered = 10 from public.guard_soundoffs where id = pg_temp.so(9610)), 'no-post report deny (#2806): the refused End is unchanged');
-- the same change with no claim goes through (the refusal must not widen to every no-post type change)
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9611), 'admin', '{"type":"day_off","edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'no-post report allow (#2806): a no-post End with no claim becomes a day_off (#3342: with the reason a material End change carries)');
select ok((select type = 'day_off' from public.guard_soundoffs where id = pg_temp.so(9611)), 'no-post report allow (#2806): the type change was written');
-- FAILS IF the reverse direction (day_off -> worked) slips past the claim
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9612), 'admin', '{"type":"start","shift":"DS"}'), 'report_linked', 'no-post report deny (#2806): a no-post day_off with a linked claim cannot become a Start');
select ok((select type = 'day_off' from public.guard_soundoffs where id = pg_temp.so(9612)), 'no-post report deny (#2806): the refused day_off is unchanged');
-- a patch that keeps the type (and the null post) is not a move, so the claim does not block it
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9610), 'admin', '{"shift":"NS","edit_reason_code":"schedule_change"}'), 'ok', 'no-post report allow (#2806): a same-type patch of a no-post End with a decided claim is not a move (#3342: a shift change of an End carries a reason)');

-- #3292 (20270126110000): my_soundoffs_on gives a guard's login the rows ANY of the guard's logins filed for one Manila day. u(50) owns g(440), u(51) is a linked login, u(52) owns another guard.
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-lw-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(50, 52) n;
update public.profiles set roles = array['guard'], status = 'active' where id in (select pg_temp.u(n) from generate_series(50, 52) n);
insert into public.employees (id, employee_type, full_name, guard_code, user_id, linked_user_ids) values (pg_temp.g(440), 'guard', 'LW Home Guard 440', 'LW-440', pg_temp.u(50), array[pg_temp.u(51)]);
insert into public.employees (id, employee_type, full_name, guard_code, user_id) values (pg_temp.g(441), 'guard', 'LW Home Guard 441', 'LW-441', pg_temp.u(52));
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered, deleted_at) values
  (pg_temp.so(9620), pg_temp.g(440), pg_temp.u(50), pg_temp.d(2), 'DS', 'start', '2026-07-15 08:00+08', null, null),
  (pg_temp.so(9621), pg_temp.g(440), pg_temp.u(51), pg_temp.d(2), 'DS', 'end',   '2026-07-15 17:00+08', 9, null),
  (pg_temp.so(9622), pg_temp.g(440), pg_temp.u(2),  pg_temp.d(2), 'DS', 'start', '2026-07-15 10:00+08', null, null),
  (pg_temp.so(9623), pg_temp.g(440), pg_temp.u(50), pg_temp.d(2), 'DS', 'start', '2026-07-15 12:00+08', null, '2026-07-15 13:00+08'),
  (pg_temp.so(9624), pg_temp.g(440), pg_temp.u(50), pg_temp.d(2), 'DS', 'start', '2026-07-14 23:59:59+08', null, null),
  (pg_temp.so(9625), pg_temp.g(440), pg_temp.u(50), pg_temp.d(2), 'DS', 'start', '2026-07-16 00:00:00+08', null, null);
-- the fixture is not vacuous: the staff-filed row and the trashed row both sit inside the day, and the staff row is not the guard's own login's
select ok((select count(*) = 4 and count(*) filter (where filed_on_behalf) = 1 and count(*) filter (where deleted_at is not null) = 1 from public.guard_soundoffs where guard_id = pg_temp.g(440) and submitted_at >= '2026-07-15 00:00+08' and submitted_at < '2026-07-16 00:00+08'), 'fixture (#3292): the day holds two own rows, one staff-filed row and one trashed row');
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(51), 'role', 'authenticated')::text, true);
-- FAILS IF a linked login cannot see what the guard's other login filed (the home page shows "no Start today" for a guard who is on duty); also: staff-filed, trashed and other-day rows stay out, newest first
select is(pg_temp.q(format($q$ select string_agg(type, ',' order by submitted_at desc) from public.my_soundoffs_on(%L, '2026-07-15') $q$, pg_temp.g(440))), 'end,start', 'allow (#3292): the linked login sees both own-login rows of the day, newest first, and no staff-filed / trashed / other-day row');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(50), 'role', 'authenticated')::text, true);
select is(pg_temp.q(format($q$ select string_agg(type, ',' order by submitted_at desc) from public.my_soundoffs_on(%L, '2026-07-15') $q$, pg_temp.g(440))), 'end,start', 'allow (#3292): the primary login sees the same rows (including the linked login''s End)');
select is(pg_temp.q(format($q$ select count(*)::text from public.my_soundoffs_on(%L, '2026-07-16') $q$, pg_temp.g(440))), '1', 'allow (#3292): the Manila day starts at 00:00+08 (the 2026-07-16 00:00 row belongs to the 16th only)');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(52), 'role', 'authenticated')::text, true);
-- FAILS IF a login that does not own the guard reads its sound-offs (the definer function reads past RLS: the ownership gate is the only guard)
select is(pg_temp.q(format($q$ select count(*)::text from public.my_soundoffs_on(%L, '2026-07-15') $q$, pg_temp.g(440))), '0', 'deny (#3292): another guard''s login gets no row from my_soundoffs_on');
reset role;
select set_config('request.jwt.claims', '', true);
update public.profiles set status = 'inactive' where id = pg_temp.u(51);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(51), 'role', 'authenticated')::text, true);
-- FAILS IF a deactivated login keeps reading the guard's day
select is(pg_temp.q(format($q$ select count(*)::text from public.my_soundoffs_on(%L, '2026-07-15') $q$, pg_temp.g(440))), '0', 'deny (#3292): a deactivated linked login gets no row from my_soundoffs_on');
reset role;
select set_config('request.jwt.claims', '', true);
update public.profiles set status = 'active' where id = pg_temp.u(51);
-- R1-B5: my_soundoffs_on trusts the filing-time marker (the guard_soundoffs__own_open_start rule) for a row after the 2026-11-16 cutoff, not today's links. u(53) owns g(442), u(54) is its linked login.
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-lw-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(53, 54) n;
update public.profiles set roles = array['guard'], status = 'active' where id in (select pg_temp.u(n) from generate_series(53, 54) n);
insert into public.employees (id, employee_type, full_name, guard_code, user_id, linked_user_ids) values (pg_temp.g(442), 'guard', 'LW Home Guard 442', 'LW-442', pg_temp.u(53), array[pg_temp.u(54)]);
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(9630), pg_temp.g(442), pg_temp.u(54), pg_temp.d(2), 'DS', 'start', '2026-12-01 08:00+08'),
  (pg_temp.so(9631), pg_temp.g(442), pg_temp.u(2),  pg_temp.d(2), 'DS', 'start', '2026-12-01 10:00+08');
update public.employees set linked_user_ids = array[]::uuid[] where id = pg_temp.g(442);
select ok((select count(*) = 2 and count(*) filter (where filed_on_behalf) = 1 from public.guard_soundoffs where guard_id = pg_temp.g(442)), 'fixture (R1-B5): one own-login row (its login now unlinked) and one staff-filed row');
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(53), 'role', 'authenticated')::text, true);
-- FAILS IF a row the guard's own login filed stops counting once that login is unlinked (the home badge says Off Duty while the form reports an open Start), or a staff-filed row counts
select is(pg_temp.q(format($q$ select string_agg(to_char(submitted_at at time zone 'Asia/Manila', 'HH24:MI'), ',' order by submitted_at) from public.my_soundoffs_on(%L, '2026-12-01') $q$, pg_temp.g(442))), '08:00', 'allow (#3292 R1-B5): an own-login row whose login was unlinked afterwards is still returned; the staff-filed 10:00 row is not');
reset role;
select set_config('request.jwt.claims', '', true);
select is(pg_temp.q($q$ select has_function_privilege('anon', 'public.my_soundoffs_on(uuid, date)', 'EXECUTE')::text $q$), 'false', 'deny (#3292): anon has no EXECUTE on my_soundoffs_on');
select is(pg_temp.q($q$ select has_function_privilege('public', 'public.my_soundoffs_on(uuid, date)', 'EXECUTE')::text $q$), 'false', 'deny (#3292): PUBLIC has no EXECUTE on my_soundoffs_on');
select is(pg_temp.q($q$ select has_function_privilege('authenticated', 'public.my_soundoffs_on(uuid, date)', 'EXECUTE')::text $q$), 'true', 'allow (#3292): authenticated has EXECUTE on my_soundoffs_on');

-- R1-B1 / R1-B2 / R1-B3 (20270126110100): a guard's OWN End whose hours diverge from the prescribed hours carries its report (header x-ew-end-report), and the database files it in the same statement.
-- Post d(30) prescribes 8 h (DS). u(56..60) own g(450..454), each with an open Start; u(1) is an admin (files on behalf).
insert into public.detachments (id, name, area, city, start_date) values (pg_temp.d(30), 'pgTAP LW prescribes 8', 'NCR', 'Pgtap City', '2025-01-01');
insert into public.idof_entries (id, detachment_id, request_type, shift, post_type, start_date, end_date, hours_per_day,
  sun_ds_count, mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count,
  sun_ns_count, mon_ns_count, tue_ns_count, wed_ns_count, thu_ns_count, fri_ns_count, sat_ns_count) values
  ('27700000-0000-4000-8000-0000000f0002', pg_temp.d(30), 'increase', 'day', 'permanent', '2026-01-01', null, 8, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0);
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-lw-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(56, 60) n;
update public.profiles set roles = array['guard'], status = 'active' where id in (select pg_temp.u(n) from generate_series(56, 60) n);
insert into public.employees (id, employee_type, full_name, guard_code, user_id) select pg_temp.g(n + 394), 'guard', 'LW Report Guard ' || (n + 394), 'LW-' || (n + 394), pg_temp.u(n) from generate_series(56, 60) n;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at)
  select pg_temp.so(9700 + n), pg_temp.g(n + 394), pg_temp.u(n), pg_temp.d(30), 'DS', 'start', now() - interval '9 hours' from generate_series(56, 60) n;
select ok((select count(*) = 5 from public.guard_soundoffs where id in (select pg_temp.so(9700 + n) from generate_series(56, 60) n) and not filed_on_behalf) and public.prescribed_hours_for_shift(pg_temp.d(30), current_date, 'DS') = 8, 'fixture (R1-B3): five own Starts and a post prescribing 8 h');
create function pg_temp.hdr(p_reason text, p_relief text default 'yes') returns text language sql as $$ select json_build_object('x-ew-end-report', encode(convert_to(json_build_object('reason', p_reason, 'relief', p_relief)::text, 'UTF8'), 'base64'))::text $$;
create function pg_temp.end_sql(p_n int, p_hours numeric) returns text language sql as $$
  select format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (%L, %L, %L, %L, 'DS', 'end', now() - interval '20 seconds', %s) $q$,
    pg_temp.so(9800 + p_n), pg_temp.g(p_n + 394), pg_temp.u(p_n), pg_temp.d(30), p_hours) $$;
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(56), 'role', 'authenticated')::text, true);
-- FAILS IF a guard's own session can still file a 10 h End against an 8 h post straight through the API with no report (the direct-insert hole)
select throws_ok(pg_temp.end_sql(56, 10), 'EWR03', 'end_report_missing', 'deny (R1-B3): a self-filed End that needs an extension report and carries no x-ew-end-report is refused EWR03');
select set_config('request.headers', pg_temp.hdr('   '), true);
-- FAILS IF a header whose reason is only spaces satisfies the requirement
select throws_ok(pg_temp.end_sql(56, 10), 'EWR03', 'end_report_missing', 'deny (R1-B3): a blank reason in the header is refused EWR03');
select set_config('request.headers', json_build_object('x-ew-end-report', '!!not base64!!')::text, true);
-- FAILS IF an undecodable header raises a raw decode error instead of the fixed refusal
select throws_ok(pg_temp.end_sql(56, 10), 'EWR03', 'end_report_missing', 'deny (R1-B3): an undecodable header reads as not sent (EWR03), never a raw decode error');
select set_config('request.headers', '', true);
reset role;
select set_config('request.jwt.claims', '', true);
select ok(not exists (select 1 from public.guard_soundoffs where guard_id = pg_temp.g(450) and type = 'end') and not exists (select 1 from public.duty_extensions where guard_id = pg_temp.g(450)), 'deny (R1-B3): the three refused Ends left no End and no report behind');
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(56), 'role', 'authenticated')::text, true);
select set_config('request.headers', pg_temp.hdr('Hinintay ang reliever, Ñ'), true);
-- FAILS IF the End and its report are not filed together (B1: an End saved with no report), or a non-ASCII reason is mangled on the way through the ASCII header
select lives_ok(pg_temp.end_sql(56, 10), 'allow (R1-B1): a self-filed 10 h End against 8 h with the header lands');
select set_config('request.headers', '', true);
reset role;
select set_config('request.jwt.claims', '', true);
select ok((select count(*) = 1 and bool_and(soundoff_id = pg_temp.so(9856) and reason = 'Hinintay ang reliever, Ñ' and relief_arrived and prescribed_hours = 8 and actual_hours = 10 and extension_hours = 2 and submitted_by = pg_temp.u(56)
                  and work_date = ((now() - interval '9 hours') at time zone 'Asia/Manila')::date) from public.duty_extensions where guard_id = pg_temp.g(450)), 'allow (R1-B1): exactly one extension report, bound to the End, with the non-ASCII reason, the 8 / 10 / 2 hours and the Start''s Manila work date');
-- undertime
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(57), 'role', 'authenticated')::text, true);
select set_config('request.headers', pg_temp.hdr('Pinauwi ng supervisor', 'no'), true);
select lives_ok(pg_temp.end_sql(57, 6), 'allow (R1-B1): a self-filed 6 h End against 8 h with the header lands');
select set_config('request.headers', '', true);
reset role;
select set_config('request.jwt.claims', '', true);
-- FAILS IF an undertime End files its report in the wrong table or with the wrong shortage
select ok((select count(*) = 1 and bool_and(soundoff_id = pg_temp.so(9857) and shortage_hours = 2 and not relief_arrived and prescribed_hours = 8 and actual_hours = 6) from public.undertime_reports where guard_id = pg_temp.g(451))
          and not exists (select 1 from public.duty_extensions where guard_id = pg_temp.g(451)), 'allow (R1-B1): one undertime report with shortage 2 and no extension row');
-- not due: exactly the prescribed hours need neither a header nor a report
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(58), 'role', 'authenticated')::text, true);
select lives_ok(pg_temp.end_sql(58, 8), 'allow (R1-B3): an 8 h End against 8 h lands with no header');
reset role;
select set_config('request.jwt.claims', '', true);
select ok(not exists (select 1 from public.duty_extensions where guard_id = pg_temp.g(452)) and not exists (select 1 from public.undertime_reports where guard_id = pg_temp.g(452)), 'allow (R1-B3): a not-due End writes no report');
-- staff on behalf: an admin files the guard's End with no header
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1), 'role', 'authenticated')::text, true);
-- FAILS IF a staff-filed End (filed_on_behalf) is refused for a missing guard-written reason, or files a report in the guard's name
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (%L, %L, %L, %L, 'DS', 'end', now() - interval '20 seconds', 10) $q$, pg_temp.so(9859), pg_temp.g(453), pg_temp.u(1), pg_temp.d(30)),
  'allow (R1-B3): a staff-filed 10 h End lands with no header');
reset role;
select set_config('request.jwt.claims', '', true);
select ok((select filed_on_behalf from public.guard_soundoffs where id = pg_temp.so(9859)) and not exists (select 1 from public.duty_extensions where guard_id = pg_temp.g(453)), 'allow (R1-B3): the staff-filed End is on behalf and wrote no report');
select is(pg_temp.q($q$ select has_function_privilege('authenticated', 'public.guard_soundoffs_end_report()', 'EXECUTE')::text $q$), 'false', 'deny (R1-B3): a session role cannot call the report trigger function');
-- R4-B1: end_report_by_db tells the app whether the trigger existed when THIS End was inserted (the column default and the trigger commit together); an End from before the file stays null.
-- FAILS IF an End inserted while the trigger exists is not marked true (the app would then file a second claim, or one built on stale prescribed hours), or the default is lost
select ok((select end_report_by_db is true from public.guard_soundoffs where id = pg_temp.so(9856)), 'allow (R4-B1): a self-filed End with a report carries end_report_by_db = true');
select ok((select end_report_by_db is true from public.guard_soundoffs where id = pg_temp.so(9858)), 'allow (R4-B1): a self-filed not-due End (the trigger judged no report owed) carries end_report_by_db = true');
-- FAILS IF an End from before the trigger (simulated by an explicit null) were read as handled by the database: the column must stay nullable with no NOT NULL, so such rows keep null and the app files their claim
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered, end_report_by_db) values (pg_temp.so(9890), pg_temp.g(450), pg_temp.u(56), null, 'DS', 'end', now() + interval '1 hour', 8, null);
select ok((select end_report_by_db is null from public.guard_soundoffs where id = pg_temp.so(9890)), 'deny (R4-B1): an End from before the trigger keeps end_report_by_db null');
select is(pg_temp.q($q$ select (is_nullable || ' ' || column_default) from information_schema.columns where table_schema = 'public' and table_name = 'guard_soundoffs' and column_name = 'end_report_by_db' $q$), 'YES true', 'allow (R4-B1): the column is a nullable boolean defaulting to true');
-- the row-level signal replaces the old time-band function
select is(to_regprocedure('public.own_end_report_by_db(uuid)')::text, null, 'deny (R4-B1): own_end_report_by_db no longer exists');

-- ====================================================================================================================================
-- #3342 (20270218100200 + 20270218100300): a guard's own End is locked 30 minutes after filing; inside the window the guard may fix hours / shift / store and the filing rule is asked again; staff and own-record rules.
-- Guard k = g(500+k), owned by login u(60+k); the End is submitted_at = clock_timestamp() - ago (so the window does not depend on the transaction start), its Start 8 h before; post d(30) prescribes 8 h (DS), d(2) prescribes nothing.
-- ====================================================================================================================================
alter table public.guard_soundoffs disable trigger guard_soundoffs_derive_filed_on_behalf_trg;
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-lw-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(61, 99) n;
update public.profiles set roles = array['guard'], status = 'active' where id in (select pg_temp.u(n) from generate_series(61, 99) n);
update public.profiles set roles = array['admin'], status = 'active' where id in (pg_temp.u(78), pg_temp.u(79), pg_temp.u(80));   -- guards 18 / 19 / 20 are admins on their own record
insert into public.employees (id, employee_type, full_name, guard_code, user_id) select pg_temp.g(500 + k), 'guard', 'LW 3342 Guard ' || k, 'N3342-' || k, pg_temp.u(60 + k) from generate_series(1, 39) k;
create function pg_temp.mk(k int, ago interval, hrs numeric, p_mode text default 'd30', p_shift text default 'DS') returns void language plpgsql as $$
declare v_det uuid := case p_mode when 'd30' then pg_temp.d(30) when 'd2' then pg_temp.d(2) else null end; v_end timestamptz := clock_timestamp() - ago;
begin
  insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(9950 + k), pg_temp.g(500 + k), pg_temp.u(60 + k), v_det, p_shift, 'start', v_end - interval '8 hours');
  insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (pg_temp.so(9900 + k), pg_temp.g(500 + k), pg_temp.u(60 + k), v_det, p_shift, 'end', v_end, hrs);
end $$;
create function pg_temp.editj(p_actor uuid, p_id uuid, p_right text, p_patch jsonb) returns jsonb language sql as $$
  select public.edit_guard_soundoff_locked(p_actor, p_id, p_right, p_patch, pg_temp.exp(p_id), pg_temp.snap(p_id), '[]', '{}', null) $$;
-- the own-report edit of guard k's End / the same edit by anybody
create function pg_temp.oedit(k int, p_patch jsonb) returns text language sql as $$ select pg_temp.edit(pg_temp.u(60 + k), pg_temp.so(9900 + k), 'own-report', p_patch) $$;
create function pg_temp.claim(k int, p_status text) returns void language sql as $$
  insert into public.duty_extensions (guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours, review_status)
  values (pg_temp.g(500 + k), pg_temp.u(60 + k), (select detachment_id from public.guard_soundoffs where id = pg_temp.so(9900 + k)), pg_temp.so(9900 + k), (select public.soundoff_work_date(pg_temp.g(500 + k), 'end', (select submitted_at from public.guard_soundoffs where id = pg_temp.so(9900 + k)))), 8, 12, 4, p_status) $$;
create function pg_temp.reports(k int) returns int language sql as $$
  select (select count(*) from public.duty_extensions where soundoff_id = pg_temp.so(9900 + k))::int + (select count(*) from public.undertime_reports where soundoff_id = pg_temp.so(9900 + k))::int $$;
create function pg_temp.hrs(k int) returns numeric language sql as $$ select hours_rendered from public.guard_soundoffs where id = pg_temp.so(9900 + k) $$;

select pg_temp.mk(1, interval '31 minutes', 12);
select pg_temp.mk(2, interval '29 minutes', 7.5);
select pg_temp.mk(3, interval '30 minutes', 7.5);
select pg_temp.mk(4, interval '29 minutes 59 seconds', 7.5);
select pg_temp.mk(5, interval '5 minutes', 7.5);
select pg_temp.mk(6, interval '5 minutes', 12);
select pg_temp.mk(7, interval '5 minutes', 12);
select pg_temp.mk(8, interval '5 minutes', 8);
select pg_temp.mk(9, interval '5 minutes', 8, 'none');
select pg_temp.mk(10, interval '5 minutes', 8, 'none');
select pg_temp.mk(11, interval '40 minutes', 12);
select pg_temp.mk(12, interval '5 minutes', 8);
select pg_temp.mk(13, interval '5 minutes', 8);
select pg_temp.mk(14, interval '5 minutes', 8);
select pg_temp.mk(15, interval '5 minutes', 12);
select pg_temp.mk(17, interval '5 minutes', 7.5);
select pg_temp.mk(18, interval '5 minutes', 7.5);
select pg_temp.mk(19, interval '40 minutes', 7.5);
select pg_temp.mk(20, interval '5 minutes', 7.5);
select pg_temp.mk(22, interval '5 minutes', 7.5);
select pg_temp.mk(23, interval '5 minutes', 7.5, 'd2');
select pg_temp.mk(24, interval '5 minutes', 7.5);
select pg_temp.mk(25, interval '5 minutes', 7.5);
select pg_temp.mk(26, interval '5 minutes', 12);
select pg_temp.mk(27, interval '5 minutes', 12);
select pg_temp.mk(28, interval '5 minutes', 12);
select pg_temp.mk(30, interval '5 minutes', 12);
select pg_temp.mk(31, interval '5 minutes', 8);
select pg_temp.mk(32, interval '5 minutes', 8);
select pg_temp.mk(33, interval '5 minutes', 8);
select pg_temp.mk(34, interval '5 minutes', 8);
select pg_temp.mk(36, interval '5 minutes', 8);
select pg_temp.mk(37, interval '5 minutes', 12);
select pg_temp.mk(38, interval '5 minutes', 12);
select pg_temp.mk(39, interval '5 minutes', 12);
update public.employees set user_id = null, linked_user_ids = array[pg_temp.u(80)] where id = pg_temp.g(520);   -- guard 20: the admin u(80) is a LINKED login of the record
update public.employees set user_id = pg_temp.u(8) where id = pg_temp.g(522);                                   -- guard 22: the super admin is the record's owner
update public.employees set user_id = null where id = pg_temp.g(517);                                           -- guard 17: the login that filed the End is no longer the record's owner (unlinked since filing)
select pg_temp.claim(6, 'pending'); select pg_temp.claim(7, 'approved'); select pg_temp.claim(26, 'pending'); select pg_temp.claim(27, 'approved'); select pg_temp.claim(28, 'pending'); select pg_temp.claim(30, 'pending');
select pg_temp.claim(37, 'pending'); select pg_temp.claim(38, 'pending'); select pg_temp.claim(39, 'approved');
create temp table c3342 as select d.hours_rendered, d.hours_worked from public.dtr_entries d where d.guard_id = pg_temp.g(501);
select is((select count(*)::int from public.dtr_entries where guard_id = pg_temp.g(501)), 1, 'fixture (#3342): the End of guard 1 owns one DTR cell, so "the cell is unchanged" below compares something');

-- ---- the window, the original hole -------------------------------------------------------------------------------------------------
-- FAILS IF a guard can still change the hours of an End they filed more than 30 minutes ago (the hole: 12 h turned into 14 h, or into the prescribed 8 h, with no report judged)
select is(pg_temp.oedit(1, '{"hours_rendered":14}'), 'end_locked', 'deny (#3342): an own End 31 minutes after filing is locked: hours 12 -> 14 is refused');
select ok(pg_temp.hrs(1) = 12 and (select (d.hours_rendered, d.hours_worked) is not distinct from (c.hours_rendered, c.hours_worked) from public.dtr_entries d, c3342 c where d.guard_id = pg_temp.g(501)), 'deny (#3342): the locked End and its DTR cell are unchanged');
-- FAILS IF the lock is over-wide: a guard inside the window with a change that needs no report must still be able to fix it
select is(pg_temp.oedit(2, '{"hours_rendered":8}'), 'ok', 'allow (#3342): an own End 29 minutes after filing may be corrected (7.5 -> the prescribed 8, no report due)');
select ok(pg_temp.hrs(2) = 8, 'allow (#3342): the in-window correction was written');
-- FAILS IF the boundary is off by one: closed at exactly 30:00 (>=), open one second before it
select is(pg_temp.oedit(3, '{"hours_rendered":8}'), 'end_locked', 'boundary (#3342): an End filed exactly 30:00 ago is closed');
select is(pg_temp.oedit(4, '{"hours_rendered":8}'), 'ok', 'boundary (#3342): an End filed 29:59 ago is still open');
-- FAILS IF someone re-adds the early close on DTR confirm (owner decision 1): a confirmed cell must NOT shorten the window, and the edit un-confirms it by re-deriving
update public.dtr_entries set confirmed_by = pg_temp.u(1), confirmed_at = now() where guard_id = pg_temp.g(505);
select ok((select confirmed_by is not null from public.dtr_entries where guard_id = pg_temp.g(505)), 'fixture (#3342): the cell of guard 5 is confirmed');
select is(pg_temp.oedit(5, '{"hours_rendered":8}'), 'ok', 'allow (#3342): a confirmed cell does not close the window');
select ok((select confirmed_by is null and confirmed_at is null from public.dtr_entries where guard_id = pg_temp.g(505)), 'allow (#3342): the in-window edit re-derives the cell and so un-confirms it (existing behaviour, owner decision 1)');

-- ---- a linked report blocks the guard's edit; no report is ever deleted -----------------------------------------------------------
-- FAILS IF a guard edits an End whose report is pending (the report would no longer describe the End) or already decided (history), or any report is touched
select is(pg_temp.oedit(6, '{"hours_rendered":8}'), 'end_report_linked', 'deny (#3342): an in-window own edit is refused while a PENDING report is linked');
select is(pg_temp.oedit(7, '{"hours_rendered":8}'), 'end_report_linked', 'deny (#3342): ... and while a DECIDED report is linked');
select ok(pg_temp.hrs(6) = 12 and pg_temp.hrs(7) = 12 and pg_temp.reports(6) = 1 and pg_temp.reports(7) = 1
          and (select review_status = 'pending' and actual_hours = 12 from public.duty_extensions where soundoff_id = pg_temp.so(9906)) and (select review_status = 'approved' and actual_hours = 12 from public.duty_extensions where soundoff_id = pg_temp.so(9907)),
          'deny (#3342): both Ends and both reports are untouched (no report is deleted, withdrawn or edited)');

-- ---- the store is never cleared -----------------------------------------------------------------------------------------------------
-- FAILS IF a guard clears the store of an End (no store = no prescribed hours = no report would ever be due)
select is(pg_temp.oedit(8, '{"detachment_id":null,"hours_rendered":8}'), 'end_store_required', 'deny (#3342): clearing the store of an own End is refused');
select is(pg_temp.oedit(9, '{"shift":"NS"}'), 'end_store_required', 'deny (#3342): a shift-only change of a legacy End with no store is refused (it would be judged against nothing)');
-- FAILS IF the no-op submit of a full edit form is refused (the form always sends every field)
select is(public.edit_guard_soundoff_locked(pg_temp.u(70), pg_temp.so(9910), 'own-report', jsonb_build_object('detachment_id', null::text, 'shift', 'DS', 'hours_rendered', 8), pg_temp.exp(pg_temp.so(9910)), pg_temp.snap(pg_temp.so(9910)), '[]', '{}', null)->>'status', 'ok', 'allow (#3342): an unchanged full-form submit of a no-store End is a no-op, not a refusal');
select is(public.edit_guard_soundoff_locked(pg_temp.u(71), pg_temp.so(9911), 'own-report', jsonb_build_object('detachment_id', pg_temp.d(30), 'shift', 'DS', 'hours_rendered', '12'), pg_temp.exp(pg_temp.so(9911)), pg_temp.snap(pg_temp.so(9911)), '[]', '{}', null)->>'status', 'ok', 'allow (#3342): an unchanged full-form submit AFTER the window (hours ''12'' vs stored 12.00) is a no-op, not end_locked');

-- ---- the filing rule is asked again -------------------------------------------------------------------------------------------------
-- FAILS IF a divergent in-window edit is written without the guard's reason (a hole the size of the one being closed)
select is(pg_temp.oedit(12, '{"hours_rendered":12}'), 'report_reason_missing', 'deny (#3342): in-window hours that need an extension report and carry no reason are refused');
select ok(pg_temp.hrs(12) = 8 and pg_temp.reports(12) = 0, 'deny (#3342): nothing was written (hours and report count unchanged)');
-- FAILS IF the filed figures are wrong (stale work date / post / prescribed / delta), or a blank reason satisfies the rule
select is(pg_temp.oedit(12, '{"hours_rendered":12,"end_report":{"reason":"   ","relief":"yes"}}'), 'report_reason_missing', 'deny (#3342): a blank reason is no reason');
select is(pg_temp.editj(pg_temp.u(73), pg_temp.so(9913), 'own-report', '{"hours_rendered":12,"end_report":{"reason":"  Relief was late  ","relief":"yes"}}')->>'report', 'filed', 'allow (#3342): a divergent in-window edit with a reason answers ok / report filed');
select ok((select count(*) = 1 and bool_and(soundoff_id = pg_temp.so(9913) and guard_id = pg_temp.g(513) and submitted_by = pg_temp.u(73) and detachment_id = pg_temp.d(30) and prescribed_hours = 8 and actual_hours = 12 and extension_hours = 4
                  and reason = 'Relief was late' and relief_arrived and review_status = 'pending'
                  and work_date = public.soundoff_work_date(pg_temp.g(513), 'end', (select submitted_at from public.guard_soundoffs where id = pg_temp.so(9913)))) from public.duty_extensions where soundoff_id = pg_temp.so(9913))
          and pg_temp.hrs(13) = 12 and pg_temp.reports(13) = 1, 'allow (#3342): exactly one pending extension report, with the judge''s work date, post, prescribed 8 / actual 12 / delta 4 and the trimmed reason');
select is(pg_temp.editj(pg_temp.u(74), pg_temp.so(9914), 'own-report', '{"hours_rendered":6,"end_report":{"reason":"Sent home early","relief":"no"}}')->>'report', 'filed', 'allow (#3342): hours below the prescribed with a reason file an undertime report');
select ok((select count(*) = 1 and bool_and(shortage_hours = 2 and prescribed_hours = 8 and actual_hours = 6 and not relief_arrived and detachment_id = pg_temp.d(30)) from public.undertime_reports where soundoff_id = pg_temp.so(9914)) and pg_temp.reports(14) = 1, 'allow (#3342): one undertime report with shortage 2 and no extension row');
-- FAILS IF editing BACK to the prescribed hours still demands a reason or files a report
select is(pg_temp.editj(pg_temp.u(75), pg_temp.so(9915), 'own-report', '{"hours_rendered":8}')->>'report', 'none', 'allow (#3342): an in-window edit back to the prescribed hours files nothing');
select ok(pg_temp.hrs(15) = 8 and pg_temp.reports(15) = 0, 'allow (#3342): the End holds the prescribed hours and no report exists');
-- FAILS IF an own Start loses its shift edit (the lock is for Ends only)
select is(pg_temp.edit(pg_temp.u(61), pg_temp.so(9951), 'own-report', '{"shift":"NS"}'), 'ok', 'allow (#3342): an own Start edit (shift) is unaffected by the End lock');
-- FAILS IF a login that no longer owns the record keeps editing the End it filed
select is(pg_temp.oedit(17, '{"hours_rendered":8}'), 'end_locked', 'deny (#3342): the login that filed the End but is no longer linked to the guard gets end_locked, even inside the window');
-- FAILS IF an own-report patch can smuggle an end_report onto a staff right, or send a malformed one
select is(pg_temp.sqlstate_of(format($q$ select public.edit_guard_soundoff_locked(%L, %L, 'admin', '{"hours_rendered":8,"end_report":{"reason":"x"}}', pg_temp.exp(%L), pg_temp.snap(%L), '[]', '{}', null) $q$, pg_temp.u(1), pg_temp.so(9924), pg_temp.so(9924), pg_temp.so(9924))), '22023', 'deny (#3342): the end_report key is allowed for the own-report right only');
select is(pg_temp.sqlstate_of(format($q$ select public.edit_guard_soundoff_locked(%L, %L, 'own-report', '{"hours_rendered":8,"end_report":"x"}', pg_temp.exp(%L), pg_temp.snap(%L), '[]', '{}', null) $q$, pg_temp.u(78), pg_temp.so(9918), pg_temp.so(9918), pg_temp.so(9918))), '22023', 'deny (#3342): a malformed end_report is a bad argument');

-- ---- never on your own record (admins included), in or out of the window -----------------------------------------------------------
-- FAILS IF an admin (or any staff right) corrects the End of their own employee record
select is(pg_temp.edit(pg_temp.u(78), pg_temp.so(9918), 'admin', '{"hours_rendered":8,"edit_reason_code":"incorrect_soundoff_data"}'), 'own_record_locked', 'deny (#3342): an admin changing the End of their OWN record is refused');
select is(pg_temp.edit(pg_temp.u(79), pg_temp.so(9919), 'admin', '{"hours_rendered":8,"edit_reason_code":"incorrect_soundoff_data"}'), 'own_record_locked', 'deny (#3342): ... also after the window');
select is(pg_temp.edit(pg_temp.u(80), pg_temp.so(9920), 'admin', '{"hours_rendered":8,"edit_reason_code":"incorrect_soundoff_data"}'), 'own_record_locked', 'deny (#3342): ... for a LINKED login of the record');
select is(pg_temp.edit(pg_temp.u(8), pg_temp.so(9922), 'super-admin', '{"hours_rendered":8,"edit_reason_code":"duplicate_or_system_error"}'), 'own_record_locked', 'deny (#3342): a super admin retagging / correcting an End on their own record is refused');
-- an own-site SA owning the record: guard g(10) is u(2)'s own employee row
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values
  (pg_temp.so(9940), pg_temp.g(10), pg_temp.u(3), pg_temp.d(2), 'DS', 'start', clock_timestamp() - interval '8 hours 5 minutes', null),
  (pg_temp.so(9941), pg_temp.g(10), pg_temp.u(3), pg_temp.d(2), 'DS', 'end', clock_timestamp() - interval '5 minutes', 7.5);
select is(pg_temp.edit(pg_temp.u(2), pg_temp.so(9941), 'own-site', '{"hours_rendered":8,"edit_reason_code":"incorrect_soundoff_data"}'), 'own_record_locked', 'deny (#3342): an own-site SA correcting the End of their own record is refused');
-- FAILS IF the rule over-blocks: an independent SA / admin doing the same correction with a reason is fine
select is(pg_temp.edit(pg_temp.u(2), pg_temp.so(9923), 'own-site', '{"hours_rendered":8,"edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'allow (#3342): an independent own-site SA corrects an End with a reason');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9924), 'admin', '{"hours_rendered":8,"edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'allow (#3342): an independent admin corrects an End with a reason');

-- ---- staff: reason at the database boundary, pending reports first --------------------------------------------------------------------
-- FAILS IF a privileged material change reaches the table with no reason (the direct admin form and the retag send none unless they are made to)
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9925), 'admin', '{"hours_rendered":8}'), 'reason_required', 'deny (#3342): a material End change by staff with no edit_reason_code is refused');
select ok(pg_temp.hrs(25) = 7.5, 'deny (#3342): nothing was written');
-- FAILS IF staff change the hours under a report nobody has decided yet (the reviewer would judge figures that no longer match)
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9926), 'admin', '{"hours_rendered":8,"edit_reason_code":"incorrect_soundoff_data"}'), 'end_report_pending', 'deny (#3342): staff changing an End with a PENDING report is refused (decide the report first)');
select ok(pg_temp.hrs(26) = 12 and (select review_status = 'pending' and actual_hours = 12 and extension_hours = 4 from public.duty_extensions where soundoff_id = pg_temp.so(9926)), 'deny (#3342): the End and the pending report are untouched');
-- a decided report is history: the correction goes through and the report is left exactly as it was
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9927), 'admin', '{"hours_rendered":8,"edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'allow (#3342): staff correcting an End whose report is DECIDED');
select ok(pg_temp.hrs(27) = 8 and pg_temp.reports(27) = 1 and (select review_status = 'approved' and actual_hours = 12 and extension_hours = 4 from public.duty_extensions where soundoff_id = pg_temp.so(9927)), 'allow (#3342): the decided report is not deleted or edited (its stored figures stay, as today)');
-- FAILS IF the pending-report rule blocks edits that change nothing material (a reason-only note)
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9928), 'admin', '{"edit_reason_code":"other","edit_reason_detail":"note"}'), 'ok', 'allow (#3342): a reason-only edit with a pending report is not material');
-- a Start turned into another type re-anchors the End after it
select is(pg_temp.edit(pg_temp.u(78), pg_temp.so(9968), 'admin', '{"type":"day_off","edit_reason_code":"incorrect_soundoff_data"}'), 'own_record_locked', 'deny (#3342): the owner of the record cannot retype a Start that the End after it hangs on');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9980), 'admin', '{"type":"day_off","edit_reason_code":"incorrect_soundoff_data"}'), 'end_report_pending', 'deny (#3342): staff retyping a Start while the End after it has a PENDING report is refused');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9981), 'admin', '{"type":"day_off","edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'allow (#3342): ... and with no pending report on that End it goes through');

-- ---- a removed / retyped row re-anchors the End after it: that End's pending report is decided first (R1-B2) -------------------------------------
-- Start, End E1, End E2 (E2 carries a pending report): without E1 the End E2 would close the Start and keep a report that still says E2's own work date.
create function pg_temp.later_end(k int, ago interval, hrs numeric) returns void language plpgsql as $$
begin
  insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered)
  values (pg_temp.so(9400 + k), pg_temp.g(500 + k), pg_temp.u(60 + k), pg_temp.d(30), 'DS', 'end', clock_timestamp() - ago, hrs);
  insert into public.duty_extensions (guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours, review_status)
  values (pg_temp.g(500 + k), pg_temp.u(60 + k), pg_temp.d(30), pg_temp.so(9400 + k), (select (submitted_at at time zone 'Asia/Manila')::date from public.guard_soundoffs where id = pg_temp.so(9400 + k)), 8, 12, 4, 'pending');
end $$;
select pg_temp.mk(16, interval '20 minutes', 8);
select pg_temp.later_end(16, interval '1 minute', 12);
select pg_temp.mk(21, interval '20 minutes', 8);
select pg_temp.later_end(21, interval '1 minute', 12);
select pg_temp.mk(29, interval '20 minutes', 8);
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(9430), pg_temp.g(529), pg_temp.u(89), pg_temp.d(30), 'DS', 'day_off', clock_timestamp() - interval '10 minutes');
select pg_temp.later_end(29, interval '1 minute', 12);
-- FAILS IF staff delete the End BEFORE an End with a pending report: that End would then close the earlier Start (soundoff_work_date) while its report keeps the old work date
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(9916), 'admin', '[]'::jsonb, '{}'), 'end_report_pending', 'deny (R1-B2): staff deleting an End while the End after it has a PENDING report is refused');
select ok((select deleted_at is null from public.guard_soundoffs where id = pg_temp.so(9916)), 'deny (R1-B2): the earlier End is still live');
update public.duty_extensions set review_status = 'approved' where soundoff_id = pg_temp.so(9416);
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(9916), 'admin', '[]'::jsonb, '{}'), 'ok', 'allow (R1-B2): ... once that report is decided the delete goes through');
-- the same through the edit RPC: an End retyped re-anchors the End after it
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9921), 'admin', '{"type":"day_off","edit_reason_code":"incorrect_soundoff_data"}'), 'end_report_pending', 'deny (R1-B2): staff retyping an End while the End after it has a PENDING report is refused');
select ok((select type = 'end' from public.guard_soundoffs where id = pg_temp.so(9921)), 'deny (R1-B2): the retyped End is unchanged');
update public.duty_extensions set review_status = 'approved' where soundoff_id = pg_temp.so(9421);
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9921), 'admin', '{"type":"day_off","edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'allow (R1-B2): ... once that report is decided the retype goes through');
-- a day-off made a Start is neither a material End change nor a Start retyped, yet the End after it now hangs on it
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9430), 'admin', '{"type":"start","edit_reason_code":"incorrect_soundoff_data"}'), 'end_report_pending', 'deny (R1-B2): staff turning a day-off into a Start while the End after it has a PENDING report is refused');
select ok((select type = 'day_off' from public.guard_soundoffs where id = pg_temp.so(9430)), 'deny (R1-B2): the day-off is unchanged');
update public.duty_extensions set review_status = 'approved' where soundoff_id = pg_temp.so(9429);
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(9430), 'admin', '{"type":"start","edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'allow (R1-B2): ... once that report is decided it goes through');

-- ---- the End the removed row re-anchors: only when the anchor really changes (soundoff_work_date: an End hangs on the latest live Start with no live End between, else on its own date) ----
-- Guards 540-546, post d(30), staff = the independent admin u(1). Times are relative to clock_timestamp() so nothing depends on the transaction start.
insert into public.employees (id, employee_type, full_name, guard_code) select pg_temp.g(500 + k), 'guard', 'LW orphan End Guard ' || k, 'N3342-' || k from generate_series(40, 46) k;
create function pg_temp.oe(k int, n int, typ text, ago interval, p_pending text default null) returns void language plpgsql as $$
begin
  insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered)
  values (pg_temp.so(8000 + (k - 40) * 10 + n), pg_temp.g(500 + k), pg_temp.u(61), pg_temp.d(30), 'DS', typ, clock_timestamp() - ago, case when typ = 'end' then 12 end);
  if p_pending is not null then
    insert into public.duty_extensions (guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours, review_status)
    values (pg_temp.g(500 + k), pg_temp.u(61), pg_temp.d(30), pg_temp.so(8000 + (k - 40) * 10 + n),
            (select (submitted_at at time zone 'Asia/Manila')::date from public.guard_soundoffs where id = pg_temp.so(8000 + (k - 40) * 10 + n)), 8, 12, 4, p_pending);
  end if;
end $$;
-- guard 540: orphan End E1 (no Start before it), later End E2 with a pending report
select pg_temp.oe(40, 1, 'end', interval '3 hours');
select pg_temp.oe(40, 2, 'end', interval '1 hour', 'pending');
-- guard 541: the same shape, for the edit RPC
select pg_temp.oe(41, 1, 'end', interval '3 hours');
select pg_temp.oe(41, 2, 'end', interval '1 hour', 'pending');
-- guard 542: Start S, End E1, End E2 (pending): E1 gone makes E2 close S
select pg_temp.oe(42, 0, 'start', interval '6 hours');
select pg_temp.oe(42, 1, 'end', interval '3 hours');
select pg_temp.oe(42, 2, 'end', interval '1 hour', 'pending');
-- guard 543: orphan End E1 with its OWN pending report, later End E2 without one
select pg_temp.oe(43, 1, 'end', interval '3 hours', 'pending');
select pg_temp.oe(43, 2, 'end', interval '1 hour');
-- guard 544: Start S whose next instant is an End with a pending report
select pg_temp.oe(44, 0, 'start', interval '3 hours');
select pg_temp.oe(44, 2, 'end', interval '1 hour', 'pending');
-- guard 545: a day-off (no Start before it) later made an End, End E2 (pending) after it
select pg_temp.oe(45, 1, 'day_off', interval '3 hours');
select pg_temp.oe(45, 2, 'end', interval '1 hour', 'pending');
-- guard 546: Start S, day-off, End E2 (pending): the day-off made an End would close S before E2
select pg_temp.oe(46, 0, 'start', interval '6 hours');
select pg_temp.oe(46, 1, 'day_off', interval '3 hours');
select pg_temp.oe(46, 2, 'end', interval '1 hour', 'pending');
-- FAILS IF removing an orphan End is refused because of an unrelated pending report on the later End (E2 hangs on its own date with or without E1: nothing re-anchors)
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(8001), 'admin', '[]'::jsonb, '{}'), 'ok', 'allow (#180): staff deleting an orphan End is not blocked by a pending report on the End after it');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(8011), 'admin', '{"type":"day_off","edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'allow (#180): staff retyping an orphan End to a day-off is not blocked by a pending report on the End after it');
-- FAILS IF the narrowing hides a real re-anchor: with a Start before it, removing E1 makes E2 close that Start
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(8021), 'admin', '[]'::jsonb, '{}'), 'end_report_pending', 'deny (#180): staff deleting an End that has a Start before it while the End after it has a PENDING report is refused');
-- FAILS IF the End's own pending report stops blocking its removal
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(8031), 'admin', '[]'::jsonb, '{}'), 'end_report_pending', 'deny (#180): staff deleting an orphan End with its OWN pending report is still refused');
-- FAILS IF a Start stops re-anchoring the End after it
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(8040), 'admin', '[]'::jsonb, '{}'), 'end_report_pending', 'deny (#180): staff deleting a Start whose next instant is an End with a PENDING report is still refused');
-- a day-off made an End: no Start before it means nothing is re-anchored; with a Start before it the End after it would close that Start earlier
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(8051), 'admin', '{"type":"end","hours_rendered":8,"edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'allow (#180): staff turning an orphan day-off into an End is not blocked by a pending report on the End after it');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(8061), 'admin', '{"type":"end","hours_rendered":8,"edit_reason_code":"incorrect_soundoff_data"}'), 'end_report_pending', 'deny (#180): staff turning a day-off into an End after a Start while the End after it has a PENDING report is refused');

-- R1-S1: an earlier Start that is already CLOSED by another End, and exact same-instant ties (fixed timestamps, so the ties are exact). Guards 547-554, same post d(30).
-- Layout: S = Start, E0 = the End that closes it, X = the End removed or retyped, L = the later End carrying a PENDING report.
insert into public.employees (id, employee_type, full_name, guard_code) select pg_temp.g(500 + k), 'guard', 'LW orphan End Guard ' || k, 'N3342-' || k from generate_series(47, 54) k;
create function pg_temp.oe2(k int, n int, typ text, at_ts timestamptz, p_pending boolean default false) returns void language plpgsql as $$
begin
  insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered)
  values (pg_temp.so(8000 + (k - 40) * 10 + n), pg_temp.g(500 + k), pg_temp.u(61), pg_temp.d(30), 'DS', typ, at_ts, case when typ = 'end' then 12 end);
  if p_pending then
    insert into public.duty_extensions (guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours, review_status)
    values (pg_temp.g(500 + k), pg_temp.u(61), pg_temp.d(30), pg_temp.so(8000 + (k - 40) * 10 + n),
            (select (submitted_at at time zone 'Asia/Manila')::date from public.guard_soundoffs where id = pg_temp.so(8000 + (k - 40) * 10 + n)), 8, 12, 4, 'pending');
  end if;
end $$;
-- guards 547 / 548: S 10 Jun 08:00, E0 10 Jun 16:00 (closes S), X 11 Jun 08:00, L 11 Jun 16:00 pending
select pg_temp.oe2(k, 0, 'start', '2026-06-10 08:00+08') from generate_series(47, 48) k;
select pg_temp.oe2(k, 3, 'end', '2026-06-10 16:00+08') from generate_series(47, 48) k;
select pg_temp.oe2(k, 1, 'end', '2026-06-11 08:00+08') from generate_series(47, 48) k;
select pg_temp.oe2(k, 2, 'end', '2026-06-11 16:00+08', true) from generate_series(47, 48) k;
-- guards 549 / 550: open Start S0 8 h before X, a second Start at X's own instant, X End, L End 8 h later (pending)
select pg_temp.oe2(k, 0, 'start', '2026-06-10 00:00+08') from generate_series(49, 50) k;
select pg_temp.oe2(k, 3, 'start', '2026-06-10 08:00+08') from generate_series(49, 50) k;
select pg_temp.oe2(k, 1, 'end', '2026-06-10 08:00+08') from generate_series(49, 50) k;
select pg_temp.oe2(k, 2, 'end', '2026-06-10 16:00+08', true) from generate_series(49, 50) k;
-- guards 551 / 552: open Start S, X End and a second End X2 at X's own instant (X2 closes S either way), L End 8 h later (pending)
select pg_temp.oe2(k, 0, 'start', '2026-06-10 00:00+08') from generate_series(51, 52) k;
select pg_temp.oe2(k, 1, 'end', '2026-06-10 08:00+08') from generate_series(51, 52) k;
select pg_temp.oe2(k, 3, 'end', '2026-06-10 08:00+08') from generate_series(51, 52) k;
select pg_temp.oe2(k, 2, 'end', '2026-06-10 16:00+08', true) from generate_series(51, 52) k;
-- guards 553 / 554: Start S and End E0 at the SAME instant (E0 does not close S), X End 8 h later, L End 8 h after that (pending): X still shields L from S
select pg_temp.oe2(k, 0, 'start', '2026-06-10 00:00+08') from generate_series(53, 54) k;
select pg_temp.oe2(k, 3, 'end', '2026-06-10 00:00+08') from generate_series(53, 54) k;
select pg_temp.oe2(k, 1, 'end', '2026-06-10 08:00+08') from generate_series(53, 54) k;
select pg_temp.oe2(k, 2, 'end', '2026-06-10 16:00+08', true) from generate_series(53, 54) k;
-- FAILS IF every earlier Start is treated as open: real guards all have earlier Start / End pairs, and the orphan rule would never apply to them
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(8071), 'admin', '[]'::jsonb, '{}'), 'ok', 'allow (#180): staff deleting an End whose earlier Start is already closed by another End is not blocked by a pending report on the End after it');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(8081), 'admin', '{"type":"day_off","edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'allow (#180): ... and the same for retyping that End to a day-off');
-- FAILS IF a Start at the End's own instant is read as re-anchored by the End (soundoff_work_date compares strictly: that Start anchors the later End either way)
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(8091), 'admin', '[]'::jsonb, '{}'), 'ok', 'allow (#180): staff deleting an End tied with a Start at its own instant is not blocked by a pending report on the End after it');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(8101), 'admin', '{"type":"day_off","edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'allow (#180): ... and the same for retyping it to a day-off');
-- FAILS IF a second End at the removed End's own instant stops counting as closing the earlier Start (a strict instead of an inclusive comparison)
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(8111), 'admin', '[]'::jsonb, '{}'), 'ok', 'allow (#180): staff deleting an End while another End at its own instant still closes the earlier Start is not blocked by a pending report on the End after it');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(8121), 'admin', '{"type":"day_off","edit_reason_code":"incorrect_soundoff_data"}'), 'ok', 'allow (#180): ... and the same for retyping it to a day-off');
-- FAILS IF an End at the SAME instant as the earlier Start is read as closing it (the End must be strictly later): X removed would leave L closing S, so the pending report decides first
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(8131), 'admin', '[]'::jsonb, '{}'), 'end_report_pending', 'deny (#180): staff deleting an End whose earlier Start only has an End at the very same instant is still refused while the End after it has a PENDING report');
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(8141), 'admin', '{"type":"day_off","edit_reason_code":"incorrect_soundoff_data"}'), 'end_report_pending', 'deny (#180): ... and the same for retyping it to a day-off');

-- ---- trash ------------------------------------------------------------------------------------------------------------------------------
-- FAILS IF a guard can still delete (and refile) their own End, which would restart the 30 minutes and dodge the lock
select is(pg_temp.trash(pg_temp.u(92), pg_temp.so(9932), 'own-report', '[]'::jsonb, '{}'), 'end_locked', 'deny (#3342): there is no own delete of an End, even inside the window');
select ok((select deleted_at is null from public.guard_soundoffs where id = pg_temp.so(9932)), 'deny (#3342): the End is still live');
select is(pg_temp.trash(pg_temp.u(78), pg_temp.so(9918), 'admin', '[]'::jsonb, '{}'), 'own_record_locked', 'deny (#3342): an admin deleting the End of their own record is refused');
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(9933), 'admin', '[]'::jsonb, '{}'), 'ok', 'allow (#3342): an independent admin deletes an End (control)');
-- FAILS IF the no-own-End-delete rule is sidestepped by deleting the Start the End hangs on (the End would re-anchor and re-price)
select is(pg_temp.trash(pg_temp.u(94), pg_temp.so(9984), 'own-report', '[]'::jsonb, '{}'), 'start_has_end', 'deny (#3342): a guard cannot delete a Start while an End follows it');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (pg_temp.so(9985), pg_temp.g(535), pg_temp.u(95), pg_temp.d(30), 'DS', 'start', clock_timestamp() - interval '1 hour');
-- FAILS IF the new rule over-blocks a guard deleting an open Start with no End after it
select is(pg_temp.trash(pg_temp.u(95), pg_temp.so(9985), 'own-report', '[]'::jsonb, '{}'), 'ok', 'allow (#3342): a guard deletes an open Start (no End after it)');
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(9986), 'admin', '[]'::jsonb, '{}'), 'ok', 'allow (#3342): an independent admin deletes a Start whose End has no report');
-- FAILS IF staff delete under a pending report, or bulk Trash leaves an open Start (the Start skipped, then its End deleted)
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(9987), 'admin', '[]'::jsonb, '{}'), 'end_report_pending', 'deny (#3342): staff deleting a Start whose End has a PENDING report is refused');
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(9938), 'admin', '[]'::jsonb, '{}'), 'end_report_pending', 'deny (#3342): staff deleting an End with a PENDING report is refused (so the pair stays together)');
select ok((select count(*) = 0 from public.guard_soundoffs where id in (pg_temp.so(9987), pg_temp.so(9938)) and deleted_at is not null) and pg_temp.reports(37) = 1 and pg_temp.reports(38) = 1, 'deny (#3342): nothing was deleted and both reports remain');
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(9939), 'admin', '[]'::jsonb, '{}'), 'ok', 'allow (#3342): staff deleting an End whose report is DECIDED (history) goes through');

-- ---- the judge helper: one row per edge, so filing and editing cannot disagree; privileges ---------------------------------------------
select is((select kind from public.end_report_judge(pg_temp.g(501), pg_temp.d(30), 'DS', 10, now())), 'extension', 'judge (#3342): hours over the prescribed are an extension');
select is((select kind from public.end_report_judge(pg_temp.g(501), pg_temp.d(30), 'DS', 6, now())), 'undertime', 'judge (#3342): hours under the prescribed are an undertime');
select is((select kind from public.end_report_judge(pg_temp.g(501), pg_temp.d(30), 'DS', 8, now())), null, 'judge (#3342): the prescribed hours owe nothing');
select is((select kind from public.end_report_judge(pg_temp.g(501), pg_temp.d(30), 'DS', null, now())), null, 'judge (#3342): no hours owe nothing');
select is((select kind from public.end_report_judge(pg_temp.g(501), pg_temp.d(2), 'DS', 10, now())), null, 'judge (#3342): a post that prescribes nothing owes nothing (why the store can never be cleared)');
select is((select prescribed from public.end_report_judge(pg_temp.g(501), pg_temp.d(30), 'DS', 10, now())), 8::numeric, 'judge (#3342): the prescribed figure is the post''s');
select ok(not has_function_privilege('authenticated', 'public.end_report_judge(uuid, uuid, text, numeric, timestamptz)', 'EXECUTE') and not has_function_privilege('anon', 'public.end_report_judge(uuid, uuid, text, numeric, timestamptz)', 'EXECUTE')
      and not has_function_privilege('public', 'public.end_report_judge(uuid, uuid, text, numeric, timestamptz)', 'EXECUTE') and has_function_privilege('service_role', 'public.end_report_judge(uuid, uuid, text, numeric, timestamptz)', 'EXECUTE'),
      'deny (#3342): the judge helper runs for service_role only (a session cannot probe a guard''s prescribed hours through it)');
select ok(not has_function_privilege('authenticated', 'public.end_report_file(public.guard_soundoffs, date, numeric, text, text, boolean)', 'EXECUTE') and not has_function_privilege('anon', 'public.end_report_file(public.guard_soundoffs, date, numeric, text, text, boolean)', 'EXECUTE')
      and not has_function_privilege('public', 'public.end_report_file(public.guard_soundoffs, date, numeric, text, text, boolean)', 'EXECUTE') and has_function_privilege('service_role', 'public.end_report_file(public.guard_soundoffs, date, numeric, text, text, boolean)', 'EXECUTE'),
      'deny (#3342): the report-filing helper is not reachable by a session (it would file a report for any End)');
select ok(not has_function_privilege('authenticated', 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)', 'EXECUTE')
      and has_function_privilege('service_role', 'public.edit_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, jsonb, date[], date)', 'EXECUTE') and has_function_privilege('service_role', 'public.trash_guard_soundoff_locked(uuid, uuid, text, jsonb, jsonb, jsonb, date[], text, text, text)', 'EXECUTE'),
      'deny (#3342): both restated RPCs keep service_role-only EXECUTE');
alter table public.guard_soundoffs enable trigger guard_soundoffs_derive_filed_on_behalf_trg;

-- ====================================================================================================================================
-- #170 + #3554 (20270219100500): the own-record End lock reaches the remaining writers (duplicate tools, Trash restore, admin back-fill), and a guard's second own Start on a work date that already has an End is
-- refused unless the first stint (inside its 30-minute window, no report) is explicitly replaced. Synthetic ids under their own prefix (35540000-...). Everything rolls back.
-- ====================================================================================================================================
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
create function pg_temp.tu(n int) returns uuid language sql immutable as $$ select ('35540000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid $$;
create function pg_temp.tg(n int) returns uuid language sql immutable as $$ select ('35540000-0000-4000-8000-000000e0' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.ts(n int) returns uuid language sql immutable as $$ select ('35540000-0000-4000-8000-00000050' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.td(n int) returns uuid language sql immutable as $$ select ('35540000-0000-4000-8000-000000d0' || lpad(n::text, 4, '0'))::uuid $$;
insert into public.detachments (id, name, area, city, start_date) values (pg_temp.td(1), 'pgTAP 3554 post', 'NCR', 'Pgtap City', '2025-01-01');
insert into auth.users (id, email, aud, role) select pg_temp.tu(n), 'pgtap-3554-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 99) n;
update public.profiles set roles = array['guard'], status = 'active' where id in (select pg_temp.tu(n) from generate_series(1, 99) n);
-- super admins: 2 (independent), 10 (owns record 10), 13 (linked login of record 12), 20, 30, 40; admins: 5 (independent staff), 50, 53
update public.profiles set roles = array['super_admin'], status = 'active' where id in (pg_temp.tu(2), pg_temp.tu(10), pg_temp.tu(13), pg_temp.tu(20), pg_temp.tu(30), pg_temp.tu(40));
update public.profiles set roles = array['admin'], status = 'active' where id in (pg_temp.tu(5), pg_temp.tu(50), pg_temp.tu(53));
-- record k is owned by login k (a record per login, ids below 60); record 12 also has the linked login 13; record 52 is owned by guard login 52 with the admin login 53 linked
insert into public.employees (id, employee_type, full_name, guard_code, user_id) select pg_temp.tg(n), 'guard', 'P3554 Guard ' || n, 'P3554-' || n, pg_temp.tu(n) from generate_series(1, 99) n where n <> 13 and n <> 53;
update public.employees set linked_user_ids = array[pg_temp.tu(13)] where id = pg_temp.tg(12);
update public.employees set linked_user_ids = array[pg_temp.tu(53)] where id = pg_temp.tg(52);
-- the helper rows: p_n = row number; the guard's own login filed them
create function pg_temp.row3554(p_n int, p_g int, p_type text, p_at timestamptz, p_by int default null) returns void language sql as $$
  insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered)
  values (pg_temp.ts(p_n), pg_temp.tg(p_g), pg_temp.tu(coalesce(p_by, p_g)), pg_temp.td(1), 'DS', p_type, p_at, case when p_type = 'end' then 4 end) $$;
create function pg_temp.live_so(p_n int) returns boolean language sql as $$ select deleted_at is null from public.guard_soundoffs where id = pg_temp.so(p_n) $$;
create function pg_temp.live(p_n int) returns boolean language sql as $$ select deleted_at is null from public.guard_soundoffs where id = pg_temp.ts(p_n) $$;

-- ---- #170 duplicate tools: soundoff_delete_duplicate_copy ---------------------------------------------------------------------
select pg_temp.row3554(1, 10, 'end', '2026-12-01 18:00:00+08'); select pg_temp.row3554(2, 10, 'end', '2026-12-01 18:00:20+08');       -- copies on the super admin's own record
select pg_temp.row3554(3, 12, 'end', '2026-12-01 18:00:00+08'); select pg_temp.row3554(4, 12, 'end', '2026-12-01 18:00:20+08');       -- copies on a record whose linked login is a super admin
select pg_temp.row3554(5, 11, 'end', '2026-12-01 18:00:00+08'); select pg_temp.row3554(6, 11, 'end', '2026-12-01 18:00:20+08');       -- copies on somebody else's record
-- FAILS IF a super admin can still delete a copy of an End on their OWN record with the duplicates tool (the hole #170 closes: the End's hours walk out of the lock)
select is(public.soundoff_delete_duplicate_copy('guard', pg_temp.ts(1), pg_temp.tu(10)), 'own_record_locked', 'deny (#170): a super admin cannot delete a duplicate copy of an End on their own record');
select ok(pg_temp.live(1) and pg_temp.live(2), 'deny (#170): both copies of the own record are still live');
-- FAILS IF the lock only reads user_id: a login LINKED to the record (employees.linked_user_ids) is the same person
select is(public.soundoff_delete_duplicate_copy('guard', pg_temp.ts(3), pg_temp.tu(13)), 'own_record_locked', 'deny (#170): a super admin who is a LINKED login of the record cannot delete a duplicate copy either');
-- FAILS IF the lock is over-wide and the tool stops working for the independent super admin (the duplicates page would be dead)
select is(public.soundoff_delete_duplicate_copy('guard', pg_temp.ts(5), pg_temp.tu(2)), 'deleted', 'allow (#170): an independent super admin deletes a duplicate copy on someone else''s record');

-- ---- soundoff_keep_earliest_delete_rest -------------------------------------------------------------------------------------------
select pg_temp.row3554(11, 20, 'end', '2026-12-02 18:00:00+08'); select pg_temp.row3554(12, 20, 'end', '2026-12-02 18:00:10+08'); select pg_temp.row3554(13, 20, 'end', '2026-12-02 18:00:20+08');
select pg_temp.row3554(14, 21, 'end', '2026-12-02 18:00:00+08'); select pg_temp.row3554(15, 21, 'end', '2026-12-02 18:00:10+08'); select pg_temp.row3554(16, 21, 'end', '2026-12-02 18:00:20+08');
-- FAILS IF "keep earliest, delete the rest" can still remove Ends of the actor's own record
select is((public.soundoff_keep_earliest_delete_rest('guard', pg_temp.ts(11), array[pg_temp.ts(12), pg_temp.ts(13)], pg_temp.tu(20)))->>'status', 'own_record_locked', 'deny (#170): keep-earliest on the actor''s own record is refused');
select ok(pg_temp.live(11) and pg_temp.live(12) and pg_temp.live(13), 'deny (#170): nothing of the own record was deleted by keep-earliest');
select is((public.soundoff_keep_earliest_delete_rest('guard', pg_temp.ts(14), array[pg_temp.ts(15), pg_temp.ts(16)], pg_temp.tu(2)))->>'status', 'ok', 'allow (#170): an independent super admin keeps the earliest and deletes the rest on someone else''s record');
select ok(pg_temp.live(14) and not pg_temp.live(15) and not pg_temp.live(16), 'allow (#170): the keeper stays, the two other copies are in Trash');

-- ---- soundoff_delete_quick_repeats ----------------------------------------------------------------------------------------------
select pg_temp.row3554(21, 30, 'end', '2026-12-03 18:00:00+08'); select pg_temp.row3554(22, 30, 'end', '2026-12-03 18:00:10+08');
select pg_temp.row3554(23, 31, 'end', '2026-12-03 18:00:00+08'); select pg_temp.row3554(24, 31, 'end', '2026-12-03 18:00:10+08');
-- FAILS IF the bulk quick-repeat tool deletes an End on the actor's own record (it skips the group; the app counts it as skipped)
select is((select count(*)::int from public.soundoff_delete_quick_repeats(array[pg_temp.ts(21), pg_temp.ts(22)], pg_temp.tu(30), 60)), 0, 'deny (#170): quick repeats of the actor''s own record are skipped, none returned');
select ok(pg_temp.live(21) and pg_temp.live(22), 'deny (#170): both own-record repeats are still live');
select is((select count(*)::int from public.soundoff_delete_quick_repeats(array[pg_temp.ts(23), pg_temp.ts(24)], pg_temp.tu(2), 60)), 1, 'allow (#170): an independent super admin deletes the quick repeat on someone else''s record');

-- ---- restore_guard_soundoff_locked -------------------------------------------------------------------------------------------------
select pg_temp.row3554(31, 40, 'end', '2026-12-04 18:00:00+08');                                    -- trashed End on the super admin's own record
select pg_temp.row3554(32, 40, 'start', '2026-12-05 08:00:00+08'); select pg_temp.row3554(33, 40, 'end', '2026-12-05 16:00:00+08');   -- trashed Start with a LIVE End after it
select pg_temp.row3554(34, 40, 'start', '2026-12-06 08:00:00+08');                                  -- trashed Start with nothing after it
select pg_temp.row3554(35, 41, 'end', '2026-12-04 18:00:00+08');                                    -- trashed End on somebody else's record
update public.guard_soundoffs set deleted_at = now(), deleted_by = pg_temp.tu(2) where id in (pg_temp.ts(31), pg_temp.ts(32), pg_temp.ts(34), pg_temp.ts(35));
-- FAILS IF a super admin can restore an End of their own record from Trash (the lock leaks through Restore)
select is((public.restore_guard_soundoff_locked(pg_temp.tu(40), pg_temp.ts(31), null, null))->>'status', 'own_record_locked', 'deny (#170): restoring an End on the actor''s own record is refused');
select ok(not pg_temp.live(31), 'deny (#170): the End stays in Trash');
-- FAILS IF a restored Start re-anchors (and re-prices) a later End of the actor's own record
select is((public.restore_guard_soundoff_locked(pg_temp.tu(40), pg_temp.ts(32), null, null))->>'status', 'own_record_locked', 'deny (#170): restoring a Start that would pair with a later End on the actor''s own record is refused');
-- FAILS IF the rule is over-wide: a Start with no End after it is not an End edit
select is((public.restore_guard_soundoff_locked(pg_temp.tu(40), pg_temp.ts(34), null, null))->>'status', 'ok', 'allow (#170): restoring a Start with no End after it on the actor''s own record still works');
select is((public.restore_guard_soundoff_locked(pg_temp.tu(2), pg_temp.ts(35), null, null))->>'status', 'ok', 'allow (#170): an independent super admin restores an End on someone else''s record');

-- ---- staff back-fill on one's own record (#3224) --------------------------------------------------------------------------------------
create function pg_temp.backfill(p_n int, p_g int) returns text language sql as $$
  select format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf, edit_reason_code)
                    values (%L, %L, current_setting('test.actor')::uuid, %L, 'DS', 'start', '2026-12-01 12:00:00+08', true, 'incorrect_soundoff_data') $q$, pg_temp.ts(p_n), pg_temp.tg(p_g), pg_temp.td(1)) $$;
select set_config('test.actor', pg_temp.tu(50)::text, false);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(50), 'role', 'authenticated')::text, true);
-- FAILS IF an admin can still back-fill a Start on their own record (the exemption the app had and the database did not refuse)
select throws_ok(pg_temp.backfill(41, 50), '42501', 'soundoff_self_backfill_refused', 'deny (#170): an admin cannot back-fill a Start on their own record');
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, filed_on_behalf, edit_reason_code, hours_rendered)
                             values (%L, %L, %L, %L, 'DS', 'end', '2026-12-01 20:00:00+08', true, 'incorrect_soundoff_data', 8) $q$, pg_temp.ts(42), pg_temp.tg(50), pg_temp.tu(50), pg_temp.td(1)),
  '42501', 'soundoff_self_backfill_refused', 'deny (#170): nor an End');
-- FAILS IF the rule is over-wide and an admin can no longer back-fill a colleague's record
select lives_ok(pg_temp.backfill(43, 51), 'allow (#170): the same admin back-fills a Start on someone else''s record');
select lives_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '5 seconds') $q$, pg_temp.ts(44), pg_temp.tg(50), pg_temp.tu(50), pg_temp.td(1)),
  'allow (#170): an admin''s own plain filing (own time, no back-fill marker) on their own record is unchanged');
reset role;
select set_config('request.jwt.claims', '', true);
select set_config('test.actor', pg_temp.tu(53)::text, false);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(53), 'role', 'authenticated')::text, true);
-- FAILS IF only the user_id login is judged: the admin is a LINKED login of record 52
select throws_ok(pg_temp.backfill(45, 52), '42501', 'soundoff_self_backfill_refused', 'deny (#170): an admin who is a linked login of the record cannot back-fill it');
-- FAILS IF an admin can post a back-dated Start on their own record straight to the table with no marker (the refusal then depends on a marker the caller chooses to send; record 52 has no open Start, so only the filing-time window can refuse it)
select throws_ok(format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', '2026-12-01 12:00:00+08') $q$, pg_temp.ts(46), pg_temp.tg(52), pg_temp.tu(53), pg_temp.td(1)),
  '42501', 'soundoff_filing_time_refused', 'deny (R1-F1): an admin''s own back-dated Start with no marker is refused by the filing-time window');
reset role;
select set_config('request.jwt.claims', '', true);

-- ---- grants ------------------------------------------------------------------------------------------------------------------------
select ok(not has_function_privilege('authenticated', 'public.soundoff_own_end_blocked(uuid, uuid, uuid[])', 'EXECUTE') and not has_function_privilege('anon', 'public.soundoff_own_end_blocked(uuid, uuid, uuid[])', 'EXECUTE')
          and has_function_privilege('service_role', 'public.soundoff_own_end_blocked(uuid, uuid, uuid[])', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.guard_soundoffs_replace_day(public.guard_soundoffs)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.restore_guard_soundoff_locked(uuid, uuid, text, text)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.restore_guard_soundoff_locked(uuid, uuid, text, text)', 'EXECUTE'),
  'deny (#170): the new helpers and the restated restore are not executable by a session role; service_role keeps EXECUTE');

-- ---- #3554: a second own Start on a work date that already has an End -------------------------------------------------------------
-- Guard k (record 60+k, login 60+k) filed Start (PHT 00:00:01 today) + End (p_ago before now, at least 00:00:02), 4 h, no prescribed hours at the post, so no report is owed. A first stint on today's PHT date keeps the test independent of the hour it runs at.
create function pg_temp.day0() returns timestamptz language sql stable as $$ select ((now() at time zone 'Asia/Manila')::date::text || ' 00:00:00+08')::timestamptz $$;
create function pg_temp.early() returns boolean language sql stable as $$ select clock_timestamp() - pg_temp.day0() < interval '35 minutes' $$;
create function pg_temp.mk3554(k int, p_ago interval, p_end_by int default null) returns void language sql as $$
  select pg_temp.row3554(7000 + k, 60 + k, 'start', pg_temp.day0() + interval '1 second');
  select pg_temp.row3554(7100 + k, 60 + k, 'end', greatest(clock_timestamp() - p_ago, pg_temp.day0() + interval '2 seconds'), p_end_by) $$;
create function pg_temp.start3554(k int) returns text language sql as $$
  select format($q$ insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values (%L, %L, %L, %L, 'DS', 'start', now() - interval '5 seconds') $q$,
    pg_temp.ts(7200 + k), pg_temp.tg(60 + k), pg_temp.tu(60 + k), pg_temp.td(1)) $$;
-- the confirmation the dialog would hold: 'end-id[,start-id]@version', the version read from the End row as it is now (a row that is not there reads as an empty End)
create function pg_temp.hdr3554(p_end uuid, p_start uuid default null) returns text language sql security definer as $$
  select json_build_object('x-ew-replace-day', p_end::text || coalesce(',' || p_start::text, '')
           || '@' || md5(coalesce((select e.hours_rendered::text from public.guard_soundoffs e where e.id = p_end), '') || '|' || coalesce((select extract(epoch from e.updated_at)::text from public.guard_soundoffs e where e.id = p_end), '')))::text $$;
select pg_temp.mk3554(1, interval '5 minutes');
select pg_temp.mk3554(2, interval '5 minutes');
select pg_temp.mk3554(3, interval '5 minutes');
select pg_temp.mk3554(4, interval '40 minutes');
select pg_temp.mk3554(5, interval '5 minutes');
select pg_temp.mk3554(6, interval '5 minutes');
select pg_temp.mk3554(7, interval '5 minutes', 5);            -- the End was filed by staff (login 5, an admin), so the row is on behalf
select pg_temp.mk3554(9, interval '5 minutes');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values (pg_temp.ts(7119), pg_temp.tg(69), pg_temp.tu(69), pg_temp.td(1), 'DS', 'end', pg_temp.day0() + interval '3 seconds', 2);   -- a second End on the same work date
insert into public.duty_extensions (guard_id, submitted_by, detachment_id, soundoff_id, work_date, prescribed_hours, actual_hours, extension_hours, review_status)
  select pg_temp.tg(60 + k), pg_temp.tu(60 + k), pg_temp.td(1), pg_temp.ts(7100 + k), (now() at time zone 'Asia/Manila')::date, 8, 12, 4, st from (values (5, 'pending'), (6, 'approved')) v(k, st);
-- guard 8: the first stint belongs to YESTERDAY (a different work date)
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values
  (pg_temp.ts(7008), pg_temp.tg(68), pg_temp.tu(68), pg_temp.td(1), 'DS', 'start', pg_temp.day0() - interval '20 hours', null),
  (pg_temp.ts(7108), pg_temp.tg(68), pg_temp.tu(68), pg_temp.td(1), 'DS', 'end', pg_temp.day0() - interval '16 hours', 4);
select ok((select count(*) = 1 from public.dtr_entries where guard_id = pg_temp.tg(61) and work_date = (now() at time zone 'Asia/Manila')::date and time_out is not null), 'fixture (#3554): the first stint of guard 1 owns a closed DTR cell today');

-- guard 1: in window, no report. Without the confirmation the Start is refused and the first stint stays whole.
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(61), 'role', 'authenticated')::text, true);
-- FAILS IF a second own Start on a day that already has an End still lands silently (the DTR End branch would then overwrite the first stint's hours: the #3554 loss)
select throws_ok(pg_temp.start3554(1), 'EWS04', 'end_replace_day_confirm', 'deny (#3554): a second own Start on a work date with a fresh own End asks for the confirmation');
reset role;
select set_config('request.jwt.claims', '', true);
select ok(pg_temp.live(7001) and pg_temp.live(7101) and not exists (select 1 from public.guard_soundoffs where id = pg_temp.ts(7201))
          and (select time_out is not null from public.dtr_entries where guard_id = pg_temp.tg(61) and work_date = (now() at time zone 'Asia/Manila')::date),
  'deny (#3554): the refused Start left the first Start, End and DTR cell untouched');
-- with the confirmation naming that End
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(61), 'role', 'authenticated')::text, true);
select set_config('request.headers', pg_temp.hdr3554(pg_temp.ts(7101), pg_temp.ts(7001)), true);
-- FAILS IF the confirmed replacement does not land, or lands without erasing the first stint (two stints on one DTR day)
select lives_ok(pg_temp.start3554(1), 'allow (#3554): the same Start with x-ew-replace-day naming the End and its Start is accepted');
reset role;
select set_config('request.jwt.claims', '', true);
select set_config('request.headers', '', true);
select ok(not pg_temp.live(7001) and not pg_temp.live(7101) and pg_temp.live(7201), 'allow (#3554): the first Start and End are in Trash, the new Start is live');
select ok((select count(*) = 1 from public.audit_log where action = 'soundoff.soft_delete' and resource_id = pg_temp.ts(7101)::text and actor_id = pg_temp.tu(61)), 'allow (#3554): the erase is audit-logged like other trash writes');
select ok((select abs(extract(epoch from d.time_in - s.submitted_at)) < 1 and d.time_out is null from public.dtr_entries d, public.guard_soundoffs s
            where d.guard_id = pg_temp.tg(61) and d.work_date = (now() at time zone 'Asia/Manila')::date and s.id = pg_temp.ts(7201)),
  'allow (#3554): the day''s DTR cell is rebuilt from the new Start only (no time_out left over from the first stint)');

-- guard 2: a wrong or old confirmation (the Start of the first stint, a random id) is not a confirmation
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(62), 'role', 'authenticated')::text, true);
select set_config('request.headers', pg_temp.hdr3554(pg_temp.ts(7002)), true);
-- FAILS IF any header value confirms the erase (a stale tab confirming a different End)
select throws_ok(pg_temp.start3554(2), 'EWS04', 'end_replace_day_confirm', 'deny (#3554): a confirmation that names another row is refused');
select set_config('request.headers', pg_temp.hdr3554('00000000-0000-4000-8000-000000000001'), true);
select throws_ok(pg_temp.start3554(2), 'EWS04', 'end_replace_day_confirm', 'deny (#3554): a confirmation with an unknown id is refused');
reset role;
select set_config('request.jwt.claims', '', true);
select set_config('request.headers', '', true);
select ok(pg_temp.live(7002) and pg_temp.live(7102), 'deny (#3554): nothing was erased by a wrong confirmation');

-- guard 4: the End is 40 minutes old (window over); guards 5 / 6: a pending / an approved report is linked; guard 7: staff filed the End; guard 9: two Ends on the day
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(64), 'role', 'authenticated')::text, true);
select set_config('request.headers', pg_temp.hdr3554(pg_temp.ts(7104)), true);
-- FAILS IF the 30-minute own-edit window is not respected: an old End can still be erased by a confirmation
select case when pg_temp.early() then skip('PHT day too young for a 40-minute-old End on today''s date', 1)
            else throws_ok(pg_temp.start3554(4), 'EWS04', 'day_already_ended', 'deny (#3554): the window is over: refused even with the confirmation') end;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(65), 'role', 'authenticated')::text, true);
select set_config('request.headers', pg_temp.hdr3554(pg_temp.ts(7105)), true);
-- FAILS IF a linked report (any status) is orphaned by the erase
select throws_ok(pg_temp.start3554(5), 'EWS04', 'day_already_ended', 'deny (#3554): a pending report is linked to the End: refused even with the confirmation');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(66), 'role', 'authenticated')::text, true);
select set_config('request.headers', pg_temp.hdr3554(pg_temp.ts(7106)), true);
select throws_ok(pg_temp.start3554(6), 'EWS04', 'day_already_ended', 'deny (#3554): a decided report is linked to the End: refused even with the confirmation');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(67), 'role', 'authenticated')::text, true);
select set_config('request.headers', pg_temp.hdr3554(pg_temp.ts(7107)), true);
-- FAILS IF the guard can erase an End that staff filed for them
select throws_ok(pg_temp.start3554(7), 'EWS04', 'day_already_ended', 'deny (#3554): the End was filed by staff: refused even with the confirmation');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(69), 'role', 'authenticated')::text, true);
select set_config('request.headers', pg_temp.hdr3554(pg_temp.ts(7109)), true);
select throws_ok(pg_temp.start3554(9), 'EWS04', 'day_already_ended', 'deny (#3554): two Ends on the day: refused, nothing is guessed');
-- guard 8: the End belongs to yesterday: the Start is a different work date and is unaffected
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(68), 'role', 'authenticated')::text, true);
select set_config('request.headers', '', true);
-- FAILS IF the rule reaches past its work date and blocks tomorrow's normal Start
select lives_ok(pg_temp.start3554(8), 'allow (#3554): a Start on a different work date than the End is unaffected');
reset role;
select set_config('request.jwt.claims', '', true);
select set_config('request.headers', '', true);
select ok(pg_temp.live(7004) and pg_temp.live(7104) and pg_temp.live(7005) and pg_temp.live(7105) and pg_temp.live(7006) and pg_temp.live(7106) and pg_temp.live(7007) and pg_temp.live(7107)
          and pg_temp.live(7008) and pg_temp.live(7108) and pg_temp.live(7009) and pg_temp.live(7109) and pg_temp.live(7119), 'deny (#3554): no first stint was erased by a refused Start, nor by the Start on a different day');

-- ---- R1-B1: the erase must not rewrite a neighbouring cell that is confirmed or in a closed payroll period -----------------------------
-- guard 10 (record 70): today's first stint plus yesterday's closed duty, whose cell the neighbourhood rebuild would delete and recreate
select pg_temp.mk3554(10, interval '5 minutes');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values
  (pg_temp.ts(7410), pg_temp.tg(70), pg_temp.tu(70), pg_temp.td(1), 'DS', 'start', pg_temp.day0() - interval '20 hours', null),
  (pg_temp.ts(7510), pg_temp.tg(70), pg_temp.tu(70), pg_temp.td(1), 'DS', 'end', pg_temp.day0() - interval '16 hours', 4);
update public.dtr_entries set confirmed_by = pg_temp.tu(2), confirmed_at = now() where guard_id = pg_temp.tg(70) and work_date = (now() at time zone 'Asia/Manila')::date - 1;
select ok((select count(*) = 1 from public.dtr_entries where guard_id = pg_temp.tg(70) and work_date = (now() at time zone 'Asia/Manila')::date - 1 and confirmed_at is not null), 'fixture (R1-B1): yesterday''s cell of guard 10 is confirmed');
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(70), 'role', 'authenticated')::text, true);
select set_config('request.headers', pg_temp.hdr3554(pg_temp.ts(7110), pg_temp.ts(7010)), true);
-- FAILS IF a confirmed second Start rebuilds yesterday's cell: the confirmation is lost and its audit rows are deleted with the cell
select throws_ok(pg_temp.start3554(10), 'EWS04', 'day_already_ended', 'deny (R1-B1): a neighbouring cell is confirmed: the Start is refused even with the confirmation');
reset role;
select set_config('request.jwt.claims', '', true);
select set_config('request.headers', '', true);
select ok(pg_temp.live(7010) and pg_temp.live(7110) and pg_temp.live(7410) and pg_temp.live(7510) and not exists (select 1 from public.guard_soundoffs where id = pg_temp.ts(7210))
          and (select count(*) = 1 from public.dtr_entries where guard_id = pg_temp.tg(70) and work_date = (now() at time zone 'Asia/Manila')::date - 1 and confirmed_at is not null),
  'deny (R1-B1): nothing was erased and yesterday''s confirmed cell is intact');
update public.dtr_entries set confirmed_by = null, confirmed_at = null where guard_id = pg_temp.tg(70) and work_date = (now() at time zone 'Asia/Manila')::date - 1;
-- R2-B2 / #313: confirmed, then unconfirmed: the cell reads as not confirmed and its confirmation history (audit rows) is still there. Since #204 (20270305100000) that history survives the rebuild and is re-attached
-- to the rebuilt cell, so it is no longer a reason to refuse the second Start (the old rule refused it because "the audit rows go with a deleted cell"). The confirmed-cell and closed-period refusals above and below stay.
select ok((select count(*) >= 2 from public.dtr_confirmation_audit a join public.dtr_entries d on d.id = a.dtr_entry_id where d.guard_id = pg_temp.tg(70) and d.work_date = (now() at time zone 'Asia/Manila')::date - 1),
  'fixture (R2-B2): yesterday''s cell of guard 10 has confirmed and unconfirmed history');
select set_config('t.audit70', (select count(*)::text from public.dtr_confirmation_audit a join public.dtr_entries d on d.id = a.dtr_entry_id where d.guard_id = pg_temp.tg(70)), true);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(70), 'role', 'authenticated')::text, true);
select set_config('request.headers', pg_temp.hdr3554(pg_temp.ts(7110), pg_temp.ts(7010)), true);
-- FAILS IF a neighbouring cell that was confirmed once (and is unconfirmed now, in an open period) still refuses the guard's second Start with day_already_ended just because it has history rows (#313)
select lives_ok(pg_temp.start3554(10), 'allow (#313): a neighbouring cell with confirmation history that is not confirmed now no longer refuses the second Start');
reset role;
select set_config('request.jwt.claims', '', true);
select set_config('request.headers', '', true);
select ok(not pg_temp.live(7010) and not pg_temp.live(7110) and pg_temp.live(7210), 'allow (#313): the first stint is in Trash, the new Start is live');
-- FAILS IF the rebuild the Start fires loses the neighbouring cell's confirmation history (the reason the old rule gave): every row is still there, linked to the rebuilt cell
select ok((select count(*)::text from public.dtr_confirmation_audit a join public.dtr_entries d on d.id = a.dtr_entry_id where d.guard_id = pg_temp.tg(70)) = current_setting('t.audit70')
          and (select count(*) >= 2 from public.dtr_confirmation_audit where guard_id = pg_temp.tg(70) and dtr_entry_id is not null),
  'allow (#313): the confirmation history of the rebuilt neighbouring cell is still there and linked to the rebuilt cell');

-- guard 12 (record 72): yesterday's cell is in a CLOSED payroll period (the detachment gets a batch only from here on)
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day) values ('35540000-0000-4000-8000-0000000b0001', 9903, 1, 15, 16, 20);
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status) values
  ('PGTAP-3554-P1', (now() at time zone 'Asia/Manila')::date - 6, (now() at time zone 'Asia/Manila')::date - 1, '35540000-0000-4000-8000-0000000b0001', 'closed');
select pg_temp.mk3554(12, interval '5 minutes');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values
  (pg_temp.ts(7412), pg_temp.tg(72), pg_temp.tu(72), pg_temp.td(1), 'DS', 'start', pg_temp.day0() - interval '20 hours', null),
  (pg_temp.ts(7512), pg_temp.tg(72), pg_temp.tu(72), pg_temp.td(1), 'DS', 'end', pg_temp.day0() - interval '16 hours', 4);
update public.detachments set batch_id = '35540000-0000-4000-8000-0000000b0001' where id = pg_temp.td(1);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(72), 'role', 'authenticated')::text, true);
select set_config('request.headers', pg_temp.hdr3554(pg_temp.ts(7112), pg_temp.ts(7012)), true);
-- FAILS IF the erase rebuilds a cell of a closed payroll period (the trash RPC refuses that for a non-admin)
select throws_ok(pg_temp.start3554(12), 'EWS04', 'day_already_ended', 'deny (R1-B1): a neighbouring cell is in a closed payroll period: the Start is refused even with the confirmation');
reset role;
select set_config('request.jwt.claims', '', true);
select set_config('request.headers', '', true);
select ok(pg_temp.live(7012) and pg_temp.live(7112) and pg_temp.live(7412) and pg_temp.live(7512), 'deny (R1-B1): nothing was erased in the closed-period case');

-- ---- R1-B2: the confirmation is bound to the Start it showed ------------------------------------------------------------------------
-- guard 11 (record 71): staff back-fill a Start between the guard's own Start and End, after the dialog opened
select pg_temp.mk3554(11, interval '5 minutes');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at)
  select pg_temp.ts(7311), pg_temp.tg(71), pg_temp.tu(5), pg_temp.td(1), 'DS', 'start', e.submitted_at - interval '100 milliseconds' from public.guard_soundoffs e where e.id = pg_temp.ts(7111);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(71), 'role', 'authenticated')::text, true);
-- FAILS IF a confirmation naming only the End (or the End and a Start that is no longer the one it closes) still erases whatever Start is there now
select set_config('request.headers', pg_temp.hdr3554(pg_temp.ts(7111)), true);
select throws_ok(pg_temp.start3554(11), 'EWS04', 'end_replace_day_confirm', 'deny (R1-B2): a confirmation that names only the End is refused when a Start closes under it');
select set_config('request.headers', pg_temp.hdr3554(pg_temp.ts(7111), pg_temp.ts(7011)), true);
select throws_ok(pg_temp.start3554(11), 'EWS04', 'end_replace_day_confirm', 'deny (R1-B2): a confirmation naming the old Start is refused once another Start closes under the End');
-- FAILS IF the guard's own Start is left open by the erase: two open Starts (the new one and the first)
select set_config('request.headers', pg_temp.hdr3554(pg_temp.ts(7111), pg_temp.ts(7311)), true);
select throws_ok(pg_temp.start3554(11), 'EWS04', 'day_already_ended', 'deny (R1-B2): the erase would leave the guard''s own Start open: refused and undone');
reset role;
select set_config('request.jwt.claims', '', true);
select set_config('request.headers', '', true);
select ok(pg_temp.live(7011) and pg_temp.live(7111) and pg_temp.live(7311) and not exists (select 1 from public.guard_soundoffs where id = pg_temp.ts(7211)), 'deny (R1-B2): nothing was erased and no new Start landed');

-- ---- R2-B1: the confirmation is bound to the End's content the dialog showed ------------------------------------------------------
-- guard 13 (record 73): staff correct the End's hours after the dialog opened (the same row ids, a different duty)
select pg_temp.mk3554(13, interval '5 minutes');
select set_config('t.tok13', pg_temp.hdr3554(pg_temp.ts(7113), pg_temp.ts(7013)), true);      -- the confirmation the dialog issued for the 4-hour End
update public.guard_soundoffs set hours_rendered = 10, updated_at = now() where id = pg_temp.ts(7113);
select set_config('request.headers', current_setting('t.tok13'), true);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(73), 'role', 'authenticated')::text, true);
-- FAILS IF a confirmation given for the old figures still erases the End after staff corrected it: the guard never saw the new hours
select throws_ok(pg_temp.start3554(13), 'EWS04', 'end_replace_day_confirm', 'deny (R2-B1): a confirmation issued before the End was corrected is refused and asked again');
reset role;
select set_config('request.jwt.claims', '', true);
select set_config('request.headers', '', true);
select ok(pg_temp.live(7013) and pg_temp.live(7113) and not exists (select 1 from public.guard_soundoffs where id = pg_temp.ts(7213))
          and (select hours_rendered = 10 from public.guard_soundoffs where id = pg_temp.ts(7113)), 'deny (R2-B1): nothing was erased and the corrected hours are intact');
select set_config('request.headers', pg_temp.hdr3554(pg_temp.ts(7113), pg_temp.ts(7013)), true);
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.tu(73), 'role', 'authenticated')::text, true);
-- FAILS IF the re-asked confirmation (the current figures) can no longer be given
select lives_ok(pg_temp.start3554(13), 'allow (R2-B1): the confirmation issued for the corrected End is accepted');
reset role;
select set_config('request.jwt.claims', '', true);
select set_config('request.headers', '', true);
select ok(not pg_temp.live(7013) and not pg_temp.live(7113) and pg_temp.live(7213), 'allow (R2-B1): the first stint is in Trash, the new Start is live');

-- ====================================================================================================================================
-- #187 (20270305100100): restoring a trashed Start / End re-anchors the End at the first later live Start / End instant, so it meets trash's pending-report rule. Guards 555-557, post d(30), the independent
-- super admin u(8) restores; staff u(1) trashes. Dates are fixed (S and L fall on different PHT dates: L's report carries L's own work date).
-- ====================================================================================================================================
insert into public.employees (id, employee_type, full_name, guard_code) select pg_temp.g(500 + k), 'guard', 'LW restore Guard ' || k, 'RSTR-' || k from generate_series(55, 57) k;
-- guards 555 / 556: Start S 10 Jun 08:00, End X 10 Jun 16:00 (closes S), End L 11 Jun 16:00 (pending, anchored on its own date because X closes S)
select pg_temp.oe2(k, 0, 'start', '2026-06-10 08:00+08') from generate_series(55, 56) k;
select pg_temp.oe2(k, 1, 'end', '2026-06-10 16:00+08') from generate_series(55, 56) k;
select pg_temp.oe2(k, 2, 'end', '2026-06-11 16:00+08', true) from generate_series(55, 56) k;
-- guard 557: Start S 10 Jun 08:00 (in Trash), live Start S2 10 Jun 12:00, End L 11 Jun 16:00 (pending): the first live instant after S is a Start
select pg_temp.oe2(57, 0, 'start', '2026-06-10 08:00+08');
select pg_temp.oe2(57, 1, 'start', '2026-06-10 12:00+08');
select pg_temp.oe2(57, 2, 'end', '2026-06-11 16:00+08', true);
update public.guard_soundoffs set deleted_at = now(), deleted_by = pg_temp.u(1) where id = pg_temp.so(8170);
-- the #187 sequence: (1) trash S (X has no pending report), (2) trash X (an orphan now: allowed), (3) restore S
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(8150), 'admin', '[]'::jsonb, '{}'), 'ok', 'fixture (#187): staff trash the Start S (the End X after it has no pending report)');
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(8151), 'admin', '[]'::jsonb, '{}'), 'ok', 'fixture (#187): staff trash the End X, now an orphan (the #180 rule lets it go despite L''s pending report)');
-- FAILS IF a super admin's Restore brings S back under L while L's report is still pending: L would hang on S's date but its pending report keeps L's own work date and prescribed hours
select is((public.restore_guard_soundoff_locked(pg_temp.u(8), pg_temp.so(8150), null, null))->>'status', 'end_report_pending', 'deny (#187): restoring the Start whose first later live instant is an End with a PENDING report is refused');
select ok(not pg_temp.live_so(8150) and not pg_temp.live_so(8151), 'deny (#187): S and X stay in Trash after the refusal');
-- FAILS IF Restore refuses an orphan End that cannot move L (no live Start before X): L keeps its own work date with or without X, so the trashed End could never come back while L's report is pending (R1-B3)
select is((public.restore_guard_soundoff_locked(pg_temp.u(8), pg_temp.so(8151), null, null))->>'status', 'ok', 'allow (#187): restoring the orphan End X (S still in Trash) is not blocked by the pending report on L');
select ok(pg_temp.live_so(8151), 'allow (#187): X is live again');
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(8160), 'admin', '[]'::jsonb, '{}'), 'ok', 'fixture (#187): the same sequence on guard 556, step 1');
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(8161), 'admin', '[]'::jsonb, '{}'), 'ok', 'fixture (#187): the same sequence on guard 556, step 2');
update public.duty_extensions set review_status = 'approved' where soundoff_id = pg_temp.so(8162);
-- FAILS IF the refusal is over-wide and a DECIDED report (history) keeps blocking Restore forever
select is((public.restore_guard_soundoff_locked(pg_temp.u(8), pg_temp.so(8160), null, null))->>'status', 'ok', 'allow (#187): the same Restore goes through once the report on L is decided');
select ok(pg_temp.live_so(8160), 'allow (#187): S is live again');
-- FAILS IF the check looks past the first later instant: S2 (a Start) is the first live instant after S, so L's pending report is not re-anchored by S
select is((public.restore_guard_soundoff_locked(pg_temp.u(8), pg_temp.so(8170), null, null))->>'status', 'ok', 'allow (#187): restoring a Start whose first later live instant is another Start is not blocked by a pending report on a later End');
select ok(pg_temp.live_so(8170), 'allow (#187): that Start is live again');

-- ====================================================================================================================================
-- #204 (20270305100000): the confirmation history of a guard-day survives a rebuild of its cell. rederive_dtr_cell (a sound-off trash, restore, retime or hours edit) DELETEs the soundoff-derived cell and replays it,
-- which INSERTs a NEW row; the audit rows used to go with the old one (ON DELETE CASCADE). Guards 800-804 (each a day-off on 2026-07-20, built by the sound-off trigger, then confirmed / unconfirmed with a plain UPDATE).
-- ====================================================================================================================================
insert into public.employees (id, employee_type, full_name, guard_code, store_id)
  select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n, '27700000-0000-4000-8000-0000000a0002' from generate_series(800, 804) n;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at)
  select pg_temp.so(7800 + n), pg_temp.g(n), pg_temp.u(3), pg_temp.d(2), null, 'day_off', '2026-07-20 09:00+08' from generate_series(800, 804) n;
-- guard 800: confirmed, then unconfirmed (two audit rows); guard 801: still CONFIRMED; guard 802: confirmed, then its cell is deleted for good; guard 803: confirmed (employee delete arm); 304 untouched control
update public.dtr_entries set confirmed_by = pg_temp.u(1), confirmed_at = now() where guard_id in (pg_temp.g(800), pg_temp.g(801), pg_temp.g(802), pg_temp.g(803)) and work_date = '2026-07-20';
update public.dtr_entries set confirmed_by = null, confirmed_at = null where guard_id = pg_temp.g(800) and work_date = '2026-07-20';
select set_config('t.cell800', (select id::text from public.dtr_entries where guard_id = pg_temp.g(800) and work_date = '2026-07-20'), true);
select set_config('t.cell801', (select id::text from public.dtr_entries where guard_id = pg_temp.g(801) and work_date = '2026-07-20'), true);
select ok((select count(*) = 5 from public.dtr_entries where guard_id in (select pg_temp.g(n) from generate_series(800, 804) n) and work_date = '2026-07-20' and source = 'soundoff')
          and (select count(*) = 2 from public.dtr_confirmation_audit where dtr_entry_id = current_setting('t.cell800')::uuid)
          and (select count(*) = 1 from public.dtr_confirmation_audit where dtr_entry_id = current_setting('t.cell801')::uuid and action = 'confirmed'),
  'fixture (#204): five sound-off cells; guard 800 holds confirmed + unconfirmed history, guard 801 one confirmed row');
select public.rederive_dtr_cell(pg_temp.g(800), '2026-07-20'), public.rederive_dtr_cell(pg_temp.g(801), '2026-07-20');
-- FAILS IF the rebuild did not really replace the cell (a vacuous test): the new row must carry a new id
select ok((select id <> current_setting('t.cell800')::uuid from public.dtr_entries where guard_id = pg_temp.g(800) and work_date = '2026-07-20')
          and (select id <> current_setting('t.cell801')::uuid from public.dtr_entries where guard_id = pg_temp.g(801) and work_date = '2026-07-20'),
  'fixture (#204): the rebuild gave both cells a new id');
-- FAILS IF a sound-off trash / restore / edit that rebuilds a cell wipes who confirmed and unconfirmed that guard-day (the audit rows used to be deleted with the old cell)
select ok((select count(*) = 2 and count(*) filter (where a.action = 'confirmed') = 1 and count(*) filter (where a.action = 'unconfirmed') = 1
             from public.dtr_confirmation_audit a join public.dtr_entries d on d.id = a.dtr_entry_id where d.guard_id = pg_temp.g(800) and d.work_date = '2026-07-20'),
  'rebuild keeps history (#204): a confirmed-then-unconfirmed guard-day still has both audit rows after the cell was rebuilt, and they point at the NEW cell');
-- FAILS IF rebuilding a CONFIRMED cell leaves the surviving history ending on 'confirmed' while the new cell is unconfirmed
select ok((select confirmed_at is null and confirmed_by is null from public.dtr_entries where guard_id = pg_temp.g(801) and work_date = '2026-07-20')
          and (select count(*) filter (where a.action = 'confirmed') = 1 and count(*) filter (where a.action = 'unconfirmed') = 1
                 from public.dtr_confirmation_audit a join public.dtr_entries d on d.id = a.dtr_entry_id where d.guard_id = pg_temp.g(801) and d.work_date = '2026-07-20')
          and (select a.detachment_id = d.detachment_id and a.recorded_detachment_id = d.detachment_id
                 from public.dtr_confirmation_audit a join public.dtr_entries d on d.id = a.dtr_entry_id where d.guard_id = pg_temp.g(801) and a.action = 'unconfirmed'),
  'rebuild of a confirmed cell (#204): the new cell is unconfirmed and the history gained an unconfirmed row at the removed cell''s site, linked to the new cell');
-- FAILS IF a cell deleted for good drops its history (rows must survive with no cell, still naming the guard and the day)
delete from public.dtr_entries where guard_id = pg_temp.g(802) and work_date = '2026-07-20';
select ok((select count(*) = 2 and count(*) filter (where action = 'confirmed') = 1 and count(*) filter (where action = 'unconfirmed') = 1 and bool_and(dtr_entry_id is null)
             from public.dtr_confirmation_audit where guard_id = pg_temp.g(802) and work_date = '2026-07-20'),
  'deleted cell keeps history (#204): the confirmed row and the closing unconfirmed row survive with dtr_entry_id NULL and the guard set');
-- FAILS IF deleting an employee is blocked by the cell-delete trigger writing an audit row for a guard that is going away (the old CASCADE removed the history silently)
select lives_ok($q$ delete from public.employees where id = pg_temp.g(803) $q$, 'employee delete (#204): an employee with a confirmed cell can still be deleted');
select ok(not exists (select 1 from public.dtr_confirmation_audit where guard_id = pg_temp.g(803)) and not exists (select 1 from public.dtr_entries where guard_id = pg_temp.g(803)),
  'employee delete (#204): the guard''s cells and their history are gone with the employee');
-- the control: an unconfirmed, never-confirmed cell that is rebuilt writes no history at all
select public.rederive_dtr_cell(pg_temp.g(804), '2026-07-20');
select ok(not exists (select 1 from public.dtr_confirmation_audit where guard_id = pg_temp.g(804)), 'control (#204): rebuilding a never-confirmed cell writes no audit row');


-- ====================================================================================================================================
-- #305 (20270307100000): the SA cover-up review of a guard-day survives a rebuild of its cell. rederive_dtr_cell DELETEs the sound-off cell and replays it; the review used to be deleted with the old cell (ON DELETE CASCADE).
-- Guards 810-814 (each a day-off cell on 2026-07-21 built by the sound-off trigger). A review on a non-worked cell cannot be created through the guard trigger, so the fixtures are written in replica mode
-- (the guard-day trigger is ENABLE ALWAYS and still fills guard_id / work_date); the rebuilds then run as an ordinary session.
-- ====================================================================================================================================
insert into public.employees (id, employee_type, full_name, guard_code, store_id)
  select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n, '27700000-0000-4000-8000-0000000a0002' from generate_series(810, 814) n;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at)
  select pg_temp.so(7800 + n), pg_temp.g(n), pg_temp.u(3), pg_temp.d(2), null, 'day_off', '2026-07-21 09:00+08' from generate_series(810, 814) n;
select set_config('t.cell810', (select id::text from public.dtr_entries where guard_id = pg_temp.g(810) and work_date = '2026-07-21'), true);
set local session_replication_role = replica;
-- 810: a review stamped at a site other than its cell's (d1), written with a forged guard / date; 811: deleted for good then rebuilt; 812: employee delete; 813: UPDATE keeps the guard-day
insert into public.sa_coverup_reviews (dtr_entry_id, pay_status, notes, recorded_detachment_id, guard_id, work_date)
  select id, 'needs_adjustment', 'note', '27700000-0000-4000-8000-0000000d0001', pg_temp.g(814), '2000-01-01'
    from public.dtr_entries where guard_id in (select pg_temp.g(n) from generate_series(810, 813) n) and work_date = '2026-07-21';
set local session_replication_role = origin;
-- FAILS IF a payload value is trusted: a review attached to a forged guard-day would be re-linked to the wrong cell by the rebuild trigger
select ok((select count(*) = 4 and bool_and(r.guard_id = d.guard_id and r.work_date = d.work_date) from public.sa_coverup_reviews r join public.dtr_entries d on d.id = r.dtr_entry_id where d.guard_id in (select pg_temp.g(n) from generate_series(810, 813) n)),
  'fixture (#305): four reviews; guard_id / work_date come from the cell whatever the payload said');
-- FAILS IF an edit can move a review to another guard-day (the re-link would then attach it to a different cell)
update public.sa_coverup_reviews set guard_id = pg_temp.g(814), work_date = '2000-01-01', notes = 'edited' where dtr_entry_id = current_setting('t.cell810')::uuid;
select ok((select guard_id = pg_temp.g(810) and work_date = '2026-07-21' and notes = 'edited' from public.sa_coverup_reviews where dtr_entry_id = current_setting('t.cell810')::uuid),
  'review keeps its guard-day (#305): an UPDATE changes the note but never the guard or the work date');
select public.rederive_dtr_cell(pg_temp.g(810), '2026-07-21');
-- FAILS IF the rebuild did not really replace the cell (a vacuous test)
select ok((select id <> current_setting('t.cell810')::uuid from public.dtr_entries where guard_id = pg_temp.g(810) and work_date = '2026-07-21'), 'fixture (#305): the rebuild gave the cell a new id');
-- FAILS IF a sound-off trash / restore / edit that rebuilds a cell deletes the SA's cover-up review (the old ON DELETE CASCADE), or the re-link raises on a cell that is not worked
select ok((select count(*) = 1 and bool_and(r.dtr_entry_id = d.id and r.notes = 'edited' and r.pay_status = 'needs_adjustment' and d.status = 'day_off')
             from public.sa_coverup_reviews r join public.dtr_entries d on d.guard_id = r.guard_id and d.work_date = r.work_date where r.guard_id = pg_temp.g(810)),
  'rebuild keeps the review (#305): the review of a rebuilt guard-day is attached to the NEW cell, with its note and pay status');
-- FAILS IF the re-link re-stamps the site: a cell rebuilt at another site would hand the old site's review to the new site's readers (#2968)
select ok((select recorded_detachment_id = '27700000-0000-4000-8000-0000000d0001' from public.sa_coverup_reviews where guard_id = pg_temp.g(810)), 'rebuild keeps the review site (#305): recorded_detachment_id is not touched by the re-link');
-- FAILS IF the app's upsert (setCoverupReview: INSERT ... ON CONFLICT (dtr_entry_id) DO UPDATE) stops resolving because dtr_entry_id lost its non-partial unique constraint, or inserts a second review for the guard-day
select lives_ok($q$ insert into public.sa_coverup_reviews (dtr_entry_id, pay_status, notes) select id, 'resolved', 'upserted' from public.dtr_entries where guard_id = pg_temp.g(810) and work_date = '2026-07-21'
                      on conflict (dtr_entry_id) do update set pay_status = excluded.pay_status, notes = excluded.notes $q$, 'upsert shape (#305): ON CONFLICT (dtr_entry_id) DO UPDATE still works after the rebuild');
select ok((select count(*) = 1 and bool_and(pay_status = 'resolved' and notes = 'upserted') from public.sa_coverup_reviews where guard_id = pg_temp.g(810)), 'upsert shape (#305): the upsert edited the one review of the guard-day');
-- FAILS IF a cell deleted for good drops its review (it must survive with no cell, still naming the guard and the day), or the later cell does not take it back
delete from public.dtr_entries where guard_id = pg_temp.g(811) and work_date = '2026-07-21';
select ok((select count(*) = 1 and bool_and(dtr_entry_id is null and work_date = '2026-07-21') from public.sa_coverup_reviews where guard_id = pg_temp.g(811)), 'deleted cell keeps the review (#305): dtr_entry_id is NULL, the guard and the day are set');
select public.rederive_dtr_cell(pg_temp.g(811), '2026-07-21');
select ok((select count(*) = 1 and bool_and(r.dtr_entry_id = d.id) from public.sa_coverup_reviews r join public.dtr_entries d on d.guard_id = r.guard_id and d.work_date = r.work_date where r.guard_id = pg_temp.g(811)),
  're-attach (#305): the next cell of the guard-day takes the orphaned review back');
-- FAILS IF deleting an employee is blocked by (or leaves) the review (guard_id cascades like dtr_entries.guard_id)
select lives_ok($q$ delete from public.employees where id = pg_temp.g(812) $q$, 'employee delete (#305): an employee with a review can still be deleted');
select ok(not exists (select 1 from public.sa_coverup_reviews where guard_id = pg_temp.g(812)), 'employee delete (#305): the review goes with the employee');
-- FAILS IF a review can be written with no cell at all (nothing could ever re-attach it, and no guard-day would be named)
select throws_ok($q$ insert into public.sa_coverup_reviews (dtr_entry_id, pay_status) values (null, 'resolved') $q$, '23502', null, 'no cell, no review (#305): a review needs a cell to take its guard-day from');

-- the #312 block below builds its own guards 810-814
delete from public.employees where id in (select pg_temp.g(n) from generate_series(810, 814) n);

-- ====================================================================================================================================
-- #312 (20270307100200): the confirmation history row a rebuild writes names the STAFF MEMBER the service-role RPC acted for (p_actor), not NULL = "system". Guards 810-814 (a confirmed
-- day-off cell each on 2026-07-21): 810 trash, 811 edit, 812 session + setting, 813 neither, 814 a setting that is not a uuid.
-- ====================================================================================================================================
insert into public.employees (id, employee_type, full_name, guard_code, store_id)
  select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n, '27700000-0000-4000-8000-0000000a0002' from generate_series(810, 814) n;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at)
  select pg_temp.so(7800 + n), pg_temp.g(n), pg_temp.u(3), pg_temp.d(2), null, 'day_off', '2026-07-21 09:00+08' from generate_series(810, 814) n;
-- the confirmer is u(5): neither the acting staff member (u(1) / u(8)) nor the session users below, so p_actor cannot be mistaken for the previous confirmer
update public.dtr_entries set confirmed_by = pg_temp.u(5), confirmed_at = now() where guard_id in (select pg_temp.g(n) from generate_series(810, 814) n) and work_date = '2026-07-21';
select ok((select count(*) = 5 from public.dtr_entries where guard_id in (select pg_temp.g(n) from generate_series(810, 814) n) and work_date = '2026-07-21' and confirmed_at is not null),
  'fixture (#312): five confirmed sound-off cells');
-- FAILS IF a staff member's service-role trash that rebuilds a confirmed cell leaves the closing history row with actor_id NULL ("system"): the RPC knew p_actor but the trigger read only auth.uid()
select is(pg_temp.trash(pg_temp.u(1), pg_temp.so(8610), 'admin', pg_temp.cells(pg_temp.d(2), '2026-07-21'), array['2026-07-21'::date]), 'ok', 'fixture (#312): the service-role trash applies');
select ok((select count(*) = 1 and bool_and(actor_id = pg_temp.u(1)) from public.dtr_confirmation_audit where guard_id = pg_temp.g(810) and action = 'unconfirmed'),
  'actor kept (#312): the unconfirmed row a service-role trash wrote names p_actor, not NULL');
-- FAILS IF the setting outlives the write: a later statement of the same transaction (or pooled connection) would be credited to this actor
select ok(coalesce(current_setting('ew.actor', true), '') = '', 'actor cleared (#312): ew.actor is empty again after the RPC returned');
-- FAILS IF the edit path (row UPDATE, then the DMC un-confirm UPDATE) leaves its history rows without the actor
select is(pg_temp.edit(pg_temp.u(1), pg_temp.so(8611), 'admin', '{"edit_reason_code":"forgot"}', '[]', '2026-07-21'), 'ok', 'fixture (#312): the service-role edit with an un-confirm date applies');
select ok((select count(*) >= 1 and bool_and(actor_id = pg_temp.u(1)) from public.dtr_confirmation_audit where guard_id = pg_temp.g(811) and action = 'unconfirmed')
          and coalesce(current_setting('ew.actor', true), '') = '',
  'actor kept (#312): the unconfirmed rows a service-role edit wrote name p_actor, and ew.actor is cleared again');
-- the four other service-role writers (restore, duplicate copy, keep earliest, quick repeats): a confirmed Start-only cell each (guards 820-823, 2026-07-22), rebuilt by the RPC with u(8) (super admin) as p_actor
insert into public.employees (id, employee_type, full_name, guard_code, store_id)
  select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n, '27700000-0000-4000-8000-0000000a0002' from generate_series(820, 823) n;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, hours_rendered, type, submitted_at)
  select pg_temp.so(7900 + n), pg_temp.g(n), pg_temp.u(3), pg_temp.d(2), 'DS', null, 'start', '2026-07-22 08:00+08' from generate_series(820, 823) n;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, hours_rendered, type, submitted_at) values
  (pg_temp.so(8820), pg_temp.g(820), pg_temp.u(3), pg_temp.d(2), 'DS', 9, 'end', '2026-07-22 17:00+08'),
  (pg_temp.so(8821), pg_temp.g(821), pg_temp.u(3), pg_temp.d(2), 'DS', 9, 'end', '2026-07-22 17:00+08'),
  (pg_temp.so(8822), pg_temp.g(821), pg_temp.u(3), pg_temp.d(2), 'DS', 9, 'end', '2026-07-22 17:00:20+08'),
  (pg_temp.so(8823), pg_temp.g(822), pg_temp.u(3), pg_temp.d(2), 'DS', 9, 'end', '2026-07-22 17:00+08'),
  (pg_temp.so(8824), pg_temp.g(822), pg_temp.u(3), pg_temp.d(2), 'DS', 9, 'end', '2026-07-22 17:00:10+08'),
  (pg_temp.so(8825), pg_temp.g(822), pg_temp.u(3), pg_temp.d(2), 'DS', 9, 'end', '2026-07-22 17:00:20+08'),
  (pg_temp.so(8826), pg_temp.g(823), pg_temp.u(3), pg_temp.d(2), 'DS', 9, 'end', '2026-07-22 17:00+08'),
  (pg_temp.so(8827), pg_temp.g(823), pg_temp.u(3), pg_temp.d(2), 'DS', 9, 'end', '2026-07-22 17:00:10+08');
-- guard 820's End goes to Trash first, so the restore is what rebuilds the (then confirmed) cell
update public.guard_soundoffs set deleted_at = now(), deleted_by = pg_temp.u(8) where id = pg_temp.so(8820);
update public.dtr_entries set confirmed_by = pg_temp.u(5), confirmed_at = now() where guard_id in (select pg_temp.g(n) from generate_series(820, 823) n) and work_date = '2026-07-22';
select ok((select count(*) = 4 from public.dtr_entries where guard_id in (select pg_temp.g(n) from generate_series(820, 823) n) and work_date = '2026-07-22' and confirmed_by = pg_temp.u(5)),
  'fixture (#312): four more confirmed sound-off cells (confirmer u(5))');
-- FAILS IF Restore sets or clears ew.actor in the wrong place: the unconfirmed row would name the previous confirmer / nobody (the migration only checks that the two lines exist)
select is((public.restore_guard_soundoff_locked(pg_temp.u(8), pg_temp.so(8820), null, null))->>'status', 'ok', 'fixture (#312): the restore applies');
select ok((select count(*) >= 1 and bool_and(actor_id = pg_temp.u(8)) from public.dtr_confirmation_audit where guard_id = pg_temp.g(820) and action = 'unconfirmed') and coalesce(current_setting('ew.actor', true), '') = '',
  'actor kept (#312): the unconfirmed row a restore wrote names p_actor, and ew.actor is cleared again');
-- FAILS IF the single duplicate-copy delete rebuilds the cell with the setting not yet set (or already cleared)
select is(public.soundoff_delete_duplicate_copy('guard', pg_temp.so(8822), pg_temp.u(8)), 'deleted', 'fixture (#312): the duplicate copy is deleted');
select ok((select count(*) >= 1 and bool_and(actor_id = pg_temp.u(8)) from public.dtr_confirmation_audit where guard_id = pg_temp.g(821) and action = 'unconfirmed') and coalesce(current_setting('ew.actor', true), '') = '',
  'actor kept (#312): the unconfirmed row a duplicate-copy delete wrote names p_actor, and ew.actor is cleared again');
-- FAILS IF keep-earliest (set before its CTE UPDATE, cleared when the guard branch ends) loses the actor or leaves the setting behind
select is((public.soundoff_keep_earliest_delete_rest('guard', pg_temp.so(8823), array[pg_temp.so(8824), pg_temp.so(8825)], pg_temp.u(8)))->>'status', 'ok', 'fixture (#312): keep-earliest deletes the rest');
select ok((select count(*) >= 1 and bool_and(actor_id = pg_temp.u(8)) from public.dtr_confirmation_audit where guard_id = pg_temp.g(822) and action = 'unconfirmed') and coalesce(current_setting('ew.actor', true), '') = '',
  'actor kept (#312): the unconfirmed row keep-earliest wrote names p_actor, and ew.actor is cleared again');
-- FAILS IF the bulk quick-repeat guard loop runs before the setting or after the clear
select is((select count(*)::int from public.soundoff_delete_quick_repeats(array[pg_temp.so(8826), pg_temp.so(8827)], pg_temp.u(8), 60)), 1, 'fixture (#312): the quick repeat is deleted');
select ok((select count(*) >= 1 and bool_and(actor_id = pg_temp.u(8)) from public.dtr_confirmation_audit where guard_id = pg_temp.g(823) and action = 'unconfirmed') and coalesce(current_setting('ew.actor', true), '') = '',
  'actor kept (#312): the unconfirmed row quick-repeat wrote names p_actor, and ew.actor is cleared again');
-- deny: a signed-in session's own id is never replaced by the setting (a caller cannot credit its action to someone else)
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
select set_config('ew.actor', pg_temp.u(3)::text, true);
delete from public.dtr_entries where guard_id = pg_temp.g(812) and work_date = '2026-07-21';
select set_config('request.jwt.claims', '', true);
select set_config('ew.actor', '', true);
select ok((select count(*) = 1 and bool_and(actor_id = pg_temp.u(2)) from public.dtr_confirmation_audit where guard_id = pg_temp.g(812) and action = 'unconfirmed'),
  'deny (#312): with a signed-in session AND ew.actor set to someone else, the row names the session (auth.uid() wins)');
-- the system convention stays: with neither a session nor a setting the actor is NULL
delete from public.dtr_entries where guard_id = pg_temp.g(813) and work_date = '2026-07-21';
select ok((select count(*) = 1 and bool_and(actor_id is null) from public.dtr_confirmation_audit where guard_id = pg_temp.g(813) and action = 'unconfirmed'),
  'system (#312): with neither a session nor a setting the unconfirmed row keeps a NULL actor');
select set_config('ew.actor', 'not-a-uuid', true);
delete from public.dtr_entries where guard_id = pg_temp.g(814) and work_date = '2026-07-21';
select set_config('ew.actor', '', true);
select ok((select count(*) = 1 and bool_and(actor_id is null) from public.dtr_confirmation_audit where guard_id = pg_temp.g(814) and action = 'unconfirmed'),
  'system (#312): an ew.actor that is not a uuid is ignored (NULL), never an abort');
-- deny: the helper is not callable by a session
select ok(not has_function_privilege('authenticated', 'public.dtr_history_actor()', 'EXECUTE') and not has_function_privilege('anon', 'public.dtr_history_actor()', 'EXECUTE'),
  'deny (#312): dtr_history_actor() is closed to anon and authenticated');

-- ====================================================================================================================================
-- #676 (20270413100000): typed hours always stay. A record that was hand-edited and has its hours keeps them (and its confirmation) when a late Start or End arrives; the report is
-- logged kept_prior. Guards 670-676, post 1, 2026-08-12. The confirmer is u(5). The refusal logger is the one of 20261008190000: its prior hours are hours_worked (the clock hours).
-- ====================================================================================================================================
insert into public.employees (id, employee_type, full_name, guard_code) select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n from generate_series(670, 676) n;
-- 670 / 671: typed 8 hours over a 10-hour clock (Start / End arrives late); 673 / 676: a hand-set day off (Start / End arrives late); 674: hand-edited, no hours yet; 675: confirmed only, never hand-edited
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, source, time_in, time_out, hours_worked, hours_rendered, manually_edited_at, manually_edited_by, confirmed_by, confirmed_at)
select pg_temp.g(v.n), pg_temp.d(1), '2026-08-12', v.st, 'soundoff', v.t_in::timestamptz, v.t_out::timestamptz, v.worked::numeric, v.rendered::numeric,
       case when v.hand then now() end, case when v.hand then pg_temp.u(1) end, pg_temp.u(5), '2026-08-13 09:00+08'
  from (values (670, 'present', '2026-08-12 07:00+08', '2026-08-12 17:00+08', 10, 8, true),
               (671, 'present', '2026-08-12 07:00+08', '2026-08-12 17:00+08', 10, 8, true),
               (673, 'day_off', null, null, 0, null, true),
               (674, 'present', '2026-08-12 07:00+08', null, null, null, true),
               (675, 'present', '2026-08-12 07:00+08', '2026-08-12 15:00+08', 8, 8, false),
               (676, 'day_off', null, null, 0, null, true)) v(n, st, t_in, t_out, worked, rendered, hand);
-- 672: the guard's Start makes the record, then staff type the hours and confirm it
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(6720), pg_temp.g(672), pg_temp.u(3), pg_temp.d(1), 'DS', 'start', '2026-08-12 07:00+08');
update public.dtr_entries set hours_rendered = 8, manually_edited_at = now(), manually_edited_by = pg_temp.u(1), confirmed_by = pg_temp.u(5), confirmed_at = '2026-08-13 09:00+08'
 where guard_id = pg_temp.g(672) and work_date = '2026-08-12';
-- the late reports
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  (pg_temp.so(6700), pg_temp.g(670), pg_temp.u(3), pg_temp.d(1), 'DS', 'start', '2026-08-12 08:00+08'),
  (pg_temp.so(6730), pg_temp.g(673), pg_temp.u(3), pg_temp.d(1), 'DS', 'start', '2026-08-12 08:00+08');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered)
  select pg_temp.so(n * 10 + 1), pg_temp.g(n), pg_temp.u(3), pg_temp.d(1), 'DS', 'end', '2026-08-12 19:00+08', 12 from unnest(array[671, 672, 674, 675, 676]) n;

-- FAILS IF a late Start replaces the Start time, or clears the confirmation, of a record staff typed the hours on
select ok((select time_in = '2026-08-12 07:00+08' and time_out = '2026-08-12 17:00+08' and hours_worked = 10 and hours_rendered = 8 and confirmed_by = pg_temp.u(5) and confirmed_at = '2026-08-13 09:00+08'
             from public.dtr_entries where guard_id = pg_temp.g(670) and work_date = '2026-08-12'), 'deny (#676): a late Start leaves a typed-hours record and its confirmation as they were');
-- FAILS IF the refused Start leaves no trace, so the office never learns the guard reported another time (the logged prior hours are the clock hours, not the typed ones)
select ok((select count(*) = 1 and bool_and(resolution = 'kept_prior' and prior_hours_worked = 10 and new_time_in = '2026-08-12 08:00+08')
             from public.dtr_source_conflicts where guard_id = pg_temp.g(670) and work_date = '2026-08-12'), 'deny (#676): the refused Start is logged once as kept_prior');
-- FAILS IF a late End overwrites typed hours and the pay run takes the reported ones
select ok((select time_out = '2026-08-12 17:00+08' and hours_worked = 10 and hours_rendered = 8 and confirmed_by = pg_temp.u(5) and confirmed_at = '2026-08-13 09:00+08'
             from public.dtr_entries where guard_id = pg_temp.g(671) and work_date = '2026-08-12'), 'deny (#676): a late End leaves a typed-hours record and its confirmation as they were');
-- FAILS IF the refused End leaves no trace, so the office never learns the guard reported other hours (the logged prior hours are the clock hours)
select ok((select count(*) = 1 and bool_and(resolution = 'kept_prior' and prior_hours_worked = 10 and new_hours_worked = 12)
             from public.dtr_source_conflicts where guard_id = pg_temp.g(671) and work_date = '2026-08-12'), 'deny (#676): the refused End is logged once as kept_prior');
-- FAILS IF hours typed on a record the guard's own Start made are overwritten by the End that arrives later
select ok((select time_out is null and hours_worked is null and hours_rendered = 8 and confirmed_by = pg_temp.u(5)
             from public.dtr_entries where guard_id = pg_temp.g(672) and work_date = '2026-08-12'), 'deny (#676): Start from the guard, hours typed by staff: a late End leaves the typed hours');
-- FAILS IF that refused End leaves no trace (the record has no clock total, so the log holds no prior hours)
select ok((select count(*) = 1 and bool_and(resolution = 'kept_prior' and prior_hours_worked is null and new_hours_worked = 12)
             from public.dtr_source_conflicts where guard_id = pg_temp.g(672) and work_date = '2026-08-12'), 'deny (#676): that End is logged once as kept_prior');
-- FAILS IF a late Start puts a clock time on a hand-set day off and reopens it
select ok((select status = 'day_off' and time_in is null and hours_worked = 0 and hours_rendered is null and confirmed_by = pg_temp.u(5)
             from public.dtr_entries where guard_id = pg_temp.g(673) and work_date = '2026-08-12'), 'deny (#676): a hand-set day off stays a day off when a Start arrives late');
-- FAILS IF a late End puts the reported hours on a hand-set day off (it holds 0 worked hours and no typed ones) and reopens it
select ok((select status = 'day_off' and time_in is null and time_out is null and hours_worked = 0 and hours_rendered is null and confirmed_by = pg_temp.u(5) and confirmed_at = '2026-08-13 09:00+08'
             from public.dtr_entries where guard_id = pg_temp.g(676) and work_date = '2026-08-12'), 'deny (#676): a hand-set day off stays a day off when an End arrives late');
-- FAILS IF that refused End leaves no trace, so the office never learns the guard reported hours on a day off
select ok((select count(*) = 1 and bool_and(resolution = 'kept_prior' and prior_hours_worked = 0 and new_hours_worked = 12)
             from public.dtr_source_conflicts where guard_id = pg_temp.g(676) and work_date = '2026-08-12'), 'deny (#676): the End refused on a day off is logged once as kept_prior');
-- FAILS IF every hand-edited record is frozen, so an End no longer completes one that has no hours and the guard is not paid for the day
select ok((select time_out = '2026-08-12 19:00+08' and hours_worked = 12 and hours_rendered = 12 and confirmed_at is null
             from public.dtr_entries where guard_id = pg_temp.g(674) and work_date = '2026-08-12'), 'allow (#676): an End still completes a hand-edited record that has no hours');
-- FAILS IF a report that completes a hand-edited record leaves no history because the record's source is 'soundoff'
select ok((select count(*) = 1 and bool_and(resolution = 'overwritten')
             from public.dtr_source_conflicts where guard_id = pg_temp.g(674) and work_date = '2026-08-12'), 'allow (#676): completing a hand-edited record is logged as overwritten');
-- FAILS IF the rule keys on confirmation or on stored hours alone, so a corrected End no longer reaches a record nobody hand-edited
select ok((select time_out = '2026-08-12 19:00+08' and hours_rendered = 12 and confirmed_by is null and confirmed_at is null
             from public.dtr_entries where guard_id = pg_temp.g(675) and work_date = '2026-08-12'), 'allow (#676): a confirmed record that was never hand-edited is still updated and reopened');

-- ====================================================================================================================================
-- #796 (20270418100100): a Day-Off refused on a hand-edited record is logged. Guards 690-692, post 1, 2026-08-12. 690 is a record staff ADDED by hand, in the columns createDtrEntry writes
-- (no source, so it takes the column default 'soundoff'); 691 is a hand-set day off; 692 is a record nobody hand-edited.
-- ====================================================================================================================================
insert into public.employees (id, employee_type, full_name, guard_code) select pg_temp.g(n), 'guard', 'LW Guard ' || n, 'LW-' || n from generate_series(690, 692) n;
insert into public.dtr_entries (guard_id, detachment_id, work_date, hours_rendered, hours_worked, status, shift, is_extension, manually_edited_by, manually_edited_at, edit_reason_code)
  values (pg_temp.g(690), pg_temp.d(1), '2026-08-12', 8, 8, 'present', 'DS', false, pg_temp.u(1), now(), 'no_soundoff_submitted');
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, source, hours_worked, manually_edited_at, manually_edited_by)
  values (pg_temp.g(691), pg_temp.d(1), '2026-08-12', 'day_off', 'soundoff', 0, now(), pg_temp.u(1));
insert into public.dtr_entries (guard_id, detachment_id, work_date, status, source, hours_worked, hours_rendered, confirmed_by, confirmed_at)
  values (pg_temp.g(692), pg_temp.d(1), '2026-08-12', 'present', 'soundoff', 8, 8, pg_temp.u(5), '2026-08-13 09:00+08');
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at)
  select pg_temp.so(n * 10 + 2), pg_temp.g(n), pg_temp.u(3), pg_temp.d(1), null, 'day_off', '2026-08-12 09:00+08' from unnest(array[690, 691, 692]) n;

-- FAILS IF a Day-Off replaces a record staff added by hand, and the pay run loses the typed hours
select ok((select status = 'present' and source = 'soundoff' and hours_worked = 8 and hours_rendered = 8
             from public.dtr_entries where guard_id = pg_temp.g(690) and work_date = '2026-08-12'), 'deny (#796): a Day-Off leaves a record staff added by hand, and its hours, as they were');
-- FAILS IF that refused Day-Off leaves no trace because the record's source is 'soundoff', so the office never learns the guard reported a day off
select ok((select count(*) = 1 and bool_and(resolution = 'kept_prior' and prior_hours_worked = 8 and new_hours_worked = 0 and new_status = 'day_off')
             from public.dtr_source_conflicts where guard_id = pg_temp.g(690) and work_date = '2026-08-12'), 'deny (#796): the refused Day-Off is logged once as kept_prior');
-- FAILS IF a Day-Off that agrees with a hand-set day off is listed as a disagreement
select ok((select status = 'day_off' from public.dtr_entries where guard_id = pg_temp.g(691) and work_date = '2026-08-12')
             and not exists (select 1 from public.dtr_source_conflicts where guard_id = pg_temp.g(691) and work_date = '2026-08-12'),
  'allow (#796): a Day-Off on a hand-set day off writes no line');
-- FAILS IF the hand-edit rule also freezes a record nobody hand-edited, so the guard's Day-Off no longer replaces it (or replacing it starts to log a line)
select ok((select status = 'day_off' and hours_worked = 0 and hours_rendered is null and confirmed_by is null and confirmed_at is null
             from public.dtr_entries where guard_id = pg_temp.g(692) and work_date = '2026-08-12')
             and not exists (select 1 from public.dtr_source_conflicts where guard_id = pg_temp.g(692) and work_date = '2026-08-12'),
  'allow (#796): a Day-Off still replaces a record nobody hand-edited, with no line');

select * from finish();
rollback;
