-- McDonald's stores reference table.
-- Source: quarterly "Consolidated Org Chart" xlsx → parsed CSV. First load =
-- May 2026 (510 rows). store_code is NOT globally unique (3 known collisions);
-- the upsert key is (store_code, lower(store_name)). Columns detachment_id /
-- manually_edited / edited_* are added now for the later reconciliation +
-- quarterly-importer PRs (no re-migration needed).
create table public.mcdo_stores (
  id               uuid primary key default gen_random_uuid(),
  store_code       text not null,
  store_name       text not null,
  region           text,
  pc               text,
  om_name          text,
  om_phone         text,
  om_email         text,
  oc_name          text,
  oc_phone         text,
  oc_email         text,
  rgm_name         text,
  rgm_contact      text,
  rgm_email        text,
  source_quarter   text,
  last_imported_at timestamptz,
  manually_edited  boolean not null default false,
  edited_by        uuid references public.profiles(id),
  edited_at        timestamptz,
  detachment_id    uuid references public.detachments(id),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create unique index mcdo_stores_code_name_uq
  on public.mcdo_stores (store_code, lower(store_name));
create index mcdo_stores_region_idx     on public.mcdo_stores (region);
create index mcdo_stores_pc_idx         on public.mcdo_stores (pc);
create index mcdo_stores_detachment_idx on public.mcdo_stores (detachment_id);

alter table public.mcdo_stores enable row level security;

-- Read for any authenticated user (route-level role gating restricts the page;
-- the data is store contact info, not guard PII). Writes go through the
-- service-role server action, which re-checks admin|supervisor.
create policy mcdo_stores_read on public.mcdo_stores
  for select to authenticated using (true);

grant select, insert, update, delete on public.mcdo_stores to authenticated;
grant all on public.mcdo_stores to service_role;
