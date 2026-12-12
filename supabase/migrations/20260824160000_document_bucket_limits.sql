-- supabase/migrations/20260824160000_document_bucket_limits.sql
--
-- Size + MIME ceilings on the two document buckets.
--
-- Both were created with `file_size_limit = null` and `allowed_mime_types =
-- null`, i.e. no ceiling at all: every guard against a 40 MB upload or a
-- .exe named .pdf lived purely in application code. That is the wrong layer
-- for it — uploads go BROWSER-DIRECT to storage (a phone photo would blow
-- past the Server Action body cap), so the only thing between the browser and
-- the bucket is the storage API itself. A client-side check is a courtesy
-- message, not enforcement.
--
-- The numbers mirror what the app already enforces, so this ratifies current
-- behaviour rather than changing it:
--   employee-documents  10 MB  — lib/doc201/renewal-submit.ts (guard/supervisor
--                                renewal scans) + lib/employees/document-file.ts
--                                (admin 201 records). Includes heic/heif because
--                                iOS Camera defaults to HEIC and the compressor
--                                converts client-side.
--   hr-documents         5 MB  — lib/employee-profile/hr-attachments.ts
--                                (MAX_HR_DOC_BYTES / ALLOWED_HR_DOC_MIME). No
--                                HEIC: that surface is desktop file-pick only.
--
-- The `applicant-documents` bucket already carries exactly this shape; these
-- two are the stragglers.
--
-- Replay-safe: plain UPDATEs. On a from-zero `supabase db reset` both buckets
-- are created by earlier migrations (20260605211001_document_register.sql and
-- 20260522100100_hr_documents_bucket.sql), and a zero-row match would be a
-- no-op rather than an error either way.

UPDATE storage.buckets
   SET file_size_limit = 10485760,  -- 10 MB
       allowed_mime_types = ARRAY[
         'application/pdf', 'image/jpeg', 'image/png',
         'image/webp', 'image/heic', 'image/heif'
       ]
 WHERE id = 'employee-documents';

UPDATE storage.buckets
   SET file_size_limit = 5242880,   -- 5 MB
       allowed_mime_types = ARRAY[
         'application/pdf', 'image/jpeg', 'image/png', 'image/webp'
       ]
 WHERE id = 'hr-documents';
