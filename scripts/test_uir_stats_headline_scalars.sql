-- scripts/test_uir_stats_headline_scalars.sql
--
-- Headline-scalar agreement test for public.uir_stats after
-- 20260909100000_uir_stats_headline_scalars.sql.
--
-- WHAT IT PROVES. The tiered-load design (section 9, Task 2) folds two collapsed-section
-- headlines into the `agg` pass so the grouped keys behind them become deferrable:
--
--   headlines.sa_count      stands in for   jsonb_array_length(by_sa)   (section `people`)
--   headlines.hour_counts   stands in for   heatmapGrid(hour_dow).hourTotals, i.e. what
--                                           peakWindow(hour_dow, 4) reduces the 7 x 24
--                                           grid to before sliding its window
--                                                                        (section `when`)
--
-- SINCE THE WHEN CARDS WERE PINNED (20260914110000): hour_counts and hour_dow are both
-- drawn from the incident-basis `agg_inc`/`inc_w` pass, while kpis stays the cohort. They
-- still agree with each other -- that is the whole point, and the per-hour arm below is
-- what proves it -- but on the `submitted` and `decided` shapes they no longer agree with
-- kpis.total, and must not.
--
-- A wrong scalar here does not error. It renders a plausible number beside a collapsed
-- section that disagrees with the card underneath it, which is the failure mode this
-- file exists to make impossible.
--
-- WHY ONE CALL AND NOT TWO. Unlike scripts/test_uir_stats_agreement.sql there is no
-- second implementation to run: both sides of every comparison are keys of the SAME
-- returned object, so they share a snapshot by construction. (That file needs the
-- one-statement trick because it calls two functions; during its own run the 30-day
-- window moved from 3,767 to 3,769 rows mid-test.)
--
-- HOW TO RUN. Paste the whole file. The compare block is RESUMABLE: it works through
-- the shapes it has not done yet and stops after about 20 seconds, so it fits inside
-- the Supabase MCP client timeout. Re-paste (or just re-run the compare block) until
-- the verdict says every shape is done. Runtime is about 2 pastes.
--
-- POSITIVE CONTROLS. Every shape is checked three times: once on the real result, which
-- must come back clean, and twice on a deliberately corrupted `headlines` object, each
-- of which MUST be caught. An arm that has never failed has not been shown to measure
-- anything. The two mutations are ones a wrong aggregate could plausibly produce:
--   A  sa_count off by one          -- what dropping the null-SA group would give
--   B  two adjacent hours transposed -- CONSERVES THE SUM, so only the per-hour
--                                       comparison can catch it, never the total
--
-- ANTI-BLINDNESS. Agreement between two figures that are both zero proves nothing, and
-- neither branch of sa_count's `+ 1 when a null-SA group exists` is exercised by shapes
-- that all fall on the same side of it. The verdict refuses to say PASS until it has
-- seen rows, a shape WITH a null-SA group, a shape WITHOUT one, and an hour
-- distribution that is not flat.

create schema if not exists uir_stats_headlines;

-- ---------------------------------------------------------------- the checker
-- Takes the grouped keys from `j` and the headlines object under test as `hj`, so the
-- positive controls can feed it a corrupted `hj` against an untouched `j`. Returns one
-- message per disagreement; an empty array is a pass.
create or replace function uir_stats_headlines.check_headlines(j jsonb, hj jsonb)
returns text[] language sql stable as $c$
  select coalesce(array_agg(msg), '{}'::text[]) from (
    -- `people` headline: fmtInt(current.by_sa.length) SAs
    select format('sa_count = %s but by_sa has %s rows',
                  hj->>'sa_count', jsonb_array_length(j->'by_sa')) as msg
     where (hj->>'sa_count')::int is distinct from jsonb_array_length(j->'by_sa')
    union all
    select format('hour_counts has %s entries, expected 24', jsonb_array_length(hj->'hour_counts'))
     where jsonb_array_length(hj->'hour_counts') is distinct from 24
    union all
    -- `when` headline: compared hour by hour, not just in total. A transposition
    -- conserves the sum and moves the peak window, which is the entire figure.
    select format('hour_counts[%s] = %s but hour_dow sums to %s at that hour', h,
                  hj->'hour_counts'->>h,
                  coalesce((select sum((c->>'n')::int)::int
                            from jsonb_array_elements(j->'hour_dow') c
                            where (c->>'hour')::int = h), 0))
      from generate_series(0, 23) h
     where (hj->'hour_counts'->>h)::int is distinct from
           coalesce((select sum((c->>'n')::int)::int
                     from jsonb_array_elements(j->'hour_dow') c
                     where (c->>'hour')::int = h), 0)
    union all
    -- guard_uirs.incident_date is NOT NULL, so every row lands in exactly one hour.
    -- If that ever changes, peakWindow's share is over a smaller total and this arm is
    -- the alarm.
    --
    -- Compared against the DOW partition, not kpis.total. Since
    -- 20260914110000_uir_stats_when_cards_incident_pinned, hour_counts is drawn from the
    -- incident-basis `inc_w` pass while kpis is the cohort, so on the `submitted` and
    -- `decided` shapes below the two legitimately differ and comparing them would assert a
    -- coincidence. dow is a DIFFERENT partition of the very same `inc_w` rows -- by weekday
    -- rather than by hour -- so it is the right population and still one call.
    -- (Until 20260928130000 this arm used the holiday partition, holidays.n + other_n,
    -- which also caught a NULL incident_date; that key is gone, so the NOT NULL half now
    -- has its own catalog arm just below.)
    select format('hour_counts sums to %s but the dow partition of the same rows sums to %s',
                  (select sum(v::int) from jsonb_array_elements_text(hj->'hour_counts') v),
                  (select sum((d->>'n')::int) from jsonb_array_elements(j->'dow') d))
     where coalesce((select sum(v::int)::int from jsonb_array_elements_text(hj->'hour_counts') v), 0)
           is distinct from coalesce((select sum((d->>'n')::int)::int from jsonb_array_elements(j->'dow') d), 0)
    union all
    -- A NULL incident_date would fall into no hour AND no weekday, so the two partitions
    -- above would still agree while both undercount. uir_stats deliberately does not
    -- check it itself (a RAISE would take the stats page down on bad data; see
    -- 20260930120000), so this arm is the one place the column is pinned.
    select 'guard_uirs.incident_date is nullable -- hour_counts and dow would silently undercount'
     where not coalesce((select a.attnotnull from pg_attribute a
                          where a.attrelid = 'public.guard_uirs'::regclass
                            and a.attname = 'incident_date' and not a.attisdropped), false)
  ) t
$c$;

-- ---------------------------------------------------------------- shapes and results
create table if not exists uir_stats_headlines.shapes(name text primary key, p jsonb not null);
create table if not exists uir_stats_headlines.result(
  name text primary key references uir_stats_headlines.shapes(name),
  rows_in_shape int not null,
  sa_count int not null,
  by_sa_rows int not null,
  has_null_sa_group boolean not null,
  distinct_nonzero_hours int not null,
  clean boolean not null,
  control_a_caught boolean not null,
  control_b_caught boolean not null,
  failures text,
  ran_at timestamptz not null default now());

-- The same ten shapes as scripts/test_uir_stats_agreement.sql, so the two files cover
-- the same ground: both basis arms, a client cut (which drops one SA and the null-SA
-- group with it), a day-of-week cut, a short window, an empty window, an empty scope
-- and a status subset. The window ends yesterday so a shape's row set does not move
-- under the test as the day's UIRs come in.
insert into uir_stats_headlines.shapes(name, p)
select * from (values
 ('default30',   jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'include_reviewers', true)),
 ('no_reviewers',jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'))),
 ('submitted',   jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','submitted',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'include_reviewers', true)),
 ('decided',     jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','decided',
                   'status', jsonb_build_array('for_revision','approved','rejected'),
                   'include_reviewers', true)),
 ('mcdo_client', jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'client', (select id::text from public.clients where name = 'McDonalds' limit 1))),
 ('dow_wed',     jsonb_build_object('from', (current_date - 60)::text, 'to', (current_date - 1)::text,
                   'by','week','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'dow', 3)),
 ('pending_only',jsonb_build_object('from', (current_date - 60)::text, 'to', (current_date - 1)::text,
                   'by','week','basis','incident', 'status', jsonb_build_array('pending'))),
 ('two_days',    jsonb_build_object('from', (current_date - 3)::text, 'to', (current_date - 2)::text,
                   'by','day','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'))),
 ('empty_window',jsonb_build_object('from','2019-01-01','to','2019-01-31',
                   'by','day','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'include_reviewers', true)),
 ('empty_scope', jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'detachment_ids', jsonb_build_array('00000000-0000-0000-0000-000000000000'),
                   'store_ids', jsonb_build_array()))
) v(name, p)
on conflict (name) do update set p = excluded.p;

-- ---------------------------------------------------------------- compare (resumable)
-- Re-run this block until the verdict reports every shape done.
do $do$
declare
  r record; j jsonb; hj jsonb;
  f text[]; fa text[]; fb text[];
  v_started timestamptz := clock_timestamp();
begin
  for r in select s.* from uir_stats_headlines.shapes s
            left join uir_stats_headlines.result x on x.name = s.name
           where x.name is null order by s.name loop
    if clock_timestamp() - v_started > interval '20 seconds' then exit; end if;

    j  := public.uir_stats(r.p);
    hj := j->'headlines';

    f  := uir_stats_headlines.check_headlines(j, hj);
    -- Control A: an SA group gained or lost. Always differs, so it bites on an empty
    -- shape too, where sa_count is 0 and the mutation makes it 1.
    fa := uir_stats_headlines.check_headlines(j,
            jsonb_set(hj, '{sa_count}', to_jsonb((hj->>'sa_count')::int + 1)));
    -- Control B: hours 0 and 1 transposed by one. The SUM is untouched on purpose --
    -- only the per-hour comparison can catch this, which is the point of having it.
    fb := uir_stats_headlines.check_headlines(j,
            jsonb_set(jsonb_set(hj, '{hour_counts,0}',
                                to_jsonb((hj->'hour_counts'->>0)::int + 1)),
                      '{hour_counts,1}',
                      to_jsonb((hj->'hour_counts'->>1)::int - 1)));

    insert into uir_stats_headlines.result(
      name, rows_in_shape, sa_count, by_sa_rows, has_null_sa_group,
      distinct_nonzero_hours, clean, control_a_caught, control_b_caught, failures)
    values (
      r.name,
      (j->'kpis'->>'total')::int,
      (hj->>'sa_count')::int,
      jsonb_array_length(j->'by_sa'),
      exists (select 1 from jsonb_array_elements(j->'by_sa') e where e->>'sa_id' is null),
      (select count(distinct v)::int from jsonb_array_elements_text(hj->'hour_counts') v where v <> '0'),
      coalesce(array_length(f, 1), 0) = 0,
      coalesce(array_length(fa, 1), 0) > 0,
      coalesce(array_length(fb, 1), 0) > 0,
      nullif(array_to_string(f, '; '), ''));
  end loop;
end $do$;

-- ---------------------------------------------------------------- verdict
-- Arms, in order:
--   1. every shape has been compared;
--   2. every shape's real headlines agree with its own grouped keys;
--   3. both positive controls were caught on every shape -- without this the file
--      could be reporting a pass from a checker that compares nothing;
--   4. ANTI-BLINDNESS: enough shapes actually returned rows;
--   5. sa_count's null-SA branch was exercised in BOTH directions -- at least one shape
--      that has a "No SA on record" group and at least one that does not. They differ
--      by exactly the `+ 1`, so a run entirely on one side never tests it;
--   6. at least one shape has a genuinely uneven hour distribution, so the 24-way
--      comparison is not being satisfied by 24 zeros or 24 identical counts.
select
  case
    when (select count(*) from uir_stats_headlines.result)
       < (select count(*) from uir_stats_headlines.shapes)
      then 'INCOMPLETE -- ' || (select count(*) from uir_stats_headlines.result)::text || ' of '
           || (select count(*) from uir_stats_headlines.shapes)::text
           || ' shapes done; re-run the compare block'
    when exists (select 1 from uir_stats_headlines.result where not clean)
      then 'FAIL -- ' || (select string_agg(name || ': ' || coalesce(failures, '?'), E'\n         ')
                          from uir_stats_headlines.result where not clean)
    when exists (select 1 from uir_stats_headlines.result where not (control_a_caught and control_b_caught))
      then 'BROKEN TEST -- a positive control was NOT caught on: '
           || (select string_agg(name, ', ') from uir_stats_headlines.result
                where not (control_a_caught and control_b_caught))
           || ' -- the comparison above is measuring nothing'
    when (select count(*) from uir_stats_headlines.result where rows_in_shape > 0) < 6
      then 'INCONCLUSIVE -- only '
           || (select count(*) from uir_stats_headlines.result where rows_in_shape > 0)::text
           || ' shapes returned any rows; two zeroes always agree'
    when not (exists (select 1 from uir_stats_headlines.result where has_null_sa_group)
          and exists (select 1 from uir_stats_headlines.result where rows_in_shape > 0 and not has_null_sa_group))
      then 'INCONCLUSIVE -- sa_count''s null-SA branch was only exercised one way; '
           || 'no shape covers the other side of the + 1'
    when (select max(distinct_nonzero_hours) from uir_stats_headlines.result) < 2
      then 'INCONCLUSIVE -- no shape produced an uneven hour distribution, so the '
           || '24-way hour comparison was never asked a real question'
    else 'PASS -- ' || (select count(*) from uir_stats_headlines.result)::text || ' shapes, '
         || (select sum(rows_in_shape) from uir_stats_headlines.result)::text
         || ' rows, both controls caught on every shape'
  end as verdict;

select name, rows_in_shape, sa_count, by_sa_rows, has_null_sa_group, distinct_nonzero_hours,
       clean, control_a_caught, control_b_caught, coalesce(failures, '-') as failures
from uir_stats_headlines.result order by name;

-- ---------------------------------------------------------------- cleanup
-- Uncomment to drop the checker and the results.
-- drop schema uir_stats_headlines cascade;
