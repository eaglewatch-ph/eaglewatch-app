-- Plan 6 (LMS completion gate). Seeds the gate-mode setting and creates two
-- SECURITY DEFINER RPCs that return the raw inputs for the pure evaluateGate()
-- decision (the gate logic itself lives in lib/training/gate.ts — the SQL never
-- re-implements the decision). No new table.

-- 1. Ship default: soft. on-conflict-do-nothing so re-applies are inert.
insert into app_settings (key, value)
values ('training.gate_mode', 'soft')
on conflict (key) do nothing;

-- 2. Per-user gate inputs (one round-trip). Resolves the employee via user_id
--    first, then linked_user_ids (mirrors lib/auth.ts:findEmployeeIdForUser).
create or replace function public.training_gate_inputs()
returns table (
  gate_mode text,
  soft_deadline_days int,
  employee_type text,
  employee_status text,
  default_enrollment_status text,
  default_enrollment_assigned_at timestamptz,
  has_published_required boolean
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_emp uuid;
  v_emp_type text;
  v_emp_status text;
begin
  gate_mode := coalesce(
    (select value from app_settings where key = 'training.gate_mode'), 'soft');
  soft_deadline_days := coalesce(
    (select value::int from app_settings where key = 'training.soft_deadline_days'), 14);

  -- Prefer the primary (user_id) match; fall back to a linked alias account.
  select e.id, e.employee_type, e.status
    into v_emp, v_emp_type, v_emp_status
  from employees e
  where e.user_id = auth.uid()
     or e.linked_user_ids @> array[auth.uid()]
  order by (e.user_id = auth.uid()) desc
  limit 1;

  employee_type := v_emp_type;
  employee_status := v_emp_status;

  if v_emp is not null then
    select te.status, te.assigned_at
      into default_enrollment_status, default_enrollment_assigned_at
    from training_enrollments te
    join training_curricula tc on tc.id = te.curriculum_id and tc.is_default
    where te.employee_id = v_emp
    limit 1;
  end if;

  -- Vacuous-complete safeguard: the gate is inert unless the default curriculum
  -- has at least one published+required module.
  select exists (
    select 1
    from training_modules m
    join training_curricula tc
      on tc.id = m.curriculum_id and tc.is_default and tc.active
    where m.status = 'published' and m.is_required
  ) into has_published_required;

  return next;
end $$;

grant execute on function public.training_gate_inputs() to authenticated;

-- 3. Admin settings-card counts (employee-independent aggregate). Returns the
--    in-process cohort still incomplete (would be LOCKED in hard mode), the
--    deployed cohort still incomplete (soft nudge only in v1), and whether any
--    required module is published (drives the inert warning).
create or replace function public.training_gate_incomplete_counts()
returns table (
  in_process_incomplete int,
  deployed_incomplete int,
  has_published_required boolean
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
    count(*) filter (where e.status in ('new_guard','for_interview','for_ojt'))::int,
    count(*) filter (where e.status in ('on_duty','borrowed'))::int,
    exists (
      select 1
      from training_modules m
      join training_curricula tc
        on tc.id = m.curriculum_id and tc.is_default and tc.active
      where m.status = 'published' and m.is_required
    )
  from employees e
  left join training_enrollments te
    on te.employee_id = e.id
   and te.curriculum_id = (select id from training_curricula where is_default limit 1)
  where e.employee_type = 'guard'
    and e.status in ('new_guard','for_interview','for_ojt','on_duty','borrowed')
    and coalesce(te.status, '') <> 'complete';
$$;

grant execute on function public.training_gate_incomplete_counts() to authenticated;
