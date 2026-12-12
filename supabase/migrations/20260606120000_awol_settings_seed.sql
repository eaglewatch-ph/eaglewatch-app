-- supabase/migrations/20260606120000_awol_settings_seed.sql
-- Seed default app_settings keys for AWOL letter/transmittal generation.
-- Officers fill these in via /dashboard/admin/deployment/awol-notices/settings.

INSERT INTO public.app_settings (key, value) VALUES
  ('awol.deployment_officer_name',    ''),
  ('awol.deployment_officer_title',   'Deployment Officer'),
  ('awol.deployment_manager_name',    ''),
  ('awol.deployment_manager_title',   'Deployment Manager'),
  ('awol.hr_manager_name',            ''),
  ('awol.hr_manager_title',           'HR Manager'),
  ('awol.company_tin',                ''),
  ('awol.post_office_addressee',      'VETERANS OFFICE, Quezon City, Philippines'),
  ('awol.postage_rate_cents',         '7700')
ON CONFLICT (key) DO NOTHING;
