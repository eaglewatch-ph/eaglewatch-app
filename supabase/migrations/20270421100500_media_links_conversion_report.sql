-- One stored form for photo and video links: what the saved links look like now. Reads only.
--
-- media_links_conversion_report() covers every column whose writes are stored in the app form (storage_reference_arms without the three
-- tables whose files are served another way), in the conversion scope or not. Counted per value, so a list counts each element; NULL and
-- empty values are not links.
--   app_form     already /media/<bucket>/<key>         old_form     media_link_canonical reads it and writes it differently
--   unreadable   media_link_canonical does not read it  drops_name  old form whose app form would name fewer files
--   no_file      read, but the bucket has no such file  in_ledger   read, and the file is in storage_retirements
--   hosts        how many values name each host
-- Returns {columns, totals, out_of_scope_old_form, backup_rows, lists: {before, after}}; a list not taken is null. Service role only.
-- The two regular expressions are shortcuts that skip a per-value function call; the spec holds them to media_link_canonical.
-- ONE transaction (SET LOCAL lock_timeout = '2s'). Proof: scripts/sql-arms/20270421100000-media-link-conversion.mjs.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.media_links_conversion_report()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET work_mem TO '64MB'
AS $function$
DECLARE
  v_cols jsonb;
  v_refs text;
  v_columns jsonb;
BEGIN
  SELECT jsonb_agg(to_jsonb(c) ORDER BY c.ix) INTO v_cols FROM (
    SELECT row_number() OVER (ORDER BY s.ord NULLS LAST, a.tbl, a.col) AS ix, s.ord, a.tbl, a.col, a.kind, a.bucket
      FROM public.storage_reference_arms() a
      LEFT JOIN public.media_link_conversion_scope() s ON s.table_name = a.tbl AND s.column_name = a.col
     WHERE a.tbl <> ALL (ARRAY['guard_movement_reports', 'leave_3rd_day_status', 'ias_records'])) AS c;

  -- one read of each column, then one join to the stored files for all of them
  SELECT string_agg(format(
           CASE WHEN c.kind = 'array'
                THEN 'SELECT %s AS ix, %L::text AS def, u.v AS ref FROM public.%I AS t CROSS JOIN LATERAL unnest(t.%I) AS u(v) WHERE u.v <> %L'
                ELSE 'SELECT %s AS ix, %L::text AS def, t.%4$I AS ref FROM public.%3$I AS t WHERE t.%4$I <> %5$L'
           END, c.ix, c.bucket, c.tbl, c.col, ''), ' UNION ALL ' ORDER BY c.ix) INTO v_refs
    FROM jsonb_to_recordset(v_cols) AS c(ix integer, tbl text, col text, kind text, bucket text);

  EXECUTE format($q$
    WITH refs AS (%s),
    seen AS MATERIALIZED (
      SELECT r.ix, r.def, r.ref,
             CASE WHEN r.ref ~ '^/media/(photos|videos)/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)+$' AND substr(r.ref, 15) !~ '(^|/)\.\.?(/|$)'
                       AND length(r.ref) <= 214
                  THEN r.ref ELSE public.media_link_canonical(r.ref, r.def) END AS link
        FROM refs r
    ),
    named AS (
      SELECT x.ix, x.ref, x.link, split_part(x.link, '/', 3) AS bucket, substr(x.link, 15) AS name,
             -- a plain address (or a plain bare key of a photos column) names the one file its app form names; anything else is asked
             CASE WHEN x.link IS NULL OR x.link = x.ref THEN false
                  WHEN x.ref !~ '(^|/)\.\.?(/|$)'
                       AND (x.ref ~ '^https?://[A-Za-z0-9._:-]+/(storage/v1/object/(public/)?|media/)(photos|videos)/[A-Za-z0-9._/-]+$'
                            OR (x.def = 'photos' AND x.ref ~ '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)+$')) THEN false
                  ELSE EXISTS ((SELECT c.bucket_id, c.name FROM public.storage_ref_candidates(x.ref, x.def) AS c)
                               EXCEPT
                               (SELECT d.bucket_id, d.name FROM public.storage_ref_candidates(x.link, x.def) AS d))
             END AS drops
        FROM seen x
    ),
    counts AS (
      SELECT n.ix,
             count(*) FILTER (WHERE n.link = n.ref) AS app_form,
             count(*) FILTER (WHERE n.link <> n.ref) AS old_form,
             count(*) FILTER (WHERE n.link IS NULL) AS unreadable,
             count(*) FILTER (WHERE n.drops) AS drops_name,
             count(*) FILTER (WHERE n.link IS NOT NULL AND o.name IS NULL) AS no_file,
             count(*) FILTER (WHERE g.name IS NOT NULL) AS in_ledger
        FROM named n
        LEFT JOIN storage.objects o ON o.bucket_id = n.bucket AND o.name = n.name
        LEFT JOIN public.storage_retirements g ON g.bucket_id = n.bucket AND g.name = n.name
       GROUP BY n.ix
    ),
    hosts AS (
      SELECT h.ix, jsonb_object_agg(h.host, h.n) AS hosts
        FROM (SELECT s.ix, substring(s.ref FROM '^https?://([^/]+)') AS host, count(*) AS n FROM seen s GROUP BY 1, 2) AS h
       WHERE h.host IS NOT NULL
       GROUP BY h.ix
    )
    SELECT jsonb_agg(jsonb_build_object(
             'ord', c.ord, 'table', c.tbl, 'column', c.col, 'in_scope', c.ord IS NOT NULL,
             'app_form', coalesce(k.app_form, 0), 'old_form', coalesce(k.old_form, 0), 'unreadable', coalesce(k.unreadable, 0),
             'drops_name', coalesce(k.drops_name, 0), 'no_file', coalesce(k.no_file, 0), 'in_ledger', coalesce(k.in_ledger, 0),
             'hosts', coalesce(h.hosts, '{}'::jsonb)) ORDER BY c.ix)
      FROM jsonb_to_recordset($1) AS c(ix integer, ord integer, tbl text, col text)
      LEFT JOIN counts k ON k.ix = c.ix
      LEFT JOIN hosts h ON h.ix = c.ix
  $q$, v_refs) INTO v_columns USING v_cols;

  RETURN jsonb_build_object(
    'columns', v_columns,
    'totals', (SELECT jsonb_object_agg(k.key, k.total) FROM (
                 SELECT key, (SELECT sum((c.value ->> key)::bigint) FROM jsonb_array_elements(v_columns) AS c) AS total
                   FROM unnest(ARRAY['app_form', 'old_form', 'unreadable', 'drops_name', 'no_file', 'in_ledger']) AS key) AS k),
    'out_of_scope_old_form', (SELECT coalesce(sum((c.value ->> 'old_form')::bigint), 0) FROM jsonb_array_elements(v_columns) AS c
                               WHERE NOT (c.value ->> 'in_scope')::boolean),
    'backup_rows', (SELECT count(*) FROM public.media_link_conversions),
    'lists', jsonb_build_object(
      'before', (SELECT l.names FROM public.media_link_cleanup_lists l WHERE l.label = 'before'),
      'after', (SELECT l.names FROM public.media_link_cleanup_lists l WHERE l.label = 'after')));
END;
$function$;

REVOKE ALL ON FUNCTION public.media_links_conversion_report() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_links_conversion_report() TO service_role;

-- ---- postcondition ----------------------------------------------------------------------------------------------------------------
DO $verify_media_links_conversion_report$
DECLARE
  v_fn oid := 'public.media_links_conversion_report()'::regprocedure;
  problems text[] := ARRAY[]::text[];
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'media_links_conversion_report' AND pronamespace = 'public'::regnamespace) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn AND p.prosecdef AND p.provolatile = 's'
                      AND p.proconfig = ARRAY['search_path=public, pg_temp', 'work_mem=64MB']) THEN
    problems := problems || 'media_links_conversion_report is not one STABLE SECURITY DEFINER function with its settings'::text;
  END IF;
  IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                 WHERE p.oid = v_fn AND x.privilege_type = 'EXECUTE' AND x.grantee NOT IN (p.proowner, 'service_role'::regrole)) THEN
    problems := problems || 'media_links_conversion_report is not EXECUTE-able by service_role only'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION '% media_links_conversion_report problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$verify_media_links_conversion_report$;
