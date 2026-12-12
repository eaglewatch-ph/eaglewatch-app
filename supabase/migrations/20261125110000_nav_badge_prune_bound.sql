-- nav_badge_signal_bump(): keep the prune bounded to 500 rows per call.
--
-- WHY. The prune in 20261010110000 was `delete ... where id in (select id ... order by id limit 500 for update
-- skip locked)`. When the planner's statistics say the table is tiny or empty (an autovacuum ANALYZE after many
-- rolled-back writes, as in the test database), Postgres plans a Nested Loop Semi Join that re-runs the
-- LockRows + Limit subquery for every outer row. Rows the same command already deleted are skipped on each
-- rescan, so the LIMIT keeps pulling the next old rows and ONE bump deletes ALL of them instead of at most 500
-- (600 old rows -> 0). It broke supabase/tests/nav_badge_signals.test.sql "one bump prunes at most 500 rows"
-- deterministically in "Replay from zero". The batch is now selected ONCE in a MATERIALIZED CTE and deleted with
-- `delete ... using`, so the plan cannot rescan it. Same signature, same grants, same SET; only the prune changes.
--
-- ROLLBACK (hand-run: recreate the previous body from 20261010110000, the bug included):
--   create or replace function public.nav_badge_signal_bump(p_key text)
--   returns void
--   language plpgsql
--   security definer
--   set search_path = public
--   as $fn$
--   begin
--     insert into public.nav_badge_signals (key) values (p_key);
--     delete from public.nav_badge_signals
--     where id in (
--       select id from public.nav_badge_signals
--       where created_at < now() - interval '1 day'
--       order by id
--       limit 500
--       for update skip locked
--     );
--   end;
--   $fn$;
--   revoke execute on function public.nav_badge_signal_bump(text) from public, anon, authenticated;

create or replace function public.nav_badge_signal_bump(p_key text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.nav_badge_signals (key) values (p_key);

  -- Prune without ever waiting: skip locked rows, so two pruners (or a pruner and a writer) never block
  -- each other. Bounded to 500 rows per call: the batch is materialized once, so the delete cannot rescan it.
  with doomed as materialized (
    select id from public.nav_badge_signals
    where created_at < now() - interval '1 day'
    order by id
    limit 500
    for update skip locked
  )
  delete from public.nav_badge_signals s
  using doomed d
  where s.id = d.id;
end;
$$;

revoke execute on function public.nav_badge_signal_bump(text) from public, anon, authenticated;
