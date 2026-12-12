-- #1870 + #1934 (follow-ups of PR #1533, storage retirement): two small rule changes to existing SECURITY DEFINER functions. Same signatures, same
-- SECURITY DEFINER, same pinned search_path, same service_role-only EXECUTE; CREATE OR REPLACE of the current bodies with ONLY the edits marked #1870 / #1934.
--
--   1. storage_refs_among (20261019121900): a hit on `<k>.thumb.jpg` now ALSO protects `<k>`. Before, a registry row naming only the thumbnail made the
--      ORPHAN purpose claim [<k>, <k>.thumb.jpg] delete <k> alone (the orphan purpose has no pair rule), losing the full-size photo of a referenced pair
--      while retention already treated that same reference as protecting the pair. The names looked up now include <k>.thumb.jpg for every original asked
--      about, so an original asked about ALONE is protected too.
--   2. selfie_retention_mark (20261019122200): a retired THUMBNAIL whose ORIGINAL is gone (absent from storage.objects, no storage_retirements row of its own:
--      deleted out of band) also stamps sound-off rows naming that original, photo_lost_reason 'retention' (owner decision 2026-11-16). Before, such a row
--      stayed unstamped and the app showed a broken image instead of "Photo removed after 3 years". An original with its own ledger row is decided by
--      that row, as before.
--
-- ONE transaction (SET LOCAL lock_timeout = '2s'). Section 0 is a predecessor guard: it raises, changing nothing, unless both functions are exactly the
-- bodies of the migrations above (or the bodies this file writes: a re-run). A DO block at the end re-checks the effect (bodies, STABLE / VOLATILE,
-- SECURITY DEFINER, search_path, grants) and raises, rolling everything back, if anything is off.
-- Restore: docs/runbooks/2026-12-11-storage-refs-thumb-protection-restore.sql (hand-run, never a migration). Proof: scripts/sql-arms/20261211100000-storage-refs-thumb-protection.mjs.
SET LOCAL lock_timeout = '2s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
DO $guard_storage_refs_thumb$
DECLARE
  v_refs text := (SELECT md5(prosrc) FROM pg_proc WHERE proname = 'storage_refs_among' AND pronamespace = 'public'::regnamespace);
  v_mark text := (SELECT md5(prosrc) FROM pg_proc WHERE proname = 'selfie_retention_mark' AND pronamespace = 'public'::regnamespace);
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE proname IN ('storage_refs_among', 'selfie_retention_mark') AND pronamespace = 'public'::regnamespace) <> 2 THEN
    RAISE EXCEPTION 'guard_storage_refs_thumb: storage_refs_among / selfie_retention_mark are missing or overloaded (nothing changed)';
  END IF;
  IF v_refs NOT IN ('1763874eab73f39e2703817fa02b6790', 'd797f9e932db8b872282339cde7b49c3') THEN
    RAISE EXCEPTION 'guard_storage_refs_thumb: storage_refs_among is not the body of 20261019121900 or of this file (md5 %): something else changed it, nothing was touched', v_refs;
  END IF;
  IF v_mark NOT IN ('27d0e272f33c6ac9376156bc55e58a70', '652c99181bcf14a66477db28c1e0475a') THEN
    RAISE EXCEPTION 'guard_storage_refs_thumb: selfie_retention_mark is not the body of 20261019122200 or of this file (md5 %): something else changed it, nothing was touched', v_mark;
  END IF;
END
$guard_storage_refs_thumb$;

-- ---- 1. storage_refs_among (#1870) ------------------------------------------------------------------------------------------------
-- One scan per arm per batch. Thumbnail rule: `<k>.thumb.jpg` is referenced iff `<k>` is, AND (#1870) `<k>` is referenced iff `<k>.thumb.jpg` is.
-- STABLE is fine here: it runs inside the caller's statement, whose snapshot storage_retire_claim takes AFTER its locks.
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
          UNION SELECT left(n, -10) FROM unnest(p_names) AS n WHERE n LIKE '%.thumb.jpg'
          -- #1870: an original is also looked up under its thumbnail's name, so a reference naming only <k>.thumb.jpg is seen even when <k> is asked about alone
          UNION SELECT n || '.thumb.jpg' FROM unnest(p_names) AS n WHERE n NOT LIKE '%.thumb.jpg') s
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
     WHERE n = ANY (v_hit) OR (n LIKE '%.thumb.jpg' AND left(n, -10) = ANY (v_hit))
        -- #1870: a hit on <k>.thumb.jpg also protects <k> (the pair is referenced when either name is), so an orphan claim can never delete the
        -- full-size photo of a pair whose registry row names only the thumbnail
        OR (n NOT LIKE '%.thumb.jpg' AND n || '.thumb.jpg' = ANY (v_hit));
END;
$function$;

REVOKE ALL ON FUNCTION public.storage_refs_among(text, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_refs_among(text, text[]) TO service_role;

-- ---- 2. selfie_retention_mark (#1934) ---------------------------------------------------------------------------------------------
-- For every retention row in state 'removed': stamp photo_lost_at = now(), photo_lost_reason = 'retention' on every sound-off row that references it
-- (raw or percent-decoded) and is not stamped yet, then move the ledger row to 'marked'. An ORIGINAL <k> stamps rows naming <k> or <k>.thumb.jpg; a THUMBNAIL
-- row stamps rows naming that thumbnail itself and, (#1934) when its original is gone with no ledger row, rows naming the original. p_run_id NULL = every
-- removed retention row (the recovery sweep); a run id = only that run's. Re-running it changes nothing. Returns {"retirements": n, "soundoffs": m}.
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
    -- #1934: a retired thumbnail whose ORIGINAL is gone (not in storage, no ledger row of its own: removed out of band) also stamps rows naming that
    -- original; they would otherwise keep a broken image forever. An original with a ledger row (even only claimed) is decided by that row, as before.
    SELECT array_agg(DISTINCT m) INTO v_omatch FROM (SELECT unnest(v_orig) AS m UNION SELECT o || '.thumb.jpg' FROM unnest(v_orig) AS o UNION SELECT unnest(v_thumb)
        UNION SELECT left(t, -10) FROM unnest(v_thumb) AS t
         WHERE NOT EXISTS (SELECT 1 FROM storage.objects so WHERE so.bucket_id = 'photos' AND so.name = left(t, -10))
           AND NOT EXISTS (SELECT 1 FROM public.storage_retirements sr WHERE sr.bucket_id = 'photos' AND sr.name = left(t, -10))) q;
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

-- ---- 3. postcondition ------------------------------------------------------------------------------------------------------------
DO $verify_storage_refs_thumb$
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
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_refs) <> 'd797f9e932db8b872282339cde7b49c3' THEN
    problems := problems || 'storage_refs_among prosrc md5 is not the one this file writes'::text;
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_mark) <> '652c99181bcf14a66477db28c1e0475a' THEN
    problems := problems || 'selfie_retention_mark prosrc md5 is not the one this file writes'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_refs AND p.prosrc LIKE '%OR (n NOT LIKE ''%.thumb.jpg'' AND n || ''.thumb.jpg'' = ANY (v_hit))%'
                    AND p.prosrc LIKE '%UNION SELECT n || ''.thumb.jpg'' FROM unnest(p_names) AS n WHERE n NOT LIKE ''%.thumb.jpg''%') THEN
    problems := problems || 'storage_refs_among does not let a hit on <k>.thumb.jpg protect <k>'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_mark AND p.prosrc LIKE '%UNION SELECT left(t, -10) FROM unnest(v_thumb) AS t%'
                    AND p.prosrc LIKE '%NOT EXISTS (SELECT 1 FROM storage.objects so%' AND p.prosrc LIKE '%NOT EXISTS (SELECT 1 FROM public.storage_retirements sr%') THEN
    problems := problems || 'selfie_retention_mark does not stamp rows naming the lost original of a retired thumbnail'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'verify_storage_refs_thumb postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_storage_refs_thumb$;
