-- Record which org-chart columns each uploaded file actually carried, so a
-- column that goes missing twice running is detectable rather than looking like
-- a first-time hiccup every quarter.
--
-- Existing table -> inherits its GRANTs and RLS; no new GRANT block needed.
-- Pure DDL, no prod-keyed data, so nothing here needs a replay guard.
alter table public.mcdo_store_imports
  add column if not exists columns_present jsonb;

comment on column public.mcdo_store_imports.columns_present is
  'Which org-chart columns the uploaded file carried: {present, absent, basis}. Written at preview, refreshed at commit. NULL on rows predating 2026-08-17.';
