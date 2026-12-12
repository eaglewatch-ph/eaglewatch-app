-- supabase/migrations/20261014130000_photos_bucket_limits.sql
--
-- Size + MIME ceiling on the public `photos` bucket.
--
-- Created with `file_size_limit = null` and `allowed_mime_types = null`, i.e.
-- no ceiling: any authenticated user could put a 500 MB file or an .html page
-- on a PUBLIC URL under our domain. Uploads go BROWSER-DIRECT to storage (a
-- phone photo would blow past the Server Action body cap), so the only thing
-- between the browser and the bucket is the storage API itself; the client
-- checks are a courtesy message, not enforcement. Same reasoning as
-- 20260824160000_document_bucket_limits.sql.
--
-- The numbers leave headroom over what the app enforces, so no real upload
-- path is affected:
--   10 MB  — the app caps at 4 MiB after client compression (PhotoInput /
--            useEagerUploads), but the largest object stored today is 5.2 MB
--            (three June-2026 legacy files over 4 MiB), and small images
--            (<= 200 KB) plus failed HEIC conversions pass through the
--            compressor untouched, so there is no need to be tight.
--   MIME   — what the pickers produce: jpeg (compressor output), png, webp,
--            heic/heif (iOS passthrough), gif/bmp/avif, and application/pdf for the folders
--            that accept documents: incidents/cctv, idof,
--            discipline/ias_guard_explanation, guard-movements/* attachments,
--            guard-requests/letter|ticket.
--            gif/bmp/avif are allowed because the client compressor passes
--            images <= 200 KB through unchanged, so a small GIF/BMP/AVIF
--            upload worked before this limit and must keep working. None of
--            them can carry script; SVG and HTML stay blocked.
--
-- Existing objects are not touched: a bucket limit is checked on upload only,
-- so the ~74k stored objects (including one old video/mp4) stay readable.
-- The `videos` bucket is separate and unchanged.
--
-- Keep in sync with lib/storage/photo-bucket-limits.ts (a unit test reads this
-- file and fails if the two drift).
--
-- Replay-safe: a plain UPDATE. On a from-zero `supabase db reset` the bucket
-- is created by an earlier migration, and a zero-row match would be a no-op
-- rather than an error either way.

UPDATE storage.buckets
   SET file_size_limit = 10485760,  -- 10 MB
       allowed_mime_types = ARRAY[
         'image/jpeg', 'image/png', 'image/webp',
         'image/heic', 'image/heif',
         'image/gif', 'image/bmp', 'image/avif',
         'application/pdf'
       ]
 WHERE id = 'photos';
