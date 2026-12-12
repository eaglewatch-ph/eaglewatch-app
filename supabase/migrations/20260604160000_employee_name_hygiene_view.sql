-- Read-only data-quality view: flags employees whose name fields carry
-- import/entry artifacts. Powers the "Name & profile hygiene" anomaly rule
-- (lib/dashboard/anomalies/rules/name-hygiene.ts).
--
-- Each flagged row carries a `reasons text[]` of machine codes; the rule maps
-- those to human labels. SECURITY INVOKER so the caller's RLS on `employees`
-- applies (employees SELECT is is_active_user-gated); anon is revoked.
--
-- Valid suffixes (anything else is flagged): Jr/Sr + roman numerals I–VII,
-- with or without a trailing period, any case. Matches lib/employees.ts
-- normalizeSuffix's intent (which the live form now enforces).

create or replace view public.v_employee_name_hygiene
with (security_invoker = true) as
select
  e.id, e.guard_code, e.full_name, e.first_name, e.middle_name,
  e.last_name, e.suffix, e.status, e.employee_type, e.reasons
from (
  select
    e.*,
    array_remove(array[
      -- suffix that isn't a recognised generational suffix / roman numeral
      case when e.suffix is not null
            and regexp_replace(lower(trim(e.suffix)), '\.', '', 'g')
                not in ('jr','sr','i','ii','iii','iv','v','vi','vii','viii')
           then 'bad_suffix' end,
      -- a single-letter middle initial glued onto the end of first_name
      case when e.first_name ~ '\s[A-Za-z]\.?\s*$' then 'glued_initial' end,
      -- doubled whitespace in any name part or the display name
      case when e.first_name ~ '\s\s' or e.middle_name ~ '\s\s'
            or e.last_name ~ '\s\s' or e.full_name ~ '\s\s'
           then 'double_space' end,
      -- an ALL-CAPS name part of 4+ letters (e.g. "VILLONA"). The 4-letter
      -- floor avoids false-flagging legit 2-3 char nicknames/initials
      -- (JP, DJ, RR, CJ) that are commonly stored uppercase on purpose.
      case when e.first_name ~ '^[[:upper:]]{4,}$' or e.middle_name ~ '^[[:upper:]]{4,}$'
            or e.last_name ~ '^[[:upper:]]{4,}$'
           then 'all_caps' end,
      -- a name part that starts with a lowercase letter
      case when e.first_name ~ '^[a-z]' or e.middle_name ~ '^[a-z]' or e.last_name ~ '^[a-z]'
           then 'lowercase_start' end,
      -- empty display name
      case when coalesce(trim(e.full_name), '') = '' then 'missing_full_name' end,
      -- a still-employed person with no guard code
      case when coalesce(trim(e.guard_code), '') = ''
            and e.status not in ('dismissed','backout','resigned','awol_permanent','deceased')
           then 'missing_guard_code' end
    ], null) as reasons
  from public.employees e
) e
where array_length(e.reasons, 1) > 0;

revoke all on public.v_employee_name_hygiene from anon;
grant select on public.v_employee_name_hygiene to authenticated, service_role;

comment on view public.v_employee_name_hygiene is
  'Employees with name/profile data-quality issues (reasons[]). Powers the name-hygiene anomaly rule. SECURITY INVOKER; anon revoked.';
