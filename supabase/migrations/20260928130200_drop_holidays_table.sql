-- Drop the holidays feature's storage (owner decision 2026-09-28: holidays do not
-- matter to the business).
--
--   public.holidays                — the Master Lists > Holidays calendar. 0 rows on prod.
--   public.idof_entries.holiday_count — a per-store headcount used only on a holiday date.
--                                     NULL on every prod row (572 of 572).
--
-- Both were created together in 20260430184836_holidays_and_idof_holiday_count. No app
-- code reads either since #1224, and 20260928130000 / 20260928130100 took them out of
-- uir_stats / ci_stats — the only database functions that read public.holidays. The
-- column's only dependant is its own CHECK (idof_entries_holiday_count_nonneg), which
-- goes with it; nothing (view, function, publication) depends on the table beyond its
-- own policies, FKs and grants.
--
-- Refuses rather than destroys: if either ever received data, stop and ask.

do $guard$
begin
  if to_regclass('public.holidays') is not null
     and exists (select 1 from public.holidays) then
    raise exception 'public.holidays has rows — this migration only drops an EMPTY table; stop and ask the owner';
  end if;
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'idof_entries' and column_name = 'holiday_count') then
    if exists (select 1 from public.idof_entries where holiday_count is not null) then
      raise exception 'idof_entries.holiday_count has values — this migration only drops an EMPTY column; stop and ask the owner';
    end if;
  end if;
end;
$guard$;

drop table if exists public.holidays;
alter table public.idof_entries drop column if exists holiday_count;
