-- Proof for the closed-store predicate public.gm_closed_store_conflict (issue #1778, PR 3a; migration 20261111210000), executed as the
-- REAL session roles (`set local role` + request.jwt.claims) on the replayed schema. Run by `supabase test db`.
--
-- Under test: gm_closed_store_conflict(p_cur_status, p_cur_det, p_new_status, p_new_det, p_lock default true) RETURNS jsonb, VOLATILE
-- SECURITY INVOKER, search_path + lock_timeout pinned. NULL = no conflict; otherwise {detachment_id, detachment_name, end_date}. It says
-- "this write would NEWLY put a not-permanently-out guard on a terminated store" and (p_lock = true) takes a bounded FOR SHARE lock on that
-- store row so a concurrent termination serializes with the write.
--
--   1. shape and grants (INVOKER, volatile, both SET clauses, ACL)
--   2. the truth table: cur status x cur store x new status x new store (192 rows, the same table as
--      lib/movements/__tests__/fixtures/closed-store-cases.json, re-derived here in SQL and pinned by count), reply shape, undated store,
--      unknown detachment (predicate level)
--   3. denied and allowed roles (the INVOKER authorization story, Design 3): anon, an inactive user, a supervisor, an SA of ANOTHER client
--      (all read, none lock) against admin, an SA of the store's client (detachments: sa_update lets that SA take the share lock) and
--      service_role (lock taken)
--   4. p_lock := false: same answer, no lock
--
-- The cross-session proofs (a concurrent terminate waits behind the lock; the no-lock call returns while a FOR UPDATE is held; a supervisor's
-- call does not block an admin's termination) are the sql-arms script of Task A9.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists pgrowlocks with schema extensions;
select plan(34);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'pgtap-csc-admin@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000a2', 'pgtap-csc-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000c1', 'pgtap-csc-super@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000d1', 'pgtap-csc-sa1@pgtap.invalid',      'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000d2', 'pgtap-csc-sa2@pgtap.invalid',      'authenticated', 'authenticated');
update public.profiles set roles = array['admin'],      status = 'active'   where id = 'a5a5a5a5-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'],      status = 'inactive' where id = 'a5a5a5a5-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['supervisor'], status = 'active'   where id = 'a5a5a5a5-0000-4000-8000-0000000000c1';
update public.profiles set roles = array['sa'],         status = 'active'   where id in ('a5a5a5a5-0000-4000-8000-0000000000d1', 'a5a5a5a5-0000-4000-8000-0000000000d2');

-- C1 owns every store under test; C2 is "another client" (its SA supervises one open store there).
insert into public.clients (id, name) values
  ('c5c5c5c5-0000-4000-8000-000000000001', 'pgTAP CSC Client 1'),
  ('c5c5c5c5-0000-4000-8000-000000000002', 'pgTAP CSC Client 2');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d5d5d5d5-0000-4000-8000-000000000001', 'pgTAP CSC Open',    'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01'),
  ('d5d5d5d5-0000-4000-8000-000000000002', 'pgTAP CSC C2 Open', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000002', '2025-01-01');
-- Terminated stores through the normal DATED path (the termination trigger demands an end_date). One per lock probe below, because a
-- share lock lives until the transaction ends and the probe reads the row's lock state.
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  ('d5d5d5d5-0000-4000-8000-000000000011', 'pgTAP CSC Closed',          'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-10-31'),
  ('d5d5d5d5-0000-4000-8000-000000000012', 'pgTAP CSC Closed admin',    'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-10-31'),
  ('d5d5d5d5-0000-4000-8000-000000000013', 'pgTAP CSC Closed inactive', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-10-31'),
  ('d5d5d5d5-0000-4000-8000-000000000014', 'pgTAP CSC Closed super',    'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-10-31'),
  ('d5d5d5d5-0000-4000-8000-000000000015', 'pgTAP CSC Closed sa1',      'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-10-31'),
  ('d5d5d5d5-0000-4000-8000-000000000016', 'pgTAP CSC Closed sa2',      'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-10-31'),
  ('d5d5d5d5-0000-4000-8000-000000000017', 'pgTAP CSC Closed service',  'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-10-31'),
  ('d5d5d5d5-0000-4000-8000-000000000018', 'pgTAP CSC Closed nolock',   'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01', 'terminated', '2026-10-31');
-- S_closed_undated: a LEGACY undated termination. The termination trigger rejects an ordinary undated terminate (its rule 4), except for
-- the "undo restoring a legacy undated row" path it exempts through the eaglewatch.restore_undated setting (an active store going to
-- terminated with that setting on). That is the trigger's own supported escape hatch, so no DDL (no ACCESS EXCLUSIVE lock on the shared
-- stack's detachments table) is needed, unlike plan A2's DISABLE TRIGGER wording.
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d5d5d5d5-0000-4000-8000-000000000019', 'pgTAP CSC Closed undated', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01');
select set_config('eaglewatch.restore_undated', 'on', true);
update public.detachments set status = 'terminated', end_date = null where id = 'd5d5d5d5-0000-4000-8000-000000000019';
select set_config('eaglewatch.restore_undated', 'off', true);

-- The SAs: sa1 supervises C1's open store, sa2 supervises C2's open store (sa_supervised_client_ids() reads detachment_supervisors).
insert into public.employees (id, employee_type, user_id, linked_user_ids) values
  ('e5e5e5e5-0000-4000-8000-000000000001', 'sa', 'a5a5a5a5-0000-4000-8000-0000000000d1', '{}'),
  ('e5e5e5e5-0000-4000-8000-000000000002', 'sa', 'a5a5a5a5-0000-4000-8000-0000000000d2', '{}');
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('d5d5d5d5-0000-4000-8000-000000000001', 'e5e5e5e5-0000-4000-8000-000000000001', 'Security Assistant'),
  ('d5d5d5d5-0000-4000-8000-000000000002', 'e5e5e5e5-0000-4000-8000-000000000002', 'Security Assistant');

-- ---- helpers (pg_temp; callable by the session roles because they are plain INVOKER functions) --------------------------------
-- The helper under test, wrapped so a missing function / a raise shows up as a value ({"sqlstate": ...}) instead of aborting the file.
create function pg_temp.h(p_cs text, p_cd uuid, p_ns text, p_nd uuid, p_lock boolean default true) returns jsonb language plpgsql as $f$
begin
  return public.gm_closed_store_conflict(p_cs, p_cd, p_ns, p_nd, p_lock);
exception when others then
  return jsonb_build_object('sqlstate', sqlstate);
end $f$;
-- store symbol -> id. 'unknown' is a uuid that is not a detachment.
create function pg_temp.sid(p_sym text) returns uuid language sql immutable as $f$
  select case p_sym when 'open'    then 'd5d5d5d5-0000-4000-8000-000000000001'::uuid
                    when 'closed'  then 'd5d5d5d5-0000-4000-8000-000000000011'::uuid
                    when 'unknown' then 'd5d5d5d5-0000-4000-8000-0000000000ee'::uuid end
$f$;
-- Is the store row share-locked by this transaction? Read as the privileged connection (pgrowlocks).
create function pg_temp.share_locked(p_id uuid) returns boolean language sql as $f$
  select coalesce(bool_or('For Share' = any (l.modes)), false)
    from extensions.pgrowlocks('public.detachments') l
   where l.locked_row = (select d.ctid from public.detachments d where d.id = p_id)
$f$;
create function pg_temp.as_user(p_sub text) returns void language sql as $f$
  select set_config('request.jwt.claims', '{"sub":"' || p_sub || '","role":"authenticated"}', true)
$f$;

-- ===== 1. shape and grants =================================================================================================
select has_function('public', 'gm_closed_store_conflict', array['text', 'uuid', 'text', 'uuid', 'boolean'], 'the helper exists');
select is((select prosecdef from pg_proc where oid = to_regprocedure('public.gm_closed_store_conflict(text, uuid, text, uuid, boolean)')),
          false, 'it is SECURITY INVOKER (no definer-grant exemption needed)');
select is((select provolatile from pg_proc where oid = to_regprocedure('public.gm_closed_store_conflict(text, uuid, text, uuid, boolean)')),
          'v', 'it is VOLATILE (a locking SELECT is rejected in STABLE)');
select ok((select 'search_path=public, pg_temp' = any (p.proconfig) and 'lock_timeout=5s' = any (p.proconfig)
             from pg_proc p where p.oid = to_regprocedure('public.gm_closed_store_conflict(text, uuid, text, uuid, boolean)')),
          'proconfig pins search_path = public, pg_temp and lock_timeout = 5s (h33)');
select is(has_function_privilege('anon', to_regprocedure('public.gm_closed_store_conflict(text, uuid, text, uuid, boolean)'), 'EXECUTE'), false, 'anon cannot execute');
select is(has_function_privilege('authenticated', to_regprocedure('public.gm_closed_store_conflict(text, uuid, text, uuid, boolean)'), 'EXECUTE')
          and has_function_privilege('service_role', to_regprocedure('public.gm_closed_store_conflict(text, uuid, text, uuid, boolean)'), 'EXECUTE'),
          true, 'authenticated and service_role can execute');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = to_regprocedure('public.gm_closed_store_conflict(text, uuid, text, uuid, boolean)') and a.grantee = 0),
          0, 'PUBLIC has no EXECUTE');
select is((select count(*)::int from pg_proc where proname = 'gm_closed_store_conflict' and pronamespace = 'public'::regnamespace),
          1, 'exactly one gm_closed_store_conflict overload exists');

-- ===== 2. the truth table (admin, real role) ===============================================================================
-- cur status {on_duty, resigned, on_vacation_leave, NULL} x cur store {NULL, open, closed} x new status (same four) x new store
-- {NULL, open, closed, unknown}. The expected column is the rule written out in SQL, independent of the helper.
create temp table t_truth(cs text, cd text, ns text, nd text, expected boolean, got jsonb);
grant all on t_truth to authenticated;
insert into t_truth (cs, cd, ns, nd, expected)
select a.s, b.d, c.s, e.d,
       (e.d = 'closed')
       and not coalesce(c.s in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'), false)
       and (e.d is distinct from b.d or coalesce(a.s in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'), false))
  from (values ('on_duty'), ('resigned'), ('on_vacation_leave'), (null)) a(s),
       (values (null), ('open'), ('closed')) b(d),
       (values ('on_duty'), ('resigned'), ('on_vacation_leave'), (null)) c(s),
       (values (null), ('open'), ('closed'), ('unknown')) e(d);

set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a1');
update t_truth set got = pg_temp.h(cs, pg_temp.sid(cd), ns, pg_temp.sid(nd));
reset role;
select is((select count(*)::int from t_truth), 192, 'truth table: 192 cases (the same size as closed-store-cases.json)');
select is((select count(*)::int from t_truth where expected), 27, 'truth table: 27 of them are conflicts (the same count as the JSON)');
select is((select count(*)::int from t_truth
            where (got is null) = expected or (got ? 'sqlstate')
               or (expected and got->>'detachment_id' is distinct from pg_temp.sid(nd)::text)),
          0, 'truth table: the helper agrees with the rule on every case (a mismatch, a raise or a wrong store id would count here)');
select is((select string_agg(distinct got::text, ' ') from t_truth where (got ? 'sqlstate')), null,
          'truth table: no case raised (NULL arguments, an unknown store and a permanent-out status are all plain answers)');

-- the exact reply shape, dated and undated; the unknown detachment is a predicate-level NULL (the FK rejects it at write time, Task A2 in gm_commit_transition)
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a1');
select is(pg_temp.h('on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000011'),
          '{"detachment_id":"d5d5d5d5-0000-4000-8000-000000000011","detachment_name":"pgTAP CSC Closed","end_date":"2026-10-31"}'::jsonb,
          'a dated closed store: id, name and end_date');
select is(pg_temp.h('on_duty', null, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000019'),
          '{"detachment_id":"d5d5d5d5-0000-4000-8000-000000000019","detachment_name":"pgTAP CSC Closed undated","end_date":null}'::jsonb,
          'a legacy UNDATED closed store: end_date is JSON null');
select is(pg_temp.h('on_duty', null, 'on_duty', gen_random_uuid()), null::jsonb, 'a random uuid (no such detachment): NULL, never a conflict');
select is(pg_temp.h('resigned', 'd5d5d5d5-0000-4000-8000-000000000011', 'resigned', 'd5d5d5d5-0000-4000-8000-000000000011'), null::jsonb,
          'a permanent-out result never conflicts, even on a closed store');
reset role;

-- ===== 3. denied and allowed roles =========================================================================================
-- anon: no EXECUTE at all.
set local role anon;
select throws_ok($$ select public.gm_closed_store_conflict('on_duty', null, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000011') $$,
                 '42501', null, 'anon: permission denied for function');
reset role;

-- An INACTIVE authenticated user (profile status not active, JWT still `authenticated`): the detachments read policy needs
-- is_active_user(), so the store is invisible: NULL, no name, no date, and no lock. A fabricated cur_* argument set gains nothing.
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a2');
select is(pg_temp.h('on_duty', null, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000013'), null::jsonb, 'inactive user: NULL (no name, no date)');
select is(pg_temp.h('resigned', 'd5d5d5d5-0000-4000-8000-000000000013', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000013'), null::jsonb,
          'inactive user with a fabricated resigned-on-the-same-store argument set: still NULL');
reset role;
select is(pg_temp.share_locked('d5d5d5d5-0000-4000-8000-000000000013'), false, 'inactive user: no lock was taken on the store');

-- An active SUPERVISOR (admin-tier is false): reads the readable columns, cannot lock a row they may not update.
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000c1');
select is(pg_temp.h('on_duty', null, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000014')->>'detachment_name', 'pgTAP CSC Closed super',
          'supervisor: the plain-RLS-readable answer (the same read the TS pre-check does)');
reset role;
select is(pg_temp.share_locked('d5d5d5d5-0000-4000-8000-000000000014'), false, 'supervisor: no lock was taken (no UPDATE policy applies to them)');

-- An SA of ANOTHER client (sa2 supervises only C2's store): reads, cannot lock C1's store.
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000d2');
select is(pg_temp.h('on_duty', null, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000016')->>'detachment_name', 'pgTAP CSC Closed sa2',
          'SA of another client: the plain-RLS-readable answer');
reset role;
select is(pg_temp.share_locked('d5d5d5d5-0000-4000-8000-000000000016'), false, 'SA of another client: no lock (detachments: sa_update does not cover C1)');

-- An SA of the store's OWN client: detachments has an sa_update UPDATE policy, so that SA CAN take the share lock. Documented, not widened:
-- the SA never reaches a writer (employees UPDATE is admin-tier only), and a share lock only delays a termination of that client's own store.
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000d1');
select is(pg_temp.h('on_duty', null, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000015')->>'detachment_name', 'pgTAP CSC Closed sa1',
          'SA of the store''s client: gets the answer');
reset role;
select is(pg_temp.share_locked('d5d5d5d5-0000-4000-8000-000000000015'), true, 'SA of the store''s client: the share lock IS taken (sa_update)');

-- The positive controls: an active admin (lock taken) and service_role (RLS bypassed, lock taken).
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a1');
select is(pg_temp.h('on_duty', null, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000012')->>'detachment_name', 'pgTAP CSC Closed admin',
          'admin: gets the conflict object');
reset role;
select is(pg_temp.share_locked('d5d5d5d5-0000-4000-8000-000000000012'), true, 'admin: the share lock is taken on the store row');
set local role service_role;
select is(pg_temp.h('on_duty', null, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000017')->>'detachment_name', 'pgTAP CSC Closed service',
          'service_role: gets the conflict object');
reset role;
select is(pg_temp.share_locked('d5d5d5d5-0000-4000-8000-000000000017'), true, 'service_role: the share lock is taken');

-- ===== 4. p_lock := false ==================================================================================================
-- Same answer as the locking call for a terminated / open / unknown store, and no lock. (That the no-lock call RETURNS while another
-- session holds FOR UPDATE on the store, while the default call waits and consumes no lock_timeout, is the two-session script of A9.)
set local role authenticated;
select pg_temp.as_user('a5a5a5a5-0000-4000-8000-0000000000a1');
select is(pg_temp.h('on_duty', null, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000018', false),
          '{"detachment_id":"d5d5d5d5-0000-4000-8000-000000000018","detachment_name":"pgTAP CSC Closed nolock","end_date":"2026-10-31"}'::jsonb,
          'p_lock := false, terminated store: the same conflict object as the locking call');
select is(pg_temp.h('on_duty', null, 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001', false), null::jsonb, 'p_lock := false, open store: NULL');
select is(pg_temp.h('on_duty', null, 'on_duty', 'd5d5d5d5-0000-4000-8000-0000000000ee', false), null::jsonb, 'p_lock := false, unknown store: NULL');
reset role;
select is(pg_temp.share_locked('d5d5d5d5-0000-4000-8000-000000000018'), false, 'p_lock := false: no lock was taken even for an admin');

select * from finish();
rollback;
