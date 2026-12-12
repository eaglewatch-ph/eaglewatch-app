-- Remembered per-category recipient prefs for Critical-Incident emails (CI Email Recipients PR1).
-- Additive, default-empty; missing keys default to {include:true, channel:'to'} in code.
ALTER TABLE public.notification_settings
  ADD COLUMN IF NOT EXISTS recipient_prefs jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Future-proof GRANTs (no-op on current default; required for new public exposure post-2026-10-30).
GRANT SELECT, INSERT, UPDATE, DELETE ON public.notification_settings TO authenticated;
GRANT ALL ON public.notification_settings TO service_role;
