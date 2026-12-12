-- Admin training access: a hidden, training-only employee identity for admins.
-- New status 'office_staff' + employee_type 'office'. Contained centrally so it
-- never appears in operational rosters/counts. See
-- docs/superpowers/specs/2026-07-10-admin-training-access-design.md

-- 1) Allow the new status value.
alter table public.employees drop constraint employees_status_check;
alter table public.employees add constraint employees_status_check check (
  status = any (array[
    'new_guard','for_interview','for_ojt','issued_assignment_order','on_duty','borrowed',
    'on_sick_leave','on_emergency_leave','on_vacation_leave','on_maternity_leave',
    'on_paternity_leave','on_201_completion_leave','on_training_leave','on_educational_leave',
    'under_investigation','suspended','awol_unverified','awol_confirmed','awol_notice_sent',
    'awol_permanent','reserve','floating','quarantine','on_lockdown','no_transportation',
    'deceased','dismissed','resigned','backout','swap_day_off','consecutive_day_off',
    'office_staff'
  ]::text[])
);

-- 2) Allow the new employee_type value.
alter table public.employees drop constraint employees_employee_type_check;
alter table public.employees add constraint employees_employee_type_check check (
  employee_type = any (array['guard','supervisor','sa','office']::text[])
);

-- 3) One training-only record per admin login (race-safe on-conflict target).
create unique index if not exists employees_office_user_id_uniq
  on public.employees (user_id)
  where employee_type = 'office';

-- 4) Contain the record: exclude 'office' from the master-list view.
--    Zero regression: 0 office rows exist today; the view is used only by the HR
--    master list / export / effective-detachment helper, none of which want it.
--
--    DROP + CREATE, not CREATE OR REPLACE: the prior definition
--    (20260610170100) was `SELECT e.*`, which expands to whatever columns
--    `employees` had at the moment it ran. That expansion differs between prod's
--    history and a from-zero replay, so REPLACE fails positionally with
--    42P16 "cannot change name of view column". Bare DROP (no CASCADE) is
--    deliberate — if a dependent ever appears, this should fail loudly.
--    Same pattern as 20260721160000_employees_view_experience_cols.sql.
drop view if exists public.v_employees_with_effective_detachment;
create view public.v_employees_with_effective_detachment
with (security_invoker = true) as
 select e.id, e.user_id, e.employee_type, e.guard_code, e.is_non_confirming,
    e.first_name, e.middle_name, e.last_name, e.suffix, e.full_name, e.gender,
    e.birth_date, e.height_feet, e.height_inches, e.civil_status, e.religion,
    e.educational_attainment, e.employment_type, e.photo_url, e.contact_number,
    e.street, e.barangay, e.city, e.province, e.postal_code, e.store_id,
    e.detachment_id, e."position", e.shift, e.gss_number, e.license_task_number,
    e.license_expiry_date, e.training_01b6_batch, e.training_01b6_win_batch,
    e.training_01b6_jgss_batch, e.training_bsoc_batch, e.training_cut_batch,
    e.date_changed_order, e.probation_order_date, e.interview_date,
    e.supervisor_training_date, e.rate, e.remarks, e.area, e.google_form_name,
    e.status, e.created_at, e.address_is_current, e.mode_of_transportation,
    e.travel_time, e.address_is_confirmed, e.build, e.personality, e.writing,
    e.temporary_residence, e.frequency_of_seeing_wife, e.father_name,
    e.father_occupation, e.mother_name, e.mother_occupation, e.sss_number,
    e.bir_tin, e.philhealth_prn, e.hdmf_id, e.atm_bank_name, e.atm_number,
    e.atm_card_number, e.start_date, e.end_date, e.net_worth, e.with_atm,
    e.latest_uniform_release, e.latest_vitamins_release, e.distance_from_home,
    e.pre_orientation_score, e.supervisor_appraisal_score, e.regularization_date,
    e.is_placeholder, e.email, e.person_group_id, e.emails, e.linked_user_ids,
    e.children_visit_frequency, e.spouse_visit_frequency,
    e.travel_time_to_detachment, e.travel_time_home, e.recruitment_benefit_used,
    e.language, e.skills, e.health, e.previous_guard_codes, e.awol_notice_sequence,
    e.address_street, e.address_barangay, e.address_city, e.address_postal_code,
    e.remarks_updated_at,
    coalesce(e.detachment_id, lce.detachment_id) as effective_detachment_id,
    coalesce(dc.name, dl.name) as effective_detachment_name
   from employees e
     left join detachments dc on dc.id = e.detachment_id
     left join lateral ( select ep.detachment_id
           from employee_employment_episodes ep
          where ep.employee_id = e.id and ep.exit_reason is not null and ep.detachment_id is not null
          order by ep.end_date desc nulls last, ep.start_date desc nulls last, ep.created_at desc
         limit 1) lce on e.detachment_id is null
     left join detachments dl on dl.id = lce.detachment_id
  where e.employee_type is distinct from 'office';

-- CREATE OR REPLACE would have carried these over; DROP + CREATE does not, so
-- restore them explicitly (matches 20260610170100 and 20260721160000).
revoke all on public.v_employees_with_effective_detachment from anon;
grant select on public.v_employees_with_effective_detachment to authenticated;
grant all    on public.v_employees_with_effective_detachment to service_role;

-- 5) Keep 'office' out of master-list tier counts + status dropdown.
create or replace function public.get_employee_status_counts()
 returns table(status text, total bigint, non_confirming bigint)
 language plpgsql stable security definer
 set search_path to 'public','extensions','pg_temp'
as $function$
begin
  if auth.uid() is not null and not public.is_active_user() then
    raise exception 'account is not active' using errcode = '42501';
  end if;
  return query
  select e.status::text, count(*)::bigint, count(*) filter (where e.is_non_confirming)::bigint
  from public.employees e
  where e.employee_type is distinct from 'office'
  group by e.status;
end;
$function$;
