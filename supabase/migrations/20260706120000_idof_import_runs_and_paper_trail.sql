-- IDOF sheet import (PR1): run ledger + site aliases + paper-trail/provenance
-- columns on idof_entries. Backfill/enrichment writes go DIRECT via
-- service-role, deliberately bypassing createIdof's snapshotStandards +
-- notifyAfterIDOFWrite hooks: historical end-dated rows must not trigger 2026
-- supervisor-allowance tier snapshots/alerts, and enrichment never changes
-- headcounts. Every other IDOF write path keeps the hooks.

-- One row per import run (previewed -> committed | failed -> reverted).
create table public.idof_import_runs (
  id                uuid primary key default gen_random_uuid(),
  created_at        timestamptz not null default now(),
  created_by        uuid references public.profiles(id),
  file_name         text,
  status            text not null default 'previewed', -- previewed | committed | reverted | failed
  parsed_payload    jsonb,             -- SheetRow[]; commit re-plans from this, client plan is display-only
  bucket_counts     jsonb,             -- {backfill, incomplete, enrich, disagree, unmatched, skipped, created, enrichedApplied}
  created_entry_ids uuid[] not null default '{}',
  enriched          jsonb not null default '{}'::jsonb, -- {entry_id: [fields filled]} — revert nulls exactly these
  error_text        text,
  committed_at      timestamptz,
  reverted_at       timestamptz,
  reverted_by       uuid references public.profiles(id)
);
create index idof_import_runs_status_idx on public.idof_import_runs (status, created_at desc);

alter table public.idof_import_runs enable row level security;
-- Admin-only read (mirrors mcdo_store_imports): parsed_payload holds the full
-- sheet snapshot. All writes go through service-role; no user-client write path.
create policy idof_import_runs_read on public.idof_import_runs
  for select to authenticated
  using (exists (
    select 1 from profiles p
    where p.id = (select auth.uid()) and p.roles && array['admin']::text[]));
grant select, insert, update, delete on public.idof_import_runs to authenticated;
grant all on public.idof_import_runs to service_role;

-- Persisted site-name -> detachment alias choices (bucket 5 resolutions),
-- so each unmatched sheet site is resolved once ever, across runs.
create table public.idof_import_aliases (
  site_name_norm text primary key,     -- normalizeStoreName() of the sheet site
  detachment_id  uuid not null references public.detachments(id) on delete cascade,
  created_by     uuid references public.profiles(id),
  created_at     timestamptz not null default now()
);
alter table public.idof_import_aliases enable row level security;
create policy idof_import_aliases_read on public.idof_import_aliases
  for select to authenticated
  using (exists (
    select 1 from profiles p
    where p.id = (select auth.uid()) and p.roles && array['admin']::text[]));
grant select, insert, update, delete on public.idof_import_aliases to authenticated;
grant all on public.idof_import_aliases to service_role;

-- Paper-trail + provenance columns (all nullable / defaulted; nothing existing altered).
alter table public.idof_entries
  add column if not exists reported_by             text,
  add column if not exists reported_by_employee_id uuid references public.employees(id),
  add column if not exists reported_date           date,
  add column if not exists received_by             text,
  add column if not exists received_date           date,
  add column if not exists accounting_informed_at  date,
  add column if not exists accounting_confirmed_at date,
  -- 'idof_sheet' = backfill-created (drives PR2 "Historical (from sheet)" badge);
  -- 'idof_sheet_enriched' = existing app row we only enriched (no badge).
  add column if not exists import_source           text,
  add column if not exists import_row_ref          text,
  add column if not exists import_run_id           uuid references public.idof_import_runs(id),
  -- true only where WE capped end_date at 2023-12-31 -> PR2 UI hides the date.
  add column if not exists synthetic_end_date      boolean not null default false;

-- Duplicate guard / idempotency: a sheet line item lands at most once.
create unique index if not exists idof_entries_import_ref_uniq
  on public.idof_entries (import_source, import_row_ref)
  where import_source is not null and import_row_ref is not null;
