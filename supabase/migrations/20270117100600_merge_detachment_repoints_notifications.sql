-- supabase/migrations/20270117100600_merge_detachment_repoints_notifications.sql
-- EW #2857: a filed notice must not prevent merging its detachment.
--
-- notifications.related_detachment_id REFERENCES detachments(id) with no delete action (20260526120001_rbtd_overhaul.sql). merge_detachment repoints a
-- fixed list of tables and then deletes the source detachment, so one notice naming that store (resignation notices, the overdue-movement notices,
-- licence notices, ...) made the DELETE fail with 23503 and the whole merge roll back. The notice now moves to the surviving store with everything
-- else (inbox history kept).
--
-- Body: 20270105110100_guard_soundoff_one_store_db.sql section 4 (the latest definition), verbatim, plus the one UPDATE notifications line before the DELETE.
-- Signature, SECURITY DEFINER, search_path (public, extensions, pg_temp) and the service_role-only grant are restated unchanged.
--
-- Rollback: re-run section 4 of 20270105110100_guard_soundoff_one_store_db.sql (create or replace function public.merge_detachment ... + its revoke / grant).
--
-- Not changed here (found while checking the other NO ACTION / RESTRICT foreign keys to detachments, left for an owner decision, see the PR):
-- arrival_discipline_escalations, awol_cases, deployment_soundoffs, dmc_documents, employee_offenses, guard_movement_reports.borrowed_to_detachment_id,
-- ias_records, mcdo_stores, single_post_recon_escalations (NO ACTION) and biometric_*, dar_relief_coverage, detachments.parent_detachment_id,
-- guard_requests (2 columns), manhour_documents, master_sheet_links (RESTRICT) are still not repointed: a merge fails while such a row names the source store.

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
  -- #2857 R1-B1: a NULL makes `src = dst` NULL (the guard is skipped) and the notice FK allows NULL: refuse before any lock or move
  if src is null or dst is null then raise exception 'src and dst must not be null'; end if;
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
  -- #2857: a notice that names the store (resignation / overdue-movement / licence notices) moves with it; its FK has no delete action
  UPDATE notifications           SET related_detachment_id = dst WHERE related_detachment_id = src;
  UPDATE sa_inspections_det      SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_other_activities     SET detachment_id = dst WHERE detachment_id = src;
  UPDATE stores                  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE temp_out_guards         SET detachment_id = dst WHERE detachment_id = src;
  UPDATE undertime_reports       SET detachment_id = dst WHERE detachment_id = src;
  UPDATE unmanned_post_reviews   SET detachment_id = dst WHERE detachment_id = src;

  DELETE FROM detachments WHERE id = src;
END $function$;
-- SECURITY DEFINER: closed to every session role, open to service_role only (the same ACL 20261014100000 / 20270105110100 left it with)
revoke execute on function public.merge_detachment(uuid, uuid) from public, anon, authenticated;
grant execute on function public.merge_detachment(uuid, uuid) to service_role;

-- Postconditions: the catalog proves the ACL and the body.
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
  if (select p.prosrc from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure) not like '%UPDATE notifications%' then
    v_problems := array_append(v_problems, 'merge_detachment is not the restated body');
  end if;
  if cardinality(v_problems) > 0 then
    raise exception 'merge_detachment_repoints_notifications postconditions failed: %', array_to_string(v_problems, '; ');
  end if;
end
$post$;
