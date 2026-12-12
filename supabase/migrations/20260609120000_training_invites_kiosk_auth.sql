-- supabase/migrations/20260609120000_training_invites_kiosk_auth.sql
-- Guard Onboarding LMS — Plan 4: passwordless invites + office kiosk.
--   * training_invites        — one-time, hashed, short-lived invite tokens
--   * training_kiosk_sessions — a training officer running a guard's training
--   * FK: training_exam_attempts.kiosk_session_id → training_kiosk_sessions
--   * draw_training_exam_kiosk() — like draw_training_exam but the target
--     employee is explicit and validated against the caller's OPEN session;
--     the attempt is stamped kiosk_session_id + supervised_by = the operator.
-- Auto-link reuses link_profile_via_guard_code() from app code (no new SQL).

-- ── training_invites ────────────────────────────────────────
create table if not exists public.training_invites (
  id          uuid primary key default gen_random_uuid(),
  employee_id uuid not null references public.employees(id) on delete cascade,
  channel     text not null default 'email' check (channel in ('email','sms')),
  token_hash  text not null,
  sent_to     text,
  sent_at     timestamptz not null default now(),
  expires_at  timestamptz not null,
  consumed_at timestamptz,
  invited_by  uuid references public.profiles(id),
  created_at  timestamptz not null default now()
);
create unique index if not exists training_invites_token_hash_key
  on public.training_invites(token_hash);
create index if not exists training_invites_employee_idx
  on public.training_invites(employee_id);

-- ── training_kiosk_sessions ─────────────────────────────────
create table if not exists public.training_kiosk_sessions (
  id               uuid primary key default gen_random_uuid(),
  operator_user_id uuid not null references public.profiles(id),
  employee_id      uuid not null references public.employees(id) on delete cascade,
  started_at       timestamptz not null default now(),
  ended_at         timestamptz,
  exam_supervised  boolean not null default false,
  created_at       timestamptz not null default now()
);
create index if not exists training_kiosk_sessions_operator_open_idx
  on public.training_kiosk_sessions(operator_user_id) where ended_at is null;
create index if not exists training_kiosk_sessions_employee_idx
  on public.training_kiosk_sessions(employee_id);

-- now that the table exists, wire the Plan-3 placeholder FK
alter table public.training_exam_attempts
  drop constraint if exists training_exam_attempts_kiosk_session_id_fkey;
alter table public.training_exam_attempts
  add constraint training_exam_attempts_kiosk_session_id_fkey
  foreign key (kiosk_session_id) references public.training_kiosk_sessions(id) on delete set null;

-- ── GRANTs (mandatory; no anon) ─────────────────────────────
grant select, insert, update, delete on public.training_invites        to authenticated;
grant all                            on public.training_invites        to service_role;
grant select, insert, update, delete on public.training_kiosk_sessions to authenticated;
grant all                            on public.training_kiosk_sessions to service_role;

-- ── RLS ─────────────────────────────────────────────────────
alter table public.training_invites enable row level security;
create policy training_invites_admin_all on public.training_invites
  for all to authenticated
  using ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]))
  with check ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));

alter table public.training_kiosk_sessions enable row level security;
create policy training_kiosk_sessions_admin_all on public.training_kiosk_sessions
  for all to authenticated
  using ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]))
  with check ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));

-- ── draw_training_exam_kiosk ────────────────────────────────
create or replace function public.draw_training_exam_kiosk(
  p_exam_id          uuid,
  p_employee_id      uuid,
  p_kiosk_session_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_operator  uuid := (select auth.uid());
  v_module    uuid;
  v_status    text;
  v_version   integer;
  v_draw      integer;
  v_limit     integer;
  v_questions jsonb;
  v_drawn_ids jsonb;
  v_attempt   uuid;
begin
  if v_operator is null then
    raise exception 'no_operator' using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.training_kiosk_sessions k
    where k.id = p_kiosk_session_id
      and k.operator_user_id = v_operator
      and k.employee_id = p_employee_id
      and k.ended_at is null
  ) then
    raise exception 'bad_session' using errcode = '42501';
  end if;

  select x.module_id, m.status, x.version, x.draw_count, x.time_limit_seconds
    into v_module, v_status, v_version, v_draw, v_limit
  from public.training_exams x
  join public.training_modules m on m.id = x.module_id
  where x.id = p_exam_id;
  if v_module is null or v_status is distinct from 'published' then
    raise exception 'exam_unavailable' using errcode = '42501';
  end if;

  with picked as (
    select q.id, q.stem, q.options, q.language
    from public.training_exam_questions q
    where q.exam_id = p_exam_id and q.active
    order by random()
    limit greatest(coalesce(v_draw, 1), 1)
  ),
  ordered as (select p.*, row_number() over () as ord from picked p),
  shaped as (
    select o.ord, o.id, o.stem, o.language,
           (select coalesce(jsonb_agg(opt order by random()), '[]'::jsonb)
              from jsonb_array_elements(o.options) opt) as options
    from ordered o
  )
  select
    coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id, 'stem', s.stem, 'language', s.language, 'options', s.options) order by s.ord), '[]'::jsonb),
    coalesce(jsonb_agg(s.id order by s.ord), '[]'::jsonb)
  into v_questions, v_drawn_ids
  from shaped s;

  if jsonb_array_length(v_drawn_ids) = 0 then
    raise exception 'no_questions' using errcode = '42501';
  end if;

  insert into public.training_exam_attempts
    (employee_id, exam_id, exam_version, drawn_question_ids, started_at,
     kiosk_session_id, supervised_by)
  values (p_employee_id, p_exam_id, v_version, v_drawn_ids, now(),
          p_kiosk_session_id, v_operator)
  returning id into v_attempt;

  update public.training_kiosk_sessions set exam_supervised = true where id = p_kiosk_session_id;

  return jsonb_build_object(
    'attempt_id', v_attempt,
    'time_limit_seconds', v_limit,
    'questions', v_questions);
end;
$$;

revoke all on function public.draw_training_exam_kiosk(uuid, uuid, uuid) from public, anon;
grant execute on function public.draw_training_exam_kiosk(uuid, uuid, uuid) to authenticated, service_role;

-- ── notification-registry seed ──────────────────────────────
insert into public.notification_registry
  (source, key, label, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','training.invite_sent','Training invite sent','Onboarding & Training','low',false,true,'{in_app}',false,
    '[{"t":"class_admin","c":"training"},{"t":"class_admin","c":"human-resources"}]'::jsonb,false,'2026-06-09')
on conflict (source, key) do nothing;
