-- supabase/migrations/20270205100000_demand_snapshot_pool_member_ids_backfill.sql
-- EW #3418 + #3054 post-deploy repair: backfill demand_snapshots.pool_member_ids on OLD pool-main rows.
-- Why: 20270130100000 added pool_member_ids (the sorted ids of every live pool member, the main included, set on a pool MAIN row only = pool_detachment_id = detachment_id; its length is pool_member_count)
-- and compute_demand_snapshot stamps it from then on. Every row written before that keeps a NULL list, so the demand chart's per-site split (lib/demand/totals.ts poolSplitFor) still falls back to the
-- count check for past days, and merge_detachment flags those legacy mains instead of re-listing them. Rows are rebuilt ONLY where the old data pins the list down exactly:
--   exact:    the rows stamped into the main that date (the main included) number pool_member_count -> the list is those ids;
--   inferred: else, those rows plus the proven subs below number pool_member_count -> the list is that set. A proven sub is a fixed (main, sub, linked_from) pair listed in this file, added to its
--             main's rows on every date from linked_from to 2026-12-09 (one shared bound: the last date the pairs were verified read-only on prod) where the sub has no demand_snapshots row of its own (the #3418 shape: a counted sub that was never written), and only while EVERY pair of that main covering the date still has its sub existing with parent_detachment_id = that main (else a row that NEEDS inference stays NULL: fail closed per main and date, never per pair, so a surviving sub cannot fill the count alone; an exact row is still written, its own stamped rows prove its membership);
--   otherwise the row stays NULL (readers keep the count check). A main touched by any detachment_merges row (as src or dst, a child of one, one of its pair subs, or a site stamped into it that date) is skipped: its stamp
--   may already have moved sites between pools. pool_split_unknown rows and rows with a NULL count are skipped. Only pool_member_ids is written: never pool_split_unknown, pool_member_count, a sub row or any other column.
-- Why a fixed list: no general rule can prove an empty site's past membership (audit_log inserts are best-effort and a hard-deleted sub leaves no trace), so nothing is guessed. The four pairs were checked
-- read-only on prod on 2026-12-10/11: each sub's only link-changing audit event is one detachment.pool_link into that main, with no unlink, status, end or delete event since; the main's pool_member_count rose on
-- exactly that date; the sub never had a row on those dates; and all 114 inferred rows resolve. A future empty-sub pool gets its list from compute_demand_snapshot; it never needs this repair.
-- Prod-keyed but replay-safe: off prod the ids match nothing, so it infers 0 rows (never raises); from zero (or any database without pool rows) it updates 0 rows and only logs a notice.
-- Takes the advisory key compute_demand_snapshot and merge_detachment share, so a refresh or a merge never interleaves with it; like them it refuses a repeatable-read or serializable caller (its snapshot would predate the wait for the key). Idempotent: a row with a list is never selected again.
-- Postcondition over the rows it updated: list length = pool_member_count, the main is listed, every row stamped into the main that date is listed, sorted with no duplicates.
-- Rollback (the write set: the new writer's first run on prod was 2026-12-10 15:55:00 UTC, so every pool-main row computed at/after it already carried a list and none before it did; no detachment_merges row named a main, a child or a pair sub when the pairs were checked, and the backfill re-checks that, and each pair sub still being its main's child, at apply time).
--   Run it as ONE read-committed block: it takes the key merge_detachment holds, so no merge can commit between its check and its update (a merge rewrites lists on old rows, which this would clear):
--   do $rollback$ begin
--     if current_setting('transaction_isolation') <> 'read committed' then raise exception 'Run the rollback on its own, not inside a repeatable-read or serializable transaction.' using errcode = 'P0001'; end if;
--     perform pg_advisory_xact_lock(hashtextextended('demand_snapshot_vs_merge_detachment', 0));
--     if exists (select 1 from public.detachment_merges) then raise exception 'a merge_detachment has run since the backfill: its rewritten lists must not be cleared'; end if;
--     update public.demand_snapshots set pool_member_ids = null where pool_detachment_id = detachment_id and pool_member_ids is not null and computed_at < '2026-12-10 15:55:00+00';
--   end $rollback$;
--   The readers fall back to the count check for a NULL list.

do $backfill$
declare
  v_ids      uuid[];
  v_exact    int;
  v_inferred int;
  v_left     int;
  problems   text[] := '{}';
  r          record;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Run the backfill on its own, not inside a repeatable-read or serializable transaction.' using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('demand_snapshot_vs_merge_detachment', 0));

  with p(main_id, sub_id, linked_from) as (
    values ('c3b99646-d395-4360-b259-6203c1fb1cf2'::uuid, '03744930-4862-40a1-8705-6e9753a05067'::uuid, date '2026-10-14'),
           ('f1f09e94-d8ce-4ca3-838b-998e0d444899', '14f81661-7aba-4b70-a883-58cf0a52a8ab', date '2026-10-14'),
           ('d177237d-f63e-4e99-8f98-44adf773c3d2', 'be148405-3706-433c-842c-c9fdd38af207', date '2026-11-27'),
           ('d177237d-f63e-4e99-8f98-44adf773c3d2', '16890bb4-61e1-4e26-b34e-419916e974e4', date '2026-11-27')
  ), m as (
    select s.id, s.snapshot_date, s.detachment_id as main_id, s.pool_member_count as cnt,
      array(select x.detachment_id from public.demand_snapshots x
             where x.snapshot_date = s.snapshot_date and x.pool_detachment_id = s.detachment_id
             order by x.detachment_id) as rowed
    from public.demand_snapshots s
    where s.pool_detachment_id = s.detachment_id and s.pool_member_ids is null
      and not s.pool_split_unknown and s.pool_member_count is not null
      and not exists (select 1 from public.detachment_merges g
                       where g.src_id = s.detachment_id or g.dst_id = s.detachment_id
                          or exists (select 1 from public.detachments d
                                      where d.id in (g.src_id, g.dst_id) and d.parent_detachment_id = s.detachment_id)
                          or exists (select 1 from p where p.main_id = s.detachment_id and p.sub_id in (g.src_id, g.dst_id))
                          or exists (select 1 from public.demand_snapshots x
                                      where x.snapshot_date = s.snapshot_date and x.pool_detachment_id = s.detachment_id
                                        and x.detachment_id in (g.src_id, g.dst_id)))
  ), c as (
    select m.*,
      array(select q.u from (select unnest(m.rowed) as u
                             union
                             select p.sub_id from p
                              where p.main_id = m.main_id and p.linked_from <= m.snapshot_date and m.snapshot_date <= date '2026-12-09'
                                and not exists (select 1 from public.demand_snapshots y
                                                 where y.detachment_id = p.sub_id and y.snapshot_date = m.snapshot_date)) q
            order by q.u) as inferred,
      exists (select 1 from p where p.main_id = m.main_id and p.linked_from <= m.snapshot_date and m.snapshot_date <= date '2026-12-09'
                 and not exists (select 1 from public.detachments d where d.id = p.sub_id and d.parent_detachment_id = p.main_id)) as broken
    from m
  ), k as (
    select c.*,
      case when cnt = cardinality(rowed) then 'exact' when cnt = cardinality(inferred) and not broken then 'inferred' else 'left' end as kind
    from c
  ), u as (
    update public.demand_snapshots s
       set pool_member_ids = case k.kind when 'exact' then k.rowed else k.inferred end
      from k
     where s.id = k.id and k.kind <> 'left'
    returning s.id, k.kind
  )
  select coalesce((select array_agg(u.id) from u), '{}'),
         (select count(*) from u where u.kind = 'exact'),
         (select count(*) from u where u.kind = 'inferred'),
         (select count(*) from k where k.kind = 'left')
    into v_ids, v_exact, v_inferred, v_left;

  raise notice 'demand_snapshots.pool_member_ids backfill: % exact, % inferred, % candidate row(s) left NULL', v_exact, v_inferred, v_left;
  if cardinality(v_ids) = 0 then
    return;
  end if;

  for r in
    select s.id, s.snapshot_date, s.detachment_id, s.pool_member_count as cnt, s.pool_member_ids as lst,
           exists (select 1 from public.demand_snapshots x
                    where x.snapshot_date = s.snapshot_date and x.pool_detachment_id = s.detachment_id
                      and not (x.detachment_id = any (s.pool_member_ids))) as missing_row,
           s.pool_member_ids is distinct from (select array_agg(distinct z order by z) from unnest(s.pool_member_ids) z) as unsorted
      from public.demand_snapshots s
     where s.id = any (v_ids)
  loop
    if cardinality(r.lst) is distinct from r.cnt then
      problems := problems || format('%s on %s: list has %s member(s), pool_member_count is %s', r.detachment_id, r.snapshot_date, cardinality(r.lst), r.cnt);
    end if;
    if not (r.detachment_id = any (r.lst)) then
      problems := problems || format('%s on %s: the main is not in its own list', r.detachment_id, r.snapshot_date);
    end if;
    if r.missing_row then
      problems := problems || format('%s on %s: a row stamped into the main is not in the list', r.detachment_id, r.snapshot_date);
    end if;
    if r.unsorted then
      problems := problems || format('%s on %s: list is not sorted or has duplicates', r.detachment_id, r.snapshot_date);
    end if;
  end loop;

  if cardinality(problems) > 0 then
    raise exception 'pool_member_ids backfill: % postcondition(s) failed: %', cardinality(problems), array_to_string(problems[1:10], '; ');
  end if;
end
$backfill$;
