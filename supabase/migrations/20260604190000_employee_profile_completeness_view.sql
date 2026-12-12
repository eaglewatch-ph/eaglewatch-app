-- Read-only view: ACTIVE employees missing key demographic profile fields.
-- Powers the "Profile completeness" anomaly rule. Sibling to
-- v_employee_name_hygiene (which covers name quality + missing guard code).
-- Scoped to active employees only — flagging gaps on thousands of historical
-- inactive guards would be noise, not an actionable anomaly.
-- SECURITY INVOKER so the caller's RLS on employees applies; anon revoked.

create or replace view public.v_employee_profile_completeness
with (security_invoker = true) as
select
  e.id, e.guard_code, e.full_name, e.status, e.employee_type, e.missing
from (
  select
    e.*,
    array_remove(array[
      case when e.gender is null or btrim(e.gender) = '' then 'gender' end,
      case when e.contact_number is null or btrim(e.contact_number) = '' then 'contact' end,
      case when e.birth_date is null then 'birth_date' end
    ], null) as missing
  from public.employees e
  where e.status not in ('dismissed','backout','resigned','awol_permanent','deceased')
) e
where array_length(e.missing, 1) > 0;

revoke all on public.v_employee_profile_completeness from anon;
grant select on public.v_employee_profile_completeness to authenticated, service_role;

comment on view public.v_employee_profile_completeness is
  'Active employees missing demographic fields (missing[]: gender/contact/birth_date). Powers the profile-completeness anomaly rule. SECURITY INVOKER; anon revoked.';
