-- supabase/migrations/20261019122000_photo_thumbnails.sql
--
-- PR #1533, part B: PHOTO THUMBNAILS. docs/superpowers/plans/2026-10-19-storage-retirement-a-b-c.md (rev 3.1; rev 2's B text stands).
-- The phone makes a small JPEG copy (~320 px longest side, ~20-30 KB) at upload and uploads it next to the original as
-- `<k>.thumb.jpg`, <k> being the FULL object name (photos/a/b.jpg -> photos/a/b.jpg.thumb.jpg; the naming R fixed). Lists and grids then
-- load the thumbnail instead of a ~500 KB original. An owner-run script (scripts/storage-cleanup/backfill-photo-thumbs.mjs) makes the
-- thumbnails of the photos that already exist. No Supabase image transformation (paid) is used.
--
-- 1. Policy split. Until now ONE policy admitted every photos insert (photos_authenticated_insert: active user + bucket). A thumbnail
--    is trusted by the display and by the orphan rule ("referenced iff its original is"), so it must not be plantable on someone
--    else's photo or under a name nothing owns:
--      photos_authenticated_insert   same as before + name NOT LIKE '%.thumb.jpg'   (the base policy no longer admits a thumbnail name, so a
--                                    permissive OR between the two policies cannot let a foreign thumbnail through)
--      photos_thumb_insert           active user, bucket photos, name ends '.thumb.jpg', NOT under guard-movements/ (those leave the public
--                                    bucket in part A), and the ORIGINAL (name minus the 10-character suffix) EXISTS in photos with
--                                    COALESCE(owner_id, owner::text) = auth.uid()::text, i.e. only the uploader of a photo adds its thumbnail
--    PROD HAS A DIFFERENT NAME: the photos bucket policies there were hand-created (docs/rls/policies.prod-only.json): the insert policy is
--    "photos: authenticated upload" (same check as photos_authenticated_insert had) and photos_authenticated_insert does not exist. Replacing only
--    photos_authenticated_insert would leave the old policy admitting every name, thumbnails included, so this migration DROPs
--    "photos: authenticated upload" too (a no-op on a replay, which never had it) and creates photos_authenticated_insert there.
--    PROD's authenticated SELECT is also narrower than the replay's (the hand-made "photos: owner or higher read": own uid folder or
--    admin/supervisor/sa), so a plain EXISTS on storage.objects inside the policy would not see a guard's own original. Ownership of the
--    original is therefore answered by photo_thumb_original_owned_by_caller(), a SECURITY DEFINER lookup that can only ever say "yes" for an
--    object the caller owns (it compares with auth.uid() inside), whatever the caller's SELECT policies show.
--    The same lookup also refuses a thumbnail for an original that has a storage_retirements row (R12-B1; see the function body); the late-thumbnail
--    race of the service-role backfill is closed by the script's own re-check and by selfie_retention_candidates (20261019122200).
--    No UPDATE/DELETE policy for authenticated (upload is x-upsert:false; a thumbnail is replaced only by the service role).
--    Trust rule (used by the backfill's preflight): a thumbnail is trusted iff its original exists AND (the thumbnail's owner is NULL, i.e.
--    service role, OR equals the original's owner). Originals with a NULL owner (the ~14.2k pre-2026-06-15 migration copies + 6 service-role
--    uploads) get thumbnails only from the backfill. Prod has 0 *.thumb.jpg objects today (read-only count 2026-10-19).
--    Admin-tier rule: no role is referenced, only is_active_user() like the policy it splits.
--
-- 2. Paged listing for owner-run scripts (the Storage list API is unpaged per folder: recompress.mjs lists 1000 per folder):
--      storage_objects_page(p_bucket, p_after, p_limit, p_prefix)   keyset on name (C collation), (name, size, created_at, owner_id, mimetype)
--      storage_objects_count(p_bucket, p_prefix)                    the number a script must reconcile "listed + skipped" against
--    SECURITY DEFINER, pinned search_path, service_role only (REVOKE PUBLIC/anon/authenticated). p_limit is clamped to 1..1000 (PostgREST caps
--    a response at 1000 rows anyway). p_prefix is a plain starts-with (no LIKE wildcards).
--
-- 3. get_orphan_storage_paths: the thumbnail rule. The plan's "Orphan rule": `<k>.thumb.jpg` is referenced iff `<k>` is. storage_refs_among
--    (R) already says so, the read-only pre-filter did not: it listed every thumbnail as an orphan (the claim then refused the ones whose
--    original is referenced, but the 5,000-row limit was spent on them). Restated from 20261019121500 with exactly one change: a second
--    LEFT JOIN `rt` on left(name, -10) for names ending '.thumb.jpg', and `AND rt.path IS NULL`. Same signature, return type, SECURITY
--    DEFINER, search_path and grants. scripts/__tests__/orphan-photo-decode-body.test.ts keeps proving 121500 against its predecessor;
--    scripts/__tests__/orphan-photo-thumb-rule-body.test.ts proves this restatement against 121500.
--
-- Replay-safe: DROP POLICY IF EXISTS + CREATE POLICY, CREATE OR REPLACE. storage.objects is empty on a from-zero replay.

-- ---- 1. policy split -------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.photo_thumb_original_owned_by_caller(p_thumb_name text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM storage.objects o
     WHERE o.bucket_id = 'photos'
       AND o.name = left(p_thumb_name, -10)
       AND COALESCE(o.owner_id, o.owner::text) = (SELECT auth.uid())::text
       -- R12-B1: no thumbnail for an original that retention (or any retirement) has claimed. Between the claim and the delete the original
       -- still exists, so without this an uploader could add a thumbnail the claim never saw (a public strand that outlives the photo). A
       -- 'removed' / 'marked' row with the original re-created AFTER removed_at is a new object and is not blocked (R's re-claim rule).
       AND NOT EXISTS (
         SELECT 1 FROM public.storage_retirements sr
          WHERE sr.bucket_id = 'photos' AND sr.name = o.name
            AND (sr.state = 'claimed' OR o.created_at <= coalesce(sr.removed_at, sr.claimed_at))
       )
  );
$function$;

REVOKE ALL ON FUNCTION public.photo_thumb_original_owned_by_caller(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.photo_thumb_original_owned_by_caller(text) TO authenticated, service_role;

-- prod's hand-made insert policy (a no-op on a replay)
DROP POLICY IF EXISTS "photos: authenticated upload" ON storage.objects;
DROP POLICY IF EXISTS photos_authenticated_insert ON storage.objects;
CREATE POLICY photos_authenticated_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT public.is_active_user())
    AND bucket_id = 'photos'
    AND name NOT LIKE '%.thumb.jpg'
  );

DROP POLICY IF EXISTS photos_thumb_insert ON storage.objects;
CREATE POLICY photos_thumb_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT public.is_active_user())
    AND bucket_id = 'photos'
    AND name LIKE '%.thumb.jpg'
    AND name NOT LIKE 'guard-movements/%'
    AND name NOT LIKE '%.thumb.jpg.thumb.jpg'
    AND (SELECT public.photo_thumb_original_owned_by_caller(name))
  );

-- ---- 2. paged listing ------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.storage_objects_page(p_bucket text, p_after text DEFAULT NULL, p_limit integer DEFAULT 1000, p_prefix text DEFAULT NULL)
 RETURNS TABLE(name text, size bigint, created_at timestamp with time zone, owner_id text, mimetype text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT o.name,
         (o.metadata->>'size')::bigint,
         o.created_at,
         COALESCE(o.owner_id, o.owner::text),
         o.metadata->>'mimetype'
    FROM storage.objects o
   WHERE o.bucket_id = p_bucket
     AND (p_after IS NULL OR o.name COLLATE "C" > p_after COLLATE "C")
     AND (p_prefix IS NULL OR left(o.name, length(p_prefix)) = p_prefix)
   ORDER BY o.name COLLATE "C"
   LIMIT LEAST(1000, GREATEST(1, COALESCE(p_limit, 1000)));
$function$;

CREATE OR REPLACE FUNCTION public.storage_objects_count(p_bucket text, p_prefix text DEFAULT NULL)
 RETURNS bigint
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT count(*)
    FROM storage.objects o
   WHERE o.bucket_id = p_bucket
     AND (p_prefix IS NULL OR left(o.name, length(p_prefix)) = p_prefix);
$function$;

REVOKE ALL ON FUNCTION public.storage_objects_page(text, text, integer, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.storage_objects_count(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_objects_page(text, text, integer, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.storage_objects_count(text, text) TO service_role;

-- ---- 3. orphan pre-filter: the thumbnail rule -----------------------------------------------------------------------------------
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

-- Restate the grants (matches live proacl: postgres + service_role only).
REVOKE EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.get_orphan_storage_paths(integer) TO service_role;
