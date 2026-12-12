-- supabase/migrations/20260607140000_training_portal_schema.sql
-- Guard Onboarding LMS — Plan 2: guard enrollment/progress/acknowledgements
-- + guard-read policies on the Plan-1 content tables. Admin policies untouched.

-- ── guard-owns-row helper (definer; bypasses employees RLS) ──
create or replace function public.is_my_employee(emp uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from public.employees e
    where e.id = emp
      and ((select auth.uid()) = e.user_id
           or e.linked_user_ids @> array[(select auth.uid())]::uuid[])
  );
$$;
revoke all on function public.is_my_employee(uuid) from public, anon;
grant execute on function public.is_my_employee(uuid) to authenticated, service_role;

-- ── enrollments (one per guard per curriculum) ──────────────
create table if not exists public.training_enrollments (
  id            uuid primary key default gen_random_uuid(),
  employee_id   uuid not null references public.employees(id) on delete cascade,
  curriculum_id uuid not null references public.training_curricula(id) on delete cascade,
  status        text not null default 'in_progress'
                  check (status in ('in_progress','complete')),
  assigned_at   timestamptz not null default now(),
  completed_at  timestamptz,
  updated_at    timestamptz not null default now(),
  unique (employee_id, curriculum_id)
);
create index if not exists training_enrollments_employee_idx
  on public.training_enrollments(employee_id);

-- ── lesson progress (idempotent per guard+lesson) ───────────
create table if not exists public.training_lesson_progress (
  id               uuid primary key default gen_random_uuid(),
  employee_id      uuid not null references public.employees(id) on delete cascade,
  lesson_id        uuid not null references public.training_lessons(id) on delete cascade,
  status           text not null default 'in_progress'
                     check (status in ('in_progress','completed')),
  progress_pct     integer not null default 0 check (progress_pct between 0 and 100),
  last_activity_at timestamptz not null default now(),
  completed_at     timestamptz,
  updated_at       timestamptz not null default now(),
  unique (employee_id, lesson_id)
);
create index if not exists training_lesson_progress_employee_idx
  on public.training_lesson_progress(employee_id);

-- ── acknowledgements (immutable audit) ──────────────────────
create table if not exists public.training_acknowledgements (
  id              uuid primary key default gen_random_uuid(),
  employee_id     uuid not null references public.employees(id) on delete cascade,
  lesson_id       uuid not null references public.training_lessons(id) on delete cascade,
  content_version integer not null default 1,
  signature_text  text,
  ack_at          timestamptz not null default now(),
  unique (employee_id, lesson_id, content_version)
);
create index if not exists training_acknowledgements_employee_idx
  on public.training_acknowledgements(employee_id);

-- acknowledgements are immutable: block UPDATE for everyone (DELETE still allowed
-- for admin/service-role corrections + test cleanup).
create or replace function public.training_ack_no_update()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin raise exception 'training_acknowledgements are immutable'; end; $$;
create trigger trg_training_ack_no_update before update on public.training_acknowledgements
  for each row execute function public.training_ack_no_update();

-- touch updated_at (public.touch_updated_at() exists from Plan 1)
create trigger trg_training_enrollments_touch before update on public.training_enrollments
  for each row execute function public.touch_updated_at();
create trigger trg_training_lesson_progress_touch before update on public.training_lesson_progress
  for each row execute function public.touch_updated_at();

-- ── GRANTs ──────────────────────────────────────────────────
grant select, insert, update, delete on public.training_enrollments     to authenticated;
grant select, insert, update, delete on public.training_lesson_progress to authenticated;
grant select, insert, update, delete on public.training_acknowledgements to authenticated;
grant all on public.training_enrollments      to service_role;
grant all on public.training_lesson_progress  to service_role;
grant all on public.training_acknowledgements to service_role;

-- ── RLS on the 3 new tables ─────────────────────────────────
alter table public.training_enrollments      enable row level security;
alter table public.training_lesson_progress  enable row level security;
alter table public.training_acknowledgements enable row level security;

-- guard reads OWN rows; all writes happen via service-role server actions.
create policy training_enrollments_guard_read on public.training_enrollments
  for select to authenticated
  using ((select public.is_active_user()) and public.is_my_employee(employee_id));
create policy training_lesson_progress_guard_read on public.training_lesson_progress
  for select to authenticated
  using ((select public.is_active_user()) and public.is_my_employee(employee_id));
create policy training_acknowledgements_guard_read on public.training_acknowledgements
  for select to authenticated
  using ((select public.is_active_user()) and public.is_my_employee(employee_id));

-- admins (HR dashboard, Plan 5) get full access to the 3 tables.
create policy training_enrollments_admin_all on public.training_enrollments
  for all to authenticated
  using ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]))
  with check ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));
create policy training_lesson_progress_admin_all on public.training_lesson_progress
  for all to authenticated
  using ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]))
  with check ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));
create policy training_acknowledgements_admin_all on public.training_acknowledgements
  for all to authenticated
  using ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]))
  with check ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));

-- ── guard-read policies on the Plan-1 content tables (additive) ──
-- curricula: active users can read active curricula (the default catalog).
create policy training_curricula_guard_read on public.training_curricula
  for select to authenticated
  using ((select public.is_active_user()) and active);
-- modules: published only.
create policy training_modules_guard_read on public.training_modules
  for select to authenticated
  using ((select public.is_active_user()) and status='published');
-- lessons: belonging to a published module.
create policy training_lessons_guard_read on public.training_lessons
  for select to authenticated
  using ((select public.is_active_user()) and exists (
    select 1 from public.training_modules m where m.id = module_id and m.status='published'));
-- exams: meta of a published module (no correct answers live on this table).
create policy training_exams_guard_read on public.training_exams
  for select to authenticated
  using ((select public.is_active_user()) and exists (
    select 1 from public.training_modules m where m.id = module_id and m.status='published'));
-- NOTE: deliberately NO guard read on training_exam_questions — correct_key must never
-- reach the client. Plan 3 adds a SECURITY DEFINER draw RPC that returns shuffled
-- options WITHOUT correct_key.
