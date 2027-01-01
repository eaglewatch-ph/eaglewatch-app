-- EW #699 PR 1: the facts, the stamp and the reads (supabase/migrations/20270402100100_timesheet_reads.sql). Synthetic data only; everything rolls back.
-- Stores 1 (A) and 2 (B) belong to one client with the page; 3 is merged into A at the end. Logins: 901 SA of A, 902 SA of B, 905 head SA, 914 covering A.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('69904000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.rd(actor int, store int, half date default '2026-12-01') returns jsonb language sql as $$ select public.timesheet_read(pg_temp.u(actor), array[pg_temp.u(store)], half) -> 0 $$;
create function pg_temp.stamp(store int default 1) returns text language sql as $$ select pg_temp.rd(905, store) ->> 'stamp' $$;
create function pg_temp.g(n int) returns text language sql immutable as $$ select pg_temp.u(100 + n)::text $$;
create function pg_temp.one(a jsonb, g int, d date) returns jsonb language sql as $$ select e from jsonb_array_elements(a) e where e ->> 'guard_id' = pg_temp.g(g) and e ->> 'work_date' = d::text limit 1 $$;
create function pg_temp.save(store int, g int, d date, k text, h numeric default null, hw text default 'kept') returns void language sql as $$
  insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, shift, hours, how, known_by, seen, batch_id, saved_by)
  values (pg_temp.u(store), pg_temp.u(100 + g), d, k, case when k = 'worked' then 'DS' end, h, hw, case when hw = 'filled' then 'visited' end,
          public.timesheet__seen(public.timesheet__facts(pg_temp.u(store), public.timesheet__half_start(d)), pg_temp.u(100 + g), d), gen_random_uuid(), pg_temp.u(901))
$$;
create function pg_temp.rec(store int, g int, d date, h numeric) returns void language sql as $$
  insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_worked, source)
  values (pg_temp.u(100 + g), pg_temp.u(store), d, 'present', 'DS', h, 'manual')
$$;
create function pg_temp.so(g int, t text, at timestamptz, behalf boolean default false) returns void language sql as $$
  insert into public.guard_soundoffs (guard_id, submitted_by, type, submitted_at, filed_on_behalf) values (pg_temp.u(100 + g), pg_temp.u(901), t, at, behalf)
$$;

set local session_replication_role = replica;
insert into public.clients (id, name) values (pg_temp.u(801), 'pgTAP TF client');
insert into public.timesheet_clients (client_id) values (pg_temp.u(801));
insert into public.detachments (id, name, area, city, client_id, store_group)
select pg_temp.u(n), 'pgTAP TF store ' || chr(64 + n), 'NCR', 'Pgtap City', pg_temp.u(801), 7 from generate_series(1, 3) n;
insert into auth.users (id, email, aud, role) select pg_temp.u(900 + n), 'pgtap-tf-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from unnest(array[1, 2, 5, 14]) n;
insert into public.profiles (id, email, roles, status)
select pg_temp.u(900 + n), 'pgtap-tf-' || n || '@pgtap.invalid', array['sa'], 'active' from unnest(array[1, 2, 5, 14]) n
on conflict (id) do update set roles = excluded.roles, status = excluded.status;
insert into public.employees (id, employee_type, full_name, user_id, status)
select pg_temp.u(200 + n), 'sa', 'TF SA ' || n, pg_temp.u(900 + n), 'on_duty' from unnest(array[1, 2, 5, 14]) n;
insert into public.detachment_supervisors (detachment_id, employee_id, position)
values (pg_temp.u(1), pg_temp.u(201), 'Security Assistant'), (pg_temp.u(2), pg_temp.u(202), 'Security Assistant');
insert into public.sa_client_heads (employee_id, client_id) values (pg_temp.u(205), pg_temp.u(801));
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until) values (pg_temp.u(1), pg_temp.u(214), '2026-12-14', '2026-12-15');
-- guards 1, 2, 4, 5, 6 are at A; guard 3 left A for B on the 12th; guard 7 is at B
insert into public.employees (id, employee_type, full_name, detachment_id, status)
select pg_temp.u(100 + n), 'guard', 'TF Guard ' || n, pg_temp.u(case when n in (3, 7) then 2 else 1 end), 'on_duty' from generate_series(1, 7) n;
insert into public.guard_movement_reports (submitted_by, guard_id, movement_type, effective_date, prior_detachment_id, detachment_id, applied_to_status)
values (pg_temp.u(901), pg_temp.u(103), 'assignment_order', '2026-12-12', pg_temp.u(1), pg_temp.u(2), true);
insert into public.branch_guard_slots (detachment_id, slot_number, guard_name) values (pg_temp.u(1), 1, 'Slot Person'), (pg_temp.u(2), 5, 'Group Reliever');
insert into public.idof_entries (id, detachment_id, request_type, shift, start_date) values (pg_temp.u(701), pg_temp.u(1), 'increase', 'day', '2026-01-01');
select pg_temp.rec(1, 1, '2026-12-02', 12), pg_temp.rec(1, 1, '2026-12-14', 12), pg_temp.rec(2, 1, '2026-12-03', 9.5), pg_temp.rec(2, 2, '2026-12-04', 9.5),
       pg_temp.rec(1, 3, '2026-12-05', 12), pg_temp.rec(1, 4, '2026-12-02', 12);
-- a day off saved without a store: it belongs to the guard's home store
insert into public.stores (id, name, area, detachment_id) values (pg_temp.u(601), 'pgTAP TF shop', 'NCR', pg_temp.u(1));
insert into public.dtr_entries (guard_id, store_id, work_date, status) values (pg_temp.u(102), pg_temp.u(601), '2026-12-09', 'day_off');
set local session_replication_role = origin;

-- ===== 1. the stamp ===============================================================================================================================================
create temp table s0 as select pg_temp.stamp() as v;
select ok((select v from s0) ~ '^[0-9a-f]{32}$' and (select v from s0) = pg_temp.stamp(), 'two reads with nothing changed have the same stamp');
select is(pg_temp.one(pg_temp.rd(901, 1) -> 'facts' -> 'records', 2, '2026-12-09') ->> 'status', 'day_off', 'a day off saved without a store is in');
select pg_temp.save(1, 1, '2026-12-02', 'worked', 12);
create temp table s1 as select pg_temp.stamp() as v;
-- catches: the app rebuilding a time record makes every day ask "Look again"
delete from public.dtr_entries where guard_id = pg_temp.u(101) and work_date = '2026-12-02';
select pg_temp.rec(1, 1, '2026-12-02', 12);
select is(pg_temp.stamp(), (select v from s1), 'the same record written again keeps the stamp');
select is(pg_temp.one(pg_temp.rd(901, 1) -> 'facts' -> 'days', 1, '2026-12-02') ->> 'moved', 'false', 'and the saved day has not moved');
update public.dtr_entries set hours_worked = 11 where guard_id = pg_temp.u(101) and work_date = '2026-12-02';
select isnt(pg_temp.stamp(), (select v from s1), 'edited hours change the stamp');
select is(pg_temp.one(pg_temp.rd(901, 1) -> 'facts' -> 'days', 1, '2026-12-02') ->> 'moved', 'true', 'and the saved day has moved');
create temp table s2 as select pg_temp.stamp() as v;
update public.idof_entries set attachment_url = 'https://example.invalid/a.pdf', remarks = 'x' where id = pg_temp.u(701);
update public.branch_guard_slots set guard_name = 'Other Slot Name' where detachment_id = pg_temp.u(1);
select is(pg_temp.stamp(), (select v from s2), 'an attachment on an order line or a new slot name does not change the stamp');
insert into public.idof_entries (detachment_id, request_type, shift, start_date) values (pg_temp.u(1), 'increase', 'night', '2026-01-01');
select isnt(pg_temp.stamp(), (select v from s2), 'a new order line changes the stamp');
create temp table s3 as select pg_temp.stamp() as v;
set local session_replication_role = replica;
insert into public.guard_movement_reports (submitted_by, guard_id, movement_type, effective_date, prior_detachment_id, detachment_id, applied_to_status)
values (pg_temp.u(901), pg_temp.u(105), 'assignment_order', '2026-12-08', pg_temp.u(1), pg_temp.u(2), true);
update public.employees set detachment_id = pg_temp.u(2) where id = pg_temp.u(105);
set local session_replication_role = origin;
select isnt(pg_temp.stamp(), (select v from s3), 'a transferred guard changes the stamp');
create temp table s4 as select pg_temp.stamp() as v;
select pg_temp.save(2, 4, '2026-12-03', 'day_off', null, 'filled');
select isnt(pg_temp.stamp(), (select v from s4), 'a day saved at another store for a guard on the list changes the stamp');

-- ===== 2. who sees what ===========================================================================================================================================
select ok(pg_temp.rd(902, 1) is null, 'an SA reading a store that is not theirs gets nothing, not an error');
select is(pg_temp.one(pg_temp.rd(901, 1) -> 'facts' -> 'elsewhere', 1, '2026-12-03') ->> 'detachment_id', null, 'the other store is hidden from the SA');
select is(pg_temp.one(pg_temp.rd(905, 1) -> 'facts' -> 'elsewhere', 1, '2026-12-03') ->> 'detachment_id', pg_temp.u(2)::text, 'and shown to the head SA');
-- catches: the other store's name or hours leak through any field of the answer
select ok(position(pg_temp.u(2)::text in pg_temp.rd(901, 1)::text) = 0 and position('TF store B' in pg_temp.rd(901, 1)::text) = 0
          and not jsonb_path_exists(pg_temp.rd(901, 1), '$.facts.** ? (@ == 9.5)'), 'nothing of the hidden store is in the SA''s answer');
-- a saved "worked elsewhere" at B only cancels B's record: nobody claims the guard, so no row (never "off")
select pg_temp.save(2, 1, '2026-12-03', 'other_store');
select ok(pg_temp.one(pg_temp.rd(905, 1) -> 'facts' -> 'elsewhere', 1, '2026-12-03') is null, 'a record cancelled by a saved other_store day gives no row');

-- elsewhere_changed: guard 2 saved as "worked elsewhere" at A while B says 9.5
select pg_temp.save(1, 2, '2026-12-04', 'other_store');
select is(pg_temp.one(pg_temp.rd(901, 1) -> 'facts' -> 'days', 2, '2026-12-04') ->> 'elsewhere_changed', 'false', 'unchanged hours elsewhere');
select pg_temp.save(2, 2, '2026-12-04', 'worked', 9.5);
select is(pg_temp.one(pg_temp.rd(901, 1) -> 'facts' -> 'days', 2, '2026-12-04') ->> 'elsewhere_changed', 'false', 'a check at B with the same hours is no change');
update public.timesheet_days set hours = 10.5 where detachment_id = pg_temp.u(2) and guard_id = pg_temp.u(102);
select is(pg_temp.one(pg_temp.rd(901, 1) -> 'facts' -> 'days', 2, '2026-12-04') ->> 'elsewhere_changed', 'true', 'other hours elsewhere are flagged');
select ok(not jsonb_path_exists(pg_temp.rd(901, 1), '$.facts.** ? (@ == 9.5 || @ == 10.5)'), 'by yes or no only: neither number is in the answer');

-- catches: a second request about the same guard and day, or a store checked while the other store asks about it
create temp table b0 as select pg_temp.stamp(2) as v;
insert into public.timesheet_requests (id, detachment_id, half_start, kind, guard_id, work_date, other_detachment_id, note, asked_by)
values (pg_temp.u(702), pg_temp.u(1), '2026-12-01', 'two_stores', pg_temp.u(101), '2026-12-03', pg_temp.u(2), 'note from A', pg_temp.u(901));
select ok(pg_temp.rd(905, 2) -> 'facts' -> 'requests' -> 0 ->> 'id' = pg_temp.u(702)::text and pg_temp.stamp(2) <> (select v from b0), 'the request is in the other store''s facts and changes its stamp');
select is((pg_temp.rd(902, 2) -> 'facts' -> 'requests' -> 0 ->> 'detachment_id') || (pg_temp.rd(902, 2) -> 'facts' -> 'requests' -> 0 ->> 'note'), null, 'without naming the store that asked, to somebody who may not see it');
select is((pg_temp.rd(905, 1) -> 'answers' -> pg_temp.u(702)::text)::text, '{"by": "head_sa", "may": true, "take_back": false}', 'the head SA of both stores may answer it');
select is((pg_temp.rd(901, 1) -> 'answers' -> pg_temp.u(702)::text)::text, '{"by": "head_sa", "may": false, "take_back": true}', 'the SA who asked may only take it back');

-- ===== 3. silent ==================================================================================================================================================
set local session_replication_role = replica;
select pg_temp.so(5, 'start', '2026-12-02 07:00+08', true), pg_temp.so(4, 'start', '2026-12-02 07:00+08');
select pg_temp.so(6, 'start', '2026-12-15 18:00+08', true), pg_temp.so(6, 'end', '2026-12-16 06:00+08');
set local session_replication_role = origin;
create temp table sil as select half, e from unnest(array['2026-12-01', '2026-12-16', '2027-01-01']::date[]) half,
  lateral jsonb_array_elements(public.timesheet__facts(pg_temp.u(1), half) -> 'silent') e;
create function pg_temp.sil(half date, g int) returns text language sql as $$ select (e -> 'before')::text || ' ' || (e ->> 'sounded_now') from sil s where s.half = $1 and e ->> 'guard_id' = pg_temp.g(g) $$;
-- catches: a time record typed on the DMC, or a sound-off filed for the guard, counts as the guard having sounded off
select is(pg_temp.sil('2026-12-01', 1), '[false, false] false', 'a time record without a sound-off is still silent');
select is(pg_temp.sil('2026-12-01', 4), '[false, false] true', 'the guard''s own sound-off is not');
select is(pg_temp.sil('2026-12-01', 6), '[false, false] true', 'an End sent on the 16th for the duty of the 15th belongs to the first half');
select is(pg_temp.sil('2026-12-16', 6), '[false, false] false', 'and the second half is silent');
select pg_temp.save(1, 6, '2026-12-04', 'worked', 12, 'filled'), pg_temp.save(1, 6, '2026-12-18', 'worked', 12, 'filled');
delete from sil;
insert into sil select half, e from unnest(array['2027-01-01']::date[]) half, lateral jsonb_array_elements(public.timesheet__facts(pg_temp.u(1), half) -> 'silent') e;
select is(pg_temp.sil('2027-01-01', 6), '[true, false] false', 'two half months back it sounded off, one back it was filled by hand without one');
-- catches: a fill saved again with other hours drops out of the count, and the guard is filled by hand for months without head office
update public.timesheet_days set how = 'changed', reason = 'other', note = 'test', hours = 11 where guard_id = pg_temp.u(106) and work_date = '2026-12-18';
select is((select (e -> 'before')::text from jsonb_array_elements(public.timesheet__facts(pg_temp.u(1), '2027-01-01') -> 'silent') e where e ->> 'guard_id' = pg_temp.g(6)),
          '[true, false]', 'a fill changed afterwards still rests on no record');
-- catches: a day off saved at another store hides hand-typed hours from the count, and the guard is filled for months without head office
select pg_temp.save(2, 1, d, 'day_off', null, 'filled') from unnest(array['2026-12-08', '2026-12-20']::date[]) d;
select pg_temp.save(1, 1, d, 'worked', 12, 'changed') from unnest(array['2026-12-08', '2026-12-20']::date[]) d;
select is((select (e -> 'before')::text from jsonb_array_elements(public.timesheet__facts(pg_temp.u(1), '2027-01-01') -> 'silent') e where e ->> 'guard_id' = pg_temp.g(1)),
          '[true, true]', 'typed by hand where the other store only says "day off"');

-- ===== 4. a covered store, the list, the history ==================================================================================================================
create temp table cv as select pg_temp.rd(914, 1) as r;
select is((select (r ->> 'level') || ' ' || (r ->> 'can_write') || ' ' || coalesce(r ->> 'stamp', '-') from cv), 'cover false -', 'a covering SA reads only');
-- catches: a covering SA reads the whole half month
select ok((select not exists (select 1 from cv, jsonb_each(r -> 'facts') f, lateral jsonb_array_elements(case when jsonb_typeof(f.value) = 'array' then f.value else '[]' end) e
                               where coalesce(e ->> 'work_date', e ->> 'from_date', e #>> '{}') < '2026-12-14' and f.key <> 'idofs')), 'no dated row before the cover');
select ok((select (r -> 'names') ? pg_temp.g(1) and not (r -> 'names') ? pg_temp.g(3) and r -> 'offers' = '[]' and r -> 'facts' -> 'silent' = '[]' from cv),
          'no name of a guard who was only there before, no offers');
select is(jsonb_array_length(pg_temp.rd(901, 1) -> 'offers'), 2, 'slots 1-4 of the store and slot 5 of its group are offered');
select is((select string_agg((s ->> 'name') || ':' || (s ->> 'level'), ',') from jsonb_array_elements(public.timesheet_stores(pg_temp.u(901), '2026-12-01')) s), 'pgTAP TF store A:sa', 'the SA''s list is their store');
select is((select s ->> 'cover_dates' from jsonb_array_elements(public.timesheet_stores(pg_temp.u(914), '2026-12-01')) s), '["2026-12-14", "2026-12-15"]', 'the covering SA''s list says which days');

set local session_replication_role = replica;
insert into public.timesheet_days (detachment_id, guard_id, work_date, kind, how, seen, batch_id, saved_by)
values (pg_temp.u(3), pg_temp.u(102), '2026-12-05', 'absent', 'filled', '{}', pg_temp.u(703), pg_temp.u(901));
insert into public.timesheet_log (actor, action, detachment_id, half_start, batch_id, guard_id, work_date, new)
values (pg_temp.u(901), 'save', pg_temp.u(3), '2026-12-01', pg_temp.u(703), pg_temp.u(102), '2026-12-05', '{"kind": "absent", "note": "seen", "seen": {"secret": 1}}'),
       (pg_temp.u(901), 'save', pg_temp.u(1), '2026-12-01', pg_temp.u(704), pg_temp.u(101), '2026-12-13', '{"kind": "absent"}');
set local session_replication_role = origin;
select public.merge_detachment(pg_temp.u(3), pg_temp.u(1));
select is((select string_agg((h ->> 'action') || ':' || (h ->> 'kind') || ':' || (h ->> 'who' is not null or h ->> 'who' is null)::text, ',')
             from jsonb_array_elements(public.timesheet_history(pg_temp.u(901), pg_temp.u(1), pg_temp.u(102), '2026-12-05')) h), 'save:absent:true', 'the history shows a change made at the merged store');
select ok(position('secret' in public.timesheet_history(pg_temp.u(901), pg_temp.u(1), pg_temp.u(102), '2026-12-05')::text) = 0, 'as named fields only, never the raw row');
select is(public.timesheet_history(pg_temp.u(914), pg_temp.u(1), pg_temp.u(101), '2026-12-13'), '[]'::jsonb, 'no history for a day outside the cover');
select is(public.timesheet_history(pg_temp.u(902), pg_temp.u(1), pg_temp.u(101), '2026-12-13'), '[]'::jsonb, 'nor for another store''s SA');

-- ===== waiting for the other store's half ===========================================================================================================
-- a "here" answer as it is stored: A's day says "worked elsewhere", B's worked day still waits for head office; the 14th is inside the cover
set local session_replication_role = replica;
insert into public.timesheet_days (id, detachment_id, guard_id, work_date, kind, shift, hours, how, needs, seen, batch_id, saved_by)
values (pg_temp.u(710), pg_temp.u(1), pg_temp.u(104), '2026-12-14', 'other_store', null, null, 'changed', '{}', '{}', pg_temp.u(705), pg_temp.u(905)),
       (pg_temp.u(711), pg_temp.u(2), pg_temp.u(104), '2026-12-14', 'worked', 'DS', 12.5, 'changed', '{over_order}', '{}', pg_temp.u(705), pg_temp.u(905));
insert into public.timesheet_log (actor, action, detachment_id, half_start, batch_id, guard_id, work_date, new)
values (pg_temp.u(905), 'answer:here', pg_temp.u(1), '2026-12-01', pg_temp.u(705), pg_temp.u(104), '2026-12-14', jsonb_build_object('id', pg_temp.u(710)));
set local session_replication_role = origin;
create temp table hw as select pg_temp.stamp() as v;
-- catches: A offers buttons on a day every write refuses as "waiting"
select is(pg_temp.rd(901, 1) -> 'here_waits', jsonb_build_array(jsonb_build_object('guard_id', pg_temp.g(4), 'work_date', '2026-12-14')), 'the SA is told which day waits');
select ok(position(pg_temp.u(2)::text in pg_temp.rd(901, 1)::text) = 0, 'and nothing of the store it waits for');
-- catches: a covering SA, who reads only, is given the waits of the store
select is(pg_temp.rd(914, 1) -> 'here_waits', '[]'::jsonb, 'none for a covering SA, also inside the covered days');
-- catches: the wait is put inside the facts, so an answer about the other store's day turns this store's next press into "changed"
update public.timesheet_days set needs = '{}' where id = pg_temp.u(711);
select is(concat_ws(' ', pg_temp.stamp() = (select v from hw), pg_temp.rd(901, 1) -> 'here_waits'), 't []', 'answered: no wait left, the same stamp');

-- ===== the guards added by hand =====================================================================================================================
-- one add at A in this half month, one at A in the half before, one at B
set local session_replication_role = replica;
insert into public.timesheet_guards (id, detachment_id, guard_id, from_date, to_date, added_by)
values (pg_temp.u(720), pg_temp.u(1), pg_temp.u(107), '2026-12-14', '2026-12-15', pg_temp.u(901)),
       (pg_temp.u(721), pg_temp.u(1), pg_temp.u(107), '2026-11-30', '2026-11-30', pg_temp.u(901)),
       (pg_temp.u(722), pg_temp.u(2), pg_temp.u(106), '2026-12-14', '2026-12-14', pg_temp.u(901));
set local session_replication_role = origin;
-- catches: the screen has no id to take an add off with, or lists the add of another store or half month
select is(pg_temp.rd(901, 1) -> 'added',
          jsonb_build_array(jsonb_build_object('id', pg_temp.u(720), 'guard_id', pg_temp.g(7), 'from_date', '2026-12-14', 'to_date', '2026-12-15')),
          'the SA is told who was added by hand, at this store and in this half month only');
-- catches: a covering SA, who reads only, is given the adds
select is(pg_temp.rd(914, 1) -> 'added', '[]'::jsonb, 'no adds for a covering SA, also inside the covered days');
-- catches: the adds are put inside the facts, so they count into the stamp twice over
select ok(not (pg_temp.rd(901, 1) -> 'facts') ? 'added', 'the adds are beside the facts, not inside them');

-- ===== 5. the shape of the two inner functions ====================================================================================================================
select is((select provolatile::text from pg_proc where oid = 'public.timesheet__facts(uuid, date)'::regprocedure), 's', 'timesheet__facts is STABLE: its queries share one snapshot');
select is((select count(*)::int from unnest(array['public', 'anon', 'authenticated', 'service_role']) r where has_function_privilege(r, 'public.timesheet__facts(uuid, date)', 'EXECUTE')), 0,
          'and executable by its owner only');
select throws_ok($$select public.timesheet_read(pg_temp.u(905), array(select gen_random_uuid() from generate_series(1, 26)), '2026-12-01')$$, '22023', null, 'more than 25 stores in one call is refused');

select * from finish();
rollback;
