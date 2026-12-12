-- 20261217110000_soundoff_dup_check_fast.sql
--
-- The sidebar "likely duplicates" badge (soundoff_duplicate_count) was the slowest badge read: prod pg_stat mean 502 ms (max 828) for
-- the count, 872 ms for the list. The count built the whole list (jsonb array + employee/detachment joins per group) only to count it,
-- and the grouping itself walked idx_guard_soundoffs_guard_id with one heap page per row (66,556 buffers for 69,257 rows).
--
--   1. soundoff_duplicate_group_keys(p_max_gap_seconds) (NEW, internal helper): today's `groups` CTE of soundoff_duplicate_groups plus
--      the gap filter, returning only (source, person_id, detachment_id, ids, gap_seconds). LANGUAGE sql STABLE, SECURITY INVOKER,
--      search_path = public, pg_temp; service_role only.
--   2. soundoff_duplicate_groups: reads the helper, then the same jsonb / employee / detachment / order-by body, verbatim from
--      20261019121950. Same signature, return type, ordering, fields.
--   3. soundoff_duplicate_count: count(*) over the helper (still "same predicate as the list by construction"), no jsonb, no joins.
--   4. Partial index guard_soundoffs_dup_group_idx on guard_soundoffs, in the helper's GROUP BY order then (submitted_at, id) for the
--      ordered aggregates, INCLUDE (detachment_id): the guard half of the helper becomes an index-only scan. The SA half (about 3,600
--      rows) is left alone. Every key expression is IMMUTABLE (timezone(text, timestamptz), the date cast, a CASE).
--
-- LOCKS: CREATE INDEX (not CONCURRENTLY: the file runs in a transaction) blocks guard_soundoffs INSERT/UPDATE/DELETE while it builds
-- (about 70k rows). It is the LAST statement and runs in one DO block that sets lock_timeout (1 s: a writer queued behind the pending
-- lock waits at most about 1 s before the migration gives up and releases the queue) and transaction_timeout (10 s: bounds the whole
-- transaction through COMMIT / ROLLBACK, so the write-blocking lock never outlives 10 s) INSIDE it, because a top-level SET LOCAL is a
-- no-op when the file is applied statement by statement (same pattern as 20261105100000_sp_inspected_at.sql). If a timeout fires nothing
-- applied: re-apply in a quiet minute. Every statement is idempotent (CREATE OR REPLACE / IF NOT EXISTS). Apply off-peak.
-- The ALTER TABLE ... SET (autovacuum_*) in the same block takes SHARE UPDATE EXCLUSIVE (writers are not blocked) and is bounded by the same
-- timeouts. Restore: ALTER TABLE public.guard_soundoffs RESET (autovacuum_vacuum_insert_scale_factor, autovacuum_vacuum_insert_threshold,
-- autovacuum_vacuum_scale_factor).
-- Index-only scans need a recent visibility map: after apply run `VACUUM (ANALYZE) public.guard_soundoffs` (cannot run in a transaction).
--
-- Restore (any prod restore needs its own owner go): previous bodies are 20261019121950_soundoff_dup_groups_lost_reason.sql (groups) and
-- 20260928170000_soundoff_duplicates_atomic_delete.sql (count: `select count(*)::integer from public.soundoff_duplicate_groups(...)`) with
-- their grants. Order: recreate count over groups first (drops its dependency on the helper), then groups, then
-- DROP FUNCTION public.soundoff_duplicate_group_keys(integer). The index is additive and may stay; DROP INDEX
-- public.guard_soundoffs_dup_group_idx removes it.

create or replace function public.soundoff_duplicate_group_keys(p_max_gap_seconds integer default null)
returns table (
  source text,
  person_id uuid,
  detachment_id uuid,
  ids uuid[],
  gap_seconds integer
)
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  with groups as (
    select 'guard'::text as source,
           s.guard_id as person_id,
           (array_agg(s.detachment_id order by s.submitted_at, s.id))[1] as detachment_id,
           array_agg(s.id order by s.submitted_at, s.id) as ids,
           extract(epoch from max(s.submitted_at) - min(s.submitted_at))::integer as gap_seconds
    from public.guard_soundoffs s
    where s.deleted_at is null
    group by s.guard_id, s.type, s.shift,
             case when s.type = 'day_off' then null else s.detachment_id end,
             (s.submitted_at at time zone 'Asia/Manila')::date
    having count(*) > 1
    union all
    select 'sa'::text,
           s.sa_id,
           null::uuid,
           array_agg(s.id order by s.submitted_at, s.id),
           extract(epoch from max(s.submitted_at) - min(s.submitted_at))::integer
    from public.sa_soundoffs s
    where s.deleted_at is null
    group by s.sa_id, s.type, s.shift, (s.submitted_at at time zone 'Asia/Manila')::date
    having count(*) > 1
  )
  select g.source, g.person_id, g.detachment_id, g.ids, g.gap_seconds
  from groups g
  where p_max_gap_seconds is null or g.gap_seconds < p_max_gap_seconds
$$;

create or replace function public.soundoff_duplicate_groups(p_max_gap_seconds integer default null)
returns table (
  group_id uuid,
  source text,
  person_id uuid,
  person_name text,
  detachment_name text,
  gap_seconds integer,
  soundoffs jsonb
)
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select g.ids[1] as group_id,
         g.source,
         g.person_id,
         coalesce(e.full_name, g.person_id::text) as person_name,
         d.name as detachment_name,
         g.gap_seconds,
         case g.source
           when 'guard' then (
             select jsonb_agg(jsonb_build_object(
                      'id', r.id, 'submitted_at', r.submitted_at, 'type', r.type, 'shift', r.shift,
                      'detachment_id', r.detachment_id, 'photo_url', r.photo_url, 'photo_lost_at', r.photo_lost_at,
                      'photo_lost_reason', r.photo_lost_reason,
                      'latitude', r.latitude, 'longitude', r.longitude,
                      'edited', r.last_edited_by is not null)
                    order by r.submitted_at, r.id)
             from public.guard_soundoffs r where r.id = any (g.ids))
           else (
             select jsonb_agg(jsonb_build_object(
                      'id', r.id, 'submitted_at', r.submitted_at, 'type', r.type, 'shift', r.shift,
                      'detachment_id', null, 'photo_url', r.photo_url, 'photo_lost_at', r.photo_lost_at,
                      'photo_lost_reason', r.photo_lost_reason,
                      'latitude', r.latitude, 'longitude', r.longitude,
                      'edited', r.last_edited_by is not null)
                    order by r.submitted_at, r.id)
             from public.sa_soundoffs r where r.id = any (g.ids))
         end as soundoffs
  from public.soundoff_duplicate_group_keys(p_max_gap_seconds) g
  left join public.employees e on e.id = g.person_id
  left join public.detachments d on d.id = g.detachment_id
  order by g.gap_seconds, g.ids[1]
$$;

create or replace function public.soundoff_duplicate_count(p_max_gap_seconds integer default null)
returns integer
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  -- Same predicate as the list by construction: it counts the helper the list reads, without building the jsonb or the joins.
  select count(*)::integer from public.soundoff_duplicate_group_keys(p_max_gap_seconds)
$$;

revoke all on function public.soundoff_duplicate_group_keys(integer) from public, anon, authenticated;
revoke all on function public.soundoff_duplicate_groups(integer) from public, anon, authenticated;
revoke all on function public.soundoff_duplicate_count(integer) from public, anon, authenticated;
grant execute on function public.soundoff_duplicate_group_keys(integer) to service_role;
grant execute on function public.soundoff_duplicate_groups(integer) to service_role;
grant execute on function public.soundoff_duplicate_count(integer) to service_role;

-- BEGIN DUP CHECK INDEX (last: the write-blocking lock is held only from the build to COMMIT)
DO $idx$
BEGIN
  PERFORM set_config('lock_timeout', '1s', true);
  PERFORM set_config('transaction_timeout', '10s', true);
  -- Per-table autovacuum: the index-only scan needs a fresh visibility map. Selfie retention rewrites old rows and sound-offs insert about
  -- 350 a day; with the defaults (insert threshold 1000, insert/vacuum scale 0.2 of ~70k rows) the map goes stale and the plan flips back
  -- to a seq scan + disk sort (rehearsal: 25 ms vacuumed, ~100 ms after 15k inserts + 15k old-row updates without VACUUM). These
  -- reloptions make autovacuum run after about 2,000 inserts or 2% dead rows instead. SHARE UPDATE EXCLUSIVE: does not block writes.
  ALTER TABLE public.guard_soundoffs SET (
    autovacuum_vacuum_insert_scale_factor = 0,
    autovacuum_vacuum_insert_threshold = 2000,
    autovacuum_vacuum_scale_factor = 0.02);
  CREATE INDEX IF NOT EXISTS guard_soundoffs_dup_group_idx ON public.guard_soundoffs (
    guard_id, type, shift,
    (CASE WHEN type = 'day_off' THEN NULL ELSE detachment_id END),
    ((submitted_at AT TIME ZONE 'Asia/Manila')::date),
    submitted_at, id)
    INCLUDE (detachment_id)
    WHERE deleted_at IS NULL;
END $idx$;
