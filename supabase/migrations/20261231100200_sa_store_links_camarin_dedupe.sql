-- supabase/migrations/20261231100200_sa_store_links_camarin_dedupe.sql
-- SA store-links follow-up (item 24 remainder + the Camarin duplicate). PROD-KEYED DATA: every id below is a production row id read once by a
-- read-only SELECT (owner picks 2026-11-23, re-checked read-only 2026-11-24). Off production nothing matches, both blocks NOTICE-skip and the
-- replay stays green. Same three-state shape as block 2 of 20261219100100_mcdo_guiguinto_retag_and_store_links.sql: ORIGINAL -> repair,
-- COMPLETED -> verify and return with no write, anything else -> RAISE a fixed, data-free message and change nothing.
--
--   1. Nine owner-approved store -> detachment links (all stores active, detachment_id NULL, one SA each, same client as the detachment where both
--      have one; every target detachment has no store linked). Owner rule 2026-11-17: the 10 "(Unguarded)" / "(Franchise)" stores stay unlinked;
--      owner rule: one store per detachment (so a store OUTSIDE the list already linked to a target detachment aborts).
--        Ayala Fairview Terraces -> McDo Ayala Terraces; Deparo -> McDo Primark Deparo; Primark Macabebe -> Mcdo Macabebe Pampanga;
--        Roving Intersection & Angeles One -> McDo Roving (Region 3) - Angeles & Sto. Rosario One; Roving Rob Nova / Lagro -> McDo Roving (NCR) -
--        Lagro, Rob Nova (these five detachments are terminated); Mactan Newtown -> Planet Sports Mactan Newtown Cebu; Planet Sports Cotabato ->
--        Planet Sports Cotabato (KCC Mall); Planet Sports Pavia Iloilo -> Planet Sports Robinsons Pavia Iloilo; Planet Sports Robinsons Galleria
--        Cebu -> Planet Sports Galleria Cebu (single_post).
--   2. Remove the duplicate store 'Primark Camarin' (76bbbac7-...). Owner 2026-11-23: "there should only be one 621 McDo Primark Camarin"; the real
--      store is 'McDo Primark Camarin' (14116239-..., detachment cf0d1ffa-...). The separate store 'Camarin' (775473c0-...) is NOT touched.
--      Read-only on production 2026-11-24: the duplicate is active, detachment_id NULL, same client as the real store, and every foreign key to
--      public.stores has 0 rows for it except sa_store_assignments (1 row, an SA already assigned to the real store). The block re-proves all
--      of that at run time, and finds the referencing tables from pg_constraint (not a fixed list), so a table added later is covered.
--      The duplicate's one sa_store_assignments row is deleted explicitly (its FK is ON DELETE CASCADE anyway), then the store row.
--
-- Triggers on public.stores (re-verified in the repo's migrations on main 1b052a24d; Triggers are NOT disabled anywhere):
--   UPDATE of detachment_id (block 1):
--     - trg_sync_sa_store_assignments_store (sync_sa_store_assignments_on_store_change, 20260513004000): on a NULL -> detachment change it adds the new
--       detachment's Security Assistants (detachment_supervisors) as sa_store_assignments rows of the store (ON CONFLICT DO NOTHING). It would DELETE the
--       old detachment's SAs on a later detachment change: see the restore runbook;
--     - trg_stores_resync_uir_client_id (stores_resync_uir_client_id, 20261008150200): re-stamps guard_uirs.client_id of the store's UIRs.
--   DELETE (block 2): no row trigger on public.stores fires on DELETE in the repo's migrations (both triggers above are INSERT/UPDATE only); deleting
--     the store cascades to sa_store_assignments (the block deletes those rows first, so it counts them), and no other table references it (checked above).
--   Open PR #2509 adds a stores_mcdo_post_move trigger on stores. Whichever lands first, these UPDATE / DELETE statements simply fire the live
--   triggers; no code change here is needed for that.
--
-- SA IDENTITY: each approved store (and the duplicate) carries a keyed fingerprint of its expected SA assignment,
-- md5(store id || ':' || assignment row id || ':' || SA id), as a prod-keyed constant (read-only SELECT, one row each; the constants are fingerprints,
-- not employee ids, because this tree is published). The assignment row's own id is in no file, so the value cannot be reversed with employee ids
-- found elsewhere in the tree, and it differs per store even for one person. The migration raises unless a store's assignment set is exactly that
-- one SA, and the restore refuses a manifest row for another SA; both take a share row exclusive lock on public.sa_store_assignments so a direct write cannot land between the check and the link trigger.
--
-- ROLLBACK: no automatic one. Restore from the pre-apply snapshot the controller takes: docs/runbooks/2026-12-31-sa-store-links-camarin-restore.sql.

-- replay-ok: both blocks return early (notice) when none of their prod-keyed rows exist, before any positive-count assertion runs; the delete's `v_rows <> 1` is reached only with the duplicate present.
set local lock_timeout = '5s';

-- ============================================================================================================================================
-- 1. Nine owner-approved store -> detachment links
-- ============================================================================================================================================
do $b$
declare
  v_n        int;
  v_present  int;
  v_orig     int;
  v_done     int;
  v_rows     int;
begin
  -- Serialize with every writer that can change what the checks below read. The two advisory keys are the ones every detachment_supervisors
  -- statement takes (20261121110000), in the same order, so a supervisor change cannot slip between the link and its mirror trigger; the stores
  -- lock keeps an outside store from being linked to a target, or an approved store from being deactivated, between the checks and the update.
  perform pg_advisory_xact_lock(hashtext('store_group_renumber'));
  perform pg_advisory_xact_lock(hashtext('sa_territory_write'));
  lock table public.stores in share row exclusive mode;
  -- The assignment table is locked too: the identity check below must hold through the link trigger's writes (a direct admin-tier or SQL write to an
  -- unlinked store's assignments is not covered by the advisory keys).
  lock table public.sa_store_assignments in share row exclusive mode;
  drop table if exists pg_temp._sl_store_links;
  create temp table _sl_store_links (store_id uuid primary key, detachment_id uuid not null, sa_fp text not null) on commit drop;
  insert into _sl_store_links (store_id, detachment_id, sa_fp) values
    ('841bf852-7ae2-4fc9-b92c-9d0bbd493296', 'd2f10111-6456-4778-b7a4-e6b771f5ec6e', '1d6221807d51b764ca98632016848182'),   -- 1 Ayala Fairview Terraces -> McDo Ayala Terraces (terminated)
    ('70605a01-90f0-47b4-a02f-ccc51dc384c4', 'ed69a316-f9d5-48c0-a839-e0d957c0dd03', '71fcc2e3d5e8e9d030f8e84e957899e3'),   -- 2 Deparo -> McDo Primark Deparo (terminated)
    ('e2936854-86f6-4f7e-9e97-599bf2a29f8a', 'd5a9b961-f8b0-4ce9-bf22-b01f58fd52a8', '4afb7151e950ba54bfe5e14a6996ab47'),   -- 3 Primark Macabebe -> Mcdo Macabebe Pampanga (terminated)
    ('50a6c8cd-45e1-42aa-a5d2-911cf0a02ea0', '181800a5-53c5-495f-9740-93f0bb7e4577', '6ce8825334286ce7659748f2a3247d5a'),   -- 4 Roving Intersection & Angeles One -> McDo Roving (Region 3) (terminated)
    ('7583a699-7501-4067-adcb-a30cb48773e9', 'bc3308a8-ebd2-4dc4-b09f-67b3e298db24', '689de0e694c7b39033c08eefd57f0c6a'),   -- 5 Roving Rob Nova / Lagro -> McDo Roving (NCR) - Lagro, Rob Nova (terminated)
    ('ea8d06fd-ba43-4b9c-999f-1026b65c7dfb', '690be673-df1a-4356-a4ae-6e9e5752c76f', '2335e128fd5fc72185a0261581550d92'),   -- 6 Mactan Newtown -> Planet Sports Mactan Newtown Cebu (single_post)
    ('f02f5547-9a29-465c-ba44-f3af19adc77f', 'b1edf978-8e47-488f-8f52-6a61b7b906b5', '04fa83a51d6bde066bb0edf130e899c9'),   -- 7 Planet Sports Cotabato -> Planet Sports Cotabato (KCC Mall) (single_post)
    ('f474974e-a8c5-4f9c-a85b-9e498d32e995', '3b1b636d-4cde-49bb-a9e9-d9924b5d16da', '090d5495e0b10254e1f548ed69a34c2c'),   -- 8 Planet Sports Pavia Iloilo -> Planet Sports Robinsons Pavia Iloilo (single_post)
    ('5b315032-b072-4e4e-8627-63c532e3a101', '1a194b18-9951-4ad8-addb-a75e4df15a74', '457aa9c28cdbb81b0771c670062c1b62');   -- 9 Planet Sports Robinsons Galleria Cebu -> Planet Sports Galleria Cebu (single_post)

  select count(*) into v_n from _sl_store_links;
  -- A name-only update of a target detachment takes none of the locks above: hold the target rows until commit so a rename (e.g. a '(Franchise)'
  -- marker) cannot land between the marker check and the link.
  perform 1 from public.detachments d join _sl_store_links l on l.detachment_id = d.id order by d.id for update of d;
  select count(*) into v_present from public.stores s join _sl_store_links l on l.store_id = s.id;
  if v_present = 0 then
    raise notice 'sa_store_links: none of the approved stores exist here, not the production database, skipping';
    return;
  end if;
  if v_present <> v_n then
    raise exception 'sa_store_links: % of % approved stores exist, nothing changed', v_present, v_n;
  end if;
  if (select count(distinct detachment_id) from _sl_store_links) <> v_n then
    raise exception 'sa_store_links: a detachment appears twice in the approved list, nothing changed';
  end if;
  if (select count(*) from public.detachments d join _sl_store_links l on l.detachment_id = d.id) <> v_n then
    raise exception 'sa_store_links: an approved detachment does not exist, nothing changed';
  end if;
  -- COMPLETED first: a fully applied database is a clean no-op on rerun, whatever other rows have linked to a target detachment since.
  select count(*) filter (where s.detachment_id is null),
         count(*) filter (where s.detachment_id = l.detachment_id)
    into v_orig, v_done
    from public.stores s join _sl_store_links l on l.store_id = s.id;
  if v_done = v_n then
    raise notice 'sa_store_links: already completed (% stores linked), nothing to do', v_n;
    return;
  end if;
  -- One store per detachment: any store OUTSIDE the mapping already pointing at a target detachment.
  if exists (select 1 from public.stores s join _sl_store_links l on l.detachment_id = s.detachment_id where s.id not in (select store_id from _sl_store_links)) then
    raise exception 'sa_store_links: a store outside the approved list is already linked to a target detachment, nothing changed';
  end if;
  -- (Unguarded) / (Franchise) stay unlinked: neither the store nor the target detachment may carry the marker.
  if exists (select 1 from _sl_store_links l
               join public.stores s on s.id = l.store_id
               join public.detachments d on d.id = l.detachment_id
              where s.name ilike '%(unguarded)%' or s.name ilike '%(franchise)%' or d.name ilike '%(unguarded)%' or d.name ilike '%(franchise)%') then
    raise exception 'sa_store_links: an approved pair carries an (Unguarded) or (Franchise) marker, nothing changed';
  end if;
  -- Same client where both are known.
  if exists (select 1 from _sl_store_links l
               join public.stores s on s.id = l.store_id
               join public.detachments d on d.id = l.detachment_id
              where s.client_id is not null and d.client_id is not null and s.client_id <> d.client_id) then
    raise exception 'sa_store_links: an approved pair has a client mismatch, nothing changed';
  end if;

  if v_orig <> v_n then
    raise exception 'sa_store_links: mixed or conflicting state (original %, completed %, of %), nothing changed', v_orig, v_done, v_n;
  end if;
  if exists (select 1 from public.stores s join _sl_store_links l on l.store_id = s.id where s.status is distinct from 'active') then
    raise exception 'sa_store_links: an approved store is not active, nothing changed';
  end if;

  -- Every approved store holds exactly its one expected SA (the pinned keyed fingerprint of the pair list, read from production read-only): the
  -- restore requires exactly that one manifest row per store, so an apply it could not undo (a different person since the snapshot, or a row nobody
  -- exported) must not happen. Identity, not a count: a swapped SA still counts one.
  if exists (select 1 from _sl_store_links l
              where exists (select 1 from public.sa_store_assignments a
                             where a.store_id = l.store_id and md5(l.store_id::text || ':' || a.id::text || ':' || a.sa_id::text) is distinct from l.sa_fp)
                 or not exists (select 1 from public.sa_store_assignments a
                                 where a.store_id = l.store_id and md5(l.store_id::text || ':' || a.id::text || ':' || a.sa_id::text) = l.sa_fp)) then
    raise exception 'sa_store_links: an approved store does not hold exactly its expected SA assignment, nothing changed';
  end if;

  update public.stores s set detachment_id = l.detachment_id
    from _sl_store_links l
   where s.id = l.store_id and s.detachment_id is null;
  get diagnostics v_rows = row_count;
  if v_rows <> v_n then raise exception 'sa_store_links: linked % stores, expected %', v_rows, v_n; end if;
  if (select count(*) from public.stores s join _sl_store_links l on l.store_id = s.id and s.detachment_id = l.detachment_id) <> v_n then
    raise exception 'sa_store_links: postcondition failed, a store is not linked to its detachment';
  end if;
  raise notice 'sa_store_links: linked % stores', v_n;
end
$b$;

-- ============================================================================================================================================
-- 2. Remove the duplicate store 'Primark Camarin'
-- ============================================================================================================================================
do $b$
declare
  c_dup   constant uuid := '76bbbac7-c340-4e74-9705-cbc59cd47591';   -- Primark Camarin (the duplicate)
  c_real  constant uuid := '14116239-523c-4d99-96ff-4370c7c7fc79';   -- McDo Primark Camarin (the real store)
  c_sa    constant regclass := 'public.sa_store_assignments'::regclass;
  c_real_det constant uuid := 'cf0d1ffa-6d36-440c-8e60-2dee7040df1f';   -- McDo Primark Camarin detachment (the real store's)
  c_dup_sa_fp constant text := '6b46bfbe25bda68bcdba33fc8f2e7857';   -- keyed fingerprint md5(duplicate store id || ':' || assignment row id || ':' || SA id) of the one SA row the duplicate holds (its SA is also on the real store), read-only on production
  v_dup_det   uuid;
  v_dup_name  text;
  v_dup_cli   uuid;
  v_real_det  uuid;
  v_real_cli  uuid;
  v_dup_found boolean;
  v_real_found boolean;
  v_multi     int;
  v_refs      int;
  v_cnt       bigint;
  v_extra_sa  int;
  v_sa_rows   int;
  v_rows      int;
  r           record;
begin
  -- FOR UPDATE: a row inserted into any ON DELETE SET NULL referencer of the duplicate (dtr_entries, guards, employees, guard_uirs) takes a
  -- FOR KEY SHARE lock on it, so that write waits for this transaction instead of being silently nulled by the delete below.
  select true, s.detachment_id, s.name, s.client_id into v_dup_found, v_dup_det, v_dup_name, v_dup_cli from public.stores s where s.id = c_dup for update;
  -- Hold the assignment rows still until commit (see block 1): the identity check below and the delete must see the same rows.
  lock table public.sa_store_assignments in share row exclusive mode;
  v_dup_found := coalesce(v_dup_found, false);
  select true, s.detachment_id, s.client_id into v_real_found, v_real_det, v_real_cli from public.stores s where s.id = c_real;
  v_real_found := coalesce(v_real_found, false);

  if not v_dup_found then
    if v_real_found then
      raise notice 'camarin_dedupe: the duplicate store is already gone, nothing to do';
    else
      raise notice 'camarin_dedupe: neither the duplicate nor the real store exists here, not the production database, skipping';
    end if;
    return;
  end if;

  if not v_real_found then
    raise exception 'camarin_dedupe: the real store does not exist, nothing changed';
  end if;
  if v_dup_det is not null then
    raise exception 'camarin_dedupe: the duplicate store is linked to a detachment, nothing changed';
  end if;
  -- The approved identity of the pair (migration header): the duplicate still carries its name and the real store's client, and the real store is
  -- still on its detachment. Anything else means the rows were repurposed since the owner's pick: change nothing.
  if v_dup_name is distinct from 'Primark Camarin' or v_dup_cli is null or v_dup_cli is distinct from v_real_cli then
    raise exception 'camarin_dedupe: the duplicate store is not the approved duplicate (name or client differs), nothing changed';
  end if;
  if v_real_det is distinct from c_real_det then
    raise exception 'camarin_dedupe: the real store is not linked to its approved detachment, nothing changed';
  end if;

  -- Every foreign key that references public.stores, found now (not a fixed list): each must have 0 rows for the duplicate, except
  -- sa_store_assignments (handled below). A composite foreign key cannot be judged column by column, so it aborts.
  select count(*) into v_multi
    from pg_constraint c where c.contype = 'f' and c.confrelid = 'public.stores'::regclass and array_length(c.conkey, 1) <> 1;
  if v_multi > 0 then
    raise exception 'camarin_dedupe: a composite foreign key references stores, nothing changed';
  end if;
  v_refs := 0;
  for r in
    select c.conrelid::regclass as tbl, a.attname::text as col
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
     where c.contype = 'f' and c.confrelid = 'public.stores'::regclass and c.conrelid <> c_sa
  loop
    execute format('select count(*) from %s where %I = $1', r.tbl, r.col) into v_cnt using c_dup;
    if v_cnt > 0 then
      raise exception 'camarin_dedupe: a row in % references the duplicate store, nothing changed', r.tbl;
    end if;
    v_refs := v_refs + 1;
  end loop;

  -- The approved duplicate carries exactly its one pinned SA row (header; the restore requires exactly that one in its manifest). Identity, not a count.
  if exists (select 1 from public.sa_store_assignments a where a.store_id = c_dup and md5(c_dup::text || ':' || a.id::text || ':' || a.sa_id::text) is distinct from c_dup_sa_fp)
     or not exists (select 1 from public.sa_store_assignments a where a.store_id = c_dup and md5(c_dup::text || ':' || a.id::text || ':' || a.sa_id::text) = c_dup_sa_fp) then
    raise exception 'camarin_dedupe: the duplicate store does not hold exactly its expected SA assignment row, nothing changed';
  end if;
  -- Every SA on the duplicate is also on the real store.
  select count(*) into v_extra_sa
    from public.sa_store_assignments a
   where a.store_id = c_dup
     and not exists (select 1 from public.sa_store_assignments b where b.store_id = c_real and b.sa_id = a.sa_id);
  if v_extra_sa > 0 then
    raise exception 'camarin_dedupe: an SA on the duplicate store is not on the real store, nothing changed';
  end if;

  delete from public.sa_store_assignments where store_id = c_dup;
  get diagnostics v_sa_rows = row_count;
  delete from public.stores where id = c_dup;
  get diagnostics v_rows = row_count;
  if v_rows <> 1 then raise exception 'camarin_dedupe: deleted % store rows, expected 1', v_rows; end if;
  if exists (select 1 from public.stores where id = c_dup) or exists (select 1 from public.sa_store_assignments where store_id = c_dup) then
    raise exception 'camarin_dedupe: postcondition failed, the duplicate is still there';
  end if;
  raise notice 'camarin_dedupe: deleted 1 store, % sa_store_assignments rows (referencing tables checked: %)', v_sa_rows, v_refs;
end
$b$;
