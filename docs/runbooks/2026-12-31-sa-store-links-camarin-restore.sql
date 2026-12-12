-- docs/runbooks/2026-12-31-sa-store-links-camarin-restore.sql
-- Migration 20261231100200 (9 store -> detachment links + removal of the duplicate store 'Primark Camarin'): the reviewed, trigger-aware RESTORE.
-- OWNER-RUN ONLY, on the owner's separate go (AskUserQuestion), always dry-run first inside begin ... rollback. Never replace the unlink by a bare
-- `update stores set detachment_id = null`: sync_sa_store_assignments_on_store_change DELETES every assignment of the store held by an SA of the old
-- detachment, including an assignment that existed BEFORE the migration (an SA who already had the store AND supervises the target detachment).
--
-- INPUT: a PRE-APPLY snapshot the controller exports read-only from production right before the migration (this script cannot know production's
-- column values), passed as ONE session setting so it works through any SQL runner:
--
--   begin;
--   select set_config('app.sa_links_manifest', '<the manifest JSON, one line>', true);
--   <this whole file>
--   rollback;   -- dry run; replace by `commit;` only after the owner's go
--
-- MANIFEST SHAPE (every key required):
--   { "sa_store_assignments": [ <to_jsonb(row)> ... ],   -- EVERY pre-apply assignment row of the 9 linked stores (store ids: the pair list below)
--     "duplicate_store":      <to_jsonb(row)>,            -- the whole stores row of 76bbbac7-c340-4e74-9705-cbc59cd47591
--     "duplicate_assignments":[ <to_jsonb(row)> ... ] }   -- every sa_store_assignments row of that store (1 row on 2026-11-24)
--
-- WHAT IT DOES (one transaction; touches only the 9 listed stores' links and assignments, and re-creates the duplicate):
--   0. serialize with supervisor writes (the same two advisory locks, in the same order, as the migration and the sibling territory restore) and lock
--      the nine stores until commit; then refuse, changing nothing, a manifest whose SA is not the one pinned for its store (same keyed SA fingerprints as the migration: md5(store id || ':' || assignment row id || ':' || SA id)) or that is incomplete (a store of the 9 without exactly one assignment, a
--      duplicate_assignments without exactly one row, a duplicate_assignments row on another store) or a store still linked whose live assignments differ from snapshot + the
--      target detachment's current Security Assistants (an access change since the apply: reconcile it by hand, the snapshot must not silently
--      override it);
--   1. unlink each of the 9 stores that is STILL linked to the detachment of its pair (a store since moved elsewhere is never touched);
--   2. for the stores unlinked in step 1 only: re-insert every manifest assignment now missing, then delete every assignment that is not in the manifest
--      (the SAs the link trigger added). The assignment rows the unlink trigger removed are re-inserted WITH their original row ids
--      (the manifest's id column): the apply's identity check keys on the row id, so a row with a new id would be refused by a re-apply. An assignment
--      row that survives the unlink (e.g. one re-added by hand after the apply) keeps the id it has; in that case a later re-apply of the migration
--      refuses (fail-closed) until the row id is reconciled;
--   3. re-insert the duplicate store row and its assignment rows from the snapshot, unless a store with that id already exists (then step 3 is skipped);
--   4. postconditions, raise otherwise.
-- IDEMPOTENT: a second run changes nothing.
do $r$
declare
  m jsonb := nullif(current_setting('app.sa_links_manifest', true), '')::jsonb;
  c_dup constant uuid := '76bbbac7-c340-4e74-9705-cbc59cd47591';
  c_dup_sa_fp constant text := '6b46bfbe25bda68bcdba33fc8f2e7857';   -- keyed fingerprint md5(duplicate store id || ':' || assignment row id || ':' || SA id) of the duplicate's pinned SA row (as in the migration)
  v_unlinked int;
  v_added int;
  v_removed int;
  v_dup int := 0;
begin
  perform set_config('lock_timeout', '5s', true);
  perform pg_advisory_xact_lock(hashtext('store_group_renumber'));
  perform pg_advisory_xact_lock(hashtext('sa_territory_write'));
  -- Lock order as in the migration: advisory keys, then the stores table, then the assignments table, then row locks.
  lock table public.stores in share row exclusive mode;
  -- Keep the assignment rows still from the drift check to commit (as the migration does): a direct write cannot land between check and writes.
  lock table public.sa_store_assignments in share row exclusive mode;
  if m is null or jsonb_typeof(m -> 'sa_store_assignments') is distinct from 'array'
     or jsonb_typeof(m -> 'duplicate_store') is distinct from 'object'
     or jsonb_typeof(m -> 'duplicate_assignments') is distinct from 'array' then
    raise exception 'sa_links_restore: the manifest setting app.sa_links_manifest is missing or malformed, nothing changed';
  end if;
  if (m -> 'duplicate_store' ->> 'id')::uuid is distinct from c_dup then
    raise exception 'sa_links_restore: the manifest duplicate_store is not the expected store, nothing changed';
  end if;
  if jsonb_array_length(m -> 'duplicate_assignments') <> 1 then
    raise exception 'sa_links_restore: the manifest duplicate_assignments does not have exactly one row (the duplicate had one SA row), nothing changed';
  end if;
  if exists (select 1 from jsonb_array_elements(m -> 'duplicate_assignments') e where (e ->> 'store_id')::uuid is distinct from c_dup) then
    raise exception 'sa_links_restore: a manifest duplicate_assignments row is not on the duplicate store, nothing changed';
  end if;

  if exists (select 1 from jsonb_array_elements(m -> 'duplicate_assignments') e where md5(c_dup::text || ':' || (e ->> 'id') || ':' || (e ->> 'sa_id')) is distinct from c_dup_sa_fp) then
    raise exception 'sa_links_restore: a manifest duplicate_assignments row is not the expected SA of the duplicate, nothing changed';
  end if;

  create temp table _r_pairs (store_id uuid primary key, detachment_id uuid not null, sa_fp text not null) on commit drop;   -- sa_fp: keyed fingerprint md5(store id || ':' || assignment row id || ':' || SA id) of the pinned SA row of the store (as in the migration)
  insert into _r_pairs (store_id, detachment_id, sa_fp) values
    ('841bf852-7ae2-4fc9-b92c-9d0bbd493296', 'd2f10111-6456-4778-b7a4-e6b771f5ec6e', '1d6221807d51b764ca98632016848182'),
    ('70605a01-90f0-47b4-a02f-ccc51dc384c4', 'ed69a316-f9d5-48c0-a839-e0d957c0dd03', '71fcc2e3d5e8e9d030f8e84e957899e3'),
    ('e2936854-86f6-4f7e-9e97-599bf2a29f8a', 'd5a9b961-f8b0-4ce9-bf22-b01f58fd52a8', '4afb7151e950ba54bfe5e14a6996ab47'),
    ('50a6c8cd-45e1-42aa-a5d2-911cf0a02ea0', '181800a5-53c5-495f-9740-93f0bb7e4577', '6ce8825334286ce7659748f2a3247d5a'),
    ('7583a699-7501-4067-adcb-a30cb48773e9', 'bc3308a8-ebd2-4dc4-b09f-67b3e298db24', '689de0e694c7b39033c08eefd57f0c6a'),
    ('ea8d06fd-ba43-4b9c-999f-1026b65c7dfb', '690be673-df1a-4356-a4ae-6e9e5752c76f', '2335e128fd5fc72185a0261581550d92'),
    ('f02f5547-9a29-465c-ba44-f3af19adc77f', 'b1edf978-8e47-488f-8f52-6a61b7b906b5', '04fa83a51d6bde066bb0edf130e899c9'),
    ('f474974e-a8c5-4f9c-a85b-9e498d32e995', '3b1b636d-4cde-49bb-a9e9-d9924b5d16da', '090d5495e0b10254e1f548ed69a34c2c'),
    ('5b315032-b072-4e4e-8627-63c532e3a101', '1a194b18-9951-4ad8-addb-a75e4df15a74', '457aa9c28cdbb81b0771c670062c1b62');
  -- Hold the nine stores from here to commit: the drift check below and the unlink must see the same linked stores.
  perform 1 from public.stores s join _r_pairs p on p.store_id = s.id order by s.id for update of s;
  create temp table _r_assign (row_id uuid not null, sa_id uuid not null, store_id uuid not null, primary key (sa_id, store_id)) on commit drop;
  insert into _r_assign (row_id, sa_id, store_id)
    select (e ->> 'id')::uuid, (e ->> 'sa_id')::uuid, (e ->> 'store_id')::uuid from jsonb_array_elements(m -> 'sa_store_assignments') e;
  if exists (select 1 from _r_assign a where not exists (select 1 from _r_pairs p where p.store_id = a.store_id)) then
    raise exception 'sa_links_restore: the manifest carries an assignment of a store outside the 9, nothing changed';
  end if;
  -- Every store of the 9 had exactly one SA row before the apply (the migration enforces it): any other count in the manifest is a truncated or
  -- padded export, and the restore would strip the unexported rows and still pass its own set comparison.
  if exists (select 1 from _r_pairs p where (select count(*) from _r_assign a where a.store_id = p.store_id) <> 1) then
    raise exception 'sa_links_restore: the manifest does not have exactly one assignment for each of the 9 stores, nothing changed';
  end if;
  -- Identity: each manifest row must be the SA the migration pinned for that store (a snapshot of another person is refused before any write).
  if exists (select 1 from _r_assign a join _r_pairs p on p.store_id = a.store_id where md5(a.store_id::text || ':' || a.row_id::text || ':' || a.sa_id::text) <> p.sa_fp) then
    raise exception 'sa_links_restore: a manifest assignment is not the expected SA of its store, nothing changed';
  end if;
  -- Access drift since the apply: a store still linked to its pair must hold exactly the snapshot plus the target detachment's current Security
  -- Assistants (what the link trigger produced). Anything else (e.g. a supervisor removed since, whose assignment the mirror trigger revoked) is an
  -- access decision made after the snapshot: abort for reconciliation instead of re-granting it.
  if exists (
    select 1
      from _r_pairs p
      join public.stores s on s.id = p.store_id and s.detachment_id = p.detachment_id
     where exists (
             (select a.sa_id from _r_assign a where a.store_id = p.store_id
              union
              select ds.employee_id from public.detachment_supervisors ds where ds.detachment_id = p.detachment_id and ds.position = 'Security Assistant')
             except select x.sa_id from public.sa_store_assignments x where x.store_id = p.store_id)
        or exists (
             select x.sa_id from public.sa_store_assignments x where x.store_id = p.store_id
             except
             (select a.sa_id from _r_assign a where a.store_id = p.store_id
              union
              select ds.employee_id from public.detachment_supervisors ds where ds.detachment_id = p.detachment_id and ds.position = 'Security Assistant'))) then
    raise exception 'sa_links_restore: the live assignments of a linked store differ from the expected post-apply state, reconcile first, nothing changed';
  end if;

  -- 1. unlink (only a store still linked to its pair's detachment); the ids unlinked here are the only stores steps 2 touches.
  create temp table _r_unlinked (store_id uuid primary key) on commit drop;
  with u as (
    update public.stores s set detachment_id = null
      from _r_pairs p
     where s.id = p.store_id and s.detachment_id = p.detachment_id
    returning s.id)
  insert into _r_unlinked select id from u;
  select count(*) into v_unlinked from _r_unlinked;

  -- 2. re-add what the unlink trigger removed, then remove what the link trigger added (those stores only).
  insert into public.sa_store_assignments (id, sa_id, store_id)
    select a.row_id, a.sa_id, a.store_id from _r_assign a join _r_unlinked u on u.store_id = a.store_id
    on conflict (sa_id, store_id) do nothing;
  get diagnostics v_added = row_count;
  delete from public.sa_store_assignments x
   using _r_unlinked u
   where x.store_id = u.store_id
     and not exists (select 1 from _r_assign a where a.sa_id = x.sa_id and a.store_id = x.store_id);
  get diagnostics v_removed = row_count;

  -- 3. the duplicate store and its assignments, from the snapshot.
  if not exists (select 1 from public.stores where id = c_dup) then
    insert into public.stores select (jsonb_populate_record(null::public.stores, m -> 'duplicate_store')).*;
    insert into public.sa_store_assignments
      select (jsonb_populate_record(null::public.sa_store_assignments, e)).* from jsonb_array_elements(m -> 'duplicate_assignments') e
      on conflict do nothing;
    v_dup := 1;
  end if;

  -- 4. postconditions.
  if exists (select 1 from public.stores s join _r_unlinked u on u.store_id = s.id where s.detachment_id is not null) then
    raise exception 'sa_links_restore: an unlinked store is still linked';
  end if;
  if exists (select 1 from _r_assign a join _r_unlinked u on u.store_id = a.store_id
              where not exists (select 1 from public.sa_store_assignments x where x.sa_id = a.sa_id and x.store_id = a.store_id))
     or exists (select 1 from public.sa_store_assignments x join _r_unlinked u on u.store_id = x.store_id
                 where not exists (select 1 from _r_assign a where a.sa_id = x.sa_id and a.store_id = x.store_id)) then
    raise exception 'sa_links_restore: the assignment set of an unlinked store differs from the manifest';
  end if;
  if not exists (select 1 from public.stores where id = c_dup) then
    raise exception 'sa_links_restore: the duplicate store is not back';
  end if;
  raise notice 'sa_links_restore: stores unlinked=% assignments re-added=% removed=% duplicate re-created=%', v_unlinked, v_added, v_removed, v_dup;
end
$r$;
