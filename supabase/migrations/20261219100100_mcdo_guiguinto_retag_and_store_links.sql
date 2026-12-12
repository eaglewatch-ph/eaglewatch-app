-- supabase/migrations/20261219100100_mcdo_guiguinto_retag_and_store_links.sql
-- PR B, migration B (plan: ~/claude-notes/plans/2026-11-17-ew-pr-b-plan.md, Task 9 + Revision 3 #2, #3, #7, #9). PROD-KEYED DATA: every id below is a production
-- row id read once by a read-only SELECT (lists: ~/claude-notes/plans/2026-11-17-ew-pr-b-prod-lists.md). Off production nothing matches, every block
-- NOTICE-skips and the replay stays green.
--
-- Four top-level DO blocks, each three-state: ORIGINAL (exactly the pre-change world) -> repair; COMPLETED (exactly the post-change world) -> verify and
-- return, no write; anything else -> RAISE a fixed, data-free message and change nothing (the transaction cannot half-apply, so a "partial" world only
-- exists when somebody else changed rows between the dry run and the apply: stop, re-run the dry run, the owner decides).
--
--   1. Item 23  McDo Guiguinto guard (employee 1fab289b…): employee + all his sound-offs at the Guiguinto store move from the two wrong detachments
--               (Foot Locker Veranza Gen. San. / Planet Sports Cotabato) to McDo Guiguinto, and the sound-off DTR cells follow.
--               GROWTH-TOLERANT (Rev 3 #2): the guard still files at the wrong detachment, so ORIGINAL means >= 62 sound-offs at exactly the two wrong
--               detachments and a DTR manifest that is the 32 embedded (work_date) keys plus any LATER keys (work_date after the last embedded key) that
--               match the same strict predicate. COMPLETED checks the 32 embedded keys only. The actual counts are reported by RAISE NOTICE.
--               Period / DAR guards (Rev 3 #3, invariant #8): ORIGINAL refuses (`retag_period_closed`) when any manifest date lies in a CLOSED payroll
--               period of the target's batch or of either wrong detachment's batch, and (`retag_dar_owns_hours`) when public.dar_owns_hours() is true
--               for the target or a wrong detachment on a manifest date.
--   2. Item 24  33 owner-approved store -> detachment links (owner decision 2026-11-17 s22: every section-A pair except #31 #32 #34, the (Unguarded)
--               stores; terminated and no-client pairs ARE linked). All-ORIGINAL (store.detachment_id is null) -> link all; all-COMPLETED -> no-op.
--   3. Item 9c  4 branch_guard_slots rows whose guard_name is a phone number: the number moves, as typed, into guard_phone and guard_name becomes NULL.
--   4. Item 9c  13 guard_slot_history rows, same for old_guard_name -> old_guard_phone.
--      Blocks 3 and 4 embed only (row id, last 4 digits, digit count): never a full number. ORIGINAL = the name is digits/separators only, with that digit
--      count and last 4, and the phone column is null; COMPLETED = the name is digit-free (null) and the phone carries that digit count and last 4.
--
-- Side effects the dry run shows (they are expected, not drift):
--   - trg_snapshot_guard_soundoff_pre_update writes one guard_soundoff_audit row per retagged sound-off (>= 62);
--   - trg_rederive_dtr_after_update re-derives each touched DTR cell (it deletes and re-creates source='soundoff' cells with new ids; hence the keys are
--     (guard_id, work_date), never ids, and the outside-manifest fingerprint is by CONTENT);
--   - sync_sa_store_assignments_on_store_change adds the new detachment's SAs to each linked store (and would DELETE the old detachment's SAs on a later
--     detachment change: see the restore script) and trg_stores_resync_uir_client_id re-stamps guard_uirs.client_id of the linked stores (0 rows for the
--     two no-client pairs, verified on production);
--   - employees UPDATE OF detachment_id fires only trg_employees_zz_placeholder_keys (placeholders), no movement/history trigger.
-- Triggers are NOT disabled anywhere.
--
-- ROLLBACK: there is no automatic one. The restore source is the pre-change manifest the owner exports before the apply
-- (~/claude-notes/handoffs/pr-b-migration-b-manifest.json). Store links are undone ONLY by docs/runbooks/2026-12-19-pr-b-store-links-restore.sql (trigger-aware:
-- a bare `update stores set detachment_id = null` would also delete an assignment that existed before B). Item 23 and the phone moves are restored from
-- the manifest by a reviewed script prepared on demand, dry-run in begin/rollback, and applied only on the owner's separate go.

set local lock_timeout = '5s';

-- ============================================================================================================================================
-- 1. Item 23: McDo Guiguinto retag
-- ============================================================================================================================================
do $b$
declare
  c_guard   constant uuid := '1fab289b-f32c-4e76-b461-15ac34e5435e';
  c_store   constant uuid := '1cc41716-fa99-4b33-a353-9b7e81eb7f39';   -- Guiguinto
  c_target  constant uuid := 'f6239e1d-0563-47aa-a8e1-8e1d4151cf8c';   -- McDo Guiguinto
  c_wrong1  constant uuid := 'a9d1ea36-60d1-4051-9540-4a9383adca0c';   -- Foot Locker Veranza Gen. San. (the employee row's current detachment)
  c_wrong2  constant uuid := 'b1edf978-8e47-488f-8f52-6a61b7b906b5';   -- Planet Sports Cotabato (KCC Mall)
  c_min_soundoffs constant int := 62;
  -- The approved DTR key set: 12 at c_wrong1 + 20 at c_wrong2 (guard fixed), embedded literally and used in every state.
  c_keys constant date[] := array[
    '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08',
    '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15',
    '2026-05-06', '2026-05-07', '2026-05-08', '2026-05-09', '2026-05-10',
    '2026-05-12', '2026-05-13', '2026-05-14', '2026-05-15', '2026-05-16', '2026-05-17', '2026-05-18', '2026-05-19', '2026-05-20',
    '2026-05-21', '2026-05-22', '2026-05-23', '2026-05-24', '2026-05-25', '2026-05-26'
  ]::date[];
  v_emp_det     uuid;
  v_n_wrong     int;
  v_n_third     int;
  v_strict      date[];     -- (guard, store) cells at a wrong detachment matching the strict predicate
  v_live_wrong  date[];     -- (guard, store) cells at a wrong detachment, any predicate
  v_extra       date[];
  v_manifest    date[];
  v_max_key     date := (select max(k) from unnest(c_keys) k);
  v_completed_ok boolean;
  v_why         text := null;
  v_rows        int;
  v_fp_before   text;
  v_fp_after    text;
  v_cnt_before  int;
  v_cnt_after   int;
  v_at_target   int;
  v_still_wrong date[];
begin
  if not exists (select 1 from public.employees where id = c_guard) then
    raise notice 'retag_mcdo_guiguinto: the guard is not in this database, not the production database, skipping';
    return;
  end if;

  select e.detachment_id into v_emp_det from public.employees e where e.id = c_guard;
  select count(*) filter (where g.detachment_id in (c_wrong1, c_wrong2)),
         count(*) filter (where g.detachment_id is distinct from c_target and g.detachment_id is distinct from c_wrong1 and g.detachment_id is distinct from c_wrong2)
    into v_n_wrong, v_n_third
    from public.guard_soundoffs g
   where g.store_id = c_store and g.guard_id = c_guard;
  select coalesce(array_agg(d.work_date order by d.work_date), '{}'::date[]) into v_strict
    from public.dtr_entries d
   where d.guard_id = c_guard and d.store_id = c_store and d.source = 'soundoff'
     and d.confirmed_at is null and d.confirmed_by is null and d.manually_edited_at is null
     and d.detachment_id in (c_wrong1, c_wrong2);
  select coalesce(array_agg(d.work_date order by d.work_date), '{}'::date[]) into v_live_wrong
    from public.dtr_entries d
   where d.guard_id = c_guard and d.store_id = c_store and d.detachment_id in (c_wrong1, c_wrong2);

  -- COMPLETED: employee at target, no sound-off off target for (store, guard), every embedded key is one cell (32 distinct work dates) of this guard/store at the
  -- target, AND no embedded key is left at either wrong detachment (a leftover wrong-detachment row is NOT a completed state).
  select (v_emp_det = c_target and v_n_wrong = 0 and v_n_third = 0
          and (select count(distinct d.work_date) from public.dtr_entries d
                where d.guard_id = c_guard and d.store_id = c_store and d.work_date = any (c_keys) and d.detachment_id = c_target) = array_length(c_keys, 1)
          and not exists (select 1 from public.dtr_entries d
                           where d.guard_id = c_guard and d.store_id = c_store and d.work_date = any (c_keys) and d.detachment_id in (c_wrong1, c_wrong2)))
    into v_completed_ok;

  if v_completed_ok then
    raise notice 'retag_mcdo_guiguinto: already completed (embedded keys at target=%), nothing to do', array_length(c_keys, 1);
    return;
  end if;

  -- ORIGINAL (growth-tolerant), judged reason by reason so the abort says which fixed rule failed.
  if v_emp_det is distinct from c_wrong1 then
    v_why := 'employee_not_at_expected_wrong_detachment';
  elsif v_n_third <> 0 then
    v_why := 'soundoff_at_third_detachment';
  elsif v_n_wrong < c_min_soundoffs then
    v_why := 'soundoff_count_below_expected';
  elsif not (c_keys <@ v_strict) then
    v_why := 'embedded_dtr_key_missing_or_not_plain';
  elsif v_live_wrong is distinct from v_strict then
    v_why := 'dtr_cell_at_wrong_detachment_not_plain';
  end if;
  if v_why is null then
    select coalesce(array_agg(k order by k), '{}'::date[]) into v_extra from unnest(v_strict) k where not (k = any (c_keys));
    if exists (select 1 from unnest(v_extra) k where k <= v_max_key) then
      v_why := 'extra_dtr_key_not_after_the_embedded_keys';
    end if;
  end if;
  if v_why is not null then
    raise exception 'retag_mcdo_guiguinto: neither the original nor the completed state (%), nothing changed', v_why;
  end if;

  v_manifest := c_keys || v_extra;

  -- Invariant #8 and DAR ownership (Rev 3 #3): never move a cell out of / into a closed period or a DAR-owned (site, date).
  if exists (
    select 1
      from unnest(v_manifest) k
      join public.detachments dt on dt.id in (c_target, c_wrong1, c_wrong2)
      join public.payroll_periods pp on pp.batch_id = dt.batch_id and pp.status = 'closed' and k between pp.start_date and pp.end_date
  ) then
    raise exception 'retag_period_closed';
  end if;
  if exists (
    select 1 from unnest(v_manifest) k, unnest(array[c_target, c_wrong1, c_wrong2]) dd
     where public.dar_owns_hours(dd, k)
  ) then
    raise exception 'retag_dar_owns_hours';
  end if;

  -- Fingerprint (by CONTENT, not id) of everything of this guard OUTSIDE the manifest: re-derivation re-creates cells with new ids.
  select count(*), md5(coalesce(string_agg(concat_ws('|', d.work_date::text, coalesce(d.store_id::text, ''), coalesce(d.detachment_id::text, ''),
                                                      coalesce(d.time_in::text, ''), coalesce(d.time_out::text, ''), coalesce(d.confirmed_at::text, ''),
                                                      coalesce(d.manually_edited_at::text, ''), d.source, d.status),
                                    ',' order by d.work_date), ''))
    into v_cnt_before, v_fp_before
    from public.dtr_entries d
   where d.guard_id = c_guard and not (d.work_date = any (v_manifest));

  -- (1) the employee row.
  update public.employees set detachment_id = c_target where id = c_guard and detachment_id = c_wrong1;
  get diagnostics v_rows = row_count;
  if v_rows <> 1 then raise exception 'retag_mcdo_guiguinto: employee update changed % rows, expected 1', v_rows; end if;

  -- (2) the sound-offs (its AFTER UPDATE trigger re-derives the DTR cells).
  update public.guard_soundoffs set detachment_id = c_target
   where store_id = c_store and guard_id = c_guard and detachment_id in (c_wrong1, c_wrong2);
  get diagnostics v_rows = row_count;
  if v_rows <> v_n_wrong then raise exception 'retag_mcdo_guiguinto: sound-off update changed % rows, expected %', v_rows, v_n_wrong; end if;

  -- (3) fallback for any manifest key the re-derivation left at a wrong detachment (same strict predicate; keyed by date).
  select coalesce(array_agg(d.work_date order by d.work_date), '{}'::date[]) into v_still_wrong
    from public.dtr_entries d
   where d.guard_id = c_guard and d.store_id = c_store and d.work_date = any (v_manifest) and d.detachment_id in (c_wrong1, c_wrong2);
  if array_length(v_still_wrong, 1) is not null then
    update public.dtr_entries set detachment_id = c_target
     where guard_id = c_guard and store_id = c_store and work_date = any (v_still_wrong)
       and source = 'soundoff' and confirmed_at is null and confirmed_by is null and manually_edited_at is null
       and detachment_id in (c_wrong1, c_wrong2);
  end if;

  -- (4) postconditions.
  select count(*) into v_at_target from public.dtr_entries d
   where d.guard_id = c_guard and d.store_id = c_store and d.work_date = any (v_manifest) and d.detachment_id = c_target;
  select count(*) into v_cnt_after from public.dtr_entries d where d.guard_id = c_guard and d.work_date = any (v_manifest);
  if v_at_target <> array_length(v_manifest, 1) or v_cnt_after <> array_length(v_manifest, 1) then
    raise exception 'retag_mcdo_guiguinto: manifest cells at target % of %, cells found %', v_at_target, array_length(v_manifest, 1), v_cnt_after;
  end if;
  if exists (select 1 from public.guard_soundoffs g where g.store_id = c_store and g.guard_id = c_guard and g.detachment_id is distinct from c_target) then
    raise exception 'retag_mcdo_guiguinto: a sound-off is still off target';
  end if;
  select count(*), md5(coalesce(string_agg(concat_ws('|', d.work_date::text, coalesce(d.store_id::text, ''), coalesce(d.detachment_id::text, ''),
                                                      coalesce(d.time_in::text, ''), coalesce(d.time_out::text, ''), coalesce(d.confirmed_at::text, ''),
                                                      coalesce(d.manually_edited_at::text, ''), d.source, d.status),
                                    ',' order by d.work_date), ''))
    into v_cnt_after, v_fp_after
    from public.dtr_entries d
   where d.guard_id = c_guard and not (d.work_date = any (v_manifest));
  if v_cnt_after <> v_cnt_before or v_fp_after <> v_fp_before then
    raise exception 'retag_mcdo_guiguinto: the guard''s DTR cells outside the manifest changed';
  end if;
  raise notice 'retag_mcdo_guiguinto: repaired soundoffs=% dtr_keys=% (embedded=%)', v_n_wrong, array_length(v_manifest, 1), array_length(c_keys, 1);
end
$b$;

-- ============================================================================================================================================
-- 2. Item 24: the 33 approved store -> detachment links
-- ============================================================================================================================================
do $b$
declare
  v_n        int;
  v_present  int;
  v_orig     int;
  v_done     int;
  v_rows     int;
begin
  drop table if exists pg_temp._b_store_links;
  create temp table _b_store_links (store_id uuid primary key, detachment_id uuid not null) on commit drop;
  insert into _b_store_links (store_id, detachment_id) values
    ('e00feee2-9bc4-45e0-b64c-aed4c7a3d59f', '8ec6a548-2e24-4f73-8fbc-e130914a1441'),   -- 1  Converse Tacloban                       exact
    ('7525d15b-af10-46a5-83e7-d4d5c46c8c9a', '709aa006-7184-4c2c-a134-1122ebef6fdd'),   -- 2  Foot Locker Ayala Capitol Bacolod       exact
    ('a9f0ab9a-2eae-4d07-bf10-64b870f3db2b', '23570221-c4d8-4907-af78-bdc52c0eb55d'),   -- 3  Footlocker Ayala Manila bay             exact
    ('c88bea09-4a45-4bc7-8fa0-c797e88f7fe5', 'c9c74384-fa40-4472-9667-f87ed4d02790'),   -- 4  Footlocker Glorietta Makati             exact
    ('a4d21769-6d5f-44db-9196-f5966b45def4', '8aac2594-2723-4590-8849-8e9c8e7770e0'),   -- 5  Footlocker Newport Mall Pasay           exact
    ('efd3c26b-f842-4fa8-8f99-14435cb5d696', '7df90fb4-5c4f-47f2-80fd-322a2e6399f1'),   -- 6  Footlocker Powerplant Mall              exact
    ('791568e0-899b-4fdb-898d-2709e67c16e7', 'afdf3000-9763-4c71-aeab-b836538831ab'),   -- 7  Footlocker Robinsons Place Manila       exact
    ('57d5462e-424e-4049-953c-0554aa6de78b', '2d9af54a-6e29-40d0-a30b-13c694fa671f'),   -- 8  Footlocker Seaside Cebu                 exact
    ('2a7f4be3-cfd8-4481-920c-668f1b512cf1', '21afdcb9-4046-4b31-8e73-b940305a3da0'),   -- 9  Footlocker SM Iloilo                    exact
    ('75b1c124-55fe-4c1c-be7e-ee8d47dd932c', '32f10b44-ee5e-4d7a-a7b7-82a996b068ac'),   -- 10 New Balance Tacloban                    exact
    ('4fcbe6a4-8c66-418e-a57f-b805f897b03d', '6dbccf3b-0662-422c-ba2b-5a879d9b96fb'),   -- 11 Planet Sports Dumaguete                 exact
    ('d69ab935-67e4-4b97-a835-cb9ed7aa4f27', '3270c734-3802-4ebc-9f38-4db9558c1b41'),   -- 12 Planet Sports Mactan Outlet             exact
    ('dfcf7388-69e4-46f6-adbb-ea5ae0a19604', 'a3df77b0-537b-471e-9525-1b2e761ec98a'),   -- 13 Planet Sports Market Market             exact
    ('daa6ed55-3541-4db6-ade4-8773a35b4a7b', 'ae570bce-d559-4882-9412-930173ada7b2'),   -- 14 Planet Sports One Ayala Makati          exact
    ('51b22325-cd02-46cb-90d2-938cd0672e97', 'e53014c8-0db1-4cb2-b699-75354a1dc6ff'),   -- 15 Planet Sports Outlet CDO                exact
    ('ba6a387c-ef7e-4c0c-aad2-a6859ad5fa2e', '1bfdc1bb-6c67-4dc5-86b8-abd1911ca131'),   -- 16 Robinsons Place Planet Sports Tacloban  exact
    ('f20aa5b7-7670-400b-a401-55e67513c2d6', '439c332e-c96f-4e2a-913f-35c6aed33d6b'),   -- 17 Skechers North Abucay Tacloban         exact
    ('e20c5259-225b-44cc-b295-fe467ed709ce', '030d2a5f-0685-4f12-b8b2-49005f2b979d'),   -- 18 Skechers Tacloban                       exact
    ('a9f5e8a0-1ff6-41dc-8f78-cd2653390407', 'bb87a4d1-bddb-4826-abcc-f28329665220'),   -- 19 Sports Direct Ayala Malls Manila Bay    exact
    ('1d1529d5-70bd-4f2f-a166-b5e20ea304af', 'af5ae908-2e47-466f-bd06-0f73307d063e'),   -- 20 Footwear Express Tacloban              near
    ('546a3332-b20a-4af0-b308-4b0f7f2a2dd2', '272d4325-702f-468c-bf64-09990f1ac94b'),   -- 21 Planet Sports Lucky Chinatown           near
    ('10ccf634-2304-4c1f-99dc-683e6a3ce07f', '7c704830-1622-4c50-a260-ba5cfd717041'),   -- 22 PS Circuit Makati                       near
    ('8f2034a0-8570-4736-8010-d502f871fafa', 'afd3b6fa-eb46-40d3-8ab7-53b9250d89ca'),   -- 23 Uptown BGC Footlocker                   near
    ('bbf4a0ca-540f-4739-b5b3-75f09cdbaa78', 'f0b211a4-4a11-4ebb-98c3-e55c09f42309'),   -- 24 Footlocker Festive Walk Iloilo          brand-twin
    ('7df6275f-c333-474e-9a99-07053b5475b7', 'c78e2f0b-ae4d-4622-9cab-22e427bf825d'),   -- 25 Planet Sports Festive Walk Iloilo       brand-twin (terminated detachment)
    ('98689f8b-751f-4b95-81bf-0853e13f8880', 'a9d1ea36-60d1-4051-9540-4a9383adca0c'),   -- 26 Footlocker Veranza Gen San              brand-twin
    ('bb00cafe-0f4a-44f2-bd37-b0d6bce9474e', '363d8c49-d08e-4dd6-b145-eed806343e84'),   -- 27 Planet Sports Veranza Gen San           brand-twin
    ('2b5e747b-871c-4202-b416-0cd261a83815', '4afc5754-6265-4949-9ee4-980433492ca0'),   -- 28 Planet sports Central bloc Cebu         brand-twin
    ('88050356-4f0f-49a2-b7c0-e2aa4687eac0', '4770d8cf-d665-4f54-b8ae-057a4eee2b18'),   -- 29 Petron Balagtas Southbound              McDonalds (terminated detachment)
    ('3e6730b9-e18c-4618-85ce-50b32f56d163', 'cd24644f-1c32-4bf9-a486-e6f36086d604'),   -- 30 Primark Plaridel                        McDonalds (terminated detachment)
    ('4af917e3-7dd3-4244-8798-fda84dc02b37', '70a8e508-f499-45c9-b0da-4c817136727b'),   -- 33 La Paz Tarlac                           McDonalds (terminated detachment)
    ('59511bcf-da02-4699-a295-5bd8b1412c62', '4e0635e4-b472-4e2e-b50b-b1126bed4cb0'),   -- 35 LM Power                                no-client
    ('e1266eed-5e3a-402c-9b7a-b5133933a9a7', '961e6acb-9255-4fb0-9043-f947dfe9c51b');   -- 36 Abiva Warehouse                         no-client
  -- (#31 SM Fairview, #32 Malolos Southmall, #34 NE Pacific are the (Unguarded) stores: NOT linked, by the owner's decision.)

  select count(*) into v_n from _b_store_links;
  select count(*) into v_present from public.stores s join _b_store_links l on l.store_id = s.id;
  if v_present = 0 then
    raise notice 'store_links: none of the approved stores exist here, not the production database, skipping';
    return;
  end if;
  if v_present <> v_n then
    raise exception 'store_links: % of % approved stores exist, nothing changed', v_present, v_n;
  end if;
  if (select count(distinct detachment_id) from _b_store_links) <> v_n then
    raise exception 'store_links: a detachment appears twice in the approved list, nothing changed';
  end if;
  if (select count(*) from public.detachments d join _b_store_links l on l.detachment_id = d.id) <> v_n then
    raise exception 'store_links: an approved detachment does not exist, nothing changed';
  end if;
  -- COMPLETED first: a fully applied database is a clean no-op on rerun, whatever other rows have linked to a target detachment since (the foreign-link,
  -- marker and client checks below guard the WRITE path only).
  select count(*) filter (where s.detachment_id is null),
         count(*) filter (where s.detachment_id = l.detachment_id)
    into v_orig, v_done
    from public.stores s join _b_store_links l on l.store_id = s.id;
  if v_done = v_n then
    raise notice 'store_links: already completed (% stores linked), nothing to do', v_n;
    return;
  end if;
  -- A foreign link: any store OUTSIDE the mapping already pointing at a target detachment.
  if exists (select 1 from public.stores s join _b_store_links l on l.detachment_id = s.detachment_id where s.id not in (select store_id from _b_store_links)) then
    raise exception 'store_links: a store outside the approved list is already linked to a target detachment, nothing changed';
  end if;
  -- (Unguarded) / (Franchise) stay unlinked: neither the store nor the target detachment may carry the marker.
  if exists (select 1 from _b_store_links l
               join public.stores s on s.id = l.store_id
               join public.detachments d on d.id = l.detachment_id
              where s.name ilike '%(unguarded)%' or s.name ilike '%(franchise)%' or d.name ilike '%(unguarded)%' or d.name ilike '%(franchise)%') then
    raise exception 'store_links: an approved pair carries an (Unguarded) or (Franchise) marker, nothing changed';
  end if;
  -- Same client where both are known (a mismatch pair is dropped from the list BEFORE approval, never linked silently).
  if exists (select 1 from _b_store_links l
               join public.stores s on s.id = l.store_id
               join public.detachments d on d.id = l.detachment_id
              where s.client_id is not null and d.client_id is not null and s.client_id <> d.client_id) then
    raise exception 'store_links: an approved pair has a client mismatch, nothing changed';
  end if;

  if v_orig <> v_n then
    raise exception 'store_links: mixed or conflicting state (original %, completed %, of %), nothing changed', v_orig, v_done, v_n;
  end if;
  if exists (select 1 from public.stores s join _b_store_links l on l.store_id = s.id where s.status is distinct from 'active') then
    raise exception 'store_links: an approved store is not active, nothing changed';
  end if;

  update public.stores s set detachment_id = l.detachment_id
    from _b_store_links l
   where s.id = l.store_id and s.detachment_id is null;
  get diagnostics v_rows = row_count;
  if v_rows <> v_n then raise exception 'store_links: linked % stores, expected %', v_rows, v_n; end if;
  if (select count(*) from public.stores s join _b_store_links l on l.store_id = s.id and s.detachment_id = l.detachment_id) <> v_n then
    raise exception 'store_links: postcondition failed, a store is not linked to its detachment';
  end if;
  raise notice 'store_links: linked % stores', v_n;
end
$b$;

-- ============================================================================================================================================
-- 3. Item 9c: phone numbers typed into branch_guard_slots.guard_name
-- ============================================================================================================================================
do $b$
declare
  v_n       int;
  v_present int;
  v_orig    int;
  v_done    int;
  v_rows    int;
begin
  drop table if exists pg_temp._b_phone_slots;
  create temp table _b_phone_slots (id uuid primary key, last4 text not null, ndigits int not null) on commit drop;
  insert into _b_phone_slots (id, last4, ndigits) values
    ('6d002fb3-f351-499f-86c3-7132f6917272', '3345', 11),   -- Mcdo Caloocan-MCU, slot 5
    ('f524088b-e4ac-40e6-844e-942b195e6fc3', '0599', 11),   -- McDo Hulong Duhat, slot 5
    ('292ffd9c-f6d5-409c-bce3-43b6f1c80a16', '0980', 10),   -- Mcdo Madison Ortigas, slot 5
    ('19f4f195-7c39-4be5-ab70-7a7ba9784a05', '6532', 10);   -- Mcdo TPLEX Petron, slot 5

  select count(*) into v_n from _b_phone_slots;
  select count(*) into v_present from public.branch_guard_slots s join _b_phone_slots p on p.id = s.id;
  if v_present = 0 then
    raise notice 'phone_slots: none of the rows exist here, not the production database, skipping';
    return;
  end if;
  if v_present <> v_n then
    raise exception 'phone_slots: % of % rows exist, nothing changed', v_present, v_n;
  end if;

  select count(*) filter (where s.guard_name ~ '^\s*\+?[\d\s\-]+$'
                           and length(regexp_replace(s.guard_name, '\D', '', 'g')) = p.ndigits
                           and right(regexp_replace(s.guard_name, '\D', '', 'g'), 4) = p.last4
                           and nullif(btrim(coalesce(s.guard_phone, '')), '') is null),
         count(*) filter (where coalesce(regexp_replace(s.guard_name, '\D', '', 'g'), '') = ''
                           and length(regexp_replace(coalesce(s.guard_phone, ''), '\D', '', 'g')) = p.ndigits
                           and right(regexp_replace(coalesce(s.guard_phone, ''), '\D', '', 'g'), 4) = p.last4)
    into v_orig, v_done
    from public.branch_guard_slots s join _b_phone_slots p on p.id = s.id;
  if v_done = v_n then
    raise notice 'phone_slots: already completed (% rows), nothing to do', v_n;
    return;
  end if;
  if v_orig <> v_n then
    raise exception 'phone_slots: mixed or changed state (original %, completed %, of %), nothing changed', v_orig, v_done, v_n;
  end if;

  -- The number moves exactly as typed; the name becomes NULL (the whole name WAS the number in every row).
  update public.branch_guard_slots s set guard_phone = btrim(s.guard_name), guard_name = null
    from _b_phone_slots p
   where s.id = p.id
     -- the ORIGINAL predicate again: a slot an SA changed since the check above is skipped, and the row count below aborts the migration.
     and s.guard_name ~ '^\s*\+?[\d\s\-]+$'
     and length(regexp_replace(s.guard_name, '\D', '', 'g')) = p.ndigits
     and right(regexp_replace(s.guard_name, '\D', '', 'g'), 4) = p.last4
     and nullif(btrim(coalesce(s.guard_phone, '')), '') is null;
  get diagnostics v_rows = row_count;
  if v_rows <> v_n then raise exception 'phone_slots: updated % rows, expected %', v_rows, v_n; end if;
  raise notice 'phone_slots: moved % numbers into guard_phone', v_n;
end
$b$;

-- ============================================================================================================================================
-- 4. Item 9c: phone numbers typed into guard_slot_history.old_guard_name
-- ============================================================================================================================================
do $b$
declare
  v_n       int;
  v_present int;
  v_orig    int;
  v_done    int;
  v_rows    int;
begin
  drop table if exists pg_temp._b_phone_history;
  create temp table _b_phone_history (id uuid primary key, last4 text not null, ndigits int not null) on commit drop;
  insert into _b_phone_history (id, last4, ndigits) values
    ('aecd2681-5b59-4536-b35a-284846182cac', '8047', 10),   -- Mcdo Bamban
    ('6b194d50-c4c7-489f-a80d-2302d4daad57', '3637', 10),   -- McDo Blas Oples
    ('5f9a0ed8-17f2-419a-98cb-4e1cfdbb1163', '5916', 10),   -- Mcdo Cabanatuan Emilio Vergara
    ('c55e7149-6760-4952-94a9-b93817fe765e', '3631', 10),   -- McDo Camarin
    ('66ac32a0-f5a3-4f05-b40f-8b4103dca9c8', '9943', 10),   -- Mcdo Dau Access Road
    ('2a1a6128-6cd3-4e7b-9045-27d4dc93dc9a', '4009', 10),   -- McDo Karuhatan Valenzuela
    ('b97b90cf-a54d-441f-8c43-21d2512d537e', '7292', 11),   -- McDo Malabon Rizal
    ('9e88781d-bca6-48e7-b8e9-3bf75fece58c', '3770', 10),   -- McDo Mexico Bayan
    ('c3a456dc-17a7-4b11-a8ca-a50d68d76eb6', '6759', 10),   -- McDo Northgrove
    ('920f2b1b-d8ee-49f6-8cb1-49d7a6a4d498', '4750', 10),   -- Mcdo Porac
    ('99558708-7649-4ade-ac95-96e8f5440c64', '1632', 10),   -- McDo Regalado
    ('9679492b-21e1-4051-8b12-de1c3510ed00', '7519', 10),   -- McDo Retiro
    ('8f41221a-2caf-4af1-a4af-5b18e3f747d7', '7619', 10);   -- McDo San Simon

  select count(*) into v_n from _b_phone_history;
  select count(*) into v_present from public.guard_slot_history h join _b_phone_history p on p.id = h.id;
  if v_present = 0 then
    raise notice 'phone_history: none of the rows exist here, not the production database, skipping';
    return;
  end if;
  if v_present <> v_n then
    raise exception 'phone_history: % of % rows exist, nothing changed', v_present, v_n;
  end if;

  select count(*) filter (where h.old_guard_name ~ '^\s*\+?[\d\s\-]+$'
                           and length(regexp_replace(h.old_guard_name, '\D', '', 'g')) = p.ndigits
                           and right(regexp_replace(h.old_guard_name, '\D', '', 'g'), 4) = p.last4
                           and nullif(btrim(coalesce(h.old_guard_phone, '')), '') is null),
         count(*) filter (where coalesce(regexp_replace(h.old_guard_name, '\D', '', 'g'), '') = ''
                           and length(regexp_replace(coalesce(h.old_guard_phone, ''), '\D', '', 'g')) = p.ndigits
                           and right(regexp_replace(coalesce(h.old_guard_phone, ''), '\D', '', 'g'), 4) = p.last4)
    into v_orig, v_done
    from public.guard_slot_history h join _b_phone_history p on p.id = h.id;
  if v_done = v_n then
    raise notice 'phone_history: already completed (% rows), nothing to do', v_n;
    return;
  end if;
  if v_orig <> v_n then
    raise exception 'phone_history: mixed or changed state (original %, completed %, of %), nothing changed', v_orig, v_done, v_n;
  end if;

  update public.guard_slot_history h set old_guard_phone = btrim(h.old_guard_name), old_guard_name = null
    from _b_phone_history p
   where h.id = p.id
     and h.old_guard_name ~ '^\s*\+?[\d\s\-]+$'
     and length(regexp_replace(h.old_guard_name, '\D', '', 'g')) = p.ndigits
     and right(regexp_replace(h.old_guard_name, '\D', '', 'g'), 4) = p.last4
     and nullif(btrim(coalesce(h.old_guard_phone, '')), '') is null;
  get diagnostics v_rows = row_count;
  if v_rows <> v_n then raise exception 'phone_history: updated % rows, expected %', v_rows, v_n; end if;
  raise notice 'phone_history: moved % numbers into old_guard_phone', v_n;
end
$b$;
