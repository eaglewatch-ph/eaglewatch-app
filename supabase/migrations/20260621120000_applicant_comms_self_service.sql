-- PR6d-4 — Applicant comms + self-service.
-- (a) website_applications.email — optional applicant email (site form + status-change email).
-- (b) Private storage bucket applicant-documents — self-service uploads by Selected applicants.
--     Uploads are authorized by short-lived signed-upload tokens minted server-side via
--     service_role; there is intentionally NO anon/authenticated INSERT policy. Reads are
--     service-role (admin inbox mints signed read URLs); an admin SELECT/DELETE policy is
--     included for direct authenticated-admin access (belt-and-suspenders).

-- (a) email column ---------------------------------------------------------
ALTER TABLE public.website_applications
  ADD COLUMN IF NOT EXISTS email text;

-- (b) private bucket -------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'applicant-documents',
  'applicant-documents',
  false,
  5242880,  -- 5 MB
  ARRAY['application/pdf','image/png','image/jpeg','image/webp','image/heic','image/heif']
)
ON CONFLICT (id) DO NOTHING;

-- admin-only direct read (service-role bypasses RLS; this covers authenticated admins)
CREATE POLICY applicant_documents_select ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'applicant-documents' AND
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin']::text[]
    )
  );

-- admin-only direct delete (cleanup of test/abuse objects)
CREATE POLICY applicant_documents_delete ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'applicant-documents' AND
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin']::text[]
    )
  );
