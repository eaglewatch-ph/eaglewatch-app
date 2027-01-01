-- One stored form for photo and video links: the columns the conversion of saved links works on, in the order it works on them.
--
-- media_link_conversion_scope() is the single list every conversion function reads. guard_soundoffs, the largest, is last. A column is
-- added here only together with a proof in scripts/sql-arms. Service role only. ONE transaction (SET LOCAL lock_timeout = '2s').
-- Proof: scripts/sql-arms/20270421100000-media-link-conversion.mjs.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.media_link_conversion_scope()
 RETURNS TABLE(ord integer, table_name text, column_name text, is_array boolean, bucket text)
 LANGUAGE sql
 IMMUTABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  VALUES
    (1, 'detachment_shift_change_requests', 'proof_url', false, 'photos'),
    (2, 'guard_requests', 'request_letter_url', false, 'photos'),
    (3, 'deployment_soundoffs', 'photo_url', false, 'photos'),
    (4, 'sa_inspections_planet_sports_det', 'photo_url', false, 'photos'),
    (5, 'detachments', 'photo_url', false, 'photos'),
    (6, 'sa_critical_incidents', 'cctv_form_url', false, 'photos'),
    (7, 'sa_critical_incidents', 'video_urls', true, 'videos'),
    (8, 'sa_critical_incidents', 'photo_urls', true, 'photos'),
    (9, 'idof_entries', 'photo_urls', true, 'photos'),
    (10, 'sa_inspections_det', 'photo_url', false, 'photos'),
    (11, 'sa_inspections_planet_sports_sp', 'photo_url', false, 'photos'),
    (12, 'sa_other_activities', 'photo_url', false, 'photos'),
    (13, 'sa_soundoffs', 'photo_url', false, 'photos'),
    (14, 'sa_inspections_sp', 'photo_url', false, 'photos'),
    (15, 'guard_uirs', 'photo_urls', true, 'photos'),
    (16, 'guard_soundoffs', 'photo_url', false, 'photos')
$function$;

REVOKE ALL ON FUNCTION public.media_link_conversion_scope() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_link_conversion_scope() TO service_role;

-- ---- postcondition ----------------------------------------------------------------------------------------------------------------
DO $verify_media_link_conversion_scope$
DECLARE
  v_fn oid := 'public.media_link_conversion_scope()'::regprocedure;
  v_bad text;
  problems text[] := ARRAY[]::text[];
BEGIN
  -- every pair is a reference column the clean-up knows, with the same kind and default bucket
  SELECT string_agg(s.table_name || '.' || s.column_name, ', ' ORDER BY s.ord) INTO v_bad
    FROM public.media_link_conversion_scope() s
   WHERE NOT EXISTS (SELECT 1 FROM public.storage_reference_arms() a
                      WHERE a.tbl = s.table_name AND a.col = s.column_name AND a.bucket = s.bucket
                        AND a.kind = CASE WHEN s.is_array THEN 'array' ELSE 'scalar' END);
  IF v_bad IS NOT NULL THEN
    problems := problems || format('not in storage_reference_arms: %s', v_bad);
  END IF;
  -- the batches page by a single uuid primary key called id
  SELECT string_agg(s.table_name, ', ' ORDER BY s.ord) INTO v_bad
    FROM public.media_link_conversion_scope() s
   WHERE NOT EXISTS (SELECT 1 FROM pg_index i
                       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
                      WHERE i.indrelid = to_regclass('public.' || quote_ident(s.table_name)) AND i.indisprimary AND i.indnkeyatts = 1
                        AND a.attname = 'id' AND a.atttypid = 'uuid'::regtype);
  IF v_bad IS NOT NULL THEN
    problems := problems || format('no single uuid id key: %s', v_bad);
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'media_link_conversion_scope' AND pronamespace = 'public'::regnamespace) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn AND p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']) THEN
    problems := problems || 'media_link_conversion_scope is not one SECURITY DEFINER function with its pinned search_path'::text;
  END IF;
  IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                 WHERE p.oid = v_fn AND x.privilege_type = 'EXECUTE' AND x.grantee NOT IN (p.proowner, 'service_role'::regrole)) THEN
    problems := problems || 'media_link_conversion_scope is not EXECUTE-able by service_role only'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION '% media_link_conversion_scope problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$verify_media_link_conversion_scope$;
