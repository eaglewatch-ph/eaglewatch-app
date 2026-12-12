-- supabase/migrations/20260928110400_ai_grammar_release_unknown_batch.sql
--
-- AI grammar review, PR 2b unknown-batch release + Settings summary (spec
-- §17.4.3, Codex P1-7 + P2-11). Both are super-admin-only reads/writes (Task
-- B17 is the only caller of either). Locks the batch row
-- via a single atomic UPDATE whose WHERE clause IS the eligibility check —
-- the collect route's adoption UPDATE (Task B15) guards on the SAME
-- `status = 'unknown'` predicate, so Postgres's normal row-level locking
-- serializes the two: whichever commits first wins, and the other's WHERE
-- then re-evaluates against the committed (no longer 'unknown') row and
-- matches zero rows. No explicit multi-statement transaction or advisory
-- lock is needed for that guarantee.
create or replace function public.ai_grammar_release_unknown_batch(p_batch_id uuid, p_actor uuid)
returns numeric
language plpgsql
set search_path = public
as $fn$
declare
  v_new_status text;
  v_released   numeric;
begin
  update public.ai_grammar_batches
     set status = 'failed', error = format('released by %s at %s', p_actor, now())
   where id = p_batch_id
     and status = 'unknown'
     and created_at < now() - interval '48 hours'
     and create_attempted_at is not null
  returning status into v_new_status;

  if v_new_status is null then
    raise exception 'ai_grammar_release_unknown_batch: batch % is not an eligible unknown batch (already resolved, too new, or create was never attempted)', p_batch_id
      using errcode = '22023';
  end if;

  select coalesce(sum(cost_usd), 0) into v_released
    from public.ai_grammar_runs where batch_id = p_batch_id and outcome = 'pending';

  update public.ai_grammar_runs
     set outcome = 'error', error_code = 'unknown_batch_released', cost_usd = 0
   where batch_id = p_batch_id and outcome = 'pending';

  return v_released;
end
$fn$;
revoke execute on function public.ai_grammar_release_unknown_batch(uuid, uuid) from public, anon, authenticated;
grant execute on function public.ai_grammar_release_unknown_batch(uuid, uuid) to service_role;

-- Unknown-batch summary for Settings (Codex P2-11): one row per eligible
-- batch, reserved cost summed IN SQL — Settings (Task B17) never fetches raw
-- run rows and reduces them client-side. Same eligibility predicate as the
-- release RPC above (status/age/create_attempted_at), kept in lockstep —
-- change one, change the other.
create or replace function public.ai_grammar_unknown_batches_summary()
returns table (id uuid, created_at timestamptz, reserved_usd numeric)
language sql
stable
set search_path = public
as $fn$
  select b.id, b.created_at, coalesce((
    select sum(r.cost_usd) from public.ai_grammar_runs r
     where r.batch_id = b.id and r.outcome = 'pending'
  ), 0)
    from public.ai_grammar_batches b
   where b.status = 'unknown'
     and b.create_attempted_at is not null
     and b.created_at < now() - interval '48 hours'
   order by b.created_at
$fn$;
revoke execute on function public.ai_grammar_unknown_batches_summary() from public, anon, authenticated;
grant execute on function public.ai_grammar_unknown_batches_summary() to service_role;

-- Codex recheck 2 finding 1: terminal batch cleanup, all-or-nothing. Both
-- call sites that need to give up on a batch — the submit route's confirmed
-- 4xx rejection, and the collect route's stale-'preparing'-never-attempted
-- reconciler — used to mark the batch 'failed' and then release each pending
-- run in a separate, individually-error-swallowed statement; a failed
-- release left the batch terminal ('failed', never revisited) with its
-- budget reservation stranded forever. This RPC does both writes in ONE
-- statement pair inside ONE function invocation (implicitly one transaction
-- — supabase-js's `rpc()` runs a single statement), so either both the
-- batch-status flip and the run release land or neither does. Same locking
-- shape as ai_grammar_release_unknown_batch above: the first UPDATE's WHERE
-- clause IS the eligibility check AND the row lock — a concurrent caller
-- (another pass of this same RPC, or ai_grammar_release_unknown_batch racing
-- an 'unknown' row) re-evaluates its own WHERE against the committed result
-- and matches zero rows, so the two can never double-process the same batch.
-- Eligible statuses are 'preparing' and 'unknown' only — a 'submitted',
-- 'ended' or already-'failed' batch is refused outright, never touched.
create or replace function public.ai_grammar_fail_batch(p_batch_id uuid, p_error text, p_error_code text)
returns table (released_count int, released_usd numeric)
language plpgsql
set search_path = public
as $fn$
declare
  v_new_status text;
  v_released_count int;
  v_released_usd numeric;
begin
  update public.ai_grammar_batches
     set status = 'failed', error = p_error
   where id = p_batch_id
     and status in ('preparing', 'unknown')
  returning status into v_new_status;

  if v_new_status is null then
    raise exception 'ai_grammar_fail_batch: batch % is not an eligible non-terminal batch (already submitted/ended/failed)', p_batch_id
      using errcode = '22023';
  end if;

  select count(*), coalesce(sum(cost_usd), 0) into v_released_count, v_released_usd
    from public.ai_grammar_runs where batch_id = p_batch_id and outcome = 'pending';

  update public.ai_grammar_runs
     set outcome = 'error', error_code = coalesce(p_error_code, 'batch_failed'), cost_usd = 0
   where batch_id = p_batch_id and outcome = 'pending';

  return query select v_released_count, v_released_usd;
end
$fn$;
revoke execute on function public.ai_grammar_fail_batch(uuid, text, text) from public, anon, authenticated;
grant execute on function public.ai_grammar_fail_batch(uuid, text, text) to service_role;

-- Collect-route terminal step: a batch must never become 'ended' with runs
-- still 'pending' (a custom_id the provider never returned would otherwise
-- keep its reservation, and its field blocked, forever). Ends a 'collecting'
-- batch and releases any leftover pending run in ONE call (one transaction):
-- the first UPDATE's WHERE is the eligibility check AND the row lock, same
-- shape as ai_grammar_fail_batch. Only 'collecting' is eligible — the route
-- holds that claim while it processes results.
create or replace function public.ai_grammar_end_batch(p_batch_id uuid, p_error_code text)
returns table (released_count int, released_usd numeric)
language plpgsql
set search_path = public
as $fn$
declare
  v_new_status text;
  v_released_count int;
  v_released_usd numeric;
begin
  update public.ai_grammar_batches
     set status = 'ended', ended_at = now()
   where id = p_batch_id
     and status = 'collecting'
  returning status into v_new_status;

  if v_new_status is null then
    raise exception 'ai_grammar_end_batch: batch % is not a collecting batch (already ended/failed, or not claimed)', p_batch_id
      using errcode = '22023';
  end if;

  select count(*), coalesce(sum(cost_usd), 0) into v_released_count, v_released_usd
    from public.ai_grammar_runs where batch_id = p_batch_id and outcome = 'pending';

  update public.ai_grammar_runs
     set outcome = 'error', error_code = coalesce(p_error_code, 'batch_result_missing'), cost_usd = 0
   where batch_id = p_batch_id and outcome = 'pending';

  return query select v_released_count, v_released_usd;
end
$fn$;
revoke execute on function public.ai_grammar_end_batch(uuid, text) from public, anon, authenticated;
grant execute on function public.ai_grammar_end_batch(uuid, text) to service_role;
