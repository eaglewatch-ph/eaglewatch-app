-- supabase/migrations/20260622130000_clients_sectors.sql
-- Per-client industry sectors, for the /industries/<sector> landing pages and
-- the per-sector consented-logo overlay (PR6f). Additive + array-typed; default
-- '{}' means "untagged". Values are the 8 canonical sectors validated in app
-- code (lib/showcase/sectors.ts) — no DB CHECK so the list stays editable there.
-- No GRANT needed: a new column on an existing table inherits the table grants.
alter table public.clients
  add column if not exists sectors text[] not null default '{}';

comment on column public.clients.sectors is
  'Industry sectors this client belongs to (canonical set in lib/showcase/sectors.ts). Drives /industries/<sector> per-sector logo overlay on eaglewatch.ph. Only surfaced publicly when logo_public = true.';
