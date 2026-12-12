-- Client exam summary — GADC (McDonald's) quarterly exam scores.
--
-- Two tables:
--   client_exam_defs   — per-client column definitions (which exams exist, their
--                        raw max/pass marks, and which in-app training exam the
--                        column mirrors). Data-driven so Foot Locker / Planet
--                        Sports can reuse the surface without a code change.
--   client_exam_scores — one row per (employee, period, exam_key): the score an
--                        SA typed in from the client's own (Google Forms) exam,
--                        plus the free-text RGM performance feedback.
--
-- The in-app side of the page is NOT stored here — it is read live from
-- training_exam_attempts (best attempt inside the quarter), so nothing can go
-- stale.

-- ── defs ─────────────────────────────────────────────────────
create table if not exists public.client_exam_defs (
  id               uuid primary key default gen_random_uuid(),
  client_id        uuid not null references public.clients(id) on delete cascade,
  exam_key         text not null,
  label            text not null,
  short_label      text,
  -- 'score' = numeric cell validated against max_score; 'text' = free-text note
  -- (the RGM Performance Feedback column).
  kind             text not null default 'score' check (kind in ('score', 'text')),
  max_score        integer,
  pass_score       integer,
  position         integer not null default 0,
  -- The in-app exam this column is compared against. Nullable: a client column
  -- may have no app counterpart (RGM feedback), and an app exam may have no
  -- client column (the GADC pre-screening exam is not on the sheet).
  training_exam_id uuid references public.training_exams(id) on delete set null,
  active           boolean not null default true,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint client_exam_defs_client_key_unique unique (client_id, exam_key),
  constraint client_exam_defs_score_bounds check (
    kind <> 'score'
    or (max_score is not null and max_score > 0
        and pass_score is not null and pass_score between 0 and max_score)
  )
);

comment on table public.client_exam_defs is
  'Per-client exam column definitions for the client exam summary surface (GADC/McDonalds v1).';

create index if not exists idx_client_exam_defs_client on public.client_exam_defs (client_id, position);

-- ── scores ───────────────────────────────────────────────────
create table if not exists public.client_exam_scores (
  id            uuid primary key default gen_random_uuid(),
  client_id     uuid not null references public.clients(id) on delete cascade,
  employee_id   uuid not null references public.employees(id) on delete cascade,
  -- The detachment the guard was posted to at encode time. Kept as a snapshot
  -- so a later transfer doesn't rewrite history on an already-signed quarter.
  detachment_id uuid references public.detachments(id) on delete set null,
  period        text not null check (period ~ '^[0-9]{4}-Q[1-4]$'),
  exam_key      text not null,
  score         integer,
  note          text,
  encoded_by    uuid references public.profiles(id) on delete set null,
  encoded_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint client_exam_scores_unique unique (employee_id, period, exam_key),
  -- An emptied cell is deleted, never stored as a blank row.
  constraint client_exam_scores_not_empty check (score is not null or note is not null),
  constraint client_exam_scores_def_fk
    foreign key (client_id, exam_key)
    references public.client_exam_defs (client_id, exam_key)
    on delete cascade
);

comment on table public.client_exam_scores is
  'SA-encoded client-side (Google Forms) exam scores + RGM feedback, one row per employee/period/exam.';

create index if not exists idx_client_exam_scores_client_period
  on public.client_exam_scores (client_id, period);
create index if not exists idx_client_exam_scores_employee_period
  on public.client_exam_scores (employee_id, period);
create index if not exists idx_client_exam_scores_detachment_period
  on public.client_exam_scores (detachment_id, period);

create trigger trg_client_exam_defs_touch before update on public.client_exam_defs
  for each row execute function public.touch_updated_at();
create trigger trg_client_exam_scores_touch before update on public.client_exam_scores
  for each row execute function public.touch_updated_at();

-- ── RLS ──────────────────────────────────────────────────────
-- Mirrors the dtr_entries policy shape: the ROLE axis lives here (sa /
-- supervisor / admin), the per-detachment SCOPE axis is enforced in the server
-- action (requireSAScope + getAccessibleDetachmentIds intersect), exactly as
-- lib/dtr-actions.ts does for DTR cells.
alter table public.client_exam_defs enable row level security;
alter table public.client_exam_scores enable row level security;

drop policy if exists "client_exam_defs: staff read" on public.client_exam_defs;
create policy "client_exam_defs: staff read" on public.client_exam_defs
  for select to authenticated
  using (
    (select public.is_active_user())
    and (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
        && array['sa'::text, 'supervisor'::text, 'admin'::text]
  );

drop policy if exists "client_exam_defs: admin write" on public.client_exam_defs;
create policy "client_exam_defs: admin write" on public.client_exam_defs
  for all to authenticated
  using (
    (select public.is_active_user())
    and (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
        @> array['admin'::text]
  )
  with check (
    (select public.is_active_user())
    and (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
        @> array['admin'::text]
  );

drop policy if exists "client_exam_scores: staff read" on public.client_exam_scores;
create policy "client_exam_scores: staff read" on public.client_exam_scores
  for select to authenticated
  using (
    (select public.is_active_user())
    and (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
        && array['sa'::text, 'supervisor'::text, 'admin'::text]
  );

drop policy if exists "client_exam_scores: staff insert" on public.client_exam_scores;
create policy "client_exam_scores: staff insert" on public.client_exam_scores
  for insert to authenticated
  with check (
    (select public.is_active_user())
    and (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
        && array['sa'::text, 'supervisor'::text, 'admin'::text]
  );

drop policy if exists "client_exam_scores: staff update" on public.client_exam_scores;
create policy "client_exam_scores: staff update" on public.client_exam_scores
  for update to authenticated
  using (
    (select public.is_active_user())
    and (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
        && array['sa'::text, 'supervisor'::text, 'admin'::text]
  )
  with check (
    (select public.is_active_user())
    and (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
        && array['sa'::text, 'supervisor'::text, 'admin'::text]
  );

drop policy if exists "client_exam_scores: staff delete" on public.client_exam_scores;
create policy "client_exam_scores: staff delete" on public.client_exam_scores
  for delete to authenticated
  using (
    (select public.is_active_user())
    and (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
        && array['sa'::text, 'supervisor'::text, 'admin'::text]
  );

-- Post-2026-10-30 Supabase no longer auto-exposes new public tables.
grant select                         on public.client_exam_defs   to authenticated;
grant all                            on public.client_exam_defs   to service_role;
grant select, insert, update, delete on public.client_exam_scores to authenticated;
grant all                            on public.client_exam_scores to service_role;

-- ── seed: GADC (McDonald's) columns ──────────────────────────
-- Ids are looked up, never hardcoded. The GADC pre-screening exam deliberately
-- has no column: it is not on the client's sheet.
do $$
declare
  v_client uuid;
begin
  select id into v_client from public.clients where name = 'McDonalds';
  if v_client is null then
    raise notice 'client_exam_defs seed: no McDonalds client row — not the production database, skipping';
    return;
  end if;

  insert into public.client_exam_defs
    (client_id, exam_key, label, short_label, kind, max_score, pass_score, position, training_exam_id)
  values
    (v_client, 'sl1', 'Security Level 1 (SL1)', 'SL1', 'score', 60, 55, 1,
      (select e.id from public.training_exams e join public.training_modules m on m.id = e.module_id
        where m.title = 'GADC Security Level 1 Training (SL1)')),
    (v_client, 'sl2', 'Security Level 2 (SL2)', 'SL2', 'score', 50, 45, 2,
      (select e.id from public.training_exams e join public.training_modules m on m.id = e.module_id
        where m.title = 'GADC Security Level 2 Training (SL2)')),
    (v_client, 'sl3', 'Security Level 3 (SL3)', 'SL3', 'score', 35, 30, 3,
      (select e.id from public.training_exams e join public.training_modules m on m.id = e.module_id
        where m.title = 'GADC Security Level 3 Training (SL3)')),
    (v_client, 'gd_assess', 'Guard Assessment', 'Gd Assess', 'score', 60, 55, 4,
      (select e.id from public.training_exams e join public.training_modules m on m.id = e.module_id
        where m.title = 'GADC Guard Assessment')),
    (v_client, 'rgm_feedback', 'RGM Performance Feedback', 'RGM Feedback', 'text', null, null, 5, null)
  on conflict (client_id, exam_key) do nothing;
end $$;
