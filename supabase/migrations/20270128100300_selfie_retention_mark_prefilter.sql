-- #2297 (follow-up of #1856 / #2295, storage retirement): selfie_retention_mark gets the scan pre-filter the other scans already carry. One SECURITY DEFINER
-- function, CREATE OR REPLACE of its CURRENT body (20261211100000, byte-identical to production's live body, md5 652c99181bcf14a66477db28c1e0475a, read 2026-12-09)
-- with ONLY the edits marked #2297. Same signature, same SECURITY DEFINER, same pinned search_path, same service_role-only EXECUTE, same VOLATILE, same return
-- shape. No table, column, policy or grant changes.
--
-- THE PROBLEM. Each of its three stamping UPDATEs (guard_soundoffs, sa_soundoffs, deployment_soundoffs) called storage_ref_candidates(t.photo_url, 'photos') for EVERY
-- row with a photo_url and no photo_lost_at: ~1.4 s on guard_soundoffs alone at 67,000 references on production (2026-11-17), growing linearly, against the 8 s API
-- statement limit.
--
-- THE EDIT (#2297). Every UPDATE adds ONE conjunct before the candidates test: the reference contains a percent sign, OR its last path segment is the last segment of
-- a name being looked up. The segment list v_segs is built once from v_omatch (every name the function stamps on: both names of every pair, plus the lost-original
-- names), and tested with the IN-subselect form on an unnested array, NEVER with a plain array-membership test (= ANY (v_segs)): under a generic plan (from the
-- sixth call on a connection) a membership test over a large array is a linear probe per row and was measured SLOWER than no filter at all (4,293 ms against
-- 1,509 ms on production, #2295); the subselect form is hashed in either plan mode. Proof that the filter only skips rows the old predicate would not stamp:
--   * a reference containing a percent sign always passes (the full function decides, decoded name included);
--   * a reference without one: storage_ref_candidates emits exactly ONE name, and in all three of its branches (storage URL, movement-documents prefix, bare key)
--     that name is a SUFFIX of the reference, preceded by nothing or by a slash (a query string or fragment stays inside the last segment of both). A suffix that
--     starts at the string start or right after a slash has the same text after its last slash as the whole reference. So name = a looked-up name implies last
--     segment of the reference = last segment of that name. The stamp condition (bucket 'photos' and name = ANY (v_omatch)) is unchanged, so the stamped rows
--     are identical; the sql-arms spec proves it on an adversarial fixture (URL-encoded refs, thumbnail pairs, the #1934 lost-original case, near-misses).
-- THE PROOF HOLDS FOR THIS BODY OF public.storage_ref_candidates(text, text) (20261019121900, md5 77a06ad4f08bcb045e64285401a56540; production's live body is the
-- same). This file does not rewrite that function; it pins it read-only in section 0. Whoever changes storage_ref_candidates must re-prove the pre-filter first.
--
-- ONE transaction (SET LOCAL lock_timeout = '2s'). Section 0 is a predecessor guard: it raises, changing nothing, unless selfie_retention_mark is exactly the body of
-- 20261211100000 (or the body this file writes: a re-run) and storage_ref_candidates is the body the proof above holds for. A DO block at the end re-checks the
-- effect (body, volatility, SECURITY DEFINER, proconfig, grants, the three markers) and raises, rolling everything back, if anything is off.
-- Proof: scripts/sql-arms/20270128100300-selfie-retention-mark-prefilter.mjs.
SET LOCAL lock_timeout = '2s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
DO $guard_selfie_mark_prefilter$
DECLARE
  v_mark text;
  v_cand text;
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'selfie_retention_mark' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    RAISE EXCEPTION 'guard_selfie_mark_prefilter: selfie_retention_mark is missing or overloaded (nothing changed)';
  END IF;
  v_mark := (SELECT md5(prosrc) FROM pg_proc WHERE proname = 'selfie_retention_mark' AND pronamespace = 'public'::regnamespace);
  IF v_mark NOT IN ('652c99181bcf14a66477db28c1e0475a', 'f1905f4a17dfc5413a4c73987d936077') THEN
    RAISE EXCEPTION 'guard_selfie_mark_prefilter: selfie_retention_mark is not the body of 20261211100000 or of this file (md5 %): something else changed it, nothing was touched', v_mark;
  END IF;
  -- Read-only second row: the pre-filter's proof (header) holds for exactly this body of storage_ref_candidates, which this file never rewrites.
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'storage_ref_candidates' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    RAISE EXCEPTION 'guard_selfie_mark_prefilter: storage_ref_candidates is missing or overloaded (nothing changed)';
  END IF;
  v_cand := (SELECT md5(prosrc) FROM pg_proc WHERE proname = 'storage_ref_candidates' AND pronamespace = 'public'::regnamespace);
  IF v_cand <> '77a06ad4f08bcb045e64285401a56540' THEN
    RAISE EXCEPTION 'guard_selfie_mark_prefilter: storage_ref_candidates is not the body the scan pre-filter was proved for (md5 %): re-prove the pre-filter before changing it, nothing was touched', v_cand;
  END IF;
END
$guard_selfie_mark_prefilter$;

-- ---- 1. selfie_retention_mark (#2297) -----------------------------------------------------------------------------------------------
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
  v_segs text[];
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
    -- #2297: the last path segment of every name stamped on, for the scan pre-filter below. Never test v_segs with a plain array-membership operator, see the header.
    SELECT coalesce(array_agg(DISTINCT split_part(m, '/', -1)), ARRAY[]::text[]) INTO v_segs FROM unnest(v_omatch) AS m;
    UPDATE public.guard_soundoffs t SET photo_lost_at = now(), photo_lost_reason = 'retention'
     WHERE t.photo_lost_at IS NULL AND t.photo_url IS NOT NULL
       AND (position('%' IN t.photo_url) > 0 OR split_part(t.photo_url, '/', -1) IN (SELECT unnest(v_segs)))
       AND EXISTS (SELECT 1 FROM public.storage_ref_candidates(t.photo_url, 'photos') c WHERE c.bucket_id = 'photos' AND c.name = ANY (v_omatch));
    GET DIAGNOSTICS v_g = ROW_COUNT;
    UPDATE public.sa_soundoffs t SET photo_lost_at = now(), photo_lost_reason = 'retention'
     WHERE t.photo_lost_at IS NULL AND t.photo_url IS NOT NULL
       AND (position('%' IN t.photo_url) > 0 OR split_part(t.photo_url, '/', -1) IN (SELECT unnest(v_segs)))
       AND EXISTS (SELECT 1 FROM public.storage_ref_candidates(t.photo_url, 'photos') c WHERE c.bucket_id = 'photos' AND c.name = ANY (v_omatch));
    GET DIAGNOSTICS v_s = ROW_COUNT;
    UPDATE public.deployment_soundoffs t SET photo_lost_at = now(), photo_lost_reason = 'retention'
     WHERE t.photo_lost_at IS NULL AND t.photo_url IS NOT NULL
       AND (position('%' IN t.photo_url) > 0 OR split_part(t.photo_url, '/', -1) IN (SELECT unnest(v_segs)))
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

-- ---- 2. postcondition ------------------------------------------------------------------------------------------------------------
DO $verify_selfie_mark_prefilter$
DECLARE
  v_mark oid := 'public.selfie_retention_mark(uuid)'::regprocedure;
  problems text[] := ARRAY[]::text[];
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'selfie_retention_mark' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    problems := problems || 'selfie_retention_mark has more than one overload'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_mark AND p.prosecdef AND p.provolatile = 'v' AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'selfie_retention_mark is not VOLATILE SECURITY DEFINER with exactly search_path=public, pg_temp'::text;
  END IF;
  IF NOT has_function_privilege('service_role', v_mark, 'EXECUTE') OR has_function_privilege('anon', v_mark, 'EXECUTE') OR has_function_privilege('authenticated', v_mark, 'EXECUTE')
     -- exact grantees (R1-B2): EXECUTE held by nobody but the owner and service_role, so PUBLIC or any other role CREATE OR REPLACE kept fails here
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                 WHERE p.oid = v_mark AND x.privilege_type = 'EXECUTE' AND x.grantee NOT IN (p.proowner, 'service_role'::regrole)) THEN
    problems := problems || 'selfie_retention_mark is not EXECUTE-able by service_role only'::text;
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_mark) <> 'f1905f4a17dfc5413a4c73987d936077' THEN
    problems := problems || 'selfie_retention_mark prosrc md5 is not the one this file writes'::text;
  END IF;
  -- one marker per edit: the segment list from v_omatch, the filter in the IN-subselect form on all three tables, never the array-membership form
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_mark
                    AND position('INTO v_segs FROM unnest(v_omatch) AS m' IN p.prosrc) > 0
                    AND (length(p.prosrc) - length(replace(p.prosrc, 'split_part(t.photo_url, ''/'', -1) IN (SELECT unnest(v_segs))', ''))) = 3 * length('split_part(t.photo_url, ''/'', -1) IN (SELECT unnest(v_segs))')
                    AND position('= ANY (v_segs)' IN p.prosrc) = 0) THEN
    problems := problems || 'selfie_retention_mark does not carry the scan pre-filter in its IN-subselect form on all three tables'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'verify_selfie_mark_prefilter postcondition failed: %', array_to_string(problems, E'\n  - ');
  END IF;
END
$verify_selfie_mark_prefilter$;
