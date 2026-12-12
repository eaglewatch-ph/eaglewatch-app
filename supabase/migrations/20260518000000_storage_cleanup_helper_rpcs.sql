-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- Helper RPC #1: list oversized photos in the `photos` bucket
-- Used by scripts/recompress-storage.ts
CREATE OR REPLACE FUNCTION public.list_oversized_photos(threshold_bytes bigint)
RETURNS TABLE(name text, size bigint, mimetype text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    o.name,
    (o.metadata->>'size')::bigint AS size,
    o.metadata->>'mimetype'       AS mimetype
  FROM storage.objects o
  WHERE o.bucket_id = 'photos'
    AND o.metadata->>'size' IS NOT NULL
    AND (
      (o.metadata->>'mimetype' = 'image/jpeg' AND (o.metadata->>'size')::bigint > threshold_bytes)
      OR o.metadata->>'mimetype' = 'image/heic'
    )
  ORDER BY (o.metadata->>'size')::bigint DESC;
$$;
REVOKE ALL ON FUNCTION public.list_oversized_photos(bigint) FROM public, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.list_oversized_photos(bigint) TO service_role;

COMMENT ON FUNCTION public.list_oversized_photos(bigint) IS
  'Returns photo bucket objects exceeding the JPEG size threshold, plus all HEIC. Service-role only.';


-- Helper RPC #2: rewrite array-of-text storage references for HEIC -> JPG renames.
-- Idempotent: array_replace is a no-op if the old value is absent.
CREATE OR REPLACE FUNCTION public.rewrite_storage_array_refs(
  old_path text, new_path text, old_full text, new_full text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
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

  UPDATE public.guard_mounting_reports
     SET photo_urls = array_replace(array_replace(photo_urls, old_path, new_path), old_full, new_full)
   WHERE photo_urls && ARRAY[old_path, old_full];

  UPDATE public.guard_movement_reports
     SET photo_urls = array_replace(array_replace(photo_urls, old_path, new_path), old_full, new_full)
   WHERE photo_urls && ARRAY[old_path, old_full];

  UPDATE public.idof_entries
     SET photo_urls = array_replace(array_replace(photo_urls, old_path, new_path), old_full, new_full)
   WHERE photo_urls && ARRAY[old_path, old_full];
END;
$$;
REVOKE ALL ON FUNCTION public.rewrite_storage_array_refs(text,text,text,text) FROM public, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.rewrite_storage_array_refs(text,text,text,text) TO service_role;

COMMENT ON FUNCTION public.rewrite_storage_array_refs(text,text,text,text) IS
  'Replaces old_path / old_full with new_path / new_full inside every text[] column that references storage. Used during HEIC -> JPG recompression. Service-role only.';
