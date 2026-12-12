-- Restore for 20261211100000_storage_refs_thumb_protection.sql (#1870 + #1934): puts storage_refs_among and selfie_retention_mark back to the bodies of
-- 20261019121900 / 20261019122200, verbatim. A HAND-RUN script for the owner. It is NOT a migration: never applied by the pipeline, `supabase db push` or replay.
-- Run it in the Supabase SQL editor or with plain `psql -f <this file>` as a role that owns the objects (postgres). The script carries its OWN BEGIN ... COMMIT, so it is
-- atomic however it is run: a raised guard or any failed step aborts the transaction, Postgres skips every later statement ("current transaction is aborted") and the
-- final COMMIT then rolls everything back, with or without `-v ON_ERROR_STOP=1` (which only makes psql stop sooner; it is welcome, not needed). Do not add
-- `--single-transaction` (it nests a second BEGIN for nothing). Do NOT run it through apply_migration, `supabase db push` or replay: it is not a migration.
--
-- WHEN TO USE. Only if 20261211100000 must come out. Effect of running it: an orphan claim again deletes an original whose registry row names only its
-- thumbnail, and a retired thumbnail whose original is gone again leaves the sound-off rows naming that original unstamped.
--
-- WHAT IT DOES, in ONE transaction (any failed step, including the final postcondition, rolls everything back):
--   0. REFUSES (raises, changes nothing) unless both functions are exactly the bodies of 20261211100000 or of the migrations it replaces (a re-run) (md5 of
--      prosrc). A later migration that redefines them would otherwise be overwritten silently.
--   1. Both functions back to their previous bodies, with the service_role-only grants.
--   2. Re-checks it (bodies, STABLE / VOLATILE, SECURITY DEFINER, search_path, grants, the #1870 / #1934 text gone) and raises if any is off.
-- No data is touched: rows stamped by the new marking keep their photo_lost_at / 'retention'.
BEGIN;
SET LOCAL lock_timeout = '2s';

DO $guard_storage_refs_thumb_restore$
DECLARE
  v_refs text := (SELECT md5(prosrc) FROM pg_proc WHERE proname = 'storage_refs_among' AND pronamespace = 'public'::regnamespace);
  v_mark text := (SELECT md5(prosrc) FROM pg_proc WHERE proname = 'selfie_retention_mark' AND pronamespace = 'public'::regnamespace);
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE proname IN ('storage_refs_among', 'selfie_retention_mark') AND pronamespace = 'public'::regnamespace) <> 2 THEN
    RAISE EXCEPTION 'guard_storage_refs_thumb_restore: storage_refs_among / selfie_retention_mark are missing or overloaded (nothing changed)';
  END IF;
  IF v_refs NOT IN ('1763874eab73f39e2703817fa02b6790', 'd797f9e932db8b872282339cde7b49c3') THEN
    RAISE EXCEPTION 'guard_storage_refs_thumb_restore: storage_refs_among is not the body of 20261019121900 or of this file (md5 %): something else changed it, nothing was touched', v_refs;
  END IF;
  IF v_mark NOT IN ('27d0e272f33c6ac9376156bc55e58a70', '652c99181bcf14a66477db28c1e0475a') THEN
    RAISE EXCEPTION 'guard_storage_refs_thumb_restore: selfie_retention_mark is not the body of 20261019122200 or of this file (md5 %): something else changed it, nothing was touched', v_mark;
  END IF;
END
$guard_storage_refs_thumb_restore$;

CREATE OR REPLACE FUNCTION public.storage_refs_among(p_bucket text, p_names text[])
 RETURNS SETOF text
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_all text[];
  v_hit text[] := ARRAY[]::text[];
  v_part text[];
  r record;
  v_sql text;
BEGIN
  SELECT coalesce(array_agg(DISTINCT s.n), ARRAY[]::text[]) INTO v_all
    FROM (SELECT n FROM unnest(p_names) AS n
          UNION SELECT left(n, -10) FROM unnest(p_names) AS n WHERE n LIKE '%.thumb.jpg') s
   WHERE s.n IS NOT NULL;
  FOR r IN SELECT a.tbl, a.col, a.kind, a.bucket FROM public.storage_reference_arms() a LOOP
    IF r.kind = 'array' THEN
      v_sql := format('SELECT x.ref FROM (SELECT unnest(%1$I) AS ref FROM public.%2$I WHERE %1$I IS NOT NULL) x', r.col, r.tbl);
    ELSE
      v_sql := format('SELECT %1$I AS ref FROM public.%2$I WHERE %1$I IS NOT NULL', r.col, r.tbl);
    END IF;
    EXECUTE format(
      'SELECT array_agg(DISTINCT c.name) FROM (%s) s CROSS JOIN LATERAL public.storage_ref_candidates(s.ref, %L) c WHERE c.bucket_id = $1 AND c.name = ANY ($2)',
      v_sql, r.bucket)
      INTO v_part USING p_bucket, v_all;
    IF v_part IS NOT NULL THEN
      v_hit := v_hit || v_part;
    END IF;
  END LOOP;
  RETURN QUERY
    SELECT DISTINCT n FROM unnest(p_names) AS n
     WHERE n = ANY (v_hit) OR (n LIKE '%.thumb.jpg' AND left(n, -10) = ANY (v_hit));
END;
$function$;

REVOKE ALL ON FUNCTION public.storage_refs_among(text, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_refs_among(text, text[]) TO service_role;

CREATE OR REPLACE FUNCTION public.selfie_retention_mark(p_run_id uuid DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 VOLATILE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_orig  text[];
  v_thumb text[];
  v_omatch text[];
  v_g integer := 0;
  v_s integer := 0;
  v_d integer := 0;
  v_n integer := 0;
BEGIN
  SELECT coalesce(array_agg(x.name) FILTER (WHERE x.name NOT LIKE '%.thumb.jpg'), ARRAY[]::text[]),
         coalesce(array_agg(x.name) FILTER (WHERE x.name LIKE '%.thumb.jpg'), ARRAY[]::text[])
    INTO v_orig, v_thumb
    FROM (SELECT r.name FROM public.storage_retirements r
           WHERE r.purpose = 'retention' AND r.state = 'removed' AND r.bucket_id = 'photos'
             AND (p_run_id IS NULL OR r.run_id = p_run_id)
           ORDER BY r.name FOR UPDATE) x;
  IF cardinality(v_orig) + cardinality(v_thumb) > 0 THEN
    -- a row naming a retired original OR its thumbnail <k>.thumb.jpg is stamped (the pair goes together); a retired thumbnail's own name stamps too,
    -- but its ORIGINAL's name does not (the original may still be only claimed)
    SELECT array_agg(DISTINCT m) INTO v_omatch FROM (SELECT unnest(v_orig) AS m UNION SELECT o || '.thumb.jpg' FROM unnest(v_orig) AS o UNION SELECT unnest(v_thumb)) q;
    UPDATE public.guard_soundoffs t SET photo_lost_at = now(), photo_lost_reason = 'retention'
     WHERE t.photo_lost_at IS NULL AND t.photo_url IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.storage_ref_candidates(t.photo_url, 'photos') c WHERE c.bucket_id = 'photos' AND c.name = ANY (v_omatch));
    GET DIAGNOSTICS v_g = ROW_COUNT;
    UPDATE public.sa_soundoffs t SET photo_lost_at = now(), photo_lost_reason = 'retention'
     WHERE t.photo_lost_at IS NULL AND t.photo_url IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.storage_ref_candidates(t.photo_url, 'photos') c WHERE c.bucket_id = 'photos' AND c.name = ANY (v_omatch));
    GET DIAGNOSTICS v_s = ROW_COUNT;
    UPDATE public.deployment_soundoffs t SET photo_lost_at = now(), photo_lost_reason = 'retention'
     WHERE t.photo_lost_at IS NULL AND t.photo_url IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.storage_ref_candidates(t.photo_url, 'photos') c WHERE c.bucket_id = 'photos' AND c.name = ANY (v_omatch));
    GET DIAGNOSTICS v_d = ROW_COUNT;
  END IF;
  UPDATE public.storage_retirements r SET state = 'marked', marked_at = now()
   WHERE r.bucket_id = 'photos' AND r.purpose = 'retention' AND r.state = 'removed' AND r.name = ANY (v_orig || v_thumb);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('retirements', v_n, 'soundoffs', v_g + v_s + v_d);
END;
$function$;

REVOKE ALL ON FUNCTION public.selfie_retention_mark(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.selfie_retention_mark(uuid) TO service_role;

DO $verify_storage_refs_thumb_restore$
DECLARE
  v_refs oid := 'public.storage_refs_among(text, text[])'::regprocedure;
  v_mark oid := 'public.selfie_retention_mark(uuid)'::regprocedure;
  problems text[] := ARRAY[]::text[];
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'storage_refs_among' AND pronamespace = 'public'::regnamespace) <> 1
     OR (SELECT count(*) FROM pg_proc WHERE proname = 'selfie_retention_mark' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    problems := problems || 'a function has more than one overload'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_refs AND p.prosecdef AND p.provolatile = 's' AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'storage_refs_among is not STABLE SECURITY DEFINER with exactly search_path=public, pg_temp'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_mark AND p.prosecdef AND p.provolatile = 'v' AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'selfie_retention_mark is not VOLATILE SECURITY DEFINER with exactly search_path=public, pg_temp'::text;
  END IF;
  IF NOT has_function_privilege('service_role', v_refs, 'EXECUTE') OR has_function_privilege('anon', v_refs, 'EXECUTE') OR has_function_privilege('authenticated', v_refs, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_refs AND x.grantee = 0) THEN
    problems := problems || 'storage_refs_among is not EXECUTE-able by service_role only'::text;
  END IF;
  IF NOT has_function_privilege('service_role', v_mark, 'EXECUTE') OR has_function_privilege('anon', v_mark, 'EXECUTE') OR has_function_privilege('authenticated', v_mark, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_mark AND x.grantee = 0) THEN
    problems := problems || 'selfie_retention_mark is not EXECUTE-able by service_role only'::text;
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_refs) <> '1763874eab73f39e2703817fa02b6790' THEN
    problems := problems || 'storage_refs_among prosrc md5 is not the one this file writes'::text;
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_mark) <> '27d0e272f33c6ac9376156bc55e58a70' THEN
    problems := problems || 'selfie_retention_mark prosrc md5 is not the one this file writes'::text;
  END IF;
  IF (SELECT prosrc FROM pg_proc WHERE oid = v_refs) LIKE '%n || ''.thumb.jpg'' = ANY (v_hit)%' OR (SELECT prosrc FROM pg_proc WHERE oid = v_mark) LIKE '%left(t, -10) FROM unnest(v_thumb)%' THEN
    problems := problems || 'a restored function still carries the #1870 / #1934 text'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'verify_storage_refs_thumb_restore postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_storage_refs_thumb_restore$;

COMMIT;
