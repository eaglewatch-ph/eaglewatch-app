-- supabase/migrations/20261019121600_videos_bucket_limits.sql
--
-- Size + MIME ceiling on the public `videos` bucket.
--
-- Created by 20260518020000_videos_bucket.sql with no `file_size_limit` and no
-- `allowed_mime_types`, i.e. no ceiling: any authenticated user could put a
-- 500 MB file or an .html page on a PUBLIC URL under our domain. Uploads go
-- BROWSER-DIRECT to storage, so the only thing between the browser and the
-- bucket is the storage API itself; the client checks are a courtesy message,
-- not enforcement. Same reasoning as 20261014130000_photos_bucket_limits.sql.
--
--   50 MiB — what the client enforces (maxBytes on the Critical Incident video
--            uploader, SACriticalIncidentForm). The local stack's global cap
--            (supabase/config.toml [storage] file_size_limit) is also 50MiB.
--   MIME   — what a phone / browser produces for a clip: video/mp4 (Android,
--            most cameras), video/quicktime (iPhone .mov), video/webm,
--            video/3gpp (older Android) and video/x-m4v. Images, HTML and SVG
--            stay blocked.
--
-- Existing objects are not touched: a bucket limit is checked on upload only,
-- so objects already stored (including a few mis-filed JPEGs) stay readable.
--
-- Keep in sync with lib/storage/video-bucket-limits.ts (a unit test reads this
-- file and fails if the two drift).
--
-- Replay-safe: a plain UPDATE. On a from-zero `supabase db reset` the bucket is
-- created by an earlier migration, and a zero-row match would be a no-op rather
-- than an error either way.

UPDATE storage.buckets
   SET file_size_limit = 52428800,  -- 50 MiB
       allowed_mime_types = ARRAY[
         'video/mp4', 'video/quicktime', 'video/webm',
         'video/3gpp', 'video/x-m4v'
       ]
 WHERE id = 'videos';
