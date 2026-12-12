-- McDo reconciliation sidecar: records the human "intentionally no store" /
-- "reviewed, store missing" decisions, keeping client-specific state off the
-- shared detachments table. A detachment is RESOLVED if linked
-- (mcdo_stores.detachment_id) OR it has a row here.
create table if not exists public.mcdo_detachment_recon (
  detachment_id uuid primary key references public.detachments(id) on delete cascade,
  classification text not null check (classification in ('roving','non_store','no_store_found')),
  note text,
  reviewed_by uuid references public.profiles(id),
  reviewed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.mcdo_detachment_recon enable row level security;

drop policy if exists mcdo_detachment_recon_select on public.mcdo_detachment_recon;
create policy mcdo_detachment_recon_select on public.mcdo_detachment_recon
  for select to authenticated using (true);

-- Writes go through service-role server actions (route-gated to admin/supervisor);
-- no authenticated write policy by design.

grant select, insert, update, delete on public.mcdo_detachment_recon to authenticated;
grant all on public.mcdo_detachment_recon to service_role;
