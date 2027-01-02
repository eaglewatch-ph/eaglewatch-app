-- One stored form for photo and video links: the way back from the conversion of saved links, one batch at a time.
--
-- media_links_restore_batch(table, column, after, limit) walks media_link_conversions by record id, after `after`.
--   * A record that still holds its converted value gets the old value back, and its row of media_link_conversions is removed in the same
--     transaction, so a later conversion can run again.
--   * A record edited (or deleted) since is left as it is and counted (edited_since); its row is kept.
--   * A record somebody is saving is left out (skipped_locked) and found again on a later pass.
-- Returns {restored, skipped_locked, edited_since, last_id, more}; `more` is true when the page was full. Service role only.
-- ONE transaction (SET LOCAL lock_timeout = '2s'). Proof: scripts/sql-arms/20270421100000-media-link-conversion.mjs.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.media_links_restore_batch(p_table text, p_column text, p_after uuid, p_limit integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_array boolean;
  v_ids uuid[];
  v_locked uuid[] := ARRAY[]::uuid[];
  r record;
  b record;
  v_stored jsonb;
  v_present integer;
  v_restored integer := 0;
  v_edited integer := 0;
BEGIN
  SELECT s.is_array INTO v_array
    FROM public.media_link_conversion_scope() s WHERE s.table_name = p_table AND s.column_name = p_column;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'media_links_restore_batch: not a column in scope' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 THEN
    RAISE EXCEPTION 'media_links_restore_batch: a batch size is required' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('eaglewatch.media_link_as_sent', txid_current()::text, true);

  SELECT array_agg(s.row_id ORDER BY s.row_id) INTO v_ids FROM (
    SELECT c.row_id FROM public.media_link_conversions c
     WHERE c.table_name = p_table AND c.column_name = p_column AND (p_after IS NULL OR c.row_id > p_after)
     ORDER BY c.row_id LIMIT p_limit) AS s;

  FOR r IN EXECUTE format(
    'SELECT t.id, to_jsonb(t.%I) AS v FROM public.%I AS t WHERE t.id = ANY ($1) ORDER BY t.id FOR NO KEY UPDATE SKIP LOCKED',
    p_column, p_table) USING v_ids
  LOOP
    v_locked := v_locked || r.id;
    SELECT c.old_value, c.new_value INTO b FROM public.media_link_conversions c
     WHERE c.table_name = p_table AND c.column_name = p_column AND c.row_id = r.id FOR UPDATE;
    CONTINUE WHEN NOT FOUND;   -- another run restored it after the page was chosen
    IF r.v IS DISTINCT FROM b.new_value THEN
      v_edited := v_edited + 1;
      CONTINUE;
    END IF;
    EXECUTE format('UPDATE public.%I AS t SET %I = %s WHERE t.id = $2 RETURNING to_jsonb(t.%I)', p_table, p_column,
      CASE WHEN v_array THEN 'ARRAY(SELECT e.v #>> ''{}'' FROM jsonb_array_elements($1) WITH ORDINALITY AS e(v, n) ORDER BY e.n)'
           ELSE '$1 #>> ''{}''' END, p_column)
      INTO v_stored USING b.old_value, r.id;
    IF v_stored IS DISTINCT FROM b.old_value THEN
      RAISE EXCEPTION 'media_link_restore_check: the old value was not stored as it was'
        USING DETAIL = format('%s.%s %s', p_table, p_column, r.id);
    END IF;
    DELETE FROM public.media_link_conversions c WHERE c.table_name = p_table AND c.column_name = p_column AND c.row_id = r.id;
    v_restored := v_restored + 1;
  END LOOP;

  -- of the chosen records not locked: one that is still there is held by somebody else, one that is gone counts as edited
  EXECUTE format('SELECT count(*) FROM public.%I AS t WHERE t.id = ANY ($1) AND t.id <> ALL ($2)', p_table)
    INTO v_present USING v_ids, v_locked;
  v_edited := v_edited + coalesce(cardinality(v_ids), 0) - cardinality(v_locked) - v_present;

  RETURN jsonb_build_object('restored', v_restored, 'skipped_locked', v_present, 'edited_since', v_edited,
                            'last_id', v_ids[cardinality(v_ids)], 'more', coalesce(cardinality(v_ids) = p_limit, false));
END;
$function$;

REVOKE ALL ON FUNCTION public.media_links_restore_batch(text, text, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_links_restore_batch(text, text, uuid, integer) TO service_role;

-- ---- postcondition ----------------------------------------------------------------------------------------------------------------
DO $verify_media_links_restore_batch$
DECLARE
  v_fn oid := 'public.media_links_restore_batch(text, text, uuid, integer)'::regprocedure;
  problems text[] := ARRAY[]::text[];
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'media_links_restore_batch' AND pronamespace = 'public'::regnamespace) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn AND p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'media_links_restore_batch is not one SECURITY DEFINER function with its pinned search_path'::text;
  END IF;
  IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                 WHERE p.oid = v_fn AND x.privilege_type = 'EXECUTE' AND x.grantee NOT IN (p.proowner, 'service_role'::regrole)) THEN
    problems := problems || 'media_links_restore_batch is not EXECUTE-able by service_role only'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION '% media_links_restore_batch problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$verify_media_links_restore_batch$;
