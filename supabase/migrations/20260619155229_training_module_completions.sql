-- supabase/migrations/20260619155229_training_module_completions.sql
-- LMS Module Re-certification PR1: per-(guard,module) completion cycles + module recurrence cfg.

-- ── module recurrence config (additive; old refresher_interval_months kept, now unused) ──
alter table public.training_modules
  add column if not exists refresher_interval_value integer,
  add column if not exists refresher_interval_unit  text,
  add column if not exists refresher_scope          text not null default 'full';

alter table public.training_modules
  add constraint training_modules_refresher_unit_chk
    check (refresher_interval_unit is null or refresher_interval_unit in ('months','days')),
  add constraint training_modules_refresher_value_chk
    check ( (refresher_interval_value is null and refresher_interval_unit is null)
         or (refresher_interval_value >= 1 and refresher_interval_unit is not null) ),
  add constraint training_modules_refresher_scope_chk
    check (refresher_scope in ('full','exam_only'));

-- ── completion cycles (one row per completion cycle of a guard+module) ──
create table if not exists public.training_module_completions (
  id              uuid primary key default gen_random_uuid(),
  employee_id     uuid not null references public.employees(id) on delete cascade,
  module_id       uuid not null references public.training_modules(id) on delete cascade,
  curriculum_id   uuid not null references public.training_curricula(id) on delete cascade,
  cycle           integer not null,
  source          text not null check (source in ('initial','retake','recert')),
  refresher_scope text not null check (refresher_scope in ('full','exam_only')),
  content_version integer,
  started_at      timestamptz not null default now(),
  completed_at    timestamptz,
  superseded_at   timestamptz,
  created_at      timestamptz not null default now(),
  unique (employee_id, module_id, cycle)
);
create index if not exists training_module_completions_employee_idx
  on public.training_module_completions(employee_id);
-- exactly one live (non-superseded) cycle per guard+module
create unique index if not exists training_module_completions_current_uidx
  on public.training_module_completions(employee_id, module_id)
  where superseded_at is null;

-- ── GRANTs (mandatory) ──
grant select, insert, update, delete on public.training_module_completions to authenticated;
grant all on public.training_module_completions to service_role;

-- ── RLS: guard reads OWN rows; admins full; all writes are service-role ──
alter table public.training_module_completions enable row level security;

create policy training_module_completions_guard_read on public.training_module_completions
  for select to authenticated
  using ((select public.is_active_user()) and public.is_my_employee(employee_id));

create policy training_module_completions_admin_all on public.training_module_completions
  for all to authenticated
  using ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]))
  with check ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));
