-- One stored form for photo and video links: the app link /media/<bucket>/<key>.
--
-- media_link_canonical(value, default bucket) is the SQL twin of parseMediaRef + mediaPath (lib/storage/media-ref.ts): the same strict
-- grammar, the same answer for every row of lib/storage/media-ref.fixture.json, NULL for every value it does not read. Nothing is trimmed
-- or decoded. It is a pure text function and reads no data.
--
-- ONE transaction. Section 0 raises, changing nothing, unless the function is absent or already holds the body this file writes (a re-run).
-- Proof: scripts/sql-arms/20270401100000-media-link-canonical.mjs.
SET LOCAL lock_timeout = '2s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
DO $guard_media_link_canonical$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'media_link_canonical' AND pronamespace = 'public'::regnamespace
              AND (md5(prosrc) <> 'a79eadeb390f7972beb0501401d92093' OR oidvectortypes(proargtypes) <> 'text, text')) THEN
    RAISE EXCEPTION 'guard_media_link_canonical: another media_link_canonical exists, nothing was touched';
  END IF;
END
$guard_media_link_canonical$;

-- ---- 1. media_link_canonical ------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.media_link_canonical(p_ref text, p_default_bucket text)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_m text[];
  v_bucket text;
  v_key text;
BEGIN
  -- a storage address, or the app link (relative or behind any host)
  v_m := coalesce(regexp_match(p_ref, '^https?://[^/]+/storage/v1/object/(?:public/)?(photos|videos)/(.+)$'),
                  regexp_match(p_ref, '^(?:https?://[^/]+)?/media/(photos|videos)/(.+)$'));
  IF v_m IS NOT NULL THEN
    v_bucket := v_m[1];
    v_key := v_m[2];
  ELSIF starts_with(p_ref, 'movement-documents/') THEN
    RETURN NULL;
  ELSE
    v_bucket := p_default_bucket;   -- a bare key
    v_key := p_ref;
  END IF;
  -- at least two segments of plain characters, none of them "." or ".."
  IF v_bucket IN ('photos', 'videos') AND length(v_key) <= 200
     AND v_key ~ '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)+$'
     AND v_key !~ '(^|/)\.\.?(/|$)' THEN
    RETURN '/media/' || v_bucket || '/' || v_key;
  END IF;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.media_link_canonical(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_link_canonical(text, text) TO authenticated, service_role;

-- ---- 2. postcondition -------------------------------------------------------------------------------------------------------------
DO $verify_media_link_canonical$
DECLARE
  v_fn oid := 'public.media_link_canonical(text, text)'::regprocedure;
  problems text[] := ARRAY[]::text[];
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'media_link_canonical' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    problems := problems || 'media_link_canonical has more than one overload'::text;
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_fn) <> 'a79eadeb390f7972beb0501401d92093' THEN
    problems := problems || 'media_link_canonical prosrc md5 is not the one this file writes'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn AND NOT p.prosecdef AND p.provolatile = 'i' AND NOT p.proisstrict
                    AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']) THEN
    problems := problems || 'media_link_canonical is not an IMMUTABLE SECURITY INVOKER function with its pinned search_path'::text;
  END IF;
  IF NOT has_function_privilege('authenticated', v_fn, 'EXECUTE') OR NOT has_function_privilege('service_role', v_fn, 'EXECUTE')
     OR has_function_privilege('anon', v_fn, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                 WHERE p.oid = v_fn AND x.privilege_type = 'EXECUTE' AND x.grantee = 0) THEN
    problems := problems || 'media_link_canonical is not EXECUTE-able by authenticated and service_role only'::text;
  END IF;
  IF public.media_link_canonical('https://demo.supabase.co/storage/v1/object/public/photos/a/b.jpg', 'photos') IS DISTINCT FROM '/media/photos/a/b.jpg'
     OR public.media_link_canonical('a/b.mp4', 'videos') IS DISTINCT FROM '/media/videos/a/b.mp4'
     OR public.media_link_canonical('movement-documents/a/b.jpg', 'photos') IS NOT NULL
     OR public.media_link_canonical('/media/photos/a/../b.jpg', 'photos') IS NOT NULL THEN
    problems := problems || 'media_link_canonical does not give the expected answers'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION '% media_link_canonical problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$verify_media_link_canonical$;
