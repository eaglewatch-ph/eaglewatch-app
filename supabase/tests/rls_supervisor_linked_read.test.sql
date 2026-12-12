-- RLS proof for the supervisor READ arm of "aug: read scoped" (augmentation_reports) and "gmv: read scoped" (guard_movement_reports)
-- (#1590; migration 20261214100000_rls_supervisor_linked_read.sql), executed as the REAL session roles (`set local role` + request.jwt.claims).
-- Run by `supabase test db` (scripts/verify.mjs `db` step).
--
--   Before: both SELECT policies tested only `e.user_id = auth.uid()` in the supervisor branch, while "aug: insert own" (and every other
--   supervisor-scoped reader) also accepts `auth.uid() = ANY (e.linked_user_ids)`. A supervisor attached to the store ONLY through
--   linked_user_ids could therefore not read the store's reports filed by anyone else (the filer's own rows were always readable through the
--   submitted_by arm, so the gap shows on rows another user filed).
--   After: the supervisor branch accepts either link, nothing else changes.
-- (#2900 PR 8: guard_movement_reports has no session UPDATE privilege any more, so its update cases below assert 42501 and the admin's write goes through gm_edit_movement.)
-- UPDATE needs no change: "aug: admin update" and "gmv: admin update" are the ONLY UPDATE policies on these tables (no supervisor arm at all, linked
-- or not), so no supervisor, however linked, updates a row. Proven below (0 rows for both supervisors, 1 for the admin) so a future supervisor
-- UPDATE policy cannot be added for the user_id link alone.
-- TWIN RULE: every DENY sits next to an ALLOW that differs in exactly one fact (link kind, store, role, status).
-- Users: 1 admin · 2 supervisor linked by user_id (control) · 3 supervisor linked ONLY by linked_user_ids · 4 supervisor of no store
--        5 supervisor linked by linked_user_ids to store B only · 6 INACTIVE supervisor linked by linked_user_ids to A · 7 non-supervisor linked by linked_user_ids to A
-- Stores: A, B. Rows (both tables): row 1 in A and row 2 in B, both filed by the admin (so no filer arm applies to the supervisors).
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(34);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('15900000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.e(n int) returns uuid language sql immutable as $$ select ('15900000-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('15900000-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.r(n int) returns uuid language sql immutable as $$ select ('15900000-0000-4000-8000-0000000c' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.act(n int) returns void language plpgsql as $$
begin perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true); end $$;
create function pg_temp.st(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;
-- how many aug / gmv rows with the fixed id the caller can read; how many an UPDATE of that row touches
create function pg_temp.aug(n int) returns int language sql as $$ select count(*)::int from public.augmentation_reports where id = pg_temp.r(n) $$;
create function pg_temp.gmv(n int) returns int language sql as $$ select count(*)::int from public.guard_movement_reports where id = pg_temp.r(n) $$;
create function pg_temp.aug_upd(n int) returns int language sql as $$
  with u as (update public.augmentation_reports set reviewer_notes = 'pgtap' where id = pg_temp.r(n) returning 1) select count(*)::int from u $$;
-- #2900 PR 8: a session has no UPDATE privilege on guard_movement_reports any more: the direct update is a 42501 for every role (the admin's edit is gm_edit_movement)
create function pg_temp.gmv_upd(n int) returns text language sql as $$
  select pg_temp.st(format($f$update public.guard_movement_reports set reviewer_notes = 'pgtap' where id = %L$f$, pg_temp.r(n))) $$;
create function pg_temp.gmv_edit(n int) returns text language sql as $$
  select pg_temp.st(format($f$select public.gm_edit_movement(%L, '{"notes":"pgtap"}'::jsonb)$f$, pg_temp.r(n))) $$;

insert into auth.users (id, email, aud, role)
select pg_temp.u(i), 'pgtap-lr-' || i || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 7) i;
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active'   where id = pg_temp.u(1);
update public.profiles set roles = array['supervisor'], status = 'active'   where id in (pg_temp.u(2), pg_temp.u(3), pg_temp.u(4), pg_temp.u(5));
update public.profiles set roles = array['supervisor'], status = 'inactive' where id = pg_temp.u(6);
update public.profiles set roles = array['guard'],      status = 'active'   where id = pg_temp.u(7);

insert into public.clients (id, name) values ('15900000-0000-4000-8000-0000000d9999', 'pgTAP LR Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  (pg_temp.d(1), 'pgTAP LR Store A', 'NCR', 'Pgtap City', '15900000-0000-4000-8000-0000000d9999', '2025-01-01'),
  (pg_temp.d(2), 'pgTAP LR Store B', 'NCR', 'Pgtap City', '15900000-0000-4000-8000-0000000d9999', '2025-01-01');
-- the supervising employees: e2 linked by user_id; e3, e5, e6, e7 carry NO user_id and name the user only in linked_user_ids
insert into public.employees (id, employee_type, status, detachment_id, user_id, linked_user_ids) values
  (pg_temp.e(2), 'guard', 'on_duty', pg_temp.d(1), pg_temp.u(2), '{}'),
  (pg_temp.e(3), 'guard', 'on_duty', pg_temp.d(1), null, array[pg_temp.u(3)]),
  (pg_temp.e(5), 'guard', 'on_duty', pg_temp.d(2), null, array[pg_temp.u(5)]),
  (pg_temp.e(6), 'guard', 'on_duty', pg_temp.d(1), null, array[pg_temp.u(6)]),
  (pg_temp.e(7), 'guard', 'on_duty', pg_temp.d(1), null, array[pg_temp.u(7)]),
  (pg_temp.e(8), 'guard', 'on_duty', pg_temp.d(1), null, '{}'),   -- a plain guard of A (the movement subject)
  (pg_temp.e(9), 'guard', 'on_duty', pg_temp.d(2), null, '{}');   -- a plain guard of B
insert into public.detachment_supervisors (detachment_id, employee_id) values
  (pg_temp.d(1), pg_temp.e(2)), (pg_temp.d(1), pg_temp.e(3)), (pg_temp.d(2), pg_temp.e(5)), (pg_temp.d(1), pg_temp.e(6)), (pg_temp.d(1), pg_temp.e(7));

-- row 1 in store A, row 2 in store B, both filed by the admin
insert into public.augmentation_reports (id, submitted_by, detachment_id, report_date, shift, reason) values
  (pg_temp.r(1), pg_temp.u(1), pg_temp.d(1), current_date, 'day', 'pgtap A'),
  (pg_temp.r(2), pg_temp.u(1), pg_temp.d(2), current_date, 'day', 'pgtap B');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date) values
  (pg_temp.r(1), pg_temp.u(1), pg_temp.e(8), pg_temp.d(1), 'on_sick_leave', current_date),
  (pg_temp.r(2), pg_temp.u(1), pg_temp.e(9), pg_temp.d(2), 'on_sick_leave', current_date);

-- ===== augmentation_reports: read =====
set local role authenticated;
select pg_temp.act(1); select is(pg_temp.aug(1), 1, 'aug read: admin reads store A row');
select pg_temp.act(2); select is(pg_temp.aug(1), 1, 'aug read: supervisor linked by user_id reads store A row (control, unchanged)');
select pg_temp.act(3); select is(pg_temp.aug(1), 1, 'aug read: supervisor linked ONLY by linked_user_ids reads store A row');
select pg_temp.act(4); select is(pg_temp.aug(1), 0, 'aug read: supervisor of no store cannot read store A row');
select pg_temp.act(5); select is(pg_temp.aug(1), 0, 'aug read: linked_user_ids supervisor of store B cannot read store A row');
select pg_temp.act(6); select is(pg_temp.aug(1), 0, 'aug read: INACTIVE linked_user_ids supervisor cannot read store A row');
select pg_temp.act(7); select is(pg_temp.aug(1), 0, 'aug read: linked_user_ids user WITHOUT the supervisor role cannot read store A row');
select pg_temp.act(1); select is(pg_temp.aug(2), 1, 'aug read: admin reads store B row');
select pg_temp.act(5); select is(pg_temp.aug(2), 1, 'aug read: linked_user_ids supervisor of store B reads store B row (twin of the store A deny)');
select pg_temp.act(2); select is(pg_temp.aug(2), 0, 'aug read: user_id supervisor of store A cannot read store B row');
select pg_temp.act(3); select is(pg_temp.aug(2), 0, 'aug read: linked_user_ids supervisor of store A cannot read store B row');

-- ===== augmentation_reports: insert + read back (the issue's scenario) =====
select pg_temp.act(3);
select is(pg_temp.st(format($f$insert into public.augmentation_reports (id, submitted_by, detachment_id, report_date, shift, reason) values (%L, %L, %L, current_date, 'day', 'own')$f$, pg_temp.r(3), pg_temp.u(3), pg_temp.d(1))),
          'ok', 'aug insert: linked_user_ids supervisor files for store A');
select is(pg_temp.aug(3), 1, 'aug insert: ... and reads it back');
select is(pg_temp.st(format($f$insert into public.augmentation_reports (id, submitted_by, detachment_id, report_date, shift, reason) values (%L, %L, %L, current_date, 'day', 'own')$f$, pg_temp.r(4), pg_temp.u(3), pg_temp.d(2))),
          '42501', 'aug insert: ... but not for store B (twin)');

-- ===== augmentation_reports: update (admin only, unchanged) =====
select pg_temp.act(2); select is(pg_temp.aug_upd(1), 0, 'aug update: user_id supervisor updates no row (no supervisor UPDATE policy)');
select pg_temp.act(3); select is(pg_temp.aug_upd(1), 0, 'aug update: linked_user_ids supervisor updates no row (same)');
select pg_temp.act(1); select is(pg_temp.aug_upd(1), 1, 'aug update: admin updates the row (twin)');

-- ===== guard_movement_reports: read =====
select pg_temp.act(1); select is(pg_temp.gmv(1), 1, 'gmv read: admin reads store A row');
select pg_temp.act(2); select is(pg_temp.gmv(1), 1, 'gmv read: supervisor linked by user_id reads store A row (control, unchanged)');
select pg_temp.act(3); select is(pg_temp.gmv(1), 1, 'gmv read: supervisor linked ONLY by linked_user_ids reads store A row');
select pg_temp.act(4); select is(pg_temp.gmv(1), 0, 'gmv read: supervisor of no store cannot read store A row');
select pg_temp.act(5); select is(pg_temp.gmv(1), 0, 'gmv read: linked_user_ids supervisor of store B cannot read store A row');
select pg_temp.act(6); select is(pg_temp.gmv(1), 0, 'gmv read: INACTIVE linked_user_ids supervisor cannot read store A row');
select pg_temp.act(7); select is(pg_temp.gmv(1), 0, 'gmv read: linked_user_ids user WITHOUT the supervisor role cannot read store A row');
select pg_temp.act(1); select is(pg_temp.gmv(2), 1, 'gmv read: admin reads store B row');
select pg_temp.act(5); select is(pg_temp.gmv(2), 1, 'gmv read: linked_user_ids supervisor of store B reads store B row (twin of the store A deny)');
select pg_temp.act(2); select is(pg_temp.gmv(2), 0, 'gmv read: user_id supervisor of store A cannot read store B row');
select pg_temp.act(3); select is(pg_temp.gmv(2), 0, 'gmv read: linked_user_ids supervisor of store A cannot read store B row');

-- ===== guard_movement_reports: update (admin only, unchanged) =====
select pg_temp.act(2); select is(pg_temp.gmv_upd(1), '42501', 'gmv update: user_id supervisor''s direct UPDATE is refused (#2900 PR 8: no UPDATE privilege; was 0 rows)');
select pg_temp.act(3); select is(pg_temp.gmv_upd(1), '42501', 'gmv update: linked_user_ids supervisor''s direct UPDATE is refused (same)');
select pg_temp.act(1); select is(pg_temp.gmv_upd(1), '42501', 'gmv update: the admin''s direct UPDATE is refused too (#2900 PR 8; was 1 row)');
select pg_temp.act(2); select is(pg_temp.gmv_edit(1), '42501', 'gmv edit: a supervisor cannot edit the row through the entry point gm_edit_movement either');
select pg_temp.act(1); select is(pg_temp.gmv_edit(1), 'ok', 'gmv edit: the Deployment editor edits the row through gm_edit_movement (twin: the admin''s write path now)');

reset role;
select set_config('request.jwt.claims', '', true);
select is((select reviewer_notes is null and notes = 'pgtap' from public.guard_movement_reports where id = pg_temp.r(1)), true, 'gmv: only the entry point changed the row (the refused direct updates left reviewer_notes null; the edit set notes)');

select * from finish();
rollback;
