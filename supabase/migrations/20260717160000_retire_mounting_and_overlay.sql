-- Retire Guard Mounting + manual DS/NS augmentation overlay.
-- Both tables verified empty of real data before this migration:
--   guard_mounting_reports        = 0 rows
--   detachment_augmentation_counts = 2 rows, all counts (ds/ns/reduction) = 0
-- Three live SECURITY DEFINER functions reference guard_mounting_reports; they are
-- rewritten below (CREATE OR REPLACE) with ONLY the guard_mounting_reports arm removed
-- before the table is dropped. The augmentation_reports arm survives in every function
-- (that table stays — it is reshaped in PR5b). Bodies reproduced verbatim from the live
-- DB (pg_get_functiondef) minus that one arm each.

-- 1a. get_orphan_storage_paths: drop the guard_mounting_reports UNION arm, keep all others.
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

-- 1b. merge_detachment: remove the one UPDATE guard_mounting_reports line (keep augmentation_reports).
CREATE OR REPLACE FUNCTION public.merge_detachment(src uuid, dst uuid)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  IF src = dst THEN RAISE EXCEPTION 'src and dst are equal'; END IF;

  UPDATE augmentation_reports    SET detachment_id = dst WHERE detachment_id = src;
  -- branch_guard_slots has UNIQUE(detachment_id, slot_number): drop conflicts first
  DELETE FROM branch_guard_slots WHERE detachment_id = src
    AND slot_number IN (SELECT slot_number FROM branch_guard_slots WHERE detachment_id = dst);
  UPDATE branch_guard_slots      SET detachment_id = dst WHERE detachment_id = src;
  -- detachment_supervisors has UNIQUE(detachment_id, employee_id): drop conflicts first
  DELETE FROM detachment_supervisors WHERE detachment_id = src
    AND employee_id IN (SELECT employee_id FROM detachment_supervisors WHERE detachment_id = dst);
  UPDATE detachment_supervisors  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE dtr_entries             SET detachment_id = dst WHERE detachment_id = src;
  UPDATE duty_extensions         SET detachment_id = dst WHERE detachment_id = src;
  UPDATE employees               SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_movement_reports  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_slot_history      SET detachment_id = dst WHERE detachment_id = src;
  UPDATE guard_soundoffs         SET detachment_id = dst WHERE detachment_id = src;
  UPDATE idof_entries            SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_inspections_det      SET detachment_id = dst WHERE detachment_id = src;
  UPDATE sa_other_activities     SET detachment_id = dst WHERE detachment_id = src;
  UPDATE stores                  SET detachment_id = dst WHERE detachment_id = src;
  UPDATE temp_out_guards         SET detachment_id = dst WHERE detachment_id = src;
  UPDATE undertime_reports       SET detachment_id = dst WHERE detachment_id = src;
  UPDATE unmanned_post_reviews   SET detachment_id = dst WHERE detachment_id = src;

  DELETE FROM detachments WHERE id = src;
END $function$;

-- 1c. rewrite_storage_array_refs: remove the UPDATE guard_mounting_reports block (keep augmentation_reports).
CREATE OR REPLACE FUNCTION public.rewrite_storage_array_refs(old_path text, new_path text, old_full text, new_full text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  UPDATE public.guard_uirs
     SET photo_urls = array_replace(array_replace(photo_urls, old_path, new_path), old_full, new_full)
   WHERE photo_urls && ARRAY[old_path, old_full];

  UPDATE public.sa_critical_incidents
     SET photo_urls = array_replace(array_replace(photo_urls, old_path, new_path), old_full, new_full)
   WHERE photo_urls && ARRAY[old_path, old_full];

  UPDATE public.sa_critical_incidents
     SET video_urls = array_replace(array_replace(video_urls, old_path, new_path), old_full, new_full)
   WHERE video_urls && ARRAY[old_path, old_full];

  UPDATE public.augmentation_reports
     SET photo_urls = array_replace(array_replace(photo_urls, old_path, new_path), old_full, new_full)
   WHERE photo_urls && ARRAY[old_path, old_full];

  UPDATE public.guard_movement_reports
     SET photo_urls = array_replace(array_replace(photo_urls, old_path, new_path), old_full, new_full)
   WHERE photo_urls && ARRAY[old_path, old_full];

  UPDATE public.idof_entries
     SET photo_urls = array_replace(array_replace(photo_urls, old_path, new_path), old_full, new_full)
   WHERE photo_urls && ARRAY[old_path, old_full];
END;
$function$;

-- 2. Drop the retired tables (RLS policies + indexes + FKs cascade).
DROP TABLE IF EXISTS public.guard_mounting_reports CASCADE;
DROP TABLE IF EXISTS public.detachment_augmentation_counts CASCADE;
