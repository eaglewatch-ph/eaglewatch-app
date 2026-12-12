-- 20260616143000_training_curriculum_assignments.sql
-- LMS Phase-2: target a curriculum at specific detachments and/or clients.
-- A guard is assigned a curriculum when it targets their detachment OR their
-- detachment's client. Two real FK columns (not a polymorphic id) so we keep
-- referential integrity + ON DELETE CASCADE and never leave orphan rows.

create table if not exists public.training_curriculum_assignments (
  id            uuid primary key default gen_random_uuid(),
  curriculum_id uuid not null references public.training_curricula(id) on delete cascade,
  detachment_id uuid references public.detachments(id) on delete cascade,
  client_id     uuid references public.clients(id)     on delete cascade,
  created_at    timestamptz not null default now(),
  created_by    uuid references public.profiles(id),
  -- exactly one target per row
  constraint training_curriculum_assignments_one_target
    check (((detachment_id is not null)::int + (client_id is not null)::int) = 1)
);

-- no duplicate (curriculum, target)
create unique index if not exists training_curriculum_assignments_det_uq
  on public.training_curriculum_assignments(curriculum_id, detachment_id)
  where detachment_id is not null;
create unique index if not exists training_curriculum_assignments_client_uq
  on public.training_curriculum_assignments(curriculum_id, client_id)
  where client_id is not null;

-- reverse lookup for the detachment-profile surface
create index if not exists training_curriculum_assignments_det_idx
  on public.training_curriculum_assignments(detachment_id) where detachment_id is not null;
create index if not exists training_curriculum_assignments_client_idx
  on public.training_curriculum_assignments(client_id) where client_id is not null;

-- GRANTs (mandatory per CLAUDE.md — Supabase no longer auto-exposes new tables)
grant select, insert, update, delete on public.training_curriculum_assignments to authenticated;
grant all on public.training_curriculum_assignments to service_role;

-- RLS: admin-only. Enrollment is computed server-side via the service-role client
-- (bypasses RLS); the only authenticated reader is the admin detachment-profile page.
-- Mirrors the training_curricula admin-only policy.
alter table public.training_curriculum_assignments enable row level security;
create policy training_curriculum_assignments_admin_all on public.training_curriculum_assignments
  for all to authenticated
  using ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id = (select auth.uid()) and p.roles && array['admin']::text[]))
  with check ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id = (select auth.uid()) and p.roles && array['admin']::text[]));

comment on table public.training_curriculum_assignments is
  'LMS Phase-2: maps a non-default training curriculum to target detachments/clients. A guard is assigned a curriculum when it targets their detachment OR their detachment''s client.';
