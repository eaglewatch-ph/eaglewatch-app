-- One row per quarterly import run (preview → committed). Holds the parsed
-- payload + computed counts so commit needn't re-parse, and gives an audit trail.
create table public.mcdo_store_imports (
  id             uuid primary key default gen_random_uuid(),
  imported_by    uuid references public.profiles(id),
  source_quarter text not null,
  file_path      text,
  status         text not null default 'preview',   -- preview | committed | discarded
  parsed_payload jsonb,                              -- NormalizedStoreRow[]
  counts         jsonb,                              -- {new, changedClean, changedConflict, reopened, closed, unchanged}
  created_at     timestamptz not null default now(),
  committed_at   timestamptz
);
create index mcdo_store_imports_status_idx on public.mcdo_store_imports (status, created_at desc);

alter table public.mcdo_store_imports enable row level security;
-- Admin-only read: parsed_payload is a full contact snapshot (RGM/OM/OC names,
-- phones, emails) per run, so it is restricted to admins rather than all
-- authenticated users. The importer actions read/write via service-role
-- (createAdminClient, bypasses RLS); no user-client path reads this table.
create policy mcdo_store_imports_read on public.mcdo_store_imports
  for select to authenticated
  using (exists (
    select 1 from profiles p
    where p.id = (select auth.uid()) and p.roles && array['admin']::text[]));

-- Explicit grants (per the 2026-10-30 Supabase default-grant change). The
-- write grants are intentionally broader than RLS (which exposes no
-- INSERT/UPDATE/DELETE policy) — all writes go through service-role; the
-- grants future-proof a possible admin-RLS write path without a re-grant.
grant select, insert, update, delete on public.mcdo_store_imports to authenticated;
grant all on public.mcdo_store_imports to service_role;
