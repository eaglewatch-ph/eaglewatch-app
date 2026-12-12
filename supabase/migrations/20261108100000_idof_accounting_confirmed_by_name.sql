-- IDOF: record WHO at Accounting acknowledged a line, as free text.
--
-- idof_entries.accounting_confirmed_at (the "Accounting acknowledged" date) has never said who replied. The person at
-- Accounting is usually not an app user, so this is a plain typed name (like reported_by / received_by), not a profile FK.
--
--   * Nullable text; NULL = not recorded (every existing row, and any acknowledgement entered without a name).
--   * CHECK: NULL, or 1..120 characters after trimming (blank / whitespace-only strings are refused; the app stores NULL).
--     The table holds no value in this column yet, so the constraint is added validated.
--   * No grant, policy or trigger change: idof_entries has table-level grants (no column-level ones) and no column-guard
--     trigger over the accounting_* columns, so the column is writable by exactly whoever may already write the table
--     (admin RLS policies, unchanged). The app clears the name whenever the acknowledged date is cleared.

alter table public.idof_entries
  add column if not exists accounting_confirmed_by_name text null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.idof_entries'::regclass
       and conname = 'idof_entries_accounting_confirmed_by_name_chk'
  ) then
    alter table public.idof_entries
      add constraint idof_entries_accounting_confirmed_by_name_chk
      check (accounting_confirmed_by_name is null or char_length(btrim(accounting_confirmed_by_name)) between 1 and 120);
  end if;
end
$$;

comment on column public.idof_entries.accounting_confirmed_by_name is
  'Free-text name of the person at Accounting who acknowledged the line (usually not an app user); NULL when not recorded. Cleared by the app when accounting_confirmed_at is cleared.';
