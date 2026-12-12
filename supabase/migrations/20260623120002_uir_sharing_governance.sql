-- UIR public-sharing governance: kill-switch + min-role settings, dmc anon hardening.

-- Seed defaults (idempotent; additive). app_settings already has admin-only RLS + grants.
INSERT INTO public.app_settings (key, value) VALUES
  ('uir.public_sharing_enabled', 'true'),
  ('uir.public_sharing_min_role', 'sa')
ON CONFLICT (key) DO NOTHING;

-- Phase-7 consistency: strip any inherited anon default grant (RLS already blocks; no-op today).
REVOKE ALL ON public.dmc_sign_tokens FROM anon;
