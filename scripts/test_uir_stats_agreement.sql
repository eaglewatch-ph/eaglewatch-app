-- scripts/test_uir_stats_agreement.sql
--
-- Agreement test for public.uir_stats after the aggregation-pipeline rewrite
-- (20260907210000). Same house pattern as scripts/test_uir_stats_base_agreement.sql:
-- the PRE-FIX definition is kept below, verbatim, as the reference implementation, and
-- every shape is compared key for key against the live function.
--
-- SPLIT (2026-11-24): the privileged setup (schema, diff_keys, guards_tied_cutoff, the reference uir_stats_ref) now lives in
-- supabase/tests/support/uir_stats_agreement_ref.inc, which this file pulls in with psql \ir (relative to THIS file, so run it with `psql -f` from a checkout)
-- and which the CI smoke supabase/tests/uir_stats_agreement_smoke.test.sql includes too: one copy of the reference. The file is therefore no longer a
-- paste-into-the-MCP script; to run it that way, paste the .inc file's contents in place of the \ir line.
--
-- HOW TO RUN (MCP, paste mode). Paste the whole file. It is RESUMABLE: the comparison block works
-- through the shapes it has not done yet and stops after about 20 seconds, so it fits
-- inside the Supabase MCP client timeout. Re-paste (or just re-run the middle block)
-- until the verdict says every shape is done. Runtime is about 3 pastes.
--
-- PRIVATE-STACK HARNESS (psql, no MCP timeout; used for PR B Task 10). The file is plain SQL in two halves: everything down to the shapes is PRIVILEGED
-- setup (schema, reference function, diff_keys, result tables, the harness-only grants); the compare block + verdict below run as the VIEWER when
-- `uir_stats_agreement.as_admin` is set (set_config('role', 'authenticated', true) + the admin's JWT claim), so an RLS or permission problem shows up as a
-- verdict, never as a half-run. Wrap it in ONE transaction and roll it back, nothing is left behind:
--   begin;
--   set local uir_stats_agreement.as_admin = '<an admin profile id>';
--   set local uir_stats_agreement.budget_seconds = '3600';       -- one pass completes (default 20, for the MCP/prod resumable mode)
--   <this whole file>
--   rollback;
-- With as_admin set the script first DELETES the previous `result` rows, so a fresh run never inherits a verdict. Without it (the MCP/prod mode) nothing
-- is deleted and the run stays resumable, as before; BETWEEN a red and a green run in that mode, `truncate uir_stats_agreement.result` yourself.
-- LAST VERIFIED 2026-11-24 on a private stack (psql harness above, SYNTHETIC data: 2 clients, 5 detachments, 8 guards, 2 SAs, ~190 sound-offs incl. DTR-only attendance days,
-- 150 UIRs approved/rejected/pending/for_revision over 28 days and all hours) against the live body of 20261219100200: `PASS -- 14 shapes, 1009 rows, zero divergence`;
-- 12 of 14 shapes non-empty (>= 6 needed; the two empty ones are the empty_window / empty_scope controls); 9 of 9 negative controls fired; live invariants OK.
-- (Earlier run, 2026-11-17: 13 shapes, 1380 rows.) The CI smoke over a few shapes (same reference file): supabase/tests/uir_stats_agreement_smoke.test.sql.
-- RESTATED, NOT RE-SNAPSHOTTED: the reference below is the 20260907210000 body with ONLY the drifted CTEs/keys restated against the current
-- definition (see the "RESTATED" markers); everything else is still that snapshot, and the documented `by_reviewer` divergence below still applies.
--
-- NOTE: there is no `series_type_all` key on either side (issue #2060's text named one in error); the keys compared are exactly the ones uir_stats returns.
--
-- ⚠️ `by_reviewer` DIVERGES BY DESIGN SINCE 20260918150000, and it is not a
-- regression. The live function now ANDs `include_reviewers` with the CALLER'S own
-- role (`uir_stats_caller_is_admin()`); the reference below still honours the flag
-- alone, because it is a snapshot of the pre-fix body. Run through the MCP or as
-- `postgres` there is no JWT, so `auth.uid()` is null, the live side returns `[]`
-- and every shape that passes `include_reviewers: true` reports a `by_reviewer`
-- diff. To compare that key for real, run the whole script inside
-- `begin; set local role authenticated; select set_config('request.jwt.claims',
-- '{"sub":"<an admin profile id>","role":"authenticated"}', true); … rollback;` —
-- every other key agrees either way.
--
-- WHY BOTH SIDES ARE CALLED IN ONE SELECT: they must see the same snapshot. Calling
-- them as two statements under the default READ COMMITTED takes two snapshots, and an
-- admin approving a UIR in between reads as a divergence -- not hypothetical: it cost a
-- session once already, and during this PR's own run the 30-day window moved from 3,767
-- to 3,769 rows mid-test. A ~2-row diff on a live table is concurrency, not a
-- regression; one statement removes the question entirely.
--
-- WHY THE REFERENCE IS PINNED TO A CUSTOM PLAN: purely so the test finishes. On the
-- sixth call in one session Postgres switches to a generic plan and the reference takes
-- 16 seconds instead of 1.7 (that cliff is the subject of 20260907230000). Plan choice
-- cannot change a result, only how long it takes to get it.

-- (privileged setup, reference implementation and diff helpers: see supabase/tests/support/uir_stats_agreement_ref.inc)
\ir ../supabase/tests/support/uir_stats_agreement_ref.inc

-- ---------------------------------------------------------------- shapes
create table if not exists uir_stats_agreement.shapes(name text primary key, p jsonb not null);
create table if not exists uir_stats_agreement.result(
  name text primary key references uir_stats_agreement.shapes(name),
  identical boolean not null,
  rows_in_shape int not null,
  by_sa_rows int not null,
  differing_keys text,
  ran_at timestamptz not null default now());
alter table uir_stats_agreement.result add column if not exists note text;

-- The window ends yesterday so a shape's row set does not change under the test as the
-- day's UIRs come in. Shapes are chosen to separate the rewrite's five changes:
-- basis arms (agg / inp), a client cut (dq_unlinked, by_region_pc), a day-of-week cut
-- and a short window (gd sharing), an empty window and an empty scope (every coalesce
-- and every '[]' branch), a status subset (status_split vs kpis), and a multi-detachment SA scope (sa_multi_det).
insert into uir_stats_agreement.shapes(name, p)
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
 ('dow_tue_day', jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'dow', 2)),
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
                   'store_ids', jsonb_build_array())),
 -- an SA-style scope: detachment_ids AND store_ids populated, several detachments (the three with the most UIRs), plus the stores of the fourth, so both arms of
 -- the scope OR in gd_rows (gs.store_id / gs.detachment_id) and the by_sa / by_area_city scope tests are exercised. Data-dependent: empty on a database with no UIRs.
 ('sa_multi_det', jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'include_reviewers', true,
                   'detachment_ids', (select coalesce(jsonb_agg(t.id order by t.rk), '[]'::jsonb)
                                        from (select d.id, row_number() over (order by (select count(*) from public.guard_uirs u where u.detachment_id = d.id) desc, d.id) rk
                                                from public.detachments d) t where t.rk <= 3),
                   'store_ids', (select coalesce(jsonb_agg(s2.id order by s2.id), '[]'::jsonb)
                                   from public.stores s2
                                  where s2.detachment_id = (select t.id from (select d.id, row_number() over (order by (select count(*) from public.guard_uirs u where u.detachment_id = d.id) desc, d.id) rk
                                                                              from public.detachments d) t where t.rk = 4)))),
 ('keys_subset', jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','incident',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'keys', jsonb_build_array('kpis','guard_days','headlines'))),
 ('submitted_dow', jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text,
                   'by','day','basis','submitted',
                   'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                   'dow', 3))
) v(name, p)
on conflict (name) do update set p = excluded.p;

-- ---------------------------------------------------------------- harness switch (only when uir_stats_agreement.as_admin is set)
delete from uir_stats_agreement.result where nullif(current_setting('uir_stats_agreement.as_admin', true), '') is not null;
delete from uir_stats_agreement.control where nullif(current_setting('uir_stats_agreement.as_admin', true), '') is not null;
grant usage on schema uir_stats_agreement to authenticated;
grant execute on function uir_stats_agreement.uir_stats_ref(jsonb), uir_stats_agreement.diff_keys(jsonb, jsonb, text[]), uir_stats_agreement.guards_tied_cutoff(jsonb, jsonb) to authenticated;
grant select, insert, update, delete on uir_stats_agreement.shapes, uir_stats_agreement.result, uir_stats_agreement.control to authenticated;
select set_config('role', 'authenticated', true),
       set_config('request.jwt.claims', jsonb_build_object('sub', current_setting('uir_stats_agreement.as_admin'), 'role', 'authenticated')::text, true)
 where nullif(current_setting('uir_stats_agreement.as_admin', true), '') is not null;

-- ---------------------------------------------------------------- negative controls (run before the verdict)
-- diff_keys is the judge of every shape below, so it is tested first against a LIVE result: (a) a requested key REMOVED, (b) an EXTRA key added, (c) a value
-- changed inside a nested object. Each must be reported; if any does not fire the verdict is BROKEN, never PASS.
-- guards_tied_cutoff is tested the same way on synthetic lists (full most_filed list: n = 9,8,...,2,1,1, so rows 9 and 10 tie): a swap of a tied cutoff row is
-- accepted, but a non-tied member, a changed sort key, a short list, or the same member with a changed value must each be REFUSED.
do $ctl$
declare
  v_p jsonb := jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text, 'by', 'day', 'basis', 'incident',
                                  'status', jsonb_build_array('pending','for_revision','approved','rejected'),
                                  'keys', jsonb_build_array('kpis', 'guard_days', 'headlines'));
  v_live jsonb := public.uir_stats(v_p);
  v_req text[] := array['guard_days', 'headlines', 'kpis'];
  v_a jsonb := jsonb_build_object('guards', jsonb_build_object(
                 'most_filed', (select jsonb_agg(jsonb_build_object('guard_id', 'g' || i, 'n', greatest(10 - i, 1)) order by i) from generate_series(1, 10) i),
                 'most_rejected', '[]'::jsonb, 'below_2', '[]'::jsonb));
begin
  delete from uir_stats_agreement.control;
  insert into uir_stats_agreement.control values
    ('removed key', coalesce(uir_stats_agreement.diff_keys(v_live, v_live - 'headlines', v_req) like '%headlines%', false)),
    ('extra key',   coalesce(uir_stats_agreement.diff_keys(v_live || '{"zz_extra": 1}'::jsonb, v_live, v_req) like '%zz_extra%', false)),
    ('nested value', coalesce(uir_stats_agreement.diff_keys(jsonb_set(v_live, '{kpis,total}', to_jsonb(coalesce((v_live -> 'kpis' ->> 'total')::int, 0) + 1)), v_live, v_req) like '%kpis%', false)),
    ('clean pair is silent', uir_stats_agreement.diff_keys(v_live, v_live, v_req) is null),
    ('tied cutoff accepted', uir_stats_agreement.guards_tied_cutoff(v_a, jsonb_set(v_a, '{guards,most_filed,9}', '{"guard_id":"gx","n":1}'))
                         and uir_stats_agreement.guards_tied_cutoff(v_a, jsonb_set(v_a, '{guards,most_filed,8}', '{"guard_id":"gx","n":1}'))),
    ('non-tied member refused', not uir_stats_agreement.guards_tied_cutoff(v_a, jsonb_set(v_a, '{guards,most_filed,4}', '{"guard_id":"gx","n":5}'))),
    ('changed sort key refused', not uir_stats_agreement.guards_tied_cutoff(v_a, jsonb_set(v_a, '{guards,most_filed,9}', '{"guard_id":"gx","n":2}'))),
    ('short list refused', not uir_stats_agreement.guards_tied_cutoff(v_a #- '{guards,most_filed,9}', jsonb_set(v_a #- '{guards,most_filed,9}', '{guards,most_filed,8}', '{"guard_id":"gx","n":1}'))),
    ('same member changed value refused', not uir_stats_agreement.guards_tied_cutoff(v_a, jsonb_set(v_a, '{guards,most_filed,9}', '{"guard_id":"g10","n":1,"site":"zz"}')));
end $ctl$;

-- ---------------------------------------------------------------- compare (resumable)
-- Re-run this block until the verdict reports every shape done. The budget is a setting (default 20 s for the MCP client timeout).
do $do$
declare
  r record; v_ref jsonb; v_new jsonb; v_started timestamptz := clock_timestamp();
  v_budget int := coalesce(nullif(current_setting('uir_stats_agreement.budget_seconds', true), '')::int, 20);
  v_diff text;
  v_note text;
begin
  for r in select s.* from uir_stats_agreement.shapes s
            left join uir_stats_agreement.result x on x.name = s.name
           where x.name is null order by s.name loop
    if clock_timestamp() - v_started > make_interval(secs => v_budget) then exit; end if;
    -- BOTH sides in ONE statement, so they share one snapshot. Two separate
    -- assignments would take two snapshots under READ COMMITTED and a UIR approved
    -- between them would read as a divergence.
    select uir_stats_agreement.uir_stats_ref(r.p), public.uir_stats(r.p) into v_ref, v_new;
    v_diff := uir_stats_agreement.diff_keys(v_ref #- '{meta,generated_at}', v_new #- '{meta,generated_at}',
                                            case when r.p ? 'keys' then (select array_agg(x) from jsonb_array_elements_text(r.p -> 'keys') x) end);
    -- TIED CUTOFF, for `guards` ONLY (see guards_tied_cutoff): when `guards` is the only differing key and EVERY difference in it is a different member that ties the
    -- 10th (cutoff) row of both sides on all sort keys, it counts as agreeing and is PRINTED as a named note. Any other difference is a FAIL.
    v_note := null;
    if v_diff = 'guards' and uir_stats_agreement.guards_tied_cutoff(v_ref, v_new) then
      v_diff := null;
      v_note := 'tied cutoff (guards): members differ only where they tie the 10th row on every sort key';
    end if;
    insert into uir_stats_agreement.result(name, identical, rows_in_shape, by_sa_rows, differing_keys, note)
    values (
      r.name,
      v_diff is null,
      coalesce((v_ref->'kpis'->>'total')::int, 0),
      coalesce(jsonb_array_length(v_ref->'by_sa'), 0),
      v_diff, v_note);
  end loop;
end $do$;

-- ---------------------------------------------------------------- verdict
-- Arms, in order:
--   1. every compared shape agrees key for key;
--   2. ANTI-BLINDNESS -- enough shapes actually returned rows. Two implementations that
--      both return nothing agree perfectly and prove nothing, so a run where fewer than
--      six shapes are non-empty is reported as INCONCLUSIVE, not as a pass;
--   3. by_sa rows were actually produced somewhere, because by_sa is the key that reads
--      the shared gd CTE this rewrite introduced;
--   4. the shipped invariants still hold on the live function (see the migration's own
--      DO block for the full set; these are the three the rewrite could break silently).
select
  case
    when (select count(*) from uir_stats_agreement.control) < 9 or exists (select 1 from uir_stats_agreement.control where not fired)
      then 'BROKEN -- negative control did not fire: ' || coalesce((select string_agg(name, ', ') from uir_stats_agreement.control where not fired), 'controls missing')
    when (select count(*) from uir_stats_agreement.result)
       < (select count(*) from uir_stats_agreement.shapes)
      then 'INCOMPLETE -- ' || (select count(*) from uir_stats_agreement.result)::text || ' of '
           || (select count(*) from uir_stats_agreement.shapes)::text
           || ' shapes done; re-run the compare block'
    when exists (select 1 from uir_stats_agreement.result where not identical)
      then 'FAIL -- ' || (select string_agg(name || ' (' || coalesce(differing_keys,'?') || ')', '; ')
                          from uir_stats_agreement.result where not identical)
    when (select count(*) from uir_stats_agreement.result where rows_in_shape > 0) < 6
      then 'INCONCLUSIVE -- only '
           || (select count(*) from uir_stats_agreement.result where rows_in_shape > 0)::text
           || ' shapes returned any rows; two empty results always agree'
    when (select count(*) from uir_stats_agreement.result where by_sa_rows > 0) = 0
      then 'INCONCLUSIVE -- no shape produced a by_sa row, so the shared gd CTE was never exercised'
    else 'PASS -- ' || (select count(*) from uir_stats_agreement.result)::text || ' shapes, '
         || (select sum(rows_in_shape) from uir_stats_agreement.result)::text
         || ' rows, zero divergence'
  end as verdict;

select name, identical, rows_in_shape, by_sa_rows, coalesce(differing_keys, '-') as differing_keys, coalesce(note, '') as note
from uir_stats_agreement.result order by name;
select name, fired from uir_stats_agreement.control order by name;

-- Invariants on the LIVE function, independent of the reference.
do $inv$
declare j jsonb;
begin
  j := public.uir_stats(jsonb_build_object(
         'from', (current_date - 30)::text, 'to', (current_date - 1)::text,
         'by','day','basis','incident','include_reviewers', true));
  -- RESTATED: `other` is minus the reports SENT BACK for revision in the window (decided_at-stamped, neither approved nor rejected).
  if (j->'backlog'->'waterfall'->>'other')::int
     <> -(select count(*)::int from public.uir_stats_base(jsonb_build_object('from', (current_date - 30)::text, 'to', (current_date - 1)::text, 'basis', 'decided',
            'status', jsonb_build_array('for_revision')))) then
    raise exception 'backlog waterfall does not conserve: %', j->'backlog'->'waterfall'; end if;
  if (j->'backlog'->'per_day'->-1->>'pending')::int <> (j->'backlog'->'waterfall'->>'closing')::int then
    raise exception 'last per_day <> waterfall closing'; end if;
  if jsonb_array_length(j->'backlog'->'per_day') <> 30 then
    raise exception 'backlog.per_day has % entries for a 30-day window',
      jsonb_array_length(j->'backlog'->'per_day'); end if;
  -- backlog_age sums to status_split.pending, NOT to the waterfall closing balance:
  -- the waterfall ignores the status chips by design, backlog_age does not.
  if (j->'backlog_age'->>'lt1d')::int + (j->'backlog_age'->>'d1_3')::int
   + (j->'backlog_age'->>'d3_7')::int + (j->'backlog_age'->>'gt7')::int
     <> (j->'status_split'->>'pending')::int then
    raise exception 'backlog_age does not sum to status_split.pending'; end if;
  if coalesce((select sum((e->>'n')::int) from jsonb_array_elements(j->'by_sa') e), 0)
     <> (j->'kpis'->>'total')::int then
    raise exception 'by_sa n sum <> kpis.total'; end if;
  raise notice 'live invariants OK';
end $inv$;

-- ---------------------------------------------------------------- cleanup
-- Uncomment to drop the reference implementation and the results.
-- drop schema uir_stats_agreement cascade;
