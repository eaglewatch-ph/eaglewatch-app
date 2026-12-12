-- supabase/migrations/20270105110400_guard_soundoff_store_from_post.sql
-- EW item 8: a guard sound-off's store follows the POST it is filed at, and the DATABASE decides it at write time.
--
-- WHY. The app used to look the store up first and send it with the post. A store relinked to another post in between (an admin moving it while the guard's photo
-- uploads, or while an edit is in flight) left a row carrying post A with a store that now belongs to post B, and an older caller that changed the post without
-- sending a store left the old store behind. Owner decision 2026-11-28: the database sets the store; no caller sends one any more.
--
-- WHAT THIS ADDS. Two BEFORE INSERT OR UPDATE OF detachment_id ROW triggers on public.guard_soundoffs:
--   * guard_soundoffs_store_from_post_trg sets NEW.store_id to the ONE ACTIVE store whose stores.detachment_id is NEW.detachment_id; null when the row has no post, when no
--     store at the post is active, or when several are active (the post then names no single store). On UPDATE it acts only when detachment_id actually changed (IS DISTINCT
--     FROM): a shift / hours / photo edit leaves the stored store alone. It always applies: no role, setting or flag skips it, and whatever store_id a writer sends on INSERT,
--     or alongside a post change, is overwritten, EXCEPT for merge_detachment's own relabel (next bullet).
--   * guard_soundoffs_store_from_post_0_trg (sorts first) decides that one exception. merge_detachment (20270105110100) relabels src -> dst on the sound-offs while the
--     source's stores only move to dst later in the same function; re-stamping then would null or switch every moved row's store (and the DTR re-derive would follow it, closed
--     pay periods included). The base left store_id untouched on a merge, so it must stay untouched: the row trigger leaves store_id alone for exactly the mechanism the one-store
--     check of 20270105110100 honours: the setting ew.one_store_relabel = '<src>><dst>' counts ONLY when the UPDATE runs under the OWNER of merge_detachment (current_user), and
--     here also only when it names this row's own old > new post. The decision is taken by an INVOKER function (current_user = the role that ran the statement; a SECURITY DEFINER
--     one would always see its own owner), written into a transaction setting that is overwritten on EVERY insert / update, and read-and-cleared by the definer trigger below, so
--     nothing a session sets by hand can survive into it.
--
-- LOCKS. EVERY store linked to the post is read FOR SHARE (the locking query has no status filter) and the ACTIVE ones are counted among the rows it returns. An admin
-- transaction that deactivates store A and activates store B at the same post is therefore handled: the trigger waits for the row lock, and the row it gets back is the
-- CURRENT version (A inactive, B active), so the stamp is B, not null. A store relinked INTO the post concurrently is not in the first look's snapshot: an admin transaction that moves
-- A out of the post and B into it in ONE commit would leave the first look with A dropped after its lock wait (A no longer matches) and B never seen, so the count would be 0 and the
-- stamp null although the post had exactly one active store before and after (R3-B2). So the lock-and-count pass is REPEATED (at most 3 passes): after each pass a fresh statement
-- (READ COMMITTED takes a new snapshot per statement) looks for a store at the post that is not in the set already locked, and while it finds one the pass runs again over the
-- current rows; the stamp comes from the LAST pass. A store that keeps arriving through three passes is the documented residual: the row gets the result of the last pass. An admin
-- relinking a store OUT of the post (or deactivating it) waits for this transaction, so the stamp is never newer than the relink it raced.
--
-- SECURITY DEFINER (the stamp trigger), deliberately: FOR SHARE needs row-lock rights on public.stores (UPDATE privilege plus an UPDATE policy), which a guard's session does
-- not have (stores is read-only to authenticated under RLS). The function reads only stores.id / detachment_id / status and writes nothing; search_path is pinned (pg_catalog
-- first, pg_temp last). The mark trigger is INVOKER on purpose (above) and touches no table.
--
-- ORDER among the BEFORE row triggers on guard_soundoffs (alphabetical): a0_guard_soundoff_lock_trg (INSERT only), a_storage_ref_not_retired, b_soundoff_retention_marker,
-- guard_soundoffs_derive_filed_on_behalf_trg, guard_soundoffs_period_backstop_trg, guard_soundoffs_store_from_post_0_trg, then guard_soundoffs_store_from_post_trg, so the guard
-- lock is already held on INSERT. They do not interact with the one-store statement triggers of 20270105110100: those judge pairs by detachment_id (store_id is not a counted
-- column there, nothing in that file reads it). The existing AFTER UPDATE DTR re-derive trigger already fires on a store_id change.
--
-- ORDER OF APPLY: this file MUST be live BEFORE the app code that stops sending store_id is deployed (new code with no trigger saves every new sound-off, DTR cell and report
-- with store NULL for good); the file before the code is harmless the other way round (an old app's store is overwritten with the same answer). PLAN: apply 110300 + 110400 +
-- 110500 on the owner's go BEFORE the merge; the data repair (110600) after, so a repair that RAISES on an unrecognised state can never stop these files.
-- ROLLBACK: drop trigger guard_soundoffs_store_from_post_trg on public.guard_soundoffs; drop trigger guard_soundoffs_store_from_post_0_trg on public.guard_soundoffs;
-- drop function public.guard_soundoffs_store_from_post(); drop function public.guard_soundoffs_store_from_post_mark();

set local lock_timeout = '5s';

-- 1. The mark: INVOKER, always overwrites, so only a merge_detachment relabel of THIS row can set it.
create or replace function public.guard_soundoffs_store_from_post_mark()
returns trigger
language plpgsql
set search_path = pg_catalog, pg_temp
as $$
begin
  perform set_config('ew.store_post_keep', case
    when tg_op = 'UPDATE'
     and current_user = (select o.rolname from pg_catalog.pg_proc p join pg_catalog.pg_roles o on o.oid = p.proowner where p.oid = to_regprocedure('public.merge_detachment(uuid,uuid)'))
     and coalesce(current_setting('ew.one_store_relabel', true), '') = old.detachment_id::text || '>' || new.detachment_id::text
    then '1' else '' end, true);
  return new;
end
$$;
revoke all on function public.guard_soundoffs_store_from_post_mark() from public, anon, authenticated;

drop trigger if exists guard_soundoffs_store_from_post_0_trg on public.guard_soundoffs;
create trigger guard_soundoffs_store_from_post_0_trg before insert or update of detachment_id on public.guard_soundoffs
  for each row execute function public.guard_soundoffs_store_from_post_mark();

-- 2. The stamp.
create or replace function public.guard_soundoffs_store_from_post()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_store uuid;
  v_n     integer := 0;
  v_row   record;
  v_locked uuid[] := '{}';
  v_try   integer := 0;
  v_keep  text := coalesce(current_setting('ew.store_post_keep', true), '');
begin
  perform set_config('ew.store_post_keep', '', true);
  if tg_op = 'UPDATE' and new.detachment_id is not distinct from old.detachment_id then
    return new;
  end if;
  -- merge_detachment's own relabel (see the header): each moved sound-off keeps the store it has
  if v_keep = '1' then
    return new;
  end if;
  if new.detachment_id is null then
    new.store_id := null;
    return new;
  end if;
  -- every store at the post is locked (no status filter in the lock's predicate): the rows returned after a lock wait are the CURRENT versions, so the active ones are counted here.
  -- The pass repeats (max 3) until a fresh look finds no store at the post outside the set already locked: a store moved INTO the post while a lock wait was in progress is then
  -- locked and counted too (R3-B2); the count is that of the last pass.
  loop
    v_try := v_try + 1;
    v_n := 0;
    v_store := null;
    for v_row in
      select s.id, s.status from public.stores s
       where s.detachment_id = new.detachment_id
       order by s.id
         for share
    loop
      v_locked := v_locked || v_row.id;
      if v_row.status = 'active' then
        v_n := v_n + 1;
        v_store := v_row.id;
      end if;
    end loop;
    exit when v_try >= 3
      or not exists (select 1 from public.stores s where s.detachment_id = new.detachment_id and s.id <> all (v_locked));
  end loop;
  new.store_id := case when v_n = 1 then v_store else null end;
  return new;
end
$$;
revoke all on function public.guard_soundoffs_store_from_post() from public, anon, authenticated;

drop trigger if exists guard_soundoffs_store_from_post_trg on public.guard_soundoffs;
create trigger guard_soundoffs_store_from_post_trg before insert or update of detachment_id on public.guard_soundoffs
  for each row execute function public.guard_soundoffs_store_from_post();
