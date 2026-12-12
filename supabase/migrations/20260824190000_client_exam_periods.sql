-- Which quarters the client exam summary offers.
--
-- Was a hardcoded list in lib/client-exams/periods.ts, so opening a new quarter
-- needed a deploy. This makes it data: an admin flips a row and the tab appears.
--
-- Per client, because each client runs its own exam calendar — GADC sits
-- McDonald's exams quarterly, and a second client adopting the surface should
-- not inherit McDonald's open quarters.
--
-- Absence means CLOSED: the page only ever offers rows that exist here with
-- is_open = true. The code keeps a hardcoded fallback for the case where this
-- table is empty or unreadable, so the page can never render zero quarters.

create table if not exists public.client_exam_periods (
  id          uuid primary key default gen_random_uuid(),
  client_id   uuid not null references public.clients(id) on delete cascade,
  period      text not null check (period ~ '^[0-9]{4}-Q[1-4]$'),
  -- Closing a quarter hides its tab and refuses new encoding. It never touches
  -- client_exam_scores — the rows stay, and reopening the quarter shows them.
  is_open     boolean not null default true,
  -- Who last flipped it, for the audit trail on a surface SAs cannot edit.
  updated_by  uuid references public.profiles(id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint client_exam_periods_unique unique (client_id, period)
);

comment on table public.client_exam_periods is
  'Quarters the client exam summary offers per client. is_open=false hides the tab and closes encoding; scores are never deleted.';

create index if not exists idx_client_exam_periods_client_open
  on public.client_exam_periods (client_id, is_open, period);

-- Dropped first so the file stays replayable: the table already exists on prod
-- (applied ahead of the merge), and a bare CREATE TRIGGER would fail there.
drop trigger if exists trg_client_exam_periods_touch on public.client_exam_periods;
create trigger trg_client_exam_periods_touch before update on public.client_exam_periods
  for each row execute function public.touch_updated_at();

-- ── RLS ──────────────────────────────────────────────────────
-- Same shape as client_exam_defs: every staff reader may see which quarters are
-- open (the tab strip needs it), only admins may change them.
alter table public.client_exam_periods enable row level security;

drop policy if exists "client_exam_periods: staff read" on public.client_exam_periods;
create policy "client_exam_periods: staff read" on public.client_exam_periods
  for select to authenticated
  using (
    (select public.is_active_user())
    and (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
        && array['sa'::text, 'supervisor'::text, 'admin'::text]
  );

drop policy if exists "client_exam_periods: admin write" on public.client_exam_periods;
create policy "client_exam_periods: admin write" on public.client_exam_periods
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

-- Post-2026-10-30 Supabase no longer auto-exposes new public tables.
grant select, insert, update, delete on public.client_exam_periods to authenticated;
grant all                            on public.client_exam_periods to service_role;

-- ── seed ─────────────────────────────────────────────────────
-- 2026-Q2 is the only quarter GADC has ever encoded, and the only one the
-- hardcoded list offered. Seeding it keeps the live page identical the moment
-- this lands, with the table now in charge.
do $$
declare
  v_client uuid;
begin
  select id into v_client from public.clients where name = 'McDonalds';
  if v_client is null then
    raise notice 'client_exam_periods seed: no McDonalds client row — not the production database, skipping';
    return;
  end if;

  insert into public.client_exam_periods (client_id, period, is_open)
  values (v_client, '2026-Q2', true)
  on conflict (client_id, period) do nothing;
end $$;
