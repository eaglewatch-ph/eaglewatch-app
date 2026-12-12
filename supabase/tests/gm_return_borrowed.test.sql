-- Proof for the atomic manual "Return now" (issue #1778 PR 3a, REPLACED by PR 4b migration B: 20261118120100_gm_return_borrowed.sql),
-- executed as the REAL session roles (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
--
-- Under test: public.gm_return_borrowed(p_movement_id uuid, p_unassign_if_store_closed boolean default false, p_licence_override_reason text) RETURNS jsonb, SECURITY DEFINER
-- since #2900 PR 2 (20270125100100): the Deployment gate (_gm_require) is its first statement; the writes no longer run under the caller's RLS.
-- One call = one transaction: actor gate, lock the guard's employees row, then the guard's open loans (ORDER BY id) and the target loan,
-- apply the ONE shared return rule of the plan (O20) and write the employee and the loan stamp (returned_at + returned_by) together.
--   {status:'returned', guard_id, restored_detachment_id[, store_closed_unassigned]}   the sole open loan, restorable
--   {status:'stamped', guard_id}                                                         the sole open loan, NOT restorable: loan closed, guard untouched
--   {status:'already_returned', guard_id}   {status:'not_borrowed'}
--   {status:'other_open_loan', open_loans}                                               two or more open loans: nothing written
--   {status:'conflict', reason:'store_closed', detachment_id, detachment_name, end_date} (nothing written; 3a's reply, unchanged)
--
-- WHAT B CHANGED vs 3a (PR 4b decision B8 / owner decision O20), pinned below:
--   * a sole open loan whose guard is no longer `borrowed` / not in the loan's state (resigned, on leave, moved by an order, legacy
--     half-return) answered not_borrowed with nothing written in 3a; it now answers STAMPED (loan closed, guard byte-identical);
--   * a loan that is not the guard's only open loan answers other_open_loan (new);
--   * a supervisor / guard-role caller was stopped at the guard row lock with P0002 in 3a; the new actor gate stops them with 42501;
--   * an unknown loan id raised P0002 in 3a; it now answers not_borrowed;
--   * every reply that has a guard carries guard_id; `returned` carries restored_detachment_id; the stamp writes returned_by = auth.uid().
-- Kept from 3a: the closed-store conflict (nothing written), the flag (store NULL + store_closed_unassigned), already_returned before
-- anything about the guard, shape / proconfig / grants.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
-- #2900 PR 3 file B made the movement core owner-only: this test drives the core's own behaviour through an owner-run shim (a pg_temp function owned by the test runner), the way the DEFINER entry points reach it.
create function pg_temp.core_ct(p jsonb) returns jsonb language sql security definer as $shim$ select public.gm_commit_transition(p) $shim$;
create function pg_temp.core_cr(p jsonb) returns jsonb language sql security definer as $shim$ select public.gm_commit_revert_checked(p) $shim$;
create function pg_temp.core_au(a uuid, b text, c jsonb) returns integer language sql security definer as $shim$ select public.gm_apply_update(a, b, c) $shim$;
create extension if not exists pgtap with schema extensions;
select plan(90);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a6a6a6a6-0000-4000-8000-0000000000a1', 'pgtap-grb-admin@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a6a6a6a6-0000-4000-8000-0000000000a2', 'pgtap-grb-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a6a6a6a6-0000-4000-8000-0000000000b1', 'pgtap-grb-guard@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a6a6a6a6-0000-4000-8000-0000000000c1', 'pgtap-grb-super@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a6a6a6a6-0000-4000-8000-0000000000a3', 'pgtap-grb-readonly@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a6a6a6a6-0000-4000-8000-0000000000c2', 'pgtap-grb-supclass@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('accounting', 'deployment', 'write') on conflict do nothing;
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'], status = 'active' where id = 'a6a6a6a6-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['supervisor'], admin_classifications = array['deployment'], status = 'active' where id = 'a6a6a6a6-0000-4000-8000-0000000000c2';
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active'   where id = 'a6a6a6a6-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'],      status = 'inactive' where id = 'a6a6a6a6-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['guard'],      status = 'active'   where id = 'a6a6a6a6-0000-4000-8000-0000000000b1';
update public.profiles set roles = array['supervisor'], status = 'active'   where id = 'a6a6a6a6-0000-4000-8000-0000000000c1';

insert into public.clients (id, name) values ('c6c6c6c6-0000-4000-8000-000000000001', 'pgTAP GRB Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d6d6d6d6-0000-4000-8000-000000000001', 'pgTAP GRB Host',  'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01'),
  ('d6d6d6d6-0000-4000-8000-000000000002', 'pgTAP GRB Home',  'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01'),
  ('d6d6d6d6-0000-4000-8000-000000000004', 'pgTAP GRB Other', 'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)   -- the normal DATED path
values ('d6d6d6d6-0000-4000-8000-000000000003', 'pgTAP GRB Closed', 'NCR', 'Pgtap City', 'c6c6c6c6-0000-4000-8000-000000000001',
        '2025-01-01', 'terminated', '2026-10-31');

create function pg_temp.g(n int)      returns uuid language sql immutable as $f$ select ('e6e6e6e6-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
-- loan k of guard n
create function pg_temp.lid(n int, k int) returns uuid language sql immutable as $f$ select ('f6f6f6f6-0000-4000-8000-' || lpad((n * 10 + k)::text, 12, '0'))::uuid $f$;
-- a store label -> id (host D1, home D2, closed D3, other D4; anything else = no store)
create function pg_temp.sid(p_label text) returns uuid language sql immutable as $f$
  select case p_label when 'host' then 'd6d6d6d6-0000-4000-8000-000000000001'::uuid when 'home' then 'd6d6d6d6-0000-4000-8000-000000000002'::uuid
                      when 'closed' then 'd6d6d6d6-0000-4000-8000-000000000003'::uuid when 'other' then 'd6d6d6d6-0000-4000-8000-000000000004'::uuid end
$f$;
create function pg_temp.mkg(n int, p_status text, p_store text) returns void language sql as $f$
  insert into public.employees (id, employee_type, status, detachment_id) values (pg_temp.g(n), 'guard', p_status, pg_temp.sid(p_store))
$f$;
-- loan k of guard n. Defaults: an open, applied on_duty_borrowed loan from home (prior_status on_duty) to host.
create function pg_temp.mkl(n int, k int, p_type text default 'on_duty_borrowed', p_rs text default 'borrowed', p_pstatus text default 'on_duty',
                            p_prior text default 'home', p_to text default 'host', p_returned boolean default false,
                            p_created timestamptz default null, p_applied boolean default true) returns void language sql as $f$
  insert into public.guard_movement_reports
    (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status,
     prior_detachment_id, borrowed_to_detachment_id, expected_return, returned_at, created_at, cancelled_at, cancelled_by, withdrawn_at, withdrawn_by)
  values (pg_temp.lid(n, k), 'a6a6a6a6-0000-4000-8000-0000000000a1', pg_temp.g(n), 'd6d6d6d6-0000-4000-8000-000000000002', p_type,
          date '2026-10-20' + k, p_rs, p_applied, p_pstatus, pg_temp.sid(p_prior), pg_temp.sid(p_to), '2026-11-30',
          case when p_returned then '2026-11-02T00:00:00Z'::timestamptz end, coalesce(p_created, now()),
          case when p_rs = 'cancelled' then now() end, case when p_rs = 'cancelled' then 'a6a6a6a6-0000-4000-8000-0000000000a1'::uuid end,
          case when p_rs = 'withdrawn' then now() end, case when p_rs = 'withdrawn' then 'a6a6a6a6-0000-4000-8000-0000000000a1'::uuid end)
$f$;
-- the RPC, wrapped so a raise shows as a value ({"sqlstate": ..., "msg": ...}) and rolls back its own writes
create function pg_temp.rbu(p_id uuid, p_flag boolean default false) returns jsonb language plpgsql as $f$
begin
  return public.gm_return_borrowed(p_id, p_flag);
exception when others then
  return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm);
end $f$;
create function pg_temp.rb(n int, k int default 1, p_flag boolean default false) returns jsonb language sql as $f$ select pg_temp.rbu(pg_temp.lid(n, k), p_flag) $f$;
-- the whole world of guard n: its employee row and every loan of it (byte for byte)
create function pg_temp.world(n int) returns jsonb language sql as $f$
  select jsonb_build_object('emp', (select to_jsonb(e) from public.employees e where e.id = pg_temp.g(n)),
                            'loans', coalesce((select jsonb_agg(to_jsonb(m) order by m.id) from public.guard_movement_reports m where m.guard_id = pg_temp.g(n)), '[]'::jsonb))
$f$;
create function pg_temp.emp(n int) returns jsonb language sql as $f$ select to_jsonb(e) from public.employees e where e.id = pg_temp.g(n) $f$;
-- 'guard status|guard store|loan k returned?'
create function pg_temp.st(n int, k int default 1) returns text language sql as $f$
  select e.status || '|' || coalesce(case e.detachment_id when 'd6d6d6d6-0000-4000-8000-000000000001' then 'host' when 'd6d6d6d6-0000-4000-8000-000000000002' then 'home'
                                                          when 'd6d6d6d6-0000-4000-8000-000000000003' then 'closed' when 'd6d6d6d6-0000-4000-8000-000000000004' then 'other' end, '-')
         || '|' || (m.returned_at is not null)::text
    from public.employees e, public.guard_movement_reports m where e.id = pg_temp.g(n) and m.id = pg_temp.lid(n, k)
$f$;
create function pg_temp.as_user(p_sub text) returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"authenticated"}', true)
$f$;
create function pg_temp.as_admin() returns void language sql as $f$ select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000a1') $f$;
create temp table t_r(k text primary key, reply jsonb);
grant all on t_r to authenticated, service_role, anon;

-- ===== 1. shape, grants, the column ========================================================================================
select has_function('public', 'gm_return_borrowed', array['uuid', 'boolean', 'text'], 'the RPC exists');
select is((select count(*)::int from pg_proc where proname = 'gm_return_borrowed' and pronamespace = 'public'::regnamespace), 1,
          'exactly one gm_return_borrowed overload exists (no (uuid) overload: one-argument calls stay unambiguous)');
select is((select prosecdef from pg_proc where oid = to_regprocedure('public.gm_return_borrowed(uuid, boolean, text)')), true, 'it is SECURITY DEFINER (the Deployment gate decides, #2900 PR 2)');
select is((select provolatile from pg_proc where oid = to_regprocedure('public.gm_return_borrowed(uuid, boolean, text)')), 'v', 'it is VOLATILE');
select ok((select 'search_path=public, pg_temp' = any (p.proconfig) and 'lock_timeout=5s' = any (p.proconfig)
             from pg_proc p where p.oid = to_regprocedure('public.gm_return_borrowed(uuid, boolean, text)')),
          'proconfig pins search_path = public, pg_temp and lock_timeout = 5s (h33)');
select is(has_function_privilege('anon', to_regprocedure('public.gm_return_borrowed(uuid, boolean, text)'), 'EXECUTE'), false, 'anon cannot execute');
select is(has_function_privilege('authenticated', to_regprocedure('public.gm_return_borrowed(uuid, boolean, text)'), 'EXECUTE'), true, 'authenticated can execute');
select is(has_function_privilege('service_role', to_regprocedure('public.gm_return_borrowed(uuid, boolean, text)'), 'EXECUTE'), true, 'service_role keeps 3a''s EXECUTE (replacements retain grants, h28)');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = to_regprocedure('public.gm_return_borrowed(uuid, boolean, text)') and a.grantee = 0), 0, 'PUBLIC has no EXECUTE');
select is((select array_agg(distinct pg_get_userbyid(a.grantee)::text order by pg_get_userbyid(a.grantee)::text)
             from pg_proc p, aclexplode(p.proacl) a where p.oid = to_regprocedure('public.gm_return_borrowed(uuid, boolean, text)')),
          array['authenticated', 'postgres', 'service_role'], 'the ACL is exactly the owner, authenticated and service_role (3a''s live ACL)');
select has_column('public', 'guard_movement_reports', 'returned_by', 'guard_movement_reports.returned_by exists');
select col_type_is('public', 'guard_movement_reports', 'returned_by', 'uuid', 'returned_by is uuid');
select col_is_null('public', 'guard_movement_reports', 'returned_by', 'returned_by is nullable');
select col_hasnt_default('public', 'guard_movement_reports', 'returned_by', 'returned_by has no default');
select is((select count(*)::int from pg_constraint c, pg_attribute a
            where c.conrelid = 'public.guard_movement_reports'::regclass and c.contype = 'f' and a.attrelid = c.conrelid
              and a.attname = 'returned_by' and a.attnum = any (c.conkey)), 0, 'returned_by has NO foreign key (O21: deleting an account must not change the classification)');
select is((select count(*)::int from public.guard_movement_reports where returned_by is not null), 0, 'no backfill: no existing row has returned_by');

-- ===== 2. fixtures per case ================================================================================================
-- 3a arms (sole restorable / closed-store / double click / not a loan)
select pg_temp.mkg(1, 'borrowed', 'host');  select pg_temp.mkl(1, 1, p_prior => 'closed');                  -- home store closed: conflict, then the flag
select pg_temp.mkg(2, 'borrowed', 'host');  select pg_temp.mkl(2, 1);                                         -- open home: returns
select pg_temp.mkg(3, 'borrowed', 'host');  select pg_temp.mkl(3, 1, p_prior => 'closed');                  -- closed home + flag from the start
select pg_temp.mkg(4, 'on_duty', 'home');   select pg_temp.mkl(4, 1, p_returned => true);                   -- already returned (guard no longer borrowed)
select pg_temp.mkg(5, 'borrowed', 'host');  select pg_temp.mkl(5, 1, p_type => 'assignment_order', p_rs => 'acknowledged');   -- not a loan
select pg_temp.mkg(6, 'resigned', 'host');  select pg_temp.mkl(6, 1);                                         -- B8: the guard resigned meanwhile -> stamped
select pg_temp.mkg(7, 'on_duty', 'home');   select pg_temp.mkl(7, 1);                                         -- B8: already on_duty, loan never stamped -> stamped
select pg_temp.mkg(8, 'borrowed', 'host');  select pg_temp.mkl(8, 1);                                         -- denied roles
select pg_temp.mkg(9, 'borrowed', 'home');  select pg_temp.mkl(9, 1, p_to => null);                          -- a loan with no destination: restorable at the prior store
select pg_temp.mkg(10, 'borrowed', 'host'); select pg_temp.mkl(10, 1, p_rs => 'cancelled');                  -- not borrowed: cancelled
select pg_temp.mkg(11, 'borrowed', 'host'); select pg_temp.mkl(11, 1, p_rs => 'pending', p_applied => false); -- not borrowed: pending
select pg_temp.mkg(12, 'borrowed', 'host'); select pg_temp.mkl(12, 1, p_rs => 'needs_review', p_applied => false);   -- not borrowed: parked duplicate
-- stamp-only cases (sole open loan, NOT restorable)
select pg_temp.mkg(13, 'borrowed', 'host');   select pg_temp.mkl(13, 1, p_pstatus => 'borrowed');             -- lent on from another loan
select pg_temp.mkg(14, 'borrowed', 'host');   select pg_temp.mkl(14, 1, p_pstatus => null);                   -- NULL snapshot: not provable
select pg_temp.mkg(15, 'on_vacation_leave', 'home'); select pg_temp.mkl(15, 1);                               -- guard on leave
select pg_temp.mkg(16, 'borrowed', 'other');  select pg_temp.mkl(16, 1);                                      -- moved by an order: borrowed, but elsewhere
select pg_temp.mkg(17, 'on_duty', 'home');    select pg_temp.mkl(17, 1);                                      -- legacy half-return: the old Return now moved the guard, never stamped
select pg_temp.mkg(18, 'borrowed', 'host');   select pg_temp.mkl(18, 1, p_pstatus => 'borrowed', p_prior => 'closed');   -- stamp-only never asks the closed-store helper
select pg_temp.mkg(19, 'on_duty', 'other');   select pg_temp.mkl(19, 1);                                      -- on duty at a third store
-- two or more open loans: chain A (home -> host) then B (host -> other), guard borrowed at other
select pg_temp.mkg(20, 'borrowed', 'other');
  select pg_temp.mkl(20, 1, p_created => '2026-10-20T00:00:00Z');
  select pg_temp.mkl(20, 2, p_pstatus => 'borrowed', p_prior => 'host', p_to => 'other', p_created => '2026-10-21T00:00:00Z');   -- A older
select pg_temp.mkg(21, 'borrowed', 'other');
  select pg_temp.mkl(21, 1, p_created => '2026-10-20T00:00:00Z');
  select pg_temp.mkl(21, 2, p_pstatus => 'borrowed', p_prior => 'host', p_to => 'other', p_created => '2026-10-20T00:00:00Z');   -- equal created_at
select pg_temp.mkg(22, 'borrowed', 'other');
  select pg_temp.mkl(22, 1, p_created => '2026-10-22T00:00:00Z');
  select pg_temp.mkl(22, 2, p_pstatus => 'borrowed', p_prior => 'host', p_to => 'other', p_created => '2026-10-21T00:00:00Z');   -- A newer (reversed)
select pg_temp.mkg(23, 'borrowed', 'home');
  select pg_temp.mkl(23, 1);
  select pg_temp.mkl(23, 2, p_pstatus => 'borrowed', p_prior => 'host', p_to => 'other');
  select pg_temp.mkl(23, 3, p_pstatus => 'borrowed', p_prior => 'other', p_to => 'home');                       -- a third open loan
-- not-open siblings never block
select pg_temp.mkg(24, 'borrowed', 'host');
  select pg_temp.mkl(24, 1);
  select pg_temp.mkl(24, 2, p_rs => 'pending', p_applied => false);
  select pg_temp.mkl(24, 3, p_rs => 'needs_review', p_applied => false);
  select pg_temp.mkl(24, 4, p_rs => 'cancelled');
  select pg_temp.mkl(24, 5, p_rs => 'withdrawn');
  select pg_temp.mkl(24, 6, p_returned => true);
  select pg_temp.mkl(24, 7, p_type => 'assignment_order', p_rs => 'acknowledged');
-- an Assignment Order (or a leave and a return) between two loans: B was filed when the guard was on duty at ANOTHER store
select pg_temp.mkg(25, 'borrowed', 'host');
  select pg_temp.mkl(25, 1);
  select pg_temp.mkl(25, 2, p_prior => 'other', p_to => 'host');
-- a chain whose newer loan is cancelled through gm_commit_transition, then the older one returns
select pg_temp.mkg(28, 'borrowed', 'other');
  select pg_temp.mkl(28, 1);
  select pg_temp.mkl(28, 2, p_pstatus => 'borrowed', p_prior => 'host', p_to => 'other');
-- Codex's schedule (control without B): A legacy half-returned, no other loan
select pg_temp.mkg(27, 'on_duty', 'home'); select pg_temp.mkl(27, 1);
-- Codex's schedule: A legacy half-returned (guard back on duty at home, never stamped), then B filed through the real gm_file_movement
select pg_temp.mkg(26, 'on_duty', 'home');
select pg_temp.mkg(30, 'borrowed', 'host'); select pg_temp.mkl(30, 1);                                       -- rollback: BEFORE UPDATE trigger on the loan (restore path)
select pg_temp.mkg(31, 'borrowed', 'host'); select pg_temp.mkl(31, 1);                                       -- rollback: BEFORE UPDATE trigger on employees
select pg_temp.mkg(32, 'on_duty', 'home');  select pg_temp.mkl(32, 1);                                       -- rollback: BEFORE UPDATE trigger on the loan (stamp path)
select pg_temp.mkg(33, 'borrowed', 'host'); select pg_temp.mkl(33, 1);                                       -- RESTRICTIVE policy on the loan UPDATE
select pg_temp.mkg(34, 'borrowed', 'host'); select pg_temp.mkl(34, 1);                                       -- the flag path writes returned_by too / lock-order target

-- ===== 3. admin: the 3a arms ================================================================================================
create temp table t_pre(k text primary key, w jsonb);
grant all on t_pre to authenticated;
insert into t_pre select 'g' || n, pg_temp.world(n) from generate_series(1, 34) n;

set local role authenticated;
select pg_temp.as_admin();
insert into t_r values
  ('closed',   pg_temp.rb(1)),
  ('closed_f', pg_temp.rb(1, 1, true)),
  ('open',     pg_temp.rb(2)),
  ('flag',     pg_temp.rb(3, 1, true)),
  ('already',  pg_temp.rb(4)),
  ('notloan',  pg_temp.rb(5)),
  ('resign',   pg_temp.rb(6)),
  ('ondty',    pg_temp.rb(7)),
  ('nodest',   pg_temp.rb(9)),
  ('cancelled', pg_temp.rb(10)),
  ('pending',   pg_temp.rb(11)),
  ('parked',    pg_temp.rb(12)),
  ('unknown',   pg_temp.rbu('f6f6f6f6-0000-4000-8000-ffffffffffff'));
reset role;

select is((select reply from t_r where k = 'closed'),
          jsonb_build_object('status', 'conflict', 'reason', 'store_closed', 'detachment_id', 'd6d6d6d6-0000-4000-8000-000000000003'::uuid,
                             'detachment_name', 'pgTAP GRB Closed', 'end_date', to_jsonb('2026-10-31'::text)),
          'restorable sole loan, home store closed, no flag: refused with the store named (3a, unchanged)');
select is((select reply from t_r where k = 'closed_f'),
          jsonb_build_object('status', 'returned', 'guard_id', pg_temp.g(1), 'restored_detachment_id', null, 'store_closed_unassigned', 'd6d6d6d6-0000-4000-8000-000000000003'::uuid),
          'the same loan again WITH the flag: returned, no store, naming the store it unassigned from');
select is(pg_temp.st(1), 'on_duty|-|true', 'closed home confirmed: on_duty with NO store, returned_at stamped');
select is((select returned_by from public.guard_movement_reports where id = pg_temp.lid(1, 1)), 'a6a6a6a6-0000-4000-8000-0000000000a1'::uuid, 'the flag path stamps returned_by = the actor');
select is((select reply from t_r where k = 'open'),
          jsonb_build_object('status', 'returned', 'guard_id', pg_temp.g(2), 'restored_detachment_id', 'd6d6d6d6-0000-4000-8000-000000000002'::uuid),
          'open home store: returned, with guard_id and the restored detachment');
select is(pg_temp.st(2), 'on_duty|home|true', 'open home: the guard is on_duty at the prior store and returned_at is stamped (one transaction)');
select is((select returned_by from public.guard_movement_reports where id = pg_temp.lid(2, 1)), 'a6a6a6a6-0000-4000-8000-0000000000a1'::uuid, 'the restore path stamps returned_by = the actor');
select ok((select a.changed_at = m.returned_at and a.changed_by = m.returned_by
             from public.guard_movement_reports m, public.employees_status_audit a
            where m.id = pg_temp.lid(2, 1) and a.employee_id = pg_temp.g(2) and a.new_status = 'on_duty'),
          'status-audit changed_at = returned_at AND changed_by = returned_by (the exact property the statistics rely on: now(), not clock_timestamp())');
select ok((select a.changed_at = m.returned_at and a.changed_by = m.returned_by
             from public.guard_movement_reports m, public.employees_status_audit a
            where m.id = pg_temp.lid(1, 1) and a.employee_id = pg_temp.g(1) and a.new_status = 'on_duty'),
          'the same equality holds on the flag path');
select is((select reply from t_r where k = 'flag'),
          jsonb_build_object('status', 'returned', 'guard_id', pg_temp.g(3), 'restored_detachment_id', null, 'store_closed_unassigned', 'd6d6d6d6-0000-4000-8000-000000000003'::uuid),
          'flag from the start: returned, no store, naming the store it unassigned from');
select is(pg_temp.st(3), 'on_duty|-|true', 'flag from the start: on_duty with NO store, returned_at stamped');
select is((select reply from t_r where k = 'already'), jsonb_build_object('status', 'already_returned', 'guard_id', pg_temp.g(4)),
          'an already-returned loan answers already_returned with its guard (idempotent double click)');
select is(pg_temp.world(4), (select w from t_pre where k = 'g4'), 'already_returned: the guard and the loan are byte for byte unchanged');
select is((select reply from t_r where k = 'notloan'), '{"status":"not_borrowed"}'::jsonb, 'a movement that is not a borrowed loan answers not_borrowed');
select is(pg_temp.world(5), (select w from t_pre where k = 'g5'), 'not a loan: nothing written');
select is((select array_agg(reply order by k) from t_r where k in ('cancelled', 'pending', 'parked')), array_fill('{"status":"not_borrowed"}'::jsonb, array[3]), 'a cancelled / pending / needs_review loan answers not_borrowed');
select is(array[pg_temp.world(10), pg_temp.world(11), pg_temp.world(12)], (select array_agg(w order by k) from t_pre where k in ('g10', 'g11', 'g12')),
          'cancelled / pending / needs_review: nothing written');
select is((select reply from t_r where k = 'unknown'), '{"status":"not_borrowed"}'::jsonb, 'an unknown loan id answers not_borrowed (3a raised P0002; changed by B8)');
select is((select reply from t_r where k = 'nodest'),
          jsonb_build_object('status', 'returned', 'guard_id', pg_temp.g(9), 'restored_detachment_id', 'd6d6d6d6-0000-4000-8000-000000000002'::uuid),
          'a loan without a destination: restorable when the guard sits at the prior store, returned there');
select is(pg_temp.st(9), 'on_duty|home|true', 'no destination: on_duty at the prior store, stamped');

-- ---- B8: a sole open loan whose guard is not in the loan's state is STAMPED (3a answered not_borrowed) ---------------------
select is((select reply from t_r where k = 'resign'), jsonb_build_object('status', 'stamped', 'guard_id', pg_temp.g(6)),
          'B8 (changed vs 3a): the guard resigned since the loan -> stamped, not not_borrowed');
select is(pg_temp.emp(6), (select w->'emp' from t_pre where k = 'g6'), 'resigned guard: the employee row is byte-identical (never revived)');
select is(pg_temp.st(6), 'resigned|host|true', 'resigned guard: the loan is closed (returned_at set)');
select is((select returned_by from public.guard_movement_reports where id = pg_temp.lid(6, 1)), 'a6a6a6a6-0000-4000-8000-0000000000a1'::uuid, 'a stamp records returned_by = the actor');
select is((select reply from t_r where k = 'ondty'), jsonb_build_object('status', 'stamped', 'guard_id', pg_temp.g(7)),
          'B8 (changed vs 3a): a guard already on_duty on a never-stamped loan -> stamped');
select is(pg_temp.emp(7), (select w->'emp' from t_pre where k = 'g7'), 'already on_duty: the employee row is byte-identical');
select is(pg_temp.st(7), 'on_duty|home|true', 'already on_duty: the loan is closed');
select is((select count(*)::int from public.employees_status_audit where employee_id in (pg_temp.g(6), pg_temp.g(7))), 0, 'a stamp writes no status-audit row');

-- ---- stamp-only: sole open loan, not restorable ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values
  ('s13', pg_temp.rb(13)), ('s14', pg_temp.rb(14)), ('s15', pg_temp.rb(15)), ('s16', pg_temp.rb(16)),
  ('s17', pg_temp.rb(17)), ('s18', pg_temp.rb(18)), ('s19', pg_temp.rb(19));
reset role;
select is((select array_agg(reply order by k) from t_r where k ~ '^s1[3-9]$'),
          (select array_agg(jsonb_build_object('status', 'stamped', 'guard_id', pg_temp.g(n)) order by 's' || n) from generate_series(13, 19) n),
          'stamp-only: prior_status borrowed / NULL, on leave, moved by an order, legacy half-return, closed prior (no helper call), on duty elsewhere -> all stamped');
select is((select array_agg(pg_temp.emp(n) order by n) from generate_series(13, 19) n), (select array_agg(w->'emp' order by n) from t_pre, generate_series(13, 19) n where k = 'g' || n),
          'stamp-only: every employee row is byte-identical before and after');
select is((select count(*)::int from public.guard_movement_reports m where m.id in (select pg_temp.lid(n, 1) from generate_series(13, 19) n)
             and m.returned_at is not null and m.returned_by = 'a6a6a6a6-0000-4000-8000-0000000000a1'), 7, 'stamp-only: all seven loans closed with returned_at and returned_by');

-- ---- two or more open loans: other_open_loan, nothing written -------------------------------------------------------------
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values
  ('o20a', pg_temp.rb(20, 1)), ('o20b', pg_temp.rb(20, 2)), ('o21a', pg_temp.rb(21, 1)), ('o21b', pg_temp.rb(21, 2)),
  ('o22a', pg_temp.rb(22, 1)), ('o22b', pg_temp.rb(22, 2)),
  ('o23a', pg_temp.rb(23, 1)), ('o23b', pg_temp.rb(23, 2)), ('o23c', pg_temp.rb(23, 3));
reset role;
select is((select array_agg(reply order by k) from t_r where k ~ '^o2[0-2][ab]$'), array_fill('{"status":"other_open_loan","open_loans":2}'::jsonb, array[6]),
          'two open loans: returning A and returning B both answer other_open_loan with open_loans 2 (A older, equal created_at, A newer)');
select is((select array_agg(reply order by k) from t_r where k ~ '^o23[abc]$'), array_fill('{"status":"other_open_loan","open_loans":3}'::jsonb, array[3]),
          'three open loans: every one answers other_open_loan with open_loans 3');
select is((select array_agg(pg_temp.world(n) order by n) from generate_series(20, 23) n), (select array_agg(w order by k) from t_pre where k ~ '^g2[0-3]$'),
          'other_open_loan: the guards and ALL their loans are byte for byte unchanged (no timestamp read, no stamp)');

-- not-open siblings (pending, needs_review, cancelled, withdrawn, returned, an Assignment Order) do not block
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('sib', pg_temp.rb(24, 1));
reset role;
select is((select reply from t_r where k = 'sib'),
          jsonb_build_object('status', 'returned', 'guard_id', pg_temp.g(24), 'restored_detachment_id', 'd6d6d6d6-0000-4000-8000-000000000002'::uuid),
          'pending / needs_review / cancelled / withdrawn / returned loans and an Assignment Order do not block the sole open loan');
select is(pg_temp.st(24), 'on_duty|home|true', 'with not-open siblings the sole open loan restores the guard');

-- an Assignment Order or a leave between two loans (the second loan has prior_status on_duty at ANOTHER store)
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('ao_a', pg_temp.rb(25, 1)), ('ao_b', pg_temp.rb(25, 2));
reset role;
select is((select array_agg(reply order by k) from t_r where k in ('ao_a', 'ao_b')), array_fill('{"status":"other_open_loan","open_loans":2}'::jsonb, array[2]),
          'AO between two loans, both open: both returns refuse with other_open_loan');
update public.guard_movement_reports set returned_at = '2026-11-02T00:00:00Z' where id = pg_temp.lid(25, 1);   -- the first loan is closed (stamped elsewhere)
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('ao_b2', pg_temp.rb(25, 2));
reset role;
select is((select reply from t_r where k = 'ao_b2'),
          jsonb_build_object('status', 'returned', 'guard_id', pg_temp.g(25), 'restored_detachment_id', 'd6d6d6d6-0000-4000-8000-000000000004'::uuid),
          'with the first loan closed, the second restores to ITS prior store (the exact snapshot), never an older home');
select is(pg_temp.st(25, 2), 'on_duty|other|true', 'AO between loans: the guard is on duty at the second loan''s prior store');

-- cancel the newer loan through gm_commit_transition; the older loan then returns normally
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('c28_pre', pg_temp.rb(28, 1));   -- still two open loans
insert into t_r values ('c28_cancel', pg_temp.core_ct(jsonb_build_object(
  'id', pg_temp.lid(28, 2), 'from', 'borrowed',
  'update', jsonb_build_object('review_status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', 'a6a6a6a6-0000-4000-8000-0000000000a1', 'cancel_reason', 'pgtap'),
  'employee', jsonb_build_object('id', pg_temp.g(28), 'status', 'borrowed', 'detachment_id', 'd6d6d6d6-0000-4000-8000-000000000001',
                                 'expected_status', 'borrowed', 'expected_detachment_id', 'd6d6d6d6-0000-4000-8000-000000000004'),
  'linked', null,
  'audit', jsonb_build_object('from_status', 'borrowed', 'to_status', 'cancelled', 'actor_id', 'a6a6a6a6-0000-4000-8000-0000000000a1', 'actor_role', 'admin', 'reason', 'pgtap'))));
insert into t_r values ('c28_ret', pg_temp.rb(28, 1));
reset role;
select is((select reply from t_r where k = 'c28_pre'), '{"status":"other_open_loan","open_loans":2}'::jsonb, 'two open loans: the older one refuses before the cancel');
select is((select reply->>'status' from t_r where k = 'c28_cancel'), 'committed', 'the newer loan cancels through gm_commit_transition');
select is((select reply from t_r where k = 'c28_ret'),
          jsonb_build_object('status', 'returned', 'guard_id', pg_temp.g(28), 'restored_detachment_id', 'd6d6d6d6-0000-4000-8000-000000000002'::uuid),
          'after the newer loan is cancelled the older one returns normally');
select is(pg_temp.st(28, 1), 'on_duty|home|true', 'cancel then return: the guard ends on duty at home');

-- Codex's schedule (PR 4 plan line 35): A legacy half-returned, B filed (real gm_file_movement), return A -> other_open_loan, B untouched
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('cx_a', public.gm_file_movement(jsonb_build_object('row', jsonb_build_object(
  'guard_id', pg_temp.g(26), 'movement_type', 'on_duty_borrowed', 'detachment_id', 'd6d6d6d6-0000-4000-8000-000000000002', 'effective_date', '2026-10-20',
  'borrowed_to_detachment_id', 'd6d6d6d6-0000-4000-8000-000000000001'), 'expected_status', 'on_duty')));
reset role;
update public.employees set status = 'on_duty', detachment_id = 'd6d6d6d6-0000-4000-8000-000000000002' where id = pg_temp.g(26);   -- the old Return now flipped the guard, never stamped
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('cx_b', public.gm_file_movement(jsonb_build_object('row', jsonb_build_object(
  'guard_id', pg_temp.g(26), 'movement_type', 'on_duty_borrowed', 'detachment_id', 'd6d6d6d6-0000-4000-8000-000000000002', 'effective_date', '2026-10-21',
  'borrowed_to_detachment_id', 'd6d6d6d6-0000-4000-8000-000000000004'), 'expected_status', 'on_duty')));
reset role;
insert into t_pre values ('cx', pg_temp.world(26));
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('cx_ret_a', pg_temp.rbu((select (reply->>'id')::uuid from t_r where k = 'cx_a')));
insert into t_r values ('cx_ret_c', pg_temp.rb(27));   -- control: without B, the legacy half-returned A is just stamped
reset role;
select is((select reply->>'status' from t_r where k = 'cx_b'), 'committed', 'Codex schedule: B was filed (real gm_file_movement) while A was open');
select is((select reply from t_r where k = 'cx_ret_a'), '{"status":"other_open_loan","open_loans":2}'::jsonb, 'Codex schedule: returning A answers other_open_loan');
select is(pg_temp.world(26), (select w from t_pre where k = 'cx'), 'Codex schedule: B (and A and the guard) untouched');
select is((select reply from t_r where k = 'cx_ret_c'), jsonb_build_object('status', 'stamped', 'guard_id', pg_temp.g(27)),
          'Codex schedule, control without B: the legacy half-returned loan is stamped (the guard is already back)');

-- ===== 4. denied callers: 42501, nothing written ===========================================================================
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c1');
insert into t_r values ('d_sup', pg_temp.rb(8));
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000b1');
insert into t_r values ('d_guard', pg_temp.rb(8));
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000a2');
insert into t_r values ('d_inactive', pg_temp.rb(8));
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
insert into t_r values ('d_nouser', pg_temp.rb(8));
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
insert into t_r values ('d_service', pg_temp.rb(8));
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
insert into t_r values ('d_anon', pg_temp.rb(8));
reset role;
select is((select reply->>'sqlstate' || ' ' || (reply->>'msg') from t_r where k = 'd_sup'), '42501 Admin access required', 'a supervisor is refused by the gate');
select is((select reply->>'sqlstate' || ' ' || (reply->>'msg') from t_r where k = 'd_guard'), '42501 Admin access required', 'a guard-role user is refused by the gate');
select is((select reply->>'sqlstate' || ' ' || (reply->>'msg') from t_r where k = 'd_inactive'), '42501 Not signed in or the account is not active', 'an inactive admin is refused');
select is((select reply->>'sqlstate' || ' ' || (reply->>'msg') from t_r where k = 'd_nouser'), '42501 Not signed in or the account is not active', 'authenticated with no user (auth.uid() null) is refused');
select is((select reply->>'sqlstate' || ' ' || (reply->>'msg') from t_r where k = 'd_service'), '42501 Not signed in or the account is not active', 'service_role (has EXECUTE, no auth.uid()) is refused by the gate');
select is((select reply->>'sqlstate' from t_r where k = 'd_anon'), '42501', 'anon is refused (no EXECUTE)');
select is(pg_temp.world(8), (select w from t_pre where k = 'g8'), 'denied callers: the guard and the loan are untouched, returned_by still NULL');
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ select public.gm_return_borrowed(null) $$, '22023', 'gm_return_borrowed: p_movement_id is required', 'a NULL loan id is refused 22023 (also through the one-argument call)');
reset role;

-- ===== 5. rights (#2900 PR 2): Deployment edit is required, the admin tier alone is not enough ==============================
-- Before PR 2 the function ran as the caller and only the admin tier was checked, so an admin whose classification is read-only on Deployment returned loans.
-- (The old arm here, a restrictive UPDATE policy making the loan write match 0 rows, cannot exist any more: the body runs as the owner and RLS no longer judges it;
-- the unchecked-row-count failure it caught is still caught by the swallowing triggers of section 6.)
set local role authenticated;
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000a3');
insert into t_r values ('ro_admin', pg_temp.rb(33));
select pg_temp.as_user('a6a6a6a6-0000-4000-8000-0000000000c2');
insert into t_r values ('ro_supclass', pg_temp.rb(33));
reset role;
select is((select reply->>'sqlstate' || ' ' || (reply->>'msg') from t_r where k = 'ro_admin'), '42501 Deployment edit access required',
          'a read-only-Deployment admin is refused (today they could return any loan)');
select is((select reply->>'sqlstate' || ' ' || (reply->>'msg') from t_r where k = 'ro_supclass'), '42501 Admin access required',
          'an ACTIVE supervisor carrying an unrestricted Deployment classification is refused (a gate that read only the classification would pass)');
select is(pg_temp.world(33), (select w from t_pre where k = 'g33'), 'both refusals: the guard, the loan and returned_by are untouched');
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('pol_after', pg_temp.rb(33));
reset role;
select is((select reply->>'status' from t_r where k = 'pol_after'), 'returned', 'the Deployment editor then returns the same loan');
select is((select returned_by from public.guard_movement_reports where id = pg_temp.lid(33, 1)), 'a6a6a6a6-0000-4000-8000-0000000000a1'::uuid,
          'returned_by is auth.uid() (the function takes no caller value for it, and now writes as its owner)');

-- ===== 6. rollback triggers ================================================================================================
create function public.grb_t_skip() returns trigger language plpgsql as $f$ begin return null; end $f$;
create trigger grb_t_loan_skip before update on public.guard_movement_reports for each row
  when (old.guard_id in ('e6e6e6e6-0000-4000-8000-000000000030', 'e6e6e6e6-0000-4000-8000-000000000032')) execute function public.grb_t_skip();
create trigger grb_t_emp_skip before update on public.employees for each row
  when (old.id = 'e6e6e6e6-0000-4000-8000-000000000031') execute function public.grb_t_skip();
set local role authenticated;
select pg_temp.as_admin();
select throws_ok($$ select public.gm_return_borrowed(pg_temp.lid(30, 1)) $$, 'P0002', 'gm_return_borrowed: the loan was not updated', 'restore path: a swallowed loan UPDATE raises P0002');
select throws_ok($$ select public.gm_return_borrowed(pg_temp.lid(31, 1)) $$, 'P0002', 'gm_return_borrowed: the guard record was not updated', 'a swallowed employee UPDATE raises P0002');
select throws_ok($$ select public.gm_return_borrowed(pg_temp.lid(32, 1)) $$, 'P0002', 'gm_return_borrowed: the loan was not updated', 'stamp path: a swallowed loan UPDATE raises P0002');
reset role;
select is(pg_temp.world(30), (select w from t_pre where k = 'g30'), 'loan trigger (restore path): the employee flip is rolled back, nothing written');
select is(pg_temp.world(31), (select w from t_pre where k = 'g31'), 'employee trigger: nothing written');
select is(pg_temp.world(32), (select w from t_pre where k = 'g32'), 'loan trigger (stamp path): nothing written');
drop trigger grb_t_loan_skip on public.guard_movement_reports;
drop trigger grb_t_emp_skip on public.employees;
drop function public.grb_t_skip();
set local role authenticated;
select pg_temp.as_admin();
insert into t_r values ('rb30', pg_temp.rb(30)), ('rb31', pg_temp.rb(31)), ('rb32', pg_temp.rb(32));
reset role;
select is((select array_agg(reply->>'status' order by k) from t_r where k in ('rb30', 'rb31', 'rb32')), array['returned', 'returned', 'stamped'],
          'with the triggers gone the same calls succeed (the refusals were the triggers'' doing)');

-- ===== 7. text tripwires ===================================================================================================
-- Every RAISE statement carries an explicit ERRCODE that is not P0001, so a P0001 reaching a caller can only be a bug.
select cmp_ok((select count(*)::int from regexp_matches(pg_get_functiondef('public.gm_return_borrowed(uuid, boolean, text)'::regprocedure), 'RAISE EXCEPTION[^;]*;', 'g')),
              '>=', 5, 'the tripwire is not vacuous: the function has RAISE statements');
select is((select count(*)::int
             from regexp_matches(pg_get_functiondef('public.gm_return_borrowed(uuid, boolean, text)'::regprocedure), 'RAISE EXCEPTION[^;]*;', 'g') m
            where m[1] !~ 'ERRCODE = ''[0-9A-Z]{5}''' or m[1] ~ 'ERRCODE = ''P0001'''),
          0, 'every RAISE carries an explicit ERRCODE that is not P0001');
-- Lock order (no dblink arms, O6): the first locking statement is on employees, the second walks the guard's open loans ORDER BY id.
create function pg_temp.code() returns text language sql as $f$
  select regexp_replace(pg_get_functiondef('public.gm_return_borrowed(uuid, boolean, text)'::regprocedure), '--[^\n]*', '', 'g')
$f$;
select ok(position('FROM public.employees' in pg_temp.code()) > 0
          and (select count(*) from regexp_matches(pg_temp.code(), 'FOR UPDATE', 'g')) = 3, 'three locking statements: the employee row, the open loans, the target loan');
select ok((select m.pos < n.pos from (select (regexp_instr(pg_temp.code(), 'FROM public\.employees[^;]*FOR UPDATE')) as pos) m,
                                      (select (regexp_instr(pg_temp.code(), 'FROM public\.guard_movement_reports[^;]*FOR UPDATE')) as pos) n
           where m.pos > 0 and n.pos > 0),
          'lock order: the employees row is locked BEFORE any guard_movement_reports row');
select ok(pg_temp.code() ~ 'ORDER BY m\.id\s+FOR UPDATE', 'the guard''s open loans are locked ORDER BY id');
select ok(regexp_instr(pg_temp.code(), 'ORDER BY m\.id\s+FOR UPDATE') < regexp_instr(pg_temp.code(), 'WHERE m\.id = p_movement_id\s+FOR UPDATE'),
          'the open-loan lock loop comes before the target-loan lock');
select ok(position('clock_timestamp' in pg_temp.code()) = 0 and pg_temp.code() ~ 'returned_at = now\(\)', 'returned_at = now(), never clock_timestamp()');

select * from finish();
rollback;
