-- supabase/migrations/20261019121500_photo_paths_decode_before_compare.sql
--
-- Issue #1503: photo URLs are stored percent-encoded (supabase-js getPublicUrl() writes encodeURI(key)) but
-- storage.objects.name is the raw key, and two places compared the two without decoding:
--   1. 20261009113000_soundoff_photo_lost_at.sql — the backfill marked a sound-off "photo lost" when its URL suffix
--      (`…123.my%20photo`) matched no object (`…123.my photo`).
--   2. get_orphan_storage_paths() — the nightly cleanup DELETES every photos object it does not see referenced, so a
--      referenced object whose key holds a space / non-ASCII / '%' read as an orphan.
-- Production had no such object or URL on 2026-10-14 (0 URLs with '%', 0 object names with a space or non-ASCII; the 9
-- photo_lost_at rows are all genuine) and lib/storage/safe-extension.ts stops new ones, so this is corrective and
-- defensive: nothing changes today.
--
-- 1. public.url_percent_decode(text): UTF-8 percent-decode of a URL path. IMMUTABLE, STRICT, search_path pinned, NOT
--    SECURITY DEFINER, closed to PUBLIC/anon/authenticated. Never raises: a run of %XX that is not valid UTF-8 (or %00) and
--    a stray '%' are kept verbatim. '+' is NOT turned into a space (this is a path, not a query string).
-- 2. get_orphan_storage_paths: body restated from 20261009103000 (8-day grace) with exactly two edits — the 46-arm CTE is
--    renamed `referenced_raw` and a new `referenced` CTE is the raw paths UNION their decoded form (only rows containing
--    '%' are decoded). The arms are untouched, so scripts/check-orphan-photo-refs.mjs still reads all 46 columns, and the
--    raw path stays referenced, so the function can only delete LESS than before. Same signature, return type, SECURITY
--    DEFINER, search_path, grants. scripts/__tests__/orphan-photo-ref-decode.test.ts proves the "byte-identical apart from
--    the decode" claim against the previous migration text.
-- 3. Corrective UPDATE: clear photo_lost_at where the DECODED path exists in the photos bucket (guard_soundoffs and
--    deployment_soundoffs, the only tables with the column). Rows whose URL has no '%' are not touched: for them the
--    original comparison was already right. Updating only this column fires no sound-off trigger (see 20261009113000).
--
-- Replay-safe: CREATE OR REPLACE, and on a from-zero replay storage.objects is empty so the UPDATEs match no row.

CREATE OR REPLACE FUNCTION public.url_percent_decode(p_text text)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE STRICT PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_out text := '';
  v_m text[];
BEGIN
  IF position('%' IN p_text) = 0 THEN
    RETURN p_text;
  END IF;
  -- Alternation order matters: a run of %XX is tried first (so a multi-byte character decodes as one unit), then plain
  -- text, then a lone '%' that is not followed by two hex digits.
  FOR v_m IN SELECT regexp_matches(p_text, '((?:%[0-9A-Fa-f]{2})+)|([^%]+|%)', 'g') LOOP
    IF v_m[1] IS NOT NULL THEN
      BEGIN
        v_out := v_out || convert_from(decode(replace(v_m[1], '%', ''), 'hex'), 'UTF8');
      EXCEPTION WHEN OTHERS THEN
        v_out := v_out || v_m[1];   -- not valid UTF-8 (or %00): keep it as written
      END;
    ELSE
      v_out := v_out || v_m[2];
    END IF;
  END LOOP;
  RETURN v_out;
END;
$function$;

REVOKE ALL ON FUNCTION public.url_percent_decode(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.url_percent_decode(text) TO service_role;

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
  )
  SELECT
    o.name,
    (o.metadata->>'size')::bigint AS size_bytes,
    o.created_at,
    SPLIT_PART(o.name, '/', 1) AS folder
  FROM storage.objects o
  LEFT JOIN referenced r ON r.path = o.name
  WHERE o.bucket_id = 'photos'
    AND o.metadata->>'size' IS NOT NULL
    AND r.path IS NULL
    AND o.created_at < now() - INTERVAL '8 days'
  ORDER BY (o.metadata->>'size')::bigint DESC
  LIMIT GREATEST(1, COALESCE(limit_n, 5000));
$function$;

-- Restate the grants (matches live proacl: postgres + service_role only).
REVOKE EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) TO service_role;

-- Corrective: a sound-off whose photo_url is percent-encoded and whose DECODED path is in the bucket was marked lost by
-- mistake (raw-vs-encoded comparison in 20261009113000). Clear it. Rows with no '%' are left alone.
UPDATE public.guard_soundoffs g
   SET photo_lost_at = NULL
 WHERE g.photo_lost_at IS NOT NULL
   AND position('%' IN g.photo_url) > 0
   AND EXISTS (
     SELECT 1 FROM storage.objects o
      WHERE o.bucket_id = 'photos'
        AND o.name = public.url_percent_decode(regexp_replace(g.photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', ''))
   );

UPDATE public.deployment_soundoffs d
   SET photo_lost_at = NULL
 WHERE d.photo_lost_at IS NOT NULL
   AND position('%' IN d.photo_url) > 0
   AND EXISTS (
     SELECT 1 FROM storage.objects o
      WHERE o.bucket_id = 'photos'
        AND o.name = public.url_percent_decode(regexp_replace(d.photo_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', ''))
   );
