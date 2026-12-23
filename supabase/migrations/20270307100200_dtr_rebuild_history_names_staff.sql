-- supabase/migrations/20270307100200_dtr_rebuild_history_names_staff.sql
-- EW #312. Needs 20270305100000 (dtr_confirmation_history_close, the unconfirmed arm of snapshot_dtr_confirmation) and 20270305100100 (restore_guard_soundoff_locked) live.
--
-- WHY. When a staff member trashes, edits or restores a sound-off, or deletes a duplicate, the app calls a service-role RPC and passes the verified signed-in user as p_actor. The change makes
--   rederive_dtr_cell rebuild the DTR cell; a CONFIRMED cell that is removed writes an 'unconfirmed' row into dtr_confirmation_audit (20270305100000). The two history writers read only auth.uid(), which is NULL on
--   a service-role connection, so the row's actor_id was NULL and the audit page and CSV showed no one, although the RPC knew who acted. A NULL actor means "no staff actor known" (a system reset); it must not hide a staff action.
--
-- WHAT.
--   1. public.dtr_history_actor(): the actor a history row names. auth.uid() wins (a JWT sub that is not a uuid counts as none, as 20270117100300 does); only when it is NULL, a uuid-shaped transaction-local ew.actor
--      (the setting 20270124140100 and resignation_actor() already use); else NULL. A signed-in session's own id can never be replaced by the setting. Closed to PUBLIC, anon and authenticated: only the two
--      SECURITY DEFINER trigger functions below call it, as their owner.
--   2. dtr_confirmation_history_close and snapshot_dtr_confirmation use it instead of auth.uid() (20270305100000 bodies verbatim plus that change; SECURITY DEFINER, search_path, grants and the
--      clock_timestamp() stamp kept).
--   3. The six service-role writers that carry a verified p_actor and change guard_soundoffs patch IN PLACE (the live body is read from pg_proc, an anchor must occur exactly once, an applied patch is skipped):
--      trash_guard_soundoff_locked, edit_guard_soundoff_locked, restore_guard_soundoff_locked, soundoff_delete_duplicate_copy, soundoff_keep_earliest_delete_rest, soundoff_delete_quick_repeats.
--      Each sets ew.actor = p_actor (transaction-local) right before its guard_soundoffs write and clears it ('') right after the write, so the setting never outlives the rebuild it explains.
--      edit_guard_soundoff_locked keeps it through its DMC un-confirm UPDATE of dtr_entries (also a history row) and clears it before returning.
--   LEFT AS SYSTEM (NULL) on purpose: apply_soundoff_to_dtr (a sound-off arrival re-opening a cell: no p_actor, a guard or a job), dar_apply_entry_to_dtr / dar_reconcile_orphan_dtr (DAR writers: the signed-in
--      session is auth.uid() already), resolve_dtr_conflict (no cell is removed or unconfirmed there), merge_detachment and guard_soundoffs_replace_day (their own follow-up PR), cron / import writers (no staff actor).
--
-- ORDER. Auto-apply after the merge is fine: no app code needs it first, and the old app keeps working (the RPC signatures are unchanged; until the file is applied the rows simply keep a NULL actor). The
--   audit page and the CSV export already resolve actor_id through profiles (full_name, else email): no app change.
--
-- ROLLBACK. Re-run the create or replace of both trigger functions from 20270305100000 (sections 3 and 4) so they read auth.uid() again; for each of the six writers read the LIVE body from pg_proc and
--   remove its two set_config lines in place (the inverse of section 3). Do NOT re-run their old migration files: later in-place edits (e.g. the #180 orphan-End rule of 20270222100000 in trash and edit)
--   would be lost. Then drop function public.dtr_history_actor().
-- replay-ok: reads only objects earlier migrations created.

-- 0. Guard.
DO $pre$
DECLARE
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY array[
    'public.snapshot_dtr_confirmation()', 'public.dtr_confirmation_history_close()',
    'public.trash_guard_soundoff_locked(uuid,uuid,text,jsonb,jsonb,jsonb,date[],text,text,text)',
    'public.edit_guard_soundoff_locked(uuid,uuid,text,jsonb,jsonb,jsonb,jsonb,date[],date)',
    'public.restore_guard_soundoff_locked(uuid,uuid,text,text)',
    'public.soundoff_delete_duplicate_copy(text,uuid,uuid)',
    'public.soundoff_keep_earliest_delete_rest(text,uuid,uuid[],uuid)',
    'public.soundoff_delete_quick_repeats(uuid[],uuid,integer)'] LOOP
    IF to_regprocedure(v_sig) IS NULL THEN
      RAISE EXCEPTION 'dtr_rebuild_history_names_staff: % does not exist; nothing changed', v_sig;
    END IF;
  END LOOP;
END
$pre$;

-- 1. The helper.
CREATE OR REPLACE FUNCTION public.dtr_history_actor() RETURNS uuid
LANGUAGE plpgsql
SET search_path = ''
AS $fn$
DECLARE
  v_uid uuid;
  v_txt text;
BEGIN
  BEGIN
    v_uid := auth.uid();
  EXCEPTION WHEN invalid_text_representation THEN
    v_uid := NULL;
  END;
  IF v_uid IS NOT NULL THEN
    RETURN v_uid;
  END IF;
  v_txt := nullif(current_setting('ew.actor', true), '');
  IF v_txt ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN v_txt::uuid;
  END IF;
  RETURN NULL;
END
$fn$;
REVOKE EXECUTE ON FUNCTION public.dtr_history_actor() FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION public.dtr_history_actor() IS
  '#312: the staff actor a DTR confirmation history row names. The signed-in session (auth.uid()) wins; only without one, a uuid-shaped transaction-local ew.actor (set by a service-role RPC with a verified p_actor, cleared after its write); else NULL = no staff actor known (a system reset). Called by the two history trigger functions only (SECURITY DEFINER owners); closed to PUBLIC, anon, authenticated.';

-- 2. The two history writers (20270305100000 sections 3 and 4 verbatim, the actor read replaced).
CREATE OR REPLACE FUNCTION public.snapshot_dtr_confirmation() RETURNS trigger AS $$
BEGIN
  IF OLD.confirmed_at IS NULL AND NEW.confirmed_at IS NOT NULL THEN
    -- #2968 R4-B1: recorded_detachment_id is the stamp the read policy trusts, detachment_id the displayed value; both are the site at the event.
    INSERT INTO public.dtr_confirmation_audit (
      dtr_entry_id, guard_id, detachment_id, recorded_detachment_id, work_date, action, actor_id
    ) VALUES (
      NEW.id, NEW.guard_id, NEW.detachment_id, NEW.detachment_id, NEW.work_date, 'confirmed', NEW.confirmed_by
    );
  ELSIF OLD.confirmed_at IS NOT NULL AND NEW.confirmed_at IS NULL THEN
    -- #2968: the apply clears confirmed_* in the SAME UPDATE that moves a cell to another site, so NEW.detachment_id is the new site. This row closes the OLD site's confirmation:
    -- it belongs to the site that was confirmed. The new site's own history starts with its own confirm (stamped with its site, above).
    -- #312: the actor is the signed-in session, else the staff member a service-role RPC named (ew.actor), else NULL (a system reset).
    INSERT INTO public.dtr_confirmation_audit (
      dtr_entry_id, guard_id, detachment_id, recorded_detachment_id, work_date, action, actor_id
    ) VALUES (
      NEW.id, NEW.guard_id, OLD.detachment_id, OLD.detachment_id, NEW.work_date, 'unconfirmed', public.dtr_history_actor()
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;
REVOKE EXECUTE ON FUNCTION public.snapshot_dtr_confirmation() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.snapshot_dtr_confirmation() TO service_role;

CREATE OR REPLACE FUNCTION public.dtr_confirmation_history_close() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
  IF OLD.confirmed_at IS NULL THEN
    RETURN NULL;
  END IF;
  -- an employee delete cascades its cells: the history goes with the employee (the guard_id foreign key cascades), so there is nothing to close and nobody to point at
  IF NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = OLD.guard_id) THEN
    RETURN NULL;
  END IF;
  -- no cell: re-linked by dtr_confirmation_history_relink when the guard-day gets its next cell. recorded_detachment_id = the site the removed cell had (the confirmation it closes belongs there).
  -- audited_at = clock_timestamp(): the column default now() is the transaction start, which can sort before a confirm that committed while this rebuild waited for its lock (the history page and CSV order by audited_at).
  -- #312: the actor is the signed-in session, else the staff member a service-role RPC named (ew.actor), else NULL (a system rebuild).
  INSERT INTO public.dtr_confirmation_audit (dtr_entry_id, guard_id, detachment_id, recorded_detachment_id, work_date, action, actor_id, audited_at)
  VALUES (NULL, OLD.guard_id, OLD.detachment_id, OLD.detachment_id, OLD.work_date, 'unconfirmed', public.dtr_history_actor(), clock_timestamp());
  RETURN NULL;
END
$fn$;
REVOKE EXECUTE ON FUNCTION public.dtr_confirmation_history_close() FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION public.dtr_confirmation_history_close() IS
  '#204 / #312: AFTER DELETE on dtr_entries. A removed CONFIRMED cell writes an unconfirmed history row (no cell, the removed cell''s guard / day / site, actor public.dtr_history_actor(): the signed-in session, else the staff member a service-role RPC named; NULL = no staff actor known, a system rebuild), so the surviving history does not end on confirmed while the rebuilt cell is not.';

-- 3. The six writers, patched in place from their LIVE definitions (hot functions: never restated from a migration file).
DO $patch$
DECLARE
  v_set   constant text := $s$perform set_config('ew.actor', p_actor::text, true);$s$;
  v_clear constant text := $s$perform set_config('ew.actor', '', true);$s$;
  v_rows  text[] := array[
    -- trash: set before the soft delete, clear once the row count has been read and checked
    'public.trash_guard_soundoff_locked(uuid,uuid,text,jsonb,jsonb,jsonb,date[],text,text,text)',
    $a$update public.guard_soundoffs s set deleted_at = now(), deleted_by = p_actor where s.id = p_id and s.deleted_at is null;$a$,
    v_set || E'\n  ' || $a$update public.guard_soundoffs s set deleted_at = now(), deleted_by = p_actor where s.id = p_id and s.deleted_at is null;$a$,
    $a$select lower(pr.email) into v_email from public.profiles pr where pr.id = p_actor;$a$,
    v_clear || E'\n  ' || $a$select lower(pr.email) into v_email from public.profiles pr where pr.id = p_actor;$a$,
    -- restore
    'public.restore_guard_soundoff_locked(uuid,uuid,text,text)',
    $a$update public.guard_soundoffs s set deleted_at = null, deleted_by = null where s.id = p_id and s.deleted_at is not null;$a$,
    v_set || E'\n  ' || $a$update public.guard_soundoffs s set deleted_at = null, deleted_by = null where s.id = p_id and s.deleted_at is not null;$a$,
    $a$select lower(pr.email) into v_email from public.profiles pr where pr.id = p_actor;$a$,
    v_clear || E'\n  ' || $a$select lower(pr.email) into v_email from public.profiles pr where pr.id = p_actor;$a$,
    -- edit: set before the row UPDATE, kept through the DMC un-confirm UPDATE of dtr_entries, cleared before the ok return
    'public.edit_guard_soundoff_locked(uuid,uuid,text,jsonb,jsonb,jsonb,jsonb,date[],date)',
    $a$update public.guard_soundoffs s set$a$,
    v_set || E'\n  ' || $a$update public.guard_soundoffs s set$a$,
    $a$return jsonb_build_object('status', 'ok', 'report', case when v_file then 'filed' else 'none' end);$a$,
    v_clear || E'\n  ' || $a$return jsonb_build_object('status', 'ok', 'report', case when v_file then 'filed' else 'none' end);$a$,
    -- duplicate copy (guard branch): the clear follows the guard UPDATE
    'public.soundoff_delete_duplicate_copy(text,uuid,uuid)',
    $a$update public.guard_soundoffs set deleted_at = now(), deleted_by = p_actor
    where id = p_id and deleted_at is null;$a$,
    v_set || E'\n    ' || $a$update public.guard_soundoffs set deleted_at = now(), deleted_by = p_actor
    where id = p_id and deleted_at is null;$a$ || E'\n    ' || v_clear,
    NULL,
    NULL,
    -- keep earliest (guard branch): set before the guard CTE UPDATE, clear when the guard branch ends
    'public.soundoff_keep_earliest_delete_rest(text,uuid,uuid[],uuid)',
    $a$with u as (
      update public.guard_soundoffs r$a$,
    v_set || E'\n    ' || $a$with u as (
      update public.guard_soundoffs r$a$,
    $a$into v_deleted from u;

  else$a$,
    $a$into v_deleted from u;
    $a$ || v_clear || $a$

  else$a$,
    -- quick repeats: set before the guard loop, clear before the SA loop
    'public.soundoff_delete_quick_repeats(uuid[],uuid,integer)',
    $a$for k in
    select distinct s.guard_id, s.type, s.shift,$a$,
    v_set || E'\n  ' || $a$for k in
    select distinct s.guard_id, s.type, s.shift,$a$,
    $a$for k in
    select distinct s.sa_id, s.type, s.shift,$a$,
    v_clear || E'\n  ' || $a$for k in
    select distinct s.sa_id, s.type, s.shift,$a$
  ];
  v_def   text;
  v_new   text;
  v_sig   text;
  v_a     text;
  v_r     text;
  v_delta integer;
  i       integer := 1;
  v_n     integer;
BEGIN
  -- each entry is five elements: signature, anchor 1, replacement 1, anchor 2, replacement 2 (NULL, NULL when the function needs one edit only)
  WHILE i <= cardinality(v_rows) LOOP
    v_sig := v_rows[i];
    v_def := pg_get_functiondef(v_sig::regprocedure);
    v_new := v_def;
    v_delta := 0;
    IF position('ew.actor' IN v_def) > 0 THEN
      RAISE NOTICE 'dtr_rebuild_history_names_staff: % already carries the actor setting; skipped', v_sig;
      i := i + 5;
      CONTINUE;
    END IF;
    FOR j IN 0..1 LOOP
      v_a := v_rows[i + 1 + 2 * j];
      v_r := v_rows[i + 2 + 2 * j];
      IF v_a IS NULL THEN CONTINUE; END IF;
      v_n := (length(v_new) - length(replace(v_new, v_a, ''))) / length(v_a);
      IF v_n <> 1 THEN
        RAISE EXCEPTION 'dtr_rebuild_history_names_staff: the anchor for % occurs % times (expected 1): the function was edited since this file was written; regenerate it, do not force', v_sig, v_n;
      END IF;
      v_new := replace(v_new, v_a, v_r);
      v_delta := v_delta + length(v_r) - length(v_a);
    END LOOP;
    IF length(v_new) - length(v_def) <> v_delta THEN
      RAISE EXCEPTION 'dtr_rebuild_history_names_staff: % changed by % bytes, expected %', v_sig, length(v_new) - length(v_def), v_delta;
    END IF;
    EXECUTE v_new;
    i := i + 5;
  END LOOP;
END
$patch$;

-- 4. Postconditions: every problem is collected and raised once.
DO $post$
DECLARE
  problems text[] := array[]::text[];
  v_src    text;
  v_sig    text;
  v_cfg    text[];
BEGIN
  FOREACH v_sig IN ARRAY array[
    'public.trash_guard_soundoff_locked(uuid,uuid,text,jsonb,jsonb,jsonb,date[],text,text,text)',
    'public.edit_guard_soundoff_locked(uuid,uuid,text,jsonb,jsonb,jsonb,jsonb,date[],date)',
    'public.restore_guard_soundoff_locked(uuid,uuid,text,text)',
    'public.soundoff_delete_duplicate_copy(text,uuid,uuid)',
    'public.soundoff_keep_earliest_delete_rest(text,uuid,uuid[],uuid)',
    'public.soundoff_delete_quick_repeats(uuid[],uuid,integer)'] LOOP
    SELECT p.prosrc, p.proconfig INTO v_src, v_cfg FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig);
    IF strpos(v_src, $s$set_config('ew.actor', p_actor::text, true)$s$) = 0 OR strpos(v_src, $s$set_config('ew.actor', '', true)$s$) = 0 THEN
      problems := problems || format('%s does not set and clear ew.actor', v_sig);
    END IF;
    IF v_cfg IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(v_cfg) c WHERE c LIKE 'search_path=%') THEN
      problems := problems || format('%s lost its search_path setting (%s)', v_sig, v_cfg);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig) AND p.prosecdef) THEN
      problems := problems || format('%s is SECURITY DEFINER (it was INVOKER)', v_sig);
    END IF;
  END LOOP;
  IF has_function_privilege('public', 'public.dtr_history_actor()', 'EXECUTE') OR has_function_privilege('anon', 'public.dtr_history_actor()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.dtr_history_actor()', 'EXECUTE') THEN
    problems := problems || 'dtr_history_actor is executable by PUBLIC, anon or authenticated'::text;
  END IF;
  FOREACH v_sig IN ARRAY array['public.snapshot_dtr_confirmation()', 'public.dtr_confirmation_history_close()'] LOOP
    SELECT p.prosrc, p.proconfig INTO v_src, v_cfg FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig);
    IF strpos(v_src, 'public.dtr_history_actor()') = 0 OR strpos(v_src, 'auth.uid()') > 0 THEN
      problems := problems || format('%s does not use dtr_history_actor() or still reads auth.uid()', v_sig);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig) AND p.prosecdef) THEN
      problems := problems || format('%s is not SECURITY DEFINER', v_sig);
    END IF;
    IF has_function_privilege('public', v_sig, 'EXECUTE') OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      problems := problems || format('%s is executable by PUBLIC, anon or authenticated', v_sig);
    END IF;
  END LOOP;
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = 'public.dtr_confirmation_history_close()'::regprocedure;
  IF strpos(v_src, 'clock_timestamp()') = 0 THEN
    problems := problems || 'dtr_confirmation_history_close lost its clock_timestamp() stamp'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'dtr_rebuild_history_names_staff: % postcondition(s) not met:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END
$post$;
