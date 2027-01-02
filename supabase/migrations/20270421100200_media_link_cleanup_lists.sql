-- One stored form for photo and video links: the lists of unused files taken before and after the conversion of saved links.
--
-- media_link_cleanup_snapshot(label) stores what the clean-up's two scans list now, with a limit above the number of stored files, so the
-- whole list is kept. A label is taken once. It reads only: no file is claimed or removed.
-- media_link_cleanup_lists_clear() empties both lists. It refuses while a converted record still holds its converted value (the way back
-- is not finished). A converted record somebody edited or deleted since does not block it. Returns the number of lists removed.
-- Both are service role only. ONE transaction (SET LOCAL lock_timeout = '2s').
-- Proof: scripts/sql-arms/20270421100000-media-link-conversion.mjs.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.media_link_cleanup_snapshot(p_label text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_limit integer;
  v_names integer;
BEGIN
  IF p_label IS NULL OR p_label NOT IN ('before', 'after') THEN
    RAISE EXCEPTION 'media_link_cleanup_snapshot: unknown label' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.media_link_cleanup_lists (label, names) VALUES (p_label, 0) ON CONFLICT (label) DO NOTHING;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'media_link_cleanup_snapshot: this list is already taken';
  END IF;
  SELECT count(*) + 1 INTO v_limit FROM storage.objects WHERE bucket_id IN ('photos', 'videos');
  INSERT INTO public.media_link_cleanup_candidates (label, bucket, name, created_at)
  SELECT p_label, 'photos', p.name, p.created_at FROM public.get_orphan_storage_paths(v_limit) p
  UNION ALL
  SELECT p_label, 'videos', v.name, v.created_at FROM public.get_orphan_video_paths(v_limit) v;
  GET DIAGNOSTICS v_names = ROW_COUNT;
  UPDATE public.media_link_cleanup_lists SET names = v_names WHERE label = p_label;
  RETURN v_names;
END;
$function$;

CREATE OR REPLACE FUNCTION public.media_link_cleanup_lists_clear()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  s record;
  v_open boolean;
  v_lists integer;
BEGIN
  FOR s IN SELECT c.table_name, c.column_name FROM public.media_link_conversion_scope() c LOOP
    EXECUTE format(
      'SELECT EXISTS (SELECT 1 FROM public.media_link_conversions c JOIN public.%I t ON t.id = c.row_id
         WHERE c.table_name = $1 AND c.column_name = $2 AND to_jsonb(t.%I) = c.new_value)',
      s.table_name, s.column_name)
      INTO v_open USING s.table_name, s.column_name;
    IF v_open THEN
      RAISE EXCEPTION 'media_link_cleanup_lists_clear: converted records are not restored yet';
    END IF;
  END LOOP;
  -- API sessions refuse a DELETE without a WHERE (safeupdate)
  DELETE FROM public.media_link_cleanup_candidates WHERE label IN ('before', 'after');
  DELETE FROM public.media_link_cleanup_lists WHERE label IN ('before', 'after');
  GET DIAGNOSTICS v_lists = ROW_COUNT;
  RETURN v_lists;
END;
$function$;

REVOKE ALL ON FUNCTION public.media_link_cleanup_snapshot(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_link_cleanup_snapshot(text) TO service_role;
REVOKE ALL ON FUNCTION public.media_link_cleanup_lists_clear() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_link_cleanup_lists_clear() TO service_role;

-- ---- postcondition ----------------------------------------------------------------------------------------------------------------
DO $verify_media_link_cleanup_lists$
DECLARE
  v_fn oid;
  problems text[] := ARRAY[]::text[];
BEGIN
  FOREACH v_fn IN ARRAY ARRAY['public.media_link_cleanup_snapshot(text)'::regprocedure, 'public.media_link_cleanup_lists_clear()'::regprocedure] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn AND p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
      problems := problems || format('%s is not SECURITY DEFINER with its pinned search_path', v_fn::regprocedure);
    END IF;
    IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                   WHERE p.oid = v_fn AND x.privilege_type = 'EXECUTE' AND x.grantee NOT IN (p.proowner, 'service_role'::regrole)) THEN
      problems := problems || format('%s is not EXECUTE-able by service_role only', v_fn::regprocedure);
    END IF;
  END LOOP;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION '% media_link_cleanup_lists problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$verify_media_link_cleanup_lists$;
