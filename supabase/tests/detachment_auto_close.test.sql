-- Proof for public.auto_close_ended_detachment (auto-close of ended stores; plan 2026-11-10-auto-close-ended-stores T1), executed as the
-- real session roles, never as the privileged connection alone. Run by `supabase test db`. Everything rolls back; synthetic fixtures only
-- (.invalid addresses, fixed UUIDs, b3b3b3b3-...).
--
-- Single-session arms only. The two-session arms (two concurrent calls, auto-close vs set_detachment_status lock order + its deadlock
-- bite) live in scripts/sql-arms/20261110140000-detachment-auto-close.mjs.
--
-- Every store is its own row. Each negative arm ("held, nothing written") is followed by a POSITIVE control on the same store: the
-- condition is removed and the very same call now closes it. Dates are relative to detachment_today_pht(): every store's last IDOF day is
-- today - 10 unless an arm says otherwise. Fixture history rows are back-dated (a fresh INSERT writes a history row stamped now(), which
-- would trip hold reactivated_after by itself).
begin;
create extension if not exists pgtap with schema extensions;
select plan(187);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('b3b3b3b3-0000-4000-8000-0000000000a1', 'pgtap-ac-admin@pgtap.invalid',          'authenticated', 'authenticated'),
  ('b3b3b3b3-0000-4000-8000-0000000000a2', 'pgtap-ac-admin-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b3b3b3b3-0000-4000-8000-0000000000a3', 'pgtap-ac-plain@pgtap.invalid',          'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active'   where id = 'b3b3b3b3-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], status = 'inactive' where id = 'b3b3b3b3-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['guard'], status = 'active'   where id = 'b3b3b3b3-0000-4000-8000-0000000000a3';

insert into public.clients (id, name) values ('b3b3b3b3-0000-4000-8000-0000000000c1', 'pgTAP AutoClose Client');

-- Payroll batches 2-6 (seeded by 009; on conflict keeps the seed). 2: closed period.  3: OPEN period.  4: no period.  5: closed, reopened by an arm.
-- 6: TWO overlapping closed periods (ambiguous).
insert into public.payroll_batches (batch_number, start_day, end_day, receive_hours_day, release_pay_day, active) values
  (2, 2, 16, 17, 20, true), (3, 3, 17, 18, 21, true), (4, 4, 18, 19, 22, true), (5, 5, 19, 20, 23, true), (6, 6, 20, 21, 24, true)
  on conflict (batch_number) do nothing;
insert into public.payroll_periods (id, period_code, start_date, end_date, batch_id, status)
select p.id, p.code, public.detachment_today_pht() - 60, public.detachment_today_pht() + 60, b.id, p.st
  from (values ('b3b3b3b3-0000-4000-8000-0000000000d2'::uuid, 'PGTAP-AC-B2', 2, 'closed'),
               ('b3b3b3b3-0000-4000-8000-0000000000d3'::uuid, 'PGTAP-AC-B3', 3, 'open'),
               ('b3b3b3b3-0000-4000-8000-0000000000d5'::uuid, 'PGTAP-AC-B5', 5, 'closed'),
               ('b3b3b3b3-0000-4000-8000-0000000000d6'::uuid, 'PGTAP-AC-B6A', 6, 'closed'),
               ('b3b3b3b3-0000-4000-8000-0000000000d7'::uuid, 'PGTAP-AC-B6B', 6, 'closed')) p(id, code, num, st)
  join public.payroll_batches b on b.batch_number = p.num;

-- Helpers (superuser only; never called inside a role-switched section).
create function pg_temp.sid(n int) returns uuid language sql as $f$ select ('b3b3b3b3-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
-- An eligible store: active, started 2025-01-01, one IDOF line ending today - p_last, in payroll batch p_batch (NULL = none),
-- history back-dated.
create function pg_temp.mk(n int, p_batch int default 2, p_status text default 'operational', p_last int default 10, p_idof boolean default true)
returns uuid language plpgsql as $f$
declare v_id uuid := pg_temp.sid(n);
begin
  insert into public.detachments (id, name, area, city, client_id, start_date, status, batch_id)
  values (v_id, 'pgTAP AC ' || n, 'NCR', 'Pgtap City', 'b3b3b3b3-0000-4000-8000-0000000000c1', '2025-01-01', p_status,
          (select b.id from public.payroll_batches b where b.batch_number = p_batch));
  if p_idof then
    insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, end_date)
    values (v_id, 'new', 'day', 'permanent', public.detachment_today_pht() - 100, public.detachment_today_pht() - p_last);
  end if;
  update public.detachment_status_history set changed_at = now() - interval '300 days' where detachment_id = v_id;
  return v_id;
end $f$;
-- True when the store is exactly as mk() left it: status as given, no end date, only its INSERT history row, no closures row.
create function pg_temp.untouched(p_id uuid, p_status text default 'operational') returns boolean language sql as $f$
  select (select status = p_status and end_date is null from public.detachments where id = p_id)
     and (select count(*) = 1 from public.detachment_status_history where detachment_id = p_id)
     and (select count(*) = 0 from public.detachment_auto_closures where detachment_id = p_id)
$f$;
create function pg_temp.mkguard(n int, p_det uuid, p_status text default 'on_duty') returns uuid language plpgsql as $f$
declare v_id uuid := ('b3b3b3b3-0000-4000-8000-0000000002' || lpad(n::text, 2, '0'))::uuid;
begin
  insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
  values (v_id, 'guard', p_status, p_det, 'pgtap', 'ac' || n);
  return v_id;
end $f$;
create function pg_temp.mkreq(n int, p_type text, p_status text, p_guard uuid, p_src uuid, p_dest uuid, p_start_off int default 0) returns uuid language plpgsql as $f$
declare v_id uuid := ('b3b3b3b3-0000-4000-8000-0000000003' || lpad(n::text, 2, '0'))::uuid;
begin
  insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted, admin_assigned_detachment_id)
  values (v_id, p_type, p_status, p_guard, 'b3b3b3b3-0000-4000-8000-0000000000a1', p_src, public.detachment_today_pht() + p_start_off, case when p_type = 'transfer' then null else public.detachment_today_pht() + p_start_off + 3 end, public.detachment_today_pht(), p_dest);
  return v_id;
end $f$;
create function pg_temp.mkmove(n int, p_type text, p_review text, p_applied boolean, p_guard uuid, p_det uuid, p_borrowed uuid default null) returns uuid language plpgsql as $f$
declare v_id uuid := ('b3b3b3b3-0000-4000-8000-0000000004' || lpad(n::text, 2, '0'))::uuid;
begin
  insert into public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, borrowed_to_detachment_id)
  values (v_id, p_guard, p_det, p_type, public.detachment_today_pht(), p_review, 'b3b3b3b3-0000-4000-8000-0000000000a1', p_applied, p_borrowed);
  return v_id;
end $f$;

-- A source store (no IDOF rows, never called) and a guard on it, for the request / movement arms.
do $d$ begin perform pg_temp.mk(90, 2, 'operational', 10, false); end $d$;
do $d$ begin perform pg_temp.mkguard(1, pg_temp.sid(90)); end $d$;
do $d$ begin perform pg_temp.mkguard(2, pg_temp.sid(90), 'resigned'); end $d$;

-- The writer-side closed-store guard (PR #1803, 20261111210000), copied verbatim: auto_close_ended_detachment (20261111230000, R8-B1)
-- closes NOTHING while public.gm_closed_store_conflict does not exist, so every arm below that expects a close needs it. Created here in
-- the test transaction (rolled back); a CREATE OR REPLACE over the real one once #1803 is on the branch is a no-op.
CREATE OR REPLACE FUNCTION public.gm_closed_store_conflict(
  p_cur_status text, p_cur_det uuid, p_new_status text, p_new_det uuid, p_lock boolean DEFAULT true)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_status text;
  v_name   text;
  v_end    date;
BEGIN
  IF p_new_det IS NULL OR public.is_permanent_out_status(p_new_status) THEN
    RETURN NULL;
  END IF;
  IF NOT (p_new_det IS DISTINCT FROM p_cur_det OR public.is_permanent_out_status(p_cur_status)) THEN
    RETURN NULL;
  END IF;

  -- plain read first: the state answer survives an RLS-restricted caller whose FOR SHARE below locks nothing
  SELECT d.status, d.name, d.end_date INTO v_status, v_name, v_end FROM public.detachments d WHERE d.id = p_new_det;
  IF NOT FOUND THEN
    RETURN NULL;   -- unknown or invisible detachment: never a conflict at the predicate level (the employees FK judges unknown ids)
  END IF;

  IF p_lock THEN
    PERFORM 1 FROM public.detachments d WHERE d.id = p_new_det FOR SHARE;   -- bounded by lock_timeout; a no-op under RLS
    -- re-read after the lock wait: READ COMMITTED sees a termination that committed while we waited
    SELECT d.status, d.name, d.end_date INTO v_status, v_name, v_end FROM public.detachments d WHERE d.id = p_new_det;
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
  END IF;

  IF v_status IS DISTINCT FROM 'terminated' THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_build_object('detachment_id', p_new_det, 'detachment_name', v_name, 'end_date', v_end);
END
$$;

-- #2900 PR 5: the gate reads the single-filing CORE (the real _gm_file_movement_core references the helper) and that the wrappers reference the core, so the gm_file_movement stand-ins below call the core.
-- #1830: the gate also needs the movement funnel's two writers, gm_commit_transition(jsonb) and gm_file_movement(jsonb), to reference the
-- helper (pg_proc.prosrc). Their real bodies are #1803's job and need most of the guard-movement schema, so the test transaction swaps in
-- minimal stand-ins with the real signature and return type whose body calls the helper (rolled back with everything else).
CREATE OR REPLACE FUNCTION public.gm_commit_transition(p jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp
AS $$ BEGIN RETURN public.gm_closed_store_conflict(NULL, NULL, NULL, NULL, false); END $$;
CREATE OR REPLACE FUNCTION public.gm_file_movement(p jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp
AS $$ BEGIN RETURN public._gm_file_movement_core(p); END $$;

-- ===== schema shape ========================================================================================================
select has_table('public', 'detachment_auto_closures', 'the closures table exists');
select has_function('public', 'auto_close_ended_detachment', array['uuid', 'date'], 'the close function exists');

-- ===== 1. eligible -> closed, with every side effect =========================================================================
do $d$ begin perform pg_temp.mk(1); end $d$;
do $d$ begin perform pg_temp.mk(2, 2, 'single_post'); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key, batch_id is not null from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000001', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text, true) $$, '1: an eligible operational store closes');
reset role;
select results_eq($$ select status, end_date from public.detachments where id = pg_temp.sid(1) $$,
  $$ select 'terminated'::text, public.detachment_today_pht() - 10 $$, '1: status terminated, end_date = the last IDOF day');
select results_eq($$ select old_status, new_status, new_end_date, changed_by is null, kind from public.detachment_status_history
    where detachment_id = pg_temp.sid(1) and new_status = 'terminated' $$,
  $$ select 'operational'::text, 'terminated'::text, public.detachment_today_pht() - 10, true, 'change'::text $$, '1: exactly one terminate history row, changed_by NULL');
select results_eq($$ select c.previous_status, c.last_end, c.detachment_id = pg_temp.sid(1),
    c.batch_id = (select h.batch_id from public.detachment_status_history h where h.detachment_id = pg_temp.sid(1) and h.new_status = 'terminated'),
    c.notified_at is null, c.audit_logged_at is null, c.closed_at is not null from public.detachment_auto_closures c where c.detachment_id = pg_temp.sid(1) $$,
  $$ select 'operational'::text, public.detachment_today_pht() - 10, true, true, true, true, true $$, '1: one closures row (previous status, last day, the history batch, nothing stamped yet)');
select is((select count(*) from public.detachment_auto_closures where detachment_id = pg_temp.sid(1)), 1::bigint, '1: exactly one closures row');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000002', public.detachment_today_pht() - 10) $$, $$ values ('closed'::text, null::text) $$, '2: a single_post store closes too');
reset role;
select is((select previous_status from public.detachment_auto_closures where detachment_id = pg_temp.sid(2)), 'single_post', '2: previous_status records single_post');
select is((select count(*) from public.admin_notifications where type = 'detachment.auto_closed'), 0::bigint, 'the function itself sends no notice (the job does)');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000001', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'not_candidate'::text) $$, '1b: the same call again on the now-terminated store is held not_candidate');
reset role;
select is((select count(*) from public.detachment_auto_closures where detachment_id = pg_temp.sid(1)), 1::bigint, '1b: still exactly one closures row (second call wrote nothing)');

-- ===== 1c. the writer-guard gate (R8-B1): no gm_closed_store_conflict -> nothing closes ==========================================
do $d$ begin perform pg_temp.mk(95); end $d$;
drop function public.gm_closed_store_conflict(text, uuid, text, uuid, boolean);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key, batch_id from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000095', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'writer_guard_missing'::text, null::uuid) $$, '1c: an eligible store is held writer_guard_missing while the writer-side closed-store guard is missing');
reset role;
select ok(pg_temp.untouched(pg_temp.sid(95)), '1c: nothing written (status, history and closures row untouched)');
-- control: the guard back, the very same call closes it
CREATE OR REPLACE FUNCTION public.gm_closed_store_conflict(
  p_cur_status text, p_cur_det uuid, p_new_status text, p_new_det uuid, p_lock boolean DEFAULT true)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_status text;
  v_name   text;
  v_end    date;
BEGIN
  IF p_new_det IS NULL OR public.is_permanent_out_status(p_new_status) THEN
    RETURN NULL;
  END IF;
  IF NOT (p_new_det IS DISTINCT FROM p_cur_det OR public.is_permanent_out_status(p_cur_status)) THEN
    RETURN NULL;
  END IF;

  -- plain read first: the state answer survives an RLS-restricted caller whose FOR SHARE below locks nothing
  SELECT d.status, d.name, d.end_date INTO v_status, v_name, v_end FROM public.detachments d WHERE d.id = p_new_det;
  IF NOT FOUND THEN
    RETURN NULL;   -- unknown or invisible detachment: never a conflict at the predicate level (the employees FK judges unknown ids)
  END IF;

  IF p_lock THEN
    PERFORM 1 FROM public.detachments d WHERE d.id = p_new_det FOR SHARE;   -- bounded by lock_timeout; a no-op under RLS
    -- re-read after the lock wait: READ COMMITTED sees a termination that committed while we waited
    SELECT d.status, d.name, d.end_date INTO v_status, v_name, v_end FROM public.detachments d WHERE d.id = p_new_det;
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
  END IF;

  IF v_status IS DISTINCT FROM 'terminated' THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_build_object('detachment_id', p_new_det, 'detachment_name', v_name, 'end_date', v_end);
END
$$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000095', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '1c control: with the guard installed the same call closes the store');
reset role;
select is((select status from public.detachments where id = pg_temp.sid(95)), 'terminated', '1c control: the store is terminated');
select ok(position('detachment_auto_close_writer_guard_ready' in (select prosrc from pg_proc where oid = 'public.auto_close_ended_detachment(uuid,date)'::regprocedure)) > 0, '1c: the function body still gates on gm_closed_store_conflict');

-- ===== 1d. #1830: the helper alone is not enough - both writers must call it =========================================================
do $d$ begin perform pg_temp.mk(96); end $d$;
CREATE OR REPLACE FUNCTION public.gm_commit_transition(p jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp
AS $$ BEGIN RETURN NULL; END $$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key, batch_id from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000096', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'writer_guard_missing'::text, null::uuid) $$, '1d: helper present but gm_commit_transition does not reference it -> held writer_guard_missing');
reset role;
select ok(pg_temp.untouched(pg_temp.sid(96)), '1d: nothing written (commit unwired)');
CREATE OR REPLACE FUNCTION public.gm_commit_transition(p jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp
AS $$ BEGIN RETURN public.gm_closed_store_conflict(NULL, NULL, NULL, NULL, false); END $$;
CREATE OR REPLACE FUNCTION public.gm_file_movement(p jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp
AS $$ BEGIN RETURN NULL; END $$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key, batch_id from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000096', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'writer_guard_missing'::text, null::uuid) $$, '1d: helper present but gm_file_movement does not reference it -> held writer_guard_missing');
reset role;
select ok(pg_temp.untouched(pg_temp.sid(96)), '1d: nothing written (file movement unwired)');
drop function public.gm_file_movement(jsonb);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key, batch_id from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000096', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'writer_guard_missing'::text, null::uuid) $$, '1d: gm_file_movement missing -> held writer_guard_missing');
reset role;
CREATE OR REPLACE FUNCTION public.gm_file_movement(p jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp
AS $$ BEGIN RETURN public._gm_file_movement_core(p); END $$;
drop function public.gm_commit_transition(jsonb);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key, batch_id from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000096', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'writer_guard_missing'::text, null::uuid) $$, '1d: gm_commit_transition missing -> held writer_guard_missing');
reset role;
select ok(pg_temp.untouched(pg_temp.sid(96)), '1d: nothing written (a writer missing)');
-- control: both writers wired again, the very same call closes it
CREATE OR REPLACE FUNCTION public.gm_commit_transition(p jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp
AS $$ BEGIN RETURN public.gm_closed_store_conflict(NULL, NULL, NULL, NULL, false); END $$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000096', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '1d control: with the helper and both writers wired the same call closes the store');
reset role;
select is((select status from public.detachments where id = pg_temp.sid(96)), 'terminated', '1d control: the store is terminated');

-- ===== 1e. R9-F1: the body marker the runner requires ==================================================================================
select has_function('public', 'detachment_auto_close_body_version', array[]::text[], '1e: the body marker exists');
select ok((select not prosecdef and provolatile = 's' and proconfig @> array['search_path=public, pg_temp']
             from pg_proc where oid = 'public.detachment_auto_close_body_version()'::regprocedure), '1e: marker is SECURITY INVOKER, STABLE, search_path pinned');
select ok(not has_function_privilege('anon', 'public.detachment_auto_close_body_version()', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.detachment_auto_close_body_version()', 'EXECUTE')
  and has_function_privilege('service_role', 'public.detachment_auto_close_body_version()', 'EXECUTE'), '1e: marker EXECUTE: anon and authenticated no, service_role yes');
select ok(not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where p.oid = 'public.detachment_auto_close_body_version()'::regprocedure and a.grantee = 0), '1e: marker: PUBLIC holds no EXECUTE');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.detachment_auto_close_body_version(), 3, '1e: service_role reads body version 3');
reset role;
set local role authenticated;
select throws_ok($$ select public.detachment_auto_close_body_version() $$, '42501', null, '1e: authenticated cannot call the marker');
reset role;
-- R10-F1: the marker is DERIVED from the installed body. A body without the gate's literal answer 'writer_guard_missing'::text (what a rollback
-- to 20261110140000 installs; the real old body is re-installed in scripts/sql-arms/20261111230000-*.mjs, here same-signature stand-ins) answers < 2, and
-- so does a body that only mentions the words in a comment, and a missing function (fail-closed). The stand-ins are installed inside a plpgsql
-- sub-transaction that is rolled back by a raised exception, so the real body is back for everything below; the two marker answers are copied
-- into a temp table from the handler (outside the rolled-back sub-transaction) and ASSERTED after it. Asserting inside a savepoint that is then rolled
-- back would erase a failure from pgTAP's __tcache__ failed count.
create temp table r10f1_marker (k text primary key, v int);
do $d$
declare v_plain int; v_comment int; v_v2 int; v_missing int;
begin
  begin
    create or replace function public.auto_close_ended_detachment(p_id uuid, p_expected_last_end date)
    returns table (outcome text, hold_key text, batch_id uuid) language sql as $b$ select 'closed'::text, null::text, null::uuid $b$;
    v_plain := public.detachment_auto_close_body_version();
    create or replace function public.auto_close_ended_detachment(p_id uuid, p_expected_last_end date)
    returns table (outcome text, hold_key text, batch_id uuid) language sql as $b$
      -- a later body that dropped the gate but kept this note: writer_guard_missing
      select 'closed'::text, null::text, null::uuid $b$;
    v_comment := public.detachment_auto_close_body_version();
    -- the 20261111230000 body: it answers the gate literal inline but does not call the shared twin -> version 2, below what the runner requires (3)
    create or replace function public.auto_close_ended_detachment(p_id uuid, p_expected_last_end date)
    returns table (outcome text, hold_key text, batch_id uuid) language sql as $b$ select 'held'::text, 'writer_guard_missing'::text, null::uuid $b$;
    v_v2 := public.detachment_auto_close_body_version();
    drop function public.auto_close_ended_detachment(uuid, date);
    v_missing := public.detachment_auto_close_body_version();
    raise exception 'r10f1_rollback';
  exception when raise_exception then
    if sqlerrm <> 'r10f1_rollback' then raise; end if;
  end;
  insert into r10f1_marker values ('plain', v_plain), ('comment_only', v_comment), ('missing', v_missing), ('v2_body', v_v2);
end $d$;
select cmp_ok((select v from r10f1_marker where k = 'plain'), '<', 2, '1e/R10-F1: a body without the writer_guard_missing gate makes the marker answer < 2');
select cmp_ok((select v from r10f1_marker where k = 'comment_only'), '<', 2, '1e/R10-F1: a body that only mentions writer_guard_missing in a comment (no gate literal) makes the marker answer < 2');
select cmp_ok((select v from r10f1_marker where k = 'missing'), '<', 2, '1e/R10-F1: a missing function makes the marker answer < 2 (fail-closed)');
select is((select v from r10f1_marker where k = 'v2_body'), 2, '1e: the previous (inline-gate) body answers 2, below the 3 the runner requires');
select is(public.detachment_auto_close_body_version(), 3, '1e/R10-F1: the real body is back after the stand-ins (marker answers 3 again)');

-- ===== 2. candidate rules =====================================================================================================

-- 3 open-ended IDOF row
do $d$ begin perform pg_temp.mk(3); end $d$;
insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, end_date) values (pg_temp.sid(3), 'new', 'night', 'permanent', public.detachment_today_pht() - 100, null);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000003', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'not_candidate'::text) $$, '3 open-ended IDOF row: held not_candidate');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000003', 'operational'), '3 open-ended IDOF row: nothing written (status, end_date, history, closures)');
delete from public.idof_entries where detachment_id = pg_temp.sid(3) and end_date is null;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000003', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '3 open-ended IDOF row: positive control — closes once the condition is gone');
reset role;

-- 4 future IDOF row
do $d$ begin perform pg_temp.mk(4); end $d$;
insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, end_date) values (pg_temp.sid(4), 'new', 'night', 'permanent', public.detachment_today_pht() - 100, public.detachment_today_pht() + 5);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000004', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'not_candidate'::text) $$, '4 future IDOF row: held not_candidate');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000004', 'operational'), '4 future IDOF row: nothing written (status, end_date, history, closures)');
delete from public.idof_entries where detachment_id = pg_temp.sid(4) and end_date > public.detachment_today_pht();
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000004', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '4 future IDOF row: positive control — closes once the condition is gone');
reset role;

-- 5 IDOF row ending today (not before today)
do $d$ begin perform pg_temp.mk(5, 2, 'operational', 0); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000005', public.detachment_today_pht()) $$,
  $$ values ('held'::text, 'not_candidate'::text) $$, '5 IDOF row ending today (not before today): held not_candidate');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000005', 'operational'), '5 IDOF row ending today (not before today): nothing written (status, end_date, history, closures)');
update public.idof_entries set end_date = public.detachment_today_pht() - 1 where detachment_id = pg_temp.sid(5);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000005', public.detachment_today_pht() - 1) $$,
  $$ values ('closed'::text, null::text) $$, '5 IDOF row ending today (not before today): positive control — closes once the condition is gone');
reset role;

-- 6 wrong expected last end (rows ending -30 and -10; caller says -30)
do $d$ begin perform pg_temp.mk(6); end $d$;
insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, end_date) values (pg_temp.sid(6), 'decrease', 'night', 'permanent', public.detachment_today_pht() - 100, public.detachment_today_pht() - 30);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000006', public.detachment_today_pht() - 30) $$,
  $$ values ('held'::text, 'stale'::text) $$, '6 wrong expected last end (rows ending -30 and -10; caller says -30): held stale');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000006', 'operational'), '6 wrong expected last end (rows ending -30 and -10; caller says -30): nothing written (status, end_date, history, closures)');
-- (control: the same store with the right expected last end)
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000006', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '6 wrong expected last end (rows ending -30 and -10; caller says -30): positive control — closes once the condition is gone');
reset role;

-- 7 no IDOF rows at all
do $d$ begin perform pg_temp.mk(7, 2, 'operational', 10, false); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000007', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'not_candidate'::text) $$, '7 no IDOF rows at all: held not_candidate');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000007', 'operational'), '7 no IDOF rows at all: nothing written (status, end_date, history, closures)');
insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, end_date) values (pg_temp.sid(7), 'new', 'day', 'permanent', public.detachment_today_pht() - 100, public.detachment_today_pht() - 10);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000007', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '7 no IDOF rows at all: positive control — closes once the condition is gone');
reset role;

-- 8 already terminated: held, and nothing written
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date, batch_id)
values (pg_temp.sid(8), 'pgTAP AC 8', 'NCR', 'Pgtap City', 'b3b3b3b3-0000-4000-8000-0000000000c1', '2025-01-01', 'terminated', public.detachment_today_pht() - 10,
        (select b.id from public.payroll_batches b where b.batch_number = 2));
insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, end_date) values (pg_temp.sid(8), 'new', 'day', 'permanent', public.detachment_today_pht() - 100, public.detachment_today_pht() - 10);
select set_config('pgtap.h8', (select count(*) from public.detachment_status_history where detachment_id = pg_temp.sid(8))::text, true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000008', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'not_candidate'::text) $$, '8: an already-terminated store is held not_candidate');
reset role;
select ok((select count(*) from public.detachment_status_history where detachment_id = pg_temp.sid(8)) = current_setting('pgtap.h8')::bigint
  and (select count(*) = 0 from public.detachment_auto_closures where detachment_id = pg_temp.sid(8)), '8: nothing written');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000009999', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'not_candidate'::text) $$, '9: an unknown store id is held not_candidate');
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment(NULL, public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'not_candidate'::text) $$, '10: a NULL store id is held not_candidate');
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000007', NULL) $$,
  $$ values ('held'::text, 'not_candidate'::text) $$, '10b: a NULL expected last end is held not_candidate');
reset role;

-- ===== 3. holds 2-7 =============================================================================================================

-- 11 hold main_office
do $d$ begin perform pg_temp.mk(11); end $d$;
update public.detachments set is_main_office = true where id = pg_temp.sid(11);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000011', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'main_office'::text) $$, '11 hold main_office: held main_office');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000011', 'operational'), '11 hold main_office: nothing written (status, end_date, history, closures)');
update public.detachments set is_main_office = false where id = pg_temp.sid(11);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000011', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '11 hold main_office: positive control — closes once the condition is gone');
reset role;

-- 12 hold live_subs (a non-terminated sub)
do $d$ begin perform pg_temp.mk(12); end $d$;
insert into public.detachments (id, name, area, city, client_id, start_date, parent_detachment_id)
  values (pg_temp.sid(13), 'pgTAP AC 13 sub', 'NCR', 'Pgtap City', 'b3b3b3b3-0000-4000-8000-0000000000c1', '2025-01-01', pg_temp.sid(12));
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000012', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'live_subs'::text) $$, '12 hold live_subs (a non-terminated sub): held live_subs');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000012', 'operational'), '12 hold live_subs (a non-terminated sub): nothing written (status, end_date, history, closures)');
update public.detachments set status = 'terminated', end_date = public.detachment_today_pht() - 1 where id = pg_temp.sid(13);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000012', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '12 hold live_subs (a non-terminated sub): positive control — closes once the condition is gone');
reset role;

-- 14 hold guards_posted (on_duty guard)
do $d$ begin perform pg_temp.mk(14); end $d$;
do $d$ begin perform pg_temp.mkguard(14, pg_temp.sid(14)); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000014', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'guards_posted'::text) $$, '14 hold guards_posted (on_duty guard): held guards_posted');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000014', 'operational'), '14 hold guards_posted (on_duty guard): nothing written (status, end_date, history, closures)');
update public.employees set status = 'resigned' where id = ('b3b3b3b3-0000-4000-8000-0000000002' || '14')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000014', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '14 hold guards_posted (on_duty guard): positive control — closes once the condition is gone');
reset role;

-- 15 hold guards_posted (issued_assignment_order guard counts as posted)
do $d$ begin perform pg_temp.mk(15); end $d$;
do $d$ begin perform pg_temp.mkguard(15, pg_temp.sid(15), 'issued_assignment_order'); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000015', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'guards_posted'::text) $$, '15 hold guards_posted (issued_assignment_order guard counts as posted): held guards_posted');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000015', 'operational'), '15 hold guards_posted (issued_assignment_order guard counts as posted): nothing written (status, end_date, history, closures)');
update public.employees set status = 'dismissed' where id = ('b3b3b3b3-0000-4000-8000-0000000002' || '15')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000015', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '15 hold guards_posted (issued_assignment_order guard counts as posted): positive control — closes once the condition is gone');
reset role;

-- 16 every permanent-out status is NOT posted: a store with only dismissed/backout/resigned/awol_permanent/deceased guards closes
do $d$ begin perform pg_temp.mk(16); end $d$;
do $d$ begin perform pg_temp.mkguard(16, pg_temp.sid(16), 'dismissed'), pg_temp.mkguard(17, pg_temp.sid(16), 'backout'), pg_temp.mkguard(18, pg_temp.sid(16), 'resigned'),
       pg_temp.mkguard(19, pg_temp.sid(16), 'awol_permanent'), pg_temp.mkguard(20, pg_temp.sid(16), 'deceased'); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000016', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '16: five permanently-out guards do not hold the store');
reset role;

-- ===== 4. hold incoming (a): transfer requests ==================================================================================

-- 40 approved transfer to this store
do $d$ begin perform pg_temp.mk(40); end $d$;
do $d$ begin perform pg_temp.mkreq(40, 'transfer', 'approved', ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(90), pg_temp.sid(40), 0); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000040', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'incoming'::text) $$, '40 approved transfer to this store: held incoming');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000040', 'operational'), '40 approved transfer to this store: nothing written (status, end_date, history, closures)');
update public.guard_requests set status = 'cancelled' where id = ('b3b3b3b3-0000-4000-8000-0000000003' || '40')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000040', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '40 approved transfer to this store: positive control — closes once the condition is gone');
reset role;

-- 41 pending transfer dated 60 days ahead (future-dated counts)
do $d$ begin perform pg_temp.mk(41); end $d$;
do $d$ begin perform pg_temp.mkreq(41, 'transfer', 'pending', ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(90), pg_temp.sid(41), 60); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000041', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'incoming'::text) $$, '41 pending transfer dated 60 days ahead (future-dated counts): held incoming');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000041', 'operational'), '41 pending transfer dated 60 days ahead (future-dated counts): nothing written (status, end_date, history, closures)');
update public.guard_requests set status = 'cancelled' where id = ('b3b3b3b3-0000-4000-8000-0000000003' || '41')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000041', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '41 pending transfer dated 60 days ahead (future-dated counts): positive control — closes once the condition is gone');
reset role;

-- 42 flagged transfer
do $d$ begin perform pg_temp.mk(42); end $d$;
do $d$ begin perform pg_temp.mkreq(42, 'transfer', 'flagged', ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(90), pg_temp.sid(42), 0); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000042', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'incoming'::text) $$, '42 flagged transfer: held incoming');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000042', 'operational'), '42 flagged transfer: nothing written (status, end_date, history, closures)');
update public.guard_requests set status = 'cancelled' where id = ('b3b3b3b3-0000-4000-8000-0000000003' || '42')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000042', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '42 flagged transfer: positive control — closes once the condition is gone');
reset role;

-- 43..47: requests that are NOT incoming close at once (each is a control for the arms above)
do $d$ begin perform pg_temp.mk(43), pg_temp.mk(44), pg_temp.mk(45), pg_temp.mk(46), pg_temp.mk(47); end $d$;
do $d$ begin perform pg_temp.mkreq(43, 'transfer', 'approved', ('b3b3b3b3-0000-4000-8000-0000000002' || '02')::uuid, pg_temp.sid(90), pg_temp.sid(43)); end $d$;   -- subject guard resigned
do $d$ begin perform pg_temp.mkreq(44, 'vacation_leave', 'approved', ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(90), pg_temp.sid(44)); end $d$;  -- not a transfer
do $d$ begin perform pg_temp.mkreq(45, 'transfer', 'cancelled', ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(90), pg_temp.sid(45)); end $d$;
do $d$ begin perform pg_temp.mkmove(1, 'suspended', 'acknowledged', true, ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(90)); end $d$;
do $d$ begin perform pg_temp.mkreq(46, 'transfer', 'approved', ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(90), pg_temp.sid(46)); end $d$;
update public.guard_requests set materialized_movement_id = ('b3b3b3b3-0000-4000-8000-0000000004' || '01')::uuid where id = ('b3b3b3b3-0000-4000-8000-0000000003' || '46')::uuid;  -- already materialized
do $d$ begin perform pg_temp.mkreq(47, 'transfer', 'approved', ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(90), pg_temp.sid(90)); end $d$;  -- approved, but to ANOTHER store
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000043', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '43: an approved transfer whose subject guard is permanently out (resigned) is not incoming');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000044', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '44: an approved non-transfer request is not incoming');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000045', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '45: a cancelled transfer is not incoming');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000046', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '46: an already-materialized transfer is not incoming');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000047', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '47: an approved transfer to another store is not incoming');
reset role;

-- ===== 5. hold incoming (b): assignment-order / borrowed-duty movements in the review queue ====================================

-- 50 pending assignment_order, not applied
do $d$ begin perform pg_temp.mk(50); end $d$;
do $d$ begin perform pg_temp.mkmove(50, 'assignment_order', 'pending', false, ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(50)); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000050', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'incoming'::text) $$, '50 pending assignment_order, not applied: held incoming');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000050', 'operational'), '50 pending assignment_order, not applied: nothing written (status, end_date, history, closures)');
update public.guard_movement_reports set applied_to_status = true where id = ('b3b3b3b3-0000-4000-8000-0000000004' || '50')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000050', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '50 pending assignment_order, not applied: positive control — closes once the condition is gone');
reset role;

-- 51 needs_review on_duty_borrowed to this store
do $d$ begin perform pg_temp.mk(51); end $d$;
do $d$ begin perform pg_temp.mkmove(51, 'on_duty_borrowed', 'needs_review', false, ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(90), pg_temp.sid(51)); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000051', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'incoming'::text) $$, '51 needs_review on_duty_borrowed to this store: held incoming');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000051', 'operational'), '51 needs_review on_duty_borrowed to this store: nothing written (status, end_date, history, closures)');
update public.guard_movement_reports set review_status = 'acknowledged' where id = ('b3b3b3b3-0000-4000-8000-0000000004' || '51')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000051', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '51 needs_review on_duty_borrowed to this store: positive control — closes once the condition is gone');
reset role;

-- 52..54: movements that are NOT incoming close at once
do $d$ begin perform pg_temp.mk(52), pg_temp.mk(53), pg_temp.mk(54); end $d$;
do $d$ begin perform pg_temp.mkmove(52, 'assignment_order', 'acknowledged', false, ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(52)); end $d$;
do $d$ begin perform pg_temp.mkmove(53, 'suspended', 'pending', false, ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(53)); end $d$;
do $d$ begin perform pg_temp.mkmove(54, 'on_duty_borrowed', 'pending', false, ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(54), pg_temp.sid(90)); end $d$;  -- borrowed to ANOTHER store
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000052', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '52: an already-acknowledged assignment order is not incoming');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000053', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '53: a pending movement of another type is not incoming');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000054', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '54: a borrowed-duty movement to another store is not incoming (only its borrowed-to store counts)');
reset role;

-- ===== 5b. hold guard_on_loan: an applied borrowed-duty loan whose prior store is this one (R1-B2) =============================
-- Applying a loan moves employees.detachment_id to the borrower and records this store as prior_detachment_id; cron_return_due_borrowed later
-- writes the guard back here whatever this store's status. The loan is outstanding while review_status = 'borrowed' and returned_at IS NULL.
-- (The guard row itself stays on store 90 here: the point is that hold guards_posted does NOT see it.)
create function pg_temp.mkloan(n int, p_prior uuid, p_review text default 'borrowed', p_expected int default null, p_returned boolean default false) returns uuid language plpgsql as $f$
declare v_id uuid := pg_temp.mkmove(n, 'on_duty_borrowed', p_review, true, ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(90), pg_temp.sid(90));
begin
  update public.guard_movement_reports set prior_detachment_id = p_prior,
    expected_return = case when p_expected is null then null else public.detachment_today_pht() + p_expected end,
    returned_at = case when p_returned then now() else null end
   where id = v_id;
  return v_id;
end $f$;

-- 60 outstanding loan, no expected_return (open-ended)
do $d$ begin perform pg_temp.mk(60); end $d$;
do $d$ begin perform pg_temp.mkloan(60, pg_temp.sid(60)); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000060', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'guard_on_loan'::text) $$, '60 outstanding loan, no expected_return: held guard_on_loan');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000060', 'operational'), '60 outstanding loan, no expected_return: nothing written (status, end_date, history, closures)');
update public.guard_movement_reports set returned_at = now() where id = ('b3b3b3b3-0000-4000-8000-0000000004' || '60')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000060', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '60 outstanding loan, no expected_return: positive control — closes once the guard is returned');
reset role;

-- 61 outstanding loan with a future expected_return
do $d$ begin perform pg_temp.mk(61); end $d$;
do $d$ begin perform pg_temp.mkloan(61, pg_temp.sid(61), 'borrowed', 30); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000061', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'guard_on_loan'::text) $$, '61 outstanding loan, expected_return in 30 days: held guard_on_loan');
reset role;
update public.guard_movement_reports set review_status = 'cancelled' where id = ('b3b3b3b3-0000-4000-8000-0000000004' || '61')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000061', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '61 outstanding loan, expected_return in 30 days: positive control — closes once the loan is cancelled');
reset role;

-- 62..64: loans that are NOT outstanding for this store
do $d$ begin perform pg_temp.mk(62), pg_temp.mk(63), pg_temp.mk(64); end $d$;
do $d$ begin perform pg_temp.mkloan(62, pg_temp.sid(62), 'borrowed', -5, true); end $d$;   -- already returned
do $d$ begin perform pg_temp.mkloan(63, pg_temp.sid(90)); end $d$;                        -- outstanding, but this guard's home is ANOTHER store
do $d$ begin perform pg_temp.mkloan(64, pg_temp.sid(64), 'withdrawn'); end $d$;            -- withdrawn, no longer borrowed
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000062', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '62: a loan already returned (returned_at set) does not hold');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000063', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '63: an outstanding loan whose prior store is another store does not hold this one');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000064', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '64: a withdrawn loan (review_status no longer borrowed) does not hold');
reset role;


-- ===== 5c. R2-B1 / R2-F1: flagged (and legacy acknowledged) movements are APPLIED, and their exits revert the guard back here ======
-- pending/needs_review -> flagged applies a movement of ANY type; flagged -> pending / cancelled / withdrawn reverts it, writing the prior
-- status (and for an assignment order or a loan the prior store) back. So the closed store would get a not-inactive guard back.
-- 70/71 widen hold guard_on_loan (flagged, legacy acknowledged loans); 72..77 are the new hold movement_disputed.

-- 70 flagged loan (applied, the guard sits on the borrower)
do $d$ begin perform pg_temp.mk(70); end $d$;
do $d$ begin perform pg_temp.mkloan(70, pg_temp.sid(70), 'flagged'); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000070', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'guard_on_loan'::text) $$, '70 flagged loan: held guard_on_loan');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000070', 'operational'), '70 flagged loan: nothing written (status, end_date, history, closures)');
update public.guard_movement_reports set review_status = 'cancelled' where id = ('b3b3b3b3-0000-4000-8000-0000000004' || '70')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000070', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '70 flagged loan: positive control — closes once the loan is cancelled');
reset role;

-- 71 legacy acknowledged loan
do $d$ begin perform pg_temp.mk(71); end $d$;
do $d$ begin perform pg_temp.mkloan(71, pg_temp.sid(71), 'acknowledged'); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000071', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'guard_on_loan'::text) $$, '71 acknowledged loan: held guard_on_loan');
reset role;
update public.guard_movement_reports set returned_at = now() where id = ('b3b3b3b3-0000-4000-8000-0000000004' || '71')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000071', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '71 acknowledged loan: positive control — closes once the guard is returned');
reset role;

-- 79..81 (R3-F1): a loan the roster / stats import FILED as a return is acknowledged, applied and never gets returned_at; the lifecycle trigger
-- (20261105120000 D7h/F6) freezes it for every session role, so it can neither be returned nor revert the guard here. It must not hold.
-- The marker is roster_import_movements.status_audit_id IS NOT NULL (what isSystemFiledImportReturn / the trigger key on).
create function pg_temp.mkaud(p_emp uuid) returns bigint language sql as $f$
  insert into public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at)
  values (p_emp, 'on_vacation_leave', 'borrowed', null, now()) returning id
$f$;
-- 79 acknowledged loan with an import provenance row that names its status flip (filed return): not held
do $d$ begin perform pg_temp.mk(79); end $d$;
do $d$ begin perform pg_temp.mkloan(79, pg_temp.sid(79), 'acknowledged'); end $d$;
insert into public.roster_import_movements (movement_id, run_day, created_at, import_effective_date, status_audit_id)
  values (('b3b3b3b3-0000-4000-8000-0000000004' || '79')::uuid, public.detachment_today_pht(), now(), public.detachment_today_pht(),
          pg_temp.mkaud(('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid));
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000079', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '79: an acknowledged loan the import filed as a return (status_audit_id set) does not hold');
reset role;
-- 80 positive control: the same loan with a provenance row WITHOUT status_audit_id (an import out-movement shape) still holds
do $d$ begin perform pg_temp.mk(80); end $d$;
do $d$ begin perform pg_temp.mkloan(80, pg_temp.sid(80), 'acknowledged'); end $d$;
insert into public.roster_import_movements (movement_id, run_day, created_at, import_effective_date, status_audit_id)
  values (('b3b3b3b3-0000-4000-8000-0000000004' || '80')::uuid, public.detachment_today_pht(), now(), public.detachment_today_pht(), null);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000080', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'guard_on_loan'::text) $$, '80: positive control — the same acknowledged loan without the filed-return marker still holds guard_on_loan');
reset role;
-- 81 filed through the real recorder trigger (system actor + import notes + eaglewatch.return_audit_id), as the roster reseed / stats import do
do $d$ begin perform pg_temp.mk(81); end $d$;
do $d$ begin perform pg_temp.mkguard(31, pg_temp.sid(90), 'borrowed'); end $d$;
select set_config('eaglewatch.return_audit_id', pg_temp.mkaud(('b3b3b3b3-0000-4000-8000-0000000002' || '31')::uuid)::text, true);
insert into public.guard_movement_reports (id, guard_id, detachment_id, borrowed_to_detachment_id, movement_type, effective_date, review_status, submitted_by, reviewer_id,
                                           reviewed_at, applied_to_status, prior_status, prior_detachment_id, notes, created_at)
values (('b3b3b3b3-0000-4000-8000-0000000004' || '81')::uuid, ('b3b3b3b3-0000-4000-8000-0000000002' || '31')::uuid, pg_temp.sid(90), pg_temp.sid(90), 'on_duty_borrowed',
        public.detachment_today_pht(), 'acknowledged', '00000000-0000-0000-0000-0000000005a5', '00000000-0000-0000-0000-0000000005a5', now(), true, 'on_vacation_leave',
        pg_temp.sid(81), 'Auto-filed by roster reseed — sheet moved status on_vacation_leave → borrowed (pgTAP fixture)', now());
select set_config('eaglewatch.return_audit_id', '', true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000081', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '81: a return filed through the real import recorder (status_audit_id written by the trigger) does not hold');
reset role;

-- 72 flagged assignment order out of this store
do $d$ begin perform pg_temp.mk(72); end $d$;
do $d$ begin perform pg_temp.mkmove(72, 'assignment_order', 'flagged', true, ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(90)); end $d$;
update public.guard_movement_reports set prior_detachment_id = pg_temp.sid(72), prior_status = 'on_duty' where id = ('b3b3b3b3-0000-4000-8000-0000000004' || '72')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000072', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'movement_disputed'::text) $$, '72 flagged assignment order from this store: held movement_disputed');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000072', 'operational'), '72 flagged assignment order: nothing written (status, end_date, history, closures)');
update public.guard_movement_reports set review_status = 'cancelled' where id = ('b3b3b3b3-0000-4000-8000-0000000004' || '72')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000072', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '72 flagged assignment order: positive control — closes once the movement is cancelled');
reset role;

-- 73 flagged resignation of a guard still on this store (the guard is already resigned, so hold guards_posted does not see it)
do $d$ begin perform pg_temp.mk(73); end $d$;
do $d$ begin perform pg_temp.mkguard(73, pg_temp.sid(73), 'resigned'); end $d$;
do $d$ begin perform pg_temp.mkmove(73, 'resigned', 'flagged', true, ('b3b3b3b3-0000-4000-8000-0000000002' || '73')::uuid, pg_temp.sid(73)); end $d$;
update public.guard_movement_reports set prior_status = 'on_duty' where id = ('b3b3b3b3-0000-4000-8000-0000000004' || '73')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000073', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'movement_disputed'::text) $$, '73 flagged resignation, guard still on this store: held movement_disputed');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000073', 'operational'), '73 flagged resignation: nothing written (status, end_date, history, closures)');
update public.guard_movement_reports set review_status = 'cancelled' where id = ('b3b3b3b3-0000-4000-8000-0000000004' || '73')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000073', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '73 flagged resignation: positive control — closes once the movement is cancelled');
reset role;

-- 74 flagged exit whose snapshot status is itself inactive: reverting it leaves the guard inactive, so nothing comes back
do $d$ begin perform pg_temp.mk(74); end $d$;
do $d$ begin perform pg_temp.mkguard(74, pg_temp.sid(74), 'resigned'); end $d$;
do $d$ begin perform pg_temp.mkmove(74, 'dismissed', 'flagged', true, ('b3b3b3b3-0000-4000-8000-0000000002' || '74')::uuid, pg_temp.sid(74)); end $d$;
update public.guard_movement_reports set prior_status = 'resigned' where id = ('b3b3b3b3-0000-4000-8000-0000000004' || '74')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000074', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '74 flagged exit with an inactive prior_status: not held');
reset role;

-- 75 flagged exit with a NULL snapshot status counts as not inactive (stricter side)
do $d$ begin perform pg_temp.mk(75); end $d$;
do $d$ begin perform pg_temp.mkguard(75, pg_temp.sid(75), 'backout'); end $d$;
do $d$ begin perform pg_temp.mkmove(75, 'backout', 'flagged', true, ('b3b3b3b3-0000-4000-8000-0000000002' || '75')::uuid, pg_temp.sid(75)); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000075', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'movement_disputed'::text) $$, '75 flagged exit with a NULL prior_status: held movement_disputed');
reset role;
update public.guard_movement_reports set prior_status = 'resigned' where id = ('b3b3b3b3-0000-4000-8000-0000000004' || '75')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000075', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '75 flagged exit: positive control — closes once the snapshot status is inactive');
reset role;

-- 76 flagged exit of a guard that sits on ANOTHER store; 77 flagged loan already returned (disputed, not guard_on_loan); 78 flagged AO not applied
do $d$ begin perform pg_temp.mk(76), pg_temp.mk(77), pg_temp.mk(78); end $d$;
do $d$ begin perform pg_temp.mkmove(76, 'resigned', 'flagged', true, ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(76)); end $d$;
update public.guard_movement_reports set prior_status = 'on_duty' where id = ('b3b3b3b3-0000-4000-8000-0000000004' || '76')::uuid;
do $d$ begin perform pg_temp.mkloan(77, pg_temp.sid(77), 'flagged', null, true); end $d$;
do $d$ begin perform pg_temp.mkmove(78, 'assignment_order', 'flagged', false, ('b3b3b3b3-0000-4000-8000-0000000002' || '01')::uuid, pg_temp.sid(90)); end $d$;
update public.guard_movement_reports set prior_detachment_id = pg_temp.sid(78) where id = ('b3b3b3b3-0000-4000-8000-0000000004' || '78')::uuid;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000076', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '76: a flagged exit of a guard who sits on another store does not hold');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000077', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'movement_disputed'::text) $$, '77: a flagged loan already returned is held movement_disputed (a revert would still send the guard back)');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000078', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '78: a flagged assignment order that was never applied does not hold');
reset role;

-- ===== 6. hold reactivated_after ================================================================================================
do $d$ begin perform pg_temp.mk(25); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000025', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '25: closes first (service role)');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b3b3b3b3-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok($$ select * from public.set_detachment_status(array['b3b3b3b3-0000-4000-8000-000000000025'::uuid], 'operational', null, 'mistake') $$, '25: an authenticated admin reactivates the auto-closed store as a mistake (no ownership needed)');
reset role;
select is((select status from public.detachments where id = pg_temp.sid(25)), 'operational', '25: the store is active again');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000025', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'reactivated_after'::text) $$, '25: the job is now held reactivated_after');
reset role;
select ok((select count(*) = 1 from public.detachment_auto_closures where detachment_id = pg_temp.sid(25))
  and (select status = 'operational' and end_date is null from public.detachments where id = pg_temp.sid(25)), '25: the held call wrote nothing (still one closures row, still active)');
update public.detachment_status_history set changed_at = now() - interval '300 days' where detachment_id = pg_temp.sid(25);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000025', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '25: positive control — with the history older than the last day it closes again');
reset role;
select is((select count(*) from public.detachment_auto_closures where detachment_id = pg_temp.sid(25)), 2::bigint, '25: the second close wrote its own closures row');

-- PHT midnight around the last day (today - 10): 23:59:59 PHT on the last day is NOT after it; 00:00:00 PHT the next day IS
do $d$ begin perform pg_temp.mk(26), pg_temp.mk(27); end $d$;
update public.detachment_status_history set changed_at = (((public.detachment_today_pht() - 10)::timestamp + interval '23 hours 59 minutes 59 seconds') at time zone 'Asia/Manila') where detachment_id = pg_temp.sid(26);
update public.detachment_status_history set changed_at = (((public.detachment_today_pht() - 9)::timestamp + interval '0 seconds') at time zone 'Asia/Manila') where detachment_id = pg_temp.sid(27);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000026', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '26: history stamped 23:59:59 PHT on the last day does not hold (positive control)');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000027', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'created_after'::text) $$, '27: an INSERT history row stamped 00:00:00 PHT the day after the last day holds created_after');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000027'), '27: nothing written');
update public.detachment_status_history set changed_at = (((public.detachment_today_pht() - 10)::timestamp + interval '23 hours 59 minutes 59 seconds') at time zone 'Asia/Manila') where detachment_id = pg_temp.sid(27);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000027', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '27: positive control — one second earlier it closes');
reset role;

-- ===== 6b. T3 (PR 2b): only a REAL reactivation holds reactivated_after; an INSERT after the last day is created_after ==========
-- 82 an operational -> single_post flip dated after the last day is NOT a reactivation (RED on the PR 1 body, which held it)
do $d$ begin perform pg_temp.mk(82); end $d$;
insert into public.detachment_status_history (detachment_id, changed_at, old_status, new_status, kind) values (pg_temp.sid(82), now() - interval '2 days', 'operational', 'single_post', 'change');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000082', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '82: a flip operational -> single_post after the last day closes (not reactivated_after)');
reset role;

-- 83 terminated -> operational after the last day: held reactivated_after; control: dated long before, it closes
do $d$ begin perform pg_temp.mk(83); end $d$;
insert into public.detachment_status_history (detachment_id, changed_at, old_status, new_status, kind) values (pg_temp.sid(83), now() - interval '2 days', 'terminated', 'operational', 'change');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000083', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'reactivated_after'::text) $$, '83: a real reopening after the last day holds reactivated_after');
reset role;
select ok((select status = 'operational' and end_date is null from public.detachments where id = pg_temp.sid(83))
  and (select count(*) = 0 from public.detachment_auto_closures where detachment_id = pg_temp.sid(83)), '83: nothing written');
update public.detachment_status_history set changed_at = now() - interval '300 days' where detachment_id = pg_temp.sid(83);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000083', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '83: positive control - the reopening dated before the last day closes');
reset role;

-- 84 the INSERT history row dated after the last day: held created_after; control: back-dated, it closes
do $d$ begin perform pg_temp.mk(84); end $d$;
update public.detachment_status_history set changed_at = now() - interval '2 days' where detachment_id = pg_temp.sid(84);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000084', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'created_after'::text) $$, '84: an INSERT row after the last day holds created_after');
reset role;
select ok(pg_temp.untouched(pg_temp.sid(84)), '84: nothing written (status, history, closures untouched)');
update public.detachment_status_history set changed_at = now() - interval '300 days' where detachment_id = pg_temp.sid(84);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000084', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '84: positive control - the INSERT row dated before the last day closes');
reset role;

-- 85 created as terminated, then reopened (both after the last day): reactivated_after wins
do $d$ begin perform pg_temp.mk(85); end $d$;
update public.detachment_status_history set changed_at = now() - interval '5 days' where detachment_id = pg_temp.sid(85);
insert into public.detachment_status_history (detachment_id, changed_at, old_status, new_status, kind) values (pg_temp.sid(85), now() - interval '2 days', 'terminated', 'operational', 'change');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000085', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'reactivated_after'::text) $$, '85: an INSERT after the last day plus a later reopening holds reactivated_after (it wins over created_after)');
reset role;
select ok((select status = 'operational' from public.detachments where id = pg_temp.sid(85)) and (select count(*) = 0 from public.detachment_auto_closures where detachment_id = pg_temp.sid(85)), '85: nothing written');

-- 86 / 41 PHT midnight for the INSERT row (last day = today - 10)
do $d$ begin perform pg_temp.mk(86), pg_temp.mk(87); end $d$;
update public.detachment_status_history set changed_at = (((public.detachment_today_pht() - 10)::timestamp + interval '23 hours 59 minutes 59 seconds') at time zone 'Asia/Manila') where detachment_id = pg_temp.sid(86);
update public.detachment_status_history set changed_at = (((public.detachment_today_pht() - 9)::timestamp) at time zone 'Asia/Manila') where detachment_id = pg_temp.sid(87);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000086', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '86: an INSERT row stamped 23:59:59 PHT on the last day does not hold');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000087', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'created_after'::text) $$, '87: an INSERT row stamped 00:00:00 PHT the day after the last day holds created_after');
reset role;
select ok((select status = 'operational' from public.detachments where id = pg_temp.sid(87)) and (select count(*) = 0 from public.detachment_auto_closures where detachment_id = pg_temp.sid(87)), '87: nothing written');

-- 88 a mistake-reactivation dated before the last day closes
do $d$ begin perform pg_temp.mk(88); end $d$;
insert into public.detachment_status_history (detachment_id, changed_at, old_status, new_status, kind) values (pg_temp.sid(88), now() - interval '300 days', 'terminated', 'operational', 'change');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000088', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '88: a reactivation dated before the last day closes');
reset role;

-- ===== 7. hold starts_after =====================================================================================================

-- 28 start_date after the last IDOF day
do $d$ begin perform pg_temp.mk(28); end $d$;
update public.detachments set start_date = public.detachment_today_pht() - 5 where id = pg_temp.sid(28);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000028', public.detachment_today_pht() - 10) $$,
  $$ values ('held'::text, 'starts_after'::text) $$, '28 start_date after the last IDOF day: held starts_after');
reset role;
select ok(pg_temp.untouched('b3b3b3b3-0000-4000-8000-000000000028', 'operational'), '28 start_date after the last IDOF day: nothing written (status, end_date, history, closures)');
update public.detachments set start_date = '2025-01-01' where id = pg_temp.sid(28);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000028', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '28 start_date after the last IDOF day: positive control — closes once the condition is gone');
reset role;

-- ===== 8. no payroll-period hold (auto-close PR 2b, T2): the payroll period is not consulted at all ===========================
-- Every store below used to be held period_unknown / period_open. None is now: each CLOSES, writes exactly one terminate history row and
-- exactly one closures row, and the function body no longer names the period hold keys or payroll_periods.
select ok(position('period_open' in (select prosrc from pg_proc where oid = 'public.auto_close_ended_detachment(uuid,date)'::regprocedure)) = 0
  and position('period_unknown' in (select prosrc from pg_proc where oid = 'public.auto_close_ended_detachment(uuid,date)'::regprocedure)) = 0
  and position('payroll_periods' in (select prosrc from pg_proc where oid = 'public.auto_close_ended_detachment(uuid,date)'::regprocedure)) = 0,
  '8: the function body carries no payroll-period hold');

-- 29 no payroll batch
do $d$ begin perform pg_temp.mk(29, null); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000029', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '29 no payroll batch: closes (no payroll hold)');
reset role;
select ok((select count(*) = 1 from public.detachment_status_history where detachment_id = pg_temp.sid(29) and new_status = 'terminated')
  and (select count(*) = 1 from public.detachment_auto_closures where detachment_id = pg_temp.sid(29))
  and (select status = 'terminated' and end_date = public.detachment_today_pht() - 10 from public.detachments where id = pg_temp.sid(29)),
  '29 no payroll batch: one terminate history row, one closures row, terminated at the last IDOF day');

-- 30 batch with no period rows
do $d$ begin perform pg_temp.mk(30, 4); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000030', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '30 batch with no period rows: closes (no payroll hold)');
reset role;
select ok((select count(*) = 1 from public.detachment_status_history where detachment_id = pg_temp.sid(30) and new_status = 'terminated')
  and (select count(*) = 1 from public.detachment_auto_closures where detachment_id = pg_temp.sid(30))
  and (select status = 'terminated' and end_date = public.detachment_today_pht() - 10 from public.detachments where id = pg_temp.sid(30)),
  '30 batch with no period rows: one terminate history row, one closures row, terminated at the last IDOF day');

-- 31 batch whose covering period is OPEN
do $d$ begin perform pg_temp.mk(31, 3); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000031', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '31 batch whose covering period is OPEN: closes (no payroll hold)');
reset role;
select ok((select count(*) = 1 from public.detachment_status_history where detachment_id = pg_temp.sid(31) and new_status = 'terminated')
  and (select count(*) = 1 from public.detachment_auto_closures where detachment_id = pg_temp.sid(31))
  and (select status = 'terminated' and end_date = public.detachment_today_pht() - 10 from public.detachments where id = pg_temp.sid(31)),
  '31 batch whose covering period is OPEN: one terminate history row, one closures row, terminated at the last IDOF day');

-- 32 period reopened after the app classified it closed
do $d$ begin perform pg_temp.mk(32, 5); end $d$;
update public.payroll_periods set status = 'open' where id = 'b3b3b3b3-0000-4000-8000-0000000000d5';
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000032', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '32 period reopened after the app classified it closed: closes (no payroll hold)');
reset role;
select ok((select count(*) = 1 from public.detachment_status_history where detachment_id = pg_temp.sid(32) and new_status = 'terminated')
  and (select count(*) = 1 from public.detachment_auto_closures where detachment_id = pg_temp.sid(32))
  and (select status = 'terminated' and end_date = public.detachment_today_pht() - 10 from public.detachments where id = pg_temp.sid(32)),
  '32 period reopened after the app classified it closed: one terminate history row, one closures row, terminated at the last IDOF day');

-- 33 re-batched to a batch whose covering period is open
do $d$ begin perform pg_temp.mk(33); end $d$;
update public.payroll_periods set status = 'open' where id = 'b3b3b3b3-0000-4000-8000-0000000000d3';
update public.detachments set batch_id = (select id from public.payroll_batches where batch_number = 3) where id = pg_temp.sid(33);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000033', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '33 re-batched to a batch whose covering period is open: closes (no payroll hold)');
reset role;
select ok((select count(*) = 1 from public.detachment_status_history where detachment_id = pg_temp.sid(33) and new_status = 'terminated')
  and (select count(*) = 1 from public.detachment_auto_closures where detachment_id = pg_temp.sid(33))
  and (select status = 'terminated' and end_date = public.detachment_today_pht() - 10 from public.detachments where id = pg_temp.sid(33)),
  '33 re-batched to a batch whose covering period is open: one terminate history row, one closures row, terminated at the last IDOF day');

-- 34 two periods cover the last day
do $d$ begin perform pg_temp.mk(34, 6); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000034', public.detachment_today_pht() - 10) $$,
  $$ values ('closed'::text, null::text) $$, '34 two periods cover the last day: closes (no payroll hold)');
reset role;
select ok((select count(*) = 1 from public.detachment_status_history where detachment_id = pg_temp.sid(34) and new_status = 'terminated')
  and (select count(*) = 1 from public.detachment_auto_closures where detachment_id = pg_temp.sid(34))
  and (select status = 'terminated' and end_date = public.detachment_today_pht() - 10 from public.detachments where id = pg_temp.sid(34)),
  '34 two periods cover the last day: one terminate history row, one closures row, terminated at the last IDOF day');

-- 35 no period covers the last day (last day = today - 80)
do $d$ begin perform pg_temp.mk(35, 2, 'operational', 80); end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000035', public.detachment_today_pht() - 80) $$,
  $$ values ('closed'::text, null::text) $$, '35 no period covers the last day (last day = today - 80): closes (no payroll hold)');
reset role;
select ok((select count(*) = 1 from public.detachment_status_history where detachment_id = pg_temp.sid(35) and new_status = 'terminated')
  and (select count(*) = 1 from public.detachment_auto_closures where detachment_id = pg_temp.sid(35))
  and (select status = 'terminated' and end_date = public.detachment_today_pht() - 80 from public.detachments where id = pg_temp.sid(35)),
  '35 no period covers the last day (last day = today - 80): one terminate history row, one closures row, terminated at the last IDOF day');

-- ===== 9. table access =========================================================================================================
select set_config('pgtap.ac_total', (select count(*) from public.detachment_auto_closures)::text, true);
select ok(current_setting('pgtap.ac_total')::bigint > 1, 'there are several closures rows to read');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b3b3b3b3-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select count(*) from public.detachment_auto_closures), current_setting('pgtap.ac_total')::bigint, 'an active admin reads every closures row');
select throws_ok($$ insert into public.detachment_auto_closures (detachment_id, last_end) values ('b3b3b3b3-0000-4000-8000-000000000090', current_date) $$, '42501', null, 'an admin session cannot INSERT');
select throws_ok($$ update public.detachment_auto_closures set notified_at = now() $$, '42501', null, 'an admin session cannot UPDATE');
select throws_ok($$ delete from public.detachment_auto_closures $$, '42501', null, 'an admin session cannot DELETE');
select throws_ok($$ select * from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000090', current_date) $$, '42501', null, 'an admin session cannot EXECUTE the close function');
select set_config('request.jwt.claims', '{"sub":"b3b3b3b3-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select is((select count(*) from public.detachment_auto_closures), 0::bigint, 'an INACTIVE admin reads nothing');
select set_config('request.jwt.claims', '{"sub":"b3b3b3b3-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select is((select count(*) from public.detachment_auto_closures), 0::bigint, 'an ordinary signed-in user reads nothing');
select throws_ok($$ select * from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000090', current_date) $$, '42501', null, 'an ordinary user cannot EXECUTE the close function');
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select count(*) from public.detachment_auto_closures $$, '42501', null, 'anon is denied the closures table');
select throws_ok($$ select * from public.auto_close_ended_detachment('b3b3b3b3-0000-4000-8000-000000000090', current_date) $$, '42501', null, 'anon cannot EXECUTE the close function');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((select count(*) from public.detachment_auto_closures), current_setting('pgtap.ac_total')::bigint, 'service_role reads every closures row');
select lives_ok($$ update public.detachment_auto_closures set notified_at = now(), audit_logged_at = now() where detachment_id = 'b3b3b3b3-0000-4000-8000-000000000025' $$, 'service_role can UPDATE (stamp) a closures row');
select lives_ok($$ insert into public.detachment_auto_closures (detachment_id, last_end) values ('b3b3b3b3-0000-4000-8000-000000000090', current_date) $$, 'service_role can INSERT a closures row');
select throws_ok($$ delete from public.detachment_auto_closures $$, '42501', null, 'service_role cannot DELETE');
reset role;
select ok(not has_function_privilege('anon', 'public.auto_close_ended_detachment(uuid,date)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.auto_close_ended_detachment(uuid,date)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.auto_close_ended_detachment(uuid,date)', 'EXECUTE'), 'EXECUTE: anon and authenticated no, service_role yes');
-- 20261111230000 (R6-B1) replaced the body: it must keep every SET (h33), stay INVOKER / VOLATILE, and keep PUBLIC off EXECUTE (h28).
select ok((select not prosecdef and provolatile = 'v' and proconfig @> array['search_path=public, pg_temp', 'plan_cache_mode=force_custom_plan', 'lock_timeout=5s']
             from pg_proc where oid = 'public.auto_close_ended_detachment(uuid,date)'::regprocedure), 'auto_close_ended_detachment: SECURITY INVOKER, VOLATILE, search_path, plan_cache_mode and lock_timeout pinned (R7-B1)');
select ok(not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where p.oid = 'public.auto_close_ended_detachment(uuid,date)'::regprocedure and a.grantee = 0), 'auto_close_ended_detachment: PUBLIC holds no EXECUTE');
select is((select count(*) from public.detachment_auto_closures where detachment_id = 'b3b3b3b3-0000-4000-8000-000000000090'), 1::bigint, 'the service_role INSERT landed (and the admin/anon ones did not)');

-- ===== 10. notice dedupe index and registry row =======================================================================================
select lives_ok($$ insert into public.admin_notifications (type, priority, title, body, payload) values ('detachment.auto_closed', 'low', 't', 'b', '{"closure_id":"9001"}') $$, 'a first auto_closed notice for a closure is accepted');
select throws_ok($$ insert into public.admin_notifications (type, priority, title, body, payload) values ('detachment.auto_closed', 'low', 't', 'b', '{"closure_id":"9001"}') $$, '23505', null, 'a second auto_closed notice for the same closure id is a 23505');
select lives_ok($$ insert into public.admin_notifications (type, priority, title, body, payload) values ('detachment.auto_closed', 'low', 't', 'b', '{"closure_id":"9002"}') $$, 'a different closure id is accepted');
select lives_ok($$ insert into public.admin_notifications (type, priority, title, body, payload) values ('detachment.shift_time_changed', 'low', 't', 'b', '{"closure_id":"9001"}') $$, 'another kind with the same payload is accepted (the index is scoped to the type)');
select ok(exists (select 1 from public.notification_registry where source = 'admin' and key = 'detachment.auto_closed' and severity = 'low' and enabled
  and channels = array['in_app'] and not mandatory and not action_required and not route_via_registry), 'the registry row for detachment.auto_closed exists (in-app, low, optional)');

select * from finish();
rollback;
