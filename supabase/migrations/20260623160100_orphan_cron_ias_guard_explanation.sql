-- e2e replay: relax SQL-function body validation (later-migration table refs).
SET check_function_bodies = off;
-- The Discipline Cases drawer now uploads the guard's written explanation to
-- ias_records.guard_explanation_url (photos bucket, folder discipline/ias_guard_explanation).
-- That column was added AFTER the orphan cron was last written, so the daily
-- cleanup (get_orphan_storage_paths) would treat a saved/in-flight explanation
-- photo as an orphan and delete it after 24h. Add it to the referenced CTE.
CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths(limit_n int DEFAULT 5000)
RETURNS TABLE(name text, size_bytes bigint, created_at timestamptz, folder text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH referenced AS (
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
    -- IAS guard-explanation upload (Discipline Cases drawer) ↓↓↓
    UNION SELECT regexp_replace(guard_explanation_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.ias_records WHERE guard_explanation_url IS NOT NULL
    -- IAS guard-explanation upload ↑↑↑
    UNION SELECT regexp_replace(proof_ticket_url,     '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_requests WHERE proof_ticket_url   IS NOT NULL
    UNION SELECT regexp_replace(request_letter_url,   '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.guard_requests WHERE request_letter_url IS NOT NULL
    UNION SELECT regexp_replace(u, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM (SELECT unnest(photo_urls) AS u FROM public.guard_uirs WHERE photo_urls IS NOT NULL) t WHERE u IS NOT NULL
    UNION SELECT regexp_replace(u, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM (SELECT unnest(photo_urls) AS u FROM public.sa_critical_incidents WHERE photo_urls IS NOT NULL) t WHERE u IS NOT NULL
    UNION SELECT regexp_replace(u, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM (SELECT unnest(video_urls) AS u FROM public.sa_critical_incidents WHERE video_urls IS NOT NULL) t WHERE u IS NOT NULL
    UNION SELECT regexp_replace(cctv_form_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.sa_critical_incidents WHERE cctv_form_url IS NOT NULL
    UNION SELECT regexp_replace(u, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM (SELECT unnest(photo_urls) AS u FROM public.augmentation_reports WHERE photo_urls IS NOT NULL) t WHERE u IS NOT NULL
    UNION SELECT regexp_replace(u, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM (SELECT unnest(photo_urls) AS u FROM public.guard_mounting_reports WHERE photo_urls IS NOT NULL) t WHERE u IS NOT NULL
    UNION SELECT regexp_replace(u, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM (SELECT unnest(photo_urls) AS u FROM public.guard_movement_reports WHERE photo_urls IS NOT NULL) t WHERE u IS NOT NULL
    UNION SELECT regexp_replace(u, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM (SELECT unnest(photo_urls) AS u FROM public.idof_entries WHERE photo_urls IS NOT NULL) t WHERE u IS NOT NULL
    UNION SELECT regexp_replace(attachment_url, '^https?://[^/]+/storage/v1/object/(public/)?photos/', '') FROM public.idof_entries WHERE attachment_url IS NOT NULL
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
    AND o.created_at < now() - INTERVAL '24 hours'
  ORDER BY (o.metadata->>'size')::bigint DESC
  LIMIT GREATEST(1, COALESCE(limit_n, 5000));
$$;

REVOKE ALL ON FUNCTION public.get_orphan_storage_paths(int) FROM public, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.get_orphan_storage_paths(int) TO service_role;

COMMENT ON FUNCTION public.get_orphan_storage_paths(int) IS
  'Returns up to limit_n orphan storage paths from the photos bucket older than 24 h. Used by /api/cron/cleanup-orphan-storage. Updated: adds ias_records.guard_explanation_url (Discipline Cases drawer upload).';
