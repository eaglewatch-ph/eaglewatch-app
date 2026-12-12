-- 20260520_020600_user_notification_preferences_channels.sql
-- Channel toggles (in-app, email, SMS, Viber, WhatsApp). Phase 2 wires
-- only in-app + email; the other 3 are placeholders for future Twilio integration.

ALTER TABLE public.user_notification_preferences
  ADD COLUMN IF NOT EXISTS channel_in_app   boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS channel_email    boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS channel_sms      boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS channel_viber    boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS channel_whatsapp boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS phone_number     text;
