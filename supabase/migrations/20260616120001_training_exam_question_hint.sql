-- supabase/migrations/20260616120000_training_exam_question_hint.sql
-- Guard Onboarding LMS — per-question HINT.
--   * adds training_exam_questions.hint (advisory guidance shown during the exam)
--   * recreates BOTH SECURITY DEFINER draw RPCs to return `hint` alongside the
--     stem/options. correct_key STILL never leaves the server (hard rule) — only
--     `hint` is added to the drawn payload; scoring keeps reading correct_key via
--     service-role in a server action.
-- No new tables / no RLS changes / no grant changes.

alter table public.training_exam_questions
  add column if not exists hint text;

-- ── draw_training_exam: self-service draw (caller = the guard) ───────────────
-- Recreated verbatim from 20260608120000 + `hint` threaded through the CTEs and
-- into the per-question jsonb. correct_key remains omitted by construction.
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
    select q.id, q.stem, q.options, q.language, q.hint
    from public.training_exam_questions q
    where q.exam_id = p_exam_id and q.active
    order by random()
    limit greatest(coalesce(v_draw, 1), 1)
  ),
  ordered as (
    select p.*, row_number() over () as ord from picked p
  ),
  shaped as (
    select o.ord, o.id, o.stem, o.language, o.hint,
           (select coalesce(jsonb_agg(opt order by random()), '[]'::jsonb)
              from jsonb_array_elements(o.options) opt) as options
    from ordered o
  )
  select
    coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id, 'stem', s.stem, 'language', s.language, 'options', s.options, 'hint', s.hint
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

-- ── draw_training_exam_kiosk: on-behalf draw (caller = the training officer) ──
-- Recreated verbatim from 20260609120000 + `hint` threaded through, same as above.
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
    select q.id, q.stem, q.options, q.language, q.hint
    from public.training_exam_questions q
    where q.exam_id = p_exam_id and q.active
    order by random()
    limit greatest(coalesce(v_draw, 1), 1)
  ),
  ordered as (select p.*, row_number() over () as ord from picked p),
  shaped as (
    select o.ord, o.id, o.stem, o.language, o.hint,
           (select coalesce(jsonb_agg(opt order by random()), '[]'::jsonb)
              from jsonb_array_elements(o.options) opt) as options
    from ordered o
  )
  select
    coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id, 'stem', s.stem, 'language', s.language, 'options', s.options, 'hint', s.hint) order by s.ord), '[]'::jsonb),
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
