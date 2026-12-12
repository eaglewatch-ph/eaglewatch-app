-- Canonical employee display name + auto-sync trigger.
--
-- 99.5% of employees.full_name already use comma format "Last, First M."; the
-- TS buildFullName produced the minority "First Middle Last" form, so editing a
-- record drifted its name out of convention. This makes the DB the source of
-- truth: full_name is derived from the name parts on every write.
--
-- KEY GUARD: when there's no usable last name the function returns NULL and the
-- trigger LEAVES full_name UNTOUCHED — 114 legacy rows carry only a full_name
-- with empty parts and must never be blanked.
--
-- Parts are cleaned inline (collapse internal whitespace, strip edge spaces and
-- commas, drop placeholder middle names) so a dirty stored part still yields a
-- clean name; fixing the parts columns themselves is separate (profile cleanup).

create or replace function public.employee_canonical_full_name(
  p_first text, p_middle text, p_last text, p_suffix text
) returns text
language sql
immutable
as $$
  with c as (
    select
      nullif(btrim(regexp_replace(coalesce(p_first,  ''), '\s+', ' ', 'g'), ' ,'), '') as f,
      nullif(btrim(regexp_replace(coalesce(p_middle, ''), '\s+', ' ', 'g'), ' ,'), '') as m,
      nullif(btrim(regexp_replace(coalesce(p_last,   ''), '\s+', ' ', 'g'), ' ,'), '') as l,
      nullif(btrim(coalesce(p_suffix, ''), ' ,'), '')                                  as s
  )
  select case
    when l is null then null  -- no last name -> caller preserves existing full_name
    else btrim(
      l
      || case when f is not null then ', ' || f else '' end
      -- middle initial, skipping placeholder middle names ("N/A", "None", "-")
      || case when m is not null
                and regexp_replace(lower(m), '\.', '', 'g') not in ('na','n/a','none','-')
              then ' ' || upper(left(m, 1)) || '.' else '' end
      -- a recognised suffix, only if it isn't already embedded in the last name
      || case when s is not null
                and regexp_replace(lower(s), '\.', '', 'g') in ('jr','sr','i','ii','iii','iv','v','vi','vii','viii')
                and l !~* ('(^|\s)' || regexp_replace(lower(s), '\.', '', 'g') || '\.?$')
              then ' ' || s else '' end
    )
  end
  from c
$$;

comment on function public.employee_canonical_full_name(text,text,text,text) is
  'Canonical employee display name "Last, First M. [Suffix]". Returns NULL when no last name (so callers preserve the existing full_name).';

create or replace function public._employees_sync_full_name()
returns trigger
language plpgsql
as $$
declare
  canon text;
begin
  canon := public.employee_canonical_full_name(NEW.first_name, NEW.middle_name, NEW.last_name, NEW.suffix);
  -- Only overwrite when we could build a real name; never blank a parts-less row.
  if canon is not null and btrim(canon) <> '' then
    NEW.full_name := canon;
  end if;
  return NEW;
end;
$$;

drop trigger if exists trg_employees_sync_full_name on public.employees;
create trigger trg_employees_sync_full_name
before insert or update of first_name, middle_name, last_name, suffix, full_name
on public.employees
for each row
execute function public._employees_sync_full_name();
