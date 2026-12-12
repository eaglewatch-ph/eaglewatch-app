-- supabase/migrations/20260606120500_training_lms_schema.sql
-- Guard Onboarding LMS — Plan 1 schema (admin-only RLS; guard read added in Plan 2).
-- (Filename bumped from 120000 → 120500 to avoid an e2e-CI replay version clash with
--  20260606120000_awol_settings_seed.sql; already applied live via MCP under its own version.)

-- updated_at touch trigger fn (idempotent; matches existing convention)
create or replace function public.touch_updated_at()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin new.updated_at = now(); return new; end; $$;

-- ── curricula ───────────────────────────────────────────────
create table if not exists public.training_curricula (
  id          uuid primary key default gen_random_uuid(),
  key         text not null unique,
  name        text not null,
  description text,
  applies_to  text not null default 'new_guard',
  is_default  boolean not null default false,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- ── modules ─────────────────────────────────────────────────
create table if not exists public.training_modules (
  id                       uuid primary key default gen_random_uuid(),
  curriculum_id            uuid not null references public.training_curricula(id) on delete cascade,
  title                    text not null,
  description              text,
  position                 integer not null default 0,
  is_required              boolean not null default true,
  status                   text not null default 'draft'
                             check (status in ('draft','published','archived')),
  refresher_interval_months integer,
  content_language         text not null default 'en',
  notebooklm_url           text,
  version                  integer not null default 1,
  created_at               timestamptz not null default now(),
  created_by               uuid references public.profiles(id),
  updated_at               timestamptz not null default now()
);
create index if not exists training_modules_curriculum_idx
  on public.training_modules(curriculum_id, position);

-- ── lessons ─────────────────────────────────────────────────
create table if not exists public.training_lessons (
  id                   uuid primary key default gen_random_uuid(),
  module_id            uuid not null references public.training_modules(id) on delete cascade,
  position             integer not null default 0,
  type                 text not null check (type in ('video','audio','guide','acknowledgement')),
  is_primary_modality  boolean not null default false,
  title                text not null,
  video_url            text,
  audio_path           text,
  guide_markdown       text,
  ack_text             text,
  ack_requires_signature boolean not null default false,
  est_minutes          integer,
  language             text not null default 'en',
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists training_lessons_module_idx
  on public.training_lessons(module_id, position);

-- ── exams (1:1 with module) ─────────────────────────────────
create table if not exists public.training_exams (
  id                  uuid primary key default gen_random_uuid(),
  module_id           uuid not null unique references public.training_modules(id) on delete cascade,
  pass_pct            integer not null default 80 check (pass_pct between 1 and 100),
  draw_count          integer not null default 10 check (draw_count >= 1),
  attempts_before_alert integer not null default 3,
  time_limit_seconds  integer,
  show_answers_policy text not null default 'after_pass'
                        check (show_answers_policy in ('after_pass','always','never')),
  version             integer not null default 1,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

-- ── exam questions (item bank; correct_key is admin-only) ───
create table if not exists public.training_exam_questions (
  id          uuid primary key default gen_random_uuid(),
  exam_id     uuid not null references public.training_exams(id) on delete cascade,
  position    integer not null default 0,
  stem        text not null,
  options     jsonb not null default '[]'::jsonb,   -- [{ "key":"A", "text":"…" }, …]
  correct_key text not null,
  explanation text,
  language    text not null default 'en',
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists training_exam_questions_exam_idx
  on public.training_exam_questions(exam_id, position);

-- ── updated_at triggers ─────────────────────────────────────
create trigger trg_training_curricula_touch before update on public.training_curricula
  for each row execute function public.touch_updated_at();
create trigger trg_training_modules_touch before update on public.training_modules
  for each row execute function public.touch_updated_at();
create trigger trg_training_lessons_touch before update on public.training_lessons
  for each row execute function public.touch_updated_at();
create trigger trg_training_exams_touch before update on public.training_exams
  for each row execute function public.touch_updated_at();
create trigger trg_training_exam_questions_touch before update on public.training_exam_questions
  for each row execute function public.touch_updated_at();

-- ── GRANTs (mandatory) ──────────────────────────────────────
grant select, insert, update, delete on public.training_curricula      to authenticated;
grant select, insert, update, delete on public.training_modules        to authenticated;
grant select, insert, update, delete on public.training_lessons        to authenticated;
grant select, insert, update, delete on public.training_exams          to authenticated;
grant select, insert, update, delete on public.training_exam_questions to authenticated;
grant all on public.training_curricula      to service_role;
grant all on public.training_modules        to service_role;
grant all on public.training_lessons        to service_role;
grant all on public.training_exams          to service_role;
grant all on public.training_exam_questions to service_role;

-- ── RLS (admin-only in Plan 1) ──────────────────────────────
alter table public.training_curricula      enable row level security;
alter table public.training_modules        enable row level security;
alter table public.training_lessons        enable row level security;
alter table public.training_exams          enable row level security;
alter table public.training_exam_questions enable row level security;

-- helper predicate inlined per-table (no shared fn, matches repo style)
-- curricula
create policy training_curricula_all on public.training_curricula
  for all to authenticated
  using ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]))
  with check ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));
-- modules
create policy training_modules_all on public.training_modules
  for all to authenticated
  using ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]))
  with check ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));
-- lessons
create policy training_lessons_all on public.training_lessons
  for all to authenticated
  using ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]))
  with check ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));
-- exams
create policy training_exams_all on public.training_exams
  for all to authenticated
  using ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]))
  with check ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));
-- exam questions
create policy training_exam_questions_all on public.training_exam_questions
  for all to authenticated
  using ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]))
  with check ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));

-- ── storage bucket (private; admin-only in Plan 1) ──────────
insert into storage.buckets (id, name, public)
values ('training-content','training-content', false)
on conflict (id) do nothing;

drop policy if exists training_content_select on storage.objects;
create policy training_content_select on storage.objects for select to authenticated
  using (bucket_id='training-content' and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));
drop policy if exists training_content_insert on storage.objects;
create policy training_content_insert on storage.objects for insert to authenticated
  with check (bucket_id='training-content' and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));
drop policy if exists training_content_delete on storage.objects;
create policy training_content_delete on storage.objects for delete to authenticated
  using (bucket_id='training-content' and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));

-- ── seed: default curriculum ────────────────────────────────
insert into public.training_curricula (key, name, description, applies_to, is_default)
values ('new_guard_onboarding','New Guard Onboarding','Default onboarding path for new guards.','new_guard', true)
on conflict (key) do nothing;
