-- DDO email-stamp columns (PR D). Records the last email send of a DDO PDF to
-- the detachment's email. No new GRANT/RLS: column adds inherit detachment_ddos
-- policies. last_email_status: 'sent' | 'failed' (the bounce flag = 'failed').
ALTER TABLE public.detachment_ddos
  ADD COLUMN IF NOT EXISTS last_emailed_at   timestamptz,
  ADD COLUMN IF NOT EXISTS last_emailed_to   text[],
  ADD COLUMN IF NOT EXISTS last_email_status text;

COMMENT ON COLUMN public.detachment_ddos.last_emailed_at IS
  'When this DDO PDF was last emailed to the detachment email (PR D).';
COMMENT ON COLUMN public.detachment_ddos.last_emailed_to IS
  'Recipient addresses of the last DDO email (the detachment email at send time).';
COMMENT ON COLUMN public.detachment_ddos.last_email_status IS
  'Outcome of the last DDO email: ''sent'' or ''failed''. NULL = never emailed.';
