-- Stored photo clean-up can no longer remove a photo that is still in use.
--
-- The SQL readers of a stored reference missed some spellings, so a row using one looked like no reference at all and the object it names could be
-- claimed and removed: the app link form /media/<bucket>/<key>, a link followed by a query or fragment, and a bare videos path that is shown from the
-- photos bucket. Every function below is CREATE OR REPLACE of its CURRENT body with ONLY the edits marked 20270314100000:
--
--   1. storage_ref_candidates (20261019121900, md5 77a06ad4f08bcb045e64285401a56540): a branch before the bare-key fallback,
--      ^(?:https?://[^/]+)?/media/(photos|videos)/(.+)$ -> that bucket, the raw path, plus the percent-decoded path when it differs. In every branch
--      but movement-documents, a path holding ? or # also yields the path cut before the first of them (raw and decoded). A bare key of a videos
--      column also yields every name under photos. A plain spelling holds no character a browser tidies and no dot segment, and is an absolute storage
--      address, an absolute app link, or a bare key that starts with neither a slash, http:, https: nor movement-documents/. Every other spelling, a
--      relative app link and a movement-documents/ value among them, is also read as each way of opening it: as the address itself, tidied
--      once, as a browser does; and, for a value not starting with http:// or https://, behind the photos (videos column: and videos) prefix a viewer
--      puts in front of it, tidied the same way (trimmed at both ends, or at the end only, also after dropping its leading slashes, as the storage
--      library does for a signed address) and as the library builds a public address (leading slashes dropped, cut before ? or #, only literal "."
--      and ".." segments resolved, nothing else changed or decoded). The first photos or videos segment then names the bucket, so signed,
--      authenticated and render addresses are read too.
--   2. get_orphan_storage_paths (20261019122000, md5 a8adee8b5d9c563b6ee4a137ad9e2bed): the `referenced` CTE also unions the paths behind
--      /media/photos/ and the paths cut before ? or #, raw and decoded. The 46 arms are byte-identical. It can only return LESS than before.
--      It does not read the other spellings: it is only a pre-filter, and the claim re-decides every name through storage_refs_among.
--   3. storage_refs_among, selfie_retention_eligible (20261215100000) and selfie_retention_mark (20270128100300): the scan pre-filter also passes a
--      reference holding ?, #, a backslash, a space or a control character.
--      New: get_orphan_video_paths, the read-only pre-filter of the videos bucket (service_role only), so the clean-up also covers videos.
--   4. The migration refuses, changing nothing, while an orphan claim is open on an object that is now seen as referenced, while a retention claim
--      is open on one that is no longer due, or while a registry table stays busy (about 5 seconds: run it again).
--   5. The switch row ('admin', 'storage.orphan_cleanup') of the nightly clean-up job: seeded ON; a re-run keeps a switch that was turned off.
--
-- The reader changes are additive (candidates only grow) and safe with the code that is running when this is applied.
--
-- THE SCAN PRE-FILTER PROOF, RESTATED FOR THIS BODY OF storage_ref_candidates. storage_refs_among, selfie_retention_eligible and
-- selfie_retention_mark hand a reference to this function only when it holds a percent sign, ?, #, a backslash or a character U+0001..U+0020
-- OR its last path segment is the last segment of a name looked up. That skips nothing the function could match:
--   * a reference holding one of those characters always passes (the full function decides, decoded, cut and tidied names included);
--   * a reference holding none of them: all four branches (storage URL, movement-documents prefix, app link, bare key) emit ONE name (a bare key
--     of a videos column emits that same name under videos and photos) that is a SUFFIX of the reference, preceded by nothing or by a slash. The
--     app link branch's name is the text right after the slash that ends /media/<bucket>/. Such a suffix has the same text after its last slash
--     as the whole reference;
--   * and the block for a spelling that is not plain may read it too. With none of those characters (so no %2e either) nothing is trimmed, cut,
--     turned or decoded: only "." and ".." segments are resolved, in the reference from the first slash after its host (the whole of it when it
--     starts with a slash), or in the reference, with or without its leading slashes, behind a prefix that ends in a slash. Each text ends in the
--     reference's own last segment, and so does the resolved path, as only segments before a segment can remove it. A name is the text after the
--     slash of a /photos/ or /videos/ segment of that path, so it ends the same way. Two exceptions name no object: a dot segment at the very end
--     leaves a path, and so a name, that ends in a slash; and a reference of slashes only leaves the bare prefix, with nothing after it to name.
-- So a name = a looked-up name implies last segment of the reference = last segment of that name.
-- THE PROOF HOLDS FOR THIS BODY OF public.storage_ref_candidates(text, text) (md5 4e193cb5dd1ecddefa85d1a9f64429c6). Whoever changes it again must
-- re-prove the pre-filter first. The older files that pin md5 77a06ad4... run before this one in a replay; a later hand re-run of one of them refuses.
--
-- ONE transaction (SET LOCAL lock_timeout = '2s'). Section 0 is a predecessor guard: it raises, changing nothing, unless each rewritten function is the
-- body named above (or the body this file writes: a re-run) and storage_retire_claim, which leans on them, is its current body. Section 6
-- re-checks the effect and raises, rolling everything back, if anything is off.
-- Proof: scripts/sql-arms/20270314100000-media-link-cleanup.mjs.
SET LOCAL lock_timeout = '2s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
DO $guard_media_link_cleanup$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT * FROM (VALUES
    ('storage_ref_candidates', '77a06ad4f08bcb045e64285401a56540', '4e193cb5dd1ecddefa85d1a9f64429c6'),
    ('get_orphan_storage_paths', 'a8adee8b5d9c563b6ee4a137ad9e2bed', '4ee75506fb1ff635357588546da18fb3'),
    ('storage_refs_among', 'f42ef9cc49ae6b42336d7867d17e25db', 'e5a1c57784a6ad2b6b496f267c0fae55'),
    ('selfie_retention_eligible', '4f816b4c1a649690dcf460c8b5905502', '73ed7418b1937e6f633666dc0432b1e0'),
    ('selfie_retention_mark', 'f1905f4a17dfc5413a4c73987d936077', '71a431bf071afe49cd8510ab97514178'),
    -- unchanged by this file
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
  -- new in this file: absent, or this file's own body (a re-run)
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'get_orphan_video_paths' AND pronamespace = 'public'::regnamespace AND md5(prosrc) <> '5c072266cbda3fd26079ea9f48f721a1') THEN
    RAISE EXCEPTION 'guard_media_link_cleanup: get_orphan_video_paths already exists with another body, nothing was touched';
  END IF;
END
$guard_media_link_cleanup$;

-- ---- 1. storage_ref_candidates ----------------------------------------------------------------------------------------------------
-- A raw path is always a candidate (a URL stored unencoded still matches its object); the percent-decoded path is added when the text
-- holds a '%'. `movement-documents/<k>` is the PRIVATE bucket's stored form: its name in that bucket is matched RAW only.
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
  -- 20270314100000: a browser tidies an address before it asks for it, and a viewer puts the storage prefix in front of a value that does not
  -- start with http, so the names read from that address count too. A value is read as each way of opening it: as the address itself; pasted behind
  -- the public prefix; by the storage library for a signed address, which first drops its leading slashes; and by the library for a public address,
  -- which also encodes it, so only literal "." and ".." segments resolve and nothing is trimmed, turned or decoded. A value already in its plain
  -- form is answered in full by the branches below: with none of those characters and no dot segment, an absolute storage address or app link, or a
  -- bare key that starts with neither a slash, http:, https: nor movement-documents/.
  -- One pass over the text and no second call: the work does not grow with the square of the length.
  IF p_ref ~ '[\x01-\x20%?#\\]' OR p_ref ~ '(^|/)\.{1,2}(/|$)'
     OR NOT (p_ref ~ '^https?://[^/]+/storage/v1/object/(public/)?(photos|videos)/'
             OR p_ref ~ '^https?://[^/]+/media/(photos|videos)/'
             OR (p_ref !~ '^/' AND p_ref !~* '^https?:' AND p_ref !~ '^movement-documents/')) THEN
    DECLARE
      -- the characters a browser drops from the edges of an address
      c_edges constant text := E'\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0a\x0b\x0c\x0d\x0e\x0f\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1a\x1b\x1c\x1d\x1e\x1f\x20';
      v_clean text;
      v_buckets text[] := CASE WHEN p_default_bucket = 'videos' THEN ARRAY['photos', 'videos'] ELSE ARRAY['photos'] END;
      v_paths text[] := ARRAY[]::text[];
      v_tidied integer;   -- the paths after this one are read as written
      v_seg text;
      v_dot text;
      v_kept text[];
      v_top integer;
    BEGIN
      -- as a browser does: edge characters U+0001..U+0020, then tabs and line breaks, then the query or fragment, then backslashes
      v_clean := btrim(p_ref, c_edges);
      v_clean := translate(v_clean, E'\t\n\r', '');
      v_clean := replace(split_part(split_part(v_clean, '?', 1), '#', 1), '\', '/');
      -- the address itself, without scheme and host
      IF v_clean ~* '^https?:' THEN
        v_paths := ARRAY[regexp_replace(v_clean, '^https?:/*[^/]*', '', 'i')];
      ELSIF v_clean LIKE '//%' THEN
        v_paths := ARRAY[regexp_replace(v_clean, '^/+[^/]*', '')];
      ELSIF v_clean LIKE '/%' THEN
        v_paths := ARRAY[v_clean];
      END IF;
      IF p_ref !~ '^https?://' THEN
        -- behind the prefix, tidied as above, with three trims: both ends; the end only (the start is mid-address); and, for a signed address, the
        -- end only after the leading slashes of the value as stored are dropped
        v_paths := v_paths || ARRAY(
          SELECT DISTINCT '/storage/v1/object/public/' || b || '/' || replace(split_part(split_part(translate(t, E'\t\n\r', ''), '?', 1), '#', 1), '\', '/')
            FROM unnest(ARRAY[btrim(p_ref, c_edges), rtrim(p_ref, c_edges), rtrim(ltrim(p_ref, '/'), c_edges)]) AS t CROSS JOIN unnest(v_buckets) AS b);
      END IF;
      v_tidied := cardinality(v_paths);
      IF p_ref !~ '^https?://' THEN
        -- the public address: the object name is the text as stored, after its leading slashes and before any query or fragment
        v_paths := v_paths || ARRAY(
          SELECT '/storage/v1/object/public/' || b || '/' || split_part(split_part(ltrim(p_ref, '/'), '?', 1), '#', 1) FROM unnest(v_buckets) AS b);
      END IF;
      FOR i IN 1..cardinality(v_paths) LOOP
        v_path := v_paths[i];
        -- "." and ".." segments (%2e is a dot in a tidied path); empty segments stay. Every path starts with a slash, so entry 1 is the root:
        -- never climbed past.
        v_kept := ARRAY[]::text[];
        v_top := 0;
        v_dot := NULL;
        FOREACH v_seg IN ARRAY string_to_array(v_path, '/') LOOP
          v_dot := CASE WHEN i <= v_tidied THEN replace(lower(v_seg), '%2e', '.') ELSE v_seg END;
          IF v_dot = '..' THEN
            v_top := greatest(v_top - 1, 1);
          ELSIF v_dot <> '.' THEN
            v_top := v_top + 1;
            v_kept[v_top] := v_seg;
          END IF;
        END LOOP;
        -- as in a browser, a dot segment at the very end leaves a trailing slash
        IF v_dot IN ('.', '..') THEN
          v_top := v_top + 1;
          v_kept[v_top] := '';
        END IF;
        v_path := array_to_string(v_kept[1:v_top], '/');
        -- the first photos or videos segment names the bucket (object, signed, authenticated and render addresses, the app link); read as
        -- written and, where the path is tidied, also percent-decoded as a whole
        RETURN QUERY SELECT m[1], m[2]
          FROM unnest(ARRAY[v_path, CASE WHEN i <= v_tidied THEN public.url_percent_decode(v_path) END]) AS t(spelling),
               regexp_match(t.spelling, '/(photos|videos)/(.+)$') AS m
         WHERE m IS NOT NULL;
      END LOOP;
    END;
  END IF;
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
    -- 20270314100000: a bare path of a videos column is also shown from the photos bucket, so every name it has counts there as well.
    IF p_default_bucket = 'videos' THEN
      RETURN QUERY SELECT c.bucket_id, c.name FROM public.storage_ref_candidates(p_ref, 'photos') c;
    END IF;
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
  -- 20270314100000: the same object is served whatever query or fragment follows it, so the path cut before either counts too.
  IF position('?' IN v_path) > 0 OR position('#' IN v_path) > 0 THEN
    v_path := split_part(split_part(v_path, '?', 1), '#', 1);
    name := v_path;
    RETURN NEXT;
    IF position('%' IN v_path) > 0 THEN
      name := public.url_percent_decode(v_path);
      IF name IS DISTINCT FROM v_path THEN
        RETURN NEXT;
      END IF;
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
  -- 20270314100000: the paths that hold a query or fragment mark, without an app link prefix, cut before the first mark.
  referenced_cut AS (
    SELECT split_part(split_part(regexp_replace(path, '^(https?://[^/]+)?/media/photos/', ''), '?', 1), '#', 1) AS cut
      FROM referenced_raw WHERE position('?' IN path) > 0 OR position('#' IN path) > 0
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
    -- 20270314100000: a query or fragment is not part of the object name: the cut paths count too, raw and decoded.
    UNION SELECT cut FROM referenced_cut
    UNION SELECT public.url_percent_decode(cut) FROM referenced_cut WHERE position('%' IN cut) > 0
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

-- ---- 2b. the videos bucket's read-only pre-filter -------------------------------------------------------------------------------------
-- Objects of the bucket, older than 8 days, that no registry column references. The claim re-decides each one under its locks.
CREATE OR REPLACE FUNCTION public.get_orphan_video_paths(limit_n integer DEFAULT 5000)
 RETURNS TABLE(name text, size_bytes bigint, created_at timestamp with time zone, folder text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH cand AS (
    SELECT o.name, (o.metadata->>'size')::bigint AS size_bytes, o.created_at
      FROM storage.objects o
     WHERE o.bucket_id = 'videos' AND o.metadata->>'size' IS NOT NULL AND o.created_at < now() - interval '8 days'
  ), refd AS (
    SELECT x AS name FROM public.storage_refs_among('videos', (SELECT coalesce(array_agg(c.name), ARRAY[]::text[]) FROM cand c)) AS x
  )
  SELECT c.name, c.size_bytes, c.created_at, split_part(c.name, '/', 1)
    FROM cand c
   WHERE NOT EXISTS (SELECT 1 FROM refd r WHERE r.name = c.name)
   ORDER BY c.size_bytes DESC, c.name
   LIMIT GREATEST(1, COALESCE(limit_n, 5000));
$function$;

REVOKE ALL ON FUNCTION public.get_orphan_video_paths(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_orphan_video_paths(integer) TO service_role;

-- ---- 3. the three scans that pre-filter references (bodies of 20261215100000 and 20270128100300, the condition widened) ------------
CREATE OR REPLACE FUNCTION public.storage_refs_among(p_bucket text, p_names text[])
 RETURNS SETOF text
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_all text[];
  v_segs text[];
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
  -- #1856: the last path segment of every name looked up (both names of every pair, taken from v_all), for the scan pre-filter below
  SELECT coalesce(array_agg(DISTINCT split_part(n, '/', -1)), ARRAY[]::text[]) INTO v_segs FROM unnest(v_all) AS n;
  FOR r IN SELECT a.tbl, a.col, a.kind, a.bucket FROM public.storage_reference_arms() a LOOP
    IF r.kind = 'array' THEN
      v_sql := format('SELECT x.ref FROM (SELECT unnest(%1$I) AS ref FROM public.%2$I WHERE %1$I IS NOT NULL) x', r.col, r.tbl);
    ELSE
      v_sql := format('SELECT %1$I AS ref FROM public.%2$I WHERE %1$I IS NOT NULL', r.col, r.tbl);
    END IF;
    -- #1856: a reference is handed to storage_ref_candidates only when it holds a percent sign or shares its last segment with a name looked up
    -- 20270314100000: a reference holding ? # \ a space or a control character passes too (the name it holds may not end like the reference)
    EXECUTE format(
      'SELECT array_agg(DISTINCT c.name) FROM (%s) s CROSS JOIN LATERAL public.storage_ref_candidates(s.ref, %L) c WHERE (s.ref ~ ''[\x01-\x20%%?#\\]'' OR split_part(s.ref, ''/'', -1) IN (SELECT unnest($3))) AND c.bucket_id = $1 AND c.name = ANY ($2)',
      v_sql, r.bucket)
      INTO v_part USING p_bucket, v_all, v_segs;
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

CREATE OR REPLACE FUNCTION public.selfie_retention_eligible(p_names text[], p_cutoff timestamptz)
 RETURNS TABLE(name text, newest_age timestamptz)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_names   text[];
  v_bases   text[];
  v_match   text[];
  v_segs    text[];
  v_foreign text[] := ARRAY[]::text[];
  v_part    text[];
  r record;
  v_sql text;
BEGIN
  IF p_cutoff IS NULL THEN
    RETURN;
  END IF;
  SELECT coalesce(array_agg(DISTINCT n), ARRAY[]::text[]) INTO v_names
    FROM unnest(p_names) AS n
   WHERE n IS NOT NULL AND EXISTS (SELECT 1 FROM unnest(public.retention_folders()) AS f WHERE left(n, length(f)) = f);
  IF cardinality(v_names) = 0 THEN
    RETURN;
  END IF;
  SELECT array_agg(DISTINCT CASE WHEN n LIKE '%.thumb.jpg' THEN left(n, -10) ELSE n END) INTO v_bases FROM unnest(v_names) AS n;
  -- what a reference may name to touch these pairs: the original <k> or its thumbnail <k>.thumb.jpg (every hit is folded back to <k> below)
  SELECT array_agg(DISTINCT m) INTO v_match FROM (SELECT unnest(v_bases) AS m UNION SELECT b || '.thumb.jpg' FROM unnest(v_bases) AS b) q;
  -- #1856: the last path segment of every name matched (both names of every pair), for the scan pre-filter below
  SELECT coalesce(array_agg(DISTINCT split_part(m, '/', -1)), ARRAY[]::text[]) INTO v_segs FROM unnest(v_match) AS m;

  -- every non-sound-off registry arm: a reference protects (raw and percent-decoded, like storage_refs_among; a thumbnail through its original, and an original through its thumbnail)
  FOR r IN
    SELECT a.tbl, a.col, a.kind, a.bucket FROM public.storage_reference_arms() a
     WHERE a.tbl NOT IN ('guard_soundoffs', 'sa_soundoffs', 'deployment_soundoffs')
  LOOP
    IF r.kind = 'array' THEN
      v_sql := format('SELECT x.ref FROM (SELECT unnest(%1$I) AS ref FROM public.%2$I WHERE %1$I IS NOT NULL) x', r.col, r.tbl);
    ELSE
      v_sql := format('SELECT %1$I AS ref FROM public.%2$I WHERE %1$I IS NOT NULL', r.col, r.tbl);
    END IF;
    -- #1856: pre-filter, same rule as storage_refs_among
    -- 20270314100000: a reference holding ? # \ a space or a control character passes too (the name it holds may not end like the reference)
    EXECUTE format(
      'SELECT array_agg(DISTINCT CASE WHEN c.name LIKE ''%%.thumb.jpg'' THEN left(c.name, -10) ELSE c.name END) FROM (%s) s CROSS JOIN LATERAL public.storage_ref_candidates(s.ref, %L) c WHERE (s.ref ~ ''[\x01-\x20%%?#\\]'' OR split_part(s.ref, ''/'', -1) IN (SELECT unnest($2))) AND c.bucket_id = ''photos'' AND c.name = ANY ($1)',
      v_sql, r.bucket)
      INTO v_part USING v_match, v_segs;
    IF v_part IS NOT NULL THEN
      v_foreign := v_foreign || v_part;
    END IF;
  END LOOP;

  RETURN QUERY
  WITH n AS (
    SELECT x AS name, CASE WHEN x LIKE '%.thumb.jpg' THEN left(x, -10) ELSE x END AS base FROM unnest(v_names) AS x
  ), ages AS (
    -- the newest age timestamp over EVERY sound-off row referencing the (base) object, trashed/voided rows included; a NULL age protects
    -- (a row naming the thumbnail <k>.thumb.jpg counts for <k>, the pair's base)
    SELECT CASE WHEN c.name LIKE '%.thumb.jpg' THEN left(c.name, -10) ELSE c.name END AS base, max(coalesce(s.age, 'infinity'::timestamptz)) AS age
      FROM (
        -- #1856: pre-filter over the union of the three tables (a character of the class below, or the last segment of a name matched)
        SELECT u.photo_url, u.age FROM (
          SELECT g.photo_url, g.submitted_at AS age FROM public.guard_soundoffs g WHERE g.photo_url IS NOT NULL
          UNION ALL
          SELECT a.photo_url, a.submitted_at FROM public.sa_soundoffs a WHERE a.photo_url IS NOT NULL
          UNION ALL
          SELECT d.photo_url, GREATEST(d.sounded_off_at, d.created_at) FROM public.deployment_soundoffs d WHERE d.photo_url IS NOT NULL
        ) u
         -- 20270314100000: a reference holding ? # \ a space or a control character passes too (the name it holds may not end like the reference)
         WHERE u.photo_url ~ '[\x01-\x20%?#\\]' OR split_part(u.photo_url, '/', -1) IN (SELECT unnest(v_segs))
      ) s
     CROSS JOIN LATERAL public.storage_ref_candidates(s.photo_url, 'photos') c
     WHERE c.bucket_id = 'photos' AND c.name = ANY (v_match)
     GROUP BY 1
  )
  SELECT n.name,
         GREATEST(GREATEST(coalesce(bo.created_at, o.created_at), coalesce(bo.updated_at, o.updated_at)), ages.age)
    FROM n
    JOIN storage.objects o ON o.bucket_id = 'photos' AND o.name = n.name AND o.metadata->>'size' IS NOT NULL
    LEFT JOIN storage.objects bo ON n.name <> n.base AND bo.bucket_id = 'photos' AND bo.name = n.base   -- a thumbnail is judged by its original when that exists
    -- R12-B1: a thumbnail whose original already went through retention (ledger row, same object: not an original re-created after removed_at) is
    -- retired with it whatever its own timestamps say: a thumbnail uploaded after the claim (a backfill that downloaded the original before it
    -- was claimed, or an uploader racing the claim) is newer than the cutoff and would otherwise stay public for another 3 years
    LEFT JOIN public.storage_retirements sr ON n.name <> n.base AND sr.bucket_id = 'photos' AND sr.name = n.base AND sr.purpose = 'retention'
      AND (bo.name IS NULL OR bo.created_at <= coalesce(sr.removed_at, sr.claimed_at))
    LEFT JOIN ages ON ages.base = n.base
   WHERE (sr.name IS NOT NULL OR GREATEST(coalesce(bo.created_at, o.created_at), coalesce(bo.updated_at, o.updated_at)) < p_cutoff)
     AND coalesce(ages.age, '-infinity'::timestamptz) < p_cutoff
     AND NOT (n.base = ANY (v_foreign));
END;
$function$;

REVOKE ALL ON FUNCTION public.selfie_retention_eligible(text[], timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.selfie_retention_eligible(text[], timestamptz) TO service_role;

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
    -- 20270314100000: a reference holding ? # \ a space or a control character passes too (the name it holds may not end like the reference)
    UPDATE public.guard_soundoffs t SET photo_lost_at = now(), photo_lost_reason = 'retention'
     WHERE t.photo_lost_at IS NULL AND t.photo_url IS NOT NULL
       AND (t.photo_url ~ '[\x01-\x20%?#\\]' OR split_part(t.photo_url, '/', -1) IN (SELECT unnest(v_segs)))
       AND EXISTS (SELECT 1 FROM public.storage_ref_candidates(t.photo_url, 'photos') c WHERE c.bucket_id = 'photos' AND c.name = ANY (v_omatch));
    GET DIAGNOSTICS v_g = ROW_COUNT;
    UPDATE public.sa_soundoffs t SET photo_lost_at = now(), photo_lost_reason = 'retention'
     WHERE t.photo_lost_at IS NULL AND t.photo_url IS NOT NULL
       AND (t.photo_url ~ '[\x01-\x20%?#\\]' OR split_part(t.photo_url, '/', -1) IN (SELECT unnest(v_segs)))
       AND EXISTS (SELECT 1 FROM public.storage_ref_candidates(t.photo_url, 'photos') c WHERE c.bucket_id = 'photos' AND c.name = ANY (v_omatch));
    GET DIAGNOSTICS v_s = ROW_COUNT;
    UPDATE public.deployment_soundoffs t SET photo_lost_at = now(), photo_lost_reason = 'retention'
     WHERE t.photo_lost_at IS NULL AND t.photo_url IS NOT NULL
       AND (t.photo_url ~ '[\x01-\x20%?#\\]' OR split_part(t.photo_url, '/', -1) IN (SELECT unnest(v_segs)))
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

-- ---- 4. claims taken before this file ---------------------------------------------------------------------------------------------
-- The recovery sweep removes a claimed object with no second look, so no claim may be open on an object the new readers see as referenced.
-- Tables first, then every slot (1024 is what one claim may hold), the order a writer takes them. The table locks wait out each writer that read with
-- the old reader and hold off new ones until commit; NOWAIT with a retry, so no save queues behind this file and no wait cycle forms. The slots do
-- the same for claims. An orphan claim must name nothing referenced; a retention claim (its own sound-off names it) must still be due.
DO $claims_media_link_cleanup$
DECLARE
  v_held integer;
  v_tables text;
BEGIN
  SELECT string_agg(format('public.%I', t.tbl), ', ' ORDER BY t.tbl) INTO v_tables
    FROM (SELECT DISTINCT a.tbl FROM public.storage_reference_arms() a) t;
  FOR attempt IN 1..50 LOOP
    BEGIN
      EXECUTE 'LOCK TABLE ' || v_tables || ' IN SHARE ROW EXCLUSIVE MODE NOWAIT';
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- leaving the sub-block gives back the locks it did take
      IF attempt = 50 THEN
        RAISE EXCEPTION '% media_link_cleanup problem(s): the tables are busy, nothing changed, run it again', 1;
      END IF;
    END;
    PERFORM pg_sleep(0.1);
  END LOOP;
  FOR s IN 0..1023 LOOP
    PERFORM pg_advisory_xact_lock(public.storage_ref_lock_ns(), s);
  END LOOP;
  SELECT count(*) INTO v_held
    FROM (SELECT r.bucket_id, r.purpose, array_agg(r.name) AS names
            FROM public.storage_retirements r
           WHERE r.state = 'claimed' AND EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id = r.bucket_id AND o.name = r.name)
           GROUP BY r.bucket_id, r.purpose) c
   CROSS JOIN LATERAL (
     SELECT x AS name FROM public.storage_refs_among(c.bucket_id, c.names) AS x WHERE c.purpose = 'orphan'
     UNION ALL
     SELECT n FROM unnest(c.names) AS n
      WHERE c.purpose = 'retention'
        AND n NOT IN (SELECT e.name FROM public.selfie_retention_eligible(c.names, public.selfie_retention_cutoff(now(), 3)) e)
   ) AS held;
  IF v_held > 0 THEN
    RAISE EXCEPTION '% media_link_cleanup problem(s): claimed objects may no longer be removed', v_held;
  END IF;
END
$claims_media_link_cleanup$;

-- ---- 5. the clean-up switch (seeded ON) -------------------------------------------------------------------------------------------
-- enabled is deliberately NOT updated on conflict.
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'storage.orphan_cleanup', 'Remove stored photos and videos that no report uses',
   'Nightly job that removes stored photo and video files no report uses any more. When this is off it removes nothing and only reports what it would remove. Sends no notifications.',
   'Data & Storage', 'low', false, true, ARRAY['in_app']::text[], false, '[{"t":"owner"}]'::jsonb, false, '2026-12-28')
ON CONFLICT (source, key) DO NOTHING;

-- ---- 6. postcondition -------------------------------------------------------------------------------------------------------------
DO $verify_media_link_cleanup$
DECLARE
  v_cand oid := 'public.storage_ref_candidates(text,text)'::regprocedure;
  v_orphan oid := 'public.get_orphan_storage_paths(integer)'::regprocedure;
  v_fn oid;
  f record;
  problems text[] := ARRAY[]::text[];
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN
        ('storage_ref_candidates', 'get_orphan_storage_paths', 'storage_refs_among', 'selfie_retention_eligible', 'selfie_retention_mark',
         'get_orphan_video_paths')) <> 6 THEN
    problems := problems || 'a rewritten function has more than one overload'::text;
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_cand) <> '4e193cb5dd1ecddefa85d1a9f64429c6' THEN
    problems := problems || 'storage_ref_candidates prosrc md5 is not the one this file writes'::text;
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_orphan) <> '4ee75506fb1ff635357588546da18fb3' THEN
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
  FOR f IN SELECT * FROM (VALUES
    ('public.storage_refs_among(text,text[])'::regprocedure, 's', 'e5a1c57784a6ad2b6b496f267c0fae55'),
    ('public.selfie_retention_eligible(text[],timestamptz)'::regprocedure, 's', '73ed7418b1937e6f633666dc0432b1e0'),
    ('public.selfie_retention_mark(uuid)'::regprocedure, 'v', '71a431bf071afe49cd8510ab97514178')
  , ('public.get_orphan_video_paths(integer)'::regprocedure, 's', '5c072266cbda3fd26079ea9f48f721a1')
  ) AS t(o, vol, want_md5) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = f.o AND p.prosecdef AND p.provolatile::text = f.vol AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
      problems := problems || (f.o::text || ' does not have its volatility, SECURITY DEFINER and search_path=public, pg_temp')::text;
    END IF;
    IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = f.o) <> f.want_md5 THEN
      problems := problems || (f.o::text || ' prosrc md5 is not the one this file writes')::text;
    END IF;
  END LOOP;
  FOREACH v_fn IN ARRAY ARRAY[v_cand, v_orphan, 'public.storage_refs_among(text,text[])'::regprocedure,
      'public.selfie_retention_eligible(text[],timestamptz)'::regprocedure, 'public.selfie_retention_mark(uuid)'::regprocedure,
      'public.get_orphan_video_paths(integer)'::regprocedure] LOOP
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
  IF NOT EXISTS (SELECT 1 FROM public.storage_ref_candidates('/media/photos/a/b.jpg?v=1', 'photos') c WHERE c.bucket_id = 'photos' AND c.name = 'a/b.jpg') THEN
    problems := problems || 'storage_ref_candidates does not read a link with a query'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.notification_registry WHERE source = 'admin' AND key = 'storage.orphan_cleanup') THEN
    problems := problems || 'the storage.orphan_cleanup switch row is missing'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION '% media_link_cleanup problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$verify_media_link_cleanup$;
