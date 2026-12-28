-- Proof for public.uir_shortfall_by_guard (migration 20261122110000_uir_shortfall_by_guard), the per-guard aggregate behind the
-- "Guards with no UIR" modal. Run by `supabase test db`, as real session roles (`set local role` + request.jwt.claims).
--
-- Under test: uir_shortfall_by_guard(p_store_ids, p_detachment_ids, p_from, p_to, p_store_id) -> one row per guard
-- (guard_id, zero_days, one_days, last_missed_date, last_store_id, last_detachment_id, home_detachment_id), ordered by guard_id.
--   Counts: zero vs one vs >= 2 UIR days (>= 2 never listed); DISTINCT days (two posts one day = one day); both window edges are
--   inclusive; store OR detachment scope; p_store_id narrows to that store; the latest-day pick is deterministic (lowest store id on a
--   tie, null store kept as null); a DTR-arm duty day (no sound-off) counts; a trashed start is no duty day; a trashed UIR is not a UIR.
--   Multi-post: a guard on two stores one day with ONE UIR is one_days = 1 while the view (the profile's source) has TWO rows.
--   Catalog: SECURITY INVOKER, STABLE, search_path=public; anon has no EXECUTE, authenticated and service_role have it.
--   Visibility: for each real identity (admin, SA, guard) and each scope shape (store-only, detachment-only, both, empty, NULL) the
--   function's result equals the same aggregation over v_uir_shortfall_daily run under the SAME identity with the SAME arrays. Scope is
--   narrowed by the server-built arrays WITHIN the viewer's RLS scope (guard_soundoffs, dtr_entries and guard_uirs are row-scoped by RLS to the
--   viewer's detachments, 20261201100100/200); this test documents the array narrowing and does not claim RLS hides out-of-scope rows.
--   One thing is not the viewer's own view (issue 405, 20270311100000): the UIR count of a listed duty day includes UIRs filed at any site, so
--   an SA is not told a day is short when its second UIR sits at another SA's site.
-- Synthetic data only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(58);

-- ---- fixtures (privileged connection) ----------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('b5b50000-0000-4000-8000-0000000000a1', 'pgtap-usg-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b5b50000-0000-4000-8000-0000000000a2', 'pgtap-usg-sa@pgtap.invalid',    'authenticated', 'authenticated'),
  ('b5b50000-0000-4000-8000-0000000000a3', 'pgtap-usg-guard@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'b5b50000-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['sa'],    status = 'active' where id = 'b5b50000-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['guard'], status = 'active' where id = 'b5b50000-0000-4000-8000-0000000000a3';

-- UIRs-required switch (PR C): the fixture's detachments belong to a REQUIRED client with a NULL since (counts from the beginning, like McDonald's), so these
-- historical dates still count. Written with the since trigger off, inside the test transaction.
alter table public.clients disable trigger clients_uirs_required_since_guard;
insert into public.clients (id, name, uirs_required) values ('b5b50000-0000-4000-8000-000000000c01', 'pgTAP USG fixture client', true);
alter table public.clients enable trigger clients_uirs_required_since_guard;
insert into public.detachments (id, name, area, city, client_id) values
  ('b5b50000-0000-4000-8000-0000000000d1', 'PGTAP-USG det 1', 'NCR', 'Manila', 'b5b50000-0000-4000-8000-000000000c01'),
  ('b5b50000-0000-4000-8000-0000000000d2', 'PGTAP-USG det 2', 'NCR', 'Manila', 'b5b50000-0000-4000-8000-000000000c01');
-- s1 < s2 < s3 by id (the tie-break picks the lowest). s1, s3 belong to d1; s2 to d2.
insert into public.stores (id, name, area, detachment_id) values
  ('b5b50000-0000-4000-8000-0000000000e1', 'PGTAP-USG store 1', 'NCR', 'b5b50000-0000-4000-8000-0000000000d1'),
  ('b5b50000-0000-4000-8000-0000000000e2', 'PGTAP-USG store 2', 'NCR', 'b5b50000-0000-4000-8000-0000000000d2'),
  ('b5b50000-0000-4000-8000-0000000000e3', 'PGTAP-USG store 3', 'NCR', 'b5b50000-0000-4000-8000-0000000000d1');
insert into public.employees (id, employee_type, detachment_id)
select ('b5b50000-0000-4000-8000-0000000000' || lpad(to_hex(n), 2, '0'))::uuid, 'guard',
       -- home detachments: g1 -> det 1, g2 -> det 2 (its latest lacking day was at det 1, so home and last differ), the rest unassigned
       case n when 1 then 'b5b50000-0000-4000-8000-0000000000d1'::uuid when 2 then 'b5b50000-0000-4000-8000-0000000000d2'::uuid end
from generate_series(1, 11) n;
-- guards g1..g11 = ...01 .. ...0b

-- Sound-off starts. Triggers off for fixture rows (the DTR derivation would add rows of its own); back on afterwards.
set local session_replication_role = replica;
insert into public.guard_soundoffs (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at, deleted_at) values
  -- g1 (store 1): 03-10 none filed, 03-11 one, 03-12 two, 03-13 none
  ('b5b50000-0000-4000-8000-000000000001', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e1', 'b5b50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-10 09:00+08', null),
  ('b5b50000-0000-4000-8000-000000000001', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e1', 'b5b50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-11 09:00+08', null),
  ('b5b50000-0000-4000-8000-000000000001', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e1', 'b5b50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-12 09:00+08', null),
  ('b5b50000-0000-4000-8000-000000000001', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e1', 'b5b50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-13 09:00+08', null),
  -- g2: DS at store 1 and NS at store 2 on 03-10, no UIR: ONE lacking day, two rows in the view
  ('b5b50000-0000-4000-8000-000000000002', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e1', 'b5b50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-10 09:00+08', null),
  ('b5b50000-0000-4000-8000-000000000002', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e2', 'b5b50000-0000-4000-8000-0000000000d2', 'NS', 'start', '2026-03-10 20:00+08', null),
  -- g3: two posts one day, ONE UIR (filed 10:00): one_days = 1
  ('b5b50000-0000-4000-8000-000000000003', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e1', 'b5b50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-10 09:00+08', null),
  ('b5b50000-0000-4000-8000-000000000003', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e2', 'b5b50000-0000-4000-8000-0000000000d2', 'DS', 'start', '2026-03-10 13:00+08', null),
  -- g4: window edges (03-09 and 03-21 are outside 03-10..03-20; 03-10 and 03-20 are inside)
  ('b5b50000-0000-4000-8000-000000000004', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e1', 'b5b50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-09 09:00+08', null),
  ('b5b50000-0000-4000-8000-000000000004', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e1', 'b5b50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-10 00:30+08', null),
  ('b5b50000-0000-4000-8000-000000000004', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e1', 'b5b50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-20 23:30+08', null),
  ('b5b50000-0000-4000-8000-000000000004', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e1', 'b5b50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-21 09:00+08', null),
  -- g6: store 3 (detachment 1) only
  ('b5b50000-0000-4000-8000-000000000006', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e3', 'b5b50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-10 09:00+08', null),
  -- g7: latest pick: 03-10 at store 2; 03-14 at BOTH store 2 and store 1 (tie on the latest day: lowest store id wins)
  ('b5b50000-0000-4000-8000-000000000007', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e2', 'b5b50000-0000-4000-8000-0000000000d2', 'DS', 'start', '2026-03-10 09:00+08', null),
  ('b5b50000-0000-4000-8000-000000000007', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e2', 'b5b50000-0000-4000-8000-0000000000d2', 'DS', 'start', '2026-03-14 09:00+08', null),
  ('b5b50000-0000-4000-8000-000000000007', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e1', 'b5b50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-14 14:00+08', null),
  -- g8: no store, detachment 2 only (a null store survives as a null pick)
  ('b5b50000-0000-4000-8000-000000000008', 'b5b50000-0000-4000-8000-0000000000a1', null, 'b5b50000-0000-4000-8000-0000000000d2', 'DS', 'start', '2026-03-15 09:00+08', null),
  -- g9: two UIRs that day: never listed
  ('b5b50000-0000-4000-8000-000000000009', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e1', 'b5b50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-10 09:00+08', null),
  -- g10: only a TRASHED start: no duty day at all
  ('b5b50000-0000-4000-8000-00000000000a', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e1', 'b5b50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-10 09:00+08', '2026-03-12 00:00+08'),
  -- g11: one start, its only UIR is TRASHED: counts as no UIR
  ('b5b50000-0000-4000-8000-00000000000b', 'b5b50000-0000-4000-8000-0000000000a1', 'b5b50000-0000-4000-8000-0000000000e1', 'b5b50000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-03-10 09:00+08', null);

-- g5: a DTR-arm duty day (no sound-off): confirmed manual positive attendance at store 2 on 03-12
insert into public.dtr_entries (guard_id, store_id, detachment_id, work_date, shift, status, hours_worked, hours_rendered, manually_edited_by, manually_edited_at, confirmed_by, confirmed_at) values
  ('b5b50000-0000-4000-8000-000000000005', 'b5b50000-0000-4000-8000-0000000000e2', 'b5b50000-0000-4000-8000-0000000000d2', '2026-03-12', 'DS', 'present', 8, 8,
   'b5b50000-0000-4000-8000-0000000000a1', '2026-03-12 18:00+08', 'b5b50000-0000-4000-8000-0000000000a1', '2026-03-12 19:00+08');

-- UIRs at 10:00 (daytime: the night-shift attribution never moves them)
insert into public.guard_uirs (guard_id, submitted_by, incident_date, deleted_at) values
  ('b5b50000-0000-4000-8000-000000000001', 'b5b50000-0000-4000-8000-0000000000a1', '2026-03-11 10:00+08', null),
  ('b5b50000-0000-4000-8000-000000000001', 'b5b50000-0000-4000-8000-0000000000a1', '2026-03-12 10:00+08', null),
  ('b5b50000-0000-4000-8000-000000000001', 'b5b50000-0000-4000-8000-0000000000a1', '2026-03-12 11:00+08', null),
  ('b5b50000-0000-4000-8000-000000000003', 'b5b50000-0000-4000-8000-0000000000a1', '2026-03-10 10:00+08', null),
  ('b5b50000-0000-4000-8000-000000000009', 'b5b50000-0000-4000-8000-0000000000a1', '2026-03-10 10:00+08', null),
  ('b5b50000-0000-4000-8000-000000000009', 'b5b50000-0000-4000-8000-0000000000a1', '2026-03-10 11:00+08', null),
  ('b5b50000-0000-4000-8000-00000000000b', 'b5b50000-0000-4000-8000-0000000000a1', '2026-03-10 10:00+08', '2026-03-12 00:00+08');
set local session_replication_role = origin;

-- ---- second fixture (follow-up to #1991: the bounded rewrite) ------------------------------------------------------------------------------
-- Prefix b6b6. Window 2026-04-10 .. 2026-04-16. An admin and an assigned SA (detachment_supervisors row; the SA's UIR policy then shows
-- only UIRs of detachment d1). Store s1/s3 belong to d1, s2 to d2. UIRs at store s2 (detachment d2) are invisible to the SA.
insert into auth.users (id, email, aud, role) values
  ('b6b60000-0000-4000-8000-0000000000a1', 'pgtap-usg2-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b6b60000-0000-4000-8000-0000000000a2', 'pgtap-usg2-sa@pgtap.invalid',    'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'b6b60000-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['sa'],    status = 'active' where id = 'b6b60000-0000-4000-8000-0000000000a2';
-- UIRs-required switch (PR C): the fixture's detachments belong to a REQUIRED client with a NULL since (counts from the beginning, like McDonald's), so these
-- historical dates still count. Written with the since trigger off, inside the test transaction.
alter table public.clients disable trigger clients_uirs_required_since_guard;
insert into public.clients (id, name, uirs_required) values ('b6b60000-0000-4000-8000-000000000c01', 'pgTAP USG2 fixture client', true);
alter table public.clients enable trigger clients_uirs_required_since_guard;
insert into public.detachments (id, name, area, city, client_id) values
  ('b6b60000-0000-4000-8000-0000000000d1', 'PGTAP-USG2 det 1', 'NCR', 'Manila', 'b6b60000-0000-4000-8000-000000000c01'),
  ('b6b60000-0000-4000-8000-0000000000d2', 'PGTAP-USG2 det 2', 'NCR', 'Manila', 'b6b60000-0000-4000-8000-000000000c01');
insert into public.stores (id, name, area, detachment_id) values
  ('b6b60000-0000-4000-8000-0000000000e1', 'PGTAP-USG2 store 1', 'NCR', 'b6b60000-0000-4000-8000-0000000000d1'),
  ('b6b60000-0000-4000-8000-0000000000e2', 'PGTAP-USG2 store 2', 'NCR', 'b6b60000-0000-4000-8000-0000000000d2'),
  ('b6b60000-0000-4000-8000-0000000000e3', 'PGTAP-USG2 store 3', 'NCR', 'b6b60000-0000-4000-8000-0000000000d1');
-- guards g01..g16 = ...01 .. ...10; the SA's employee row carries user_id = the SA's login
insert into public.employees (id, employee_type, detachment_id)
select ('b6b60000-0000-4000-8000-0000000000' || lpad(to_hex(n), 2, '0'))::uuid, 'guard',
       case when n % 2 = 1 then 'b6b60000-0000-4000-8000-0000000000d1'::uuid end
from generate_series(1, 16) n;
insert into public.employees (id, employee_type, user_id) values ('b6b60000-0000-4000-8000-0000000000f1', 'sa', 'b6b60000-0000-4000-8000-0000000000a2');
insert into public.detachment_supervisors (detachment_id, employee_id, position)
  values ('b6b60000-0000-4000-8000-0000000000d1', 'b6b60000-0000-4000-8000-0000000000f1', 'Security Assistant');

set local session_replication_role = replica;
insert into public.guard_soundoffs (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at)
select ('b6b60000-0000-4000-8000-0000000000' || lpad(to_hex(g), 2, '0'))::uuid, 'b6b60000-0000-4000-8000-0000000000a1',
       ('b6b60000-0000-4000-8000-0000000000e' || s)::uuid, ('b6b60000-0000-4000-8000-0000000000d' || case s when '2' then '2' else '1' end)::uuid, sh, 'start', t::timestamptz
from (values
  (1,  '1', 'DS', '2026-04-12 09:00+08'),   -- g01: one visible UIR the same day: one_days
  (2,  '1', 'DS', '2026-04-12 09:00+08'),   -- g02: two visible UIRs: never listed
  (3,  '1', 'DS', '2026-04-13 09:00+08'),   -- g03: two UIRs, one HIDDEN from the SA: both count for both (not listed, issue 405)
  (4,  '1', 'NS', '2026-04-14 20:00+08'),   -- g04: NS, 02:00 and 03:00 next morning: duty day 04-14 at 2 (not listed)
  (5,  '1', 'NS', '2026-04-14 20:00+08'),   -- g05: NS, UIRs 07:59 (counts) and 08:00 (own day) next morning: 04-14 has 1
  (6,  '1', 'NS', '2026-04-16 20:00+08'),   -- g06: NS on p_to, UIR p_to+1 07:59 counts, 08:00 does not: 04-16 has 1
  (7,  '1', 'NS', '2026-04-09 20:00+08'),   -- g07: NS the night BEFORE p_from; its p_from 02:00 UIR belongs to 04-09 (outside) ...
  (7,  '1', 'NS', '2026-04-10 20:00+08'),   --       ... so p_from itself has 0 UIRs
  (8,  '1', 'DS', '2026-04-11 09:00+08'),   -- g08: one live UIR and one deleted UIR: one_days
  (9,  '1', 'DS', '2026-04-11 09:00+08'),   -- g09: two stores the same day, no UIR: ONE zero day
  (9,  '3', 'DS', '2026-04-11 14:00+08'),
  (11, '1', 'NS', '2026-04-12 23:59:59+08'),-- g11: evidence at 23:59:59 of D-1 is inside the NS probe's range (UIR 04-13 02:00 -> 04-12)
  (12, '1', 'NS', '2026-04-13 00:00:00+08'),-- g12: evidence at 00:00:00 of D belongs to D, not D-1 (UIR 04-13 02:00 stays on 04-13)
  (13, '1', 'NS', '2026-04-12 00:00:00+08'),-- g13: evidence at 00:00:00 of D-1 is inside the range (UIR 04-13 02:00 -> 04-12)
  (14, '1', 'NS', '2026-04-16 23:59:59+08'),-- g14: last second of p_to is in the window
  (15, '1', 'DS', '2026-04-17 00:00:00+08'),-- g15: first second after p_to is out
  (16, '1', 'DS', '2026-04-10 00:00:00+08'),-- g16: first second of p_from is in
  (2,  '2', 'DS', '2026-04-15 09:00+08')    -- g02 also works a store the SA does not supervise (no UIR): listed by store scope s2 only
) v(g, s, sh, t);
-- g10: DTR-arm NS duty (confirmed manual attendance, no sound-off) on 04-13; its UIR at 04-14 03:00 belongs to 04-13
insert into public.dtr_entries (guard_id, store_id, detachment_id, work_date, shift, status, hours_worked, hours_rendered, manually_edited_by, manually_edited_at, confirmed_by, confirmed_at) values
  ('b6b60000-0000-4000-8000-00000000000a', 'b6b60000-0000-4000-8000-0000000000e1', 'b6b60000-0000-4000-8000-0000000000d1', '2026-04-13', 'NS', 'present', 8, 8,
   'b6b60000-0000-4000-8000-0000000000a1', '2026-04-14 06:00+08', 'b6b60000-0000-4000-8000-0000000000a1', '2026-04-14 07:00+08');

insert into public.guard_uirs (guard_id, submitted_by, store_id, detachment_id, incident_date, deleted_at)
select ('b6b60000-0000-4000-8000-0000000000' || lpad(to_hex(g), 2, '0'))::uuid, 'b6b60000-0000-4000-8000-0000000000a1',
       ('b6b60000-0000-4000-8000-0000000000e' || s)::uuid, ('b6b60000-0000-4000-8000-0000000000d' || case s when '2' then '2' else '1' end)::uuid, t::timestamptz, del::timestamptz
from (values
  (1,  '1', '2026-04-12 10:00+08', null),
  (2,  '1', '2026-04-12 10:00+08', null), (2, '1', '2026-04-12 11:00+08', null),
  (3,  '1', '2026-04-13 10:00+08', null), (3, '2', '2026-04-13 11:00+08', null),       -- the second is at store 2 / detachment 2: hidden from the SA
  (4,  '1', '2026-04-15 02:00+08', null), (4, '1', '2026-04-15 03:00+08', null),
  (5,  '1', '2026-04-15 07:59+08', null), (5, '1', '2026-04-15 08:00+08', null),
  (6,  '1', '2026-04-17 07:59+08', null), (6, '1', '2026-04-17 08:00+08', null),
  (7,  '1', '2026-04-10 02:00+08', null),
  (8,  '1', '2026-04-11 10:00+08', null), (8, '1', '2026-04-11 11:00+08', '2026-04-13 00:00+08'),
  (10, '1', '2026-04-14 03:00+08', null),
  (11, '1', '2026-04-13 02:00+08', null),
  (12, '1', '2026-04-13 02:00+08', null),
  (13, '1', '2026-04-13 02:00+08', null)
) v(g, s, t, del);
set local session_replication_role = origin;

-- The independent expectation: the same aggregation, written out over the view (distinct-on for the latest pick).
create function public.pgtap_uir_expected(p_store_ids uuid[], p_detachment_ids uuid[], p_from date, p_to date, p_store_id uuid default null)
returns table (guard_id uuid, zero_days integer, one_days integer, last_missed_date date, last_store_id uuid, last_detachment_id uuid)
language sql stable security invoker set search_path = public as $f$
  with r as (
    select v.guard_id, v.report_date, v.uir_count, v.store_id, v.detachment_id
    from public.v_uir_shortfall_daily v
    where v.uir_count < 2 and v.report_date >= p_from and v.report_date <= p_to
      and (v.detachment_id = any(p_detachment_ids) or (v.detachment_id is null and v.store_id = any(p_store_ids)))
      and (p_store_id is null or v.store_id = p_store_id)
  ), a as (
    select r.guard_id,
           count(distinct r.report_date) filter (where r.uir_count = 0)::int as z,
           count(distinct r.report_date) filter (where r.uir_count = 1)::int as o,
           max(r.report_date) as lm
    from r group by r.guard_id
  ), l as (
    select distinct on (r.guard_id) r.guard_id, r.store_id, r.detachment_id
    from r order by r.guard_id, r.report_date desc, r.store_id nulls last, r.detachment_id nulls last
  )
  select a.guard_id, a.z, a.o, a.lm, l.store_id, l.detachment_id from a join l using (guard_id) order by a.guard_id;
$f$;
grant execute on function public.pgtap_uir_expected(uuid[], uuid[], date, date, uuid) to authenticated;

-- ---- catalog ------------------------------------------------------------------------------------------------------------------------
select ok(exists (select 1 from pg_proc where oid = 'public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid,uuid,uuid[])'::regprocedure
                    and not prosecdef and provolatile = 's' and proconfig @> array['search_path=public']),
  'uir_shortfall_by_guard is SECURITY INVOKER, STABLE and pins search_path=public');
select ok(not has_function_privilege('anon', 'public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid,uuid,uuid[])', 'execute'), 'anon has no EXECUTE');
select ok(has_function_privilege('authenticated', 'public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid,uuid,uuid[])', 'execute'), 'authenticated has EXECUTE');
select ok(has_function_privilege('service_role', 'public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid,uuid,uuid[])', 'execute'), 'service_role has EXECUTE');
select ok(not exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                       where p.oid = 'public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid,uuid,uuid[])'::regprocedure and a.grantee = 0),
  'no PUBLIC grant on the function');

-- ---- values as the admin (all duty rows readable), scope = both arrays ------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"b5b50000-0000-4000-8000-0000000000a1"}', true);

select results_eq(
  $$select guard_id, zero_days, one_days, last_missed_date, last_store_id, last_detachment_id from public.uir_shortfall_by_guard(
      array['b5b50000-0000-4000-8000-0000000000e1','b5b50000-0000-4000-8000-0000000000e2','b5b50000-0000-4000-8000-0000000000e3']::uuid[],
      array['b5b50000-0000-4000-8000-0000000000d1','b5b50000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-10', '2026-03-20')$$,
  $$values
    ('b5b50000-0000-4000-8000-000000000001'::uuid, 2, 1, '2026-03-13'::date, 'b5b50000-0000-4000-8000-0000000000e1'::uuid, 'b5b50000-0000-4000-8000-0000000000d1'::uuid),
    ('b5b50000-0000-4000-8000-000000000002'::uuid, 1, 0, '2026-03-10'::date, 'b5b50000-0000-4000-8000-0000000000e1'::uuid, 'b5b50000-0000-4000-8000-0000000000d1'::uuid),
    ('b5b50000-0000-4000-8000-000000000003'::uuid, 0, 1, '2026-03-10'::date, 'b5b50000-0000-4000-8000-0000000000e1'::uuid, 'b5b50000-0000-4000-8000-0000000000d1'::uuid),
    ('b5b50000-0000-4000-8000-000000000004'::uuid, 2, 0, '2026-03-20'::date, 'b5b50000-0000-4000-8000-0000000000e1'::uuid, 'b5b50000-0000-4000-8000-0000000000d1'::uuid),
    ('b5b50000-0000-4000-8000-000000000005'::uuid, 1, 0, '2026-03-12'::date, 'b5b50000-0000-4000-8000-0000000000e2'::uuid, 'b5b50000-0000-4000-8000-0000000000d2'::uuid),
    ('b5b50000-0000-4000-8000-000000000006'::uuid, 1, 0, '2026-03-10'::date, 'b5b50000-0000-4000-8000-0000000000e3'::uuid, 'b5b50000-0000-4000-8000-0000000000d1'::uuid),
    ('b5b50000-0000-4000-8000-000000000007'::uuid, 2, 0, '2026-03-14'::date, 'b5b50000-0000-4000-8000-0000000000e1'::uuid, 'b5b50000-0000-4000-8000-0000000000d1'::uuid),
    ('b5b50000-0000-4000-8000-000000000008'::uuid, 1, 0, '2026-03-15'::date, null::uuid,                                   'b5b50000-0000-4000-8000-0000000000d2'::uuid),
    ('b5b50000-0000-4000-8000-00000000000b'::uuid, 1, 0, '2026-03-10'::date, 'b5b50000-0000-4000-8000-0000000000e1'::uuid, 'b5b50000-0000-4000-8000-0000000000d1'::uuid)$$,
  'full fixture: zero/one days, distinct days, edges, latest pick, DTR arm, trashed start/UIR, >= 2 days never listed');

-- home_detachment_id: the guard's CURRENT home detachment (not the last lacking day's), NULL when unassigned
select results_eq(
  $$select guard_id, home_detachment_id from public.uir_shortfall_by_guard(
      array['b5b50000-0000-4000-8000-0000000000e1','b5b50000-0000-4000-8000-0000000000e2','b5b50000-0000-4000-8000-0000000000e3']::uuid[],
      array['b5b50000-0000-4000-8000-0000000000d1','b5b50000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-10', '2026-03-20')
     where guard_id in ('b5b50000-0000-4000-8000-000000000001', 'b5b50000-0000-4000-8000-000000000002', 'b5b50000-0000-4000-8000-000000000003') order by guard_id$$,
  $$values ('b5b50000-0000-4000-8000-000000000001'::uuid, 'b5b50000-0000-4000-8000-0000000000d1'::uuid),
           ('b5b50000-0000-4000-8000-000000000002'::uuid, 'b5b50000-0000-4000-8000-0000000000d2'::uuid),
           ('b5b50000-0000-4000-8000-000000000003'::uuid, null::uuid)$$,
  'home_detachment_id is the guard''s home detachment (g2: home det 2 although the last lacking day was at det 1), NULL when unassigned');
select is((select home_detachment_id from public.uir_shortfall_by_guard(array['b5b50000-0000-4000-8000-0000000000e2']::uuid[], array['b5b50000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-10', '2026-03-10')   -- migration 20261219100600: a row with a detachment is scoped by it, so the store's detachment rides along
            where guard_id = 'b5b50000-0000-4000-8000-000000000002'), 'b5b50000-0000-4000-8000-0000000000d2'::uuid,
  'home_detachment_id does not depend on the scope that listed the guard');

select is((select count(*)::int from public.uir_shortfall_by_guard(
    array['b5b50000-0000-4000-8000-0000000000e1','b5b50000-0000-4000-8000-0000000000e2','b5b50000-0000-4000-8000-0000000000e3']::uuid[],
    array['b5b50000-0000-4000-8000-0000000000d1','b5b50000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-10', '2026-03-20')
   where guard_id in ('b5b50000-0000-4000-8000-000000000009', 'b5b50000-0000-4000-8000-00000000000a')), 0,
  'a guard with two UIRs that day, and a guard whose only start is trashed, are not listed');

-- g3 multi-post: the VIEW has two rows that day (what a profile shows) but the function counts one_days = 1
select is((select count(*)::int from public.v_uir_shortfall_daily
            where guard_id = 'b5b50000-0000-4000-8000-000000000003' and report_date = '2026-03-10'), 2,
  'multi-post fixture: the view has two rows for the day (two posts)');
select results_eq(
  $$select zero_days, one_days from public.uir_shortfall_by_guard(
      array['b5b50000-0000-4000-8000-0000000000e1','b5b50000-0000-4000-8000-0000000000e2']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1','b5b50000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-10', '2026-03-10')
     where guard_id = 'b5b50000-0000-4000-8000-000000000003'$$,
  $$values (0, 1)$$,
  'multi-post fixture: two posts one day with one UIR is one_days = 1 (one day)');
select results_eq(
  $$select zero_days from public.uir_shortfall_by_guard(
      array['b5b50000-0000-4000-8000-0000000000e1','b5b50000-0000-4000-8000-0000000000e2']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1','b5b50000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-10', '2026-03-10')
     where guard_id = 'b5b50000-0000-4000-8000-000000000002'$$,
  $$values (1)$$,
  'distinct days: a guard on two stores the same day with no UIR is ONE zero day');

-- window edges (g4): 03-09 and 03-21 are outside
select results_eq(
  $$select zero_days, last_missed_date from public.uir_shortfall_by_guard(array['b5b50000-0000-4000-8000-0000000000e1']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-10', '2026-03-20')
     where guard_id = 'b5b50000-0000-4000-8000-000000000004'$$,
  $$values (2, '2026-03-20'::date)$$,
  'window is inclusive at both ends: 03-10 and 03-20 count, 03-09 and 03-21 do not');
select results_eq(
  $$select zero_days from public.uir_shortfall_by_guard(array['b5b50000-0000-4000-8000-0000000000e1']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-09', '2026-03-21')
     where guard_id = 'b5b50000-0000-4000-8000-000000000004'$$,
  $$values (4)$$,
  'widening the window by a day each side picks the two edge days up');

-- store OR detachment scope
select is_empty(
  $$select guard_id from public.uir_shortfall_by_guard(array['b5b50000-0000-4000-8000-0000000000e3']::uuid[], '{}'::uuid[], '2026-03-10', '2026-03-20')$$,
  'store-only scope (migration 20261219100600): the store arm admits only rows WITHOUT a detachment, and every fixture row at store 3 carries one (uir_queue_shortfall_row_scope.test.sql has the positive case)');
select results_eq(
  $$select guard_id from public.uir_shortfall_by_guard('{}'::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-10', '2026-03-12')
     where guard_id = 'b5b50000-0000-4000-8000-000000000006'$$,
  $$values ('b5b50000-0000-4000-8000-000000000006'::uuid)$$,
  'detachment-only scope matches a store inside the detachment (the row carries the detachment)');
select is((select count(*)::int from public.uir_shortfall_by_guard('{}'::uuid[], '{}'::uuid[], '2026-03-10', '2026-03-20')), 0, 'empty scope: no rows');
select is((select count(*)::int from public.uir_shortfall_by_guard(null, null, '2026-03-10', '2026-03-20')), 0, 'NULL scope arrays: no rows');
select is((select count(*)::int from public.uir_shortfall_by_guard(array['b5b50000-0000-4000-8000-0000000000e1']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-20', '2026-03-10')), 0, 'reversed window: no rows');

-- p_store_id narrows; the latest pick then comes from that store's rows (g7: 03-14 at store 2)
select results_eq(
  $$select guard_id, zero_days, last_store_id from public.uir_shortfall_by_guard(
      array['b5b50000-0000-4000-8000-0000000000e1','b5b50000-0000-4000-8000-0000000000e2']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1','b5b50000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-10', '2026-03-20',
      'b5b50000-0000-4000-8000-0000000000e2')$$,
  $$values ('b5b50000-0000-4000-8000-000000000002'::uuid, 1, 'b5b50000-0000-4000-8000-0000000000e2'::uuid),
           ('b5b50000-0000-4000-8000-000000000003'::uuid, 0, 'b5b50000-0000-4000-8000-0000000000e2'::uuid),
           ('b5b50000-0000-4000-8000-000000000005'::uuid, 1, 'b5b50000-0000-4000-8000-0000000000e2'::uuid),
           ('b5b50000-0000-4000-8000-000000000007'::uuid, 2, 'b5b50000-0000-4000-8000-0000000000e2'::uuid)$$,
  'p_store_id keeps only that store''s rows and picks the latest within them');
select is((select last_store_id from public.uir_shortfall_by_guard(
    array['b5b50000-0000-4000-8000-0000000000e1','b5b50000-0000-4000-8000-0000000000e2']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1','b5b50000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-10', '2026-03-20')
   where guard_id = 'b5b50000-0000-4000-8000-000000000007'), 'b5b50000-0000-4000-8000-0000000000e1'::uuid,
  'tie on the latest day: the lowest store id is picked');

-- ordering: by guard_id
select ok((select array_agg(guard_id) = array_agg(guard_id order by guard_id) from public.uir_shortfall_by_guard(
    array['b5b50000-0000-4000-8000-0000000000e1','b5b50000-0000-4000-8000-0000000000e2','b5b50000-0000-4000-8000-0000000000e3']::uuid[],
    array['b5b50000-0000-4000-8000-0000000000d1','b5b50000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-10', '2026-03-20')),
  'rows come back in guard_id order');

-- ---- visibility: the function equals the same aggregation over the view, under each real identity and scope shape ---------------------
reset role;

-- admin
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"b5b50000-0000-4000-8000-0000000000a1"}', true);
set local role authenticated;
select results_eq(
  $$select guard_id, zero_days, one_days, last_missed_date, last_store_id, last_detachment_id from public.uir_shortfall_by_guard(array['b5b50000-0000-4000-8000-0000000000e1']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-01', '2026-03-31')$$,
  $$select * from public.pgtap_uir_expected(array['b5b50000-0000-4000-8000-0000000000e1']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-01', '2026-03-31')$$,
  'admin, store-only scope: function = aggregation over the view');
select results_eq(
  $$select guard_id, zero_days, one_days, last_missed_date, last_store_id, last_detachment_id from public.uir_shortfall_by_guard('{}'::uuid[], array['b5b50000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-01', '2026-03-31')$$,
  $$select * from public.pgtap_uir_expected('{}'::uuid[], array['b5b50000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-01', '2026-03-31')$$,
  'admin, detachment-only scope: function = aggregation over the view');
select results_eq(
  $$select guard_id, zero_days, one_days, last_missed_date, last_store_id, last_detachment_id from public.uir_shortfall_by_guard(array['b5b50000-0000-4000-8000-0000000000e1','b5b50000-0000-4000-8000-0000000000e2']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-01', '2026-03-31')$$,
  $$select * from public.pgtap_uir_expected(array['b5b50000-0000-4000-8000-0000000000e1','b5b50000-0000-4000-8000-0000000000e2']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-01', '2026-03-31')$$,
  'admin, head scope (both arrays): function = aggregation over the view');
select isnt_empty($$select guard_id, zero_days, one_days, last_missed_date, last_store_id, last_detachment_id from public.uir_shortfall_by_guard(array['b5b50000-0000-4000-8000-0000000000e1']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-01', '2026-03-31')$$,
  'admin sees the fixture (the equalities above are not vacuous)');

-- SA (role-wide read of sound-offs and DTR; UIR visibility is scoped, so uir_count is the SA's own view of it)
reset role;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"b5b50000-0000-4000-8000-0000000000a2"}', true);
set local role authenticated;
select results_eq(
  $$select guard_id, zero_days, one_days, last_missed_date, last_store_id, last_detachment_id from public.uir_shortfall_by_guard(array['b5b50000-0000-4000-8000-0000000000e1']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-01', '2026-03-31')$$,
  $$select * from public.pgtap_uir_expected(array['b5b50000-0000-4000-8000-0000000000e1']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-01', '2026-03-31')$$,
  'SA, store-only scope: function = aggregation over the view under the same identity');
select results_eq(
  $$select guard_id, zero_days, one_days, last_missed_date, last_store_id, last_detachment_id from public.uir_shortfall_by_guard('{}'::uuid[], array['b5b50000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-01', '2026-03-31')$$,
  $$select * from public.pgtap_uir_expected('{}'::uuid[], array['b5b50000-0000-4000-8000-0000000000d2']::uuid[], '2026-03-01', '2026-03-31')$$,
  'SA, detachment-only scope: function = aggregation over the view under the same identity');
select results_eq(
  $$select guard_id, zero_days, one_days, last_missed_date, last_store_id, last_detachment_id from public.uir_shortfall_by_guard(array['b5b50000-0000-4000-8000-0000000000e1','b5b50000-0000-4000-8000-0000000000e2']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-01', '2026-03-31')$$,
  $$select * from public.pgtap_uir_expected(array['b5b50000-0000-4000-8000-0000000000e1','b5b50000-0000-4000-8000-0000000000e2']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-01', '2026-03-31')$$,
  'SA, head scope: function = aggregation over the view under the same identity');
select is((select count(*)::int from public.uir_shortfall_by_guard('{}'::uuid[], '{}'::uuid[], '2026-03-01', '2026-03-31')), 0, 'SA, empty scope: no rows');

-- a plain guard (reads only their own sound-offs; none here): equality still holds, and it is empty
reset role;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"b5b50000-0000-4000-8000-0000000000a3"}', true);
set local role authenticated;
select results_eq(
  $$select guard_id, zero_days, one_days, last_missed_date, last_store_id, last_detachment_id from public.uir_shortfall_by_guard(array['b5b50000-0000-4000-8000-0000000000e1','b5b50000-0000-4000-8000-0000000000e2']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-01', '2026-03-31')$$,
  $$select * from public.pgtap_uir_expected(array['b5b50000-0000-4000-8000-0000000000e1','b5b50000-0000-4000-8000-0000000000e2']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-01', '2026-03-31')$$,
  'guard identity: function = aggregation over the view under the same identity');
select is((select count(*)::int from public.uir_shortfall_by_guard(array['b5b50000-0000-4000-8000-0000000000e1']::uuid[], array['b5b50000-0000-4000-8000-0000000000d1']::uuid[], '2026-03-01', '2026-03-31')), 0,
  'guard identity: sees none of the other guards'' duty rows');

-- ---- bounded rewrite: equivalence with the OLD body, as admin AND as an assigned SA ------------------------------------------------------------
-- The reference below is the body of 20261122110000 (reads v_uir_shortfall_daily), written out in full, all seven output columns.
reset role;
create function public.pgtap_uir_old_body(p_store_ids uuid[], p_detachment_ids uuid[], p_from date, p_to date, p_store_id uuid default null)
returns table (guard_id uuid, zero_days integer, one_days integer, last_missed_date date, last_store_id uuid, last_detachment_id uuid, home_detachment_id uuid)
language sql stable security invoker set search_path = public as $f$
  with agg as (
  select v.guard_id,
         (count(distinct v.report_date) filter (where v.uir_count = 0))::integer as zero_days,
         (count(distinct v.report_date) filter (where v.uir_count = 1))::integer as one_days,
         max(v.report_date) as last_missed_date,
         (array_agg(v.store_id order by v.report_date desc, v.store_id nulls last, v.detachment_id nulls last))[1] as last_store_id,
         (array_agg(v.detachment_id order by v.report_date desc, v.store_id nulls last, v.detachment_id nulls last))[1] as last_detachment_id
  from public.v_uir_shortfall_daily v
  where v.uir_count < 2
    and v.report_date between p_from and p_to
    and (v.detachment_id = any(p_detachment_ids) or (v.detachment_id is null and v.store_id = any(p_store_ids)))   -- row-scope predicate of migration 20261219100600 (this reference differs from the live body only in the evidence_at bound)
    and (p_store_id is null or v.store_id = p_store_id)
  group by v.guard_id
  )
  select a.guard_id, a.zero_days, a.one_days, a.last_missed_date, a.last_store_id, a.last_detachment_id, e.detachment_id as home_detachment_id
  from agg a left join public.employees e on e.id = a.guard_id
  order by a.guard_id;
$f$;
grant execute on function public.pgtap_uir_old_body(uuid[], uuid[], date, date, uuid) to authenticated;

-- catalog: v_uir_guard_attendance gains ONE trailing column; v_uir_duty_day gains incident_date
select is((select array_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) order by a.attnum) from pg_attribute a
            where a.attrelid = 'public.v_uir_guard_attendance'::regclass and a.attnum > 0 and not a.attisdropped),
  array['guard_id:uuid', 'store_id:uuid', 'detachment_id:uuid', 'shift:text', 'report_date:date', 'evidence_at:timestamp with time zone'],
  'v_uir_guard_attendance: the five existing columns, then evidence_at timestamptz');
select is((select array_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) order by a.attnum) from pg_attribute a
            where a.attrelid = 'public.v_uir_duty_day'::regclass and a.attnum > 0 and not a.attisdropped),
  array['uir_id:uuid', 'guard_id:uuid', 'duty_date:date', 'deleted_at:timestamp with time zone', 'incident_date:timestamp with time zone'],
  'v_uir_duty_day: uir_id, guard_id, duty_date, deleted_at, incident_date');
select ok((select bool_and(coalesce(reloptions, '{}') @> array['security_invoker=true']) from pg_class where oid in ('public.v_uir_guard_attendance'::regclass, 'public.v_uir_duty_day'::regclass)),
  'both views are security_invoker');
select ok(has_table_privilege('authenticated', 'public.v_uir_guard_attendance', 'select') and has_table_privilege('service_role', 'public.v_uir_guard_attendance', 'select')
      and not has_table_privilege('anon', 'public.v_uir_guard_attendance', 'select') and not has_table_privilege('authenticated', 'public.v_uir_guard_attendance', 'insert, update, delete')
      and has_table_privilege('authenticated', 'public.v_uir_duty_day', 'select') and has_table_privilege('service_role', 'public.v_uir_duty_day', 'select')
      and not has_table_privilege('anon', 'public.v_uir_duty_day', 'select') and not has_table_privilege('authenticated', 'public.v_uir_duty_day', 'insert, update, delete'),
  'grants kept on both views: SELECT for authenticated + service_role, nothing for anon, no write privileges');
select ok(obj_description('public.v_uir_guard_attendance'::regclass, 'pg_class') like 'UIR eligibility:%'
      and obj_description('public.v_uir_duty_day'::regclass, 'pg_class') like '%evidence_at%redundant%',
  'comments: the attendance comment is kept, the duty-day comment says why the redundant evidence_at range is there');

-- evidence_at is exact: always inside its row's report_date (Manila has no DST), the sound-off's own timestamp / the Manila start of the DTR work day
select results_eq($$select count(*)::int from public.v_uir_guard_attendance where (evidence_at at time zone 'Asia/Manila')::date is distinct from report_date$$, $$values (0)$$,
  'evidence_at lies inside the row''s report_date for every row of both arms');
select results_eq(
  $$select evidence_at from public.v_uir_guard_attendance where guard_id = 'b6b60000-0000-4000-8000-00000000000b'$$,
  $$values ('2026-04-12 23:59:59+08'::timestamptz)$$, 'sound-off arm: evidence_at is the sound-off''s submitted_at (23:59:59 stays on its day)');
select results_eq(
  $$select evidence_at, report_date from public.v_uir_guard_attendance where guard_id = 'b6b60000-0000-4000-8000-00000000000c'$$,
  $$values ('2026-04-13 00:00:00+08'::timestamptz, '2026-04-13'::date)$$, 'sound-off arm: 00:00:00 belongs to its own day');
select results_eq(
  $$select evidence_at, report_date from public.v_uir_guard_attendance where guard_id = 'b6b60000-0000-4000-8000-00000000000a'$$,
  $$values ('2026-04-13 00:00:00+08'::timestamptz, '2026-04-13'::date)$$, 'DTR arm: evidence_at is the Manila start of the work day');

-- the duty-day rule at the evidence edges (the redundant range must not change a single answer)
select results_eq(
  $$select uir_id is not null, duty_date from public.v_uir_duty_day where guard_id = 'b6b60000-0000-4000-8000-00000000000b' and deleted_at is null$$,
  $$values (true, '2026-04-12'::date)$$, 'duty day: NS evidence at 23:59:59 of D-1 attributes a 02:00 UIR to D-1');
select results_eq(
  $$select duty_date from public.v_uir_duty_day where guard_id = 'b6b60000-0000-4000-8000-00000000000c' and deleted_at is null$$,
  $$values ('2026-04-13'::date)$$, 'duty day: NS evidence at 00:00:00 of D is not D-1 duty, the 02:00 UIR stays on D');
select results_eq(
  $$select duty_date from public.v_uir_duty_day where guard_id = 'b6b60000-0000-4000-8000-00000000000d' and deleted_at is null$$,
  $$values ('2026-04-12'::date)$$, 'duty day: NS evidence at 00:00:00 of D-1 attributes a 02:00 UIR to D-1');
select results_eq(
  $$select duty_date, incident_date from public.v_uir_duty_day where guard_id = 'b6b60000-0000-4000-8000-00000000000a'$$,
  $$values ('2026-04-13'::date, '2026-04-14 03:00+08'::timestamptz)$$, 'duty day: the DTR-arm NS row attributes the UIR, and incident_date is exposed');

-- the equivalence matrix: every scope shape x window x p_store_id, one identity at a time
create temp table pgtap_matrix (n int, store_ids uuid[], det_ids uuid[], p_from date, p_to date, store_id uuid) on commit drop;
grant all on pgtap_matrix to authenticated;
insert into pgtap_matrix values
  (1, array['b6b60000-0000-4000-8000-0000000000e1','b6b60000-0000-4000-8000-0000000000e2','b6b60000-0000-4000-8000-0000000000e3']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1','b6b60000-0000-4000-8000-0000000000d2']::uuid[], '2026-04-10', '2026-04-16', null),
  (2, array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], '{}'::uuid[], '2026-04-10', '2026-04-16', null),
  (3, '{}'::uuid[], array['b6b60000-0000-4000-8000-0000000000d1']::uuid[], '2026-04-10', '2026-04-16', null),
  (4, array['b6b60000-0000-4000-8000-0000000000e2']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1']::uuid[], '2026-04-10', '2026-04-16', null),
  (5, array['b6b60000-0000-4000-8000-0000000000e1','b6b60000-0000-4000-8000-0000000000e2']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1']::uuid[], '2026-04-10', '2026-04-16', 'b6b60000-0000-4000-8000-0000000000e1'),
  (6, array['b6b60000-0000-4000-8000-0000000000e1','b6b60000-0000-4000-8000-0000000000e2']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1']::uuid[], '2026-04-10', '2026-04-16', 'b6b60000-0000-4000-8000-0000000000e2'),
  (7, array['b6b60000-0000-4000-8000-0000000000e1','b6b60000-0000-4000-8000-0000000000e2','b6b60000-0000-4000-8000-0000000000e3']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1','b6b60000-0000-4000-8000-0000000000d2']::uuid[], '2026-04-11', '2026-04-15', null),
  (8, array['b6b60000-0000-4000-8000-0000000000e1','b6b60000-0000-4000-8000-0000000000e2','b6b60000-0000-4000-8000-0000000000e3']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1','b6b60000-0000-4000-8000-0000000000d2']::uuid[], '2026-04-10', '2026-04-10', null),
  (9, array['b6b60000-0000-4000-8000-0000000000e1','b6b60000-0000-4000-8000-0000000000e2','b6b60000-0000-4000-8000-0000000000e3']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1','b6b60000-0000-4000-8000-0000000000d2']::uuid[], '2026-04-16', '2026-04-16', null),
  (10, array['b6b60000-0000-4000-8000-0000000000e1','b6b60000-0000-4000-8000-0000000000e2','b6b60000-0000-4000-8000-0000000000e3']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1','b6b60000-0000-4000-8000-0000000000d2']::uuid[], '2026-04-01', '2026-04-30', null),
  (11, '{}'::uuid[], '{}'::uuid[], '2026-04-10', '2026-04-16', null),
  (12, array['b6b60000-0000-4000-8000-0000000000e1','b6b60000-0000-4000-8000-0000000000e2','b6b60000-0000-4000-8000-0000000000e3']::uuid[], array['b6b60000-0000-4000-8000-0000000000d1','b6b60000-0000-4000-8000-0000000000d2']::uuid[], '2026-04-16', '2026-04-10', null);

-- admin
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"b6b60000-0000-4000-8000-0000000000a1"}', true);
set local role authenticated;
select results_eq(
  $$select r.* from pgtap_matrix m, lateral public.uir_shortfall_by_guard(m.store_ids, m.det_ids, m.p_from, m.p_to, m.store_id) r order by m.n, r.guard_id$$,
  $$select r.* from pgtap_matrix m, lateral public.pgtap_uir_old_body(m.store_ids, m.det_ids, m.p_from, m.p_to, m.store_id) r order by m.n, r.guard_id$$,
  'admin: all seven columns equal the old body for every scope shape, window and p_store_id of the matrix');
select results_eq(
  $$select guard_id, zero_days, one_days, last_missed_date from public.uir_shortfall_by_guard(
      array['b6b60000-0000-4000-8000-0000000000e1','b6b60000-0000-4000-8000-0000000000e2','b6b60000-0000-4000-8000-0000000000e3']::uuid[],
      array['b6b60000-0000-4000-8000-0000000000d1','b6b60000-0000-4000-8000-0000000000d2']::uuid[], '2026-04-10', '2026-04-16')
     where guard_id::text like 'b6b60000%' order by guard_id$$,
  $$values
    ('b6b60000-0000-4000-8000-000000000001'::uuid, 0, 1, '2026-04-12'::date),
    ('b6b60000-0000-4000-8000-000000000002'::uuid, 1, 0, '2026-04-15'::date),
    ('b6b60000-0000-4000-8000-000000000005'::uuid, 0, 1, '2026-04-14'::date),
    ('b6b60000-0000-4000-8000-000000000006'::uuid, 0, 1, '2026-04-16'::date),
    ('b6b60000-0000-4000-8000-000000000007'::uuid, 1, 0, '2026-04-10'::date),
    ('b6b60000-0000-4000-8000-000000000008'::uuid, 0, 1, '2026-04-11'::date),
    ('b6b60000-0000-4000-8000-000000000009'::uuid, 1, 0, '2026-04-11'::date),
    ('b6b60000-0000-4000-8000-00000000000a'::uuid, 0, 1, '2026-04-13'::date),
    ('b6b60000-0000-4000-8000-00000000000b'::uuid, 0, 1, '2026-04-12'::date),
    ('b6b60000-0000-4000-8000-00000000000c'::uuid, 0, 1, '2026-04-13'::date),
    ('b6b60000-0000-4000-8000-00000000000d'::uuid, 0, 1, '2026-04-12'::date),
    ('b6b60000-0000-4000-8000-00000000000e'::uuid, 1, 0, '2026-04-16'::date),
    ('b6b60000-0000-4000-8000-000000000010'::uuid, 1, 0, '2026-04-10'::date)$$,
  'admin: the fixture''s expected rows (g03 and g04 have two UIRs a duty day and are absent; g15 starts after p_to)');

-- assigned SA (UIR, sound-off and DTR visibility are all scoped to detachment d1 since 20261201100100; g02's store-2 day at d2 is hidden from the SA.
-- g03's hidden second UIR still counts (issue 405), so g03 is the one guard where the old body, which counted only visible UIRs, differs.)
reset role;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"b6b60000-0000-4000-8000-0000000000a2"}', true);
set local role authenticated;
select results_eq(
  $$select r.* from pgtap_matrix m, lateral public.uir_shortfall_by_guard(m.store_ids, m.det_ids, m.p_from, m.p_to, m.store_id) r where r.guard_id <> 'b6b60000-0000-4000-8000-000000000003' order by m.n, r.guard_id$$,
  $$select r.* from pgtap_matrix m, lateral public.pgtap_uir_old_body(m.store_ids, m.det_ids, m.p_from, m.p_to, m.store_id) r where r.guard_id <> 'b6b60000-0000-4000-8000-000000000003' order by m.n, r.guard_id$$,
  'assigned SA: all seven columns equal the old body for every scope shape, window and p_store_id of the matrix, for every guard except g03 (the old body missed its hidden second UIR)');
select results_eq(
  $$select guard_id, zero_days, one_days from public.uir_shortfall_by_guard(
      array['b6b60000-0000-4000-8000-0000000000e1','b6b60000-0000-4000-8000-0000000000e2','b6b60000-0000-4000-8000-0000000000e3']::uuid[],
      array['b6b60000-0000-4000-8000-0000000000d1','b6b60000-0000-4000-8000-0000000000d2']::uuid[], '2026-04-10', '2026-04-16')
     where guard_id in ('b6b60000-0000-4000-8000-000000000001', 'b6b60000-0000-4000-8000-000000000002', 'b6b60000-0000-4000-8000-000000000003', 'b6b60000-0000-4000-8000-000000000004', 'b6b60000-0000-4000-8000-000000000005') order by guard_id$$,
  $$values ('b6b60000-0000-4000-8000-000000000001'::uuid, 0, 1),
           ('b6b60000-0000-4000-8000-000000000005'::uuid, 0, 1)$$,
  'SA: a visible 1-UIR day is listed (g01), a 2-UIR day is excluded and g02 is absent (its UIR-less store-2 day is a d2 sound-off: invisible to the SA since the row scope, so that zero day disappears for the SA but is still listed for an admin), g04 is absent via the overnight attribution, and g03 is absent because its second UIR, hidden from the SA, counts too');
select is((select count(*)::int from public.uir_shortfall_by_guard(
    array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], '{}'::uuid[], '2026-04-10', '2026-04-16') where guard_id::text like 'b6b60000%'),
  (select count(*)::int from public.pgtap_uir_old_body(array['b6b60000-0000-4000-8000-0000000000e1']::uuid[], '{}'::uuid[], '2026-04-10', '2026-04-16') where guard_id::text like 'b6b60000%'),
  'SA: the fixture is not vacuous (same non-zero row count as the old body)');
reset role;

-- anon: refused outright
reset role;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;
select throws_ok($$select guard_id, zero_days, one_days, last_missed_date, last_store_id, last_detachment_id from public.uir_shortfall_by_guard('{}'::uuid[], '{}'::uuid[], '2026-03-01', '2026-03-31')$$, '42501', null, 'anon cannot call it (42501)');

-- ---- the UIRs-required switch (PR C): every reader counts a short day only at a required client, from its since date ------------------------
-- A failure here lets "Guards with no UIR" (and the view behind the compliance boards) keep listing Planet Sports / OFF-client guards, or list
-- a day before the client was switched on. Prefix c4c4. Privileged; the clients are written with the since trigger off (= McDonald's after the
-- backfill, required from the beginning) except the "today" client, which goes through the trigger.
reset role;
alter table public.clients disable trigger clients_uirs_required_since_guard;
insert into public.clients (id, name, uirs_required) values
  ('c4c40000-0000-4000-8000-000000000c01', 'pgTAP USG required client', true),
  ('c4c40000-0000-4000-8000-000000000c02', 'pgTAP USG off client', false);
alter table public.clients enable trigger clients_uirs_required_since_guard;
insert into public.clients (id, name, uirs_required) values ('c4c40000-0000-4000-8000-000000000c03', 'pgTAP USG switched-on-today client', true);
insert into public.detachments (id, name, area, city, client_id) values
  ('c4c40000-0000-4000-8000-0000000000d1', 'PGTAP-USG3 det required', 'NCR', 'Manila', 'c4c40000-0000-4000-8000-000000000c01'),
  ('c4c40000-0000-4000-8000-0000000000d2', 'PGTAP-USG3 det off',      'NCR', 'Manila', 'c4c40000-0000-4000-8000-000000000c02'),
  ('c4c40000-0000-4000-8000-0000000000d3', 'PGTAP-USG3 det today',    'NCR', 'Manila', 'c4c40000-0000-4000-8000-000000000c03');
insert into public.stores (id, name, area, detachment_id) values
  ('c4c40000-0000-4000-8000-0000000000e1', 'PGTAP-USG3 store required',   'NCR', 'c4c40000-0000-4000-8000-0000000000d1'),
  ('c4c40000-0000-4000-8000-0000000000e2', 'PGTAP-USG3 store required 2', 'NCR', 'c4c40000-0000-4000-8000-0000000000d1'),
  ('c4c40000-0000-4000-8000-0000000000e3', 'PGTAP-USG3 store off',        'NCR', 'c4c40000-0000-4000-8000-0000000000d2'),
  ('c4c40000-0000-4000-8000-0000000000e4', 'PGTAP-USG3 store today',      'NCR', 'c4c40000-0000-4000-8000-0000000000d3');
-- gA: required client, no UIR · gB: OFF client, no UIR · gC: client switched on TODAY (duty yesterday + today) · gD: one ON and one OFF post the
-- same day · gE: DS + NS at the required client the same day (one guard-day, two view rows)
insert into public.employees (id, employee_type)
select ('c4c40000-0000-4000-8000-0000000000' || lpad(to_hex(n), 2, '0'))::uuid, 'guard' from generate_series(1, 5) n;
set local session_replication_role = replica;
insert into public.guard_soundoffs (guard_id, submitted_by, store_id, detachment_id, shift, type, submitted_at) values
  ('c4c40000-0000-4000-8000-000000000001', 'b5b50000-0000-4000-8000-0000000000a1', 'c4c40000-0000-4000-8000-0000000000e1', 'c4c40000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-05-04 09:00+08'),
  ('c4c40000-0000-4000-8000-000000000002', 'b5b50000-0000-4000-8000-0000000000a1', 'c4c40000-0000-4000-8000-0000000000e3', 'c4c40000-0000-4000-8000-0000000000d2', 'DS', 'start', '2026-05-04 09:00+08'),
  ('c4c40000-0000-4000-8000-000000000003', 'b5b50000-0000-4000-8000-0000000000a1', 'c4c40000-0000-4000-8000-0000000000e4', 'c4c40000-0000-4000-8000-0000000000d3', 'DS', 'start',
     ((((now() at time zone 'Asia/Manila')::date - 1)::timestamp + interval '9 hours') at time zone 'Asia/Manila')),
  ('c4c40000-0000-4000-8000-000000000003', 'b5b50000-0000-4000-8000-0000000000a1', 'c4c40000-0000-4000-8000-0000000000e4', 'c4c40000-0000-4000-8000-0000000000d3', 'DS', 'start',
     ((((now() at time zone 'Asia/Manila')::date)::timestamp + interval '9 hours') at time zone 'Asia/Manila')),
  ('c4c40000-0000-4000-8000-000000000004', 'b5b50000-0000-4000-8000-0000000000a1', 'c4c40000-0000-4000-8000-0000000000e1', 'c4c40000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-05-04 09:00+08'),
  ('c4c40000-0000-4000-8000-000000000004', 'b5b50000-0000-4000-8000-0000000000a1', 'c4c40000-0000-4000-8000-0000000000e3', 'c4c40000-0000-4000-8000-0000000000d2', 'NS', 'start', '2026-05-04 20:00+08'),
  ('c4c40000-0000-4000-8000-000000000005', 'b5b50000-0000-4000-8000-0000000000a1', 'c4c40000-0000-4000-8000-0000000000e1', 'c4c40000-0000-4000-8000-0000000000d1', 'DS', 'start', '2026-05-04 09:00+08'),
  ('c4c40000-0000-4000-8000-000000000005', 'b5b50000-0000-4000-8000-0000000000a1', 'c4c40000-0000-4000-8000-0000000000e2', 'c4c40000-0000-4000-8000-0000000000d1', 'NS', 'start', '2026-05-04 20:00+08');
set local session_replication_role = origin;

select is((select uirs_required_since from public.clients where id = 'c4c40000-0000-4000-8000-000000000c03'), (now() at time zone 'Asia/Manila')::date,
  'switch fixture: the today-client went through the trigger (since = Manila today)');
select is((select count(*)::int from public.v_uir_guard_attendance where guard_id = 'c4c40000-0000-4000-8000-000000000002'), 1,
  'switch fixture: the OFF-client guard has a duty row (so the absences below are the switch, not missing data)');

-- by-guard: required-client zero days listed (gA, gD at its ON post only, gE once for DS + NS); the OFF-client guard (gB) is absent
-- service_role claims: uir_guard_day_counts returns nothing without claims (the anon claims of the deny test above are still set)
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq(
  $$select guard_id, zero_days, one_days, last_store_id from public.uir_shortfall_by_guard(
      array['c4c40000-0000-4000-8000-0000000000e1','c4c40000-0000-4000-8000-0000000000e2','c4c40000-0000-4000-8000-0000000000e3','c4c40000-0000-4000-8000-0000000000e4']::uuid[],
      array['c4c40000-0000-4000-8000-0000000000d1','c4c40000-0000-4000-8000-0000000000d2','c4c40000-0000-4000-8000-0000000000d3']::uuid[], '2026-05-04', '2026-05-04')$$,
  $$values
    ('c4c40000-0000-4000-8000-000000000001'::uuid, 1, 0, 'c4c40000-0000-4000-8000-0000000000e1'::uuid),
    ('c4c40000-0000-4000-8000-000000000004'::uuid, 1, 0, 'c4c40000-0000-4000-8000-0000000000e1'::uuid),
    ('c4c40000-0000-4000-8000-000000000005'::uuid, 1, 0, 'c4c40000-0000-4000-8000-0000000000e1'::uuid)$$,
  'by-guard: required-client zero days listed; OFF client absent; one guard with an ON and an OFF post counts only the ON post; DS + NS at a required client is ONE day');
select set_config('request.jwt.claims', '{"role":"anon"}', true);  -- back to what the view assertions below ran with

-- the view (compliance boards): same rule, per-shift rows kept (gE has two)
select results_eq(
  $$select guard_id, store_id, shift from public.v_uir_shortfall_daily
     where guard_id::text like 'c4c40000%' and report_date = '2026-05-04' order by guard_id, shift$$,
  $$values
    ('c4c40000-0000-4000-8000-000000000001'::uuid, 'c4c40000-0000-4000-8000-0000000000e1'::uuid, 'DS'),
    ('c4c40000-0000-4000-8000-000000000004'::uuid, 'c4c40000-0000-4000-8000-0000000000e1'::uuid, 'DS'),
    ('c4c40000-0000-4000-8000-000000000005'::uuid, 'c4c40000-0000-4000-8000-0000000000e1'::uuid, 'DS'),
    ('c4c40000-0000-4000-8000-000000000005'::uuid, 'c4c40000-0000-4000-8000-0000000000e2'::uuid, 'NS')$$,
  'v_uir_shortfall_daily: no row for the OFF client or the OFF post of a mixed guard; both shifts of a required client stay');
-- v_uir_deviations (Deviations / Non-compliance Lacking) reads the view: no Lacking row at an OFF client, one per shift at a required one
select results_eq(
  $$select guard_id from public.v_uir_deviations where kind = 'lacking' and deviation_date = '2026-05-04' and guard_id::text like 'c4c40000%' order by guard_id$$,
  $$values ('c4c40000-0000-4000-8000-000000000001'::uuid), ('c4c40000-0000-4000-8000-000000000004'::uuid),
           ('c4c40000-0000-4000-8000-000000000005'::uuid), ('c4c40000-0000-4000-8000-000000000005'::uuid)$$,
  'v_uir_deviations lacking: none for the OFF client (gB) or the OFF post (gD), one per shift for DS + NS at a required client');

-- a client switched on TODAY: yesterday does not count, today does
select results_eq(
  $$select report_date from public.v_uir_shortfall_daily where guard_id = 'c4c40000-0000-4000-8000-000000000003'$$,
  $$values ((now() at time zone 'Asia/Manila')::date)$$,
  'v_uir_shortfall_daily: a client switched on today counts today and not yesterday');
select set_config('request.jwt.claims', '{"role":"service_role"}', true);  -- uir_guard_day_counts returns nothing without claims
select results_eq(
  $$select zero_days, one_days, last_missed_date from public.uir_shortfall_by_guard(
      array['c4c40000-0000-4000-8000-0000000000e4']::uuid[], array['c4c40000-0000-4000-8000-0000000000d3']::uuid[],
      (now() at time zone 'Asia/Manila')::date - 1, (now() at time zone 'Asia/Manila')::date)$$,
  $$values (1, 0, (now() at time zone 'Asia/Manila')::date)$$,
  'by-guard: a client switched on today lists today only (zero_days 1, yesterday not counted)');

reset role;
select * from finish();
rollback;
