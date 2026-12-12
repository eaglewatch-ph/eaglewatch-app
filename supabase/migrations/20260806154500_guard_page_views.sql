-- Guard portal page-view instrumentation (funnel spec §1, backlog #18).
-- Daily grain: one row per (user, page, PHT day) — bounded growth, and exactly
-- the granularity per-cycle reach math needs. History is never overwritten, so
-- every past nudge cycle stays re-computable.
create table public.guard_page_views (
  user_id    uuid not null references public.profiles(id) on delete cascade,
  page_key   text not null,
  view_date  date not null,           -- PHT calendar date (app-supplied)
  created_at timestamptz not null default now(),
  primary key (user_id, page_key, view_date)
);

alter table public.guard_page_views enable row level security;

-- A signed-in user records their own views; nobody edits or deletes.
create policy guard_page_views_insert_own on public.guard_page_views
  for insert to authenticated with check (user_id = (select auth.uid()));

-- Admins read for the funnel panel (matches the app-wide roles-array gate).
create policy guard_page_views_select_admin on public.guard_page_views
  for select to authenticated using (
    exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.roles @> array['admin']::text[]
    )
  );

-- 2026-10-30 GRANT rule: new public tables need explicit grants.
grant select, insert on public.guard_page_views to authenticated;
grant all on public.guard_page_views to service_role;
