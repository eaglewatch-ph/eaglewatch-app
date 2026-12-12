-- supabase/migrations/20260702130000_awol_company_tin_seed.sql
-- Seed the company TIN used on the AWOL transmittal sheet. Fill-if-blank so an
-- officer-entered value in the Settings tab is never clobbered.

INSERT INTO public.app_settings (key, value) VALUES
  -- pii-ok: the company's own TIN (a business, not a person)
  ('awol.company_tin', '000-000-000-000')
ON CONFLICT (key) DO NOTHING;

-- pii-ok: the company's own TIN (a business, not a person)
UPDATE public.app_settings SET value = '000-000-000-000'
  WHERE key = 'awol.company_tin' AND (value IS NULL OR btrim(value) = '');
