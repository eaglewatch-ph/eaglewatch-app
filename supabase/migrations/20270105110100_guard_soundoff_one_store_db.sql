-- supabase/migrations/20270105110100_guard_soundoff_one_store_db.sql
-- EW #2573 (+ #1543, #2497): ONE STORE PER DAY, judged in the database under the guard lock, for EVERY save of a guard sound-off
-- (new filing, edit, Restore, retag). Plan: ~/claude-notes/plans/2026-11-27-ew-2573-one-store-db-plan.md (Rev 3).
--
-- THE RULE (round 7 of #2441, moved from the RPCs into triggers). A clash PAIR = two live rows of one guard, both with a store, at DIFFERENT stores, with the same
-- work date (soundoff_work_date: Start / day-off = own PHT date; End = PHT date of the open Start it closes, else its own date). Key = "id@store|id@store|date" (the
-- app's key). A save is refused (SQLSTATE EWS01, message one_store_clash, detail = the date) when the guard's pairs AFTER the statement hold a key not in the pairs
-- BEFORE it, so a clash that already existed (legacy) never freezes its rows. BEFORE is statement-local: the guard's live rows now, with this statement's rows put
-- back to their old versions and rows going live -> trashed removed; no xmin / transaction history, so multi-statement transactions and savepoints compose.
--
--   1. guard_soundoff_one_store_pairs(jsonb)            one pairs function over a row set; anchors inside the set it is given.
--   2. guard_soundoffs_one_store_check()                DEFINER trigger function, statement level, transition tables (a guard's own insert cannot see SA-filed rows under RLS).
--      guard_soundoffs_one_store_ins_trg (AFTER INSERT) and guard_soundoffs_one_store_upd_trg (AFTER UPDATE): counted UPDATE = a row that stays / goes live and changed guard_id,
--      type, detachment_id or submitted_at, or was restored. A soft delete, shift / hours / photo edits never count (no lock, no check). Counted guards are locked ascending
--      with the key the locked RPCs use. A counted save refuses a non-READ COMMITTED transaction (P0001 one_store_isolation, as 20261230100000 does).
--   3. a0_guard_soundoff_lock_trg                       BEFORE INSERT row trigger: the guard lock BEFORE the write for every role (service role included). BEFORE INSERT order is
--      a0_guard_soundoff_lock_trg, a_storage_ref_not_retired, b_soundoff_retention_marker, guard_soundoffs_derive_filed_on_behalf_trg, guard_soundoffs_period_backstop_trg
--      (the backstop's own lock then re-enters).
--      guard_soundoffs_one_store_bef_trg                   BEFORE INSERT OR UPDATE statement trigger: clears the mixed-statement flag below at the start of every command.
--      guard_soundoffs_one_store_mark_trg                  AFTER UPDATE statement trigger: the merge mark (see 4).
--   4. merge_detachment(src, dst) restated (F3/F4): takes the guard locks of every guard with a sound-off or DTR row at src first (ascending), updates only that set, sets the
--      transaction-local relabel flag ew.one_store_relabel = 'src>dst' (the UPDATE trigger maps src -> dst in the BEFORE set, so a merge never makes a legacy pair new), and
--      locks the src detachments row FOR UPDATE once the guard locks are held (a filer's foreign-key check takes a conflicting KEY SHARE on it, so no filing can slip in between
--      the "rows remain" check and the DELETE and be stripped by ON DELETE SET NULL), and refuses ("New filings arrived at this store during the merge - run it again.") when
--      rows remain at src, before src is deleted. Pre-apply md5 of the live body checked below.
--      The relabel flag is honoured ONLY for an UPDATE statement that runs under the OWNER of merge_detachment and asked for it. merge_detachment is now SECURITY DEFINER
--      (service_role-only EXECUTE, as before; it already needed no RLS), so its own UPDATE runs as that owner, while every other writer (the service role included) runs as itself.
--      The mark ew.one_store_merge is decided by guard_soundoffs_one_store_mark_trg, an AFTER UPDATE statement trigger that sorts immediately before the check trigger (nothing a writer
--      controls can run between the two) and sets it from THAT statement's own role and the relabel setting; the check reads and clears it first thing, so a nested statement (an
--      owner-run function called from a writer's WHERE) cannot leave a mark for the outer one, and a value a writer put there from a row expression is overwritten. The check also
--      drops the mapping unless the statement only moved rows src -> dst (the shape of a merge). Statement text and settings a writer chooses cannot satisfy it; a writer that is
--      itself the owner (postgres) is trusted anyway. Residual, stated: an owner-run function that moves rows src -> dst while the relabel setting is pre-set would be exempt;
--      no such function exists besides merge_detachment. The five functions this file adds are pinned to search_path = pg_catalog, pg_temp (pg_temp LAST): an empty
--      search_path still searches the session's temp schema FIRST for relation and TYPE names, so a writer's temp table or domain (pg_temp.date, pg_temp.pg_roles ...) could otherwise
--      replace what the functions read or cast to; with pg_catalog first, real catalog names win and a temp object only matters for a name pg_catalog lacks. The mark function also
--      reads its catalogs schema-qualified. TRIGGER on guard_soundoffs is revoked from service_role (it held it by default) so no writer can add a trigger that sorts between the mark and the check.
--
-- ONE COMMAND THAT BOTH INSERTS AND UPDATES (upsert, MERGE, a writable CTE) is refused when both halves count: the BEFORE STATEMENT trigger clears ew.one_store_flag at the start
-- of the command, each AFTER statement trigger that has counted rows adds its letter ('i' / 'u') and raises P0001 one_store_mixed_statement if the other letter is already there,
-- whichever of the two fires first (all-insert and all-conflict upserts pass). An UPDATE that changes a row's id (no old row to compare) is refused outright
-- (P0001 one_store_id_change).
--
-- BOUNDARIES (stated, not modelled):
--   * Deletes (soft and hard) are never judged: deleting the wrong row is how a clash is fixed, and a delete can re-anchor an End onto another store's date.
--   * A multi-guard batch INSERT, or an upsert whose conflict row belongs to another guard, takes the guard locks in row order: it can deadlock (40P01) against the duplicates
--     RPC or a locked edit, never miss a clash. App writers insert one row per statement.
--   * merge_detachment: a filing that arrives at src from a guard outside the locked set stays at src and the merge refuses; nothing is half-moved.
--
-- ROLLBACK (database first, then the app; verify the trigger list and grants read-only after each step):
--   drop trigger if exists guard_soundoffs_one_store_ins_trg on public.guard_soundoffs;
--   drop trigger if exists guard_soundoffs_one_store_upd_trg on public.guard_soundoffs;
--   drop trigger if exists a0_guard_soundoff_lock_trg on public.guard_soundoffs;
--   drop trigger if exists guard_soundoffs_one_store_bef_trg on public.guard_soundoffs;
--   drop trigger if exists guard_soundoffs_one_store_mark_trg on public.guard_soundoffs;
--   drop function if exists public.guard_soundoffs_one_store_mark();
--   drop function if exists public.guard_soundoffs_one_store_check();
--   drop function if exists public.guard_soundoffs_lock_guard();
--   drop function if exists public.guard_soundoffs_one_store_clear();
--   drop function if exists public.guard_soundoff_one_store_pairs(jsonb);
--   -- then restore the previous merge_detachment body: re-run it from 20260717160000_retire_mounting_and_overlay.sql section 1b (md5 304447df53073a856c9802d6d33b266d).
--
-- Pre-apply check (TO BE CONFIRMED READ-ONLY ON PROD BEFORE APPLY; the repo-replay value is below, the live value was not read here): md5(prosrc) of public.merge_detachment(uuid,uuid) on the target database must be 304447df53073a856c9802d6d33b266d (the body 20260717160000 produces; the DO
-- block below refuses anything else). Read-only count of existing legacy pairs on prod goes in the PR (they stay allowed).

-- 0a. service_role holds TRIGGER on this table by Supabase's default grants (checked: relacl arwdDxtm). A writer that could CREATE TRIGGER could name one between the merge mark
--     trigger and the check trigger and overwrite the mark, so the privilege goes (no app or script creates triggers as service_role; migrations run as the owner).
revoke trigger on table public.guard_soundoffs from service_role;

-- 0. Guard: restate merge_detachment only over the body this file was written against.
do $pre$
declare v_md5 text; v_n int;
begin
  select count(*), max(md5(p.prosrc)) into v_n, v_md5 from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname = 'merge_detachment';
  if v_n <> 1 or v_md5 <> '304447df53073a856c9802d6d33b266d' then
    raise exception 'one_store_db: merge_detachment is missing, overloaded or not the body this migration was written against (md5 %): nothing changed', v_md5;
  end if;
end
$pre$;

-- 1. The pairs of a row set [{id, type, submitted_at, detachment_id}] (the guard's LIVE rows, every type). An End anchors to the latest Start strictly before it unless a
--    live End lies strictly between them (any End between closes that Start and every earlier one); otherwise it keeps its own date. service_role only (reads nothing).
create or replace function public.guard_soundoff_one_store_pairs(p_rows jsonb)
returns setof text
language sql
stable
security invoker
set search_path = pg_catalog, pg_temp
as $$
  with r as (
    select x.id, x.type, x.submitted_at, x.detachment_id
      from jsonb_to_recordset(coalesce(p_rows, '[]'::jsonb)) as x(id uuid, type text, submitted_at timestamptz, detachment_id uuid)
  ), w as (
    select r.*,
           max(r.submitted_at) filter (where r.type = 'start') over t as last_start,
           max(r.submitted_at) filter (where r.type = 'end') over t as last_end
      from r
    window t as (order by r.submitted_at range between unbounded preceding and interval '1 microsecond' preceding)
  ), d as (
    select w.id, w.detachment_id,
           ((case when w.type = 'end' and w.last_start is not null and (w.last_end is null or w.last_end <= w.last_start)
                  then w.last_start else w.submitted_at end) at time zone 'Asia/Manila')::date as wd
      from w where w.detachment_id is not null
  )
  select a.id::text || '@' || a.detachment_id::text || '|' || b.id::text || '@' || b.detachment_id::text || '|' || a.wd::text
    from d a join d b on b.wd = a.wd and b.detachment_id <> a.detachment_id and a.id < b.id
$$;
revoke all on function public.guard_soundoff_one_store_pairs(jsonb) from public, anon, authenticated;
grant execute on function public.guard_soundoff_one_store_pairs(jsonb) to service_role;

-- 2. BEFORE INSERT row trigger: the guard lock first (every role).
create or replace function public.guard_soundoffs_lock_guard()
returns trigger
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || new.guard_id::text, 0));
  return new;
end
$$;
revoke all on function public.guard_soundoffs_lock_guard() from public, anon, authenticated;

-- 2b. BEFORE STATEMENT (ahead of every AFTER statement trigger of the same command): a new command starts with an empty mixed-statement flag.
create or replace function public.guard_soundoffs_one_store_clear()
returns trigger
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  perform set_config('ew.one_store_flag', '', true);
  return null;
end
$$;
revoke all on function public.guard_soundoffs_one_store_clear() from public, anon, authenticated;

-- 2c. AFTER UPDATE statement, named to sort immediately before guard_soundoffs_one_store_upd_trg: the merge mark, decided from THIS statement's own role (it runs as the role that
--     executes the statement) and the relabel setting; always overwrites, so nothing a row expression wrote survives.
create or replace function public.guard_soundoffs_one_store_mark()
returns trigger
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  perform set_config('ew.one_store_merge', case
    when current_user = (select o.rolname from pg_catalog.pg_proc p join pg_catalog.pg_roles o on o.oid = p.proowner where p.oid = to_regprocedure('public.merge_detachment(uuid,uuid)'))
    then coalesce(current_setting('ew.one_store_relabel', true), '') else '' end, true);
  return null;
end
$$;
revoke all on function public.guard_soundoffs_one_store_mark() from public, anon, authenticated;

-- 3. The statement trigger function (INSERT and UPDATE share it; TG_OP picks the transition tables).
create or replace function public.guard_soundoffs_one_store_check()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_guards  uuid[];
  v_g       uuid;
  v_after   jsonb;
  v_before  jsonb;
  v_keys    text[];
  v_relabel text;
  v_src     uuid;
  v_dst     uuid;
  v_mine    text := case when tg_op = 'INSERT' then 'i' else 'u' end;
  v_other   text := case when tg_op = 'INSERT' then 'u' else 'i' end;
  v_new     text;
begin
  if tg_op = 'INSERT' then
    -- inserted LIVE rows count (a storeless day-off can re-anchor nothing and is skipped)
    select coalesce(array_agg(distinct n.guard_id order by n.guard_id), '{}') into v_guards
      from new_rows n where n.deleted_at is null and (n.detachment_id is not null or n.type in ('start', 'end'));
  else
    -- take the merge mark and clear it at once: it belongs to THIS statement only
    v_relabel := nullif(current_setting('ew.one_store_merge', true), '');
    perform set_config('ew.one_store_merge', '', true);
    -- an id change leaves no old row to compare with: refused before anything else (the counted-row joins below are on id)
    if exists (select 1 from new_rows n where not exists (select 1 from old_rows o where o.id = n.id)) then
      raise exception 'one_store_id_change';
    end if;
    -- rows going live -> trashed (or trashed before and after) are out BEFORE deciding whether the statement counts
    select coalesce(array_agg(distinct q.g order by q.g), '{}') into v_guards from (
      select n.guard_id as g from new_rows n join old_rows o on o.id = n.id
       where n.deleted_at is null and (o.guard_id is distinct from n.guard_id or o.type is distinct from n.type
              or o.detachment_id is distinct from n.detachment_id or o.submitted_at is distinct from n.submitted_at or o.deleted_at is not null)
      union
      select o.guard_id from new_rows n join old_rows o on o.id = n.id
       where n.deleted_at is null and (o.guard_id is distinct from n.guard_id or o.type is distinct from n.type
              or o.detachment_id is distinct from n.detachment_id or o.submitted_at is distinct from n.submitted_at or o.deleted_at is not null)
    ) q;
  end if;
  if cardinality(v_guards) = 0 then
    return null;
  end if;
  -- one command that both inserts and updates counted rows: whichever statement trigger fires second sees the other letter
  if position(v_other in coalesce(current_setting('ew.one_store_flag', true), '')) > 0 then
    raise exception 'one_store_mixed_statement';
  end if;
  perform set_config('ew.one_store_flag', coalesce(current_setting('ew.one_store_flag', true), '') || v_mine, true);
  -- the merge relabel: the mark taken above, and only when the statement did nothing but move rows src -> dst
  if tg_op = 'UPDATE' and v_relabel is not null then
    v_src := split_part(v_relabel, '>', 1)::uuid;
    v_dst := split_part(v_relabel, '>', 2)::uuid;
    if exists (select 1 from new_rows n join old_rows o on o.id = n.id
                where o.guard_id is distinct from n.guard_id or o.type is distinct from n.type or o.submitted_at is distinct from n.submitted_at
                   or o.deleted_at is distinct from n.deleted_at
                   or o.detachment_id is distinct from v_src or n.detachment_id is distinct from v_dst) then
      v_src := null;
      v_dst := null;
    end if;
  end if;
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'one_store_isolation';
  end if;
  -- the guard locks, ascending; a counted writer already holds them (re-entrant): this is the safety net for one that does not
  foreach v_g in array v_guards loop
    perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_g::text, 0));
  end loop;
  foreach v_g in array v_guards loop
    select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'type', s.type, 'submitted_at', s.submitted_at, 'detachment_id', s.detachment_id)), '[]'::jsonb)
      into v_after from public.guard_soundoffs s where s.guard_id = v_g and s.deleted_at is null;
    v_keys := array(select public.guard_soundoff_one_store_pairs(v_after));
    continue when cardinality(v_keys) = 0;  -- no pair after: nothing can be new
    if tg_op = 'INSERT' then
      select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'type', s.type, 'submitted_at', s.submitted_at, 'detachment_id', s.detachment_id)), '[]'::jsonb)
        into v_before from public.guard_soundoffs s
       where s.guard_id = v_g and s.deleted_at is null and s.id not in (select n.id from new_rows n);
    else
      select coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'type', b.type, 'submitted_at', b.submitted_at,
                                                   'detachment_id', case when b.detachment_id = v_src then v_dst else b.detachment_id end)), '[]'::jsonb)
        into v_before from (
          select s.id, s.type, s.submitted_at, s.detachment_id from public.guard_soundoffs s
           where s.guard_id = v_g and s.deleted_at is null and s.id not in (select n.id from new_rows n)
          union all
          select o.id, o.type, o.submitted_at, o.detachment_id from old_rows o join new_rows n on n.id = o.id
           where o.guard_id = v_g and o.deleted_at is null and n.deleted_at is null
        ) b;
    end if;
    select k into v_new from unnest(v_keys) k
     where k <> all (array(select public.guard_soundoff_one_store_pairs(v_before))) limit 1;
    if v_new is not null then
      raise exception 'one_store_clash' using errcode = 'EWS01', detail = regexp_replace(v_new, '^.*\|', '');
    end if;
  end loop;
  return null;
end
$$;
revoke all on function public.guard_soundoffs_one_store_check() from public, anon, authenticated;

drop trigger if exists a0_guard_soundoff_lock_trg on public.guard_soundoffs;
create trigger a0_guard_soundoff_lock_trg before insert on public.guard_soundoffs
  for each row execute function public.guard_soundoffs_lock_guard();
drop trigger if exists guard_soundoffs_one_store_bef_trg on public.guard_soundoffs;
create trigger guard_soundoffs_one_store_bef_trg before insert or update on public.guard_soundoffs
  for each statement execute function public.guard_soundoffs_one_store_clear();
drop trigger if exists guard_soundoffs_one_store_mark_trg on public.guard_soundoffs;
create trigger guard_soundoffs_one_store_mark_trg after update on public.guard_soundoffs
  for each statement execute function public.guard_soundoffs_one_store_mark();
drop trigger if exists guard_soundoffs_one_store_ins_trg on public.guard_soundoffs;
create trigger guard_soundoffs_one_store_ins_trg after insert on public.guard_soundoffs
  referencing new table as new_rows for each statement execute function public.guard_soundoffs_one_store_check();
drop trigger if exists guard_soundoffs_one_store_upd_trg on public.guard_soundoffs;
create trigger guard_soundoffs_one_store_upd_trg after update on public.guard_soundoffs
  referencing old table as old_rows new table as new_rows for each statement execute function public.guard_soundoffs_one_store_check();

-- 4. merge_detachment: the body of 20260717160000 section 1b with the guard locks first, the relabel flag, a restricted sound-off / DTR move and the "rows remain" refusal.
--    Signature, search_path (public, extensions, pg_temp) and the service_role-only grant are unchanged; it is now SECURITY DEFINER (see the relabel note in the header).
create or replace function public.merge_detachment(src uuid, dst uuid)
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'extensions', 'pg_temp'
as $function$
declare
  v_guards uuid[] := '{}';
  v_g      uuid;
begin
  if src = dst then raise exception 'src and dst are equal'; end if;

  -- #2573: the guard locks first (ascending, the key every locked writer takes), then the moves below are restricted to that locked set
  for v_g in
    select x.g from (select guard_id as g from guard_soundoffs where detachment_id = src
                     union select guard_id from dtr_entries where detachment_id = src) x order by x.g
  loop
    perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_g::text, 0));
    v_guards := v_guards || v_g;
  end loop;
  -- #2573 R1-B1: hold the src row too, from here to the DELETE (after the guard locks: a filer holding a guard lock then waits on this row, never the reverse)
  PERFORM 1 FROM detachments WHERE id = src FOR UPDATE;

  UPDATE augmentation_reports    SET detachment_id = dst WHERE detachment_id = src;
  -- branch_guard_slots has UNIQUE(detachment_id, slot_number): drop conflicts first
  DELETE FROM branch_guard_slots WHERE detachment_id = src
    AND slot_number IN (SELECT slot_number FROM branch_guard_slots WHERE detachment_id = dst);
  UPDATE branch_guard_slots      SET detachment_id = dst WHERE detachment_id = src;
  -- detachment_supervisors has UNIQUE(detachment_id, employee_id): drop conflicts first
  DELETE FROM detachment_supervisors WHERE detachment_id = src
    AND employee_id IN (SELECT employee_id FROM detachment_supervisors WHERE detachment_id = dst);
  UPDATE detachment_supervisors  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dtr_entries             SET detachment_id = dst WHERE detachment_id = src AND guard_id = ANY (v_guards);
  UPDATE duty_extensions         SET detachment_id = dst WHERE detachment_id = src;
  UPDATE employees               SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_movement_reports  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_slot_history      SET detachment_id = dst WHERE detachment_id = src;
  -- the relabel flag: the one-store trigger maps src -> dst in its BEFORE set, so this move never makes a legacy pair "new"
  PERFORM set_config('ew.one_store_relabel', src::text || '>' || dst::text, true);
  UPDATE guard_soundoffs         SET detachment_id = dst WHERE detachment_id = src AND guard_id = ANY (v_guards);
  PERFORM set_config('ew.one_store_relabel', '', true);
  IF EXISTS (SELECT 1 FROM guard_soundoffs WHERE detachment_id = src) OR EXISTS (SELECT 1 FROM dtr_entries WHERE detachment_id = src) THEN
    RAISE EXCEPTION 'New filings arrived at this store during the merge — run it again.';
  END IF;
  UPDATE idof_entries            SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_inspections_det      SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_other_activities     SET detachment_id = dst WHERE detachment_id = src;
  UPDATE stores                  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE temp_out_guards         SET detachment_id = dst WHERE detachment_id = src;
  UPDATE undertime_reports       SET detachment_id = dst WHERE detachment_id = src;
  UPDATE unmanned_post_reviews   SET detachment_id = dst WHERE detachment_id = src;

  DELETE FROM detachments WHERE id = src;
END $function$;
-- SECURITY DEFINER: closed to every session role, open to service_role only (the same ACL 20261014100000 left it with)
revoke execute on function public.merge_detachment(uuid, uuid) from public, anon, authenticated;
grant execute on function public.merge_detachment(uuid, uuid) to service_role;

-- 5. Postconditions: the catalog proves what this migration promises.
do $post$
declare
  v_problems text[] := '{}';
  v_t        text;
begin
  foreach v_t in array array['a0_guard_soundoff_lock_trg', 'guard_soundoffs_one_store_bef_trg', 'guard_soundoffs_one_store_mark_trg', 'guard_soundoffs_one_store_ins_trg', 'guard_soundoffs_one_store_upd_trg'] loop
    if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_soundoffs'::regclass and t.tgname = v_t and t.tgenabled = 'O' and not t.tgisinternal) then
      v_problems := v_problems || format('trigger %s is missing or disabled', v_t);
    end if;
  end loop;
  if not exists (select 1 from pg_proc p where p.oid = 'public.guard_soundoffs_one_store_check()'::regprocedure and p.prosecdef and p.proconfig @> array['search_path=pg_catalog, pg_temp']) then
    v_problems := array_append(v_problems, 'guard_soundoffs_one_store_check is not SECURITY DEFINER with search_path pg_catalog, pg_temp');
  end if;
  if exists (select 1 from pg_proc p where p.oid in ('public.guard_soundoff_one_store_pairs(jsonb)'::regprocedure, 'public.guard_soundoffs_lock_guard()'::regprocedure,
                                                     'public.guard_soundoffs_one_store_check()'::regprocedure, 'public.guard_soundoffs_one_store_clear()'::regprocedure, 'public.guard_soundoffs_one_store_mark()'::regprocedure) and (p.proconfig @> array['search_path=pg_catalog, pg_temp']) is not true) then
    v_problems := array_append(v_problems, 'a one-store function is not pinned to search_path pg_catalog, pg_temp');
  end if;
  if has_function_privilege('authenticated', 'public.guard_soundoffs_one_store_check()', 'EXECUTE') or has_function_privilege('anon', 'public.guard_soundoffs_one_store_check()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.guard_soundoff_one_store_pairs(jsonb)', 'EXECUTE') or has_function_privilege('anon', 'public.guard_soundoff_one_store_pairs(jsonb)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.merge_detachment(uuid,uuid)', 'EXECUTE') or has_function_privilege('anon', 'public.merge_detachment(uuid,uuid)', 'EXECUTE') then
    v_problems := array_append(v_problems, 'a function is executable by a session role');
  end if;
  if not has_function_privilege('service_role', 'public.merge_detachment(uuid,uuid)', 'EXECUTE') then
    v_problems := array_append(v_problems, 'merge_detachment lost its service_role grant');
  end if;
  if has_table_privilege('service_role', 'public.guard_soundoffs', 'TRIGGER') or has_table_privilege('authenticated', 'public.guard_soundoffs', 'TRIGGER')
     or has_table_privilege('anon', 'public.guard_soundoffs', 'TRIGGER') then
    v_problems := array_append(v_problems, 'a session role holds TRIGGER on guard_soundoffs');
  end if;
  if not (select p.prosecdef from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure) then
    v_problems := array_append(v_problems, 'merge_detachment is not SECURITY DEFINER');
  end if;
  if (select p.prosrc from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure) not like '%ew.one_store_relabel%' then
    v_problems := array_append(v_problems, 'merge_detachment is not the restated body');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'one_store_db postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
