-- 20260610120000_v_training_required_complete.sql
-- Per-employee training completion + progress for the default curriculum.
-- Mirrors lib/training/portal-progress.ts:computeCurriculumProgress EXACTLY:
--   step accounting per required+published module =
--     (# lessons)  +  (# signature-required ack lessons)  +  (1 if module has an exam)
--   a step is "done" when: lesson completed / ack row exists / a passing attempt exists.
-- security_invoker = true → base-table RLS applies (Supabase advisor 0010); anon revoked.
-- The dashboard loader scopes by detachment via the service-role client, not via this view's RLS.

create or replace view public.v_training_required_complete
with (security_invoker = true) as
with curr as (
  select id as curriculum_id
  from public.training_curricula
  where is_default = true and active = true
  limit 1
),
-- required published modules of the default curriculum
req_mod as (
  select m.id as module_id, m.curriculum_id
  from public.training_modules m
  join curr c on c.curriculum_id = m.curriculum_id
  where m.status = 'published' and m.is_required = true
),
-- per (employee, module) step totals + done counts
per_emp_mod as (
  select
    e.employee_id,
    rm.module_id,
    -- totals (constant per module, independent of employee)
    (select count(*) from public.training_lessons l where l.module_id = rm.module_id)                                              as lessons_total,
    (select count(*) from public.training_lessons l where l.module_id = rm.module_id
                       and l.type = 'acknowledgement' and l.ack_requires_signature = true)                                         as acks_total,
    (select count(*) from public.training_exams x where x.module_id = rm.module_id)                                                as has_exam,  -- 0 or 1 (module_id is UNIQUE on exams)
    -- done (per employee)
    (select count(*) from public.training_lessons l
       join public.training_lesson_progress lp on lp.lesson_id = l.id and lp.employee_id = e.employee_id and lp.status = 'completed'
       where l.module_id = rm.module_id)                                                                                          as lessons_done,
    (select count(*) from public.training_lessons l
       join public.training_acknowledgements ta on ta.lesson_id = l.id and ta.employee_id = e.employee_id
       where l.module_id = rm.module_id and l.type = 'acknowledgement' and l.ack_requires_signature = true)                       as acks_done,
    (select case when exists (
        select 1 from public.training_exams x
          join public.training_exam_attempts att on att.exam_id = x.id and att.employee_id = e.employee_id and att.passed = true
        where x.module_id = rm.module_id) then 1 else 0 end)                                                                      as exam_done
  from (select distinct employee_id from public.training_enrollments) e
  cross join req_mod rm
),
per_emp_mod_calc as (
  select
    employee_id, module_id,
    (lessons_total + acks_total + has_exam)                  as steps_total,
    (lessons_done + acks_done + exam_done)                   as steps_done,
    case
      when (lessons_total + acks_total + has_exam) = 0 then 1
      when (lessons_done + acks_done + exam_done) = (lessons_total + acks_total + has_exam) then 1
      else 0
    end                                                      as module_complete
  from per_emp_mod
),
agg as (
  select
    employee_id,
    count(*)                                                 as required_modules_total,
    sum(module_complete)                                     as required_modules_complete,
    sum(steps_total)                                         as required_steps_total,
    sum(steps_done)                                          as required_steps_done,
    bool_and(module_complete = 1)                            as required_complete
  from per_emp_mod_calc
  group by employee_id
),
last_act as (
  select employee_id, max(ts) as last_activity_at from (
    select employee_id, last_activity_at as ts from public.training_lesson_progress
    union all
    select employee_id, ack_at            as ts from public.training_acknowledgements
    union all
    select employee_id, coalesce(submitted_at, started_at) as ts from public.training_exam_attempts
  ) u
  group by employee_id
)
select
  en.employee_id,
  en.curriculum_id,
  en.status                                                   as enrollment_status,
  en.assigned_at,
  en.completed_at,
  e.detachment_id,
  coalesce(a.required_modules_total, 0)                       as required_modules_total,
  coalesce(a.required_modules_complete, 0)                    as required_modules_complete,
  coalesce(a.required_steps_total, 0)                         as required_steps_total,
  coalesce(a.required_steps_done, 0)                          as required_steps_done,
  case when coalesce(a.required_steps_total, 0) = 0 then 100
       else round(coalesce(a.required_steps_done,0)::numeric / a.required_steps_total * 100)::int end as overall_pct,
  -- no required modules published yet ⇒ vacuously complete (matches TS: required.every() over [] === true)
  coalesce(a.required_complete, true)                         as required_complete,
  la.last_activity_at
from public.training_enrollments en
join public.employees e on e.id = en.employee_id
left join agg a       on a.employee_id = en.employee_id
left join last_act la on la.employee_id = en.employee_id;

revoke all on public.v_training_required_complete from anon;
grant select on public.v_training_required_complete to authenticated, service_role;

comment on view public.v_training_required_complete is
  'Per-enrolled-employee training completion + progress for the default curriculum. Mirrors lib/training/portal-progress.ts. SECURITY INVOKER; anon revoked.';
