-- Perf (Tier 1): training_gate_inputs() opened with FOUR separate scalar
-- subselects against app_settings (gate_mode, soft_deadline_days,
-- retro_enforcement_mode, retro_grace_days). This function runs in middleware
-- on every gated dashboard request, so those were 4 index probes where 1 does.
-- Collapse them into one `key IN (...)` read with FILTERed aggregates.
--
-- Everything else is verbatim from the LIVE definition (pg_get_functiondef,
-- 2026-08-06) — same defaults, same employee/enrollment/retro logic, same
-- SECURITY DEFINER + search_path.

CREATE OR REPLACE FUNCTION public.training_gate_inputs()
 RETURNS TABLE(gate_mode text, soft_deadline_days integer, employee_type text, employee_status text, default_enrollment_status text, default_enrollment_assigned_at timestamp with time zone, has_published_required boolean, retro jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_emp uuid;
  v_emp_type text;
  v_emp_status text;
  v_emp_det uuid;
  v_retro_mode text;
  v_grace int;
begin
  -- One read for all four training.* settings (was 4 scalar subselects).
  -- max() over ≤1 row per key = that row's value; missing key → NULL → default.
  select
    coalesce(max(s.value) filter (where s.key = 'training.gate_mode'), 'soft'),
    coalesce((max(s.value) filter (where s.key = 'training.soft_deadline_days'))::int, 14),
    coalesce(max(s.value) filter (where s.key = 'training.retro_enforcement_mode'), 'soft'),
    coalesce((max(s.value) filter (where s.key = 'training.retro_grace_days'))::int, 14)
    into gate_mode, soft_deadline_days, v_retro_mode, v_grace
  from app_settings s
  where s.key in (
    'training.gate_mode',
    'training.soft_deadline_days',
    'training.retro_enforcement_mode',
    'training.retro_grace_days');

  select e.id, e.employee_type, e.status, e.detachment_id
    into v_emp, v_emp_type, v_emp_status, v_emp_det
  from employees e
  where e.user_id = auth.uid() or e.linked_user_ids @> array[auth.uid()]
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

  select exists (
    select 1 from training_modules m
    join training_curricula tc on tc.id = m.curriculum_id and tc.is_default and tc.active
    where m.status='published' and m.is_required
  ) into has_published_required;

  -- Retro facts — only when enforcement is on AND the user is a guard. Heavy join
  -- skipped on the OFF hot-path. Raw facts only; evaluateRetroGate does the deciding.
  if v_retro_mode <> 'off' and v_emp is not null and v_emp_type = 'guard' then
    retro := jsonb_build_object(
      'mode', v_retro_mode,
      'grace_days', v_grace,
      'curricula', coalesce((
        select jsonb_agg(jsonb_build_object(
          'curriculum_id', te.curriculum_id,
          'curriculum_name', tc.name,
          'enrollment_complete', (te.status = 'complete'),
          'enrollment_assigned_at', te.assigned_at,
          'modules', coalesce((
            select jsonb_agg(jsonb_build_object(
              'completed_at', mc.completed_at,
              'interval_value', m.refresher_interval_value,
              'interval_unit', m.refresher_interval_unit))
            from training_modules m
            join training_module_completions mc
              on mc.module_id = m.id and mc.employee_id = v_emp
             and mc.superseded_at is null and mc.completed_at is not null
            where m.curriculum_id = te.curriculum_id
              and m.status = 'published' and m.is_required
              and m.refresher_interval_value is not null
          ), '[]'::jsonb)
        ))
        from training_enrollments te
        join training_curricula tc on tc.id = te.curriculum_id and tc.retro_enforced and tc.active
        where te.employee_id = v_emp
          and not exists (
            select 1 from training_retro_exemptions x
            where x.curriculum_id = te.curriculum_id and x.detachment_id = v_emp_det)
      ), '[]'::jsonb)
    );
  else
    retro := null;
  end if;

  return next;
end $function$;
