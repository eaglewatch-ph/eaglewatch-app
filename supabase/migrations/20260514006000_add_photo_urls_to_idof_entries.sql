-- Multi-photo support on IDOF entries. The legacy attachment_url
-- (single file) stays so old rows still display; new uploads land in
-- photo_urls and are appended on edit.

alter table public.idof_entries
  add column if not exists photo_urls text[] not null default '{}';

comment on column public.idof_entries.photo_urls is
  'Storage paths / URLs of supporting photos for the IDOF (scans, Viber screenshots, etc.). Appends-only via the IDOF form; admins remove via the form''s thumbnail × button.';
