-- Managed option lists — one admin-curated vocabulary per "pseudo master" text
-- field (city, offense, uniform_item, uniform_type, religion), backing the
-- ManagedCombobox (type to filter, add, rename/merge, delete-when-unused).
--
-- Spec: docs/superpowers/specs/2026-10-02-managed-combobox-design.md
--
-- Values stay TEXT on the record tables (no FK). Consistency is enforced at
-- WRITE TIME by triggers on every covered column, so it holds for every writer
-- (forms, imports, RPCs, stale tabs) without app hooks:
--   * a BEFORE … FOR EACH STATEMENT trigger takes pg_advisory_xact_lock_SHARED
--     on the ONE key 'option_list' BEFORE any row is locked;
--   * a BEFORE … FOR EACH ROW trigger canonicalises the value: existing option
--     (case/space-insensitive) → alias of a renamed/merged option → else ADD it.
-- The list RPCs take the EXCLUSIVE lock on that same key, so a rename/merge
-- waits for in-flight writers and later writers see its result (closes the
-- save-vs-rename race; aliases close the stale-form case). So do the two FK
-- merges (nct_label_merge, store_type_merge) and option_list_undo: every
-- journalled writer takes it FIRST, before any row lock, which is what keeps
-- undo's newest-first check sound against an uncommitted newer change.
-- All of them take it through _option_list_lock, which bounds the wait with a
-- 5s lock_timeout (a queued EXCLUSIVE request would otherwise stall every write).
-- ONE key for every list, on purpose: a city cascade fires the employees
-- statement trigger, which also covers religion (and detachments covers
-- uniform_type). Per-list keys would let a City rename and a Religion rename
-- each hold their own exclusive lock and wait for the other's shared one, which
-- is a deadlock. Renames are rare admin actions; serialising them costs
-- nothing.
-- Old spellings are RESERVED: renaming an entry onto another entry's alias
-- is refused (option_label_reserved), so a stale form never silently lands
-- on an unrelated entry.
-- An entry's records are those holding its label OR any of its old spellings (aliases):
-- a record saved under a renamed-away name after an undo is still that entry's, so usage,
-- delete and the next rename/merge all look at the label norm plus every alias norm. A
-- stale save of an old spelling also flags a non-manual detachment pin stale (its
-- coordinates were resolved for the old name).
--
-- All list writes go through SECURITY DEFINER RPCs callable by service_role
-- ONLY: section/classification RBAC exists in app code alone (see the
-- 20260930170000 header), so the TS server action gates (incl. ACTIVE status),
-- then calls these on the service key. Do NOT add auth.uid() checks to them.
--
-- Also hardens the two FK lookup tables the combobox manages:
--   * non_conforming_tag_labels: system_key for the 8 labels code/SQL match by
--     exact text (rehire clearance; compute_demand_snapshot's 7), a guard
--     trigger that refuses renaming/deleting them, case-insensitive uniqueness;
--   * store_types: case-insensitive uniqueness; stores.store_type_id becomes
--     ON DELETE RESTRICT (was SET NULL — in-use deletes silently cleared stores).
-- Every rename/merge/delete is journalled in option_list_changes, in the same
-- transaction, with each affected row's id AND exact prior value (see the
-- recovery note on that table).

-- ── text normalisation (parity with normalizeOptionLabel in lib/option-lists/registry.ts) ──
CREATE OR REPLACE FUNCTION public._option_clean_text(p text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$ SELECT btrim(regexp_replace(p, E'[\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]+', ' ', 'g')) $$;

CREATE OR REPLACE FUNCTION public._option_norm(p text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$ SELECT lower(public._option_clean_text(p)) $$;

REVOKE ALL ON FUNCTION public._option_clean_text(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._option_norm(text) FROM PUBLIC, anon, authenticated;

-- ── tables ───────────────────────────────────────────────────────────────────
CREATE TABLE public.option_list_values (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  list_key    text NOT NULL CHECK (list_key IN ('city', 'offense', 'uniform_item', 'uniform_type', 'religion')),
  label       text NOT NULL CHECK (label = public._option_clean_text(label) AND label <> '' AND char_length(label) <= 300),
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX option_list_values_key_label_ci ON public.option_list_values (list_key, lower(label));

ALTER TABLE public.option_list_values ENABLE ROW LEVEL SECURITY;
-- Read: active signed-in users, CITY ONLY (the guard-facing accessibility form
-- lists cities). Other lists hold restricted vocabulary (offense text mirrors
-- admin/supervisor-only employee_offenses) and are read on the service key by
-- gated server code.
CREATE POLICY option_list_values_read_city ON public.option_list_values
  FOR SELECT TO authenticated USING (list_key = 'city' AND (select public.is_active_user()));
-- No write policy on purpose: writes go through the service-role RPCs and the
-- SECURITY DEFINER write triggers below.
REVOKE ALL ON public.option_list_values FROM anon, authenticated;
GRANT SELECT ON public.option_list_values TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.option_list_values TO service_role;

-- Old spellings of renamed/merged options → the option they now resolve to.
CREATE TABLE public.option_list_aliases (
  list_key    text NOT NULL,
  alias_norm  text NOT NULL,
  option_id   uuid NOT NULL REFERENCES public.option_list_values(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (list_key, alias_norm)
);
ALTER TABLE public.option_list_aliases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.option_list_aliases FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.option_list_aliases TO service_role;

-- Transactional journal of every list mutation (lib/audit-log is best-effort;
-- this is not). affected_rows holds, per row, the exact `before` AND the actual
-- post-trigger `after` value (plus stale_before/stale_after for detachment
-- pins). option_list_undo(change_id) is the executable recovery: it restores
-- `before` only where a row still holds `after`, skips + reports the rest, and
-- re-creates merged-away / deleted entries under their original ids.
CREATE TABLE public.option_list_changes (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  list_key      text NOT NULL,          -- an option list key, or 'nct_label' / 'store_type'
  action        text NOT NULL CHECK (action IN ('rename', 'merge', 'delete', 'undo')),
  option_id     uuid,                   -- the entry renamed / merged INTO / deleted
  source_id     uuid,                   -- merge: the entry merged AWAY (now deleted)
  from_label    text NOT NULL,
  to_label      text,
  actor         uuid,
  counts        jsonb NOT NULL DEFAULT '{}'::jsonb,
  affected_rows jsonb NOT NULL DEFAULT '{}'::jsonb,  -- {table: [{id, before, …}]}
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb,  -- merge/delete: {source_aliases} | FK merge: {source_row}; undo: {undo_of, skipped}
  undone_at     timestamptz,
  undone_by     uuid,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX option_list_changes_list_id ON public.option_list_changes (list_key, id DESC);  -- history + eligibility lookups
ALTER TABLE public.option_list_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.option_list_changes FROM anon, authenticated;
GRANT SELECT, INSERT ON public.option_list_changes TO service_role;

-- ── internal helpers (owner-only; called inside definer functions) ───────────
CREATE OR REPLACE FUNCTION public._option_list_check_key(p_list_key text)
RETURNS void
LANGUAGE plpgsql IMMUTABLE
AS $$
BEGIN
  IF p_list_key IS NULL OR p_list_key NOT IN ('city', 'offense', 'uniform_item', 'uniform_type', 'religion') THEN
    RAISE EXCEPTION 'option_list_unknown' USING ERRCODE = '22023';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public._option_list_clean(p_label text)
RETURNS text
LANGUAGE plpgsql IMMUTABLE
AS $$
DECLARE v text := coalesce(public._option_clean_text(p_label), '');
BEGIN
  IF v = '' THEN RAISE EXCEPTION 'option_label_empty' USING ERRCODE = '22023'; END IF;
  IF char_length(v) > 300 THEN RAISE EXCEPTION 'option_label_too_long' USING ERRCODE = '22023'; END IF;
  RETURN v;
END $$;

-- The EXCLUSIVE list lock, taken by every journalled writer (rename, merge, delete,
-- ensure, undo, both FK merges). One key for ALL lists (see header).
-- A pending EXCLUSIVE request queues every later SHARED request (every covered
-- write) behind it, so if it ever waits on a long or idle-in-transaction writer
-- the whole write path convoys. lock_timeout bounds that: the request gives up
-- after 5s (SQLSTATE 55P03, mapped to "try again" in the app). It is set only
-- around the acquisition and the previous value restored, so it does not
-- shorten any other lock wait later in the same transaction. The argument is
-- unused (there is one key); callers pass what they are locking for the reader.
CREATE OR REPLACE FUNCTION public._option_list_lock(p_list_key text)
RETURNS void
LANGUAGE plpgsql VOLATILE
AS $$
DECLARE v_prev text := current_setting('lock_timeout');
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM pg_advisory_xact_lock(hashtext('option_list'));
  PERFORM set_config('lock_timeout', v_prev, true);
END $$;

-- Canonical spelling for a value written to a covered column:
-- option (case/space-insensitive) → alias target → else add it. A value that
-- cannot be listed (empty / > 300 chars) is returned unchanged.
CREATE OR REPLACE FUNCTION public._option_list_resolve(p_list_key text, p_value text, p_actor uuid)
RETURNS text
LANGUAGE plpgsql VOLATILE
SET search_path = public, pg_temp
AS $$
DECLARE v text := _option_clean_text(p_value); v_label text;
BEGIN
  IF v IS NULL OR v = '' OR char_length(v) > 300 THEN RETURN p_value; END IF;
  SELECT label INTO v_label FROM option_list_values WHERE list_key = p_list_key AND lower(label) = lower(v);
  IF FOUND THEN RETURN v_label; END IF;
  SELECT o.label INTO v_label FROM option_list_aliases a JOIN option_list_values o ON o.id = a.option_id
   WHERE a.list_key = p_list_key AND a.alias_norm = lower(v);
  IF FOUND THEN RETURN v_label; END IF;
  INSERT INTO option_list_values (list_key, label, created_by) VALUES (p_list_key, v, p_actor)
  ON CONFLICT (list_key, lower(label)) DO NOTHING;
  SELECT label INTO v_label FROM option_list_values WHERE list_key = p_list_key AND lower(label) = lower(v);
  RETURN coalesce(v_label, v);
END $$;

-- A city array as a normalised SET: every old spelling (the entry's label AND its
-- aliases, as normalised keys) → new, de-duped by normalised key keeping first
-- position; the target group always carries p_new's spelling.
CREATE OR REPLACE FUNCTION public._option_list_city_set(p_arr text[], p_old_norms text[], p_new text)
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(array_agg(v ORDER BY first_ord), ARRAY[]::text[]) FROM (
    SELECT CASE WHEN k = _option_norm(p_new) THEN p_new ELSE (array_agg(m ORDER BY ord))[1] END AS v, min(ord) AS first_ord
      FROM (SELECT CASE WHEN _option_norm(x) = ANY(p_old_norms) THEN p_new ELSE x END AS m,
                   CASE WHEN _option_norm(x) = ANY(p_old_norms) THEN _option_norm(p_new) ELSE _option_norm(x) END AS k,
                   ord
              FROM unnest(p_arr) WITH ORDINALITY AS u(x, ord)) t
     GROUP BY k) q
$$;

-- How many records use ANY of a set of (normalised) values: an entry's records are
-- those holding its label's norm OR any of its old spellings (alias norms), because
-- a record saved under an old spelling after a rename/undo is still that entry's.
-- Soundoff rows count once.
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
    SELECT count(*) INTO n FROM detachments WHERE _option_norm(uniform_type) = ANY(p_norms);
  ELSIF p_list_key = 'religion' THEN
    SELECT count(*) INTO n FROM employees WHERE _option_norm(religion) = ANY(p_norms);
  ELSE
    PERFORM _option_list_check_key(p_list_key);
  END IF;
  RETURN n;
END $$;

-- One simple text column: rewrite rows whose value normalises to ANY of
-- p_old_norms (the entry's label and its old spellings) → p_new, returning
-- [{id, before, after}] (after = the stored, post-trigger value) so
-- option_list_undo can restore exact values safely.
-- p_table / p_col are only ever the literal constants passed by
-- _option_list_apply below (never caller input); %I / %s quote them anyway.
CREATE OR REPLACE FUNCTION public._option_list_apply_col(p_table regclass, p_col text, p_old_norms text[], p_new text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE
SET search_path = public, pg_temp
AS $$
DECLARE v_rows jsonb;
BEGIN
  EXECUTE format(
    'WITH b AS (SELECT id, %1$I AS before FROM %2$s WHERE public._option_norm(%1$I) = ANY($1) AND %1$I IS DISTINCT FROM $2 FOR UPDATE),
          u AS (UPDATE %2$s t SET %1$I = $2 FROM b WHERE t.id = b.id RETURNING t.id, b.before, t.%1$I AS after)
     SELECT coalesce(jsonb_agg(jsonb_build_object(''id'', id, ''before'', before, ''after'', after) ORDER BY id), ''[]''::jsonb) FROM u',
    p_col, p_table)
  USING p_old_norms, p_new INTO v_rows;
  RETURN v_rows;
END $$;

-- Rewrite every record whose value normalises to ANY of p_old_norms (the entry's
-- label norm plus every alias norm, captured by the caller BEFORE it touches the
-- alias table) → p_new.
-- Returns {"counts": {table: n}, "rows": {table: [{id, before, …}]}}. `before`
-- is the exact pre-change value (a whole array for sa_soundoffs), so a merge
-- that collapsed ['A','B'] and ['A'] to ['B'] is still reversible. Detachment
-- pins (non-manual) are flagged stale PER ROW, only when that row's own value
-- REALLY changes name (a case/space-only change flags nothing; an old-spelling
-- row moved to the new name does); the prior flag is journalled as `stale_before`.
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
  ELSIF p_list_key = 'religion' THEN
    v_rows := jsonb_build_object('employees', _option_list_apply_col('public.employees', 'religion', p_old_norms, p_new));
  ELSE
    PERFORM _option_list_check_key(p_list_key);
  END IF;
  RETURN jsonb_build_object(
    'counts', (SELECT coalesce(jsonb_object_agg(k, jsonb_array_length(v)), '{}'::jsonb) FROM jsonb_each(v_rows) AS e(k, v)),
    'rows', v_rows);
END $$;

REVOKE ALL ON FUNCTION public._option_list_check_key(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._option_list_clean(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._option_list_lock(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._option_list_resolve(text, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._option_list_city_set(text[], text[], text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._option_list_usage_of(text, text[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._option_list_apply_col(regclass, text, text[], text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._option_list_apply(text, text[], text) FROM PUBLIC, anon, authenticated;

-- ── public RPCs (service_role only) ──────────────────────────────────────────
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

-- Explicit "Add" from the dropdown. An alias of a merged-away spelling resolves
-- to its target (via_alias = true) instead of re-creating the old typo.
CREATE OR REPLACE FUNCTION public.option_list_ensure(p_list_key text, p_label text, p_actor uuid)
RETURNS TABLE (id uuid, label text, created boolean, via_alias boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_label text; v_row option_list_values%ROWTYPE; v_id uuid;
BEGIN
  PERFORM _option_list_check_key(p_list_key);
  v_label := _option_list_clean(p_label);
  PERFORM _option_list_lock(p_list_key);
  SELECT * INTO v_row FROM option_list_values o WHERE o.list_key = p_list_key AND lower(o.label) = lower(v_label);
  IF FOUND THEN RETURN QUERY SELECT v_row.id, v_row.label, false, false; RETURN; END IF;
  SELECT o.* INTO v_row FROM option_list_aliases a JOIN option_list_values o ON o.id = a.option_id
   WHERE a.list_key = p_list_key AND a.alias_norm = lower(v_label);
  IF FOUND THEN RETURN QUERY SELECT v_row.id, v_row.label, false, true; RETURN; END IF;
  INSERT INTO option_list_values (list_key, label, created_by) VALUES (p_list_key, v_label, p_actor)
  RETURNING option_list_values.id INTO v_id;
  RETURN QUERY SELECT v_id, v_label, true, false;
END $$;

CREATE OR REPLACE FUNCTION public.option_list_rename(p_list_key text, p_id uuid, p_new_label text, p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_new text; v_src option_list_values%ROWTYPE; v_tgt option_list_values%ROWTYPE; v_res jsonb; v_affected bigint;
  v_src_aliases jsonb; v_alias_owner uuid; v_alias_owner_label text; v_change bigint; v_old_norms text[];
BEGIN
  PERFORM _option_list_check_key(p_list_key);
  v_new := _option_list_clean(p_new_label);
  PERFORM _option_list_lock(p_list_key);
  SELECT * INTO v_src FROM option_list_values WHERE id = p_id AND list_key = p_list_key FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'option_not_found' USING ERRCODE = 'P0002'; END IF;
  -- Every spelling that is THIS entry's records: its label and all its old spellings.
  -- Captured now, before the rename/merge touches the alias table.
  v_old_norms := ARRAY[lower(v_src.label)]
    || coalesce((SELECT array_agg(alias_norm) FROM option_list_aliases WHERE option_id = v_src.id), ARRAY[]::text[]);

  SELECT * INTO v_tgt FROM option_list_values
   WHERE list_key = p_list_key AND lower(label) = lower(v_new) AND id <> p_id;
  IF FOUND THEN
    -- MERGE src → tgt.
    v_res := _option_list_apply(p_list_key, v_old_norms, v_tgt.label);
    SELECT coalesce(jsonb_agg(alias_norm ORDER BY alias_norm), '[]'::jsonb) INTO v_src_aliases
      FROM option_list_aliases WHERE option_id = v_src.id;
    UPDATE option_list_aliases SET option_id = v_tgt.id WHERE option_id = v_src.id;
    INSERT INTO option_list_aliases (list_key, alias_norm, option_id) VALUES (p_list_key, lower(v_src.label), v_tgt.id)
    ON CONFLICT (list_key, alias_norm) DO UPDATE SET option_id = EXCLUDED.option_id;
    DELETE FROM option_list_values WHERE id = v_src.id;
    v_affected := (SELECT coalesce(sum(value::bigint), 0) FROM jsonb_each_text(v_res->'counts'));
    INSERT INTO option_list_changes (list_key, action, option_id, source_id, from_label, to_label, actor, counts, affected_rows, detail)
    VALUES (p_list_key, 'merge', v_tgt.id, v_src.id, v_src.label, v_tgt.label, p_actor, v_res->'counts', v_res->'rows',
            jsonb_build_object('source_aliases', v_src_aliases))
    RETURNING id INTO v_change;
    RETURN jsonb_build_object('merged', true, 'id', v_tgt.id, 'label', v_tgt.label, 'from', v_src.label,
      'counts', v_res->'counts', 'affected', v_affected, 'change_id', v_change);
  END IF;

  IF v_src.label = v_new THEN
    RETURN jsonb_build_object('merged', false, 'id', v_src.id, 'label', v_src.label, 'from', v_src.label,
      'counts', '{}'::jsonb, 'affected', 0, 'change_id', NULL);
  END IF;

  -- RENAME. The new name may be an old spelling (alias). If it is ANOTHER
  -- entry's old spelling it is reserved: stale forms still submit it and must
  -- keep landing on that entry. If it is this entry's own old spelling
  -- (renaming back), the alias is simply dropped.
  SELECT a.option_id, o.label INTO v_alias_owner, v_alias_owner_label
    FROM option_list_aliases a JOIN option_list_values o ON o.id = a.option_id
   WHERE a.list_key = p_list_key AND a.alias_norm = lower(v_new);
  IF FOUND AND v_alias_owner <> v_src.id THEN
    RAISE EXCEPTION 'option_label_reserved' USING ERRCODE = '22023', HINT = v_alias_owner_label;
  END IF;
  DELETE FROM option_list_aliases WHERE list_key = p_list_key AND alias_norm = lower(v_new);
  UPDATE option_list_values SET label = v_new, updated_at = now() WHERE id = v_src.id;
  IF lower(v_src.label) <> lower(v_new) THEN
    INSERT INTO option_list_aliases (list_key, alias_norm, option_id) VALUES (p_list_key, lower(v_src.label), v_src.id)
    ON CONFLICT (list_key, alias_norm) DO UPDATE SET option_id = EXCLUDED.option_id;
  END IF;
  v_res := _option_list_apply(p_list_key, v_old_norms, v_new);
  v_affected := (SELECT coalesce(sum(value::bigint), 0) FROM jsonb_each_text(v_res->'counts'));
  INSERT INTO option_list_changes (list_key, action, option_id, from_label, to_label, actor, counts, affected_rows)
  VALUES (p_list_key, 'rename', v_src.id, v_src.label, v_new, p_actor, v_res->'counts', v_res->'rows')
  RETURNING id INTO v_change;
  RETURN jsonb_build_object('merged', false, 'id', v_src.id, 'label', v_new, 'from', v_src.label,
    'counts', v_res->'counts', 'affected', v_affected, 'change_id', v_change);
END $$;

CREATE OR REPLACE FUNCTION public.option_list_delete(p_list_key text, p_id uuid, p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_src option_list_values%ROWTYPE; v_usage bigint; v_aliases jsonb; v_change bigint; v_norms text[];
BEGIN
  PERFORM _option_list_check_key(p_list_key);
  PERFORM _option_list_lock(p_list_key);
  SELECT * INTO v_src FROM option_list_values WHERE id = p_id AND list_key = p_list_key FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'option_not_found' USING ERRCODE = 'P0002'; END IF;
  -- In use = any record holding the label OR one of its old spellings.
  v_norms := ARRAY[lower(v_src.label)]
    || coalesce((SELECT array_agg(alias_norm) FROM option_list_aliases WHERE option_id = v_src.id), ARRAY[]::text[]);
  v_usage := _option_list_usage_of(p_list_key, v_norms);
  IF v_usage > 0 THEN
    RETURN jsonb_build_object('deleted', false, 'usage', v_usage, 'label', v_src.label, 'change_id', NULL);
  END IF;
  -- Its old spellings cascade away with it; journal them so undo can bring them back.
  SELECT coalesce(jsonb_agg(alias_norm ORDER BY alias_norm), '[]'::jsonb) INTO v_aliases
    FROM option_list_aliases WHERE option_id = v_src.id;
  DELETE FROM option_list_values WHERE id = v_src.id;          -- aliases cascade
  INSERT INTO option_list_changes (list_key, action, option_id, from_label, actor, detail)
  VALUES (p_list_key, 'delete', v_src.id, v_src.label, p_actor, jsonb_build_object('source_aliases', v_aliases))
  RETURNING id INTO v_change;
  RETURN jsonb_build_object('deleted', true, 'usage', 0, 'label', v_src.label, 'change_id', v_change);
END $$;

-- Restore one simple text column from journal rows [{id, before, after, …}]:
-- only rows that STILL hold the journalled `after` (and, with p_with_pin, the
-- journalled geocode_stale) are set back to `before`; the rest are returned as
-- skipped. Callers run it with option_list.recovering = on, so the canon
-- trigger leaves `before` exactly as written (legacy case/spacing included).
CREATE OR REPLACE FUNCTION public._option_list_restore_col(p_table regclass, p_col text, p_rows jsonb, p_with_pin boolean)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE
SET search_path = public, pg_temp
AS $$
DECLARE v_done jsonb;
BEGIN
  EXECUTE format(
    'WITH r AS (SELECT (e->>''id'')::uuid AS id, e->>''before'' AS before, e->>''after'' AS after,
                       (e->>''stale_before'')::boolean AS stale_before, (e->>''stale_after'')::boolean AS stale_after
                  FROM jsonb_array_elements($1) e),
          u AS (UPDATE %2$s t SET %1$I = r.before %3$s
                  FROM r WHERE t.id = r.id AND t.%1$I IS NOT DISTINCT FROM r.after %4$s
                RETURNING t.id)
     SELECT coalesce(jsonb_agg(id), ''[]''::jsonb) FROM u',
    p_col, p_table,
    CASE WHEN p_with_pin THEN ', geocode_stale = r.stale_before' ELSE '' END,
    CASE WHEN p_with_pin THEN 'AND t.geocode_stale IS NOT DISTINCT FROM r.stale_after' ELSE '' END)
  USING p_rows INTO v_done;
  RETURN jsonb_build_object(
    'restored', jsonb_array_length(v_done),
    'ids', v_done,
    'skipped', (SELECT coalesce(jsonb_agg(e->'id'), '[]'::jsonb) FROM jsonb_array_elements(p_rows) e
                 WHERE NOT v_done @> jsonb_build_array(e->'id')));
END $$;

-- The first LATER change that blocks undoing p_change_id, or NULL. A later,
-- not-undone, non-'undo' change in the same list blocks it when it touched the
-- same entries (as its target or its merged-away source). Undo newest-first.
CREATE OR REPLACE FUNCTION public._option_list_blocking_change(p_change_id bigint)
RETURNS bigint
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT l.id
    FROM option_list_changes c
    JOIN option_list_changes l ON l.list_key = c.list_key AND l.id > c.id
   WHERE c.id = p_change_id
     AND l.action <> 'undo' AND l.undone_at IS NULL
     AND (l.option_id IN (c.option_id, c.source_id) OR l.source_id IN (c.option_id, c.source_id))
   ORDER BY l.id
   LIMIT 1
$$;
REVOKE ALL ON FUNCTION public._option_list_blocking_change(bigint) FROM PUBLIC, anon, authenticated;

-- Undo ONE journalled rename / merge / delete, for any list incl. nct_label and
-- store_type. service_role only. The Undo UI (toast + Recent changes) reaches it
-- through gated server actions that authorise on the journal row's OWN list.
--   * Takes the exclusive list lock, then refuses (option_undo_blocked, HINT =
--     the newer change's id) while a newer change touching the same entries
--     stands: undo newest-first. Nothing has changed at that point.
--   * Suspends canonicalisation for this transaction (option_list.recovering),
--     so exact legacy values and array duplicates come back as they were.
--   * Dictionary first (re-create the merged-away / deleted entry under its
--     ORIGINAL id with its old spellings, or put the old label back; aliases
--     moved back), then records.
--   * A record is restored ONLY if it still holds the journalled `after` value
--     (and pin flag); anything edited since is SKIPPED and listed in the result.
--   * Refuses (option_undo_conflict) when the dictionary moved on: the entry was
--     renamed again, its old name now names OR aliases another entry, one of its
--     old spellings now belongs to another entry, or an FK merge's target is gone.
--   * Concurrency: EVERY journalled writer (rename/merge/delete/ensure, both FK
--     merges, this undo) takes the same exclusive lock FIRST, before any row
--     lock, so an uncommitted newer change can never slip past the eligibility
--     check (rev 3.3, Codex P1; race scenario 6).
--   * Marks the change undone and journals an 'undo' row; a second undo of the
--     same change is refused. Returns restored ids per table so a form can tell
--     whether the record it edits came back.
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
        ('uniform_type', 'detachments', 'uniform_type'), ('religion', 'employees', 'religion')) AS m(k, tbl, col)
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

-- ── write-time triggers (SECURITY DEFINER: writers have no grant on the list) ──
CREATE OR REPLACE FUNCTION public._option_list_stmt_lock()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtext('option_list'));
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION public._option_list_canon_detachments()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_submitted text;
BEGIN
  -- option_list_undo restores exact legacy values: no canonicalisation then.
  IF current_setting('option_list.recovering', true) = 'on' THEN RETURN NEW; END IF;
  IF NEW.city IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.city IS DISTINCT FROM OLD.city) THEN
    v_submitted := NEW.city;
    NEW.city := _option_list_resolve('city', NEW.city, auth.uid());
    -- A stale form (or a rename landing mid-geocode) can submit an OLD spelling with coordinates
    -- resolved for THAT name. When the alias step moved the value to a DIFFERENT name (not a
    -- case/space-only canonicalisation) the pin describes the wrong city: flag it stale so the next
    -- geocode batch re-resolves it from the stored city. Same manual-pin rule as _option_list_apply.
    IF _option_norm(NEW.city) IS DISTINCT FROM _option_norm(v_submitted)
       AND NEW.geocode_source IS DISTINCT FROM 'manual' THEN
      NEW.geocode_stale := true;
    END IF;
  END IF;
  IF NEW.uniform_type IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.uniform_type IS DISTINCT FROM OLD.uniform_type) THEN
    NEW.uniform_type := _option_list_resolve('uniform_type', NEW.uniform_type, auth.uid());
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public._option_list_canon_employees()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- option_list_undo restores exact legacy values: no canonicalisation then.
  IF current_setting('option_list.recovering', true) = 'on' THEN RETURN NEW; END IF;
  IF NEW.city IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.city IS DISTINCT FROM OLD.city) THEN
    NEW.city := _option_list_resolve('city', NEW.city, auth.uid());
  END IF;
  IF NEW.religion IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.religion IS DISTINCT FROM OLD.religion) THEN
    NEW.religion := _option_list_resolve('religion', NEW.religion, auth.uid());
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public._option_list_canon_accessibility()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- option_list_undo restores exact legacy values: no canonicalisation then.
  IF current_setting('option_list.recovering', true) = 'on' THEN RETURN NEW; END IF;
  IF NEW.city IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.city IS DISTINCT FROM OLD.city) THEN
    NEW.city := _option_list_resolve('city', NEW.city, auth.uid());
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public._option_list_canon_soundoffs()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- option_list_undo restores exact legacy values: no canonicalisation then.
  IF current_setting('option_list.recovering', true) = 'on' THEN RETURN NEW; END IF;
  IF NEW.cities IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.cities IS DISTINCT FROM OLD.cities) THEN
    -- Resolve each city, then keep the array a normalised SET (first position wins).
    NEW.cities := (
      SELECT coalesce(array_agg(v ORDER BY first_ord), ARRAY[]::text[]) FROM (
        SELECT (array_agg(r ORDER BY ord))[1] AS v, min(ord) AS first_ord
          FROM (SELECT _option_list_resolve('city', x, auth.uid()) AS r, ord
                  FROM unnest(NEW.cities) WITH ORDINALITY AS u(x, ord)) m
         GROUP BY _option_norm(r)) q);
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public._option_list_canon_offenses()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- option_list_undo restores exact legacy values: no canonicalisation then.
  IF current_setting('option_list.recovering', true) = 'on' THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' OR NEW.deviation IS DISTINCT FROM OLD.deviation THEN
    NEW.deviation := _option_list_resolve('offense', NEW.deviation, auth.uid());
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public._option_list_canon_uniform_releases()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- option_list_undo restores exact legacy values: no canonicalisation then.
  IF current_setting('option_list.recovering', true) = 'on' THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' OR NEW.item_name IS DISTINCT FROM OLD.item_name THEN
    NEW.item_name := _option_list_resolve('uniform_item', NEW.item_name, auth.uid());
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION public._option_list_stmt_lock() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._option_list_canon_detachments() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._option_list_canon_employees() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._option_list_canon_accessibility() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._option_list_canon_soundoffs() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._option_list_canon_offenses() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._option_list_canon_uniform_releases() FROM PUBLIC, anon, authenticated;

-- ── NCT labels: system keys, guard, case-insensitive uniqueness ──────────────
ALTER TABLE public.non_conforming_tag_labels ADD COLUMN IF NOT EXISTS system_key text UNIQUE;
-- Labels matched by exact text in code/SQL: lib/awol/rehire-flag.ts
-- (REHIRE_CLEARANCE_LABEL) and compute_demand_snapshot (20260925090000:199-205).
-- No-op where a label is absent (from-zero replay).
UPDATE public.non_conforming_tag_labels l SET system_key = v.k
  FROM (VALUES
    ('rehire_clearance',            'Rehire clearance — prior permanent AWOL'),
    ('demand_pending_resignation',  'Pending Resignation'),
    ('demand_transfer_request',     'Transfer Request'),
    ('demand_incomplete',           'Incomplete'),
    ('demand_expired_201_nbi',      'Expired 201 Files (NBI)'),
    ('demand_expired_201_police',   'Expired 201 Files (Police Clearance)'),
    ('demand_expired_201_brgy',     'Expired 201 Files (Brgy. Clearance)'),
    ('demand_expired_201_combined', 'Expired 201 (NBI, Police & Brgy)')
  ) AS v(k, lbl)
 WHERE l.label = v.lbl AND l.system_key IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS non_conforming_tag_labels_label_ci ON public.non_conforming_tag_labels (lower(btrim(label)));

CREATE OR REPLACE FUNCTION public._nct_label_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.system_key IS NOT NULL THEN
    IF TG_OP = 'DELETE' OR NEW.label IS DISTINCT FROM OLD.label OR NEW.system_key IS DISTINCT FROM OLD.system_key THEN
      RAISE EXCEPTION 'nct_label_locked' USING HINT = 'This label is matched by name in reports and the rehire flag.';
    END IF;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
REVOKE ALL ON FUNCTION public._nct_label_guard() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS nct_label_guard ON public.non_conforming_tag_labels;
CREATE TRIGGER nct_label_guard BEFORE UPDATE OR DELETE ON public.non_conforming_tag_labels
  FOR EACH ROW EXECUTE FUNCTION public._nct_label_guard();

CREATE OR REPLACE FUNCTION public.nct_label_usage()
RETURNS TABLE (id uuid, label text, active boolean, system_key text, usage bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT l.id, l.label, l.active, l.system_key, (SELECT count(*) FROM non_conforming_tags t WHERE t.label_id = l.id)::bigint
    FROM non_conforming_tag_labels l
   ORDER BY l.sort_order, l.label
$$;

CREATE OR REPLACE FUNCTION public.nct_label_merge(p_source uuid, p_target uuid, p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE n integer; v_ids jsonb; v_from text; v_to text; v_src_row jsonb; v_change bigint;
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
  SELECT label INTO v_to FROM non_conforming_tag_labels WHERE id = p_target;
  IF v_from IS NULL OR v_to IS NULL THEN RAISE EXCEPTION 'option_not_found' USING ERRCODE = 'P0002'; END IF;
  IF (SELECT system_key FROM non_conforming_tag_labels WHERE id = p_source) IS NOT NULL THEN
    RAISE EXCEPTION 'nct_label_locked';
  END IF;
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

-- ── store types: RESTRICT in-use deletes, case-insensitive uniqueness ────────
ALTER TABLE public.stores DROP CONSTRAINT IF EXISTS stores_store_type_id_fkey;
ALTER TABLE public.stores ADD CONSTRAINT stores_store_type_id_fkey
  FOREIGN KEY (store_type_id) REFERENCES public.store_types(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX IF NOT EXISTS store_types_name_ci ON public.store_types (lower(btrim(name)));

CREATE OR REPLACE FUNCTION public.store_type_usage()
RETURNS TABLE (id uuid, name text, usage bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT t.id, t.name, (SELECT count(*) FROM stores s WHERE s.store_type_id = t.id)::bigint
    FROM store_types t
   ORDER BY lower(t.name), t.id
$$;

CREATE OR REPLACE FUNCTION public.store_type_merge(p_source uuid, p_target uuid, p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE n integer; v_ids jsonb; v_from text; v_to text; v_src_row jsonb; v_change bigint;
BEGIN
  IF p_source = p_target THEN RAISE EXCEPTION 'merge_same_row' USING ERRCODE = '22023'; END IF;
  -- The ONE list lock, FIRST, before any row lock (rev 3.3; see nct_label_merge).
  PERFORM _option_list_lock('store_type');
  -- FOR NO KEY UPDATE, not FOR UPDATE (see nct_label_merge): an ordinary stores.store_type_id
  -- reassignment's FK check takes FOR KEY SHARE on the target and must not deadlock with this merge.
  PERFORM 1 FROM store_types WHERE id IN (p_source, p_target) ORDER BY id FOR NO KEY UPDATE;
  SELECT name INTO v_from FROM store_types WHERE id = p_source;
  SELECT name INTO v_to FROM store_types WHERE id = p_target;
  IF v_from IS NULL OR v_to IS NULL THEN RAISE EXCEPTION 'option_not_found' USING ERRCODE = 'P0002'; END IF;
  WITH u AS (UPDATE stores SET store_type_id = p_target WHERE store_type_id = p_source RETURNING id)
  SELECT count(*), coalesce(jsonb_agg(jsonb_build_object('id', id, 'before', p_source, 'after', p_target) ORDER BY id), '[]'::jsonb) INTO n, v_ids FROM u;
  SELECT jsonb_build_object('client_id', client_id) INTO v_src_row FROM store_types WHERE id = p_source;
  DELETE FROM store_types WHERE id = p_source;
  INSERT INTO option_list_changes (list_key, action, option_id, source_id, from_label, to_label, actor, counts, affected_rows, detail)
  VALUES ('store_type', 'merge', p_target, p_source, v_from, v_to, p_actor,
          jsonb_build_object('stores', n), jsonb_build_object('stores', v_ids),
          jsonb_build_object('source_row', v_src_row))
  RETURNING id INTO v_change;
  RETURN jsonb_build_object('moved', n, 'change_id', v_change);
END $$;

-- The "Recent changes" list for one list (option lists, or 'nct_label' /
-- 'store_type'), newest first. blocked_by says which newer change must be undone
-- first (see _option_list_blocking_change); NULL for undone and 'undo' rows.
CREATE OR REPLACE FUNCTION public.option_list_recent_changes(p_list_key text, p_limit integer DEFAULT 20)
RETURNS TABLE (id bigint, action text, option_id uuid, source_id uuid, from_label text, to_label text,
               actor_name text, total_affected bigint, created_at timestamptz,
               undone_at timestamptz, undone_by_name text, undo_of bigint, blocked_by bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  IF p_list_key IS NULL OR p_list_key NOT IN ('nct_label', 'store_type') THEN
    PERFORM _option_list_check_key(p_list_key);
  END IF;
  RETURN QUERY
  SELECT c.id, c.action, c.option_id, c.source_id, c.from_label, c.to_label,
         pa.full_name,
         (SELECT coalesce(sum(e.value::bigint), 0) FROM jsonb_each_text(c.counts) e)::bigint,
         c.created_at, c.undone_at, pu.full_name,
         (c.detail->>'undo_of')::bigint,
         CASE WHEN c.action <> 'undo' AND c.undone_at IS NULL THEN _option_list_blocking_change(c.id) END
    FROM option_list_changes c
    LEFT JOIN profiles pa ON pa.id = c.actor
    LEFT JOIN profiles pu ON pu.id = c.undone_by
   WHERE c.list_key = p_list_key
   ORDER BY c.id DESC
   LIMIT greatest(1, least(coalesce(p_limit, 20), 50));
END $$;

-- ── grants: service_role only ────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.option_list_usage(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.option_list_ensure(text, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.option_list_rename(text, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.option_list_delete(text, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.option_list_undo(bigint, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.option_list_recent_changes(text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._option_list_restore_col(regclass, text, jsonb, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.nct_label_usage() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.nct_label_merge(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.store_type_usage() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.store_type_merge(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.option_list_usage(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.option_list_ensure(text, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.option_list_rename(text, uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.option_list_delete(text, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.option_list_undo(bigint, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.option_list_recent_changes(text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.nct_label_usage() TO service_role;
GRANT EXECUTE ON FUNCTION public.nct_label_merge(uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.store_type_usage() TO service_role;
GRANT EXECUTE ON FUNCTION public.store_type_merge(uuid, uuid, uuid) TO service_role;

-- ── seed (empty on a from-zero replay; that is fine) ─────────────────────────
-- One row per normalised value. Record usage ranks spellings; code suggestions
-- carry weight 0 so they only fill gaps and never beat a used spelling.
WITH src(list_key, v, w) AS (
            SELECT 'city', city, 1 FROM public.detachments
  UNION ALL SELECT 'city', city, 1 FROM public.employees
  UNION ALL SELECT 'city', city, 1 FROM public.accessibility_reports
  UNION ALL SELECT 'offense', deviation, 1 FROM public.employee_offenses
  UNION ALL SELECT 'offense', s, 0 FROM unnest(ARRAY['AWOL', 'Tardiness', 'Disobedience to Lawful Order', 'Negligence on Duty', 'Insubordination']) s
  UNION ALL SELECT 'uniform_item', item_name, 1 FROM public.uniform_releases
  UNION ALL SELECT 'uniform_type', uniform_type, 1 FROM public.detachments
  UNION ALL SELECT 'religion', religion, 1 FROM public.employees
  UNION ALL SELECT 'religion', s, 0 FROM unnest(ARRAY['Roman Catholic', 'Islam', 'Iglesia ni Cristo', 'Born Again Christian', 'Protestant',
                                                     'Baptist', 'Evangelical', 'Seventh Day Adventist', 'Church of Christ', 'Buddhist', 'Others']) s
), cleaned AS (
  SELECT list_key, public._option_clean_text(v) AS label, w FROM src WHERE v IS NOT NULL
), ranked AS (
  SELECT list_key, label, sum(w) AS n FROM cleaned
   WHERE label <> '' AND char_length(label) <= 300 GROUP BY list_key, label
)
INSERT INTO public.option_list_values (list_key, label)
SELECT DISTINCT ON (list_key, lower(label)) list_key, label
  FROM ranked
 ORDER BY list_key, lower(label), n DESC, label
ON CONFLICT (list_key, lower(label)) DO NOTHING;

-- ── triggers (created AFTER the seed so the seed reads untouched data) ───────
CREATE TRIGGER option_list_lock_detachments BEFORE INSERT OR UPDATE OF city, uniform_type ON public.detachments
  FOR EACH STATEMENT EXECUTE FUNCTION public._option_list_stmt_lock();
CREATE TRIGGER option_list_canon_detachments BEFORE INSERT OR UPDATE OF city, uniform_type ON public.detachments
  FOR EACH ROW EXECUTE FUNCTION public._option_list_canon_detachments();
CREATE TRIGGER option_list_lock_employees BEFORE INSERT OR UPDATE OF city, religion ON public.employees
  FOR EACH STATEMENT EXECUTE FUNCTION public._option_list_stmt_lock();
CREATE TRIGGER option_list_canon_employees BEFORE INSERT OR UPDATE OF city, religion ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public._option_list_canon_employees();
CREATE TRIGGER option_list_lock_accessibility BEFORE INSERT OR UPDATE OF city ON public.accessibility_reports
  FOR EACH STATEMENT EXECUTE FUNCTION public._option_list_stmt_lock();
CREATE TRIGGER option_list_canon_accessibility BEFORE INSERT OR UPDATE OF city ON public.accessibility_reports
  FOR EACH ROW EXECUTE FUNCTION public._option_list_canon_accessibility();
CREATE TRIGGER option_list_lock_soundoffs BEFORE INSERT OR UPDATE OF cities ON public.sa_soundoffs
  FOR EACH STATEMENT EXECUTE FUNCTION public._option_list_stmt_lock();
CREATE TRIGGER option_list_canon_soundoffs BEFORE INSERT OR UPDATE OF cities ON public.sa_soundoffs
  FOR EACH ROW EXECUTE FUNCTION public._option_list_canon_soundoffs();
CREATE TRIGGER option_list_lock_offenses BEFORE INSERT OR UPDATE OF deviation ON public.employee_offenses
  FOR EACH STATEMENT EXECUTE FUNCTION public._option_list_stmt_lock();
CREATE TRIGGER option_list_canon_offenses BEFORE INSERT OR UPDATE OF deviation ON public.employee_offenses
  FOR EACH ROW EXECUTE FUNCTION public._option_list_canon_offenses();
CREATE TRIGGER option_list_lock_uniform_releases BEFORE INSERT OR UPDATE OF item_name ON public.uniform_releases
  FOR EACH STATEMENT EXECUTE FUNCTION public._option_list_stmt_lock();
CREATE TRIGGER option_list_canon_uniform_releases BEFORE INSERT OR UPDATE OF item_name ON public.uniform_releases
  FOR EACH ROW EXECUTE FUNCTION public._option_list_canon_uniform_releases();

-- ── fail-loud verification ───────────────────────────────────────────────────
DO $verify$
DECLARE
  problems text[] := ARRAY[]::text[];
  f text;
  k text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.option_list_usage(text)', 'public.option_list_ensure(text,text,uuid)',
    'public.option_list_rename(text,uuid,text,uuid)', 'public.option_list_delete(text,uuid,uuid)',
    'public.option_list_undo(bigint,uuid)', 'public.option_list_recent_changes(text,integer)',
    'public.nct_label_usage()', 'public.nct_label_merge(uuid,uuid,uuid)',
    'public.store_type_usage()', 'public.store_type_merge(uuid,uuid,uuid)'] LOOP
    IF has_function_privilege('anon', f, 'execute') THEN problems := problems || format('%s is executable by anon', f); END IF;
    IF has_function_privilege('authenticated', f, 'execute') THEN problems := problems || format('%s is executable by authenticated', f); END IF;
    IF NOT has_function_privilege('service_role', f, 'execute') THEN problems := problems || format('%s is not executable by service_role', f); END IF;
  END LOOP;
  IF has_table_privilege('authenticated', 'public.option_list_aliases', 'select') THEN problems := problems || format('%s', 'option_list_aliases readable by authenticated'); END IF;
  IF has_table_privilege('authenticated', 'public.option_list_changes', 'select') THEN problems := problems || format('%s', 'option_list_changes readable by authenticated'); END IF;
  IF has_table_privilege('authenticated', 'public.option_list_values', 'insert') THEN problems := problems || format('%s', 'option_list_values writable by authenticated'); END IF;
  -- Resolve every plpgsql branch's names now (bodies are not name-checked at CREATE).
  FOREACH k IN ARRAY ARRAY['city', 'offense', 'uniform_item', 'uniform_type', 'religion'] LOOP
    PERFORM count(*) FROM public.option_list_usage(k);
    PERFORM public._option_list_usage_of(k, ARRAY[format('%s', '__option_list_verify_no_match__')]);
    PERFORM public._option_list_apply(k, ARRAY[format('%s', '__option_list_verify_no_match__')], format('%s', '__never__'));
  END LOOP;
  PERFORM public._option_list_restore_col('public.employees'::regclass, 'city', '[]'::jsonb, false);
  PERFORM public._option_list_restore_col('public.detachments'::regclass, 'city', '[]'::jsonb, true);
  PERFORM count(*) FROM public.nct_label_usage();
  PERFORM count(*) FROM public.store_type_usage();
  PERFORM count(*) FROM public.option_list_recent_changes('city', 5);
  PERFORM count(*) FROM public.option_list_recent_changes('nct_label', 5);
  PERFORM count(*) FROM public.option_list_recent_changes('store_type', 5);
  PERFORM public._option_list_blocking_change(0);
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'option lists verification failed: %', array_to_string(problems, '; ');
  END IF;
END $verify$;
