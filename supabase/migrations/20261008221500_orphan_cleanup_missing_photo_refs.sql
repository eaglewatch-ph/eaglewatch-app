-- get_orphan_storage_paths: add the three photo columns its reference list never had.
--
-- The nightly /api/cron/cleanup-orphan-storage job deletes every object in the
-- photos bucket that is older than 24 h and not referenced by any column in this
-- function. Three writers store photos the list did not know about, so their
-- photos were treated as orphans and permanently deleted:
--   deployment_soundoffs.photo_url  (arrival sound-off; lib/deployment-soundoff/record.ts)
--     -> on 2026-10-08, 3 of the 4 referenced arrival photos on prod were already gone
--   inspection_answers.photo_url    (post inspections; lib/post-inspections/filing.ts) - 0 rows yet
--   dar_entries.photo_urls[]        (DAR evidence; manhour/dar photo-actions.ts)        - 0 rows yet
-- Body reproduced verbatim from 20260717160000 (= live pg_get_functiondef, md5
-- c5f22f8f8aa0fa8b39d396299a8adc1e, 42 UNION arms) plus those three arms.
-- Grants are restated at the end to match live proacl (postgres + service_role only);
-- search_path is restated in the definition.

CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths(limit_n integer DEFAULT 5000)
 RETURNS TABLE(name text, size_bytes bigint, created_at timestamp with time zone, folder text)
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$;

-- Restate the grants (matches live proacl: postgres + service_role only).
REVOKE EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) TO service_role;
