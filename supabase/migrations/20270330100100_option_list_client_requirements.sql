-- Client requirements, part B of 3: the uniform list also covers client_requirements.uniform_type, so a client default is canonicalised on
-- write, counted as usage, and follows a rename / merge / undo like a detachment's own value.
-- Goes live with part A (20270330100000), before the merge. Harmless to the running app: the new table is empty.
-- The four functions restate 20261006160000_option_lists.sql, changed only for uniform_type, with every SET and grant kept. Journal rows
-- written before this hold no 'client_requirements' key; option_list_undo's coalesce(..., '[]') covers them.

CREATE OR REPLACE FUNCTION public._option_list_usage_of(p_list_key text, p_norms text[])
RETURNS bigint
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
DECLARE n bigint := 0; c bigint;
BEGIN
  IF p_list_key = 'city' THEN
    SELECT count(*) INTO c FROM detachments WHERE _option_norm(city) = ANY(p_norms);            n := n + c;
    SELECT count(*) INTO c FROM employees WHERE _option_norm(city) = ANY(p_norms);              n := n + c;
    SELECT count(*) INTO c FROM accessibility_reports WHERE _option_norm(city) = ANY(p_norms);  n := n + c;
    SELECT count(*) INTO c FROM sa_soundoffs s
      WHERE EXISTS (SELECT 1 FROM unnest(s.cities) x WHERE _option_norm(x) = ANY(p_norms));     n := n + c;
  ELSIF p_list_key = 'offense' THEN
    SELECT count(*) INTO n FROM employee_offenses WHERE _option_norm(deviation) = ANY(p_norms);
  ELSIF p_list_key = 'uniform_item' THEN
    SELECT count(*) INTO n FROM uniform_releases WHERE _option_norm(item_name) = ANY(p_norms);
  ELSIF p_list_key = 'uniform_type' THEN
    SELECT count(*) INTO c FROM detachments WHERE _option_norm(uniform_type) = ANY(p_norms);          n := n + c;
    SELECT count(*) INTO c FROM client_requirements WHERE _option_norm(uniform_type) = ANY(p_norms);  n := n + c;
  ELSIF p_list_key = 'religion' THEN
    SELECT count(*) INTO n FROM employees WHERE _option_norm(religion) = ANY(p_norms);
  ELSE
    PERFORM _option_list_check_key(p_list_key);
  END IF;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION public._option_list_usage_of(text, text[]) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public._option_list_apply(p_list_key text, p_old_norms text[], p_new text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_rows jsonb := '{}'::jsonb; r jsonb;
BEGIN
  IF p_list_key = 'city' THEN
    WITH b AS (SELECT id, city AS before, geocode_stale AS stale_before FROM detachments
                WHERE _option_norm(city) = ANY(p_old_norms) AND city IS DISTINCT FROM p_new FOR UPDATE),
         u AS (UPDATE detachments d SET city = p_new,
                      geocode_stale = CASE WHEN _option_norm(b.before) <> _option_norm(p_new) AND d.geocode_source IS DISTINCT FROM 'manual' THEN true ELSE d.geocode_stale END
                 FROM b WHERE d.id = b.id RETURNING d.id, b.before, b.stale_before, d.city AS after, d.geocode_stale AS stale_after)
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'before', before, 'after', after, 'stale_before', stale_before, 'stale_after', stale_after) ORDER BY id), '[]'::jsonb) INTO r FROM u;
    v_rows := v_rows || jsonb_build_object('detachments', r);
    v_rows := v_rows || jsonb_build_object('employees', _option_list_apply_col('public.employees', 'city', p_old_norms, p_new));
    v_rows := v_rows || jsonb_build_object('accessibility_reports', _option_list_apply_col('public.accessibility_reports', 'city', p_old_norms, p_new));
    WITH b AS (SELECT id, cities AS before FROM sa_soundoffs s
                WHERE EXISTS (SELECT 1 FROM unnest(s.cities) x WHERE _option_norm(x) = ANY(p_old_norms))
                  AND s.cities IS DISTINCT FROM _option_list_city_set(s.cities, p_old_norms, p_new) FOR UPDATE),
         u AS (UPDATE sa_soundoffs s SET cities = _option_list_city_set(s.cities, p_old_norms, p_new)
                 FROM b WHERE s.id = b.id RETURNING s.id, b.before, s.cities AS after)
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'before', to_jsonb(before), 'after', to_jsonb(after)) ORDER BY id), '[]'::jsonb) INTO r FROM u;
    v_rows := v_rows || jsonb_build_object('sa_soundoffs', r);
  ELSIF p_list_key = 'offense' THEN
    v_rows := jsonb_build_object('employee_offenses', _option_list_apply_col('public.employee_offenses', 'deviation', p_old_norms, p_new));
  ELSIF p_list_key = 'uniform_item' THEN
    v_rows := jsonb_build_object('uniform_releases', _option_list_apply_col('public.uniform_releases', 'item_name', p_old_norms, p_new));
  ELSIF p_list_key = 'uniform_type' THEN
    v_rows := jsonb_build_object('detachments', _option_list_apply_col('public.detachments', 'uniform_type', p_old_norms, p_new));
    v_rows := v_rows || jsonb_build_object('client_requirements', _option_list_apply_col('public.client_requirements', 'uniform_type', p_old_norms, p_new));
  ELSIF p_list_key = 'religion' THEN
    v_rows := jsonb_build_object('employees', _option_list_apply_col('public.employees', 'religion', p_old_norms, p_new));
  ELSE
    PERFORM _option_list_check_key(p_list_key);
  END IF;
  RETURN jsonb_build_object(
    'counts', (SELECT coalesce(jsonb_object_agg(k, jsonb_array_length(v)), '{}'::jsonb) FROM jsonb_each(v_rows) AS e(k, v)),
    'rows', v_rows);
END $$;
REVOKE ALL ON FUNCTION public._option_list_apply(text, text[], text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.option_list_usage(p_list_key text)
RETURNS TABLE (id uuid, label text, usage bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  PERFORM _option_list_check_key(p_list_key);
  -- A record belongs to an entry when its norm is the entry's label norm OR one of its
  -- alias norms (old spellings). `ent` maps every such norm to its entry. Simple columns
  -- are counted per norm and summed up per entry; a soundoff row is counted ONCE per
  -- entry even when it holds both the entry's spelling and an old one (DISTINCT per
  -- row and entry). Still one set-based query: it runs on every detachment form load.
  RETURN QUERY
  WITH ent AS (
    SELECT o.id AS eid, lower(o.label) AS k FROM option_list_values o WHERE o.list_key = p_list_key
    UNION ALL
    SELECT a.option_id, a.alias_norm FROM option_list_aliases a WHERE a.list_key = p_list_key),
  simple AS (
    SELECT t.k, count(*)::bigint AS n FROM (
      SELECT _option_norm(d.city) AS k FROM detachments d WHERE p_list_key = 'city'
      UNION ALL SELECT _option_norm(e.city) FROM employees e WHERE p_list_key = 'city'
      UNION ALL SELECT _option_norm(a.city) FROM accessibility_reports a WHERE p_list_key = 'city'
      UNION ALL SELECT _option_norm(o.deviation) FROM employee_offenses o WHERE p_list_key = 'offense'
      UNION ALL SELECT _option_norm(u.item_name) FROM uniform_releases u WHERE p_list_key = 'uniform_item'
      UNION ALL SELECT _option_norm(d.uniform_type) FROM detachments d WHERE p_list_key = 'uniform_type'
      UNION ALL SELECT _option_norm(r.uniform_type) FROM client_requirements r WHERE p_list_key = 'uniform_type'
      UNION ALL SELECT _option_norm(e.religion) FROM employees e WHERE p_list_key = 'religion'
    ) t WHERE t.k IS NOT NULL AND t.k <> '' GROUP BY t.k),
  per_entry AS (
    SELECT e.eid, sum(s.n) AS n FROM ent e JOIN simple s ON s.k = e.k GROUP BY e.eid),
  sound AS (
    SELECT z.eid, count(*)::bigint AS n FROM (
      SELECT DISTINCT s.id AS sid, e.eid FROM sa_soundoffs s
        CROSS JOIN LATERAL unnest(s.cities) AS u(x)
        JOIN ent e ON e.k = _option_norm(u.x)
       WHERE p_list_key = 'city') z
     GROUP BY z.eid)
  SELECT v.id, v.label, (coalesce(pe.n, 0) + coalesce(so.n, 0))::bigint
    FROM option_list_values v
    LEFT JOIN per_entry pe ON pe.eid = v.id
    LEFT JOIN sound so ON so.eid = v.id
   WHERE v.list_key = p_list_key
   ORDER BY lower(v.label), v.id;
END $$;
REVOKE ALL ON FUNCTION public.option_list_usage(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.option_list_usage(text) TO service_role;

CREATE OR REPLACE FUNCTION public.option_list_undo(p_change_id bigint, p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c option_list_changes%ROWTYPE;
  v_cur option_list_values%ROWTYPE;
  v_restored jsonb := '{}'::jsonb; v_ids jsonb := '{}'::jsonb; v_skipped jsonb := '[]'::jsonb;
  t record; v_res jsonb; v_done jsonb; v_rows jsonb; v_later bigint; v_alias text; v_owner text;
BEGIN
  PERFORM _option_list_lock(NULL);   -- exclusive, with lock_timeout (see _option_list_lock)
  SELECT * INTO c FROM option_list_changes WHERE id = p_change_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'option_change_not_found' USING ERRCODE = 'P0002'; END IF;
  IF c.action NOT IN ('rename', 'merge', 'delete') THEN RAISE EXCEPTION 'option_undo_unsupported' USING ERRCODE = '22023'; END IF;
  IF c.undone_at IS NOT NULL THEN RAISE EXCEPTION 'option_change_already_undone' USING ERRCODE = '22023'; END IF;
  v_later := _option_list_blocking_change(c.id);
  IF v_later IS NOT NULL THEN
    RAISE EXCEPTION 'option_undo_blocked' USING ERRCODE = '22023', HINT = v_later::text;
  END IF;
  PERFORM set_config('option_list.recovering', 'on', true);

  IF c.list_key = 'nct_label' THEN
    IF NOT EXISTS (SELECT 1 FROM non_conforming_tag_labels WHERE id = c.option_id) THEN
      RAISE EXCEPTION 'option_undo_conflict' USING ERRCODE = '22023', HINT = format('“%s” no longer exists.', c.to_label);
    END IF;
    IF EXISTS (SELECT 1 FROM non_conforming_tag_labels WHERE lower(btrim(label)) = lower(btrim(c.from_label))) THEN
      RAISE EXCEPTION 'option_undo_conflict' USING ERRCODE = '22023', HINT = format('%s exists again as a label.', c.from_label);
    END IF;
    INSERT INTO non_conforming_tag_labels (id, label, sort_order, active)
    VALUES (c.source_id, c.from_label, coalesce((c.detail->'source_row'->>'sort_order')::int, 0),
            coalesce((c.detail->'source_row'->>'active')::boolean, true));
    v_rows := coalesce(c.affected_rows->'non_conforming_tags', '[]'::jsonb);
    WITH r AS (SELECT (e->>'id')::uuid AS id FROM jsonb_array_elements(v_rows) e),
         u AS (UPDATE non_conforming_tags x SET label_id = c.source_id FROM r WHERE x.id = r.id AND x.label_id = c.option_id RETURNING x.id)
    SELECT coalesce(jsonb_agg(id), '[]'::jsonb) INTO v_done FROM u;
    v_restored := jsonb_build_object('non_conforming_tags', jsonb_array_length(v_done));
    v_ids := jsonb_build_object('non_conforming_tags', v_done);
    v_skipped := (SELECT coalesce(jsonb_agg(jsonb_build_object('table', 'non_conforming_tags', 'id', e->'id')), '[]'::jsonb)
                    FROM jsonb_array_elements(v_rows) e WHERE NOT v_done @> jsonb_build_array(e->'id'));
  ELSIF c.list_key = 'store_type' THEN
    IF NOT EXISTS (SELECT 1 FROM store_types WHERE id = c.option_id) THEN
      RAISE EXCEPTION 'option_undo_conflict' USING ERRCODE = '22023', HINT = format('“%s” no longer exists.', c.to_label);
    END IF;
    IF EXISTS (SELECT 1 FROM store_types WHERE lower(btrim(name)) = lower(btrim(c.from_label))) THEN
      RAISE EXCEPTION 'option_undo_conflict' USING ERRCODE = '22023', HINT = format('%s exists again as a store type.', c.from_label);
    END IF;
    INSERT INTO store_types (id, name, client_id)
    VALUES (c.source_id, c.from_label, (c.detail->'source_row'->>'client_id')::uuid);
    v_rows := coalesce(c.affected_rows->'stores', '[]'::jsonb);
    WITH r AS (SELECT (e->>'id')::uuid AS id FROM jsonb_array_elements(v_rows) e),
         u AS (UPDATE stores x SET store_type_id = c.source_id FROM r WHERE x.id = r.id AND x.store_type_id = c.option_id RETURNING x.id)
    SELECT coalesce(jsonb_agg(id), '[]'::jsonb) INTO v_done FROM u;
    v_restored := jsonb_build_object('stores', jsonb_array_length(v_done));
    v_ids := jsonb_build_object('stores', v_done);
    v_skipped := (SELECT coalesce(jsonb_agg(jsonb_build_object('table', 'stores', 'id', e->'id')), '[]'::jsonb)
                    FROM jsonb_array_elements(v_rows) e WHERE NOT v_done @> jsonb_build_array(e->'id'));
  ELSE
    PERFORM _option_list_check_key(c.list_key);
    -- 1. the dictionary
    IF c.action = 'rename' THEN
      SELECT * INTO v_cur FROM option_list_values WHERE id = c.option_id FOR UPDATE;
      IF NOT FOUND OR v_cur.label <> c.to_label THEN
        RAISE EXCEPTION 'option_undo_conflict' USING ERRCODE = '22023', HINT = 'The entry was changed again after this rename.';
      END IF;
      IF EXISTS (SELECT 1 FROM option_list_values WHERE list_key = c.list_key AND lower(label) = lower(c.from_label) AND id <> c.option_id) THEN
        RAISE EXCEPTION 'option_undo_conflict' USING ERRCODE = '22023', HINT = format('%s exists again as a separate entry.', c.from_label);
      END IF;
      DELETE FROM option_list_aliases WHERE list_key = c.list_key AND alias_norm = lower(c.from_label) AND option_id = c.option_id;
      UPDATE option_list_values SET label = c.from_label, updated_at = now() WHERE id = c.option_id;
      IF lower(c.from_label) <> lower(c.to_label) THEN
        INSERT INTO option_list_aliases (list_key, alias_norm, option_id) VALUES (c.list_key, lower(c.to_label), c.option_id)
        ON CONFLICT (list_key, alias_norm) DO UPDATE SET option_id = EXCLUDED.option_id;
      END IF;
    ELSE
      IF EXISTS (SELECT 1 FROM option_list_values WHERE list_key = c.list_key AND lower(label) = lower(c.from_label)) THEN
        RAISE EXCEPTION 'option_undo_conflict' USING ERRCODE = '22023', HINT = format('%s exists again as an entry.', c.from_label);
      END IF;
      -- Its OWN name must not be another entry's old spelling now (rev 3.3, Codex P2):
      -- delete A, re-add A, rename it to B leaves alias a → B. Re-creating A would
      -- shadow that alias (resolve checks entries first), so stale saves meant for B
      -- would land on A. A merge's own alias legitimately sits on its target.
      SELECT o.label INTO v_owner FROM option_list_aliases a JOIN option_list_values o ON o.id = a.option_id
       WHERE a.list_key = c.list_key AND a.alias_norm = lower(c.from_label)
         AND (c.action = 'delete' OR a.option_id <> c.option_id);
      IF FOUND THEN
        RAISE EXCEPTION 'option_undo_conflict' USING ERRCODE = '22023',
          HINT = format('“%s” is now an old spelling of “%s”.', c.from_label, v_owner);
      END IF;
      IF c.action = 'delete' THEN
        -- A deleted entry's old spellings come back with it, unless one now names
        -- or aliases another entry (a stale form re-created it after the delete).
        FOR v_alias IN SELECT jsonb_array_elements_text(coalesce(c.detail->'source_aliases', '[]'::jsonb)) LOOP
          IF EXISTS (SELECT 1 FROM option_list_values WHERE list_key = c.list_key AND lower(label) = v_alias)
             OR EXISTS (SELECT 1 FROM option_list_aliases WHERE list_key = c.list_key AND alias_norm = v_alias) THEN
            RAISE EXCEPTION 'option_undo_conflict' USING ERRCODE = '22023',
              HINT = format('The old spelling “%s” now belongs to another entry.', v_alias);
          END IF;
        END LOOP;
      END IF;
      INSERT INTO option_list_values (id, list_key, label, created_by)
      VALUES (coalesce(c.source_id, c.option_id), c.list_key, c.from_label, p_actor);
      IF c.action = 'merge' THEN
        UPDATE option_list_aliases SET option_id = c.source_id
         WHERE list_key = c.list_key AND option_id = c.option_id
           AND alias_norm IN (SELECT jsonb_array_elements_text(c.detail->'source_aliases'));
        DELETE FROM option_list_aliases WHERE list_key = c.list_key AND alias_norm = lower(c.from_label);
      ELSE
        INSERT INTO option_list_aliases (list_key, alias_norm, option_id)
        SELECT c.list_key, a, c.option_id FROM jsonb_array_elements_text(coalesce(c.detail->'source_aliases', '[]'::jsonb)) a;
      END IF;
    END IF;
    -- 2. the records (same table map as _option_list_apply)
    FOR t IN SELECT * FROM (VALUES
        ('city', 'detachments', 'city'), ('city', 'employees', 'city'), ('city', 'accessibility_reports', 'city'),
        ('offense', 'employee_offenses', 'deviation'), ('uniform_item', 'uniform_releases', 'item_name'),
        ('uniform_type', 'detachments', 'uniform_type'), ('uniform_type', 'client_requirements', 'uniform_type'),
        ('religion', 'employees', 'religion')) AS m(k, tbl, col)
      WHERE m.k = c.list_key LOOP
      v_res := _option_list_restore_col(format('public.%I', t.tbl)::regclass, t.col,
                 coalesce(c.affected_rows->t.tbl, '[]'::jsonb), t.tbl = 'detachments' AND t.col = 'city');
      v_restored := v_restored || jsonb_build_object(t.tbl, v_res->'restored');
      v_ids := v_ids || jsonb_build_object(t.tbl, v_res->'ids');
      v_skipped := v_skipped || (SELECT coalesce(jsonb_agg(jsonb_build_object('table', t.tbl, 'id', x)), '[]'::jsonb)
                                   FROM jsonb_array_elements(v_res->'skipped') x);
    END LOOP;
    IF c.list_key = 'city' THEN
      v_rows := coalesce(c.affected_rows->'sa_soundoffs', '[]'::jsonb);
      WITH r AS (SELECT (e->>'id')::uuid AS id, e->'before' AS b, e->'after' AS a FROM jsonb_array_elements(v_rows) e),
           u AS (UPDATE sa_soundoffs s
                    SET cities = CASE WHEN jsonb_typeof(r.b) = 'array'
                                      THEN ARRAY(SELECT q.x FROM jsonb_array_elements_text(r.b) WITH ORDINALITY AS q(x, n) ORDER BY q.n) END
                   FROM r WHERE s.id = r.id AND to_jsonb(s.cities) = r.a RETURNING s.id)
      SELECT coalesce(jsonb_agg(id), '[]'::jsonb) INTO v_done FROM u;
      v_restored := v_restored || jsonb_build_object('sa_soundoffs', jsonb_array_length(v_done));
      v_ids := v_ids || jsonb_build_object('sa_soundoffs', v_done);
      v_skipped := v_skipped || (SELECT coalesce(jsonb_agg(jsonb_build_object('table', 'sa_soundoffs', 'id', e->'id')), '[]'::jsonb)
                                   FROM jsonb_array_elements(v_rows) e WHERE NOT v_done @> jsonb_build_array(e->'id'));
    END IF;
  END IF;

  UPDATE option_list_changes SET undone_at = now(), undone_by = p_actor WHERE id = c.id;
  INSERT INTO option_list_changes (list_key, action, option_id, source_id, from_label, to_label, actor, counts, detail)
  VALUES (c.list_key, 'undo', c.option_id, c.source_id, coalesce(c.to_label, c.from_label), c.from_label, p_actor,
          v_restored, jsonb_build_object('undo_of', c.id, 'skipped', v_skipped));
  RETURN jsonb_build_object('restored', v_restored, 'restored_ids', v_ids, 'skipped', v_skipped,
    'list_key', c.list_key, 'action', c.action, 'option_id', c.option_id, 'source_id', c.source_id,
    'from_label', c.from_label, 'to_label', c.to_label);
END $$;
REVOKE ALL ON FUNCTION public.option_list_undo(bigint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.option_list_undo(bigint, uuid) TO service_role;

-- Write-time triggers for the new column, as on detachments (option_list_canon_detachments).
CREATE OR REPLACE FUNCTION public._option_list_canon_client_requirements()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- option_list_undo restores exact legacy values: no canonicalisation then.
  IF current_setting('option_list.recovering', true) = 'on' THEN RETURN NEW; END IF;
  IF NEW.uniform_type IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.uniform_type IS DISTINCT FROM OLD.uniform_type) THEN
    NEW.uniform_type := _option_list_resolve('uniform_type', NEW.uniform_type, auth.uid());
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public._option_list_canon_client_requirements() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER option_list_lock_client_requirements BEFORE INSERT OR UPDATE OF uniform_type ON public.client_requirements
  FOR EACH STATEMENT EXECUTE FUNCTION public._option_list_stmt_lock();
CREATE OR REPLACE TRIGGER option_list_canon_client_requirements BEFORE INSERT OR UPDATE OF uniform_type ON public.client_requirements
  FOR EACH ROW EXECUTE FUNCTION public._option_list_canon_client_requirements();
