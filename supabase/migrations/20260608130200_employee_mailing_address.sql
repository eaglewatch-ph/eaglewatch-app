-- 20260608130200_employee_mailing_address.sql
-- PR4b #7: the AWOL letter-mailing subsystem (lib/awol/letter-generate.tsx
-- buildAddress, batch-queries, the envelope-sheet + transmittal routes, and the
-- PR4b address-review #7) all read employees.{address_street,address_barangay,
-- address_city,address_postal_code} — but those columns were never created (the
-- AWOL feature shipped against a schema gap; the embeds returned errors / nulls).
-- Add them now (nullable text) so the mailing address is a real, editable field.
-- Admins complete blank addresses inline at confirm/generate time (#7); a future
-- bulk-import can backfill. No GRANT/RLS needed — columns on an existing table
-- inherit employees' grants + RLS.
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS address_street      text,
  ADD COLUMN IF NOT EXISTS address_barangay    text,
  ADD COLUMN IF NOT EXISTS address_city        text,
  ADD COLUMN IF NOT EXISTS address_postal_code text;

COMMENT ON COLUMN public.employees.address_street IS
  'Mailing address line for AWOL registry letters (PR4b #7). Editable inline from the AWOL Review tab.';
