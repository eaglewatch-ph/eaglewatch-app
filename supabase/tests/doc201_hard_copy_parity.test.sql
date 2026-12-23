-- Parity proof between the two projections behind the Overview "Hard copies outstanding" card (migrations 20261109150000 / 20261109150100):
-- the card's numbers come from doc201_hard_copy_counts_by_detachment, the Outstanding hard copies view it drills into lists
-- doc201_copy_status rows (same filter + detachment) kept to the app's isCardRow predicate (hard-copy-card.ts): lane current, lane_state
-- active, NOT is_expired, a detachment. For every fixture detachment x lane x filter (hard_missing / promised / promise_overdue /
-- with_supervisor) the number must equal the number of rows the view lists, with undated documents (a type that never expires, and a dated
-- type whose record has no expiry) counted by BOTH. Run by `supabase test db`; everything rolls back, synthetic fixtures only.
--
-- Every aggregate is restricted to the fixture's own detachments (the stack may hold other seeded data).
-- Dates come from the database clock (PHT today); the projection takes its day as an argument, so "overdue" is reached by asking at today + 4.
begin;
create extension if not exists pgtap with schema extensions;
select plan(22);

create function pg_temp.uid(n int) returns uuid language sql immutable as $$ select ('d0c22800-0000-4000-b000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('d0c22800-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.did(n int) returns uuid language sql immutable as $$ select ('d0c22800-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.sid(n int) returns uuid language sql immutable as $$ select ('d0c22800-0000-4000-a000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Manila')::date $$;
create function pg_temp.asked() returns date language sql stable as $$ select pg_temp.today() + 4 $$;   -- the day the projections are asked about

-- users: 1 HR admin, 2 supervisor of D1
insert into auth.users (id, email, aud, role)
select pg_temp.uid(n), 'pgtap-hp-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 2) n;
update public.profiles set roles = array['admin'], status = 'active', full_name = 'HP Admin' where id = pg_temp.uid(1);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'HP Sup D1' where id = pg_temp.uid(2);

insert into public.clients (id, name) values ('d0c22800-0000-4000-8000-0000000000d1', 'pgTAP HP Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
select pg_temp.did(n), 'pgTAP HP D' || n, 'NCR', 'Pgtap City', 'd0c22800-0000-4000-8000-0000000000d1', '2025-01-01' from generate_series(1, 2) n;
insert into public.document_types (id, key, label, requires_expiry) values
  ('d0c22800-0000-4000-8000-00000000a001', 'pgtap_hp_a', 'pgTAP HP A (dated)', true),
  ('d0c22800-0000-4000-8000-00000000a002', 'pgtap_hp_u', 'pgTAP HP U (never expires)', false);
update public.document_types set chase_hard_copy = true, hr_only = false where key like 'pgtap%';  -- these stand for existing types: chased, open to supervisors
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c22800-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tu() returns uuid language sql immutable as $$ select 'd0c22800-0000-4000-8000-00000000a002'::uuid $$;

-- guards: g1..g9 and g13 (dismissed) on D1, g10 / g11 on D2, g12 on NO detachment; e101 = the D1 supervisor
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', case when n = 13 then 'dismissed' else 'on_duty' end,
       case when n in (10, 11) then pg_temp.did(2) when n = 12 then null else pg_temp.did(1) end, 'pgtap', 'hp-' || n
  from generate_series(1, 13) n;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
values (pg_temp.eid(101), 'guard', 'on_duty', pg_temp.did(1), 'pgtap', 'hp-sup', pg_temp.uid(2));
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.did(1), pg_temp.eid(101));

create function pg_temp.mk(emp int, typ uuid, expiry date) returns uuid language sql as
  $$ insert into public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date)
     values (pg_temp.eid(emp), typ, '2025-01-01', expiry) returning id $$;
create function pg_temp.gen(emp int, typ uuid) returns uuid language sql as
  $$ select generation from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.sub(n int, emp int, typ uuid) returns uuid language sql as
  $$ insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
     values (pg_temp.sid(n), pg_temp.eid(emp), typ, pg_temp.did(1), 'pending', '2031-01-01', 'renewals/pgtap-hp-' || n, pg_temp.uid(1)) returning id $$;
-- the writer, as HR; plus = days after today
create function pg_temp.pp(emp int, k text, kind text, plus int, role text, pemp uuid, puser uuid, eg uuid, sb uuid) returns void language plpgsql as $$
  declare j jsonb;
  begin
    j := public.doc201_record_hard_copy_promise(pg_temp.eid(emp), k, kind, pg_temp.today() + plus, role, pemp, puser, eg, sb, pg_temp.uid(1), pg_temp.today(), null);
    if j ->> 'status' is distinct from 'ok' then raise exception 'fixture write failed: %', j; end if;
  end $$;

-- ---- fixture documents -------------------------------------------------------------------------------------------------------
select pg_temp.mk(1, pg_temp.ta(), '2030-01-01');   -- g1  dated, hard copy missing
select pg_temp.mk(2, pg_temp.tu(), null);           -- g2  undated: a type that never expires
select pg_temp.mk(3, pg_temp.ta(), null);           -- g3  undated: a DATED type whose record has no expiry (and no renewal in flight)
select pg_temp.mk(4, pg_temp.ta(), '2020-01-01');   -- g4  expired
select pg_temp.mk(5, pg_temp.tu(), null);           -- g5  undated + a guard promise that is overdue on the asked day
select pg_temp.mk(6, pg_temp.ta(), '2030-01-01');   -- g6  dated + a promise that is still ahead
select pg_temp.mk(7, pg_temp.ta(), '2030-01-01');   -- g7  dated + an original a supervisor collected
select pg_temp.mk(8, pg_temp.ta(), '2030-01-01');   -- g8  dated + a pending renewal (pending lane) with an overdue promise on the submission
select pg_temp.mk(9, pg_temp.ta(), '2030-01-01');   -- g9  dated + a renewal with a promise that was then rejected (cancelled lane)
select pg_temp.mk(10, pg_temp.ta(), '2030-01-01');  -- g10 (D2) dated
select pg_temp.mk(11, pg_temp.tu(), null);          -- g11 (D2) undated + a promise ahead
select pg_temp.mk(12, pg_temp.ta(), '2030-01-01');  -- g12 no detachment
select pg_temp.mk(13, pg_temp.ta(), '2030-01-01');  -- g13 dismissed guard
select pg_temp.sub(1, 8, pg_temp.ta());
select pg_temp.sub(2, 9, pg_temp.ta());
select pg_temp.pp(5, 'pgtap_hp_u', 'will_submit', 2, 'guard', pg_temp.eid(5), null, pg_temp.gen(5, pg_temp.tu()), null);
select pg_temp.pp(6, 'pgtap_hp_a', 'will_submit', 5, 'guard', pg_temp.eid(6), null, pg_temp.gen(6, pg_temp.ta()), null);
select pg_temp.pp(7, 'pgtap_hp_a', 'collected', 5, 'supervisor', null, pg_temp.uid(2), pg_temp.gen(7, pg_temp.ta()), null);
select pg_temp.pp(8, 'pgtap_hp_a', 'will_submit', 2, 'guard', pg_temp.eid(8), null, null, pg_temp.sid(1));
select pg_temp.pp(9, 'pgtap_hp_a', 'will_submit', 2, 'guard', pg_temp.eid(9), null, null, pg_temp.sid(2));
update public.doc201_renewal_submissions set status = 'rejected' where id = pg_temp.sid(2);
select pg_temp.pp(11, 'pgtap_hp_u', 'will_submit', 5, 'guard', pg_temp.eid(11), null, pg_temp.gen(11, pg_temp.tu()), null);

-- ---- the card's numbers, and the rows its drill lists -------------------------------------------------------------------------
create temp table scope as
  select d.id as detachment_id, l.lane, f.filter
    from (select pg_temp.did(n) as id from generate_series(1, 2) n) d
   cross join (values ('current'), ('pending')) l(lane)
   cross join (values ('hard_missing'), ('promised'), ('promise_overdue'), ('with_supervisor')) f(filter);
-- the card: doc201_hard_copy_counts_by_detachment summed over doc keys, per lane and column
create temp table card as
  select s.detachment_id, s.lane, s.filter, coalesce(sum(case s.filter when 'hard_missing' then c.hard_missing when 'promised' then c.promised
                                                                    when 'promise_overdue' then c.overdue else c.with_supervisor end), 0)::bigint as n
    from scope s
    left join public.doc201_hard_copy_counts_by_detachment(pg_temp.asked()) c on c.detachment_id = s.detachment_id and c.lane = s.lane
   group by 1, 2, 3;
-- the drill: doc201_copy_status rows for that filter + detachment, kept to the app's isCardRow predicate (lane / active / not expired / has a detachment)
create temp table drill_rows as
  select s.detachment_id as scope_det, s.lane as scope_lane, s.filter, r.*
    from scope s
    cross join lateral public.doc201_copy_status(pg_temp.asked(), s.detachment_id, null, s.filter, null, 1000, 0) r
   where r.lane = s.lane and r.lane_state = 'active' and not r.is_expired and r.detachment_id is not null;
create temp table drill as
  select s.detachment_id, s.lane, s.filter, count(r.employee_id)::bigint as n
    from scope s left join drill_rows r on r.scope_det = s.detachment_id and r.scope_lane = s.lane and r.filter = s.filter
   group by 1, 2, 3;

select is((select count(*) from ((select * from card except select * from drill) union all (select * from drill except select * from card)) x), 0::bigint,
  'P1. every fixture detachment x lane x column: the card number equals the rows its drill lists (both directions)');
select is((select string_agg(c.detachment_id || '/' || c.lane || '/' || c.filter || ' card=' || c.n || ' drill=' || d.n, '; ')
             from card c join drill d using (detachment_id, lane, filter) where c.n <> d.n), null, 'P2. ... no disagreeing cell (the exact cells are named here when there is one)');

-- the fixture bites: known values on D1 / D2 (so an all-zero pass is impossible)
select is((select n from card where detachment_id = pg_temp.did(1) and lane = 'current' and filter = 'hard_missing'), 8::bigint,
  'P3. D1 current hard_missing = 8 (g1 g2 g3 g5 g6 g7 g8 g9; not g4 expired, not the dismissed g13)');
select is((select n from card where detachment_id = pg_temp.did(1) and lane = 'current' and filter = 'promised'), 3::bigint, 'P4. D1 current promised = 3 (g5 g6 g7)');
select is((select n from card where detachment_id = pg_temp.did(1) and lane = 'current' and filter = 'promise_overdue'), 1::bigint, 'P5. D1 current promise_overdue = 1 (g5)');
select is((select n from card where detachment_id = pg_temp.did(1) and lane = 'current' and filter = 'with_supervisor'), 1::bigint, 'P6. D1 current with_supervisor = 1 (g7)');
select is((select n from card where detachment_id = pg_temp.did(1) and lane = 'pending' and filter = 'hard_missing'), 1::bigint, 'P7. D1 pending hard_missing = 1 (g8; the rejected g9 lane is cancelled)');
select is((select n from card where detachment_id = pg_temp.did(1) and lane = 'pending' and filter = 'promise_overdue'), 1::bigint, 'P8. D1 pending promise_overdue = 1 (g8)');
select is((select n from card where detachment_id = pg_temp.did(2) and lane = 'current' and filter = 'hard_missing'), 2::bigint, 'P9. D2 current hard_missing = 2 (g10, undated g11)');
select is((select n from card where detachment_id = pg_temp.did(2) and lane = 'current' and filter = 'promised'), 1::bigint, 'P10. D2 current promised = 1 (undated g11)');

-- undated documents are in BOTH
select is((select array_agg(employee_id order by employee_id) from drill_rows where scope_det = pg_temp.did(1) and scope_lane = 'current' and filter = 'hard_missing' and expiry_date is null),
          array[pg_temp.eid(2), pg_temp.eid(3), pg_temp.eid(5)], 'P11. the drill lists the undated documents: a never-expiring type (g2, g5) and a dated type with no expiry (g3)');
select is((select count(*) from drill_rows where expiry_date is null and filter = 'hard_missing' and scope_lane = 'current'), 4::bigint, 'P12. ... 4 undated rows across both detachments (g2 g3 g5 g11), all counted by the card');
select is((select count(*) from public.doc201_hard_copy_counts_by_detachment(pg_temp.asked()) where detachment_id = pg_temp.did(1) and doc_key = 'pgtap_hp_u' and lane = 'current' and hard_missing = 2),
          1::bigint, 'P13. the counts RPC itself carries the never-expiring type (2 documents)');

-- what stays off the card, in both
select is((select count(*) from drill_rows where employee_id = pg_temp.eid(4)), 0::bigint, 'P14. the expired document (g4) is on neither');
select is((select count(*) from public.doc201_copy_status(pg_temp.asked(), null, array[pg_temp.eid(4)], 'hard_missing', null, 1000, 0) where is_expired), 1::bigint,
  'P15. ... the projection does list it, flagged is_expired, which is what the predicate drops');
select is((select count(*) from public.doc201_copy_status(pg_temp.asked(), null, array[pg_temp.eid(12)], 'hard_missing', null, 1000, 0) where detachment_id is null), 1::bigint,
  'P16. a guard with no detachment is in the projection (detachment null) ...');
select is((select count(*) from drill_rows where employee_id = pg_temp.eid(12)), 0::bigint, 'P17. ... and on no detachment line of the card or the drill');
select is((select count(*) from public.doc201_copy_status(pg_temp.asked(), null, array[pg_temp.eid(13)], null, null, 1000, 0)), 0::bigint, 'P18. a dismissed guard is in neither projection');
select is((select count(*) from public.doc201_copy_rows(pg_temp.asked(), null, array[pg_temp.eid(9)], true) where lane_state = 'cancelled'), 1::bigint,
  'P19. the fixture has a cancelled pending lane (g9: rejected renewal with a promise) ...');
select is((select count(*) from public.doc201_copy_status(pg_temp.asked(), null, array[pg_temp.eid(9)], null, null, 1000, 0) where lane_state = 'cancelled'), 0::bigint,
  'P20. ... the list never returns it, and the card does not count it');
select is((select count(*) from public.doc201_copy_status(pg_temp.asked(), null, array[pg_temp.eid(8)], null, null, 1000, 0) where lane = 'pending'), 1::bigint, 'P21. g8 has its pending lane row in the list');
select is((select count(*) from drill_rows where scope_det = pg_temp.did(1) and scope_lane = 'current' and filter = 'hard_missing' and employee_id = pg_temp.eid(1)), 1::bigint,
  'P22. the dated, plain document (g1) is listed once on hard_missing');

select * from finish();
rollback;
