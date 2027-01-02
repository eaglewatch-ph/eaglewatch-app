-- An IDOF hours change gets a start date (#782). "Set IDOF" used to overwrite hours_per_day on the whole line, back to its start date, which
-- changed past months' authorized hours. Two RPCs end the old line the day before the date and continue it as a copy from the date on,
-- and undo exactly that. Applied BEFORE the code that calls them merges. Four new functions only: no table, column, policy or trigger change.
--
-- change_idof_hours_from(detachment, lines as shown, from, before, after, actor): all lines or none. p_before NULL = each line keeps its own
--   hours before the date. Outcomes: changed (changed_at + one entry per line; changed = false: nothing to do, not written) | not_found |
--   report_owned | stale | after_end | decrease_line | invalid_hours (nothing written).
-- undo_idof_hours_change(detachment, changed lines, changed_at): undone | stale | not_found | decrease_line (nothing written).
-- idof_hours_hit_decrease(line, from, to): the one decrease-overlap check, used by both.
-- save_idof_entry_if_unchanged(detachment, line, row, answer, actor, expect_synthetic, expect): an edit form's save. save_idof_entry's
--   update, answered stale when the line's hours or dates differ from expect under its locks (a split can commit after the action's read).
--
-- The copy is the same signed order continued: it keeps every column (created_at / created_by included), except id, start_date,
-- hours_per_day, updated_at and the import row reference (unique per import source). The auto-close answer and the synthetic end-date mark
-- belong to the line's END, so they move to the copy; the store's latest end date and open lines do not change.
-- The copy also joins every import run that lists its line (created_entry_ids, enriched), so reverting the import takes both; undo takes
-- it out again.
--
-- A decrease line cancels an increase only at the same hours, so changing one of such a pair would ADD hours: refused. Headcount reads the
-- <day>_ds_count / <day>_ns_count columns only (never idof_entries.shift or the legacy <day>_count), and so does that check.
--
-- LOCK ORDER as in save_idof_entry (20261122100000): the detachment row first (FOR NO KEY UPDATE), then the IDOF tuples in id order,
-- then the import run rows that list a split line.
-- ROLLBACK: revert the code that calls them; the functions may stay.

-- Does a decrease line of the store share a weekday and shift with p_line on a date in p_lo..p_hi (p_hi NULL = open)?
CREATE OR REPLACE FUNCTION public.idof_hours_hit_decrease(p_line public.idof_entries, p_lo date, p_hi date)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.idof_entries d
     CROSS JOIN LATERAL (SELECT greatest(p_lo, d.start_date) AS lo, least(p_hi, d.end_date) AS hi) o
     CROSS JOIN generate_series(0, 6) g
     CROSS JOIN (VALUES ('_ds_count'), ('_ns_count')) s (suffix)
     WHERE d.detachment_id = (p_line).detachment_id AND d.request_type = 'decrease'
       AND (o.hi IS NULL OR o.lo + g <= o.hi)
       AND (to_jsonb(d) ->> (lower(to_char(o.lo + g, 'Dy')) || s.suffix))::int > 0
       AND (to_jsonb(p_line) ->> (lower(to_char(o.lo + g, 'Dy')) || s.suffix))::int > 0
  )
$$;
REVOKE ALL ON FUNCTION public.idof_hours_hit_decrease(public.idof_entries, date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.idof_hours_hit_decrease(public.idof_entries, date, date) TO service_role;

CREATE OR REPLACE FUNCTION public.change_idof_hours_from(
  p_detachment_id uuid, p_lines jsonb, p_from date, p_before numeric, p_after numeric, p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_ids     uuid[];
  v_in      record;
  v_line    public.idof_entries%ROWTYPE;
  v_before  numeric;
  v_changed boolean;
  v_new_id  uuid;
  v_plan    jsonb := '[]'::jsonb;
BEGIN
  IF p_actor IS NULL OR p_from IS NULL THEN
    RAISE EXCEPTION 'change_idof_hours_from: the actor and the date are required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('eaglewatch.idof_actor', p_actor::text, true);

  -- 1. the detachment row, then the lines in id order.
  PERFORM 1 FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;
  IF NOT FOUND OR jsonb_typeof(p_lines) IS DISTINCT FROM 'array' THEN
    RETURN jsonb_build_object('outcome', 'not_found', 'line_id', NULL);
  END IF;
  SELECT array_agg((e ->> 'id')::uuid) INTO v_ids FROM jsonb_array_elements(p_lines) e;
  IF v_ids IS NULL OR cardinality(v_ids) <> (SELECT count(DISTINCT x) FROM unnest(v_ids) x) THEN
    RETURN jsonb_build_object('outcome', 'not_found', 'line_id', NULL);
  END IF;
  PERFORM 1 FROM public.idof_entries i WHERE i.detachment_id = p_detachment_id AND i.id = ANY (v_ids) ORDER BY i.id FOR UPDATE;

  IF p_after IS NULL OR p_after <= 0 OR p_after > 24 OR p_before <= 0 OR p_before > 24 THEN
    RETURN jsonb_build_object('outcome', 'invalid_hours', 'line_id', NULL);
  END IF;

  -- 2. judge every line before writing any.
  FOR v_in IN
    SELECT (e ->> 'id')::uuid AS id, (e ->> 'hours')::numeric AS hours,
           (e ->> 'start_date')::date AS start_date, (e ->> 'end_date')::date AS end_date
      FROM jsonb_array_elements(p_lines) e ORDER BY 1
  LOOP
    SELECT * INTO v_line FROM public.idof_entries i WHERE i.id = v_in.id AND i.detachment_id = p_detachment_id;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('outcome', 'not_found', 'line_id', v_in.id);
    END IF;
    IF v_line.augmentation_report_id IS NOT NULL THEN
      RETURN jsonb_build_object('outcome', 'report_owned', 'line_id', v_in.id);
    END IF;
    IF v_line.hours_per_day IS DISTINCT FROM v_in.hours OR v_line.start_date IS DISTINCT FROM v_in.start_date
       OR v_line.end_date IS DISTINCT FROM v_in.end_date THEN
      RETURN jsonb_build_object('outcome', 'stale', 'line_id', v_in.id);
    END IF;
    IF p_from > v_line.end_date THEN
      RETURN jsonb_build_object('outcome', 'after_end', 'line_id', v_in.id);
    END IF;
    IF v_line.request_type = 'decrease' THEN
      RETURN jsonb_build_object('outcome', 'decrease_line', 'line_id', v_in.id);
    END IF;

    -- A date on or before the start leaves no "before" part: nothing can change there.
    v_before := CASE WHEN p_from <= v_line.start_date THEN v_line.hours_per_day ELSE coalesce(p_before, v_line.hours_per_day) END;

    -- A decrease line sharing a weekday and shift with this line, on a date whose hours really change.
    IF (v_before <> v_line.hours_per_day AND public.idof_hours_hit_decrease(v_line, v_line.start_date, p_from - 1))
       OR (p_after <> v_line.hours_per_day AND public.idof_hours_hit_decrease(v_line, greatest(p_from, v_line.start_date), v_line.end_date)) THEN
      RETURN jsonb_build_object('outcome', 'decrease_line', 'line_id', v_in.id);
    END IF;

    v_changed := v_before <> v_line.hours_per_day OR p_after <> v_line.hours_per_day;
    v_new_id := CASE WHEN v_changed AND p_from > v_line.start_date THEN gen_random_uuid() END;
    v_plan := v_plan || jsonb_build_object('id', v_line.id, 'new_id', v_new_id, 'old_hours', v_line.hours_per_day, 'changed', v_changed);
  END LOOP;

  -- 3. write.
  FOR v_in IN
    SELECT (e ->> 'id')::uuid AS id, (e ->> 'new_id')::uuid AS new_id
      FROM jsonb_array_elements(v_plan) e WHERE (e ->> 'changed')::boolean
  LOOP
    IF v_in.new_id IS NULL THEN
      UPDATE public.idof_entries SET hours_per_day = p_after WHERE id = v_in.id;
    ELSE
      SELECT * INTO v_line FROM public.idof_entries i WHERE i.id = v_in.id;
      -- The BEFORE INSERT stamp would blank or re-attribute accounting_informed_by: hand it the line's own name (or none).
      PERFORM set_config('eaglewatch.idof_actor', coalesce(v_line.accounting_informed_by::text, ''), true);
      -- The whole row, so a column added later is carried too.
      INSERT INTO public.idof_entries
      SELECT * FROM jsonb_populate_record(NULL::public.idof_entries, to_jsonb(v_line) || jsonb_build_object(
        'id', v_in.new_id, 'start_date', p_from, 'hours_per_day', p_after,
        'import_row_ref', NULL, 'import_run_id', NULL, 'updated_at', now()));
      -- Found by what the run lists, not by import_run_id: a copy has none and can be split again.
      UPDATE public.idof_import_runs r
         SET created_entry_ids = CASE WHEN r.created_entry_ids @> ARRAY[v_in.id] THEN r.created_entry_ids || v_in.new_id ELSE r.created_entry_ids END,
             enriched = CASE WHEN r.enriched ? v_in.id::text
                             THEN r.enriched || jsonb_build_object(v_in.new_id::text, r.enriched -> v_in.id::text) ELSE r.enriched END
       WHERE r.created_entry_ids @> ARRAY[v_in.id] OR r.enriched ? v_in.id::text;
      PERFORM set_config('eaglewatch.idof_actor', p_actor::text, true);
      UPDATE public.idof_entries
         SET end_date = p_from - 1, hours_per_day = coalesce(p_before, v_line.hours_per_day), synthetic_end_date = false,
             auto_close_when_ended = NULL, auto_close_answered_by = NULL, auto_close_answered_at = NULL
       WHERE id = v_in.id;
    END IF;
  END LOOP;

  -- updated_at of every written row is now() (the touch trigger, and the copy above): undo matches on it.
  RETURN jsonb_build_object('outcome', 'changed', 'changed_at', now()::text, 'lines', v_plan);
END $$;
REVOKE ALL ON FUNCTION public.change_idof_hours_from(uuid, jsonb, date, numeric, numeric, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.change_idof_hours_from(uuid, jsonb, date, numeric, numeric, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.undo_idof_hours_change(p_detachment_id uuid, p_lines jsonb, p_changed_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  -- the columns in which a split leaves a line and its copy different
  v_split constant text[] := ARRAY['id', 'start_date', 'end_date', 'hours_per_day', 'import_row_ref', 'import_run_id', 'updated_at',
    'synthetic_end_date', 'auto_close_when_ended', 'auto_close_answered_by', 'auto_close_answered_at'];
  v_ids  uuid[];
  v_in   record;
  v_line public.idof_entries%ROWTYPE;
  v_copy public.idof_entries%ROWTYPE;
BEGIN
  PERFORM 1 FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;
  IF NOT FOUND OR jsonb_typeof(p_lines) IS DISTINCT FROM 'array' THEN
    RETURN jsonb_build_object('outcome', 'not_found', 'line_id', NULL);
  END IF;
  SELECT array_agg(x.id) INTO v_ids
    FROM jsonb_array_elements(p_lines) e CROSS JOIN LATERAL (VALUES ((e ->> 'id')::uuid), ((e ->> 'new_id')::uuid)) x (id)
   WHERE x.id IS NOT NULL;
  IF v_ids IS NULL OR cardinality(v_ids) <> (SELECT count(DISTINCT x) FROM unnest(v_ids) x) THEN
    RETURN jsonb_build_object('outcome', 'not_found', 'line_id', NULL);
  END IF;
  PERFORM 1 FROM public.idof_entries i WHERE i.detachment_id = p_detachment_id AND i.id = ANY (v_ids) ORDER BY i.id FOR UPDATE;

  -- The list comes back from the browser and new_id is deleted: every line and every copy must still be exactly as the change left it,
  -- and the copy must be the continuation of its own line (it starts the day after, and differs only in what a split changes).
  FOR v_in IN
    SELECT (e ->> 'id')::uuid AS id, (e ->> 'new_id')::uuid AS new_id, (e ->> 'old_hours')::numeric AS old_hours
      FROM jsonb_array_elements(p_lines) e ORDER BY 1
  LOOP
    SELECT * INTO v_line FROM public.idof_entries i WHERE i.id = v_in.id AND i.detachment_id = p_detachment_id;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('outcome', 'not_found', 'line_id', v_in.id);
    END IF;
    IF v_line.updated_at IS DISTINCT FROM p_changed_at OR v_in.old_hours IS NULL OR v_in.old_hours <= 0 OR v_in.old_hours > 24 THEN
      RETURN jsonb_build_object('outcome', 'stale', 'line_id', v_in.id);
    END IF;
    -- The change never writes a report-owned or a decrease line, so an undo that names one is not an undo.
    IF v_line.augmentation_report_id IS NOT NULL OR v_line.request_type = 'decrease' THEN
      RETURN jsonb_build_object('outcome', 'stale', 'line_id', v_in.id);
    END IF;
    -- A decrease added since: the change's own check, on the dates whose hours this would move (the line's, then the copy's).
    IF v_in.old_hours <> v_line.hours_per_day AND public.idof_hours_hit_decrease(v_line, v_line.start_date, v_line.end_date) THEN
      RETURN jsonb_build_object('outcome', 'decrease_line', 'line_id', v_in.id);
    END IF;
    CONTINUE WHEN v_in.new_id IS NULL;
    SELECT * INTO v_copy FROM public.idof_entries i WHERE i.id = v_in.new_id AND i.detachment_id = p_detachment_id;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('outcome', 'not_found', 'line_id', v_in.id);
    END IF;
    IF v_copy.updated_at IS DISTINCT FROM p_changed_at OR v_copy.start_date IS DISTINCT FROM v_line.end_date + 1
       OR v_copy.augmentation_report_id IS NOT NULL
       OR to_jsonb(v_copy) - v_split IS DISTINCT FROM to_jsonb(v_line) - v_split THEN
      RETURN jsonb_build_object('outcome', 'stale', 'line_id', v_in.id);
    END IF;
    IF v_in.old_hours <> v_copy.hours_per_day AND public.idof_hours_hit_decrease(v_copy, v_copy.start_date, v_copy.end_date) THEN
      RETURN jsonb_build_object('outcome', 'decrease_line', 'line_id', v_in.id);
    END IF;
  END LOOP;

  FOR v_in IN
    SELECT (e ->> 'id')::uuid AS id, (e ->> 'new_id')::uuid AS new_id, (e ->> 'old_hours')::numeric AS old_hours
      FROM jsonb_array_elements(p_lines) e ORDER BY 1
  LOOP
    IF v_in.new_id IS NULL THEN
      UPDATE public.idof_entries SET hours_per_day = v_in.old_hours WHERE id = v_in.id;
    ELSE
      DELETE FROM public.idof_entries i WHERE i.id = v_in.new_id RETURNING * INTO v_copy;
      UPDATE public.idof_import_runs
         SET created_entry_ids = array_remove(created_entry_ids, v_in.new_id), enriched = enriched - v_in.new_id::text
       WHERE created_entry_ids @> ARRAY[v_in.new_id] OR enriched ? v_in.new_id::text;
      UPDATE public.idof_entries
         SET end_date = v_copy.end_date, hours_per_day = v_in.old_hours, synthetic_end_date = v_copy.synthetic_end_date,
             auto_close_when_ended = v_copy.auto_close_when_ended, auto_close_answered_by = v_copy.auto_close_answered_by,
             auto_close_answered_at = v_copy.auto_close_answered_at
       WHERE id = v_in.id;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('outcome', 'undone');
END $$;
REVOKE ALL ON FUNCTION public.undo_idof_hours_change(uuid, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.undo_idof_hours_change(uuid, jsonb, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.save_idof_entry_if_unchanged(
  p_detachment_id uuid, p_id uuid, p_row jsonb, p_answer text, p_actor uuid, p_expect_synthetic boolean, p_expect jsonb)
RETURNS TABLE (outcome text, id uuid, store_status text, store_end_date date, ask boolean)
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_line public.idof_entries%ROWTYPE;
BEGIN
  -- save_idof_entry's own two locks, in its order, taken first so the comparison holds until it writes.
  PERFORM 1 FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;
  SELECT * INTO v_line FROM public.idof_entries i WHERE i.id = p_id AND i.detachment_id = p_detachment_id FOR UPDATE;
  -- A missing detachment or line, and a report-owned line, are not compared: save_idof_entry answers those.
  IF FOUND AND v_line.augmentation_report_id IS NULL
     AND (v_line.hours_per_day IS DISTINCT FROM (p_expect ->> 'hours_per_day')::numeric
       OR v_line.start_date IS DISTINCT FROM (p_expect ->> 'start_date')::date
       OR v_line.end_date IS DISTINCT FROM (p_expect ->> 'end_date')::date) THEN
    RETURN QUERY SELECT 'stale'::text, p_id, NULL::text, NULL::date, false;
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM public.save_idof_entry('update', p_detachment_id, p_id, p_row, p_answer, p_actor, p_expect_synthetic);
END $$;
REVOKE ALL ON FUNCTION public.save_idof_entry_if_unchanged(uuid, uuid, jsonb, text, uuid, boolean, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_idof_entry_if_unchanged(uuid, uuid, jsonb, text, uuid, boolean, jsonb) TO service_role;

-- ── Postcondition: accumulate every defect, raise once ──────────────────────────────────────────────────
DO $$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_fn regprocedure;
  v_cfg text[];
  p text;
BEGIN
  FOREACH p IN ARRAY ARRAY['public.change_idof_hours_from(uuid,jsonb,date,numeric,numeric,uuid)',
                           'public.undo_idof_hours_change(uuid,jsonb,timestamptz)',
                           'public.idof_hours_hit_decrease(public.idof_entries,date,date)',
                           'public.save_idof_entry_if_unchanged(uuid,uuid,jsonb,text,uuid,boolean,jsonb)'] LOOP
    v_fn := to_regprocedure(p);
    IF v_fn IS NULL THEN
      problems := problems || format('function %s is missing', p);
    ELSE
      SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = v_fn::oid;
      IF (SELECT prosecdef FROM pg_proc WHERE oid = v_fn::oid) THEN problems := problems || format('%s must be SECURITY INVOKER', p); END IF;
      IF v_cfg IS NULL OR NOT (v_cfg @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s']) THEN problems := problems || format('%s settings are not pinned (%s)', p, coalesce(array_to_string(v_cfg, ','), 'none')); END IF;
      IF has_function_privilege('anon', v_fn, 'EXECUTE') OR has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN problems := problems || format('a session role can EXECUTE %s', p); END IF;
      IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN problems := problems || format('service_role cannot EXECUTE %s', p); END IF;
      IF EXISTS (SELECT 1 FROM pg_proc q, aclexplode(coalesce(q.proacl, acldefault('f', q.proowner))) a WHERE q.oid = v_fn::oid AND a.grantee = 0) THEN problems := problems || format('PUBLIC can EXECUTE %s', p); END IF;
    END IF;
  END LOOP;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'idof_hours_from_date: % postcondition(s) not met:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END $$;
