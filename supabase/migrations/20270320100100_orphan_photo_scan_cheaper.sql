-- The nightly clean-up of unused photos can find them again.
--
-- cleanup-orphan-storage was cancelled at each run since 2026-12-17, because get_orphan_storage_paths(integer) needed more than the
-- 8 seconds the API allows. No timeout is raised; the scan itself does less work (issue #553):
--   * the public URL prefix is taken off with plain text functions where the address is the ordinary one (a regular expression per link before);
--   * the lists of references are no longer de-duplicated or joined: the two NOT EXISTS tests do not need it (both spilled to temporary files);
--   * the other spellings (percent-encoded, app link, query or fragment) are built from the few paths that can have one;
--   * the function gets work_mem 32MB, for its own run only.
-- It returns exactly the rows the body of 20270314100000 returns. Measured on a local copy of production size: 1,250 ms before, 340 ms after.
-- The same 46 columns are read. It stays a pre-filter: storage_retire_claim decides again under its locks.
--
-- ONE transaction (SET LOCAL lock_timeout = '2s'). Section 0 raises, changing nothing, unless the function is the body of 20270314100000 or the
-- body this file writes (a re-run). Section 2 re-checks the effect and raises, rolling everything back, if anything is off.
-- Proof: scripts/sql-arms/20270320100100-orphan-photo-scan-cheaper.mjs.
SET LOCAL lock_timeout = '2s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
DO $guard_orphan_scan_cheaper$
DECLARE
  v_md5 text;
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'get_orphan_storage_paths' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    RAISE EXCEPTION 'guard_orphan_scan_cheaper: get_orphan_storage_paths is missing or overloaded (nothing changed)';
  END IF;
  SELECT md5(prosrc) INTO v_md5 FROM pg_proc WHERE proname = 'get_orphan_storage_paths' AND pronamespace = 'public'::regnamespace;
  IF v_md5 NOT IN ('4ee75506fb1ff635357588546da18fb3', 'ca23ddc0e9996a3da5687e38f1488f92') THEN
    RAISE EXCEPTION 'guard_orphan_scan_cheaper: get_orphan_storage_paths is not the body of its predecessor migration or of this file (md5 %): something else changed it, nothing was touched', v_md5;
  END IF;
END
$guard_orphan_scan_cheaper$;

-- ---- 1. get_orphan_storage_paths --------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths(limit_n integer DEFAULT 5000)
 RETURNS TABLE(name text, size_bytes bigint, created_at timestamp with time zone, folder text)
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET work_mem TO '32MB'
AS $function$
  WITH referenced_raw AS (
    SELECT photo_url AS ref FROM public.guard_soundoffs WHERE photo_url IS NOT NULL
    UNION ALL SELECT photo_url AS ref FROM public.sa_soundoffs WHERE photo_url IS NOT NULL
    UNION ALL SELECT photo_url AS ref FROM public.sa_inspections_sp WHERE photo_url IS NOT NULL
    UNION ALL SELECT photo_url AS ref FROM public.sa_inspections_planet_sports_sp WHERE photo_url IS NOT NULL
    UNION ALL SELECT photo_url AS ref FROM public.sa_inspections_planet_sports_det WHERE photo_url IS NOT NULL
    UNION ALL SELECT photo_url AS ref FROM public.sa_inspections_det WHERE photo_url IS NOT NULL
    UNION ALL SELECT photo_url AS ref FROM public.sa_other_activities WHERE photo_url IS NOT NULL
    UNION ALL SELECT photo_url AS ref FROM public.sa_accessibility_reports WHERE photo_url IS NOT NULL
    UNION ALL SELECT photo_url AS ref FROM public.guard_uirs WHERE photo_url IS NOT NULL
    UNION ALL SELECT photo_url AS ref FROM public.employees WHERE photo_url IS NOT NULL
    UNION ALL SELECT photo_url AS ref FROM public.detachments WHERE photo_url IS NOT NULL
    UNION ALL SELECT proof_url AS ref FROM public.detachment_shift_change_requests WHERE proof_url IS NOT NULL
    UNION ALL SELECT ml_birth_cert_url AS ref FROM public.guard_movement_reports WHERE ml_birth_cert_url IS NOT NULL
    UNION ALL SELECT pl_marriage_cert_url AS ref FROM public.guard_movement_reports WHERE pl_marriage_cert_url IS NOT NULL
    UNION ALL SELECT ui_explanation_url AS ref FROM public.guard_movement_reports WHERE ui_explanation_url IS NOT NULL
    UNION ALL SELECT ui_ias_url AS ref FROM public.guard_movement_reports WHERE ui_ias_url IS NOT NULL
    UNION ALL SELECT ui_others_url AS ref FROM public.guard_movement_reports WHERE ui_others_url IS NOT NULL
    UNION ALL SELECT vl_proof_ticket_url AS ref FROM public.guard_movement_reports WHERE vl_proof_ticket_url IS NOT NULL
    UNION ALL SELECT awol_attachment_url AS ref FROM public.guard_movement_reports WHERE awol_attachment_url IS NOT NULL
    UNION ALL SELECT el_attachment_url AS ref FROM public.guard_movement_reports WHERE el_attachment_url IS NOT NULL
    UNION ALL SELECT sl_attachment_url AS ref FROM public.guard_movement_reports WHERE sl_attachment_url IS NOT NULL
    UNION ALL SELECT tl_attachment_url AS ref FROM public.guard_movement_reports WHERE tl_attachment_url IS NOT NULL
    UNION ALL SELECT rbtd_attachment_url AS ref FROM public.guard_movement_reports WHERE rbtd_attachment_url IS NOT NULL
    UNION ALL SELECT scr_texted_attachment_url AS ref FROM public.guard_movement_reports WHERE scr_texted_attachment_url IS NOT NULL
    UNION ALL SELECT scr_called_attachment_url AS ref FROM public.guard_movement_reports WHERE scr_called_attachment_url IS NOT NULL
    UNION ALL SELECT scr_proof_attachment_url AS ref FROM public.guard_movement_reports WHERE scr_proof_attachment_url IS NOT NULL
    UNION ALL SELECT rbtd_texted_attachment_url AS ref FROM public.guard_movement_reports WHERE rbtd_texted_attachment_url IS NOT NULL
    UNION ALL SELECT rbtd_called_attachment_url AS ref FROM public.guard_movement_reports WHERE rbtd_called_attachment_url IS NOT NULL
    UNION ALL SELECT rbtd_proof_attachment_url AS ref FROM public.guard_movement_reports WHERE rbtd_proof_attachment_url IS NOT NULL
    UNION ALL SELECT rbtd_guard_explanation_url AS ref FROM public.guard_movement_reports WHERE rbtd_guard_explanation_url IS NOT NULL
    UNION ALL SELECT rbtd_atd_attachment_url AS ref FROM public.guard_movement_reports WHERE rbtd_atd_attachment_url IS NOT NULL
    UNION ALL SELECT attachment_url AS ref FROM public.leave_3rd_day_status WHERE attachment_url IS NOT NULL
    UNION ALL SELECT guard_explanation_url AS ref FROM public.ias_records WHERE guard_explanation_url IS NOT NULL
    UNION ALL SELECT proof_ticket_url AS ref FROM public.guard_requests WHERE proof_ticket_url IS NOT NULL
    UNION ALL SELECT request_letter_url AS ref FROM public.guard_requests WHERE request_letter_url IS NOT NULL
    UNION ALL SELECT unnest(photo_urls) AS ref FROM public.guard_uirs
    UNION ALL SELECT unnest(photo_urls) AS ref FROM public.sa_critical_incidents
    UNION ALL SELECT unnest(video_urls) AS ref FROM public.sa_critical_incidents
    UNION ALL SELECT cctv_form_url AS ref FROM public.sa_critical_incidents WHERE cctv_form_url IS NOT NULL
    UNION ALL SELECT unnest(photo_urls) AS ref FROM public.augmentation_reports
    UNION ALL SELECT unnest(photo_urls) AS ref FROM public.guard_movement_reports
    UNION ALL SELECT unnest(photo_urls) AS ref FROM public.idof_entries
    UNION ALL SELECT attachment_url AS ref FROM public.idof_entries WHERE attachment_url IS NOT NULL
    UNION ALL SELECT photo_url AS ref FROM public.deployment_soundoffs WHERE photo_url IS NOT NULL
    UNION ALL SELECT photo_url AS ref FROM public.inspection_answers WHERE photo_url IS NOT NULL
    UNION ALL SELECT unnest(photo_urls) AS ref FROM public.dar_entries
  ),
  -- The public URL prefix is stripped once, here. The first branch puts the address back together from its host and the text after the prefix and
  -- compares: only an exact match takes it. Anything else (http, no public/, the prefix twice) goes to the regular expression.
  paths AS MATERIALIZED (
    SELECT CASE
             WHEN split_part(ref, '/', 3) <> ''
              AND ref = 'https://' || split_part(ref, '/', 3) || '/storage/v1/object/public/photos/' || split_part(ref, '/storage/v1/object/public/photos/', 2)
             THEN split_part(ref, '/storage/v1/object/public/photos/', 2)
             ELSE regexp_replace(ref, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '')
           END AS path
      FROM referenced_raw
     WHERE ref IS NOT NULL
  ),
  -- Only a path holding one of these has another spelling. `bare` is the path without the app link prefix /media/photos/ (relative or behind any host).
  odd AS MATERIALIZED (
    SELECT path, regexp_replace(path, '^(https?://[^/]+)?/media/photos/', '') AS bare FROM paths WHERE strpos(path, '/media/photos/') > 0
        OR strpos(path, '%') > 0 OR strpos(path, '?') > 0 OR strpos(path, '#') > 0
  ),
  -- A query or fragment is not part of the object name: the path cut before the first mark.
  cut AS (
    SELECT split_part(split_part(bare, '?', 1), '#', 1) AS cut_path FROM odd WHERE strpos(path, '?') > 0 OR strpos(path, '#') > 0
  ),
  -- The raw path is kept (a URL stored unencoded still matches its object) AND its percent-decoded form is added: getPublicUrl() writes
  -- encodeURI(key), storage.objects.name is the raw key. Repeats are harmless: the two tests below only ask whether a name is in the list.
  referenced AS (
    SELECT path FROM paths
    UNION ALL SELECT public.url_percent_decode(path) FROM odd WHERE strpos(path, '%') > 0
    UNION ALL SELECT bare FROM odd
    UNION ALL SELECT public.url_percent_decode(bare) FROM odd WHERE strpos(bare, '%') > 0
    UNION ALL SELECT cut_path FROM cut
    UNION ALL SELECT public.url_percent_decode(cut_path) FROM cut WHERE strpos(cut_path, '%') > 0
  )
  SELECT
    o.name,
    (o.metadata->>'size')::bigint AS size_bytes,
    o.created_at,
    SPLIT_PART(o.name, '/', 1) AS folder
  FROM storage.objects o
  WHERE o.bucket_id = 'photos'
    AND o.metadata->>'size' IS NOT NULL
    AND o.created_at < now() - INTERVAL '8 days'
    AND NOT EXISTS (SELECT 1 FROM referenced r WHERE r.path = o.name)
    -- a thumbnail `<k>.thumb.jpg` is referenced iff its original `<k>` is (storage_refs_among carries the same rule).
    AND NOT EXISTS (SELECT 1 FROM referenced r WHERE r.path = CASE WHEN o.name LIKE '%.thumb.jpg' THEN left(o.name, -10) END)
  ORDER BY (o.metadata->>'size')::bigint DESC
  LIMIT GREATEST(1, COALESCE(limit_n, 5000));
$function$;

REVOKE EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) TO service_role;

-- ---- 2. postcondition -------------------------------------------------------------------------------------------------------------
DO $verify_orphan_scan_cheaper$
DECLARE
  v_fn oid := 'public.get_orphan_storage_paths(integer)'::regprocedure;
  problems text[] := ARRAY[]::text[];
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'get_orphan_storage_paths' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    problems := problems || 'get_orphan_storage_paths has more than one overload'::text;
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_fn) <> 'ca23ddc0e9996a3da5687e38f1488f92' THEN
    problems := problems || 'get_orphan_storage_paths prosrc md5 is not the one this file writes'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = v_fn AND l.lanname = 'sql'
                    AND p.prosecdef AND p.provolatile = 'v' AND NOT p.proisstrict AND p.proparallel = 'u') THEN
    problems := problems || 'get_orphan_storage_paths is not a VOLATILE SECURITY DEFINER sql function'::text;
  END IF;
  IF (SELECT proconfig FROM pg_proc WHERE oid = v_fn) IS DISTINCT FROM ARRAY['search_path=public, pg_temp', 'work_mem=32MB'] THEN
    problems := problems || 'get_orphan_storage_paths does not have exactly search_path=public, pg_temp and work_mem=32MB'::text;
  END IF;
  IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE') OR has_function_privilege('anon', v_fn, 'EXECUTE') OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                 WHERE p.oid = v_fn AND x.privilege_type = 'EXECUTE' AND x.grantee NOT IN (p.proowner, 'service_role'::regrole)) THEN
    problems := problems || 'get_orphan_storage_paths is not EXECUTE-able by service_role only'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION '% orphan_scan_cheaper problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$verify_orphan_scan_cheaper$;
