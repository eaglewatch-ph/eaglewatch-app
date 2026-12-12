-- supabase/migrations/20270119100100_merge_detachment_keeps_history.sql
-- EW #2924 PR 1 (safety + history): merge_detachment(src, dst) stops deleting site history.
--
-- Until now the function repointed a fixed list of tables and then deleted the source site, so every row of a table whose foreign key CASCADEs (roster snapshots, demand
-- snapshots, posts, DAR templates, inspection setup, supervisor allowances, manhour totals, ...) vanished with it and a row of a table with no delete action (guard requests,
-- master-sheet links, ...) made the merge fail. The body is restated whole as phase L (locks) -> phase C (checks, refusals) -> phase W (writes) -> DELETE src: nothing is
-- written before the checks end. Every column in the live catalog that names a detachment is either moved to the kept site, resolved against the kept site's own row, or (the
-- ones PR 2 / PR 3 will handle) left exactly as it behaves today (blocking, or cascading with the source row). The catalog test pins every column.
--
-- Plan: ~/claude-notes/eaglewatch/2026-12-04-merge-detachment-2924-plan.md (Rev 3.1), Global constraints + Phase L / C / W (PR 1 table).
--
-- Signature, SECURITY DEFINER, search_path (public, extensions, pg_temp) and the service_role-only grant are restated unchanged.
--
-- Also replaces (R1-B3): public.dar_record_claim_clash (predecessor 20270116210000_dar_payroll_claims.sql, md5-guarded below): the body verbatim plus a FOR KEY SHARE look at the attempt
-- site's row at the top, so a clash recorded after a merge never names the deleted site. Signature, SECURITY DEFINER, search_path and grant unchanged.
--
-- Rollback: re-run the previous migration's function section (section 6 of 20270118130000_dtr_lock_order_history_scope.sql: create or replace function public.merge_detachment ...
-- + its revoke / grant). Rollback order: the merge function first (above), then the recorder (re-run the recorder's section of 20270116210000_dar_payroll_claims.sql:
-- create or replace function public.dar_record_claim_clash ... + its revoke / grant); the new recorder is harmless with the old merge body, so a partial rollback is safe. That restores the old CODE only: it cannot undo a merge that already committed (deleted src, summed hours, trashed twins) - the merge record
-- (detachment_merges / detachment_merge_rows) holds every row the merge's own statements deleted or overwrote, for a hand repair. Restoring the pre-PR-1 body re-enables the
-- history-deleting merge - the reason for PR 1. The territory guard (sa_territory_rows_guard) may stay as restated here: without a merge row for the transaction it behaves as
-- before.
--
-- Not recorded in the merge record (made by triggers, not by the merge's own statements): the placeholder trigger clearing employees.placeholder_open_key, the McDo code
-- sync of detachments.store_code, the SA store-assignment rebuild, the store-group renumber, the cascade of src's detachment_coverage_health cache row.
--
-- Interim refusal (C10, removed by PR 2): a source site with a live licence operation or a McDo send still in progress is refused until PR 2 carries those over.
--
-- Refusal C11 (owner 12-05: refuse while src has an open proposal): a source site with an open (draft or submitted) post proposal that is not a named template is refused until staff have decided it:
-- approve or reject it (a draft is submitted first: withdrawing a submitted one only returns it to draft, which stays open). Rejected and approved proposals are history and move to the kept site unchanged.

-- 1. The merge record ------------------------------------------------------------------------------------------------------------------------------------------------

create table if not exists public.detachment_merges (
  id             uuid primary key default gen_random_uuid(),
  src_id         uuid not null,
  src_name       text,
  src_snapshot   jsonb not null,
  dst_id         uuid not null,
  dst_name       text,
  merged_at      timestamptz not null default now(),
  merged_by      uuid,
  merge_txid     bigint not null default txid_current(),
  summary        jsonb not null default '{}'::jsonb
);
comment on table public.detachment_merges is 'EW #2924: one row per merge_detachment run (who/when, the source site as it was, counts per table). No row data; those are in detachment_merge_rows.';

create table if not exists public.detachment_merge_rows (
  merge_id    uuid not null references public.detachment_merges(id) on delete cascade,
  seq         bigint generated always as identity,
  table_name  text not null,
  action      text not null check (action in ('deleted', 'before_update', 'trashed', 'closed', 'not_moved')),
  row_id      text,
  row         jsonb not null,
  primary key (merge_id, seq)
);
comment on table public.detachment_merge_rows is 'EW #2924: raw pre-images of every row a merge_detachment run deleted or overwrote (may hold sheet-pairing data and frozen notice emails): service_role read only; a recovery is a hand repair.';

alter table public.detachment_merges enable row level security;
alter table public.detachment_merge_rows enable row level security;

-- Nobody but the owner-run merge writes. detachment_merges: admin tier reads (RLS policy below); detachment_merge_rows: no policy, service_role (BYPASSRLS) reads.
revoke all on table public.detachment_merges from public, anon, authenticated, service_role;
revoke all on table public.detachment_merge_rows from public, anon, authenticated, service_role;
revoke all on sequence public.detachment_merge_rows_seq_seq from public, anon, authenticated, service_role;
grant select on table public.detachment_merges to authenticated;
grant select on table public.detachment_merge_rows to service_role;

drop policy if exists detachment_merges_admin_tier_select on public.detachment_merges;
create policy detachment_merges_admin_tier_select on public.detachment_merges
  for select to authenticated using ((select public.is_active_user()) and (select public.is_admin_tier()));

-- 2. The territory-row exemption (a merge relabels / drops rows of applied and discarded proposals) -------------------------------------------------------------------
-- The INVOKER mark runs as the caller: it copies the merge's setting (ew.merge_relabel = '<src>><dst>') only when current_user is the owner of merge_detachment, so a session
-- role (authenticated, service_role) that sets the setting itself leaves nothing behind. It sorts before the guard trigger (BEFORE row triggers fire by name).
create or replace function public.detachment_merge_relabel_mark()
returns trigger
language plpgsql
set search_path = pg_catalog, pg_temp
as $fn$
begin
  perform set_config('ew.merge_mark', case
    when current_user = (select o.rolname from pg_catalog.pg_proc p join pg_catalog.pg_roles o on o.oid = p.proowner where p.oid = to_regprocedure('public.merge_detachment(uuid,uuid)'))
    then coalesce(current_setting('ew.merge_relabel', true), '') else '' end, true);
  if tg_op = 'DELETE' then return old; end if;
  return new;
end
$fn$;
revoke all on function public.detachment_merge_relabel_mark() from public, anon, authenticated;

drop trigger if exists sa_territory_proposal_rows_aa_merge_mark on public.sa_territory_proposal_rows;
create trigger sa_territory_proposal_rows_aa_merge_mark before update or delete on public.sa_territory_proposal_rows
  for each row execute function public.detachment_merge_relabel_mark();

-- Predecessor guard: the function restated below is the one of 20261117100000 (md5 of its source on the live catalog). A different body means another migration changed it first.
do $pre$
begin
  if (select md5(p.prosrc) from pg_proc p where p.oid = 'public.sa_territory_rows_guard()'::regprocedure) is distinct from '999e5824224ff4958d9e0c9ed38a2f15' then
    raise exception 'sa_territory_rows_guard() is not the body 20261117100000 left: restate from the current definition';
  end if;
end
$pre$;

-- Body of 20261117100000 verbatim, plus the merge exemption at the top (Exemption binding: owner mark + the setting + this transaction's merge row + the exact src -> dst change).
create or replace function public.sa_territory_rows_guard()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_status text;
  v_mark   text := coalesce(current_setting('ew.merge_mark', true), '');
  v_src    uuid;
  v_dst    uuid;
begin
  perform set_config('ew.merge_mark', '', true);
  if v_mark ~ '^[0-9a-f-]{36}>[0-9a-f-]{36}$' then
    v_src := split_part(v_mark, '>', 1)::uuid;
    v_dst := split_part(v_mark, '>', 2)::uuid;
    if exists (select 1 from public.detachment_merges m where m.merge_txid = txid_current() and m.src_id = v_src and m.dst_id = v_dst) then
      if TG_OP = 'DELETE' and OLD.detachment_id = v_src then
        return OLD;
      end if;
      if TG_OP = 'UPDATE' and OLD.detachment_id = v_src and NEW.detachment_id = v_dst
         and (to_jsonb(NEW) - 'detachment_id') = (to_jsonb(OLD) - 'detachment_id') then
        return NEW;
      end if;
    end if;
  end if;

  IF TG_OP = 'DELETE' THEN
    SELECT p.status INTO v_status FROM public.sa_territory_proposals p WHERE p.id = OLD.proposal_id;
    IF NOT FOUND THEN
      RETURN OLD;                       -- the parent is already gone: cascade from a delete the proposal guard allowed
    END IF;
    IF v_status = 'applied' THEN
      RAISE EXCEPTION 'rows of an applied sa_territory_proposals row cannot be deleted' USING ERRCODE = '42501';
    END IF;
    IF v_status = 'discarded' AND pg_trigger_depth() < 2 THEN
      RAISE EXCEPTION 'rows of a discarded sa_territory_proposals row are read-only (only a cascade may remove them)' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.proposal_id IS DISTINCT FROM OLD.proposal_id THEN
    RAISE EXCEPTION 'a sa_territory_proposal_rows row never moves between proposals' USING ERRCODE = '42501';
  END IF;
  SELECT p.status INTO v_status FROM public.sa_territory_proposals p WHERE p.id = NEW.proposal_id;
  IF FOUND AND v_status <> 'draft' THEN
    RAISE EXCEPTION 'rows of a % sa_territory_proposals row are read-only', v_status USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;
revoke all on function public.sa_territory_rows_guard() from public, anon, authenticated;

-- 2b. The DAR clash recorder (R1-B3, B order): it must not write a clash that names a site the merge deleted ----------------------------------------------------------------
-- dar_claim_clashes has no foreign key to detachments (history survives deletes), and the recorder read the attempt site's post unlocked: a recorder that read it before the merge,
-- then waited for the merge's table lock (step 9c) wrote its clash after the commit, naming the deleted source. The restatement is the body of 20270116210000 verbatim plus one
-- statement after the argument check: FOR KEY SHARE on the attempt site's row, and no row means no attempt (see the comment there). Signature, SECURITY DEFINER, search_path and the
-- service_role-only grant are unchanged. Lock order: the recorder holds only the guard-day advisory (which the merge never takes) and this one site row; the merge takes the site
-- rows at step 9 and only TRIES 9b / 9c, so neither side can wait for the other while holding what the other needs.
do $pre2$
begin
  if (select md5(p.prosrc) from pg_proc p where p.oid = 'public.dar_record_claim_clash(uuid,date,uuid,uuid,text,text,timestamptz,timestamptz,uuid,text)'::regprocedure) is distinct from '82af8b5fb9f5a0f4119ed17ab3be59fb' then
    raise exception 'dar_record_claim_clash(...) is not the body 20270116210000 left: restate from the current definition';
  end if;
end
$pre2$;

CREATE OR REPLACE FUNCTION public.dar_record_claim_clash(
  p_guard uuid, p_work_date date, p_attempt_detachment uuid, p_attempt_post uuid, p_attempt_shift text, p_attempt_status text,
  p_attempt_time_in timestamptz, p_attempt_time_out timestamptz, p_attempted_by uuid, p_attempted_via text)
RETURNS TABLE (clash_id uuid, is_new boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
DECLARE
  k public.dar_payroll_claims%ROWTYPE;
  d record;
BEGIN
  IF p_guard IS NULL OR p_work_date IS NULL OR p_attempt_detachment IS NULL OR p_attempted_via IS NULL THEN
    RAISE EXCEPTION 'dar_record_claim_clash: guard, date, attempt site and via are required' USING ERRCODE = '22023';
  END IF;
  -- (R1-B3) the attempt site was merged away / deleted (#2924): no attempt to record. KEY SHARE on the site row: a merge holds it FOR UPDATE (waits this call out, then finds
  -- the site gone) or waits for this call to commit its clash, which its clash check then sees. dar_claim_clashes has no foreign key, so nothing else stops a clash naming a deleted site.
  PERFORM 1 FROM public.detachments WHERE id = p_attempt_detachment FOR KEY SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  -- a missing post or shift, a shift a DAR cannot hold (dar_entries accepts only DS and NS), or a post that is not the attempt site's own, is no attempt
  -- (dar_entries.post_id and shift are NOT NULL; R1-B5, R2-B3, R3-B2)
  IF p_attempt_post IS NULL OR p_attempt_shift IS NULL OR p_attempt_shift NOT IN ('DS', 'NS')
     OR NOT EXISTS (SELECT 1 FROM public.detachment_posts dp WHERE dp.id = p_attempt_post AND dp.detachment_id = p_attempt_detachment) THEN RETURN; END IF;
  PERFORM public.dar_claim_lock(p_guard, p_work_date);   -- advisory -> clash row: the one lock order
  -- the office already decided this guard-day counts at the attempt site and is waiting for its filing: a refusal now is an EWT04/EWT05 or a pre-check read failure, not a new clash (C8)
  SELECT * INTO d FROM public.dar__claim_decision(p_guard, p_work_date);
  IF FOUND AND d.resolution = 'count_at_attempt' AND d.moved_at IS NULL AND d.attempt_detachment_id = p_attempt_detachment THEN RETURN; END IF;
  SELECT * INTO k FROM public.dar_payroll_claims c WHERE c.guard_id = p_guard AND c.work_date = p_work_date;
  IF NOT FOUND OR k.detachment_id = p_attempt_detachment THEN RETURN; END IF;   -- nobody holds it, or the holder is this site itself: not a cross-site clash
  RETURN QUERY
  INSERT INTO public.dar_claim_clashes AS x
    (guard_id, work_date, holder_entry_id, holder_detachment_id, holder_post_id, holder_shift, attempt_detachment_id, attempt_post_id, attempt_shift,
     attempt_status_code, attempt_time_in, attempt_time_out, attempted_by, attempted_via)
  VALUES (p_guard, p_work_date, k.dar_entry_id, k.detachment_id, k.post_id, k.shift, p_attempt_detachment, p_attempt_post, p_attempt_shift,
          p_attempt_status, p_attempt_time_in, p_attempt_time_out, p_attempted_by, p_attempted_via)
  ON CONFLICT (guard_id, work_date, attempt_detachment_id) WHERE resolved_at IS NULL DO UPDATE SET
    attempt_count = x.attempt_count + 1, last_attempt_at = now(), version = x.version + 1,
    holder_entry_id = EXCLUDED.holder_entry_id, holder_detachment_id = EXCLUDED.holder_detachment_id, holder_post_id = EXCLUDED.holder_post_id,
    holder_shift = EXCLUDED.holder_shift, attempt_post_id = EXCLUDED.attempt_post_id, attempt_shift = EXCLUDED.attempt_shift,
    attempt_status_code = EXCLUDED.attempt_status_code, attempt_time_in = EXCLUDED.attempt_time_in, attempt_time_out = EXCLUDED.attempt_time_out,
    attempted_by = EXCLUDED.attempted_by, attempted_via = EXCLUDED.attempted_via
  RETURNING x.id, (x.xmax = 0);
END
$fn$;
REVOKE ALL ON FUNCTION public.dar_record_claim_clash(uuid, date, uuid, uuid, text, text, timestamptz, timestamptz, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dar_record_claim_clash(uuid, date, uuid, uuid, text, text, timestamptz, timestamptz, uuid, text) TO service_role;

-- 2b. An item write advances its draft proposal's version (R8-B3) and is refused once the proposal is no longer a draft (R9-B1) ------------------------------------------------
-- submitProposal validates a draft's items and then files it only if the proposal's updated_at is still the one it read (R7-B1). The app writes items only through
-- save_post_proposal_draft, which advances that column, but an assigned supervisor may also write a draft's items directly (post_proposal_items_supervisor_write) and the item
-- touch trigger touches only the item: such an edit (an item moved onto a live post code, say) was missed and the proposal filed unvalidated. This AFTER trigger advances the parent's
-- version on every item insert / update / delete while the proposal is a draft. SECURITY DEFINER with a pinned search_path so the bump does not depend on the writer's own update
-- right; the parent's BEFORE UPDATE touch trigger stamps now() (the transaction's start), and a parent already carrying it (save_post_proposal_draft claims the parent first, in the
-- same transaction) is left alone, so a save does not rewrite the parent once per item and the version it returns stays the stored one. A closed proposal's history (and the rows a merge
-- moves unchanged) keeps its version.
-- (R9-B1) The supervisor policy reads the parent's status without a lock, so a direct item write can pass it while a submit of that proposal is still uncommitted and then wait here. The
-- parents are therefore locked first (FOR NO KEY UPDATE, ascending id), which waits for that submit and reads the status it committed; if the proposal is no longer a draft the write is
-- refused (EWT01, as a stale version is), so no edit lands on a proposal submitProposal never validated. Only a signed-in non-admin session is refused: the admin tier (post_proposal_items_admin_all)
-- keeps its right to correct any proposal's items, and the writers with no session (service role, merge_detachment, cron, migrations) never see a refusal. The claims are read from the JWT
-- (the function is SECURITY DEFINER, so current_user is the owner). A parent that is gone (a cascade from its own delete) is not found and nothing is checked.
-- (R10-B2) The same unlocked read means the policy also judges the writer's coverage at the parent's site as it was at the statement snapshot; a merge that holds the parent (9e) can then move a
-- draft template to the kept site (and drop the writer's source assignment) before the write gets here. So for the same caller class the locked parent's CURRENT site is checked with the very
-- predicate the policy uses (a site, an active account, and public.is_inspection_supervisor on it), and a writer that no longer covers it is refused (EWT01) instead of editing a template at a site it has no part in.
create or replace function public.post_proposal_items_bump_parent()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_p record;
  v_session boolean;
begin
  for v_p in
    select p.id, p.status, p.detachment_id from public.detachment_post_proposals p
     where p.id in (case when tg_op = 'INSERT' then null else old.proposal_id end, case when tg_op = 'DELETE' then null else new.proposal_id end)
     order by p.id
       for no key update
  loop
    v_session := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '') = 'authenticated' and not (select public.is_admin_tier());
    if v_p.status = 'draft' then
      if v_session and (v_p.detachment_id is null or not ((select public.is_active_user()) and public.is_inspection_supervisor(v_p.detachment_id))) then
        raise exception 'You no longer cover this proposal''s site. Reload and try again.' using errcode = 'EWT01';
      end if;
      update public.detachment_post_proposals p set updated_at = now() where p.id = v_p.id and p.updated_at is distinct from now();
    elsif v_session then
      raise exception 'This proposal was submitted while you were editing it. Reload and try again.' using errcode = 'EWT01';
    end if;
  end loop;
  return null;
end
$fn$;
revoke all on function public.post_proposal_items_bump_parent() from public, anon, authenticated;

drop trigger if exists detachment_post_proposal_items_bump_parent on public.detachment_post_proposal_items;
create trigger detachment_post_proposal_items_bump_parent after insert or update or delete on public.detachment_post_proposal_items
  for each row execute function public.post_proposal_items_bump_parent();

-- 3. merge_detachment ------------------------------------------------------------------------------------------------------------------------------------------------

create or replace function public.merge_detachment(src uuid, dst uuid)
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'extensions', 'pg_temp'
as $function$
declare
  v_guards  uuid[] := '{}';
  v_g       uuid;
  v_emps    uuid[] := '{}';
  v_r       record;
  v_src     detachments%rowtype;
  v_dst     detachments%rowtype;
  v_merge   uuid;
  v_actor   uuid;
  v_n       integer;
  v_max     integer;
  v_rn      integer;
  v_code    text;
  v_name    text;
  v_used    text[];
  v_drop_role boolean;
  v_pcodes  text[];
  v_proles  text[];
  v_pieces  daterange[];
  v_p       daterange;
  v_first   boolean;
  v_stpl    uuid;
  v_dtpl    uuid;
  v_scur    uuid;
  v_dcur    uuid;
  v_src_linked boolean;
  v_dst_linked boolean;
  v_src_cls text;
  v_dst_cls text;
  v_mcdo    text := 'none';
  v_tbl     text;
  v_cond    text;
  v_dstset  text;
  v_uirs    uuid[] := '{}';
  v_newpick uuid[] := '{}';
begin
  ---- Phase L: locks, one order for every writer ---------------------------------------------------------------------------------------------------------------------
  -- 1. isolation (every "wait on a lock, then re-scan" step below needs a fresh snapshot per statement) and the ids
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Run the merge on its own, not inside a repeatable-read or serializable transaction.' using errcode = 'P0001';
  end if;
  -- #2857 R1-B1: a NULL makes `src = dst` NULL (the guard is skipped) and the notice FK allows NULL: refuse before any lock or move
  if src is null or dst is null then raise exception 'src and dst must not be null'; end if;
  if src = dst then raise exception 'src and dst are equal'; end if;

  -- 2. the store-group renumber advisory, unconditionally (single-argument hashtext: the key every other taker uses)
  perform pg_advisory_xact_lock(hashtext('store_group_renumber'));

  -- 3. #2573: the guard locks first (ascending, the key every locked writer takes), then the moves below are restricted to that locked set
  for v_g in
    select x.g from (select guard_id as g from guard_soundoffs where detachment_id = src
                     union select guard_id from dtr_entries where detachment_id = src) x order by x.g
  loop
    perform pg_advisory_xact_lock(hashtextextended('guard_soundoff_guard:' || v_g::text, 0));
    v_guards := v_guards || v_g;
  end loop;

  -- 4. mcdo_stores: ONE ascending loop over the rows linked to either site (FOR UPDATE) and the stores on either site's roving list (FOR KEY SHARE)
  for v_r in
    select x.id, bool_or(x.lnk) as lnk
      from (select s.id, true as lnk from mcdo_stores s where s.detachment_id in (src, dst)
            union all select rs.mcdo_store_id, false from mcdo_roving_stores rs where rs.detachment_id in (src, dst)) x
     group by x.id order by x.id
  loop
    if v_r.lnk then
      perform 1 from mcdo_stores where id = v_r.id for update;
    else
      perform 1 from mcdo_stores where id = v_r.id for key share;
    end if;
  end loop;

  -- 5. the store rows of both sites (a filer holds a store FOR SHARE and then waits on the site row: lock them first, ascending)
  perform 1 from stores where detachment_id in (src, dst) order by id for no key update;

  -- 6. DMC documents of src (all) and dst (live)
  perform 1 from dmc_documents where detachment_id = src or (detachment_id = dst and voided_at is null) order by id for update;

  -- 7. the employees at src, before any site row (a transfer holds the employee and then wants the site)
  select coalesce(array_agg(e.id order by e.id), '{}') into v_emps
    from (select id from employees where detachment_id = src order by id for no key update) e;

  -- 8. letter serialization (#2948): the resignation advisory of each src employee ascending, THEN the letter rows filed at src
  foreach v_g in array v_emps loop
    perform resignation_lock(v_g);
  end loop;
  perform 1 from employee_document_records where filing_site_id = src order by id for update;

  -- 9. detachments: ONE ascending loop over {src, dst} (FOR UPDATE) and, when src's client numbers its sites without gaps, every other site of that client (FOR NO KEY UPDATE:
  --    the commit-time renumber updates their store_group)
  for v_r in
    select d.id, (d.id in (src, dst)) as strong
      from detachments d
     where d.id in (src, dst)
        or (d.client_id is not null
            and d.client_id = (select s.client_id from detachments s where s.id = src)
            and coalesce((select c.gapless_store_groups from clients c where c.id = d.client_id), false))
     order by d.id
  loop
    if v_r.strong then
      perform 1 from detachments where id = v_r.id for update;
    else
      perform 1 from detachments where id = v_r.id for no key update;
    end if;
  end loop;
  select * into v_src from detachments where id = src;
  if not found then raise exception 'Detachment % was not found — check the ID.', src using errcode = 'P0001'; end if;
  select * into v_dst from detachments where id = dst;
  if not found then raise exception 'Detachment % was not found — check the ID.', dst using errcode = 'P0001'; end if;

  -- 9b. the supervisor-write advisory is TRIED, never waited for (two existing writers take it in opposite orders relative to the site / employee rows)
  if not pg_try_advisory_xact_lock(hashtext('sa_territory_write')) then
    raise exception 'Someone is changing supervisor assignments right now — run the merge again in a minute.' using errcode = 'P0001';
  end if;

  -- 9c. (R1-B3) the DAR clash recorder inserts a clash naming a site with only the guard-day advisory (no foreign key, no lock on the site): an uncommitted one is invisible to C3
  --     and would outlive the deleted site. A SHARE lock on the clash table waits out every in-flight writer and holds new ones back until this transaction ends. It is TRIED, never
  --     waited for: a DAR save that holds its clash row and then wants a site row FOR SHARE would otherwise wait on this merge (which holds the site rows) while the merge waits on it.
  --     B order (the recorder arrived first and is waiting for this lock): dar_record_claim_clash now takes the attempt site FOR KEY SHARE before it writes (2b), so it either waited
  --     for step 9 above (and finds the site gone) or holds the row and this merge waited at step 9 for its commit, before this lock.
  begin
    lock table public.dar_claim_clashes in share mode nowait;
  exception when lock_not_available then
    raise exception 'Someone is saving a DAR clash right now — run the merge again in a minute.' using errcode = 'P0001';
  end;

  -- 9d. (R1-B6) the McDo lock order is MS -> D -> RC -> R -> G -> S -> C (20270116100200): the reports (guard_uirs, G) of both sites, ascending id, after the site rows. C10 below reads
  --     their sends with these rows held, so an approval cannot create a send between the check and the move; the end-of-merge re-evaluation (S) then runs in order.
  perform 1 from guard_uirs g left join stores st on st.id = g.store_id
   where g.detachment_id in (src, dst) or (g.detachment_id is null and st.detachment_id in (src, dst))
   order by g.id for no key update of g;

  -- 9e. (R3-B4, R5-F1; owner 12-05: refuse while src has an open proposal) the source's open proposals and the kept site's open non-template proposal are locked together (ascending id) before any
  --     write: apply_post_proposal and save_post_proposal_draft lock the proposal and then its items / posts, so taking the posts first could deadlock with a draft save that holds its proposal, and a
  --     draft save of the kept site committed after the item read below would change the codes and roles this merge reserves. The same pass makes check C11 hold: a source proposal that is open
  --     now stays open (a submit, withdraw, approve or reject waits here) and none can be created behind the check: a new draft is an insert, whose foreign key to the site waits for the site row locked FOR UPDATE at
  --     step 9, and then fails because the site is gone.
  perform 1 from detachment_post_proposals
   where status in ('draft', 'submitted') and (detachment_id = src or (detachment_id = dst and template_name is null)) order by id for update;

  -- 10. arrival rechecks: anything that reached src after steps 3 / 7 was not locked
  if exists (select 1 from employees where detachment_id = src and id <> all (v_emps))
     or exists (select 1 from guard_soundoffs where detachment_id = src and guard_id <> all (v_guards))
     or exists (select 1 from dtr_entries where detachment_id = src and guard_id <> all (v_guards)) then
    raise exception 'New filings arrived at this store during the merge — run it again.' using errcode = 'P0001';
  end if;

  ---- Phase C: checks (nothing has been written) ----------------------------------------------------------------------------------------------------------------------
  -- C2: the same client (both null = same)
  if v_src.client_id is distinct from v_dst.client_id then
    raise exception 'These sites belong to different clients — they are not duplicates, so they can''t be merged.' using errcode = 'P0001';
  end if;
  -- C3 (owner Q1): DAR lines at src need a payroll review; so does an unresolved clash and a decided "count at the attempt site" that waits for its filing (resolved, not moved).
  -- (R2-B6) "decided" is the office's newest decision for the guard-day (dar__claim_decision, the one definition): a count_at_attempt row a later decision superseded is history, never moved.
  if exists (select 1 from dar_entries where detachment_id = src)
     or exists (select 1 from dar_handover_notes where detachment_id = src)
     or exists (select 1 from dar_payroll_claims where detachment_id = src)
     or exists (select 1 from dtr_entries where detachment_id = src and source = 'dar')
     or exists (select 1 from dar_claim_clashes where resolved_at is null and (holder_detachment_id = src or attempt_detachment_id = src))
     or exists (select 1 from (select distinct c.guard_id, c.work_date from dar_claim_clashes c
                                where c.resolution = 'count_at_attempt' and c.moved_at is null and (c.holder_detachment_id = src or c.attempt_detachment_id = src)) x
                 cross join lateral dar__claim_decision(x.guard_id, x.work_date) d
                where d.resolution = 'count_at_attempt' and d.moved_at is null and (d.holder_detachment_id = src or d.attempt_detachment_id = src)) then
    raise exception 'This site has DAR lines — merging it needs a payroll review; not supported.' using errcode = 'P0001';
  end if;
  -- C4: one site linked to a McDo store and the other marked franchise
  v_src_linked := exists (select 1 from mcdo_stores where detachment_id = src);
  v_dst_linked := exists (select 1 from mcdo_stores where detachment_id = dst);
  select classification into v_src_cls from mcdo_detachment_recon where detachment_id = src;
  select classification into v_dst_cls from mcdo_detachment_recon where detachment_id = dst;
  if (v_src_linked and v_dst_cls = 'franchise') or (v_dst_linked and v_src_cls = 'franchise') then
    raise exception 'One site is linked to a McDo store and the other is marked franchise — fix it on the McDo page first.' using errcode = 'P0001';
  end if;
  -- C10 (interim, removed by PR 2): live licence operations and McDo sends still in progress are not carried over yet
  -- (a live operation is also tied to src by its own ledger ids: a reversal is authorised against prior_detachment_id / applied_detachment_id, which only PR 2 carries over)
  if exists (select 1 from licence_applied_ops o left join employees e on e.id = o.employee_id
              where o.superseded_at is null and (e.detachment_id = src or o.prior_detachment_id = src or o.applied_detachment_id = src))
     or exists (select 1 from uir_mcdo_sends m join guard_uirs g on g.id = m.uir_id
                 where (g.detachment_id = src or (g.detachment_id is null and g.store_id in (select st.id from stores st where st.detachment_id = src)))
                   and m.state not in ('sent', 'skipped_duplicate', 'not_eligible')) then
    raise exception 'This site has licence or McDo send records still in progress — it can be merged after the next update.' using errcode = 'P0001';
  end if;
  -- C11 (owner 12-05: refuse while src has an open proposal): a draft or submitted post proposal at the source (a named template is not one) is decided by staff first (submit a draft, then approve or reject it; withdrawing a submitted one only returns it to draft); the rows were locked at 9e.
  -- Rejected and approved proposals are history and move with the rest.
  if exists (select 1 from detachment_post_proposals where detachment_id = src and status in ('draft', 'submitted') and template_name is null) then
    raise exception '% has an open post proposal. Approve or reject it (submit a draft first) before merging.', v_src.name using errcode = 'P0001';
  end if;

  ---- Phase W: the writes ------------------------------------------------------------------------------------------------------------------------------------------------
  -- the merge record is the first write
  v_actor := nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid;
  insert into detachment_merges (src_id, src_name, src_snapshot, dst_id, dst_name, merged_by)
  values (src, v_src.name, to_jsonb(v_src), dst, v_dst.name, v_actor)
  returning id into v_merge;

  -- detachment_supervisors, BEFORE stores (the SA store-assignment triggers on stores read dst's final SA set): Q3 (dst has a Security Assistant: src's is removed; a Security
  -- Assistant is employee_type 'sa' OR position 'Security Assistant' on both sides, the reclassify_employee test, 20261112100000:269), then a
  -- person already supervising dst is dropped from src; both recorded
  with d as (
    delete from detachment_supervisors s
     where s.detachment_id = src
       and ((exists (select 1 from detachment_supervisors x join employees xe on xe.id = x.employee_id
                      where x.detachment_id = dst and (xe.employee_type = 'sa' or x.position = 'Security Assistant'))
             and exists (select 1 from employees se where se.id = s.employee_id and (se.employee_type = 'sa' or s.position = 'Security Assistant')))
            or exists (select 1 from detachment_supervisors x where x.detachment_id = dst and x.employee_id = s.employee_id))
    returning s.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'detachment_supervisors', 'deleted', d.id::text, to_jsonb(d) from d;
  UPDATE detachment_supervisors  SET detachment_id = dst WHERE detachment_id = src;

  UPDATE augmentation_reports    SET detachment_id = dst WHERE detachment_id = src;
  -- branch_guard_slots has UNIQUE(detachment_id, slot_number): the clash is recorded, then dropped
  with d as (
    delete from branch_guard_slots s where s.detachment_id = src
       and s.slot_number in (select x.slot_number from branch_guard_slots x where x.detachment_id = dst)
    returning s.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'branch_guard_slots', 'deleted', d.id::text, to_jsonb(d) from d;
  UPDATE branch_guard_slots      SET detachment_id = dst WHERE detachment_id = src;

  -- (R3-B1) a date both sites have a snapshot on, where the source's row is its pool MAIN and the kept site's row a sub-site of that pool: the collision step below drops the source's row, and
  -- the kept row (no figures of its own: the writer fills the pool columns on the main row only) is then re-stamped as its own main (below), which readSnapshotAtom reads as figures of 0.
  -- It takes the dropped main's pool figures first (its pre-image recorded)
  -- (R4-B1) compute_demand_snapshot upserts today's row of each site without touching a detachments row, so the site lock does not hold it back: both rows of each such date are locked (FOR UPDATE,
  -- ascending) before the copy, so the pre-image and the figures are the rows as the last refresh left them, never the version the refresh was about to replace
  perform 1 from demand_snapshots
   where detachment_id in (src, dst)
     and snapshot_date in (select m.snapshot_date from demand_snapshots m where m.detachment_id = src and m.pool_detachment_id = src)
   order by snapshot_date, detachment_id for update;
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'demand_snapshots', 'before_update', d.id::text, to_jsonb(d)
      from demand_snapshots d join demand_snapshots s on s.snapshot_date = d.snapshot_date
     where d.detachment_id = dst and d.pool_detachment_id = src and s.detachment_id = src and s.pool_detachment_id = src;
  update demand_snapshots d
     set pool_on_duty = s.pool_on_duty, pool_incoming = s.pool_incoming, pool_reg_ds = s.pool_reg_ds, pool_reg_ns = s.pool_reg_ns, pool_aug_ds = s.pool_aug_ds, pool_aug_ns = s.pool_aug_ns,
         pool_week_peak_ds = s.pool_week_peak_ds, pool_week_peak_ns = s.pool_week_peak_ns, pool_week_red = s.pool_week_red, pool_today_red = s.pool_today_red,
         pool_k = s.pool_k, pool_reliever_demand_frac = s.pool_reliever_demand_frac, pool_member_count = s.pool_member_count
    from demand_snapshots s
   where s.snapshot_date = d.snapshot_date and d.detachment_id = dst and d.pool_detachment_id = src and s.detachment_id = src and s.pool_detachment_id = src;
  -- KEEP-DST: a src row whose key already exists at dst is recorded and dropped (the kept site's row wins), the rest move
  for v_tbl, v_cond in
    select * from (values
      ('detachment_roster_snapshots',     'x.snapshot_date = s.snapshot_date'),
      ('demand_snapshots',                'x.snapshot_date = s.snapshot_date'),
      ('dar_escalations',                 'x.work_date = s.work_date'),
      ('admin_notifications',             's.type = ''dar.empty_pool_blocked'' and x.type = s.type and (x.payload ->> ''work_date'') is not distinct from (s.payload ->> ''work_date'')'),
      ('dmc_added_guards',                'x.guard_id = s.guard_id and x.period_start = s.period_start and x.period_end = s.period_end'),
      ('doc201_detachment_targets',       'true'),
      ('screening_criteria',              'true'),
      ('inspection_configs',              'true'),
      ('inspection_round_windows',        'x.shift = s.shift and x.round_no = s.round_no'),
      ('training_cadence_overrides',      'x.curriculum_id is not distinct from s.curriculum_id and x.module_id is not distinct from s.module_id and x.client_id is not distinct from s.client_id'),
      ('training_curriculum_assignments', 'x.curriculum_id = s.curriculum_id'),
      ('training_retro_exemptions',       'x.curriculum_id = s.curriculum_id'),
      ('master_sheet_auto_pair_blocks',   'x.sheet_row_id = s.sheet_row_id'),
      ('ddo_regen_requests',              's.status = ''open'' and x.status = ''open''')
    ) t(tbl, cond)
  loop
    execute format($f$with d as (delete from public.%1$I s where s.detachment_id = $1 and exists (select 1 from public.%1$I x where x.detachment_id = $2 and %2$s) returning s.*)
        insert into public.detachment_merge_rows (merge_id, table_name, action, row_id, row) select $3, %1$L, 'deleted', to_jsonb(d) ->> 'id', to_jsonb(d) from d$f$,
      v_tbl, v_cond) using src, dst, v_merge;
  end loop;
  UPDATE detachment_roster_snapshots     SET detachment_id = dst WHERE detachment_id = src;
  -- (R1-B7) readSnapshotAtom reads pool_detachment_id <> detachment_id as "a sub-site, no figures": a moved main row of the source keeps its figures only when its pool follows it
  -- (R2-B4) and so do the other members of the source's pool, on every date: they name the source as their pool, also where the source's own row was dropped for the kept site's (lib/demand/totals.ts
  -- groups members by that stamp and returns no total when the count it finds disagrees)
  UPDATE demand_snapshots                SET pool_detachment_id = dst WHERE pool_detachment_id = src;
  UPDATE demand_snapshots                SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dar_escalations                 SET detachment_id = dst WHERE detachment_id = src;
  UPDATE admin_notifications             SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dmc_added_guards                SET detachment_id = dst WHERE detachment_id = src;
  UPDATE doc201_detachment_targets       SET detachment_id = dst WHERE detachment_id = src;
  UPDATE screening_criteria              SET detachment_id = dst WHERE detachment_id = src;
  UPDATE inspection_configs              SET detachment_id = dst WHERE detachment_id = src;
  UPDATE inspection_round_windows        SET detachment_id = dst WHERE detachment_id = src;
  UPDATE training_cadence_overrides      SET detachment_id = dst WHERE detachment_id = src;
  UPDATE training_curriculum_assignments SET detachment_id = dst WHERE detachment_id = src;
  UPDATE training_retro_exemptions       SET detachment_id = dst WHERE detachment_id = src;
  UPDATE master_sheet_auto_pair_blocks   SET detachment_id = dst WHERE detachment_id = src;
  UPDATE ddo_regen_requests              SET detachment_id = dst WHERE detachment_id = src;

  -- manhour_period_totals PK(detachment_id, period_start): a period both sites have is ADDED to the kept site's row (both rows recorded), the rest move (Q2). Both sites' rows are
  -- locked (ascending key) before the pre-images are copied: the snapshot backfill (temporary_hours) cannot commit between the copy and the sum (R1-B9). billed / actual are NOT NULL;
  -- temporary_hours is the one nullable column and NULL means "not computed": a sum with a NULL side stays NULL, never the other side alone (R1-B8).
  perform 1 from manhour_period_totals where detachment_id in (src, dst) order by detachment_id, period_start for update;
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'manhour_period_totals', 'before_update', d.period_start::text, to_jsonb(d)
      from manhour_period_totals d
     where d.detachment_id = dst and exists (select 1 from manhour_period_totals s where s.detachment_id = src and s.period_start = d.period_start);
  with s as (
    delete from manhour_period_totals s where s.detachment_id = src
       and exists (select 1 from manhour_period_totals x where x.detachment_id = dst and x.period_start = s.period_start)
    returning s.*),
  r as (
    insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
      select v_merge, 'manhour_period_totals', 'deleted', s.period_start::text, to_jsonb(s) from s)
  update manhour_period_totals d
     set billed_hours = d.billed_hours + s.billed_hours,
         actual_hours = d.actual_hours + s.actual_hours,
         temporary_hours = case when d.temporary_hours is null or s.temporary_hours is null then null else d.temporary_hours + s.temporary_hours end,
         computed_at = now()
    from s where d.detachment_id = dst and d.period_start = s.period_start;
  UPDATE manhour_period_totals   SET detachment_id = dst WHERE detachment_id = src;

  -- unmanned_post_reviews (detachment_id, work_date, shift): a decided src review beats a pending dst one; otherwise the kept site's row wins
  with d as (
    delete from unmanned_post_reviews x where x.detachment_id = dst and x.review_status = 'pending'
       and exists (select 1 from unmanned_post_reviews s where s.detachment_id = src and s.work_date = x.work_date and s.shift = x.shift and s.review_status <> 'pending')
    returning x.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'unmanned_post_reviews', 'deleted', d.id::text, to_jsonb(d) from d;
  with d as (
    delete from unmanned_post_reviews s where s.detachment_id = src
       and exists (select 1 from unmanned_post_reviews x where x.detachment_id = dst and x.work_date = s.work_date and x.shift = s.shift)
    returning s.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'unmanned_post_reviews', 'deleted', d.id::text, to_jsonb(d) from d;
  UPDATE unmanned_post_reviews   SET detachment_id = dst WHERE detachment_id = src;

  -- dq_notify_claims PK(detachment_id, shift): the later claim is kept, the other recorded
  with d as (
    delete from dq_notify_claims x where x.detachment_id = dst
       and exists (select 1 from dq_notify_claims s where s.detachment_id = src and s.shift = x.shift and s.claimed_at > x.claimed_at)
    returning x.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'dq_notify_claims', 'deleted', d.shift, to_jsonb(d) from d;
  with d as (
    delete from dq_notify_claims s where s.detachment_id = src
       and exists (select 1 from dq_notify_claims x where x.detachment_id = dst and x.shift = s.shift)
    returning s.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'dq_notify_claims', 'deleted', d.shift, to_jsonb(d) from d;
  UPDATE dq_notify_claims        SET detachment_id = dst WHERE detachment_id = src;

  -- detachment_coverage_health: a cache the next run rebuilds: src's row is dropped (not recorded); a pool that pointed at src now points at dst
  delete from detachment_coverage_health where detachment_id = src;
  update detachment_coverage_health set pooled_into_detachment_id = dst where pooled_into_detachment_id = src;

  -- detachment_supervisor_allowance: survivor wins. Each src row's date range MINUS everything the same person has at dst = zero or more pieces; no piece: not moved (recorded);
  -- otherwise the row takes the first piece and moves, each further piece is inserted as a copy
  for v_r in select * from detachment_supervisor_allowance where detachment_id = src order by employee_id, effective_from, id loop
    select array_agg(p order by lower(p)) into v_pieces
      from unnest(datemultirange(daterange(v_r.effective_from, v_r.effective_to, '[]'))
                  - coalesce((select range_agg(daterange(d.effective_from, d.effective_to, '[]')) from detachment_supervisor_allowance d
                               where d.detachment_id = dst and d.employee_id = v_r.employee_id), '{}'::datemultirange)) p;
    if v_pieces is null or cardinality(v_pieces) = 0 then
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row) values (v_merge, 'detachment_supervisor_allowance', 'not_moved', v_r.id::text, to_jsonb(v_r));
      delete from detachment_supervisor_allowance where id = v_r.id;
    else
      if cardinality(v_pieces) > 1 or lower(v_pieces[1]) is distinct from v_r.effective_from
         or (case when upper_inf(v_pieces[1]) then null else upper(v_pieces[1]) - 1 end) is distinct from v_r.effective_to then
        insert into detachment_merge_rows (merge_id, table_name, action, row_id, row) values (v_merge, 'detachment_supervisor_allowance', 'before_update', v_r.id::text, to_jsonb(v_r));
      end if;
      v_first := true;
      foreach v_p in array v_pieces loop
        if v_first then
          update detachment_supervisor_allowance
             set detachment_id = dst, effective_from = lower(v_p), effective_to = case when upper_inf(v_p) then null else upper(v_p) - 1 end
           where id = v_r.id;
          v_first := false;
        else
          insert into detachment_supervisor_allowance (detachment_id, employee_id, client_subsidized, agency_subsidized, count_override, standard_override, updated_by, effective_from, effective_to)
          values (dst, v_r.employee_id, v_r.client_subsidized, v_r.agency_subsidized, v_r.count_override, v_r.standard_override, v_r.updated_by,
                  lower(v_p), case when upper_inf(v_p) then null else upper(v_p) - 1 end);
        end if;
      end loop;
    end if;
  end loop;

  -- detachment_posts: a clashing post_code becomes <code>-M<n>; the code and the site are written in ONE update per row; display order goes after dst's last; a dc / adc
  -- role dst already holds (or its open proposal assigns, R5-F1) is dropped; a code its open proposal writes counts as a clash (R5-B2). Pre-images recorded for the changed rows.
  -- (owner 12-05: refuse while src has an open proposal, C11) the source has no open post proposal here: its draft / submitted ones were refused above, so the rejected and approved ones that
  -- remain move below with the rest as history, unchanged. The proposals were locked at 9e (the kept site's open one too).
  -- (R5-B2, R5-F1) the kept site's own open proposal survives the merge, so what it will hold after it applies is reserved: the codes its create and update items write (apply: create btrim(post_code),
  -- update COALESCE(btrim(post_code), post_code)) and the command roles they set (a create item's role, an update item's role - null clears), in the lower(btrim) form validateProposal compares
  v_pcodes := array(select lower(btrim(coalesce(i.post_code, q.post_code))) from detachment_post_proposal_items i
                      join detachment_post_proposals p on p.id = i.proposal_id left join detachment_posts q on q.id = i.post_id
                     where p.detachment_id = dst and p.status in ('draft', 'submitted') and p.template_name is null and i.op in ('create', 'update') and coalesce(i.post_code, q.post_code) is not null);
  v_proles := array(select i.command_role from detachment_post_proposal_items i join detachment_post_proposals p on p.id = i.proposal_id
                     where p.detachment_id = dst and p.status in ('draft', 'submitted') and p.template_name is null and i.op in ('create', 'update') and i.command_role is not null);
  select coalesce(max(display_order), 0) into v_max from detachment_posts where detachment_id = dst;
  -- (R4-B5) codes are compared as lower(btrim(code)), as validateProposal does (lib/post-proposals/validate.ts:75): approval refuses two codes that differ by case only
  v_used := array(select lower(btrim(post_code)) from detachment_posts where detachment_id in (src, dst)) || v_pcodes;
  v_rn := 0;
  -- (R2-B2) each post is locked as the cursor reaches it (FOR UPDATE, the row as the last commit left it): an admin edit committed after a plain read would otherwise be overwritten by the update below
  for v_r in select * from detachment_posts where detachment_id = src order by display_order, id for update loop
    v_rn := v_rn + 1;
    v_code := v_r.post_code;
    if exists (select 1 from detachment_posts where detachment_id = dst and lower(btrim(post_code)) = lower(btrim(v_r.post_code))) or lower(btrim(v_r.post_code)) = any (v_pcodes) then
      v_n := 1;
      while lower(btrim(v_r.post_code || '-M' || v_n)) = any (v_used) loop v_n := v_n + 1; end loop;
      v_code := v_r.post_code || '-M' || v_n;
      v_used := v_used || lower(btrim(v_code));
    end if;
    v_drop_role := v_r.command_role is not null and (exists (select 1 from detachment_posts where detachment_id = dst and command_role = v_r.command_role) or v_r.command_role = any (v_proles));
    if v_code <> v_r.post_code or v_drop_role or v_r.display_order is distinct from v_max + 10 * v_rn then
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row) values (v_merge, 'detachment_posts', 'before_update', v_r.id::text, to_jsonb(v_r));
    end if;
    update detachment_posts
       set detachment_id = dst, post_code = v_code, display_order = v_max + 10 * v_rn, command_role = case when v_drop_role then null else command_role end
     where id = v_r.id;
  end loop;

  -- dar_templates: a clashing name becomes '<name> (from <src name>)', then ' 2', ' 3'...; src templates are no longer the default when dst has one
  v_used := array(select name from dar_templates where detachment_id = dst);
  for v_r in select * from dar_templates where detachment_id = src order by created_at, id loop
    v_name := v_r.name;
    if v_name = any (v_used) then
      v_name := v_r.name || ' (from ' || v_src.name || ')';
      v_n := 1;
      while v_name = any (v_used) or exists (select 1 from dar_templates where detachment_id = src and id <> v_r.id and name = v_name) loop
        v_n := v_n + 1;
        v_name := v_r.name || ' (from ' || v_src.name || ') ' || v_n;
      end loop;
    end if;
    v_drop_role := v_r.is_default and exists (select 1 from dar_templates where detachment_id = dst and is_default);
    if v_name <> v_r.name or v_drop_role then
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row) values (v_merge, 'dar_templates', 'before_update', v_r.id::text, to_jsonb(v_r));
    end if;
    update dar_templates set detachment_id = dst, name = v_name, is_default = (is_default and not v_drop_role) where id = v_r.id;
    v_used := v_used || v_name;
  end loop;

  -- inspection_quadrants: same name allocation
  v_used := array(select name from inspection_quadrants where detachment_id = dst);
  for v_r in select * from inspection_quadrants where detachment_id = src order by sort_order, id loop
    v_name := v_r.name;
    if v_name = any (v_used) then
      v_name := v_r.name || ' (from ' || v_src.name || ')';
      v_n := 1;
      while v_name = any (v_used) or exists (select 1 from inspection_quadrants where detachment_id = src and id <> v_r.id and name = v_name) loop
        v_n := v_n + 1;
        v_name := v_r.name || ' (from ' || v_src.name || ') ' || v_n;
      end loop;
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row) values (v_merge, 'inspection_quadrants', 'before_update', v_r.id::text, to_jsonb(v_r));
    end if;
    update inspection_quadrants set detachment_id = dst, name = v_name where id = v_r.id;
    v_used := v_used || v_name;
  end loop;

  -- inspection template: one per site. src only: it moves. Both: src's draft is dropped when dst has one (recorded with its questions), src's versions are re-parented under dst's
  -- template above dst's highest version number (version and question ids unchanged, so submissions still read their answers), dst's current version stays, src's empty template goes
  -- both template rows are locked where they are read (R1-B10): a draft saved against either (its foreign key takes a key share) lands before the version scan or fails
  -- (R2-B1, R2-F1) the VERSIONS of both templates are locked first, ascending, and kept to the end: the question editor (replace_inspection_draft_questions) locks only its version row, so
  -- a set it saved after the pre-images below were copied would be deleted unrecorded. Version, then template is the order publish_inspection_template_version takes (20260704110000:249-268),
  -- so the two cannot deadlock. The ids are read unlocked for this; the locked reads that follow are the ones used, and a second pass locks a version created in between.
  select id into v_stpl from inspection_templates where detachment_id = src;
  select id into v_dtpl from inspection_templates where detachment_id = dst;
  perform 1 from inspection_template_versions where template_id in (v_stpl, v_dtpl) order by id for update;
  select id, current_version_id into v_stpl, v_scur from inspection_templates where detachment_id = src for update;
  select id, current_version_id into v_dtpl, v_dcur from inspection_templates where detachment_id = dst for update;
  perform 1 from inspection_template_versions where template_id in (v_stpl, v_dtpl) order by id for update;
  if v_stpl is not null and v_dtpl is null then
    UPDATE inspection_templates    SET detachment_id = dst WHERE detachment_id = src;
  elsif v_stpl is not null then
    if exists (select 1 from inspection_template_versions where template_id = v_dtpl and published_at is null) then
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
        select v_merge, 'inspection_questions', 'deleted', q.id::text, to_jsonb(q)
          from inspection_questions q join inspection_template_versions v on v.id = q.version_id where v.template_id = v_stpl and v.published_at is null;
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
        select v_merge, 'inspection_template_versions', 'deleted', v.id::text, to_jsonb(v)
          from inspection_template_versions v where v.template_id = v_stpl and v.published_at is null;
      delete from inspection_questions q using inspection_template_versions v where v.id = q.version_id and v.template_id = v_stpl and v.published_at is null;
      delete from inspection_template_versions where template_id = v_stpl and published_at is null;
    end if;
    select coalesce(max(version_no), 0) into v_max from inspection_template_versions where template_id = v_dtpl;
    -- (R1-B11) pre-images before anything is re-parented or nulled: the versions (template_id, version_no) and the source template as it was (its current version)
    insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
      select v_merge, 'inspection_template_versions', 'before_update', v.id::text, to_jsonb(v) from inspection_template_versions v where v.template_id = v_stpl;
    insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
      select v_merge, 'inspection_templates', 'deleted', t.id::text, to_jsonb(t) from inspection_templates t where t.id = v_stpl;
    update inspection_template_versions v set template_id = v_dtpl, version_no = v_max + x.rn
      from (select id, row_number() over (order by version_no) as rn from inspection_template_versions where template_id = v_stpl) x
     where v.id = x.id;
    if v_dcur is null and v_scur is not null and exists (select 1 from inspection_template_versions where id = v_scur) then
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
        select v_merge, 'inspection_templates', 'before_update', t.id::text, to_jsonb(t) from inspection_templates t where t.id = v_dtpl;
      update inspection_templates set current_version_id = v_scur where id = v_dtpl;
    end if;
    update inspection_templates set current_version_id = null where id = v_stpl;
    delete from inspection_templates where id = v_stpl;
  end if;
  UPDATE inspection_submissions  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE inspection_findings     SET detachment_id = dst WHERE detachment_id = src;
  UPDATE inspection_assignments  SET detachment_id = dst WHERE detachment_id = src;

  -- detachment_duplicate_dismissals (a < b): a pair naming both sites, or one whose projected pair already exists, is recorded and dropped; the rest are re-sorted in one update
  with d as (
    delete from detachment_duplicate_dismissals s
     where (s.detachment_a_id = src or s.detachment_b_id = src)
       and ((s.detachment_a_id in (src, dst) and s.detachment_b_id in (src, dst))
            or exists (select 1 from detachment_duplicate_dismissals x
                        where x.detachment_a_id <> src and x.detachment_b_id <> src
                          and x.detachment_a_id = least(case when s.detachment_a_id = src then dst else s.detachment_a_id end, case when s.detachment_b_id = src then dst else s.detachment_b_id end)
                          and x.detachment_b_id = greatest(case when s.detachment_a_id = src then dst else s.detachment_a_id end, case when s.detachment_b_id = src then dst else s.detachment_b_id end)))
    returning s.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'detachment_duplicate_dismissals', 'deleted', d.detachment_a_id::text || '|' || d.detachment_b_id::text, to_jsonb(d) from d;
  -- (R1-B16) the name snapshots travel with their ids: when the re-sort flips the pair, name_a / name_b swap in the same update
  update detachment_duplicate_dismissals
     set detachment_a_id = least(case when detachment_a_id = src then dst else detachment_a_id end, case when detachment_b_id = src then dst else detachment_b_id end),
         detachment_b_id = greatest(case when detachment_a_id = src then dst else detachment_a_id end, case when detachment_b_id = src then dst else detachment_b_id end),
         name_a = case when case when detachment_a_id = src then dst else detachment_a_id end > case when detachment_b_id = src then dst else detachment_b_id end then name_b else name_a end,
         name_b = case when case when detachment_a_id = src then dst else detachment_a_id end > case when detachment_b_id = src then dst else detachment_b_id end then name_a else name_b end
   where detachment_a_id = src or detachment_b_id = src;

  -- detachment_grouping_dismissals (main <> sub): projected self-pairs and projected duplicates are recorded and dropped FIRST, then both columns move
  with d as (
    delete from detachment_grouping_dismissals s
     where (s.main_id = src or s.sub_id = src)
       and (case when s.main_id = src then dst else s.main_id end = case when s.sub_id = src then dst else s.sub_id end
            or exists (select 1 from detachment_grouping_dismissals x
                        where x.main_id <> src and x.sub_id <> src
                          and x.main_id = case when s.main_id = src then dst else s.main_id end
                          and x.sub_id = case when s.sub_id = src then dst else s.sub_id end))
    returning s.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'detachment_grouping_dismissals', 'deleted', d.main_id::text || '|' || d.sub_id::text, to_jsonb(d) from d;
  update detachment_grouping_dismissals
     set main_id = case when main_id = src then dst else main_id end, sub_id = case when sub_id = src then dst else sub_id end
   where main_id = src or sub_id = src;

  -- sa_territory_proposal_rows PK(proposal_id, detachment_id): a projected duplicate in the same proposal is recorded and dropped, the rest move. The row guard refuses changes to
  -- non-draft proposals: the setting is set around each statement only and the guard checks this transaction's merge row.
  perform set_config('ew.merge_relabel', src::text || '>' || dst::text, true);
  with d as (
    delete from sa_territory_proposal_rows s where s.detachment_id = src
       and exists (select 1 from sa_territory_proposal_rows x where x.proposal_id = s.proposal_id and x.detachment_id = dst)
    returning s.*)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'sa_territory_proposal_rows', 'deleted', d.proposal_id::text, to_jsonb(d) from d;
  perform set_config('ew.merge_relabel', '', true);
  perform set_config('ew.merge_relabel', src::text || '>' || dst::text, true);
  UPDATE sa_territory_proposal_rows SET detachment_id = dst WHERE detachment_id = src;
  perform set_config('ew.merge_relabel', '', true);

  -- detachment_post_proposals: the source has no open proposal (C11, owner 12-05); named templates get the '(from <src>)' / n allocation; then everything moves
  v_used := array(select lower(template_name) from detachment_post_proposals where detachment_id = dst and template_name is not null);
  for v_r in select * from detachment_post_proposals where detachment_id = src and template_name is not null order by created_at, id loop
    v_name := v_r.template_name;
    if lower(v_name) = any (v_used) then
      v_name := v_r.template_name || ' (from ' || v_src.name || ')';
      v_n := 1;
      while lower(v_name) = any (v_used) or exists (select 1 from detachment_post_proposals where detachment_id = src and id <> v_r.id and lower(template_name) = lower(v_name)) loop
        v_n := v_n + 1;
        v_name := v_r.template_name || ' (from ' || v_src.name || ') ' || v_n;
      end loop;
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row) values (v_merge, 'detachment_post_proposals', 'before_update', v_r.id::text, to_jsonb(v_r));
      update detachment_post_proposals set template_name = v_name where id = v_r.id;
    end if;
    v_used := v_used || lower(v_name);
  end loop;
  UPDATE detachment_post_proposals SET detachment_id = dst WHERE detachment_id = src;

  -- (R2-B5) the reports that are the source's now (their post is src by their own column or by their store): a union of two roving lists changes no pick of theirs
  select coalesce(array_agg(g.id), '{}') into v_uirs
    from guard_uirs g left join stores st on st.id = g.store_id
   where coalesce(g.detachment_id, st.detachment_id) = src;

  -- today's moves (the sound-off pair keeps its relabel flag: the one-store trigger maps src -> dst in its BEFORE set, so this never makes a legacy pair "new")
  UPDATE beyond_12_hours          SET detachment_id = dst WHERE detachment_id = src;
  UPDATE client_exam_scores       SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dar_supervisor_coverage  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE detachment_ddos          SET detachment_id = dst WHERE detachment_id = src;
  UPDATE detachment_shift_change_requests SET detachment_id = dst WHERE detachment_id = src;
  UPDATE deviation_actions        SET detachment_id = dst WHERE detachment_id = src;
  UPDATE doc201_renewal_submissions SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dtr_conflict_resolutions SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dtr_entries             SET detachment_id = dst WHERE detachment_id = src AND guard_id = ANY (v_guards);
  -- #2968: the history stamps follow the cells to dst (src is deleted below, so a stamp left on it would hide the history from the merged site for good). AFTER the cells move (R1-B5 / B6): the cells
  -- are held first, so a confirmation or a first review that lands from here on stamps dst, and one that landed earlier is re-pointed here; and the review writer's order (the cell, then the review row:
  -- its BEFORE INSERT trigger runs before the upsert's conflict arbitration) is the merge's order too. The flag lets the review trigger accept the re-point (it keeps every other UPDATE's stamp).
  -- R13-B1: the re-point overwrites the site each event was recorded at, so the merge record keeps every re-pointed row's pre-image (an audit row confirmed at src and one confirmed at dst
  -- would otherwise be indistinguishable afterwards). Taken after the cells move, so the rows are the ones the UPDATEs below change.
  -- (R14-B1) the reviews are locked first (FOR UPDATE, the rows as the last commit left them): a review whose cell sits at a third site is not held by the cell move above, so an admin edit
  -- committed after a plain read would reach the re-point below while the merge record kept the older values. Only review rows are locked here (no cell), so the writer's cell-then-review order holds.
  perform 1 from sa_coverup_reviews where recorded_detachment_id = src order by dtr_entry_id for update;
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'sa_coverup_reviews', 'before_update', r.dtr_entry_id::text, to_jsonb(r) from sa_coverup_reviews r where r.recorded_detachment_id = src;
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'dtr_confirmation_audit', 'before_update', a.id::text, to_jsonb(a) from dtr_confirmation_audit a where a.recorded_detachment_id = src or a.detachment_id = src;
  PERFORM set_config('ew.review_site_relabel', src::text || '>' || dst::text, true);
  UPDATE sa_coverup_reviews SET recorded_detachment_id = dst WHERE recorded_detachment_id = src;
  PERFORM set_config('ew.review_site_relabel', '', true);
  UPDATE dtr_confirmation_audit SET recorded_detachment_id = dst WHERE recorded_detachment_id = src;
  UPDATE dtr_confirmation_audit SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dtr_source_conflicts     SET detachment_id = dst WHERE detachment_id = src;
  UPDATE duty_extensions         SET detachment_id = dst WHERE detachment_id = src;
  UPDATE employee_classification_changes SET detachment_id = dst WHERE detachment_id = src;
  UPDATE employee_employment_episodes SET detachment_id = dst WHERE detachment_id = src;
  UPDATE employees               SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_fatigue_alerts     SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_movement_reports  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_movement_reports  SET prior_detachment_id = dst WHERE prior_detachment_id = src;
  UPDATE guard_slot_history      SET detachment_id = dst WHERE detachment_id = src;
  PERFORM set_config('ew.one_store_relabel', src::text || '>' || dst::text, true);
  UPDATE guard_soundoffs         SET detachment_id = dst WHERE detachment_id = src AND guard_id = ANY (v_guards);
  PERFORM set_config('ew.one_store_relabel', '', true);
  IF EXISTS (SELECT 1 FROM guard_soundoffs WHERE detachment_id = src) OR EXISTS (SELECT 1 FROM dtr_entries WHERE detachment_id = src) THEN
    RAISE EXCEPTION 'New filings arrived at this store during the merge — run it again.';
  END IF;
  UPDATE idof_entries            SET detachment_id = dst WHERE detachment_id = src;
  UPDATE idof_import_aliases      SET detachment_id = dst WHERE detachment_id = src;
  -- #2857: a notice that names the store (resignation / overdue-movement / licence notices) moves with it; its FK has no delete action
  UPDATE notifications           SET related_detachment_id = dst WHERE related_detachment_id = src;
  UPDATE roster_drafts            SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_critical_incidents    SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_other_activities     SET detachment_id = dst WHERE detachment_id = src;
  UPDATE store_group_relievers    SET detachment_id = dst WHERE detachment_id = src;
  UPDATE stores                  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE supervisor_notifications SET detachment_id = dst WHERE detachment_id = src;
  UPDATE temp_out_guards         SET detachment_id = dst WHERE detachment_id = src;
  UPDATE undertime_reports       SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_uirs               SET detachment_id = dst WHERE detachment_id = src;
  -- #2948: the letters filed at src follow the merge (no foreign key; locked in step 8)
  UPDATE employee_document_records SET filing_site_id = dst WHERE filing_site_id = src;

  -- McDo mark and roving list (after the store and report moves). src linked => PR 3 (the delete below still stops it, as today). dst linked + src marked: src's mark and list
  -- are recorded and dropped (a store link beats a roving / no-store mark). Neither linked: src only => moves; same class => dst's mark kept (both roving: lists combined, src's
  -- recorded); different classes => dst's wins, src's recorded.
  if not v_src_linked and v_src_cls is not null then
    if v_dst_linked or v_dst_cls is not null then
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
        select v_merge, 'mcdo_detachment_recon', 'deleted', r.detachment_id::text, to_jsonb(r) from mcdo_detachment_recon r where r.detachment_id = src;
      insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
        select v_merge, 'mcdo_roving_stores', 'deleted', l.mcdo_store_id::text, to_jsonb(l) from mcdo_roving_stores l where l.detachment_id = src;
      if not v_dst_linked and v_dst_cls = 'roving' and v_src_cls = 'roving' then
        with ins as (
          insert into mcdo_roving_stores (detachment_id, mcdo_store_id, created_by, created_at)
            select dst, l.mcdo_store_id, l.created_by, l.created_at from mcdo_roving_stores l where l.detachment_id = src
            on conflict do nothing
            returning mcdo_store_id)
        select coalesce(array_agg(ins.mcdo_store_id), '{}') into v_newpick from ins;
        v_mcdo := 'lists combined';
      elsif v_dst_linked then
        v_mcdo := 'src mark dropped (dst linked to a store)';
      else
        v_mcdo := 'dst mark kept';
      end if;
      delete from mcdo_roving_stores where detachment_id = src;
      delete from mcdo_detachment_recon where detachment_id = src;
    else
      UPDATE mcdo_detachment_recon    SET detachment_id = dst WHERE detachment_id = src;
      UPDATE mcdo_roving_stores       SET detachment_id = dst WHERE detachment_id = src;
      v_mcdo := 'src mark moved';
    end if;
  end if;

  -- (R1-B5) the moves above do not fire the recon trigger (it watches classification only): once dst's final mark and list are in place its unlocked sends are re-decided, the way
  -- mcdo_recon_franchise_reset does (the reports of both sites are locked since 9d; G -> S -> chain marks)
  -- (R2-B5) 'lists combined' re-decides only the kept site's own reports whose stored pick the union just put on the list (their effective pick went from none to that store): every other
  -- report keeps its decision, so an ai_failed hold or a released "send without tidy-up" is not reset (#2722; mcdo_apply_state_rules keeps it only with a store edit in flight, which this call has not)
  if v_mcdo = 'lists combined' then
    if cardinality(v_newpick) > 0 then
      perform invalidate_mcdo_sends(
        p_uir_ids => coalesce((select array_agg(g.id) from guard_uirs g left join stores st on st.id = g.store_id
                                where coalesce(g.detachment_id, st.detachment_id) = dst and g.mcdo_store_id = any (v_newpick) and g.id <> all (v_uirs)), '{}'),
        p_detachment_id => dst, p_reason => 'roving');
    end if;
  elsif v_mcdo = 'src mark moved' and v_src_cls in ('franchise', 'roving') then
    perform invalidate_mcdo_sends(p_detachment_id => dst, p_reason => case when v_src_cls = 'franchise' then 'franchise' else 'roving' end);
  end if;

  -- sa_inspections (four tables): a src visit whose twin is live at dst is trashed (recorded); then every row moves. A twin is exactly what the live guards refuse
  -- (a NULL never matches, as in a unique index): a det table's own index uq_<table>_sa_visit_once (sa_id, detachment_id, visit_date, time_in, time_out) sees only its own table;
  -- the SP indexes plus enforce_sp_inspection_store_client (20270102100100, cross-form) see BOTH SP tables for one (sa_id, store_id, visit_date, start_time, end_time).
  -- A det visit is never a twin of an SP visit, nor of the other det form.
  for v_tbl, v_cond in
    select * from (values
      ('sa_inspections_det', 'detachment_id|time_in|time_out'), ('sa_inspections_planet_sports_det', 'detachment_id|time_in|time_out'),
      ('sa_inspections_sp', 'store_id|start_time|end_time'), ('sa_inspections_planet_sports_sp', 'store_id|start_time|end_time')) t(tbl, cols)
  loop
    if split_part(v_cond, '|', 1) = 'detachment_id' then
      v_dstset := format('select sa_id, visit_date, time_in as t1, time_out as t2 from public.%I where detachment_id = $2 and deleted_at is null and visit_date is not null', v_tbl);
    else
      v_dstset := 'select sa_id, visit_date, start_time as t1, end_time as t2 from public.sa_inspections_sp where store_id = $2 and deleted_at is null and visit_date is not null'
        || ' union all select sa_id, visit_date, start_time, end_time from public.sa_inspections_planet_sports_sp where store_id = $2 and deleted_at is null and visit_date is not null';
    end if;
    execute format($f$insert into public.detachment_merge_rows (merge_id, table_name, action, row_id, row)
        select $3, %1$L, 'trashed', s.id::text, to_jsonb(s) from public.%1$I s
         where s.%2$I = $1 and s.deleted_at is null and s.visit_date is not null
           and exists (select 1 from (%5$s) x where x.sa_id = s.sa_id and x.visit_date = s.visit_date and x.t1 = s.%3$I and x.t2 = s.%4$I)$f$,
      v_tbl, split_part(v_cond, '|', 1), split_part(v_cond, '|', 2), split_part(v_cond, '|', 3), v_dstset) using src, dst, v_merge;
    execute format($f$update public.%1$I s set deleted_at = now()
         where s.%2$I = $1 and s.deleted_at is null and s.visit_date is not null
           and exists (select 1 from (%5$s) x where x.sa_id = s.sa_id and x.visit_date = s.visit_date and x.t1 = s.%3$I and x.t2 = s.%4$I)$f$,
      v_tbl, split_part(v_cond, '|', 1), split_part(v_cond, '|', 2), split_part(v_cond, '|', 3), v_dstset) using src, dst;
  end loop;
  UPDATE sa_inspections_det                SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_inspections_planet_sports_det  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_inspections_sp                 SET store_id = dst WHERE store_id = src;
  UPDATE sa_inspections_planet_sports_sp   SET store_id = dst WHERE store_id = src;

  -- master_sheet_differences: an open src difference whose projected key is already open at dst is resolved first (recorded); then every row moves. The key compares
  -- coalesce(sheet_row_id, '') as the open-key index does (R1-B17)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'master_sheet_differences', 'before_update', s.id::text, to_jsonb(s) from master_sheet_differences s
     where s.detachment_id = src and s.resolved_at is null
       and exists (select 1 from master_sheet_differences x where x.detachment_id = dst and x.resolved_at is null
                    and coalesce(x.sheet_row_id, '') = coalesce(s.sheet_row_id, '') and x.kind = s.kind and x.field = s.field);
  update master_sheet_differences s set resolved_at = now()
   where s.detachment_id = src and s.resolved_at is null
     and exists (select 1 from master_sheet_differences x where x.detachment_id = dst and x.resolved_at is null
                  and coalesce(x.sheet_row_id, '') = coalesce(s.sheet_row_id, '') and x.kind = s.kind and x.field = s.field);
  UPDATE master_sheet_differences SET detachment_id = dst WHERE detachment_id = src;

  -- DAR hours ownership: dst's is unchanged; src's history is recorded, then dropped (the cascade would do it)
  insert into detachment_merge_rows (merge_id, table_name, action, row_id, row)
    select v_merge, 'detachment_dar_hours_history', 'deleted', h.id::text, to_jsonb(h) from detachment_dar_hours_history h where h.detachment_id = src;
  delete from detachment_dar_hours_history where detachment_id = src;

  update detachment_merges m
     set summary = jsonb_build_object(
           'recorded', coalesce((select jsonb_object_agg(x.t, x.n) from (select table_name as t, count(*) as n from detachment_merge_rows where merge_id = v_merge group by table_name) x), '{}'::jsonb),
           'mcdo_mark', v_mcdo)
   where m.id = v_merge;

  DELETE FROM detachments WHERE id = src;
END $function$;
-- SECURITY DEFINER: closed to every session role, open to service_role only (the same ACL 20261014100000 / 20270105110100 left it with)
revoke execute on function public.merge_detachment(uuid, uuid) from public, anon, authenticated;
grant execute on function public.merge_detachment(uuid, uuid) to service_role;

-- 4. Postconditions: the catalog proves the ACL, the body, the tables' grants and the trigger order ------------------------------------------------------------------
do $post$
declare
  v_problems text[] := '{}';
begin
  if has_function_privilege('authenticated', 'public.merge_detachment(uuid,uuid)', 'EXECUTE') or has_function_privilege('anon', 'public.merge_detachment(uuid,uuid)', 'EXECUTE') then
    v_problems := array_append(v_problems, 'merge_detachment is executable by a session role');
  end if;
  if not has_function_privilege('service_role', 'public.merge_detachment(uuid,uuid)', 'EXECUTE') then
    v_problems := array_append(v_problems, 'merge_detachment lost its service_role grant');
  end if;
  if not (select p.prosecdef from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure) then
    v_problems := array_append(v_problems, 'merge_detachment is not SECURITY DEFINER');
  end if;
  if (select p.proconfig @> array['search_path=public, extensions, pg_temp'] from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure) is not true then
    v_problems := array_append(v_problems, 'merge_detachment lost its search_path');
  end if;
  if (select p.prosrc from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure) not like '%detachment_merge_rows%' then
    v_problems := array_append(v_problems, 'merge_detachment is not the restated body');
  end if;
  if has_table_privilege('authenticated', 'public.detachment_merge_rows', 'SELECT') or has_table_privilege('anon', 'public.detachment_merge_rows', 'SELECT')
     or not has_table_privilege('service_role', 'public.detachment_merge_rows', 'SELECT') then
    v_problems := array_append(v_problems, 'detachment_merge_rows grants are wrong');
  end if;
  if has_table_privilege('authenticated', 'public.detachment_merges', 'INSERT, UPDATE, DELETE') or has_table_privilege('service_role', 'public.detachment_merges', 'INSERT, UPDATE, DELETE')
     or has_table_privilege('service_role', 'public.detachment_merge_rows', 'INSERT, UPDATE, DELETE') or has_table_privilege('anon', 'public.detachment_merges', 'SELECT') then
    v_problems := array_append(v_problems, 'a merge-record table has a session-role write grant or an anon read grant');
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.sa_territory_proposal_rows'::regclass and t.tgname = 'sa_territory_proposal_rows_aa_merge_mark' and not t.tgisinternal)
     or 'sa_territory_proposal_rows_aa_merge_mark' >= 'sa_territory_proposal_rows_guard_row' then
    v_problems := array_append(v_problems, 'the territory mark trigger is missing or does not sort before the guard');
  end if;
  if (select p.prosrc from pg_proc p where p.oid = 'public.sa_territory_rows_guard()'::regprocedure) not like '%ew.merge_mark%' then
    v_problems := array_append(v_problems, 'sa_territory_rows_guard is not the restated body');
  end if;
  if (select p.prosrc from pg_proc p where p.oid = 'public.dar_record_claim_clash(uuid,date,uuid,uuid,text,text,timestamptz,timestamptz,uuid,text)'::regprocedure) not like '%FOR KEY SHARE%'
     or not (select p.prosecdef from pg_proc p where p.oid = 'public.dar_record_claim_clash(uuid,date,uuid,uuid,text,text,timestamptz,timestamptz,uuid,text)'::regprocedure)
     or (select p.proconfig @> array['search_path=public, pg_temp'] from pg_proc p where p.oid = 'public.dar_record_claim_clash(uuid,date,uuid,uuid,text,text,timestamptz,timestamptz,uuid,text)'::regprocedure) is not true then
    v_problems := array_append(v_problems, 'dar_record_claim_clash is not the restated body');
  end if;
  if has_function_privilege('authenticated', 'public.dar_record_claim_clash(uuid,date,uuid,uuid,text,text,timestamptz,timestamptz,uuid,text)', 'EXECUTE')
     or has_function_privilege('anon', 'public.dar_record_claim_clash(uuid,date,uuid,uuid,text,text,timestamptz,timestamptz,uuid,text)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.dar_record_claim_clash(uuid,date,uuid,uuid,text,text,timestamptz,timestamptz,uuid,text)', 'EXECUTE') then
    v_problems := array_append(v_problems, 'dar_record_claim_clash lost its service_role-only grant');
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.detachment_post_proposal_items'::regclass and t.tgname = 'detachment_post_proposal_items_bump_parent' and not t.tgisinternal)
     or not (select p.prosecdef from pg_proc p where p.oid = 'public.post_proposal_items_bump_parent()'::regprocedure)
     or has_function_privilege('authenticated', 'public.post_proposal_items_bump_parent()', 'EXECUTE') or has_function_privilege('anon', 'public.post_proposal_items_bump_parent()', 'EXECUTE') then
    v_problems := array_append(v_problems, 'the draft-version bump trigger is missing or its function is executable by a session role');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'merge_detachment_keeps_history postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
