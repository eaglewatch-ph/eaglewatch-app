-- docs/runbooks/2026-12-19-pr-b-store-links-restore.sql
-- PR B, migration B (20261219100100): the reviewed, trigger-aware RESTORE of the store -> detachment links. OWNER-RUN ONLY, on the owner's separate go
-- (AskUserQuestion), always dry-run first inside begin ... rollback. Never replace it with a bare `update stores set detachment_id = null`:
-- sync_sa_store_assignments_on_store_change DELETES every assignment of the store held by an SA of the old detachment, including an assignment that
-- existed BEFORE migration B (an SA who already had the orphan store AND supervises the target detachment).
--
-- INPUT: the pre-change manifest (exported read-only from production before the apply, saved as ~/claude-notes/handoffs/pr-b-migration-b-manifest.json),
-- passed as ONE session setting so the script has no psql variables and works through any SQL runner:
--
--   begin;
--   select set_config('app.pr_b_manifest', '<the manifest JSON, one line>', true);
--   <this whole file>
--   rollback;   -- dry run; replace by `commit;` only after the owner's go
--
-- MANIFEST SHAPE (only `stores` and `sa_store_assignments` are read; `detachment_supervisors` is informational, kept for the reviewer):
--   { "stores":                [ { "id": "<store uuid>", "detachment_id": null | "<uuid>" }, ... ],          -- the pre-B stores.detachment_id
--     "sa_store_assignments":   [ { "sa_id": "<employee uuid>", "store_id": "<store uuid>" }, ... ],          -- EVERY pre-B assignment row of those stores
--     "detachment_supervisors": [ { "employee_id": "...", "detachment_id": "...", "position": "..." }, ... ] }
--
-- WHAT IT DOES (one statement block, one transaction, read-only on everything except `stores` and `sa_store_assignments` of the LISTED stores):
--   1. set each listed store's detachment_id back to its manifest value (the link trigger then deletes the old detachment's SAs from the store);
--   2. re-insert every manifest assignment of the listed stores that is now missing (on conflict do nothing);
--      This restores the assignment SET (sa_id, store_id): set-equal to the manifest, NOT row-identical (the id and created_at of a row the link trigger deleted are
--      not restored; the re-inserted row gets a new id and created_at).
--   3. delete every assignment of the listed stores that is NOT in the manifest (the ones migration B's link added);
--   4. postcondition: each listed store's assignment set equals the manifest's EXACTLY and its detachment_id equals the manifest's; raise otherwise.
-- IDEMPOTENT: a second run changes nothing. Any store not listed in the manifest is never touched.
do $r$
declare
  m jsonb := nullif(current_setting('app.pr_b_manifest', true), '')::jsonb;
  v_n int;
  v_found int;
  v_unlinked int;
  v_added int;
  v_removed int;
begin
  if m is null or jsonb_typeof(m -> 'stores') is distinct from 'array' or jsonb_typeof(m -> 'sa_store_assignments') is distinct from 'array' then
    raise exception 'pr_b_restore: the manifest setting app.pr_b_manifest is missing or malformed, nothing changed';
  end if;

  create temp table _r_stores (id uuid primary key, old_detachment_id uuid) on commit drop;
  create temp table _r_assign (sa_id uuid not null, store_id uuid not null, primary key (sa_id, store_id)) on commit drop;
  insert into _r_stores (id, old_detachment_id)
    select (e ->> 'id')::uuid, (e ->> 'detachment_id')::uuid from jsonb_array_elements(m -> 'stores') e;
  insert into _r_assign (sa_id, store_id)
    select (e ->> 'sa_id')::uuid, (e ->> 'store_id')::uuid from jsonb_array_elements(m -> 'sa_store_assignments') e;

  select count(*) into v_n from _r_stores;
  if v_n = 0 then raise exception 'pr_b_restore: the manifest lists no stores, nothing changed'; end if;
  select count(*) into v_found from public.stores s join _r_stores r on r.id = s.id;
  if v_found <> v_n then raise exception 'pr_b_restore: % of % listed stores exist, nothing changed', v_found, v_n; end if;
  if exists (select 1 from _r_assign a where not exists (select 1 from _r_stores r where r.id = a.store_id)) then
    raise exception 'pr_b_restore: the manifest carries an assignment of an unlisted store, nothing changed';
  end if;

  -- 1. unlink (only stores whose detachment differs from the manifest; a store already restored is skipped, which is what makes a second run a no-op).
  update public.stores s set detachment_id = r.old_detachment_id
    from _r_stores r
   where s.id = r.id and s.detachment_id is distinct from r.old_detachment_id;
  get diagnostics v_unlinked = row_count;

  -- 2. re-add what the unlink trigger removed.
  insert into public.sa_store_assignments (sa_id, store_id)
    select a.sa_id, a.store_id from _r_assign a
    on conflict (sa_id, store_id) do nothing;
  get diagnostics v_added = row_count;

  -- 3. remove what the link added.
  delete from public.sa_store_assignments x
   using _r_stores r
   where x.store_id = r.id
     and not exists (select 1 from _r_assign a where a.sa_id = x.sa_id and a.store_id = x.store_id);
  get diagnostics v_removed = row_count;

  -- 4. postconditions (set equality in both directions).
  if exists (select 1 from public.stores s join _r_stores r on r.id = s.id where s.detachment_id is distinct from r.old_detachment_id) then
    raise exception 'pr_b_restore: a listed store is not back at its manifest detachment';
  end if;
  if exists (select 1 from _r_assign a where not exists (select 1 from public.sa_store_assignments x where x.sa_id = a.sa_id and x.store_id = a.store_id))
     or exists (select 1 from public.sa_store_assignments x join _r_stores r on r.id = x.store_id
                 where not exists (select 1 from _r_assign a where a.sa_id = x.sa_id and a.store_id = x.store_id)) then
    raise exception 'pr_b_restore: the assignment set of a listed store differs from the manifest';
  end if;
  raise notice 'pr_b_restore: stores unlinked=% assignments re-added=% removed=% (of % stores)', v_unlinked, v_added, v_removed, v_n;
end
$r$;
