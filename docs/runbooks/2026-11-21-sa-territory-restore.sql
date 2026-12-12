-- SA territory map: restore an APPLIED proposal (owner-authorized only). Companion of docs/runbooks/2026-11-21-sa-territory-restore.md,
-- read that first. Source of truth: sa_territory_apply_records / sa_territory_apply_group_state (migration 20261121110000).
--
--   psql ... -v proposal=<uuid> [-v mode=dry|run] [-v empty_ids=<uuid,uuid>] [-v groups=on|off] -f 2026-11-21-sa-territory-restore.sql
--
--   mode=dry (default)  does everything inside begin; ... rollback; and prints the report. ALWAYS run this first.
--   mode=run            same work, then commit.
--   empty_ids           stores whose before-employee is gone / permanently out (the report says needs_decision): restore them EMPTY.
--                       Stores left out of the list are skipped and listed. Never guess: the operator decides per store.
--   groups=off          restore assignments only; leave store-group numbers, names and relievers alone (repair by hand).
--
-- Per store (not per proposal): the store's current SA-position rows must still equal the record's after_rows (id + employee); a store that
-- changed since the apply is listed (skipped_changed) and skipped, the others proceed. Then the SA-position rows are deleted and the
-- record's before_rows are re-inserted verbatim (id, employee, position, shift, promotion_order_label, created_at; empty and multiple sets
-- work). DC / ADC / SIC rows are never touched. Assignments are restored whatever the store-group state is.
-- Store groups are repaired separately and only where safe. Which groups to re-merge is decided for ALL groups at once, against the state
-- before the first group write (never against rows the loop has already moved): a group the apply changed is re-merged only if (1) its
-- CURRENT membership still equals its recorded after-membership and (2) every member that moved was either not touched by the apply or was
-- itself restored just now (a skipped / needs_decision / missing store keeps its group; the group is listed group_manual). All eligible
-- groups move in ONE statement, so a permutation of numbers is no problem. A group is not moved back onto a number that is still held by
-- stores that stay put and none of which was on that number both before and after the apply (stores of a group left alone above): it would give
-- them the returning group's recorded name and drop their reliever, so it is listed group_manual too (the line names both groups). Names and relievers of the touched numbers go back to their
-- recorded values, except an edit made since the apply, which belongs to the GROUP it was made on, never to the number (the numbers move):
--   a number whose stores stayed keeps its edit in place (name_kept / reliever_kept);
--   a name edited on a group that moves back WHOLE (its stores are exactly the recorded group they return to) follows its stores to that number
--   (name_carried); one that cannot (a split half returning to a group that also holds other stores) is not carried: the recorded name of the
--   number is written back and the edit is listed (name_not_carried), so it is never left on a number that now holds a different group;
--   a reliever chosen since the apply is re-keyed to the number its store returned to and wins over the recorded one there (reliever_kept,
--   which says when it replaced one); a reliever removed since the apply is handled like a name (kept / carried / reliever_not_carried).
--   One fixed precedence on a number, whatever the order: a chosen reliever beats a removal; of two chosen ones on one number the one from the
--   LOWEST group number is kept and the other is reported (reliever_not_carried, naming the number and the store kept).
-- The recorded name and reliever of every touched number whose stores left it are always written back.
-- No client-wide check, so an unrelated later change never blocks recovery. The script ends with renumber_store_groups(), then verifies every
-- restored store's ASSIGNMENT against before_rows (a failed check raises and rolls everything back). A re-merged store that is not back on its
-- recorded group NUMBER afterwards (the final renumber settles a later SA change differently) is listed (group_manual), never fatal: a store
-- left alone must not roll back the stores that were restored.
-- Lock order = sa_territory_apply (store_group_renumber -> sa_territory_write -> proposal -> employees NOWAIT -> linked mcdo_stores -> detachments -> supervisor rows), lock_timeout 5s;
-- 55P03 / 40P01 abort the script ("busy": run it again). Nothing marks the proposal "un-applied": log the restore in the audit trail by hand.
-- Owner-run as postgres (the record tables and the applied proposal are immutable for every other role).
\set ON_ERROR_STOP on
\if :{?proposal}
\else
  \echo 'usage: -v proposal=<uuid> [-v mode=dry|run] [-v empty_ids=<csv>] [-v groups=on|off]'
  \quit
\endif
\if :{?mode}
\else
  \set mode dry
\endif
\if :{?empty_ids}
\else
  \set empty_ids ''
\endif
\if :{?groups}
\else
  \set groups on
\endif

begin;

create function pg_temp.sa_territory_restore(p_proposal uuid, p_empty uuid[], p_groups boolean)
returns table (kind text, detachment_id uuid, detail text)
language plpgsql
set search_path = public, pg_temp
as $fn$
declare
  v_status    text;
  v_client    uuid;
  v_dets      uuid[];
  v_emps      uuid[];
  v_stores    uuid[] := '{}';
  v_stores2   uuid[];
  v_sid       uuid;
  r           record;
  v_cur       text;
  v_want      text;
  v_ok        boolean;
  v_restored  uuid[] := '{}';
  v_empty     uuid[] := '{}';
  v_gs        record;
  g           record;
  v_cur_mem   uuid[];
  v_after_mem uuid[];
  v_unrestored uuid[];
  v_ok_grps   int[] := '{}';
  v_mv_ids    uuid[] := '{}';
  v_mv_grps   int[] := '{}';
  v_merged    uuid[] := '{}';
  v_nums      int[] := '{}';
  v_stay      int[] := '{}';
  v_dn        int[] := '{}';
  v_db        int[] := '{}';
  v_dests     int[];
  v_bef_mem   uuid[];
  v_to        int;
  v_ed        boolean;
  v_nm_done   int[] := '{}';
  v_nm_fin    jsonb := '[]';
  v_rl_done   int[] := '{}';
  v_rl_fin    jsonb := '[]';
  v_cnm       text;
  v_cdet      uuid;
  v_cby       uuid;
  v_cat       timestamptz;
  v_old_det   uuid;
  v_n         int;
  v_bad       text;
  v_pass      int;
  v_blk_grp   int;
  v_blk_dest  int;
  v_kept_det  uuid;
  v_kept_nm   text;
begin
  perform set_config('lock_timeout', '5s', true);
  begin
    perform pg_advisory_xact_lock(hashtext('store_group_renumber'));
    perform pg_advisory_xact_lock(hashtext('sa_territory_write'));   -- same order as Apply; needed even with store groups off (nothing else takes the first lock then)
    select p.status, p.client_id into v_status, v_client from public.sa_territory_proposals p where p.id = p_proposal for update;
    if not found then raise exception 'restore: proposal not found'; end if;
    if v_status <> 'applied' then raise exception 'restore: the proposal is % (only an applied proposal has anything to restore)', v_status; end if;

    select coalesce(array_agg(a.detachment_id order by a.detachment_id), '{}') into v_dets
      from public.sa_territory_apply_records a where a.proposal_id = p_proposal;
    select coalesce(array_agg(distinct (x ->> 'employee_id')::uuid), '{}') into v_emps
      from public.sa_territory_apply_records a, lateral (select * from jsonb_array_elements(a.before_rows || a.after_rows)) t(x) where a.proposal_id = p_proposal;
    perform e.id from public.employees e where e.id = any (v_emps) order by e.id for share nowait;
    -- linked mcdo_stores BEFORE the detachments (the order of every McDo writer, #2078), the ids kept; then a plain re-read: a store linked or
    -- unlinked between the two lock statements was not locked, so the set must not have moved (busy: run it again)
    for v_sid in select m.id from public.mcdo_stores m where m.detachment_id = any (v_dets) order by m.id for share loop
      v_stores := v_stores || v_sid;
    end loop;
    perform d.id from public.detachments d where d.id = any (v_dets) order by d.id for no key update;
    select coalesce(array_agg(m.id order by m.id), '{}') into v_stores2 from public.mcdo_stores m where m.detachment_id = any (v_dets);
    if v_stores2 is distinct from v_stores then raise exception 'restore: the linked store set moved' using errcode = '55P03'; end if;
    perform ds.id from public.detachment_supervisors ds where ds.detachment_id = any (v_dets) order by ds.id for update;
  exception when lock_not_available or deadlock_detected then
    raise exception 'restore: busy, try again' using errcode = '55P03';
  end;

  -- ---- assignments, per store ----
  for r in select a.detachment_id as det_id, a.before_rows, a.after_rows from public.sa_territory_apply_records a
            where a.proposal_id = p_proposal order by a.detachment_id
  loop
    if not exists (select 1 from public.detachments d where d.id = r.det_id) then
      kind := 'store'; detachment_id := r.det_id; detail := 'skipped_store_missing'; return next; continue;
    end if;
    select coalesce(string_agg(ds.id::text || ':' || ds.employee_id::text, ',' order by ds.id), '') into v_cur
      from public.detachment_supervisors ds where ds.detachment_id = r.det_id and ds.position = 'Security Assistant';
    select coalesce(string_agg((x ->> 'id') || ':' || (x ->> 'employee_id'), ',' order by x ->> 'id'), '') into v_want
      from jsonb_array_elements(r.after_rows) x;
    if v_cur <> v_want then
      kind := 'store'; detachment_id := r.det_id; detail := 'skipped_changed (current SA rows differ from the record''s after_rows)'; return next; continue;
    end if;

    -- every before employee must still exist, still be an SA (employee_type 'sa', apply's inactive_target rule) and not be permanently out
    select not exists (
             select 1 from jsonb_array_elements(r.before_rows) x
              where not exists (select 1 from public.employees e where e.id = (x ->> 'employee_id')::uuid
                                  and e.employee_type = 'sa'
                                  and coalesce(e.status, '') <> all (public.sa_territory_inactive_statuses()))) into v_ok;
    if not v_ok and not (r.det_id = any (coalesce(p_empty, '{}'))) then
      kind := 'store'; detachment_id := r.det_id; detail := 'needs_decision (a before-employee is gone, no longer an SA or permanently out: pass the store in empty_ids to restore it EMPTY, else it stays skipped)';
      return next; continue;
    end if;

    delete from public.detachment_supervisors ds where ds.detachment_id = r.det_id and ds.position = 'Security Assistant';
    if v_ok then
      insert into public.detachment_supervisors (id, detachment_id, employee_id, position, shift, promotion_order_label, created_at)
      select t.id, t.detachment_id, t.employee_id, t.position, t.shift, t.promotion_order_label, t.created_at
        from jsonb_to_recordset(r.before_rows) as t(id uuid, detachment_id uuid, employee_id uuid, position text, shift text, promotion_order_label text, created_at timestamptz);
    end if;
    v_restored := v_restored || r.det_id;
    if not v_ok then v_empty := v_empty || r.det_id; end if;
    kind := 'store'; detachment_id := r.det_id; detail := case when v_ok then 'restored' else 'restored_empty' end; return next;
  end loop;

  -- ---- store groups, only where safe ----
  select * into v_gs from public.sa_territory_apply_group_state s where s.proposal_id = p_proposal;
  if p_groups and found and cardinality(v_restored) > 0 and cardinality(v_empty) = 0 and coalesce((v_gs.groups_before ->> 'gapless')::boolean, false) then
    -- (1) DECIDE, for every changed group, on the state as it is now: nothing below writes detachments.store_group until step (2)
    for g in
      with b as (select (x ->> 'id')::uuid as id, (x ->> 'store_group')::int as grp from jsonb_array_elements(v_gs.groups_before -> 'branches') x),
           a as (select (x ->> 'id')::uuid as id, (x ->> 'store_group')::int as grp from jsonb_array_elements(v_gs.groups_after  -> 'branches') x)
      select distinct a.grp as after_grp from a join b using (id) where a.grp is distinct from b.grp order by 1
    loop
      select coalesce(array_agg((x ->> 'id')::uuid order by x ->> 'id'), '{}') into v_after_mem
        from jsonb_array_elements(v_gs.groups_after -> 'branches') x where (x ->> 'store_group')::int = g.after_grp;
      select coalesce(array_agg(d.id order by d.id), '{}') into v_cur_mem
        from public.detachments d where d.client_id = v_gs.client_id and d.store_group = g.after_grp;
      if v_cur_mem is distinct from v_after_mem then
        kind := 'group'; detachment_id := null; detail := format('group_manual: group %s changed since the apply (now %s members, recorded %s); left alone', g.after_grp, cardinality(v_cur_mem), cardinality(v_after_mem));
        return next; continue;
      end if;
      -- the members that would move back: a store the apply touched must have been restored just now
      select coalesce(array_agg(a.x ->> 'id' order by a.x ->> 'id')::uuid[], '{}') into v_unrestored
        from jsonb_array_elements(v_gs.groups_after -> 'branches') a(x)
        join jsonb_array_elements(v_gs.groups_before -> 'branches') b(x) on a.x ->> 'id' = b.x ->> 'id'
       where (a.x ->> 'store_group')::int = g.after_grp and (a.x ->> 'store_group')::int is distinct from (b.x ->> 'store_group')::int
         and (a.x ->> 'id')::uuid = any (v_dets) and not ((a.x ->> 'id')::uuid = any (v_restored));
      if cardinality(v_unrestored) > 0 then
        kind := 'group'; detachment_id := null; detail := format('group_manual: group %s holds %s store(s) that were skipped above, so it was not re-merged; left alone', g.after_grp, cardinality(v_unrestored));
        return next; continue;
      end if;
      v_ok_grps := v_ok_grps || g.after_grp;
    end loop;
    -- a group is not moved back onto a number whose stores stay put and NONE of which was recorded on that number both BEFORE and AFTER the apply
    -- (the stores of a group left alone above, or of one blocked here): moving it there would give them the returning group's recorded name and
    -- drop their reliever. A staying store that never left the number (a store added next to it since the apply does not change that) keeps the
    -- number its group's: no block. A store the apply split OFF the number (before = dest, after <> dest) and that was later moved back onto it by
    -- hand does not count: the number now belongs to whatever group is there.
    -- (store_group_plan gives each (old group, SA) bucket its own number, so an after-group is wholly moved or wholly unmoved: "belonged" is per store.)
    -- Blocking one group can block another that wanted to move onto ITS number, so repeat until nothing changes.
    loop
      with mvg as (select (a.x ->> 'id') as id, (a.x ->> 'store_group')::int as after_grp, (b.x ->> 'store_group')::int as dest
                     from jsonb_array_elements(v_gs.groups_after -> 'branches') a(x)
                     join jsonb_array_elements(v_gs.groups_before -> 'branches') b(x) on a.x ->> 'id' = b.x ->> 'id'
                    where (a.x ->> 'store_group')::int = any (v_ok_grps) and (a.x ->> 'store_group')::int is distinct from (b.x ->> 'store_group')::int)
      select mv.after_grp, mv.dest into v_blk_grp, v_blk_dest
        from mvg mv
       where exists (select 1 from public.detachments d
                      where d.client_id = v_gs.client_id and d.store_group = mv.dest and not (d.id::text in (select m2.id from mvg m2)))
         and not exists (select 1 from public.detachments d
                          where d.client_id = v_gs.client_id and d.store_group = mv.dest and not (d.id::text in (select m2.id from mvg m2))
                            and exists (select 1 from jsonb_array_elements(v_gs.groups_before -> 'branches') bb
                                         where bb ->> 'id' = d.id::text and (bb ->> 'store_group')::int = mv.dest)
                            and exists (select 1 from jsonb_array_elements(v_gs.groups_after -> 'branches') ab
                                         where ab ->> 'id' = d.id::text and (ab ->> 'store_group')::int = mv.dest))
       order by mv.after_grp, mv.dest limit 1;
      exit when not found;
      v_ok_grps := array_remove(v_ok_grps, v_blk_grp);
      kind := 'group'; detachment_id := null;
      detail := format('group_manual: group %s was not re-merged: it would return to number %s, which is still held by group %s (stores that were not re-merged or changed since the apply); left alone', v_blk_grp, v_blk_dest, v_blk_dest);
      return next;
    end loop;

    -- (2) WRITE: all eligible groups in one statement (a permutation of numbers cannot trip over itself)
    select coalesce(array_agg((a.x ->> 'id')::uuid order by a.x ->> 'id'), '{}'), coalesce(array_agg((b.x ->> 'store_group')::int order by a.x ->> 'id'), '{}')
      into v_mv_ids, v_mv_grps
      from jsonb_array_elements(v_gs.groups_after -> 'branches') a(x)
      join jsonb_array_elements(v_gs.groups_before -> 'branches') b(x) on a.x ->> 'id' = b.x ->> 'id'
     where (a.x ->> 'store_group')::int = any (v_ok_grps) and (a.x ->> 'store_group')::int is distinct from (b.x ->> 'store_group')::int;
    if cardinality(v_mv_ids) > 0 then
      update public.detachments d set store_group = u.grp from unnest(v_mv_ids, v_mv_grps) as u(id, grp) where d.id = u.id;
      v_merged := v_mv_ids;
      v_nums := v_mv_grps || v_ok_grps;
      for g in select distinct n from unnest(v_ok_grps) n order by n loop
        kind := 'group'; detachment_id := null; detail := format('re-merged: group %s', g.n); return next;
      end loop;

      -- Names and relievers of the touched numbers. The numbers just moved, so an edit made since the apply must follow its GROUP, not the number.
      -- Everything is decided first (reading the current rows), then written in one go.
      -- stay: numbers still held by a store that did not move; the number is still theirs
      select coalesce(array_agg(distinct (a.x ->> 'store_group')::int), '{}') into v_stay
        from jsonb_array_elements(v_gs.groups_after -> 'branches') a(x) where not ((a.x ->> 'id')::uuid = any (v_mv_ids));
      -- where each moved group goes back WHOLE: the one recorded group its stores return to, if that group holds exactly them (else null)
      for g in select distinct n from unnest(v_ok_grps) n order by n loop
        select coalesce(array_agg((a.x ->> 'id')::uuid order by a.x ->> 'id'), '{}') into v_after_mem
          from jsonb_array_elements(v_gs.groups_after -> 'branches') a(x) where (a.x ->> 'store_group')::int = g.n;
        select coalesce(array_agg(distinct (b.x ->> 'store_group')::int), '{}') into v_dests
          from jsonb_array_elements(v_gs.groups_after -> 'branches') a(x)
          join jsonb_array_elements(v_gs.groups_before -> 'branches') b(x) on a.x ->> 'id' = b.x ->> 'id'
         where (a.x ->> 'store_group')::int = g.n;
        v_to := null;
        if cardinality(v_dests) = 1 and not (v_dests[1] = any (v_stay)) then
          select coalesce(array_agg((b.x ->> 'id')::uuid order by b.x ->> 'id'), '{}') into v_bef_mem
            from jsonb_array_elements(v_gs.groups_before -> 'branches') b(x) where (b.x ->> 'store_group')::int = v_dests[1];
          if v_bef_mem = v_after_mem then v_to := v_dests[1]; end if;
        end if;
        v_dn := v_dn || g.n;
        v_db := v_db || v_to;
      end loop;

      -- (A) names: an edit (current name differs from groups_after) is kept in place, carried with its group, or reported as not carried
      for g in select distinct n from unnest(v_nums) n order by n loop
        select n2.name, n2.updated_by, n2.updated_at into v_cnm, v_cby, v_cat
          from public.store_group_names n2 where n2.client_id = v_gs.client_id and n2.store_group = g.n;
        v_ed := v_cnm is distinct from (select x ->> 'name' from jsonb_array_elements(v_gs.groups_after -> 'names') x where (x ->> 'store_group')::int = g.n);
        if not v_ed then continue; end if;
        v_to := v_db[array_position(v_dn, g.n)];
        if g.n = any (v_stay) then
          v_nm_done := v_nm_done || g.n;
          if v_cnm is not null then v_nm_fin := v_nm_fin || jsonb_build_object('n', g.n, 'name', v_cnm, 'by', v_cby, 'at', v_cat); end if;
          kind := 'group'; detachment_id := null; detail := format('name_kept: the name of group %s was edited since the apply; the current name is kept, check it', g.n); return next;
        elsif v_to is not null and not (v_to = any (v_nm_done)) then
          v_nm_done := v_nm_done || v_to;
          if v_cnm is not null then v_nm_fin := v_nm_fin || jsonb_build_object('n', v_to, 'name', v_cnm, 'by', v_cby, 'at', v_cat); end if;
          kind := 'group'; detachment_id := null; detail := format('name_carried: the name of group %s was edited since the apply; its stores are back on group %s, so the edit moved there, check it', g.n, v_to); return next;
        else
          kind := 'group'; detachment_id := null; detail := format('name_not_carried: the name of group %s was edited since the apply, but its stores did not all return to one group of their own; the recorded names were written back, re-apply the edit by hand', g.n); return next;
        end if;
      end loop;
      -- every other touched number gets its recorded name back
      for g in select distinct n from unnest(v_nums) n order by n loop
        if g.n = any (v_nm_done) then continue; end if;
        select v_nm_fin || coalesce(jsonb_agg(jsonb_build_object('n', g.n, 'name', x ->> 'name', 'by', x ->> 'updated_by', 'at', x ->> 'updated_at')), '[]'::jsonb) into v_nm_fin
          from jsonb_array_elements(v_gs.groups_before -> 'names') x where (x ->> 'store_group')::int = g.n;
      end loop;

      -- (B) relievers: a pointer chosen since the apply goes to its store's number (where it now is) and wins over the recorded one there.
      -- One fixed precedence, whatever the number order: pass 1 settles every CHOSEN pointer (two on one number: the one from the lowest group
      -- number is kept, the other is reported as not carried), pass 2 the REMOVALS (a removal never beats a chosen pointer on its number).
      for v_pass in 1..2 loop
      for g in select distinct n from unnest(v_nums) n order by n loop
        select r2.detachment_id, r2.updated_by, r2.updated_at into v_cdet, v_cby, v_cat
          from public.store_group_relievers r2 where r2.client_id = v_gs.client_id and r2.store_group = g.n;
        if (v_cdet is not null) <> (v_pass = 1) then continue; end if;
        v_ed := v_cdet is distinct from (select (x ->> 'detachment_id')::uuid from jsonb_array_elements(v_gs.groups_after -> 'relievers') x where (x ->> 'store_group')::int = g.n);
        if not v_ed then continue; end if;
        v_to := v_db[array_position(v_dn, g.n)];
        if v_cdet is not null then
          select d.store_group into v_n from public.detachments d where d.id = v_cdet;
          if v_n is not null and v_n = any (v_nums) and not (v_n = any (v_rl_done)) then
            v_rl_done := v_rl_done || v_n;
            v_rl_fin := v_rl_fin || jsonb_build_object('n', v_n, 'det', v_cdet, 'by', v_cby, 'at', v_cat);
            select (x ->> 'detachment_id')::uuid into v_old_det from jsonb_array_elements(v_gs.groups_before -> 'relievers') x
             where (x ->> 'store_group')::int = v_n and (x ->> 'detachment_id')::uuid is distinct from v_cdet
               and exists (select 1 from public.detachments d where d.id = (x ->> 'detachment_id')::uuid and d.store_group = v_n);
            kind := 'group'; detachment_id := null;
            detail := format('reliever_kept: the reliever chosen since the apply is kept on group %s (where its store is now)%s; check it', v_n,
                             case when v_old_det is not null then ', replacing the recorded reliever of that group' else '' end);
            return next;
          elsif v_n is not null and v_n = any (v_nums) then
            -- the number already keeps a pointer chosen on another group (a lower group number)
            select (e ->> 'det')::uuid into v_kept_det from jsonb_array_elements(v_rl_fin) e where (e ->> 'n')::int = v_n;
            select d.name into v_kept_nm from public.detachments d where d.id = v_kept_det;
            kind := 'group'; detachment_id := null;
            detail := format('reliever_not_carried: the reliever chosen since the apply on group %s is not carried: its store is on group %s, which already keeps the reliever chosen on another group (store %s, the lowest group number wins); set it by hand if wanted', g.n, v_n, coalesce(v_kept_nm, v_kept_det::text));
            return next;
          else
            kind := 'group'; detachment_id := null; detail := format('reliever_not_carried: the reliever chosen since the apply on group %s is not carried: its store is not on a restored group number; check group %s', g.n, g.n); return next;
          end if;
        elsif g.n = any (v_stay) and g.n = any (v_rl_done) then
          select (e ->> 'det')::uuid into v_kept_det from jsonb_array_elements(v_rl_fin) e where (e ->> 'n')::int = g.n;
          select d.name into v_kept_nm from public.detachments d where d.id = v_kept_det;
          kind := 'group'; detachment_id := null; detail := format('reliever_not_carried: the reliever of group %s was removed since the apply, but a reliever chosen since the apply (store %s) is kept there; the removal is not carried, check it', g.n, coalesce(v_kept_nm, v_kept_det::text)); return next;
        elsif g.n = any (v_stay) then
          v_rl_done := v_rl_done || g.n;
          kind := 'group'; detachment_id := null; detail := format('reliever_kept: the reliever of group %s was removed since the apply; it stays removed, check it', g.n); return next;
        elsif v_to is not null and v_to = any (v_rl_done) then
          select (e ->> 'det')::uuid into v_kept_det from jsonb_array_elements(v_rl_fin) e where (e ->> 'n')::int = v_to;
          select d.name into v_kept_nm from public.detachments d where d.id = v_kept_det;
          kind := 'group'; detachment_id := null; detail := format('reliever_not_carried: the reliever of group %s was removed since the apply, but its stores are back on group %s, which keeps a reliever chosen since the apply (store %s); the removal is not carried, check it', g.n, v_to, coalesce(v_kept_nm, v_kept_det::text)); return next;
        elsif v_to is not null then
          v_rl_done := v_rl_done || v_to;
          kind := 'group'; detachment_id := null; detail := format('reliever_kept: the reliever of group %s was removed since the apply; its stores are back on group %s, where it stays removed, check it', g.n, v_to); return next;
        else
          kind := 'group'; detachment_id := null; detail := format('reliever_not_carried: the reliever of group %s was removed since the apply, but its stores did not all return to one group of their own; the recorded one was written back, check it', g.n); return next;
        end if;
      end loop;
      end loop;
      -- every other touched number gets its recorded reliever back, if that store is on that number now
      for g in select distinct n from unnest(v_nums) n order by n loop
        if g.n = any (v_rl_done) then continue; end if;
        select v_rl_fin || coalesce(jsonb_agg(jsonb_build_object('n', g.n, 'det', x ->> 'detachment_id', 'by', x ->> 'updated_by', 'at', x ->> 'updated_at')), '[]'::jsonb) into v_rl_fin
          from jsonb_array_elements(v_gs.groups_before -> 'relievers') x
         where (x ->> 'store_group')::int = g.n
           and exists (select 1 from public.detachments d where d.id = (x ->> 'detachment_id')::uuid and d.store_group = g.n);
      end loop;

      delete from public.store_group_names n where n.client_id = v_gs.client_id and n.store_group = any (v_nums);
      insert into public.store_group_names (client_id, store_group, name, updated_by, updated_at)
      select v_gs.client_id, (x ->> 'n')::int, x ->> 'name', (x ->> 'by')::uuid, (x ->> 'at')::timestamptz from jsonb_array_elements(v_nm_fin) x;
      delete from public.store_group_relievers rl where rl.client_id = v_gs.client_id and rl.store_group = any (v_nums);
      insert into public.store_group_relievers (client_id, store_group, detachment_id, updated_by, updated_at)
      select v_gs.client_id, (x ->> 'n')::int, (x ->> 'det')::uuid, (x ->> 'by')::uuid, (x ->> 'at')::timestamptz from jsonb_array_elements(v_rl_fin) x;
    end if;
  end if;

  if p_groups and cardinality(v_empty) > 0 then
    kind := 'group'; detachment_id := null; detail := 'group_manual: stores were restored EMPTY, so no group was re-merged (the renumber settles the numbers); repair groups by hand'; return next;
  end if;
  if cardinality(v_restored) > 0 then
    perform public.renumber_store_groups(v_client, 'rpc:territory_restore');
  end if;

  -- ---- final check: raise (and roll everything back) unless the end state is exactly the record ----
  for r in select a.detachment_id as det_id, a.before_rows from public.sa_territory_apply_records a
            where a.proposal_id = p_proposal and a.detachment_id = any (v_restored)
  loop
    select coalesce(string_agg(ds.id::text || ':' || ds.employee_id::text || ':' || coalesce(ds.shift, '') || ':' || coalesce(ds.promotion_order_label, ''), ',' order by ds.id), '') into v_cur
      from public.detachment_supervisors ds where ds.detachment_id = r.det_id and ds.position = 'Security Assistant';
    select coalesce(string_agg((x ->> 'id') || ':' || (x ->> 'employee_id') || ':' || coalesce(x ->> 'shift', '') || ':' || coalesce(x ->> 'promotion_order_label', ''), ',' order by x ->> 'id'), '') into v_want
      from jsonb_array_elements(r.before_rows) x;
    if v_cur <> v_want and v_want <> '' and not (r.det_id = any (coalesce(p_empty, '{}'))) then
      raise exception 'restore: verification failed for store % (current % <> before %)', r.det_id, v_cur, v_want;
    end if;
  end loop;
  if cardinality(v_merged) > 0 then
    select string_agg(d.id::text, ',') into v_bad
      from public.detachments d, jsonb_array_elements(v_gs.groups_before -> 'branches') b
     where d.id = (b ->> 'id')::uuid and d.id = any (v_merged) and d.store_group is distinct from (b ->> 'store_group')::int;
    if v_bad is not null then
      kind := 'group'; detachment_id := null;
      detail := 'group_manual: re-merged stores not back on their recorded group number after the final renumber (a later SA change settled it differently): ' || v_bad;
      return next;
    end if;
  end if;
end
$fn$;

select * from pg_temp.sa_territory_restore(:'proposal'::uuid, string_to_array(nullif(:'empty_ids', ''), ',')::uuid[], :'groups' = 'on') order by kind, detachment_id;

select (:'mode' = 'run') as do_commit \gset
\if :do_commit
  \echo 'mode=run: COMMIT'
  commit;
\else
  \echo 'mode=dry: ROLLBACK (nothing changed). Re-run with -v mode=run to apply.'
  rollback;
\endif
