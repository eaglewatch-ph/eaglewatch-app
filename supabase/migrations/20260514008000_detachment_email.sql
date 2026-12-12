-- Add a single contact email to detachments. Distinct from
-- client_email_recipients (text[] on the Deployment tab) which is the
-- list of recipients for client-facing reports. This `email` is the
-- detachment's own contact address shown on the Basic Info tab.

ALTER TABLE public.detachments
  ADD COLUMN IF NOT EXISTS email text;
