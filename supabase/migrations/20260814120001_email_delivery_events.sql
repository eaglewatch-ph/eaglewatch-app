-- supabase/migrations/20260814120001_email_delivery_events.sql
-- Resend delivery webhook events, app-wide. One row per verified webhook
-- event (svix_id dedupes provider retries/replays). Joined to email_send_log
-- via provider_message_id on read — no rollup columns anywhere, status is
-- always computed from these rows. Recipient PII → same restricted-read
-- policy as email_send_log.

CREATE TABLE IF NOT EXISTS public.email_delivery_events (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  svix_id             text NOT NULL UNIQUE,
  provider_message_id text NOT NULL,
  event_type          text NOT NULL CHECK (event_type IN
    ('sent','delivered','delivery_delayed','bounced','complained','failed')),
  recipients          text[] NOT NULL,               -- data.to, lowercased at insert
  bounce_type         text,                          -- 'Permanent' | 'Temporary' (bounced only)
  bounce_sub_type     text,
  bounce_message      text,
  payload             jsonb NOT NULL,                -- verified event (parsed + re-serialized; not byte-original)
  occurred_at         timestamptz NOT NULL,          -- payload created_at
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_email_delivery_events_message
  ON public.email_delivery_events (provider_message_id);
CREATE INDEX IF NOT EXISTS idx_email_delivery_events_recipients
  ON public.email_delivery_events USING gin (recipients);
CREATE INDEX IF NOT EXISTS idx_email_delivery_events_type_occurred
  ON public.email_delivery_events (event_type, occurred_at DESC);

ALTER TABLE public.email_delivery_events ENABLE ROW LEVEL SECURITY;

-- Mirrors email_send_log's read policy (recipient PII).
CREATE POLICY "email_delivery_events: admin read" ON public.email_delivery_events
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND (p.roles @> ARRAY['super_admin'::text] OR p.roles @> ARRAY['department_manager'::text])
    )
  );

GRANT SELECT ON public.email_delivery_events TO authenticated;  -- gated by the policy above
GRANT ALL    ON public.email_delivery_events TO service_role;
-- No anon grant (recipient PII).
