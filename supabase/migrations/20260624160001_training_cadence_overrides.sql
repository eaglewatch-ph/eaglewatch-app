-- Phase 8 / PR6a: per-client (and per-detachment) re-certification cadence overrides.
-- One row overrides the effective refresher cadence of a curriculum's modules for guards at
-- a given client OR detachment. module_id NULL = whole-track override; set = single module.
-- mode 'never' suppresses recurrence; 'interval' sets value+unit. Resolution precedence and
-- the guard->detachment->client match live in lib/training/cadence*.ts.

create table if not exists public.training_cadence_overrides (
  id            uuid primary key default gen_random_uuid(),
  curriculum_id uuid not null references public.training_curricula(id) on delete cascade,
  module_id     uuid     references public.training_modules(id) on delete cascade,
  detachment_id uuid     references public.detachments(id) on delete cascade,
  client_id     uuid     references public.clients(id) on delete cascade,
  mode          text not null default 'interval' check (mode in ('interval','never')),
  refresher_interval_value integer,
  refresher_interval_unit  text check (refresher_interval_unit in ('months','days')),
  created_by    uuid references public.profiles(id),
  created_at    timestamptz not null default now(),

  constraint training_cadence_overrides_one_target
    check ((detachment_id is not null)::int + (client_id is not null)::int = 1),
  constraint training_cadence_overrides_interval_consistent check (
    (mode = 'interval' and refresher_interval_value >= 1 and refresher_interval_unit is not null)
    or
    (mode = 'never' and refresher_interval_value is null and refresher_interval_unit is null)
  )
);

create unique index if not exists training_cadence_overrides_uidx
  on public.training_cadence_overrides (curriculum_id, module_id, detachment_id, client_id)
  nulls not distinct;

create index if not exists training_cadence_overrides_curriculum_idx
  on public.training_cadence_overrides (curriculum_id);

alter table public.training_cadence_overrides enable row level security;

-- Predicate copied verbatim from training_curriculum_assignments_admin_all
-- (supabase/migrations/20260616143000_training_curriculum_assignments.sql lines 41-46).
create policy training_cadence_overrides_admin_all on public.training_cadence_overrides
  for all to authenticated
  using ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id = (select auth.uid()) and p.roles && array['admin']::text[]))
  with check ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id = (select auth.uid()) and p.roles && array['admin']::text[]));

grant select, insert, update, delete on public.training_cadence_overrides to authenticated;
grant all on public.training_cadence_overrides to service_role;
