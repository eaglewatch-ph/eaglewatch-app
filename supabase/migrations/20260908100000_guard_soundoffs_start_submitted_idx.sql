-- A partial index on guard_soundoffs(submitted_at) where type = 'start'.
--
-- WHAT IT IS FOR. uir_stats' `gd_rows` CTE is the guard-days denominator behind
-- every per-guard rate on the UIR Statistics page. It reads start sound-offs in
-- the window and nothing else:
--
--   from public.guard_soundoffs gs
--   where gs.type = 'start' and gs.submitted_at between v_from and v_to
--
-- No index answered that. `idx_guard_soundoffs_guard_submitted` leads with
-- guard_id, so the range predicate cannot drive it, and the planner fell back
-- to a sequential scan of all 42,451 rows to return the 5,510 that matched.
--
-- MEASURED ON PRODUCTION, 2026-09-08, inside a rolled-back transaction. Both
-- arms in the SAME session, on the same statement, with the same plan
-- parameters uir_stats supplies (default 30-day window, no filters):
--
--   without this index   Seq Scan   73.3 ms scan / 1,725 buffers   104.0 ms total
--   with this index      Index Scan 25.2 ms scan / 2,366 buffers    48.6 ms total
--
-- So about 55 ms off the CTE, against a 1,500 ms budget for the whole RPC.
--
-- 🚨 IT DOES NOT SHOW UP END-TO-END, AND THAT IS EXPECTED. Four calls per arm of
-- the whole uir_stats RPC measured 1,565-1,593 ms with the index and
-- 1,469-1,583 ms without it — 55 ms is inside this RPC's run-to-run noise. An
-- earlier arm ordering appeared to show a 400 ms win; reversing the order made
-- it vanish, so it was cache warm-up, not the index. The CTE measurement above
-- is the one that is real, and it is the one to re-derive if this is ever
-- questioned. Do not re-measure this by timing the RPC.
--
-- WHY NO `INCLUDE` LIST. A covering index -- `include (guard_id,
-- detachment_id, store_id)` -- was built and measured against this one, with
-- every output column aggregated so the planner could not elide them:
--
--   default 30-day window   plain 28.0 ms   covering 29.7 ms   (covering is WORSE)
--   an old 30-day window    plain 14.6 ms   covering  8.3 ms
--
-- The default window is always the most recently written rows, so the
-- visibility map has not caught up and the "index-only" scan heap-fetches
-- anyway (5,050 of 5,510 rows, measured). The INCLUDE list only pays on
-- historical windows, and it triples the index — 1,368 kB against 464 kB — on a
-- table taking thousands of inserts. Not worth it for the hot path. If the
-- historical windows ever become the common case, this is the line to revisit.
--
-- NOT `CONCURRENTLY`: a migration runs inside a transaction and CONCURRENTLY
-- cannot. The table is 13 MB / 42,451 rows and the build takes well under a
-- second, so the brief SHARE lock is not worth splitting this into an
-- out-of-band step. Matches every other index migration in this repo.
--
-- Additive only. No function, view, policy or grant changes here; nothing reads
-- differently, it just reads faster.

create index if not exists idx_guard_soundoffs_start_submitted
  on public.guard_soundoffs (submitted_at)
  where type = 'start';

-- replay-ok: catalog assertion only — it checks that the statement above did
--            what it says, and holds on an empty database exactly as it does on
--            production. Nothing here depends on a row existing.
do $$
begin
  if not exists (
    select 1 from pg_indexes
     where schemaname = 'public'
       and tablename = 'guard_soundoffs'
       and indexname = 'idx_guard_soundoffs_start_submitted'
  ) then
    raise exception 'idx_guard_soundoffs_start_submitted was not created';
  end if;

  -- The partial predicate is the whole point: without it this is a fourth
  -- full-size index on submitted_at, and `guard_soundoffs_not_deleted_idx`
  -- already covers the unfiltered case. A silently-non-partial index would
  -- still make the query above fast, so nothing else would ever catch this.
  if not exists (
    select 1 from pg_indexes
     where indexname = 'idx_guard_soundoffs_start_submitted'
       and indexdef ilike '%where (type = ''start''::text)%'
  ) then
    raise exception 'idx_guard_soundoffs_start_submitted lost its partial predicate';
  end if;
end $$;
