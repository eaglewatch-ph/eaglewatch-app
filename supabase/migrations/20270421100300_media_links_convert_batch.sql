-- One stored form for photo and video links: one batch of the conversion of saved links.
--
-- media_links_convert_batch(table, column, after, limit, run) takes the next records (by id, after `after`) of a column in scope that hold
-- a link it can read that is not yet in the app form /media/<bucket>/<key>, and rewrites it.
--   * A value starting /media/ is never rewritten, so it is skipped without a function call (the report counts an unreadable one).
--   * The page is chosen without a lock, then locked FOR NO KEY UPDATE SKIP LOCKED and read again: a record somebody is saving is counted
--     (skipped_locked), left out and found again on a later pass. No save waits behind the queue for a lock it had not taken first.
--   * A value that has no app form stays as it is. On its own it does not get its record chosen, so it takes no place in a page (the
--     report counts it); left_unreadable counts, per value, only the ones beside a converted value.
--   * Each stored value is checked against the one it replaces: same bucket and key, same list length and order, and every file name the
--     old value could be read as is still one of the new value's names. Any failure raises, which rolls the whole batch back.
--   * The old and new value are written to media_link_conversions in the same transaction.
-- Returns {converted, skipped_locked, left_unreadable, last_id, more}; `more` is true when the page was full. Service role only.
-- ONE transaction (SET LOCAL lock_timeout = '2s'). Proof: scripts/sql-arms/20270421100000-media-link-conversion.mjs.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.media_links_convert_batch(p_table text, p_column text, p_after uuid, p_limit integer, p_run_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_array boolean;
  v_bucket text;
  v_ids uuid[];
  v_locked uuid[] := ARRAY[]::uuid[];
  r record;
  v_old jsonb;       -- the record's values as a list (a scalar column is a list of one)
  v_new jsonb;
  v_stored jsonb;
  v_n integer;
  v_converted integer := 0;
  v_skipped integer := 0;
  v_unreadable integer := 0;
BEGIN
  SELECT s.is_array, s.bucket INTO v_array, v_bucket
    FROM public.media_link_conversion_scope() s WHERE s.table_name = p_table AND s.column_name = p_column;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'media_links_convert_batch: not a column in scope' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_run_id IS NULL THEN
    RAISE EXCEPTION 'media_links_convert_batch: a batch size and a run id are required' USING ERRCODE = '22023';
  END IF;
  -- the value written below is stored as sent (normalize_media_link reads this setting for this transaction only)
  PERFORM set_config('eaglewatch.media_link_as_sent', txid_current()::text, true);

  EXECUTE format(
    'SELECT array_agg(s.id ORDER BY s.id) FROM (
       SELECT t.id FROM public.%I AS t
        WHERE ($1 IS NULL OR t.id > $1)
          AND EXISTS (SELECT 1 FROM unnest(%s) AS u(v)
                       WHERE u.v <> %L AND NOT starts_with(u.v, %L) AND public.media_link_canonical(u.v, $3) <> u.v)
        ORDER BY t.id LIMIT $2) AS s',
    p_table, format(CASE WHEN v_array THEN 't.%I' ELSE 'ARRAY[t.%I]' END, p_column), '', '/media/')
    INTO v_ids USING p_after, p_limit, v_bucket;

  FOR r IN EXECUTE format(
    'SELECT t.id, to_jsonb(t.%I) AS v FROM public.%I AS t WHERE t.id = ANY ($1) ORDER BY t.id FOR NO KEY UPDATE SKIP LOCKED',
    p_column, p_table) USING v_ids
  LOOP
    v_locked := v_locked || r.id;
    CONTINUE WHEN r.v IS NULL;
    v_old := CASE WHEN v_array THEN r.v ELSE jsonb_build_array(r.v) END;
    SELECT jsonb_agg(coalesce(to_jsonb(m.link), e.v) ORDER BY e.n), count(*) FILTER (WHERE m.link IS NULL AND e.v #>> '{}' <> '')
      INTO v_new, v_n
      FROM jsonb_array_elements(v_old) WITH ORDINALITY AS e(v, n)
     CROSS JOIN LATERAL (SELECT public.media_link_canonical(e.v #>> '{}', v_bucket) AS link OFFSET 0) AS m;
    v_unreadable := v_unreadable + v_n;
    CONTINUE WHEN v_new IS NULL OR v_new = v_old;

    EXECUTE format('UPDATE public.%I AS t SET %I = %s WHERE t.id = $2 RETURNING to_jsonb(t.%I)', p_table, p_column,
      CASE WHEN v_array THEN 'ARRAY(SELECT e.v #>> ''{}'' FROM jsonb_array_elements($1) WITH ORDINALITY AS e(v, n) ORDER BY e.n)'
           ELSE '$1 #>> ''{}''' END, p_column)
      INTO v_stored USING CASE WHEN v_array THEN v_new ELSE v_new -> 0 END, r.id;

    -- judged on what the record now holds, so that a value changed on its way in is caught too
    v_new := CASE WHEN v_array THEN v_stored ELSE jsonb_build_array(v_stored) END;
    IF jsonb_array_length(v_new) IS DISTINCT FROM jsonb_array_length(v_old) OR EXISTS (
         SELECT 1
           FROM jsonb_array_elements(v_old) WITH ORDINALITY AS o(v, n)
           LEFT JOIN jsonb_array_elements(v_new) WITH ORDINALITY AS a(v, n) ON a.n = o.n
          CROSS JOIN LATERAL (SELECT o.v #>> '{}' AS was, a.v #>> '{}' AS link) AS x
          WHERE o.v IS DISTINCT FROM a.v
            AND (NOT coalesce(starts_with(x.link, '/media/')
                   AND (right(x.was, length(x.link) - 6) = substr(x.link, 7)
                        OR (x.was = substr(x.link, 15) AND split_part(x.link, '/', 3) = v_bucket)), false)
                 OR EXISTS ((SELECT c.bucket_id, c.name FROM public.storage_ref_candidates(x.was, v_bucket) AS c)
                            EXCEPT
                            (SELECT d.bucket_id, d.name FROM public.storage_ref_candidates(x.link, v_bucket) AS d)))) THEN
      RAISE EXCEPTION 'media_link_conversion_check: a converted value would not name the same files'
        USING DETAIL = format('%s.%s %s', p_table, p_column, r.id);
    END IF;

    INSERT INTO public.media_link_conversions (table_name, column_name, row_id, old_value, new_value, run_id)
    VALUES (p_table, p_column, r.id, r.v, v_stored, p_run_id)
    ON CONFLICT (table_name, column_name, row_id)
    DO UPDATE SET old_value = EXCLUDED.old_value, new_value = EXCLUDED.new_value, run_id = EXCLUDED.run_id, converted_at = now();
    v_converted := v_converted + 1;
  END LOOP;

  -- chosen, still there, and not locked: somebody else holds it
  EXECUTE format('SELECT count(*) FROM public.%I AS t WHERE t.id = ANY ($1) AND t.id <> ALL ($2)', p_table)
    INTO v_skipped USING v_ids, v_locked;

  RETURN jsonb_build_object('converted', v_converted, 'skipped_locked', v_skipped, 'left_unreadable', v_unreadable,
                            'last_id', v_ids[cardinality(v_ids)], 'more', coalesce(cardinality(v_ids) = p_limit, false));
END;
$function$;

REVOKE ALL ON FUNCTION public.media_links_convert_batch(text, text, uuid, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_links_convert_batch(text, text, uuid, integer, uuid) TO service_role;

-- ---- postcondition ----------------------------------------------------------------------------------------------------------------
DO $verify_media_links_convert_batch$
DECLARE
  v_fn oid := 'public.media_links_convert_batch(text, text, uuid, integer, uuid)'::regprocedure;
  problems text[] := ARRAY[]::text[];
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'media_links_convert_batch' AND pronamespace = 'public'::regnamespace) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn AND p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'media_links_convert_batch is not one SECURITY DEFINER function with its pinned search_path'::text;
  END IF;
  IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                 WHERE p.oid = v_fn AND x.privilege_type = 'EXECUTE' AND x.grantee NOT IN (p.proowner, 'service_role'::regrole)) THEN
    problems := problems || 'media_links_convert_batch is not EXECUTE-able by service_role only'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION '% media_links_convert_batch problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$verify_media_links_convert_batch$;
