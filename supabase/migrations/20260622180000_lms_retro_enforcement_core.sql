-- PR4a — LMS Retro Enforcement core schema (additive). Adds per-curriculum
-- enforcement, retro settings, a (curriculum,detachment) exemptions table, and
-- extends training_gate_inputs() with a `retro jsonb` column (single round-trip).

-- 1. Per-curriculum enforcement flag.
alter table training_curricula
  add column if not exists retro_enforced boolean not null default false;

-- 2. Settings — ship soft, grace 14. on-conflict-do-nothing = inert re-apply.
insert into app_settings (key, value) values
  ('training.retro_enforcement_mode', 'soft'),
  ('training.retro_grace_days', '14')
on conflict (key) do nothing;
-- training.retro_enforcement_scheduled_hard_at is intentionally NOT seeded (PR4b writes it).

-- 3. Per-(curriculum, detachment) exemptions. The gate filters these from day one;
--    the management UI lands in PR4b. RLS on with NO authenticated policy: every
--    read is via the SECURITY DEFINER RPC or the service-role admin client, and
--    every write is service-role — no authenticated client touches it directly.
create table if not exists training_retro_exemptions (
  id            uuid primary key default gen_random_uuid(),
  curriculum_id uuid not null references training_curricula(id) on delete cascade,
  detachment_id uuid not null references detachments(id) on delete cascade,
  reason        text,
  created_by    uuid,
  created_at    timestamptz not null default now(),
  unique (curriculum_id, detachment_id)
);
alter table training_retro_exemptions enable row level security;
grant select, insert, update, delete on training_retro_exemptions to authenticated;
grant all on training_retro_exemptions to service_role;

-- 4. Extend training_gate_inputs() with `retro jsonb`. Adding an output column
--    changes the RETURNS TABLE shape, which CREATE OR REPLACE cannot do — DROP first.
drop function if exists public.training_gate_inputs();
create function public.training_gate_inputs()
returns table (
  gate_mode text,
  soft_deadline_days int,
  employee_type text,
  employee_status text,
  default_enrollment_status text,
  default_enrollment_assigned_at timestamptz,
  has_published_required boolean,
  retro jsonb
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
  v_emp_det uuid;
  v_retro_mode text;
  v_grace int;
begin
  gate_mode := coalesce((select value from app_settings where key='training.gate_mode'),'soft');
  soft_deadline_days := coalesce((select value::int from app_settings where key='training.soft_deadline_days'),14);
  v_retro_mode := coalesce((select value from app_settings where key='training.retro_enforcement_mode'),'soft');
  v_grace := coalesce((select value::int from app_settings where key='training.retro_grace_days'),14);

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
end $$;

grant execute on function public.training_gate_inputs() to authenticated;
