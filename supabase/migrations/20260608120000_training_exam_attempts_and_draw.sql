-- supabase/migrations/20260608120000_training_exam_attempts_and_draw.sql
-- Guard Onboarding LMS — Plan 3: exam attempts + the SECURITY DEFINER draw RPC.
-- correct_key NEVER leaves the server: the draw RPC omits it; scoring reads it
-- via service-role in a server action. Guards still have NO direct read on
-- training_exam_questions (Plan 2 left that intentionally blocked).

-- ── attempts (one frozen row per draw) ──────────────────────
create table if not exists public.training_exam_attempts (
  id                 uuid primary key default gen_random_uuid(),
  employee_id        uuid not null references public.employees(id) on delete cascade,
  exam_id            uuid not null references public.training_exams(id) on delete cascade,
  exam_version       integer not null,
  drawn_question_ids jsonb not null default '[]'::jsonb,   -- ordered [uuid,…] as presented
  answers            jsonb not null default '{}'::jsonb,    -- { question_id: chosen_option_key }
  score_pct          integer,                                -- null until submitted
  passed             boolean,                                -- null until submitted
  started_at         timestamptz not null default now(),
  submitted_at       timestamptz,
  time_taken_seconds integer,
  kiosk_session_id   uuid,                                   -- Plan 4 (kiosk)
  supervised_by      uuid references public.profiles(id),    -- Plan 4 (kiosk)
  created_at         timestamptz not null default now()
);
create index if not exists training_exam_attempts_employee_exam_idx
  on public.training_exam_attempts(employee_id, exam_id);
create index if not exists training_exam_attempts_employee_passed_idx
  on public.training_exam_attempts(employee_id) where passed;

-- ── GRANTs (mandatory) ──────────────────────────────────────
grant select, insert, update, delete on public.training_exam_attempts to authenticated;
grant all on public.training_exam_attempts to service_role;

-- ── RLS: guard reads OWN attempts; admins all. No guard INSERT/UPDATE policy —
--    rows are written only by the SECURITY DEFINER draw RPC + the service-role
--    scoring action (both bypass RLS). ───────────────────────
alter table public.training_exam_attempts enable row level security;

create policy training_exam_attempts_guard_read on public.training_exam_attempts
  for select to authenticated
  using ((select public.is_active_user()) and public.is_my_employee(employee_id));

create policy training_exam_attempts_admin_all on public.training_exam_attempts
  for all to authenticated
  using ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]))
  with check ((select public.is_active_user()) and exists (select 1 from public.profiles p
          where p.id=(select auth.uid()) and p.roles && array['admin']::text[]));

-- ── draw RPC: random N active questions, options shuffled, correct_key omitted.
--    Runs as definer so it can read training_exam_questions + insert the attempt;
--    it derives the caller's employee from auth.uid() (self-service draw — kiosk
--    on-behalf is Plan 4). ─────────────────────────────────────
create or replace function public.draw_training_exam(p_exam_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_employee  uuid;
  v_module    uuid;
  v_status    text;
  v_version   integer;
  v_draw      integer;
  v_limit     integer;
  v_questions jsonb;
  v_drawn_ids jsonb;
  v_attempt   uuid;
begin
  -- caller's employee (matches is_my_employee's linkage rule)
  select e.id into v_employee
  from public.employees e
  where e.user_id = (select auth.uid())
     or e.linked_user_ids @> array[(select auth.uid())]::uuid[]
  limit 1;
  if v_employee is null then
    raise exception 'no_employee' using errcode = '42501';
  end if;

  -- exam must belong to a published module
  select x.module_id, m.status, x.version, x.draw_count, x.time_limit_seconds
    into v_module, v_status, v_version, v_draw, v_limit
  from public.training_exams x
  join public.training_modules m on m.id = x.module_id
  where x.id = p_exam_id;
  if v_module is null or v_status is distinct from 'published' then
    raise exception 'exam_unavailable' using errcode = '42501';
  end if;

  -- random draw, stable presentation order, options shuffled, NO correct_key
  with picked as (
    select q.id, q.stem, q.options, q.language
    from public.training_exam_questions q
    where q.exam_id = p_exam_id and q.active
    order by random()
    limit greatest(coalesce(v_draw, 1), 1)
  ),
  ordered as (
    select p.*, row_number() over () as ord from picked p
  ),
  shaped as (
    select o.ord, o.id, o.stem, o.language,
           (select coalesce(jsonb_agg(opt order by random()), '[]'::jsonb)
              from jsonb_array_elements(o.options) opt) as options
    from ordered o
  )
  select
    coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id, 'stem', s.stem, 'language', s.language, 'options', s.options
    ) order by s.ord), '[]'::jsonb),
    coalesce(jsonb_agg(s.id order by s.ord), '[]'::jsonb)
  into v_questions, v_drawn_ids
  from shaped s;

  if jsonb_array_length(v_drawn_ids) = 0 then
    raise exception 'no_questions' using errcode = '42501';
  end if;

  insert into public.training_exam_attempts
    (employee_id, exam_id, exam_version, drawn_question_ids, started_at)
  values (v_employee, p_exam_id, v_version, v_drawn_ids, now())
  returning id into v_attempt;

  return jsonb_build_object(
    'attempt_id', v_attempt,
    'time_limit_seconds', v_limit,
    'questions', v_questions
  );
end;
$$;

revoke all on function public.draw_training_exam(uuid) from public, anon;
grant execute on function public.draw_training_exam(uuid) to authenticated, service_role;

-- ── notification-registry seeds (legacy routing: route_via_registry=false →
--    notifyAdmins broadcasts to admins, notifySupervisors resolves supervisors) ──
insert into public.notification_registry
  (source, key, label, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
values
  ('supervisor','training.exam_failed_final','Guard failed an exam (final attempt)','Onboarding & Training','high',true,true,'{in_app}',false,
    '[{"t":"detachment_supervisor"}]'::jsonb,false,'2026-06-07'),
  ('admin','training.exam_failed_final','Guard failed an exam (final attempt)','Onboarding & Training','high',true,true,'{in_app,email}',false,
    '[{"t":"class_admin","c":"training"},{"t":"class_admin","c":"human-resources"}]'::jsonb,false,'2026-06-07')
on conflict (source, key) do nothing;
