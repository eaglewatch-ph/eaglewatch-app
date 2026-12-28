-- Stored photo clean-up can no longer remove a photo that is still in use by a row that names it with the app link form /media/<bucket>/<key>.
--
-- storage_ref_candidates (the one SQL reader of a stored reference: writer barrier, retirement claim, selfie retention) and get_orphan_storage_paths
-- (the nightly read-only pre-filter) did not read that form: such a row looked like no reference at all, so the object it names could be claimed and
-- removed. Both functions are CREATE OR REPLACE of their CURRENT bodies with ONLY the edits marked 20270314100000:
--
--   1. storage_ref_candidates (20261019121900, md5 77a06ad4f08bcb045e64285401a56540): one branch before the bare-key fallback,
--      ^(?:https?://[^/]+)?/media/(photos|videos)/(.+)$ -> that bucket, the raw path, plus the percent-decoded path when it differs.
--   2. get_orphan_storage_paths (20261019122000, md5 a8adee8b5d9c563b6ee4a137ad9e2bed): the `referenced` CTE also unions the paths behind
--      /media/photos/, raw and decoded. The 46 arms are byte-identical. It can only return LESS than before.
--   3. The switch row ('admin', 'storage.orphan_cleanup') of the nightly clean-up job: seeded ON; a re-run keeps a switch that was turned off.
--
-- Both changes are additive (candidates only grow) and safe with the code that is running when this is applied.
--
-- THE SCAN PRE-FILTER PROOF, RESTATED FOR THIS BODY OF storage_ref_candidates. storage_refs_among and selfie_retention_eligible (20261215100000) and
-- selfie_retention_mark (20270128100300) hand a reference to this function only when it holds a percent sign OR its last path segment is the last
-- segment of a name looked up. That skips nothing the function could match:
--   * a reference containing a percent sign always passes (the full function decides, decoded name included);
--   * a reference without one: the function emits exactly ONE name, and in all four of its branches (storage URL, movement-documents prefix, app link,
--     bare key) that name is a SUFFIX of the reference, preceded by nothing or by a slash. The new branch's name is the text right after the slash that
--     ends /media/<bucket>/. A suffix that starts at the string start or right after a slash has the same text after its last slash as the whole
--     reference. So name = a looked-up name implies last segment of the reference = last segment of that name.
-- THE PROOF HOLDS FOR THIS BODY OF public.storage_ref_candidates(text, text) (md5 f6f45fa9dc0c86ef574a08ccefd2f981). Whoever changes it again must
-- re-prove the pre-filter first. The older files that pin md5 77a06ad4... run before this one in a replay; a later hand re-run of one of them refuses.
--
-- ONE transaction (SET LOCAL lock_timeout = '2s'). Section 0 is a predecessor guard: it raises, changing nothing, unless each rewritten function is the
-- body named above (or the body this file writes: a re-run) and the four functions the proof and the claim lean on are their current bodies. Section 4
-- re-checks the effect and raises, rolling everything back, if anything is off.
-- Proof: scripts/sql-arms/20270314100000-media-link-cleanup.mjs.
SET LOCAL lock_timeout = '2s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
DO $guard_media_link_cleanup$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT * FROM (VALUES
    ('storage_ref_candidates', '77a06ad4f08bcb045e64285401a56540', 'f6f45fa9dc0c86ef574a08ccefd2f981'),
    ('get_orphan_storage_paths', 'a8adee8b5d9c563b6ee4a137ad9e2bed', 'b501545081c93fe8216d14fa0f40326b'),
    -- unchanged by this file
    ('storage_refs_among', 'f42ef9cc49ae6b42336d7867d17e25db', 'f42ef9cc49ae6b42336d7867d17e25db'),
    ('selfie_retention_eligible', '4f816b4c1a649690dcf460c8b5905502', '4f816b4c1a649690dcf460c8b5905502'),
    ('selfie_retention_mark', 'f1905f4a17dfc5413a4c73987d936077', 'f1905f4a17dfc5413a4c73987d936077'),
    ('storage_retire_claim', 'f33d63d49c45d2f6cbaf79a26623ace4', 'f33d63d49c45d2f6cbaf79a26623ace4')
  ) AS t(fn, pred, fresh) LOOP
    IF (SELECT count(*) FROM pg_proc WHERE proname = f.fn AND pronamespace = 'public'::regnamespace) <> 1 THEN
      RAISE EXCEPTION 'guard_media_link_cleanup: % is missing or overloaded (nothing changed)', f.fn;
    END IF;
    IF (SELECT md5(prosrc) FROM pg_proc WHERE proname = f.fn AND pronamespace = 'public'::regnamespace) NOT IN (f.pred, f.fresh) THEN
      RAISE EXCEPTION 'guard_media_link_cleanup: % is not the body of its predecessor migration or of this file (md5 %): something else changed it, nothing was touched',
        f.fn, (SELECT md5(prosrc) FROM pg_proc WHERE proname = f.fn AND pronamespace = 'public'::regnamespace);
    END IF;
  END LOOP;
END
$guard_media_link_cleanup$;

-- ---- 1. storage_ref_candidates ----------------------------------------------------------------------------------------------------
-- A raw path is always a candidate (a URL stored unencoded still matches its object); the percent-decoded path is added when the text
-- holds a '%'. `movement-documents/<k>` is the PRIVATE bucket's stored form and is matched RAW only.
CREATE OR REPLACE FUNCTION public.storage_ref_candidates(p_ref text, p_default_bucket text)
 RETURNS TABLE(bucket_id text, name text)
 LANGUAGE plpgsql
 IMMUTABLE STRICT PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_m text[];
  v_bucket text;
  v_path text;
BEGIN
  v_m := regexp_match(p_ref, '^https?://[^/]+/storage/v1/object/(?:public/)?([^/]+)/(.*)$');
  IF v_m IS NOT NULL THEN
    v_bucket := v_m[1];
    v_path := v_m[2];
  ELSIF p_ref LIKE 'movement-documents/%' THEN
    bucket_id := 'movement-documents';
    name := substr(p_ref, length('movement-documents/') + 1);
    RETURN NEXT;
    RETURN;
  ELSIF p_ref ~ '^(?:https?://[^/]+)?/media/(photos|videos)/.+$' THEN
    -- 20270314100000: the app link form /media/<bucket>/<key>, relative or behind any host; the link names the bucket, not the column.
    v_m := regexp_match(p_ref, '^(?:https?://[^/]+)?/media/(photos|videos)/(.+)$');
    v_bucket := v_m[1];
    v_path := v_m[2];
  ELSE
    v_bucket := p_default_bucket;
    v_path := p_ref;
  END IF;
  bucket_id := v_bucket;
  name := v_path;
  RETURN NEXT;
  IF position('%' IN v_path) > 0 THEN
    name := public.url_percent_decode(v_path);
    IF name IS DISTINCT FROM v_path THEN
      RETURN NEXT;
    END IF;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.storage_ref_candidates(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_ref_candidates(text, text) TO service_role;

-- ---- 2. get_orphan_storage_paths --------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths(limit_n integer DEFAULT 5000)
 RETURNS TABLE(name text, size_bytes bigint, created_at timestamp with time zone, folder text)
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH referenced_raw AS (
    SELECT regexp_replace(photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') AS path FROM public.guard_soundoffs WHERE photo_url IS NOT NULL
    UNION SELECT regexp_replace(photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.sa_soundoffs WHERE photo_url IS NOT NULL
    UNION SELECT regexp_replace(photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.sa_inspections_sp WHERE photo_url IS NOT NULL
    UNION SELECT regexp_replace(photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.sa_inspections_planet_sports_sp WHERE photo_url IS NOT NULL
    UNION SELECT regexp_replace(photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.sa_inspections_planet_sports_det WHERE photo_url IS NOT NULL
    UNION SELECT regexp_replace(photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.sa_inspections_det WHERE photo_url IS NOT NULL
    UNION SELECT regexp_replace(photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.sa_other_activities WHERE photo_url IS NOT NULL
    UNION SELECT regexp_replace(photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.sa_accessibility_reports WHERE photo_url IS NOT NULL
    UNION SELECT regexp_replace(photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_uirs WHERE photo_url IS NOT NULL
    UNION SELECT regexp_replace(photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.employees WHERE photo_url IS NOT NULL
    UNION SELECT regexp_replace(photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.detachments WHERE photo_url IS NOT NULL
    UNION SELECT regexp_replace(proof_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.detachment_shift_change_requests WHERE proof_url IS NOT NULL
    UNION SELECT regexp_replace(ml_birth_cert_url,    '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE ml_birth_cert_url    IS NOT NULL
    UNION SELECT regexp_replace(pl_marriage_cert_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE pl_marriage_cert_url IS NOT NULL
    UNION SELECT regexp_replace(ui_explanation_url,   '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE ui_explanation_url   IS NOT NULL
    UNION SELECT regexp_replace(ui_ias_url,           '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE ui_ias_url           IS NOT NULL
    UNION SELECT regexp_replace(ui_others_url,        '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE ui_others_url        IS NOT NULL
    UNION SELECT regexp_replace(vl_proof_ticket_url,  '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE vl_proof_ticket_url  IS NOT NULL
    UNION SELECT regexp_replace(awol_attachment_url,  '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE awol_attachment_url  IS NOT NULL
    UNION SELECT regexp_replace(el_attachment_url,    '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE el_attachment_url    IS NOT NULL
    UNION SELECT regexp_replace(sl_attachment_url,    '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE sl_attachment_url    IS NOT NULL
    UNION SELECT regexp_replace(tl_attachment_url,    '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE tl_attachment_url    IS NOT NULL
    UNION SELECT regexp_replace(rbtd_attachment_url,  '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE rbtd_attachment_url  IS NOT NULL
    UNION SELECT regexp_replace(scr_texted_attachment_url,   '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE scr_texted_attachment_url   IS NOT NULL
    UNION SELECT regexp_replace(scr_called_attachment_url,   '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE scr_called_attachment_url   IS NOT NULL
    UNION SELECT regexp_replace(scr_proof_attachment_url,    '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE scr_proof_attachment_url    IS NOT NULL
    UNION SELECT regexp_replace(rbtd_texted_attachment_url,  '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE rbtd_texted_attachment_url  IS NOT NULL
    UNION SELECT regexp_replace(rbtd_called_attachment_url,  '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE rbtd_called_attachment_url  IS NOT NULL
    UNION SELECT regexp_replace(rbtd_proof_attachment_url,   '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE rbtd_proof_attachment_url   IS NOT NULL
    UNION SELECT regexp_replace(rbtd_guard_explanation_url,  '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE rbtd_guard_explanation_url  IS NOT NULL
    UNION SELECT regexp_replace(rbtd_atd_attachment_url,     '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_movement_reports WHERE rbtd_atd_attachment_url     IS NOT NULL
    UNION SELECT regexp_replace(attachment_url,              '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.leave_3rd_day_status WHERE attachment_url            IS NOT NULL
    UNION SELECT regexp_replace(guard_explanation_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.ias_records WHERE guard_explanation_url IS NOT NULL
    UNION SELECT regexp_replace(proof_ticket_url,     '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_requests WHERE proof_ticket_url   IS NOT NULL
    UNION SELECT regexp_replace(request_letter_url,   '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_requests WHERE request_letter_url IS NOT NULL
    UNION SELECT regexp_replace(u, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM (SELECT unnest(photo_urls) AS u FROM public.guard_uirs WHERE photo_urls IS NOT NULL) t WHERE u IS NOT NULL
    UNION SELECT regexp_replace(u, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM (SELECT unnest(photo_urls) AS u FROM public.sa_critical_incidents WHERE photo_urls IS NOT NULL) t WHERE u IS NOT NULL
    UNION SELECT regexp_replace(u, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM (SELECT unnest(video_urls) AS u FROM public.sa_critical_incidents WHERE video_urls IS NOT NULL) t WHERE u IS NOT NULL
    UNION SELECT regexp_replace(cctv_form_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.sa_critical_incidents WHERE cctv_form_url IS NOT NULL
    UNION SELECT regexp_replace(u, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM (SELECT unnest(photo_urls) AS u FROM public.augmentation_reports WHERE photo_urls IS NOT NULL) t WHERE u IS NOT NULL
    UNION SELECT regexp_replace(u, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM (SELECT unnest(photo_urls) AS u FROM public.guard_movement_reports WHERE photo_urls IS NOT NULL) t WHERE u IS NOT NULL
    UNION SELECT regexp_replace(u, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM (SELECT unnest(photo_urls) AS u FROM public.idof_entries WHERE photo_urls IS NOT NULL) t WHERE u IS NOT NULL
    UNION SELECT regexp_replace(attachment_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.idof_entries WHERE attachment_url IS NOT NULL
    UNION SELECT regexp_replace(photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.deployment_soundoffs WHERE photo_url IS NOT NULL
    UNION SELECT regexp_replace(photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.inspection_answers WHERE photo_url IS NOT NULL
    UNION SELECT regexp_replace(u, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM (SELECT unnest(photo_urls) AS u FROM public.dar_entries WHERE photo_urls IS NOT NULL) t WHERE u IS NOT NULL
  ),
  -- The raw suffix is kept (a URL stored unencoded still matches its object) AND its percent-decoded form is added:
  -- getPublicUrl() writes encodeURI(key), storage.objects.name is the raw key. Only ever adds referenced paths.
  referenced AS (
    SELECT path FROM referenced_raw
    UNION SELECT public.url_percent_decode(path) FROM referenced_raw WHERE position('%' IN path) > 0
    -- 20270314100000: the app link form /media/photos/<key> (relative or behind any host) names the object <key>: its raw and decoded forms count too.
    UNION SELECT regexp_replace(path, '^(https?://[^/]+)?/media/photos/', '') FROM referenced_raw WHERE path ~ '^(https?://[^/]+)?/media/photos/'
    UNION SELECT public.url_percent_decode(regexp_replace(path, '^(https?://[^/]+)?/media/photos/', '')) FROM referenced_raw
     WHERE path ~ '^(https?://[^/]+)?/media/photos/' AND position('%' IN path) > 0
  )
  SELECT
    o.name,
    (o.metadata->>'size')::bigint AS size_bytes,
    o.created_at,
    SPLIT_PART(o.name, '/', 1) AS folder
  FROM storage.objects o
  LEFT JOIN referenced r ON r.path = o.name
  -- 20261019122000 (part B): a thumbnail `<k>.thumb.jpg` is referenced iff its original `<k>` is (storage_refs_among carries the same rule).
  LEFT JOIN referenced rt ON o.name LIKE '%.thumb.jpg' AND rt.path = left(o.name, -10)
  WHERE o.bucket_id = 'photos'
    AND o.metadata->>'size' IS NOT NULL
    AND r.path IS NULL
    AND rt.path IS NULL
    AND o.created_at < now() - INTERVAL '8 days'
  ORDER BY (o.metadata->>'size')::bigint DESC
  LIMIT GREATEST(1, COALESCE(limit_n, 5000));
$function$;

REVOKE EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) TO service_role;

-- ---- 3. the clean-up switch (seeded ON) -------------------------------------------------------------------------------------------
-- enabled is deliberately NOT updated on conflict.
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'storage.orphan_cleanup', 'Remove stored photos that no report uses',
   'Nightly job that removes stored photo files no report uses any more. When this is off it removes nothing and only reports what it would remove. Sends no notifications.',
   'Data & Storage', 'low', false, true, ARRAY['in_app']::text[], false, '[{"t":"owner"}]'::jsonb, false, '2026-12-28')
ON CONFLICT (source, key) DO NOTHING;

-- ---- 4. postcondition -------------------------------------------------------------------------------------------------------------
DO $verify_media_link_cleanup$
DECLARE
  v_cand oid := 'public.storage_ref_candidates(text,text)'::regprocedure;
  v_orphan oid := 'public.get_orphan_storage_paths(integer)'::regprocedure;
  v_fn oid;
  problems text[] := ARRAY[]::text[];
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'storage_ref_candidates' AND pronamespace = 'public'::regnamespace) <> 1
     OR (SELECT count(*) FROM pg_proc WHERE proname = 'get_orphan_storage_paths' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    problems := problems || 'a rewritten function has more than one overload'::text;
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_cand) <> 'f6f45fa9dc0c86ef574a08ccefd2f981' THEN
    problems := problems || 'storage_ref_candidates prosrc md5 is not the one this file writes'::text;
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_orphan) <> 'b501545081c93fe8216d14fa0f40326b' THEN
    problems := problems || 'get_orphan_storage_paths prosrc md5 is not the one this file writes'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_cand AND NOT p.prosecdef AND p.provolatile = 'i' AND p.proisstrict AND p.proparallel = 's'
                    AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']) THEN
    problems := problems || 'storage_ref_candidates is not IMMUTABLE STRICT PARALLEL SAFE INVOKER with exactly search_path=pg_catalog, pg_temp'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_orphan AND p.prosecdef AND p.provolatile = 'v' AND NOT p.proisstrict AND p.proparallel = 'u'
                    AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'get_orphan_storage_paths is not VOLATILE SECURITY DEFINER with exactly search_path=public, pg_temp'::text;
  END IF;
  FOREACH v_fn IN ARRAY ARRAY[v_cand, v_orphan] LOOP
    IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE') OR has_function_privilege('anon', v_fn, 'EXECUTE') OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                   WHERE p.oid = v_fn AND x.privilege_type = 'EXECUTE' AND x.grantee NOT IN (p.proowner, 'service_role'::regrole)) THEN
      problems := problems || (v_fn::regprocedure::text || ' is not EXECUTE-able by service_role only')::text;
    END IF;
  END LOOP;
  -- effect: the app link names its own bucket, whatever the column's default is
  IF NOT EXISTS (SELECT 1 FROM public.storage_ref_candidates('/media/photos/a/b.jpg', 'videos') c WHERE c.bucket_id = 'photos' AND c.name = 'a/b.jpg') THEN
    problems := problems || 'storage_ref_candidates does not read the app link form'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.notification_registry WHERE source = 'admin' AND key = 'storage.orphan_cleanup') THEN
    problems := problems || 'the storage.orphan_cleanup switch row is missing'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION '% media_link_cleanup problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$verify_media_link_cleanup$;
