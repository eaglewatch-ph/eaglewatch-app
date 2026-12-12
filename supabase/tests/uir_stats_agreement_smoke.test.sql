-- CI smoke for public.uir_stats against its REFERENCE implementation (issue #2060, item 3).
--
-- Failure it catches: a later migration changes what uir_stats returns (or the reference in supabase/tests/support/uir_stats_agreement_ref.inc drifts from the
-- live body) and nobody notices, because scripts/test_uir_stats_agreement.sql is only ever run by hand. This is the cheap, always-on slice of that script: the
-- SAME reference function (one shared copy, pulled in with \ir; see the .inc header for why the file is not .sql), five shapes over a small synthetic fixture,
-- every top-level key compared with diff_keys, BOTH sides computed in ONE statement so they share a snapshot.
--
-- Not compared: `meta.generated_at` (a timestamp). `by_reviewer` IS compared: it differs BY DESIGN since 20260918150000 only for a caller who fails the admin gate
-- (the live body ANDs include_reviewers with the caller's admin role; the reference honours the flag alone), and this caller is an active admin, so both sides must agree.
-- The hand-run script keeps the full 14-shape / 150-UIR comparison.
--
-- Window 2026-06-08 (Mon) .. 2026-06-14 (Sun). Fixture (synthetic): client C; detachments d1, d2, d3 with one store each (e1, e2, e3); guards g1 (d1), g2 (d2),
-- g3 (d3), g4 (d1); SA sa1 over d1 and d2. Sound-offs: g1 DS 06-08 and NS 06-09 (so its 06-10 02:00 UIR lands on duty day 06-09), g2 06-10, g3 06-12, g4 06-13;
-- g4 also has a DTR-only attendance day (06-11). 12 UIR rows (11 live, one deleted) across all four statuses, several hours and weekdays.
begin;
create extension if not exists pgtap with schema extensions;
select plan(12);

insert into auth.users (id, email, aud, role) values ('a9e90000-0000-4000-8000-0000000000a1', 'pgtap-uas-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'a9e90000-0000-4000-8000-0000000000a1';

set local session_replication_role = replica;
insert into public.clients (id, name) values ('a9e90000-0000-4000-8000-0000000000c1', 'PGTAP-UAS client');
insert into public.detachments (id, name, area, city, client_id)
select ('a9e90000-0000-4000-8000-0000000000d' || n)::uuid, 'PGTAP-UAS det ' || n, case when n = 2 then 'Luzon' else 'NCR' end, 'Manila', 'a9e90000-0000-4000-8000-0000000000c1'
from generate_series(1, 3) n;
insert into public.stores (id, name, area, client_id, detachment_id)
select ('a9e90000-0000-4000-8000-0000000000e' || n)::uuid, 'PGTAP-UAS store ' || n, 'NCR', 'a9e90000-0000-4000-8000-0000000000c1', ('a9e90000-0000-4000-8000-0000000000d' || n)::uuid
from generate_series(1, 3) n;
-- guards g1..g4 (g4 shares d1/e1 with g1) and the SA
insert into public.employees (id, employee_type, full_name, status, detachment_id, store_id)
select ('a9e90000-0000-4000-8000-0000000000' || lpad(g::text, 2, '0'))::uuid, 'guard', 'PGTAP-UAS guard ' || g, 'on_duty',
       ('a9e90000-0000-4000-8000-0000000000d' || case g when 4 then 1 else g end)::uuid, ('a9e90000-0000-4000-8000-0000000000e' || case g when 4 then 1 else g end)::uuid
from generate_series(1, 4) g;
insert into public.employees (id, employee_type, full_name, status) values ('a9e90000-0000-4000-8000-000000000011', 'sa', 'PGTAP-UAS sa', 'on_duty');
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('a9e90000-0000-4000-8000-0000000000d1', 'a9e90000-0000-4000-8000-000000000011', 'Security Assistant'),
  ('a9e90000-0000-4000-8000-0000000000d2', 'a9e90000-0000-4000-8000-000000000011', 'Security Assistant');

insert into public.guard_soundoffs (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at) values
  ('a9e90000-0000-4000-8000-000000000001', 'a9e90000-0000-4000-8000-0000000000a1', 'a9e90000-0000-4000-8000-0000000000e1', 'a9e90000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-06-08 07:00+08'),
  ('a9e90000-0000-4000-8000-000000000001', 'a9e90000-0000-4000-8000-0000000000a1', 'a9e90000-0000-4000-8000-0000000000e1', 'a9e90000-0000-4000-8000-0000000000d1', 'NS', 'start', '2026-06-09 20:00+08'),
  ('a9e90000-0000-4000-8000-000000000002', 'a9e90000-0000-4000-8000-0000000000a1', 'a9e90000-0000-4000-8000-0000000000e2', 'a9e90000-0000-4000-8000-0000000000d2', 'DS', 'start', '2026-06-10 06:30+08'),
  ('a9e90000-0000-4000-8000-000000000003', 'a9e90000-0000-4000-8000-0000000000a1', 'a9e90000-0000-4000-8000-0000000000e3', 'a9e90000-0000-4000-8000-0000000000d3', 'DS', 'start', '2026-06-12 07:15+08'),
  ('a9e90000-0000-4000-8000-000000000004', 'a9e90000-0000-4000-8000-0000000000a1', 'a9e90000-0000-4000-8000-0000000000e1', 'a9e90000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-06-13 07:45+08');
insert into public.dtr_entries (guard_id, store_id, work_date, detachment_id, status, hours_worked, hours_rendered, source, shift, manually_edited_at, manually_edited_by, confirmed_by, confirmed_at) values
  ('a9e90000-0000-4000-8000-000000000004', 'a9e90000-0000-4000-8000-0000000000e1', '2026-06-11', 'a9e90000-0000-4000-8000-0000000000d1', 'present', 8, 8, 'manual', 'DS',
   '2026-06-12 09:00+08', 'a9e90000-0000-4000-8000-0000000000a1', 'a9e90000-0000-4000-8000-0000000000a1', '2026-06-12 10:00+08');

-- (guard, incident, status, risk, type, hours after the incident it was filed, hours after the incident it was decided, deleted)
insert into public.guard_uirs (guard_id, submitted_by, store_id, detachment_id, client_id, incident_date, created_at, review_status, risk_category, incident_type,
                               agency_notified, guard_controllable, reviewer_id, reviewed_at, approved_by, approved_at, rejected_by, rejected_at, rejection_reason, deleted_at)
select ('a9e90000-0000-4000-8000-0000000000' || lpad(v.g::text, 2, '0'))::uuid, 'a9e90000-0000-4000-8000-0000000000a1',
       ('a9e90000-0000-4000-8000-0000000000e' || case v.g when 4 then 1 else v.g end)::uuid, ('a9e90000-0000-4000-8000-0000000000d' || case v.g when 4 then 1 else v.g end)::uuid,
       'a9e90000-0000-4000-8000-0000000000c1', v.inc::timestamptz, v.inc::timestamptz + make_interval(hours => v.filed), v.st, v.risk, v.typ,
       v.risk in ('red', 'blue'), case when v.g % 2 = 0 then true end,
       case when v.st <> 'pending' then 'a9e90000-0000-4000-8000-0000000000a1'::uuid end, case when v.st = 'for_revision' then v.inc::timestamptz + make_interval(hours => v.decided) end,
       case when v.st = 'approved' then 'a9e90000-0000-4000-8000-0000000000a1'::uuid end, case when v.st = 'approved' then v.inc::timestamptz + make_interval(hours => v.decided) end,
       case when v.st = 'rejected' then 'a9e90000-0000-4000-8000-0000000000a1'::uuid end, case when v.st = 'rejected' then v.inc::timestamptz + make_interval(hours => v.decided) end,
       case when v.st = 'rejected' then 'Duplicate' end, case when v.del then v.inc::timestamptz end
from (values
  (1, '2026-06-08 09:00+08', 'approved',     'red',    'Theft',     2,  6, false),
  (1, '2026-06-09 22:00+08', 'pending',      'orange', 'Trespass',  1,  0, false),
  (1, '2026-06-10 02:00+08', 'for_revision', 'blue',   'Fire',      3, 30, false),
  (1, '2026-06-12 14:00+08', 'rejected',     'green',  'Dispute',   1, 50, false),
  (2, '2026-06-10 10:00+08', 'approved',     'orange', 'Injury',    2, 12, false),
  (2, '2026-06-10 15:00+08', 'approved',     'red',    'Theft',     1,  9, false),
  (2, '2026-06-13 03:00+08', 'pending',      'blue',   'Vandalism', 4,  0, false),
  (3, '2026-06-12 11:00+08', 'rejected',     'green',  'Dispute',   2, 20, false),
  (3, '2026-06-14 23:30+08', 'approved',     'orange', 'Trespass',  1, 40, false),
  (4, '2026-06-13 08:00+08', 'pending',      'red',    'Fire',      3,  0, false),
  (4, '2026-06-11 12:00+08', 'approved',     'blue',   'Injury',    2, 15, false),
  (4, '2026-06-11 13:00+08', 'approved',     'green',  'Theft',     2, 15, true)
) v(g, inc, st, risk, typ, filed, decided, del);
set local session_replication_role = origin;

-- the shared reference (schema uir_stats_agreement, uir_stats_ref, diff_keys), created inside this rolled-back transaction
\ir support/uir_stats_agreement_ref.inc

-- one statement, one snapshot: the keys that differ between the reference and the live function, minus the timestamp
create function uir_stats_agreement.shape_diff(p jsonb) returns text language sql stable as $sd$
  with r as (select uir_stats_agreement.uir_stats_ref(p) a, public.uir_stats(p) b)
  select uir_stats_agreement.diff_keys(a #- '{meta,generated_at}', b #- '{meta,generated_at}',
                                       case when p ? 'keys' then (select array_agg(x) from jsonb_array_elements_text(p -> 'keys') x) end)
    from r
$sd$;
create function uir_stats_agreement.shape_total(p jsonb) returns int language sql stable as $st$
  select (public.uir_stats(p) -> 'kpis' ->> 'total')::int
$st$;
grant usage on schema uir_stats_agreement to authenticated;
grant execute on function uir_stats_agreement.uir_stats_ref(jsonb), uir_stats_agreement.diff_keys(jsonb, jsonb, text[]),
                          uir_stats_agreement.shape_diff(jsonb), uir_stats_agreement.shape_total(jsonb) to authenticated;

select set_config('request.jwt.claims', '{"role":"authenticated","sub":"a9e90000-0000-4000-8000-0000000000a1"}', true);
set local role authenticated;

-- five shapes: the whole window; the all-sites SA scope (SEVERAL detachments AND a store of a third one, so both arms of the scope OR run); the NARROW SA scope
-- (d1 + store e3, d2 excluded: the case that guards the gd_rows scope predicate, since only a scope that leaves out a site with attendance can show guard-days leaking);
-- one weekday (Wed, isodow 3); the decided basis with a status subset (the is_decided arm). Each must agree key for key AND be non-empty (two empty results agree and prove nothing).
select is(uir_stats_agreement.shape_diff('{"from":"2026-06-08","to":"2026-06-14","by":"day","basis":"incident","include_reviewers":true}'::jsonb), null,
  'whole window: every uir_stats key agrees with the reference');
select cmp_ok(uir_stats_agreement.shape_total('{"from":"2026-06-08","to":"2026-06-14","by":"day","basis":"incident"}'::jsonb), '=', 11,
  'whole window is not empty: 11 live UIRs (the deleted one is out)');

select is(uir_stats_agreement.shape_diff('{"from":"2026-06-08","to":"2026-06-14","by":"day","basis":"incident","include_reviewers":true,
  "detachment_ids":["a9e90000-0000-4000-8000-0000000000d1","a9e90000-0000-4000-8000-0000000000d2"],"store_ids":["a9e90000-0000-4000-8000-0000000000e3"]}'::jsonb), null,
  'SA scope (two detachments + a third one''s store): every uir_stats key agrees with the reference');
select cmp_ok(uir_stats_agreement.shape_total('{"from":"2026-06-08","to":"2026-06-14","by":"day","basis":"incident",
  "detachment_ids":["a9e90000-0000-4000-8000-0000000000d1","a9e90000-0000-4000-8000-0000000000d2"],"store_ids":["a9e90000-0000-4000-8000-0000000000e3"]}'::jsonb), '=', 11,
  'SA scope counts all three sites (11 UIRs); a scope that ignored store_ids or detachment_ids would show fewer');

-- a scope that EXCLUDES a site with attendance (d2: g2's 06-10 guard-day), keeping both arms of the OR (d1 by detachment, e3 by store): a live gd_rows that lost its
-- scope predicate would count d2's guard-day and diverge from the reference here, which the all-sites scope above cannot show
select is(uir_stats_agreement.shape_diff('{"from":"2026-06-08","to":"2026-06-14","by":"day","basis":"incident","include_reviewers":true,
  "detachment_ids":["a9e90000-0000-4000-8000-0000000000d1"],"store_ids":["a9e90000-0000-4000-8000-0000000000e3"]}'::jsonb), null,
  'narrow SA scope (d1 + store e3, d2 excluded): every uir_stats key agrees with the reference, guard_days included');
select cmp_ok(uir_stats_agreement.shape_total('{"from":"2026-06-08","to":"2026-06-14","by":"day","basis":"incident",
  "detachment_ids":["a9e90000-0000-4000-8000-0000000000d1"],"store_ids":["a9e90000-0000-4000-8000-0000000000e3"]}'::jsonb), '=', 8,
  'narrow SA scope is not empty and excludes d2: 8 UIRs (d1: 6, e3: 2)');

select is(uir_stats_agreement.shape_diff('{"from":"2026-06-08","to":"2026-06-14","by":"week","basis":"incident","dow":3}'::jsonb), null,
  'one weekday (dow = 3): every uir_stats key agrees with the reference');
select cmp_ok(uir_stats_agreement.shape_total('{"from":"2026-06-08","to":"2026-06-14","by":"week","basis":"incident","dow":3}'::jsonb), '=', 3,
  'dow = 3 is not empty: the three 06-10 UIRs');

select is(uir_stats_agreement.shape_diff('{"from":"2026-06-08","to":"2026-06-14","by":"day","basis":"decided","status":["for_revision","approved","rejected"]}'::jsonb), null,
  'decided basis, decided statuses: every uir_stats key agrees with the reference');
select cmp_ok(uir_stats_agreement.shape_total('{"from":"2026-06-08","to":"2026-06-14","by":"day","basis":"decided","status":["for_revision","approved","rejected"]}'::jsonb), '>', 0,
  'decided basis is not empty');

-- the judge is not blind: a live result with one key removed / one value changed must be reported by diff_keys
select isnt(uir_stats_agreement.diff_keys(public.uir_stats('{"from":"2026-06-08","to":"2026-06-14"}'::jsonb) - 'kpis', public.uir_stats('{"from":"2026-06-08","to":"2026-06-14"}'::jsonb)), null,
  'diff_keys reports a removed key (the comparison above can fail)');
select cmp_ok(uir_stats_agreement.shape_total('{"from":"2026-06-08","to":"2026-06-14","by":"day","basis":"incident","detachment_ids":["a9e90000-0000-4000-8000-0000000000d3"]}'::jsonb), '<',
              uir_stats_agreement.shape_total('{"from":"2026-06-08","to":"2026-06-14","by":"day","basis":"incident"}'::jsonb),
  'a one-detachment scope returns fewer UIRs than the whole window (the scope filter is real)');

select * from finish();
rollback;
