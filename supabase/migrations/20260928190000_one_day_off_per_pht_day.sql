-- One active day-off per person per Asia/Manila day.
--
-- The submit actions check before inserting, but a check-then-insert cannot
-- stop two taps landing together, an offline replay, the legacy SA form
-- (app/dashboard/reports/sa-soundoff) which never checked, or an admin tool.
-- And the SA check used UTC day bounds until 2026-09-28, so SAs filed second
-- day-offs before 8 AM Manila (2026-08-23, 2026-09-06).
--
-- `timezone(text, timestamptz)` is IMMUTABLE, so it can key an index.
-- Partial on active day-offs only: Trash rows and start/end are unaffected.
-- App handling of the refusal: lib/soundoff/day-off-rule.ts.
--
-- ORDER: existing duplicate day-offs must be resolved first or CREATE UNIQUE
-- INDEX fails. The pre-flight below names the count instead of a bare 23505.
-- A from-zero replay has no rows, so it passes there.

do $$
declare
  v_guard integer;
  v_sa integer;
begin
  select count(*) into v_guard from (
    select 1 from public.guard_soundoffs
    where type = 'day_off' and deleted_at is null
    group by guard_id, timezone('Asia/Manila', submitted_at)::date
    having count(*) > 1
  ) d;
  select count(*) into v_sa from (
    select 1 from public.sa_soundoffs
    where type = 'day_off' and deleted_at is null
    group by sa_id, timezone('Asia/Manila', submitted_at)::date
    having count(*) > 1
  ) d;
  if v_guard + v_sa = 0 then
    return;
  end if;
  raise exception
    'one_day_off_per_pht_day: % guard and % SA day(s) still have more than one active day-off — resolve them on Sound-off Duplicates first',
    v_guard, v_sa;
end
$$;

create unique index if not exists guard_soundoffs_one_day_off_per_pht_day
  on public.guard_soundoffs (guard_id, (timezone('Asia/Manila', submitted_at)::date))
  where type = 'day_off' and deleted_at is null;

create unique index if not exists sa_soundoffs_one_day_off_per_pht_day
  on public.sa_soundoffs (sa_id, (timezone('Asia/Manila', submitted_at)::date))
  where type = 'day_off' and deleted_at is null;
