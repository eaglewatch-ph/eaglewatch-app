-- supabase/migrations/20260612121300_client_logos_bucket.sql
-- Public bucket for client brand logos (Map Program Track C, spec §6).
-- Path convention: <client_id>/logo-<epoch-ms>.<ext> (versioned paths — no
-- x-upsert, so replacements never serve a stale CDN-cached object).
-- Read: public (logos render on the client portal + future showcase/public pages).
-- Write: admins only, browser-direct upload with the user JWT.
-- Delete (replace-cleanup / remove): service-role from server actions — no
-- user-facing DELETE policy on purpose.
-- Defense-in-depth: bucket-level MIME allowlist (PNG/JPG/WebP — no SVG; the
-- app renders via next/image which blocks SVG) and 2 MB size cap, mirroring
-- the client-side validation in lib/clients/logo.ts.

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'client-logos', 'client-logos', true,
  2097152,
  ARRAY['image/png','image/jpeg','image/webp']
)
ON CONFLICT (id) DO NOTHING;

CREATE POLICY client_logos_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'client-logos' AND
    public.is_active_user() AND
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = (SELECT auth.uid())
        AND p.roles && ARRAY['admin']::text[]
    )
  );
