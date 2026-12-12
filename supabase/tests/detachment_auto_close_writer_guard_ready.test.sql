-- Proof for public.detachment_auto_close_writer_guard_ready() (issue #1893): the read-only twin of the writer-guard gate inside
-- auto_close_ended_detachment, called by the Anomalies card instead of probing the real close RPC. Executed as the real session roles.
-- Run by `supabase test db`. Everything rolls back; no fixtures needed (the close function is called with a nil store id only, which can
-- never close anything).
--
-- Parity arms: each variant of the writer side is installed inside a plpgsql sub-transaction that a raised exception rolls back, and
-- BOTH answers (the helper, and the close function's hold key for a nil id) are copied into a temp table from the handler and asserted
-- after it, so a failed assertion is never erased by the rollback (same pattern as detachment_auto_close.test.sql, arm 1e).

begin;
select plan(34);

-- ===== shape and grants ======================================================================================================
select has_function('public', 'detachment_auto_close_writer_guard_ready', array[]::text[], 'the read-only gate twin exists');
select ok((select not prosecdef and provolatile = 's' and proconfig @> array['search_path=public, pg_temp']
             from pg_proc where oid = 'public.detachment_auto_close_writer_guard_ready()'::regprocedure), 'SECURITY INVOKER, STABLE, search_path pinned');
select is((select prorettype::regtype::text from pg_proc where oid = 'public.detachment_auto_close_writer_guard_ready()'::regprocedure), 'boolean', 'returns boolean');
select ok(not has_function_privilege('anon', 'public.detachment_auto_close_writer_guard_ready()', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.detachment_auto_close_writer_guard_ready()', 'EXECUTE')
  and has_function_privilege('service_role', 'public.detachment_auto_close_writer_guard_ready()', 'EXECUTE'), 'EXECUTE: anon and authenticated no, service_role yes');
select ok(not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where p.oid = 'public.detachment_auto_close_writer_guard_ready()'::regprocedure and a.grantee = 0), 'PUBLIC holds no EXECUTE');
select ok(obj_description('public.detachment_auto_close_writer_guard_ready()'::regprocedure, 'pg_proc') ~ 'Read-only twin', 'the function carries its explanatory comment');
-- it does not touch the close function
select ok((select not prosecdef and provolatile = 'v' and proconfig @> array['search_path=public, pg_temp', 'plan_cache_mode=force_custom_plan', 'lock_timeout=5s']
             from pg_proc where oid = 'public.auto_close_ended_detachment(uuid,date)'::regprocedure), 'auto_close_ended_detachment is unchanged in kind (INVOKER, VOLATILE, its SETs)');

-- ===== roles =================================================================================================================
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.detachment_auto_close_writer_guard_ready(), true, 'service_role: true while the closed-store guard and both writer wirings are installed (the replayed schema)');
select results_eq($$ select outcome, hold_key from public.auto_close_ended_detachment('00000000-0000-0000-0000-000000000000', date '1970-01-01') $$,
  $$ values ('held'::text, 'not_candidate'::text) $$, 'parity (installed): the nil-id close call passes the gate (not_candidate, not writer_guard_missing)');
reset role;
set local role anon;
select throws_ok($$ select public.detachment_auto_close_writer_guard_ready() $$, '42501', null, 'anon cannot call it');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
select throws_ok($$ select public.detachment_auto_close_writer_guard_ready() $$, '42501', null, 'authenticated cannot call it');
reset role;

-- ===== parity with the close function's gate, one writer-side variant at a time ===============================================
create temp table wg_parity (k text primary key, ready boolean, hold text);
do $d$
declare
  v_ready boolean; v_hold text;
  wired text := $f$ RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp
    AS $b$ BEGIN RETURN public.gm_closed_store_conflict(NULL, NULL, NULL, NULL, false); END $b$ $f$;
  viacore text := $f$ RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp
    AS $b$ BEGIN RETURN public._gm_file_movement_core(p); END $b$ $f$;
  unwired text := $f$ RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = public, pg_temp
    AS $b$ BEGIN RETURN NULL; END $b$ $f$;
begin
  -- the baseline, then each variant in its own rolled-back sub-transaction
  v_ready := public.detachment_auto_close_writer_guard_ready();
  select hold_key into v_hold from public.auto_close_ended_detachment('00000000-0000-0000-0000-000000000000', date '1970-01-01');
  insert into wg_parity values ('installed', v_ready, v_hold);

  begin  -- the helper dropped
    drop function public.gm_closed_store_conflict(text, uuid, text, uuid, boolean);
    v_ready := public.detachment_auto_close_writer_guard_ready();
    select hold_key into v_hold from public.auto_close_ended_detachment('00000000-0000-0000-0000-000000000000', date '1970-01-01');
    raise exception 'wg_rollback';
  exception when raise_exception then
    if sqlerrm <> 'wg_rollback' then raise; end if;
    insert into wg_parity values ('no_helper', v_ready, v_hold);  -- in the handler: the sub-transaction's own writes are rolled back
  end;

  begin  -- gm_commit_transition without the helper reference
    execute 'CREATE OR REPLACE FUNCTION public.gm_commit_transition(p jsonb)' || unwired;
    v_ready := public.detachment_auto_close_writer_guard_ready();
    select hold_key into v_hold from public.auto_close_ended_detachment('00000000-0000-0000-0000-000000000000', date '1970-01-01');
    raise exception 'wg_rollback';
  exception when raise_exception then
    if sqlerrm <> 'wg_rollback' then raise; end if;
    insert into wg_parity values ('commit_unwired', v_ready, v_hold);  -- in the handler: the sub-transaction's own writes are rolled back
  end;

  begin  -- gm_file_movement without the helper reference
    execute 'CREATE OR REPLACE FUNCTION public.gm_file_movement(p jsonb)' || unwired;
    v_ready := public.detachment_auto_close_writer_guard_ready();
    select hold_key into v_hold from public.auto_close_ended_detachment('00000000-0000-0000-0000-000000000000', date '1970-01-01');
    raise exception 'wg_rollback';
  exception when raise_exception then
    if sqlerrm <> 'wg_rollback' then raise; end if;
    insert into wg_parity values ('file_unwired', v_ready, v_hold);  -- in the handler: the sub-transaction's own writes are rolled back
  end;

  begin  -- gm_commit_transition missing
    drop function public.gm_commit_transition(jsonb);
    v_ready := public.detachment_auto_close_writer_guard_ready();
    select hold_key into v_hold from public.auto_close_ended_detachment('00000000-0000-0000-0000-000000000000', date '1970-01-01');
    raise exception 'wg_rollback';
  exception when raise_exception then
    if sqlerrm <> 'wg_rollback' then raise; end if;
    insert into wg_parity values ('commit_missing', v_ready, v_hold);  -- in the handler: the sub-transaction's own writes are rolled back
  end;

  begin  -- gm_file_movement missing
    drop function public.gm_file_movement(jsonb);
    v_ready := public.detachment_auto_close_writer_guard_ready();
    select hold_key into v_hold from public.auto_close_ended_detachment('00000000-0000-0000-0000-000000000000', date '1970-01-01');
    raise exception 'wg_rollback';
  exception when raise_exception then
    if sqlerrm <> 'wg_rollback' then raise; end if;
    insert into wg_parity values ('file_missing', v_ready, v_hold);  -- in the handler: the sub-transaction's own writes are rolled back
  end;

  begin  -- the single-filing core without the closed-store call (#2900 PR 5: the wrappers reference it, but it no longer guards anything)
    execute 'CREATE OR REPLACE FUNCTION public._gm_file_movement_core(p jsonb)' || unwired;
    v_ready := public.detachment_auto_close_writer_guard_ready();
    select hold_key into v_hold from public.auto_close_ended_detachment('00000000-0000-0000-0000-000000000000', date '1970-01-01');
    raise exception 'wg_rollback';
  exception when raise_exception then
    if sqlerrm <> 'wg_rollback' then raise; end if;
    insert into wg_parity values ('core_unwired', v_ready, v_hold);
  end;

  begin  -- the single-filing core missing
    drop function public._gm_file_movement_core(jsonb);
    v_ready := public.detachment_auto_close_writer_guard_ready();
    select hold_key into v_hold from public.auto_close_ended_detachment('00000000-0000-0000-0000-000000000000', date '1970-01-01');
    raise exception 'wg_rollback';
  exception when raise_exception then
    if sqlerrm <> 'wg_rollback' then raise; end if;
    insert into wg_parity values ('core_missing', v_ready, v_hold);
  end;

  begin  -- a filing wrapper that no longer calls the core (gm_file_movement_if_unassigned)
    execute 'CREATE OR REPLACE FUNCTION public.gm_file_movement_if_unassigned(p jsonb)' || unwired;
    v_ready := public.detachment_auto_close_writer_guard_ready();
    select hold_key into v_hold from public.auto_close_ended_detachment('00000000-0000-0000-0000-000000000000', date '1970-01-01');
    raise exception 'wg_rollback';
  exception when raise_exception then
    if sqlerrm <> 'wg_rollback' then raise; end if;
    insert into wg_parity values ('unassigned_unwired', v_ready, v_hold);
  end;

  -- both writers replaced by fresh bodies that call the helper: still ready (the positive control for the unwired arms)
  begin
    execute 'CREATE OR REPLACE FUNCTION public.gm_commit_transition(p jsonb)' || wired;
    execute 'CREATE OR REPLACE FUNCTION public.gm_file_movement(p jsonb)' || viacore;
    v_ready := public.detachment_auto_close_writer_guard_ready();
    select hold_key into v_hold from public.auto_close_ended_detachment('00000000-0000-0000-0000-000000000000', date '1970-01-01');
    raise exception 'wg_rollback';
  exception when raise_exception then
    if sqlerrm <> 'wg_rollback' then raise; end if;
    insert into wg_parity values ('rewired', v_ready, v_hold);  -- in the handler: the sub-transaction's own writes are rolled back
  end;
end $d$;

select is((select ready from wg_parity where k = 'installed'), true, 'parity: guard installed -> ready = true');
select isnt((select hold from wg_parity where k = 'installed'), 'writer_guard_missing', 'parity: guard installed -> the close function does not answer writer_guard_missing');
select is((select ready from wg_parity where k = 'no_helper'), false, 'parity: helper dropped -> ready = false');
select is((select hold from wg_parity where k = 'no_helper'), 'writer_guard_missing', 'parity: helper dropped -> the close function answers writer_guard_missing');
select is((select ready from wg_parity where k = 'commit_unwired'), false, 'parity: gm_commit_transition without the helper reference -> ready = false');
select is((select hold from wg_parity where k = 'commit_unwired'), 'writer_guard_missing', 'parity: gm_commit_transition unwired -> the close function answers writer_guard_missing');
select is((select ready from wg_parity where k = 'file_unwired'), false, 'parity: gm_file_movement without the helper reference -> ready = false');
select is((select hold from wg_parity where k = 'file_unwired'), 'writer_guard_missing', 'parity: gm_file_movement unwired -> the close function answers writer_guard_missing');
select is((select ready from wg_parity where k = 'commit_missing'), false, 'parity: gm_commit_transition missing -> ready = false');
select is((select hold from wg_parity where k = 'commit_missing'), 'writer_guard_missing', 'parity: gm_commit_transition missing -> the close function answers writer_guard_missing');
select is((select ready from wg_parity where k = 'file_missing'), false, 'parity: gm_file_movement missing -> ready = false');
select is((select hold from wg_parity where k = 'file_missing'), 'writer_guard_missing', 'parity: gm_file_movement missing -> the close function answers writer_guard_missing');
select is((select ready from wg_parity where k = 'core_unwired'), false, 'parity: the core without the closed-store call -> ready = false (catches a core moved in without its guard)');
select is((select hold from wg_parity where k = 'core_unwired'), 'writer_guard_missing', 'parity: core unwired -> the close function answers writer_guard_missing');
select is((select ready from wg_parity where k = 'core_missing'), false, 'parity: the core missing -> ready = false');
select is((select hold from wg_parity where k = 'core_missing'), 'writer_guard_missing', 'parity: core missing -> the close function answers writer_guard_missing');
select is((select ready from wg_parity where k = 'unassigned_unwired'), false, 'parity: a filing wrapper that does not reference the core -> ready = false');
select is((select hold from wg_parity where k = 'unassigned_unwired'), 'writer_guard_missing', 'parity: that wrapper unwired -> the close function answers writer_guard_missing');
select is((select ready from wg_parity where k = 'rewired'), true, 'parity: both writers reference the helper -> ready = true');
select isnt((select hold from wg_parity where k = 'rewired'), 'writer_guard_missing', 'parity: both writers reference the helper -> the close function passes the gate');

-- the real objects are back after the rolled-back variants
select is(public.detachment_auto_close_writer_guard_ready(), true, 'the real writers are back after the variants (ready = true again)');

-- ===== source parity: the close function CALLS this function (auto-close PR 2b), which alone carries the gate shape ==================
-- Until 20261122100100 the close function repeated the gate inline and this arm compared the two bodies. The PR 2b body calls the twin
-- instead, so the facts live in ONE place: the twin must carry the three signatures and the prosrc test, and the close function must call it.
select ok(
  (select bool_and(position(frag in h.prosrc) > 0)
     from pg_proc h,
          unnest(array[
            'to_regprocedure(''public.gm_closed_store_conflict(text,uuid,text,uuid,boolean)'')',
            'to_regprocedure(''public.gm_commit_transition(jsonb)'')',
            'to_regprocedure(''public._gm_file_movement_core(jsonb)'')',
            'p.prosrc NOT LIKE ''%gm_closed_store_conflict%''',
            'p.prosrc NOT LIKE ''%_gm_file_movement_core%''',
            'p.oid IN (to_regprocedure(''public._gm_file_movement_core(jsonb)'')::oid, to_regprocedure(''public.gm_commit_transition(jsonb)'')::oid)'
          ]) as frag
    where h.oid = 'public.detachment_auto_close_writer_guard_ready()'::regprocedure),
  'source parity: the read-only twin carries the gate facts (three signatures, the prosrc test, the writer oid list)');
select ok(position('IF NOT public.detachment_auto_close_writer_guard_ready() THEN' in (select prosrc from pg_proc where oid = 'public.auto_close_ended_detachment(uuid,date)'::regprocedure)) > 0
  and position('to_regprocedure' in (select prosrc from pg_proc where oid = 'public.auto_close_ended_detachment(uuid,date)'::regprocedure)) = 0,
  'the close function calls the twin and repeats no gate fact inline');

select * from finish();
rollback;
