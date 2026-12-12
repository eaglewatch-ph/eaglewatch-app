-- Add a slot for the guard's uploaded written explanation (hard copy) on an IAS case.
-- Mirrors guard_movement_reports.rbtd_guard_explanation_url for the RBTD side, so the
-- Discipline Cases workbench can surface a "View hard copy" link on both tabs and let a
-- discipline editor attach the guard's signed statement from the case drawer.
--
-- Additive, nullable column on an existing table — no GRANT/RLS change needed
-- (ias_records is already exposed + policied). The ias_records AFTER-trigger audit
-- snapshot continues to capture changes to this column automatically.
alter table public.ias_records
  add column if not exists guard_explanation_url text;

comment on column public.ias_records.guard_explanation_url is
  'URL of the guard''s uploaded written explanation (hard copy / signed statement) for this IAS case. Set from the Discipline Cases drawer.';
