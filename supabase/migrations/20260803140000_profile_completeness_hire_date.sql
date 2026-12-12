-- 20260803140000_profile_completeness_hire_date.sql
--
-- Two changes to v_employee_profile_completeness, both narrowing the gap between
-- what the card counts and what an admin can actually act on.
--
-- 1. NEW FIELD `hire_date` — flags an active employee with no `start_date`.
--
--    This is the home for a case the `episode-missing-date` anomaly (PR #751)
--    deliberately does NOT flag. That rule only fires when the EPISODE lacks a
--    start date while the EMPLOYEE record has one — a divergence, and a real
--    regression signal that must read 0. When BOTH are empty the hire date is
--    simply unknown, which is a profile gap, not an inconsistency, and belongs
--    here alongside gender / contact / birth_date. Without this the case had no
--    home on any surface.
--
--    4 real employees are affected today (3 on-duty guards + 1 office staff);
--    3 of them are otherwise complete, so they are new to the card.
--
-- 2. EXCLUDE SEEDED TEST FIXTURES — guard codes prefixed `TEST` (`TEST-`,
--    `TESTPS-`, `TESTF-`).
--
--    The card reads 25 today and **19 of those are fixtures** — it has been
--    reporting 4x its real workload since it shipped. Same class as PR #750,
--    which removed the same 19 from the Missing-docs dashboard; the prefix rule
--    is safe because every real active guard code is numeric.
--
--    Unlike #750, office/training-only staff are KEPT. They carry no 201
--    document obligation (which is why #750 dropped them) but they do have a
--    gender, a contact number, a birth date and a hire date, so a gap on an
--    office staffer is just as actionable as one on a guard.
--
-- Net effect: 25 -> 9, every row a real person.
--
-- CREATE OR REPLACE (not DROP) — the column list is unchanged, and replacing in
-- place keeps grants intact. `security_invoker` is re-asserted because a bare
-- CREATE OR REPLACE does not carry reloptions forward on its own.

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
      case when e.birth_date is null then 'birth_date' end,
      case when e.start_date is null then 'hire_date' end
    ], null) as missing
  from public.employees e
  where e.status not in ('dismissed','backout','resigned','awol_permanent','deceased')
    -- Seeded demo fixtures. Mirrors isFixtureGuardCode()
    -- (lib/employees/document-compliance-scope.ts), the predicate PR #750 uses
    -- for the same 19 rows on the Missing-docs dashboard.
    and upper(coalesce(e.guard_code, '')) not like 'TEST%'
) e
where array_length(e.missing, 1) > 0;

revoke all on public.v_employee_profile_completeness from anon;
grant select on public.v_employee_profile_completeness to authenticated, service_role;

comment on view public.v_employee_profile_completeness is
  'Active employees missing demographic fields (missing[]: gender/contact/birth_date/hire_date). '
  'Excludes TEST* seeded fixtures (same cohort PR #750 removed from Missing-docs); office staff are '
  'kept, unlike #750, because demographics DO apply to them. Powers the profile-completeness anomaly '
  'rule. SECURITY INVOKER; anon revoked.';

do $verify$
declare
  v_fixtures int;
  v_opts     text;
begin
  select count(*) into v_fixtures
    from public.v_employee_profile_completeness
   where upper(coalesce(guard_code, '')) like 'TEST%';
  if v_fixtures <> 0 then
    raise exception 'fixture exclusion did not take — % TEST row(s) still in the view', v_fixtures;
  end if;

  select array_to_string(c.reloptions, ',') into v_opts
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relname = 'v_employee_profile_completeness';
  if v_opts is null or position('security_invoker=true' in v_opts) = 0 then
    raise exception 'view lost security_invoker=true — it would run as the definer';
  end if;
end $verify$;
