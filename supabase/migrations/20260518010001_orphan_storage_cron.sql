-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- Daily orphan-storage cleanup, server side.
--
-- Architecture: the actual deletion happens in app/api/cron/cleanup-orphan-storage,
-- triggered by Vercel cron once daily. This migration only sets up:
--   1. The audit log table (storage_cleanup_log)
--   2. A read-only RPC (get_orphan_storage_paths) the route calls
--
-- Why not pg_cron with direct DELETE? storage.protect_delete trigger blocks
-- direct DELETE on storage.objects; the Storage API must be used. Vercel
-- cron is the simplest place to host that call from this project.

CREATE TABLE IF NOT EXISTS public.storage_cleanup_log (
  id            bigserial PRIMARY KEY,
  ran_at        timestamptz NOT NULL DEFAULT now(),
  folder        text,
  deleted_count int,
  deleted_bytes bigint
);
COMMENT ON TABLE public.storage_cleanup_log IS
  'Per-folder rows written by /api/cron/cleanup-orphan-storage on each daily run.';
CREATE INDEX IF NOT EXISTS storage_cleanup_log_ran_at_idx
  ON public.storage_cleanup_log (ran_at DESC);

ALTER TABLE public.storage_cleanup_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY "storage_cleanup_log: admin/supervisor read"
  ON public.storage_cleanup_log FOR SELECT
  TO authenticated
  USING (
    (SELECT profiles.roles FROM public.profiles WHERE profiles.id = auth.uid())
      && ARRAY['admin','supervisor']::text[]
  );


-- Read-only: returns up to limit_n orphan storage paths.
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
  'Returns up to limit_n orphan storage paths from the photos bucket older than 24 h. Used by /api/cron/cleanup-orphan-storage.';
