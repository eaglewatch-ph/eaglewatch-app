-- supabase/migrations/20260626170000_email_send_log.sql
-- Email Activity Log: one row per real email send-attempt, written at the two
-- Resend chokepoints (sendEmail, sendIncidentEmail). Holds recipient PII +
-- subjects → restricted read (super_admin OR department_manager), service-role write.

CREATE TABLE IF NOT EXISTS public.email_send_log (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at          timestamptz NOT NULL DEFAULT now(),
  to_email            text NOT NULL,
  cc_count            int NOT NULL DEFAULT 0,
  bcc_count           int NOT NULL DEFAULT 0,
  subject             text,
  source              text,
  kind                text,
  status              text NOT NULL CHECK (status IN ('sent','failed','suppressed')),
  reason              text,
  error               text,
  provider_message_id text,
  resource_type       text,
  resource_id         text
);

CREATE INDEX IF NOT EXISTS idx_email_send_log_created      ON public.email_send_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_send_log_kind_created ON public.email_send_log (source, kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_send_log_status_created ON public.email_send_log (status, created_at DESC);

ALTER TABLE public.email_send_log ENABLE ROW LEVEL SECURITY;

-- Read for super_admin OR department_manager. Mirrors the notification_registry
-- policy's role-check (profiles.roles text[]), widened from audit_log's pattern.
CREATE POLICY "email_send_log: admin read" ON public.email_send_log
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND (p.roles @> ARRAY['super_admin'::text] OR p.roles @> ARRAY['department_manager'::text])
    )
  );

GRANT SELECT ON public.email_send_log TO authenticated;  -- gated by the policy above
GRANT ALL    ON public.email_send_log TO service_role;
-- No anon grant (recipient PII).
