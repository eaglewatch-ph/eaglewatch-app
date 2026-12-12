-- supabase/migrations/20261012233000_signatures_private_bucket.sql
--
-- Private storage bucket for the officer signature images printed on the Duty
-- Detail Order (DDO) and the Assignment Order (AO).
--
-- Why: the three signature images used to be committed under public/, and
-- public/ is served to anyone who is logged out. They now live here instead and
-- are read ONLY by server code (lib/signatures/resolve.ts), which turns them
-- into data URLs for the PDFs and the print pages. The browser never fetches a
-- signature from storage.
--
-- Born closed, on purpose: NO storage.objects policies. With RLS on and no
-- policy, anon and authenticated can neither list, read nor write the bucket;
-- only service_role (createAdminClient in server actions / server components)
-- can. The bucket is also `public = false`, so there is no unauthenticated
-- /object/public/ URL either.
--
-- Object keys are by ROLE / SLOT, never by person, so nothing in a key names an
-- individual and a change of officer does not rename anything:
--   legacy/<slot>.png   the images that used to be bundled in public/, uploaded
--                       by the owner BEFORE this deploys (one per slot:
--                       ddo-president, ddo-ops-manager, ddo-custodian,
--                       ddo-admin-officer, ao-approver, ao-preparer). Old frozen
--                       DDO snapshots and app_settings rows that still hold a
--                       /ddo/... or /signatures/... path resolve to these.
--   <slot>/<uuid>.<ext> new uploads from App Settings. Immutable: an upload
--                       always gets a fresh key, and App Settings stores it as
--                       `sig:<key>`.
--
-- Ceilings: 2 MB, png / jpeg / webp (a scanned signature is a few hundred KB).
--
-- Replay-safe: INSERT ... ON CONFLICT DO NOTHING; from zero the bucket is
-- created, on prod the owner may already have created it by hand.

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'signatures',
  'signatures',
  false,
  2097152,  -- 2 MB
  ARRAY['image/png', 'image/jpeg', 'image/webp']
)
ON CONFLICT (id) DO NOTHING;
