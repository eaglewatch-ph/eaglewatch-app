-- supabase/migrations/20261028150000_nct_label_merge_target_active.sql
--
-- nct_label_merge refuses a merge target that was turned off after the caller looked.
-- WHY. renameLabelInline (app/dashboard/admin/non-conforming-tags/actions.ts) refuses to merge onto a turned-off
-- label, but that check reads the label list BEFORE it calls this function. A concurrent
-- UPDATE non_conforming_tag_labels SET active = false on the target can commit in between, and the merge would then
-- quietly move tags onto a label the picker hides. The merge's own FOR NO KEY UPDATE row lock waits for that UPDATE,
-- and (VOLATILE plpgsql under READ COMMITTED) the SELECT after the lock sees the committed flag, so the check belongs
-- here, after the locks. Nothing is moved, deleted or journalled when it fires.
-- Raises 'merge_target_inactive' (default SQLSTATE P0001; NOT 22023, which the action treats as the same-row no-op).
--
-- The body is 20261006160000_option_lists.sql's, unchanged except the target's `active` is read with its label and
-- checked right after the option_not_found / nct_label_locked checks. CREATE OR REPLACE keeps the owner and the grants
-- (service_role only), and the signature, SECURITY DEFINER and search_path are identical, so none are restated.

-- definer-grant-ok: nct_label_merge — CREATE OR REPLACE of a function 20261006160000_option_lists.sql already locked
-- (REVOKE from PUBLIC, anon, authenticated; GRANT to service_role); a replace preserves those privileges.

SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

CREATE OR REPLACE FUNCTION public.nct_label_merge(p_source uuid, p_target uuid, p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE n integer; v_ids jsonb; v_from text; v_to text; v_to_active boolean; v_src_row jsonb; v_change bigint;
BEGIN
  IF p_source = p_target THEN RAISE EXCEPTION 'merge_same_row' USING ERRCODE = '22023'; END IF;
  -- The ONE list lock, FIRST, before any row lock (rev 3.3, Codex P1): option_list_undo
  -- checks newest-first eligibility under this lock, so an uncommitted merge must hold it.
  PERFORM _option_list_lock('nct_label');
  -- Parents are locked FOR NO KEY UPDATE, not FOR UPDATE: an ordinary single-statement reassignment
  -- (UPDATE non_conforming_tags SET label_id = <target> WHERE id = X) holds X, then its FK check takes
  -- FOR KEY SHARE on the target parent. FOR UPDATE conflicts with that, so the writer would wait on the
  -- merge while the merge's UPDATE … WHERE label_id = <source> waits on X: a deadlock (40P01).
  -- FOR NO KEY UPDATE does not conflict with KEY SHARE, still serialises concurrent merges/updates of
  -- these parent rows, and the DELETE below upgrades the source row to a full lock itself. A writer that
  -- assigns a child TO the source mid-merge then either lands first (the merge moves it) or finds the
  -- source gone: its FK check fails cleanly with 23503. Never a deadlock, never an orphaned child.
  PERFORM 1 FROM non_conforming_tag_labels WHERE id IN (p_source, p_target) ORDER BY id FOR NO KEY UPDATE;
  SELECT label INTO v_from FROM non_conforming_tag_labels WHERE id = p_source;
  SELECT label, active INTO v_to, v_to_active FROM non_conforming_tag_labels WHERE id = p_target;
  IF v_from IS NULL OR v_to IS NULL THEN RAISE EXCEPTION 'option_not_found' USING ERRCODE = 'P0002'; END IF;
  IF (SELECT system_key FROM non_conforming_tag_labels WHERE id = p_source) IS NOT NULL THEN
    RAISE EXCEPTION 'nct_label_locked';
  END IF;
  -- The action's own turned-off check is from an earlier read; this one, after the row locks, closes that window.
  IF NOT v_to_active THEN RAISE EXCEPTION 'merge_target_inactive'; END IF;
  WITH u AS (UPDATE non_conforming_tags SET label_id = p_target WHERE label_id = p_source RETURNING id)
  SELECT count(*), coalesce(jsonb_agg(jsonb_build_object('id', id, 'before', p_source, 'after', p_target) ORDER BY id), '[]'::jsonb) INTO n, v_ids FROM u;
  SELECT jsonb_build_object('sort_order', sort_order, 'active', active) INTO v_src_row FROM non_conforming_tag_labels WHERE id = p_source;
  DELETE FROM non_conforming_tag_labels WHERE id = p_source;
  INSERT INTO option_list_changes (list_key, action, option_id, source_id, from_label, to_label, actor, counts, affected_rows, detail)
  VALUES ('nct_label', 'merge', p_target, p_source, v_from, v_to, p_actor,
          jsonb_build_object('non_conforming_tags', n), jsonb_build_object('non_conforming_tags', v_ids),
          jsonb_build_object('source_row', v_src_row))
  RETURNING id INTO v_change;
  RETURN jsonb_build_object('moved', n, 'change_id', v_change);
END $$;
