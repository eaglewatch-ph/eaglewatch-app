-- Proof for the server-side Non-compliance functions, executed as the real session roles (`set local role` +
-- request.jwt.claims) against the fully replayed schema. Run by `supabase test db`.
--
-- Under test (supabase/migrations/20261109100000_non_compliance_view.sql):
--   inspection_guard_name_match   ported from the former lib/deviations/inspection-name-match.ts (deleted in this PR) (two-token limitation kept)
--   non_compliance_rows           the normalized deviation rows; row_key = legacy action key (may collide), row_uid = unique
--   non_compliance_view           summary (counts, leaderboards, duty warnings) + requested pages, evaluated once
--   non_compliance_actions        action histories for page keys, scoped by key AND detachment
--   non_compliance_earliest       lower bound of every row_date (the "All" period chip)
--   v_dtr_noncompliance_incidents gains source_id as its LAST column (security_invoker + grants untouched)
-- All five functions are SECURITY INVOKER: what a viewer sees is what RLS shows them.
--
-- Fixture map (period P = 2026-03-01 .. 2026-03-31, scope {D1, D2}, client 'mcdonalds'). Hand-built dtr_entries /
-- soundoffs: user triggers on guard_soundoffs and detachment_supervisors are disabled for the fixtures (the soundoff trigger
-- would derive dtr rows; the SA-uniqueness trigger would refuse the two-SA tie-break fixture). Everything rolls back.
--   attendance (7): unmanned D1 03-05; late_start G1 03-10; late_start G2 03-12 x2 (two sound-offs, same key); missing_end G3
--                   03-15 (D2); seven_day G7 03-07; two_off G8 03-11
--   uir (6):        for_revision G1 03-11; rejected G2 03-12 (D2); lacking G1 03-10, G2 03-12, GL 03-20 DS + NS (same row_key)
--   inspection (8): I1 G2 haircut+bearing (sa_id = SA1); I2 typed 'Sg. Reyes, Pedro' -> G3; I3 typed 'Lumbao Rodel' (ambiguous);
--                   I4 03-01 23:30Z (= 03-02 PHT); I5 03-01 16:00Z (= 03-02 00:00 PHT); I6 03-02 16:00Z (= 03-03 00:00 PHT);
--                   I7 03-01 15:59:59Z (= 03-01 PHT)
--   May:  25 haircut inspections with the SAME submitted_at (paging / keyset ties)
--   June: 2026-06-10 mix of timed (late starts) and NULL-time (unmanned, missing_end) attendance rows (keyset NULL arms)
--   D5:   earliest-date fixture (soundoff 01-10 23:30Z, inspection 01-09 17:00Z)
--   D8-D10 (November, outside every scope above): late-start-in-Manila-time proofs read straight from v_dtr_noncompliance_incidents
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs).
begin;
create extension if not exists pgtap with schema extensions;
select plan(152);

set local timezone = 'UTC';

-- ---- fixtures, created as the privileged connection --------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a9c00001-0000-4000-8000-000000000001', 'pgtap-nc-admin@pgtap.invalid',  'authenticated', 'authenticated'),
  ('a9c00001-0000-4000-8000-000000000002', 'pgtap-nc-sa1@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a9c00001-0000-4000-8000-000000000003', 'pgtap-nc-sa2@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a9c00001-0000-4000-8000-000000000004', 'pgtap-nc-guard@pgtap.invalid',  'authenticated', 'authenticated'),
  ('a9c00001-0000-4000-8000-000000000005', 'pgtap-nc-dm@pgtap.invalid',     'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active', full_name = 'pgTAP NC Admin' where id = 'a9c00001-0000-4000-8000-000000000001';
update public.profiles set roles = array['sa'],    status = 'active', full_name = 'pgTAP NC Sa1'   where id = 'a9c00001-0000-4000-8000-000000000002';
update public.profiles set roles = array['sa'],    status = 'active', full_name = 'pgTAP NC Sa2'   where id = 'a9c00001-0000-4000-8000-000000000003';
update public.profiles set roles = array['guard'], status = 'active', full_name = null             where id = 'a9c00001-0000-4000-8000-000000000004';
update public.profiles set roles = array['admin', 'department_manager'], status = 'active' where id = 'a9c00001-0000-4000-8000-000000000005';

-- UIRs-required switch (PR C): REQUIRED with a NULL since (counts from the beginning), written with the since trigger off.
alter table public.clients disable trigger clients_uirs_required_since_guard;
insert into public.clients (id, name, uirs_required) values ('a9c00004-0000-4000-8000-000000000001', 'pgTAP NC Client', true);
alter table public.clients enable trigger clients_uirs_required_since_guard;
insert into public.detachments (id, name, area, city, client_id, start_date, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end) values
  ('a9c00003-0000-4000-8000-000000000001', 'pgTAP NC Alpha Store',      'NCR', 'Pgtap City', 'a9c00004-0000-4000-8000-000000000001', '2025-01-01', '08:00', '16:00', null, null),
  ('a9c00003-0000-4000-8000-000000000002', 'pgTAP NC Beta 100% Store',  'NCR', 'Pgtap City', 'a9c00004-0000-4000-8000-000000000001', '2025-01-01', '09:00', '17:00', '20:00', '04:00'),
  ('a9c00003-0000-4000-8000-000000000005', 'pgTAP NC Earliest Store',   'NCR', 'Pgtap City', 'a9c00004-0000-4000-8000-000000000001', '2025-01-01', null, null, '07:00', '19:00');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('a9c00003-0000-4000-8000-000000000003', 'pgTAP NC Gamma Store',      'NCR', 'Pgtap City', 'a9c00004-0000-4000-8000-000000000001', '2025-01-01'),
  ('a9c00003-0000-4000-8000-000000000006', 'pgTAP NC Empty Store',      'NCR', 'Pgtap City', 'a9c00004-0000-4000-8000-000000000001', '2025-01-01');

-- SA1 'Zeta, Sam' (user US1), SA2 'Alpha, Amy' (user US2); guards G1..G8, GW (warning only), GL (UIR-lacking only).
insert into public.employees (id, employee_type, full_name, guard_code, user_id) values
  ('a9c00002-0000-4000-8000-000000000001', 'sa',    'Zeta, Sam',        null, 'a9c00001-0000-4000-8000-000000000002'),
  ('a9c00002-0000-4000-8000-000000000002', 'sa',    'Alpha, Amy',       null, 'a9c00001-0000-4000-8000-000000000003');
insert into public.employees (id, employee_type, full_name, guard_code) values
  ('a9c00002-0000-4000-8000-000000000011', 'guard', 'Nene, Tito A.',      'NC-G1'),
  ('a9c00002-0000-4000-8000-000000000012', 'guard', 'Santos, Maria B.',  'NC-G2'),
  ('a9c00002-0000-4000-8000-000000000013', 'guard', 'Reyes, Pedro',      'NC-G3'),
  ('a9c00002-0000-4000-8000-000000000014', 'guard', 'Lumbao, Rodel',        'NC-G4'),
  ('a9c00002-0000-4000-8000-000000000015', 'guard', 'Lumbao, Rodel C.',     'NC-G5'),
  ('a9c00002-0000-4000-8000-000000000016', 'guard', 'Dela, Cruz Q.',     'NC-G6'),
  ('a9c00002-0000-4000-8000-000000000017', 'guard', 'Streak, Sam',       'NC-G7'),
  ('a9c00002-0000-4000-8000-000000000018', 'guard', 'Rest, Rita',        'NC-G8'),
  ('a9c00002-0000-4000-8000-000000000019', 'guard', 'Warning, Wanda',    'NC-GW'),
  ('a9c00002-0000-4000-8000-00000000001a', 'guard', 'Lacking, Lee',      'NC-GL');

-- SA1 supervises D1, D2, D3; SA2 supervises D1 as well (two SAs on one store: the attribution tie-break fixture).
alter table public.detachment_supervisors disable trigger user;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('a9c00003-0000-4000-8000-000000000001', 'a9c00002-0000-4000-8000-000000000001', 'Security Assistant'),
  ('a9c00003-0000-4000-8000-000000000002', 'a9c00002-0000-4000-8000-000000000001', 'Security Assistant'),
  ('a9c00003-0000-4000-8000-000000000003', 'a9c00002-0000-4000-8000-000000000001', 'Security Assistant'),
  ('a9c00003-0000-4000-8000-000000000001', 'a9c00002-0000-4000-8000-000000000002', 'Security Assistant');
alter table public.detachment_supervisors enable trigger user;

-- Sound-offs (starts), judged in Manila time against the store's SAVED shift start (grace 15 min). D1 saves DS 08:00: its 09:00Z / 09:30Z /
-- 10:00Z starts (17:00-18:00 PHT) are late. D2 saves DS 09:00 and NS 20:00: GL's 01:00Z DS (09:00 PHT) and 12:00Z NS (20:00 PHT) are on time.
-- D5 saves NS 07:00: the 23:30Z NS start (07:30 PHT on the NEXT Manila date) is 30 minutes late (cross-midnight date proof).
alter table public.guard_soundoffs disable trigger user;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  ('a9c00005-0000-4000-8000-000000000001', 'a9c00002-0000-4000-8000-000000000011', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000001', 'DS', 'start', '2026-03-10 09:00+00'),
  ('a9c00005-0000-4000-8000-000000000002', 'a9c00002-0000-4000-8000-000000000012', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000001', 'DS', 'start', '2026-03-12 09:00+00'),
  ('a9c00005-0000-4000-8000-000000000003', 'a9c00002-0000-4000-8000-000000000012', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000001', 'DS', 'start', '2026-03-12 09:30+00'),
  ('a9c00005-0000-4000-8000-000000000004', 'a9c00002-0000-4000-8000-00000000001a', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000002', 'DS', 'start', '2026-03-20 01:00+00'),
  ('a9c00005-0000-4000-8000-000000000005', 'a9c00002-0000-4000-8000-00000000001a', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000002', 'NS', 'start', '2026-03-20 12:00+00'),
  ('a9c00005-0000-4000-8000-000000000006', 'a9c00002-0000-4000-8000-000000000014', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000001', 'DS', 'start', '2026-06-10 10:00+00'),
  ('a9c00005-0000-4000-8000-000000000007', 'a9c00002-0000-4000-8000-000000000015', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000001', 'DS', 'start', '2026-06-10 09:00+00'),
  ('a9c00005-0000-4000-8000-000000000008', 'a9c00002-0000-4000-8000-000000000011', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000005', 'NS', 'start', '2026-01-10 23:30+00');
alter table public.guard_soundoffs enable trigger user;

-- Manila-time late-start fixtures (November, stores D8-D12 sit outside every scope above; they are read straight from the incidents view).
--   D8  saved DS 09:00        D9  saved DS 07:30, NO NS window     D10 saved NS 18:00      D11 saved NS 00:00
--   D12 DS start saved WITHOUT its end (not a saved window) and no NS window at all
insert into public.detachments (id, name, area, city, client_id, start_date, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end) values
  ('a9c00003-0000-4000-8000-000000000008', 'pgTAP NC Late D8',  'NCR', 'Pgtap City', 'a9c00004-0000-4000-8000-000000000001', '2025-01-01', '09:00', '17:00', null,    null),
  ('a9c00003-0000-4000-8000-000000000009', 'pgTAP NC Late D9',  'NCR', 'Pgtap City', 'a9c00004-0000-4000-8000-000000000001', '2025-01-01', '07:30', '15:30', null,    null),
  ('a9c00003-0000-4000-8000-00000000000a', 'pgTAP NC Late D10', 'NCR', 'Pgtap City', 'a9c00004-0000-4000-8000-000000000001', '2025-01-01', null,    null,    '18:00', '06:00'),
  ('a9c00003-0000-4000-8000-00000000000b', 'pgTAP NC Late D11', 'NCR', 'Pgtap City', 'a9c00004-0000-4000-8000-000000000001', '2025-01-01', null,    null,    '00:00', '08:00'),
  ('a9c00003-0000-4000-8000-00000000000c', 'pgTAP NC Late D12', 'NCR', 'Pgtap City', 'a9c00004-0000-4000-8000-000000000001', '2025-01-01', '09:00', null,    null,    null);
alter table public.guard_soundoffs disable trigger user;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  ('a9c00005-0000-4000-8000-0000000000a1', 'a9c00002-0000-4000-8000-000000000011', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000008', 'DS', 'start', '2026-11-02 01:15+00'),
  ('a9c00005-0000-4000-8000-0000000000a2', 'a9c00002-0000-4000-8000-000000000011', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000008', 'DS', 'start', '2026-11-03 01:16+00'),
  ('a9c00005-0000-4000-8000-0000000000a3', 'a9c00002-0000-4000-8000-000000000011', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000008', 'DS', 'start', '2026-11-04 01:15:59+00'),
  ('a9c00005-0000-4000-8000-0000000000b1', 'a9c00002-0000-4000-8000-000000000011', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000009', 'DS', 'start', '2026-11-05 23:30+00'),
  ('a9c00005-0000-4000-8000-0000000000b2', 'a9c00002-0000-4000-8000-000000000012', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000009', 'DS', 'start', '2026-11-05 23:50+00'),
  ('a9c00005-0000-4000-8000-0000000000b3', 'a9c00002-0000-4000-8000-000000000013', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000009', 'DS', 'start', '2026-11-07 02:00+00'),
  ('a9c00005-0000-4000-8000-0000000000b4', 'a9c00002-0000-4000-8000-000000000011', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000009', 'NS', 'start', '2026-11-06 12:00+00'),
  ('a9c00005-0000-4000-8000-0000000000c1', 'a9c00002-0000-4000-8000-000000000011', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-00000000000a', 'NS', 'start', '2026-11-09 16:40+00'),
  ('a9c00005-0000-4000-8000-0000000000d1', 'a9c00002-0000-4000-8000-000000000011', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-00000000000b', 'NS', 'start', '2026-11-10 15:55+00'),
  ('a9c00005-0000-4000-8000-0000000000e1', 'a9c00002-0000-4000-8000-000000000011', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-00000000000c', 'DS', 'start', '2026-11-11 04:00+00'),
  ('a9c00005-0000-4000-8000-0000000000e2', 'a9c00002-0000-4000-8000-000000000011', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-00000000000c', 'NS', 'start', '2026-11-12 12:00+00'),
  -- f1: the SA-backfill date anchor (exactly 12:00 PHT) at D8 saved 09:00: not a real filing time, never late
  ('a9c00005-0000-4000-8000-0000000000f1', 'a9c00002-0000-4000-8000-000000000011', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000008', 'DS', 'start', '2026-11-12 04:00+00'),
  -- f2 / f3: trashed DS Starts (11:00 PHT) at D8 (saved 09:00: would be late) and at D10 (no saved DS window: would be unchecked)
  ('a9c00005-0000-4000-8000-0000000000f2', 'a9c00002-0000-4000-8000-000000000011', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000008', 'DS', 'start', '2026-11-13 03:00+00'),
  ('a9c00005-0000-4000-8000-0000000000f3', 'a9c00002-0000-4000-8000-000000000011', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-00000000000a', 'DS', 'start', '2026-11-13 03:00+00'),
  -- f4 / f5: guard 13 at D9 on the UTC date 11-20: f4 (00:30Z) is BELOW the old 08:30Z cut-off, so it could never have produced an action;
  -- f5 (23:30Z = 07:30 PHT 11-21) is the only candidate -> the 11-20 action belongs to 11-21
  ('a9c00005-0000-4000-8000-0000000000f4', 'a9c00002-0000-4000-8000-000000000013', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000009', 'DS', 'start', '2026-11-20 00:30+00'),
  ('a9c00005-0000-4000-8000-0000000000f5', 'a9c00002-0000-4000-8000-000000000013', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000009', 'DS', 'start', '2026-11-20 23:30+00'),
  -- f6: guard 12 at D9, 07:30 PHT 11-07 (on time, no incident row): a UTC-11-06 Start that a SECOND re-key call would chase the moved 11-06 key onto
  ('a9c00005-0000-4000-8000-0000000000f6', 'a9c00002-0000-4000-8000-000000000012', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000009', 'DS', 'start', '2026-11-06 23:30+00'),
  -- f7 / f8: guard 14 at D12 (no saved DS end: never an incident), Starts at 23:40Z and 23:41Z on UTC 11-24, BOTH 11-25 in Manila: still two matching Starts, so not exactly one
  ('a9c00005-0000-4000-8000-0000000000f7', 'a9c00002-0000-4000-8000-000000000014', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-00000000000c', 'DS', 'start', '2026-11-24 23:40+00'),
  ('a9c00005-0000-4000-8000-0000000000f8', 'a9c00002-0000-4000-8000-000000000014', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-00000000000c', 'DS', 'start', '2026-11-24 23:41+00'),
  -- f9 / fa: guard 15 at D12 on UTC 11-26: 09:00Z (11-26 PHT) and 23:30Z (11-27 PHT), both past 08:30Z -> two Manila dates, truly ambiguous.
  -- fa is also the UNCOVERED Start that is late on a UTC day (Manila date 11-27): it proves the unchecked count uses Manila-day bounds
  ('a9c00005-0000-4000-8000-0000000000f9', 'a9c00002-0000-4000-8000-000000000015', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-00000000000c', 'DS', 'start', '2026-11-26 09:00+00'),
  ('a9c00005-0000-4000-8000-0000000000fa', 'a9c00002-0000-4000-8000-000000000015', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-00000000000c', 'DS', 'start', '2026-11-26 23:30+00'),
  -- fb: guard 13 at D9 on UTC 12-01, 23:30Z (07:30 PHT 12-02, on time): filed AFTER the only action on the 12-01 key, so it cannot be what that action was about
  ('a9c00005-0000-4000-8000-0000000000fb', 'a9c00002-0000-4000-8000-000000000013', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000009', 'DS', 'start', '2026-12-01 23:30+00'),
  -- fc / fd: guard 13 at D9 on UTC 12-05: fc (09:00Z, 12-05 PHT) is trashed later, fd (23:30Z = 07:30 PHT 12-06, on time) was filed BEFORE the action.
  -- The old view counted trashed Starts, so the key had two possible Manila dates (12-05, 12-06), not one
  ('a9c00005-0000-4000-8000-0000000000fc', 'a9c00002-0000-4000-8000-000000000013', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000009', 'DS', 'start', '2026-12-05 09:00+00'),
  ('a9c00005-0000-4000-8000-0000000000fd', 'a9c00002-0000-4000-8000-000000000013', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000009', 'DS', 'start', '2026-12-05 23:30+00'),
  -- fe / ff (R4-B1): guard 12 at D9. fe (23:30Z 12-10, trashed below) is the ONLY Start the old view could have flagged on UTC 12-10; ff (01:00Z 12-11
  -- = 09:00 PHT, live, late) is a replacement on the next UTC day. Moving the 12-10 key to 12-11 would put the action on ff's incident.
  ('a9c00005-0000-4000-8000-0000000000fe', 'a9c00002-0000-4000-8000-000000000012', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000009', 'DS', 'start', '2026-12-10 23:30+00'),
  ('a9c00005-0000-4000-8000-0000000000ff', 'a9c00002-0000-4000-8000-000000000012', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000009', 'DS', 'start', '2026-12-11 01:00+00'),
  -- 0101 (R4-B2): guard 12 at D9, 23:30Z 12-15 (live, on time in Manila): filed AFTER the key's earlier action, BEFORE its later one
  ('a9c00005-0000-4000-8000-000000000101', 'a9c00002-0000-4000-8000-000000000012', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000009', 'DS', 'start', '2026-12-15 23:30+00');
update public.guard_soundoffs set deleted_at = '2026-11-14 00:00+00', deleted_by = 'a9c00001-0000-4000-8000-000000000001'
 where id in ('a9c00005-0000-4000-8000-0000000000f2', 'a9c00005-0000-4000-8000-0000000000f3', 'a9c00005-0000-4000-8000-0000000000fc', 'a9c00005-0000-4000-8000-0000000000fe');
alter table public.guard_soundoffs enable trigger user;

-- late_start action keys filed under the OLD UTC date: A1 = b2 (UTC 11-05, Manila 11-06) -> must move to 11-06 (its stored kind is a legacy free-text
-- value: the kind is not a filter); A2 = guard 13 on UTC 11-20: only f5 could have been flagged (Manila 11-21) -> moves to 11-21; A3 = b3 (UTC and Manila
-- date both 11-07) -> stays; A4 = guard 14's two matching Starts (both Manila 11-25) -> stays (not exactly ONE Start); A5 = guard 15's Starts on two Manila dates -> stays;
-- A6 = a key whose only candidate Start (fb) was filed after the action -> stays; A7 = key whose trashed Start (fc) and live Start (fd) sit on two
-- Manila dates -> stays (only the live one must not be taken as unambiguous).
insert into public.deviation_actions (id, deviation_key, action_type, reason, submitted_by, submitted_at, guard_id, detachment_id, deviation_category, deviation_kind) values
  ('a9c0000a-0000-4000-8000-0000000000a1', 'late_start:a9c00002-0000-4000-8000-000000000012:2026-11-05', 'reason', 'approved late start', 'a9c00001-0000-4000-8000-000000000001', '2026-11-08 01:00+00', 'a9c00002-0000-4000-8000-000000000012', 'a9c00003-0000-4000-8000-000000000009', 'attendance', 'Late arrival'),
  ('a9c0000a-0000-4000-8000-0000000000a2', 'late_start:a9c00002-0000-4000-8000-000000000013:2026-11-20', 'reason', 'only f5 could be flagged', 'a9c00001-0000-4000-8000-000000000001', '2026-11-22 01:00+00', 'a9c00002-0000-4000-8000-000000000013', 'a9c00003-0000-4000-8000-000000000009', 'attendance', 'late_start'),
  ('a9c0000a-0000-4000-8000-0000000000a3', 'late_start:a9c00002-0000-4000-8000-000000000013:2026-11-07', 'reason', 'same day both clocks', 'a9c00001-0000-4000-8000-000000000001', '2026-11-08 02:00+00', 'a9c00002-0000-4000-8000-000000000013', 'a9c00003-0000-4000-8000-000000000009', 'attendance', 'late_start'),
  ('a9c0000a-0000-4000-8000-0000000000a4', 'late_start:a9c00002-0000-4000-8000-000000000014:2026-11-24', 'reason', 'double submit', 'a9c00001-0000-4000-8000-000000000001', '2026-11-26 01:00+00', 'a9c00002-0000-4000-8000-000000000014', 'a9c00003-0000-4000-8000-00000000000c', 'attendance', 'late_start'),
  ('a9c0000a-0000-4000-8000-0000000000a5', 'late_start:a9c00002-0000-4000-8000-000000000015:2026-11-26', 'reason', 'two Manila dates', 'a9c00001-0000-4000-8000-000000000001', '2026-11-28 01:00+00', 'a9c00002-0000-4000-8000-000000000015', 'a9c00003-0000-4000-8000-00000000000c', 'attendance', 'late_start'),
  ('a9c0000a-0000-4000-8000-0000000000a6', 'late_start:a9c00002-0000-4000-8000-000000000013:2026-12-01', 'reason', 'action predates the only candidate Start', 'a9c00001-0000-4000-8000-000000000001', '2026-12-01 10:00+00', 'a9c00002-0000-4000-8000-000000000013', 'a9c00003-0000-4000-8000-000000000009', 'attendance', 'late_start'),
  ('a9c0000a-0000-4000-8000-0000000000a7', 'late_start:a9c00002-0000-4000-8000-000000000013:2026-12-05', 'reason', 'trashed Start counted by the old view', 'a9c00001-0000-4000-8000-000000000001', '2026-12-06 01:00+00', 'a9c00002-0000-4000-8000-000000000013', 'a9c00003-0000-4000-8000-000000000009', 'attendance', 'late_start'),
  -- A8 (R4-B1): the only old-rule Start on UTC 12-10 (fe) is trashed, a live late replacement (ff) exists on 12-11 -> key stays
  ('a9c0000a-0000-4000-8000-0000000000a8', 'late_start:a9c00002-0000-4000-8000-000000000012:2026-12-10', 'reason', 'only candidate trashed', 'a9c00001-0000-4000-8000-000000000001', '2026-12-11 00:00+00', 'a9c00002-0000-4000-8000-000000000012', 'a9c00003-0000-4000-8000-000000000009', 'attendance', 'late_start'),
  -- A9 (R4-B2): two actions on one key; the earlier (10:00Z) predates the only remaining candidate (0101, 23:30Z), the later (23:45Z) follows it -> key stays
  ('a9c0000a-0000-4000-8000-0000000000a9', 'late_start:a9c00002-0000-4000-8000-000000000012:2026-12-15', 'reason', 'earlier action', 'a9c00001-0000-4000-8000-000000000001', '2026-12-15 10:00+00', 'a9c00002-0000-4000-8000-000000000012', 'a9c00003-0000-4000-8000-000000000009', 'attendance', 'late_start'),
  ('a9c0000a-0000-4000-8000-0000000000aa', 'late_start:a9c00002-0000-4000-8000-000000000012:2026-12-15', 'for_discipline', 'later action', 'a9c00001-0000-4000-8000-000000000001', '2026-12-15 23:45+00', 'a9c00002-0000-4000-8000-000000000012', 'a9c00003-0000-4000-8000-000000000009', 'attendance', 'late_start');

-- DTR cells: G7 seven present days (seven_day on 03-07); G8 two day-offs (two_off on 03-11); GW five present days (a duty warning
-- and NO deviation row); G3 two open cells (missing_end on 03-15 at D2 and on 06-10 at D2).
insert into public.dtr_entries (guard_id, work_date, status, detachment_id, shift, time_in, time_out)
select 'a9c00002-0000-4000-8000-000000000017', d::date, 'present', 'a9c00003-0000-4000-8000-000000000001', 'DS', d + time '00:00', d + time '09:00'
  from generate_series('2026-03-01'::date, '2026-03-07'::date, interval '1 day') d;
insert into public.dtr_entries (guard_id, work_date, status, detachment_id, shift) values
  ('a9c00002-0000-4000-8000-000000000018', '2026-03-10', 'day_off', 'a9c00003-0000-4000-8000-000000000001', 'DS'),
  ('a9c00002-0000-4000-8000-000000000018', '2026-03-11', 'day_off', 'a9c00003-0000-4000-8000-000000000001', 'DS');
insert into public.dtr_entries (guard_id, work_date, status, detachment_id, shift, time_in, time_out)
select 'a9c00002-0000-4000-8000-000000000019', d::date, 'present', 'a9c00003-0000-4000-8000-000000000001', 'DS', d + time '00:00', d + time '09:00'
  from generate_series('2026-03-20'::date, '2026-03-24'::date, interval '1 day') d;
insert into public.dtr_entries (id, guard_id, work_date, status, detachment_id, shift, time_in, time_out) values
  ('a9c00006-0000-4000-8000-000000000001', 'a9c00002-0000-4000-8000-000000000013', '2026-03-15', 'present', 'a9c00003-0000-4000-8000-000000000002', 'DS', '2026-03-15 00:00+00', null),
  ('a9c00006-0000-4000-8000-000000000002', 'a9c00002-0000-4000-8000-000000000013', '2026-06-10', 'present', 'a9c00003-0000-4000-8000-000000000002', 'DS', '2026-06-10 00:00+00', null);

-- v_dtr_consecutive_streaks is a MATERIALIZED view (pg_cron refreshes it every 5 minutes): refresh it for the fixtures.
refresh materialized view public.v_dtr_consecutive_streaks;

insert into public.unmanned_post_reviews (id, detachment_id, work_date, shift, review_status) values
  ('a9c00008-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000001', '2026-03-05', 'DS', 'approved'),
  ('a9c00008-0000-4000-8000-000000000002', 'a9c00003-0000-4000-8000-000000000001', '2026-03-06', 'DS', 'pending'),
  ('a9c00008-0000-4000-8000-000000000003', 'a9c00003-0000-4000-8000-000000000001', '2026-02-20', 'DS', 'approved'),
  ('a9c00008-0000-4000-8000-000000000004', 'a9c00003-0000-4000-8000-000000000001', '2026-06-10', 'DS', 'approved'),
  ('a9c00008-0000-4000-8000-000000000005', 'a9c00003-0000-4000-8000-000000000001', '2026-06-10', 'NS', 'approved');

insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, review_status, incident_date) values
  ('a9c00007-0000-4000-8000-000000000001', 'a9c00002-0000-4000-8000-000000000011', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000001', 'for_revision', '2026-03-11 02:00+00'),
  ('a9c00007-0000-4000-8000-000000000002', 'a9c00002-0000-4000-8000-000000000012', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000002', 'rejected',     '2026-03-12 03:00+00');

-- Inspections (McDonald's table; store_id is the detachment). submitted_by = admin for all, so an SA reads only rows whose sa_id is theirs.
insert into public.sa_inspections_sp (id, submitted_by, sa_id, guard_id, guard_name, store_id, submitted_at, bearing_rating, alertness_rating, logbook_rating, uir_rating, uniform_hygiene_deviations) values
  ('a9c00009-0000-4000-8000-000000000001', 'a9c00001-0000-4000-8000-000000000001', 'a9c00002-0000-4000-8000-000000000001', 'a9c00002-0000-4000-8000-000000000012', 'ignored typed name', 'a9c00003-0000-4000-8000-000000000001', '2026-03-14 03:00+00', 2, null, null, null, '[{"type":"haircut"}]'),
  ('a9c00009-0000-4000-8000-000000000002', 'a9c00001-0000-4000-8000-000000000001', null, null, 'Sg. Reyes, Pedro', 'a9c00003-0000-4000-8000-000000000002', '2026-03-16 05:00+00', null, 1, null, null, '[]'),
  ('a9c00009-0000-4000-8000-000000000003', 'a9c00001-0000-4000-8000-000000000001', null, null, 'Lumbao Rodel',        'a9c00003-0000-4000-8000-000000000001', '2026-03-17 05:00+00', null, null, 2, null, '[]'),
  ('a9c00009-0000-4000-8000-000000000004', 'a9c00001-0000-4000-8000-000000000001', null, 'a9c00002-0000-4000-8000-000000000011', null, 'a9c00003-0000-4000-8000-000000000001', '2026-03-01 23:30+00', null, null, null, 2, '[]'),
  ('a9c00009-0000-4000-8000-000000000005', 'a9c00001-0000-4000-8000-000000000001', null, 'a9c00002-0000-4000-8000-000000000011', null, 'a9c00003-0000-4000-8000-000000000001', '2026-03-01 16:00+00', null, null, null, null, '[{"type":"uniform"}]'),
  ('a9c00009-0000-4000-8000-000000000006', 'a9c00001-0000-4000-8000-000000000001', null, 'a9c00002-0000-4000-8000-000000000011', null, 'a9c00003-0000-4000-8000-000000000001', '2026-03-02 16:00+00', null, null, null, null, '[{"type":"uniform"}]'),
  ('a9c00009-0000-4000-8000-000000000007', 'a9c00001-0000-4000-8000-000000000001', null, 'a9c00002-0000-4000-8000-000000000011', null, 'a9c00003-0000-4000-8000-000000000001', '2026-03-01 15:59:59+00', null, null, null, null, '[{"type":"uniform"}]'),
  ('a9c00009-0000-4000-8000-000000000008', 'a9c00001-0000-4000-8000-000000000001', null, 'a9c00002-0000-4000-8000-000000000011', null, 'a9c00003-0000-4000-8000-000000000005', '2026-01-09 17:00+00', null, null, null, null, '[{"type":"haircut"}]');
insert into public.sa_inspections_planet_sports_sp (id, submitted_by, guard_id, store_id, submitted_at, uniform_hygiene_deviations) values
  ('a9c00009-0000-4000-8000-0000000000f1', 'a9c00001-0000-4000-8000-000000000001', 'a9c00002-0000-4000-8000-000000000011', 'a9c00003-0000-4000-8000-000000000001', '2026-03-14 03:00+00', '[{"type":"haircut"}]');
-- May bucket: 25 rows, one instant (row_at ties -> row_uid decides the order).
insert into public.sa_inspections_sp (id, submitted_by, guard_id, store_id, submitted_at, uniform_hygiene_deviations)
select ('a9c00009-0000-4000-8000-' || lpad((1000 + n)::text, 12, '0'))::uuid, 'a9c00001-0000-4000-8000-000000000001',
       'a9c00002-0000-4000-8000-000000000012', 'a9c00003-0000-4000-8000-000000000002', '2026-05-05 02:00+00', '[{"type":"haircut"}]'
  from generate_series(1, 25) n;

-- Name-resolution PARITY fixtures (detachment D7, September; outside the {D1, D2} scope of every other proof). Surnames are unique to this
-- block so the older name-match assertions above are unaffected. pgtap_nc_parity.expected is the id the scalar function must give
-- (NULL = no unique guard); the proof also compares the rows' resolved guard_id with the scalar function itself, fixture by fixture.
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('a9c00003-0000-4000-8000-000000000007', 'pgTAP NC Parity Store', 'NCR', 'Pgtap City', 'a9c00004-0000-4000-8000-000000000001', '2025-01-01');
insert into public.employees (id, employee_type, full_name, guard_code) values
  ('a9c0000b-0000-4000-8000-000000000001', 'guard', 'Pario, Juan',        'NC-P01'),
  ('a9c0000b-0000-4000-8000-000000000002', 'guard', 'Pario, Juana',       'NC-P02'),
  ('a9c0000b-0000-4000-8000-000000000003', 'guard', 'Quezon, Mario',      'NC-P03'),
  ('a9c0000b-0000-4000-8000-000000000004', 'guard', 'Twin, Tom',          'NC-P04'),
  ('a9c0000b-0000-4000-8000-000000000005', 'guard', 'Twin, Tom B.',       'NC-P05'),
  ('a9c0000b-0000-4000-8000-000000000006', 'guard', 'Dup, Dup',           'NC-P06'),
  ('a9c0000b-0000-4000-8000-000000000007', 'guard', 'Zed, Yan',           'NC-P07'),
  ('a9c0000b-0000-4000-8000-000000000008', 'guard', 'Yan, Zed',           'NC-P08'),
  ('a9c0000b-0000-4000-8000-000000000009', 'guard', 'Nocomma Pedro',      'NC-P09'),
  ('a9c0000b-0000-4000-8000-00000000000a', 'guard', 'Spacey,  Sam',       'NC-P10'),
  ('a9c0000b-0000-4000-8000-00000000000b', 'guard', ' Lead, Lee',         'NC-P11'),
  ('a9c0000b-0000-4000-8000-00000000000c', 'guard', 'Multi, Mia, Jr.',    'NC-P12'),
  ('a9c0000b-0000-4000-8000-00000000000d', 'guard', 'UPPER, URSULA',      'NC-P13'),
  ('a9c0000b-0000-4000-8000-00000000000e', 'guard', 'Ñandú, Ñoño',        'NC-P14'),
  ('a9c0000b-0000-4000-8000-00000000000f', 'sa',    'Nonguard, Nina',     null),
  ('a9c0000b-0000-4000-8000-000000000010', 'guard', null,                 'NC-P15');
create table public.pgtap_nc_parity (n int primary key, typed text not null, expected uuid);
grant select on public.pgtap_nc_parity to authenticated;
insert into public.pgtap_nc_parity (n, typed, expected)
select v.n, v.typed, v.e::uuid
  from (values
    (1,  'Pario, Juan',            null),            -- prefix: "Juan" also starts "Juana" -> two guards
    (2,  'Pario Juana',            'a9c0000b-0000-4000-8000-000000000002'),
    (3,  'Pario Jua',              null),
    (4,  'Juana Pario',            'a9c0000b-0000-4000-8000-000000000002'),  -- reversed order
    (5,  'Quezon, Mario',          'a9c0000b-0000-4000-8000-000000000003'),
    (6,  'Mario Quezon',           'a9c0000b-0000-4000-8000-000000000003'),
    (7,  'Quezon, Mario',          'a9c0000b-0000-4000-8000-000000000003'),  -- the same typed name twice (resolved once, applied to both)
    (8,  'qUEZON mARIO',           'a9c0000b-0000-4000-8000-000000000003'),  -- mixed case
    (9,  'Sg. Quezon, Mario',      'a9c0000b-0000-4000-8000-000000000003'),
    (10, 'SGT Quezon Mario',       'a9c0000b-0000-4000-8000-000000000003'),  -- no dot
    (11, 'pso. quezon mario',      'a9c0000b-0000-4000-8000-000000000003'),
    (12, 'Sgt.  Quezon,Mario',     'a9c0000b-0000-4000-8000-000000000003'),  -- extra spaces, comma without a space
    (13, 'Sgt.Quezon Mario',       null),            -- the honorific needs whitespace after it
    (14, 'Sg. Sg. Quezon Mario',   null),            -- only one honorific is stripped
    (15, 'Sg.',                    null),
    (16, 'Quezon Mar',             'a9c0000b-0000-4000-8000-000000000003'),  -- prefix of the second token
    (17, 'Quezon, Mario Jr',       'a9c0000b-0000-4000-8000-000000000003'),  -- two-token limitation
    (18, 'Quezon',                 null),            -- one token
    (19, 'Quezon,',                null),
    (20, '   ',                    null),            -- blank
    (21, ',,',                     null),
    (22, 'Quezon% Mario',          'a9c0000b-0000-4000-8000-000000000003'),  -- % _ " \ are stripped, never wildcards
    (23, 'Q%zon Mario',            null),
    (24, 'Quez_n Mario',           null),
    (25, 'Quezon" Mario',          'a9c0000b-0000-4000-8000-000000000003'),
    (26, E'Quezon\\ Mario',        'a9c0000b-0000-4000-8000-000000000003'),
    (27, '% Mario',                null),            -- a token that sanitizes to empty
    (28, 'Mario _',                null),
    (29, E'Quezon\tMario',         'a9c0000b-0000-4000-8000-000000000003'),  -- any whitespace separates tokens
    (30, E' Quezon\nMario',        'a9c0000b-0000-4000-8000-000000000003'),
    (31, 'Twin Tom',               null),            -- two guards
    (32, 'Tom Twin',               null),
    (33, 'Dup Dup',                'a9c0000b-0000-4000-8000-000000000006'),  -- both orders match the SAME guard: counts once
    (34, 'Zed Yan',                null),            -- the two orders match two DIFFERENT guards
    (35, 'Nocomma Pedro',          null),            -- full_name without ", "
    (36, 'Pedro Nocomma',          null),
    (37, 'Spacey Sam',             null),            -- double space after the comma
    (38, 'Lead Lee',               null),            -- leading space in full_name
    (39, 'Multi Mia',              'a9c0000b-0000-4000-8000-00000000000c'),
    (40, 'upper ursula',           'a9c0000b-0000-4000-8000-00000000000d'),
    (41, 'ñandú ñoño',             'a9c0000b-0000-4000-8000-00000000000e'),
    (42, 'Nonguard Nina',          null),            -- not a guard
    (43, 'Nina Nonguard',          null),
    (44, 'Tito Nene',              'a9c00002-0000-4000-8000-000000000011'),  -- first-then-last order of a seeded guard
    (45, 'Sg. Reyes, Pedro',       'a9c00002-0000-4000-8000-000000000013')
  ) v(n, typed, e);
insert into public.sa_inspections_sp (id, submitted_by, guard_id, guard_name, store_id, submitted_at, uniform_hygiene_deviations)
select ('a9c00009-0000-4000-8000-' || lpad((2000 + p.n)::text, 12, '0'))::uuid, 'a9c00001-0000-4000-8000-000000000001', null, p.typed,
       'a9c00003-0000-4000-8000-000000000007', '2026-09-10 02:00+00', '[{"type":"haircut"}]'
  from public.pgtap_nc_parity p;

-- Action histories. 'k-shared' exists at D1 (by SA1), D2 (by SA1) and D3 (by the admin); 'k-guard' was filed by a profile with no name.
insert into public.deviation_actions (id, deviation_key, action_type, reason, submitted_by, submitted_at, detachment_id) values
  ('a9c0000a-0000-4000-8000-000000000001', 'k-shared', 'reason', 'note at D1', 'a9c00001-0000-4000-8000-000000000002', '2026-03-20 01:00+00', 'a9c00003-0000-4000-8000-000000000001'),
  ('a9c0000a-0000-4000-8000-000000000002', 'k-shared', 'reason', 'note at D2', 'a9c00001-0000-4000-8000-000000000002', '2026-03-20 02:00+00', 'a9c00003-0000-4000-8000-000000000002'),
  ('a9c0000a-0000-4000-8000-000000000003', 'k-d3',     'reason', 'note at D3', 'a9c00001-0000-4000-8000-000000000001', '2026-03-20 03:00+00', 'a9c00003-0000-4000-8000-000000000003'),
  ('a9c0000a-0000-4000-8000-000000000004', 'k-shared', 'for_discipline', null, 'a9c00001-0000-4000-8000-000000000001', '2026-03-21 01:00+00', 'a9c00003-0000-4000-8000-000000000001'),
  ('a9c0000a-0000-4000-8000-000000000005', 'k-guard',  'reason', 'by unnamed', 'a9c00001-0000-4000-8000-000000000004', '2026-03-22 01:00+00', 'a9c00003-0000-4000-8000-000000000001');

-- Helpers (rolled back with the test). They call the real functions for scope {D1, D2} / 'mcdonalds'.
create function public.pgtap_nc_v(p_start date, p_end date, p_guard uuid, p_search text, p_pages jsonb)
returns jsonb language plpgsql stable set search_path = public as $f$
begin
  return public.non_compliance_view(array['a9c00003-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000002']::uuid[],
                                    p_start, p_end, 'mcdonalds', p_guard, p_search, p_pages);
end $f$;
grant execute on function public.pgtap_nc_v(date, date, uuid, text, jsonb) to authenticated, anon;

-- ===== the incidents view keeps its options and grants after the column append =========================================
select ok((select c.reloptions @> array['security_invoker=true'] from pg_class c where c.oid = 'public.v_dtr_noncompliance_incidents'::regclass),
          'v_dtr_noncompliance_incidents keeps security_invoker = true');
select ok(has_table_privilege('authenticated', 'public.v_dtr_noncompliance_incidents', 'select')
          and not has_table_privilege('anon', 'public.v_dtr_noncompliance_incidents', 'select')
          and not has_table_privilege('authenticated', 'public.v_dtr_noncompliance_incidents', 'insert'),
          'v_dtr_noncompliance_incidents: authenticated SELECT only, anon nothing');
select is((select a.attname::text from pg_attribute a where a.attrelid = 'public.v_dtr_noncompliance_incidents'::regclass
            and a.attnum > 0 and not a.attisdropped order by a.attnum desc limit 1),
          'source_id', 'source_id is the LAST column of v_dtr_noncompliance_incidents');
select is((select count(*)::int from public.v_dtr_noncompliance_incidents where source_id is null), 0,
          'every incident branch carries a real source_id');

-- ===== late_start is judged in Manila time against the store's SAVED shift start (grace 15 minutes) ========================
select is((select count(*)::int from public.v_dtr_noncompliance_incidents where incident_type = 'late_start' and source_id in ('a9c00005-0000-4000-8000-0000000000a1')), 0,
          'late_start: a Start exactly 15 minutes after the saved start (09:15 PHT, saved 09:00) is NOT late');
select is((select count(*)::int from public.v_dtr_noncompliance_incidents where incident_type = 'late_start' and source_id in ('a9c00005-0000-4000-8000-0000000000a2')), 1,
          'late_start: a Start 16 minutes after the saved start (09:16 PHT) IS late');
select is((select count(*)::int from public.v_dtr_noncompliance_incidents where incident_type = 'late_start' and source_id in ('a9c00005-0000-4000-8000-0000000000a3')), 0,
          'late_start: whole minutes - 09:15:59 PHT is still 15 minutes, not late');
select is((select count(*)::int from public.v_dtr_noncompliance_incidents where incident_type = 'late_start' and source_id in ('a9c00005-0000-4000-8000-0000000000b1')), 0,
          'late_start: a 07:30 PHT Start (23:30 UTC the day before) at a store saving 07:30 is not late (the UTC clock flagged it)');
select is((select count(*)::int from public.v_dtr_noncompliance_incidents where incident_type = 'late_start' and source_id in ('a9c00005-0000-4000-8000-0000000000b2')), 1,
          'late_start: a 07:50 PHT Start at a store saving 07:30 is late');
select is((select incident_date from public.v_dtr_noncompliance_incidents where incident_type = 'late_start' and source_id = 'a9c00005-0000-4000-8000-0000000000b2'), '2026-11-06'::date,
          'late_start: incident_date is the Manila date (23:50 UTC on 11-05 = 07:50 PHT on 11-06), not the UTC date');
select is((select incident_at from public.v_dtr_noncompliance_incidents where incident_type = 'late_start' and source_id = 'a9c00005-0000-4000-8000-0000000000b2'), '2026-11-05 23:50+00'::timestamptz,
          'late_start: incident_at stays the sound-off instant');
select is((select count(*)::int from public.v_dtr_noncompliance_incidents where incident_type = 'late_start' and source_id in ('a9c00005-0000-4000-8000-0000000000b3')), 1,
          'late_start: a 10:00 PHT Start at a store saving 07:30 IS late (the UTC clock missed it)');
select is((select count(*)::int from public.v_dtr_noncompliance_incidents where incident_type = 'late_start' and source_id in ('a9c00005-0000-4000-8000-0000000000b4', 'a9c00005-0000-4000-8000-0000000000e2')), 0,
          'late_start: no saved NS window (none, or D12) -> no late_start row, whatever the time');
select is((select count(*)::int from public.v_dtr_noncompliance_incidents where incident_type = 'late_start' and source_id in ('a9c00005-0000-4000-8000-0000000000e1')), 0,
          'late_start: a DS start saved WITHOUT its end is not a saved window -> no late_start row');
select is((select incident_date from public.v_dtr_noncompliance_incidents where incident_type = 'late_start' and source_id = 'a9c00005-0000-4000-8000-0000000000c1'), '2026-11-10'::date,
          'late_start: NS saved 18:00, Start 00:40 PHT next day -> late (midnight wrap), dated the Manila date');
select is((select count(*)::int from public.v_dtr_noncompliance_incidents where incident_type = 'late_start' and source_id in ('a9c00005-0000-4000-8000-0000000000d1')), 0,
          'late_start: saved start 00:00, Start 23:55 PHT is 5 minutes EARLY across midnight, not late');
select is((select count(*)::int from public.v_dtr_noncompliance_incidents where incident_type = 'late_start' and source_id = 'a9c00005-0000-4000-8000-0000000000f1'), 0,
          'late_start: an SA-backfilled Start (exactly 12:00 PHT) at a store saving 09:00 is NOT late (date anchor, not a filing time)');
select is((select count(*)::int from public.v_dtr_noncompliance_incidents where incident_type = 'late_start' and source_id = 'a9c00005-0000-4000-8000-0000000000f2'), 0,
          'late_start: a soft-deleted Start (11:00 PHT at a store saving 09:00) raises nothing');

-- ===== late_start action keys re-dated from UTC to Manila (rekey_late_start_actions) ======================================
-- The migration already ran the re-key once (on an empty table) and marked the function done: clear the marker to run it on the fixtures.
select is(obj_description('public.rekey_late_start_actions()'::regprocedure, 'pg_proc') is not null, true, 'rekey: the migration run left its once-only marker');
comment on function public.rekey_late_start_actions() is null;
select is(public.rekey_late_start_actions(), 2, 'rekey: two keys moved (A1, A2); A3-A9 are left');
select is((select deviation_key from public.deviation_actions where id = 'a9c0000a-0000-4000-8000-0000000000a1'), 'late_start:a9c00002-0000-4000-8000-000000000012:2026-11-06',
          'rekey: an action keyed by the UTC date follows its only Start to the Manila date, whatever legacy kind text it stored');
select is((select deviation_key from public.deviation_actions where id = 'a9c0000a-0000-4000-8000-0000000000a2'), 'late_start:a9c00002-0000-4000-8000-000000000013:2026-11-21',
          'rekey: a Start below the old 08:30Z cut-off (f4) is not a candidate, so the action follows the one that could be flagged (f5, Manila 11-21)');
select is((select deviation_key from public.deviation_actions where id = 'a9c0000a-0000-4000-8000-0000000000a3'), 'late_start:a9c00002-0000-4000-8000-000000000013:2026-11-07',
          'rekey: UTC date = Manila date -> key untouched');
select is((select deviation_key from public.deviation_actions where id = 'a9c0000a-0000-4000-8000-0000000000a4'), 'late_start:a9c00002-0000-4000-8000-000000000014:2026-11-24',
          'rekey: two Starts that could have raised the key (even on one Manila date) are not exactly one -> key untouched');
select is((select deviation_key from public.deviation_actions where id = 'a9c0000a-0000-4000-8000-0000000000a5'), 'late_start:a9c00002-0000-4000-8000-000000000015:2026-11-26',
          'rekey: candidates on two different Manila dates -> ambiguous, key untouched');
select is((select deviation_key from public.deviation_actions where id = 'a9c0000a-0000-4000-8000-0000000000a6'), 'late_start:a9c00002-0000-4000-8000-000000000013:2026-12-01',
          'rekey: a Start filed after every action on the key is not a candidate -> key untouched, not moved onto the later incident');
select is((select deviation_key from public.deviation_actions where id = 'a9c0000a-0000-4000-8000-0000000000a7'), 'late_start:a9c00002-0000-4000-8000-000000000013:2026-12-05',
          'rekey: a trashed Start the old view could have flagged still counts, so a trashed + a live Start on two Manila dates is ambiguous -> untouched');
select is((select deviation_key from public.deviation_actions where id = 'a9c0000a-0000-4000-8000-0000000000a8'), 'late_start:a9c00002-0000-4000-8000-000000000012:2026-12-10',
          'rekey: the only old-rule Start is trashed (a live replacement sits on the next UTC day) -> key untouched, not moved onto the replacement''s incident');
select is((select count(*)::int from public.deviation_actions where deviation_key = 'late_start:a9c00002-0000-4000-8000-000000000012:2026-12-15'), 2,
          'rekey: two actions on a key whose earlier action predates the only candidate Start -> both stay on the old key');
-- A second call (a retried apply, a hand run) must not push the corrected 11-06 key on to 11-07 (f6 is a UTC-11-06 Start of the same guard).
select is(public.rekey_late_start_actions(), 0, 'rekey: a second call moves nothing');
select is((select deviation_key from public.deviation_actions where id = 'a9c0000a-0000-4000-8000-0000000000a1'), 'late_start:a9c00002-0000-4000-8000-000000000012:2026-11-06',
          'rekey: after the second call the corrected key is still on 11-06');

-- ===== late_start_unchecked_store_count: one scoped count (D8-D12; D9 has a live NS Start with no NS window, D12 live Starts with no window) =
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a9c00001-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is(public.late_start_unchecked_store_count(array['a9c00003-0000-4000-8000-000000000008','a9c00003-0000-4000-8000-000000000009','a9c00003-0000-4000-8000-00000000000a','a9c00003-0000-4000-8000-00000000000b','a9c00003-0000-4000-8000-00000000000c']::uuid[], '2026-11-01', '2026-11-30'), 2,
          'unchecked count: D9 and D12 only (a trashed DS Start at D10 and covered shifts do not count)');
select is(public.late_start_unchecked_store_count(array['a9c00003-0000-4000-8000-000000000008','a9c00003-0000-4000-8000-000000000009','a9c00003-0000-4000-8000-00000000000a','a9c00003-0000-4000-8000-00000000000b','a9c00003-0000-4000-8000-00000000000c']::uuid[], '2026-11-06', '2026-11-06'), 1,
          'unchecked count: the period is Manila days (the D9 NS Start of 11-06 20:00 PHT is in 11-06)');
select is(public.late_start_unchecked_store_count(array['a9c00003-0000-4000-8000-000000000008','a9c00003-0000-4000-8000-000000000009','a9c00003-0000-4000-8000-00000000000a','a9c00003-0000-4000-8000-00000000000b','a9c00003-0000-4000-8000-00000000000c']::uuid[], '2026-11-05', '2026-11-05'), 0,
          'unchecked count: Starts at 23:30-23:50 UTC on 11-05 are 11-06 in Manila and covered shifts anyway -> 0 on 11-05');
select is(public.late_start_unchecked_store_count(array['a9c00003-0000-4000-8000-00000000000c']::uuid[], '2026-11-27', '2026-11-27'), 1,
          'unchecked count: an uncovered Start at 23:30Z on 11-26 is 11-27 in Manila, so the Manila-day period 11-27 counts it (UTC bounds would give 0)');
reset role;
set local role anon;
select throws_ok($$ select public.late_start_unchecked_store_count(array['a9c00003-0000-4000-8000-000000000009']::uuid[], '2026-11-01', '2026-11-30') $$, '42501', null, 'anon: late_start_unchecked_store_count -> permission denied');
reset role;
select ok(not has_function_privilege('anon', 'public.late_start_unchecked_store_count(uuid[], date, date)', 'execute')
          and has_function_privilege('authenticated', 'public.late_start_unchecked_store_count(uuid[], date, date)', 'execute'),
          'late_start_unchecked_store_count: authenticated may execute, anon may not');
select ok(not has_function_privilege('authenticated', 'public.rekey_late_start_actions()', 'execute')
          and not has_function_privilege('anon', 'public.rekey_late_start_actions()', 'execute'),
          'rekey_late_start_actions: no session role may execute it');

select ok(not has_function_privilege('anon', 'public.non_compliance_view(uuid[], date, date, text, uuid, text, jsonb)', 'execute')
          and not has_function_privilege('anon', 'public.non_compliance_rows(uuid[], date, date, text, uuid)', 'execute')
          and not has_function_privilege('anon', 'public.non_compliance_actions(text[], uuid[])', 'execute')
          and not has_function_privilege('anon', 'public.non_compliance_earliest(uuid[], text)', 'execute')
          and not has_function_privilege('anon', 'public.inspection_guard_name_match(text)', 'execute'),
          'anon cannot execute any of the five functions');
select ok(has_function_privilege('authenticated', 'public.non_compliance_view(uuid[], date, date, text, uuid, text, jsonb)', 'execute')
          and has_function_privilege('service_role', 'public.non_compliance_rows(uuid[], date, date, text, uuid)', 'execute')
          and has_function_privilege('authenticated', 'public.non_compliance_actions(text[], uuid[])', 'execute')
          and has_function_privilege('authenticated', 'public.non_compliance_earliest(uuid[], text)', 'execute')
          and has_function_privilege('authenticated', 'public.inspection_guard_name_match(text)', 'execute'),
          'authenticated (and service_role) can execute the five functions');
select ok((select bool_and(not p.prosecdef and p.provolatile = 's' and p.proconfig @> array['search_path=public'])
             from pg_proc p where p.oid in (
               'public.non_compliance_view(uuid[], date, date, text, uuid, text, jsonb)'::regprocedure,
               'public.non_compliance_rows(uuid[], date, date, text, uuid)'::regprocedure,
               'public.non_compliance_actions(text[], uuid[])'::regprocedure,
               'public.non_compliance_earliest(uuid[], text)'::regprocedure,
               'public.inspection_guard_name_match(text)'::regprocedure)),
          'all five are SECURITY INVOKER, STABLE, search_path public');
select is((select prorows::int from pg_proc where oid = 'public.non_compliance_rows(uuid[], date, date, text, uuid)'::regprocedure),
          40000, 'non_compliance_rows declares ROWS 40000');

-- ===== as the admin ===================================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a9c00001-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- inspection_guard_name_match
select is(public.inspection_guard_name_match('Sg. Nene, Tito'), 'a9c00002-0000-4000-8000-000000000011'::uuid, 'name match: honorific + "Last, First" -> the one guard');
select is(public.inspection_guard_name_match('Tito Nene'), 'a9c00002-0000-4000-8000-000000000011'::uuid, 'name match: reversed order matches too');
select is(public.inspection_guard_name_match('PSO Santos Maria'), 'a9c00002-0000-4000-8000-000000000012'::uuid, 'name match: honorific without a dot');
select is(public.inspection_guard_name_match('Sg. Dela Cruz, Juan'), 'a9c00002-0000-4000-8000-000000000016'::uuid,
          'name match: two-token limitation pinned - "Dela Cruz, Juan" matches on Dela/Cruz only');
select is(public.inspection_guard_name_match('Juan'), null::uuid, 'name match: one token -> NULL');
select is(public.inspection_guard_name_match('Lumbao Rodel'), null::uuid, 'name match: ambiguous (two guards) -> NULL');
select is(public.inspection_guard_name_match('Nene%, Tito'), 'a9c00002-0000-4000-8000-000000000011'::uuid, 'name match: a % is stripped, not a wildcard');
select is(public.inspection_guard_name_match('Ne_e, Tito'), null::uuid, 'name match: a _ is stripped, not a wildcard');
select is(public.inspection_guard_name_match('   '), null::uuid, 'name match: blank -> NULL');

-- name resolution PARITY: non_compliance_rows resolves typed names set-based; each fixture must resolve exactly as the scalar function does
create temp table pgtap_nc_parity_rows on commit drop as
  select p.n, p.typed, p.expected, r.inspection_id as row_iid, r.guard_id as row_gid
    from public.pgtap_nc_parity p
    left join public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000007']::uuid[], '2026-09-01', '2026-09-30', 'mcdonalds') r
           on r.inspection_id = ('a9c00009-0000-4000-8000-' || lpad((2000 + p.n)::text, 12, '0'))::uuid;
-- count(row_iid) skips the NULLs a LEFT JOIN miss leaves, so a function returning 0 rows cannot pass; distinct + total also catch duplicates
select is((select count(row_iid)::text || '/' || count(distinct row_iid)::text || '/' || count(*)::text from pgtap_nc_parity_rows), '45/45/45',
          'parity: all 45 typed-name fixtures reached non_compliance_rows (one non-NULL row each, no duplicates)');
select is((select string_agg(n::text, ',' order by n) from pgtap_nc_parity_rows where public.inspection_guard_name_match(typed) is distinct from expected),
          null, 'parity: the scalar inspection_guard_name_match gives the pinned id (or NULL) for every fixture');
select is((select string_agg(n::text, ',' order by n) from pgtap_nc_parity_rows where row_gid is distinct from public.inspection_guard_name_match(typed)),
          null, 'parity: the rows'' resolved guard_id equals inspection_guard_name_match(typed) for every fixture');
select is((select string_agg(n::text, ',' order by n) from pgtap_nc_parity_rows where row_gid is distinct from expected),
          null, 'parity: the rows'' resolved guard_id equals the pinned expectation for every fixture');
select is((select count(*)::int from pgtap_nc_parity_rows where row_gid is not null), (select count(*)::int from pgtap_nc_parity where expected is not null),
          'parity: the count of resolved rows matches the pinned count (not vacuous)');

-- rows: legacy keys per kind (one row each)
select is((select count(*)::int from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000002']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds')
            where row_key in ('unmanned:a9c00008-0000-4000-8000-000000000001', 'late_start:a9c00002-0000-4000-8000-000000000011:2026-03-10',
                              'missing_end:a9c00002-0000-4000-8000-000000000013:2026-03-15', 'seven_day:a9c00002-0000-4000-8000-000000000017:2026-03-07',
                              'two_off:a9c00002-0000-4000-8000-000000000018:2026-03-11',
                              'uir-for_revision:a9c00007-0000-4000-8000-000000000001:2026-03-11',
                              'uir-rejected:a9c00007-0000-4000-8000-000000000002:2026-03-12',
                              'uir-lacking:a9c00002-0000-4000-8000-000000000011:a9c00003-0000-4000-8000-000000000001:2026-03-10',
                              'insp-haircut:a9c00009-0000-4000-8000-000000000001', 'insp-bearing:a9c00009-0000-4000-8000-000000000001',
                              'insp-attitude:a9c00009-0000-4000-8000-000000000002', 'insp-logbook:a9c00009-0000-4000-8000-000000000003',
                              'insp-sec_procedures:a9c00009-0000-4000-8000-000000000004', 'insp-uniform:a9c00009-0000-4000-8000-000000000005')),
          14, 'row_key: the legacy deviation key of every kind, one row each');
select is((select row_uid from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds')
            where kind = 'seven_day'),
          'streak:seven_day:a9c00002-0000-4000-8000-000000000017:a9c00003-0000-4000-8000-000000000001:2026-03-07', 'row_uid: streak identity');
select is((select row_uid from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000002']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds')
            where kind = 'missing_end'),
          'inc:missing_end:a9c00006-0000-4000-8000-000000000001', 'row_uid: incident identity = type + the DTR entry id');
select is((select row_uid from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds')
            where kind = 'unmanned'),
          'unmanned:a9c00008-0000-4000-8000-000000000001', 'row_uid: unmanned identity');
select is((select row_uid from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds')
            where kind = 'for_revision'),
          'uir:for_revision:a9c00007-0000-4000-8000-000000000001', 'row_uid: UIR identity');
select is((select row_uid from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds')
            where kind = 'bearing'),
          'insp:bearing:a9c00009-0000-4000-8000-000000000001', 'row_uid: inspection identity');
select is((select count(*)::int from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000002']::uuid[], '2026-01-01', '2026-12-31', 'mcdonalds')),
          (select count(distinct row_uid)::int from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000002']::uuid[], '2026-01-01', '2026-12-31', 'mcdonalds')),
          'row_uid is unique across the whole fixture set (no de-duplication, no collision)');

-- DS and NS UIR-lacking on one day: one legacy key, two identities, paged by 1 returns each once
select is((select count(distinct row_key)::int || '/' || count(distinct row_uid)::int from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000002']::uuid[], '2026-03-20', '2026-03-20', 'mcdonalds', 'a9c00002-0000-4000-8000-00000000001a')),
          '1/2', 'a guard''s DS and NS UIR-lacking rows share a row_key but not a row_uid');
select is((select array_agg(u order by u) from (
             select jsonb_array_elements(public.pgtap_nc_v('2026-03-20', '2026-03-20', 'a9c00002-0000-4000-8000-00000000001a', null, '{"uir":{"kind":"lacking","offset":0,"limit":1}}')->'pages'->'uir'->'rows')->>'row_uid' u
             union all
             select jsonb_array_elements(public.pgtap_nc_v('2026-03-20', '2026-03-20', 'a9c00002-0000-4000-8000-00000000001a', null, '{"uir":{"kind":"lacking","offset":1,"limit":1}}')->'pages'->'uir'->'rows')->>'row_uid') t),
          (select array_agg(row_uid order by row_uid) from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000002']::uuid[], '2026-03-20', '2026-03-20', 'mcdonalds', 'a9c00002-0000-4000-8000-00000000001a')),
          'pages of 1 return both DS and NS lacking rows exactly once');

-- UIRs-required switch (PR C): an OFF client produces no Lacking row; the required client's DS + NS rows above are the control.
reset role;
insert into public.clients (id, name, uirs_required) values ('a9c00004-0000-4000-8000-000000000002', 'pgTAP NC Off Client', false);
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('a9c00003-0000-4000-8000-000000000008', 'pgTAP NC Off Store', 'NCR', 'Pgtap City', 'a9c00004-0000-4000-8000-000000000002', '2025-01-01');
insert into public.employees (id, employee_type, full_name, guard_code) values ('a9c00002-0000-4000-8000-00000000001b', 'guard', 'Off, Olive', 'NC-GO');
alter table public.guard_soundoffs disable trigger user;
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at) values
  ('a9c00005-0000-4000-8000-000000000009', 'a9c00002-0000-4000-8000-00000000001b', 'a9c00001-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000008', 'DS', 'start', '2026-03-20 01:00+00');
alter table public.guard_soundoffs enable trigger user;
select is((select count(*)::int from public.v_uir_guard_attendance where guard_id = 'a9c00002-0000-4000-8000-00000000001b'), 1,
  'switch fixture: the OFF-client guard has a duty day with no UIR (so the absence below is the switch)');
select is((select count(*)::int from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000008']::uuid[], '2026-03-20', '2026-03-20', 'mcdonalds') where kind = 'lacking'), 0,
  'an OFF client''s UIR-less duty day produces no Lacking row');
select is((select count(*)::int from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000002']::uuid[], '2026-03-20', '2026-03-20', 'mcdonalds') where kind = 'lacking'), 2,
  'a required client''s UIR-less DS + NS day still produces its two Lacking rows');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a9c00001-0000-4000-8000-000000000001","role":"authenticated"}', true);

-- two qualifying late starts, one guard/detachment/date/shift: multiplicity kept
select is((select count(*)::int || '/' || count(distinct row_uid)::int from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-12', '2026-03-12', 'mcdonalds')
            where row_key = 'late_start:a9c00002-0000-4000-8000-000000000012:2026-03-12'),
          '2/2', 'two late starts in one group: two rows, distinct row_uid');
select is((select (public.pgtap_nc_v('2026-03-12', '2026-03-12', null, null, '{}')->'kind_counts'->'attendance'->>'late_start')::int), 2, 'both late starts are counted');

-- totals and kind counts for the fixture period
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}')->'totals', '{"attendance":7,"uir":6,"inspection":8}'::jsonb,
          'totals per category (guard-less unmanned included, an unapproved/out-of-range unmanned review excluded)');
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}')->'kind_counts'->'attendance',
          '{"unmanned":1,"late_start":3,"missing_end":1,"seven_day":1,"two_off":1}'::jsonb, 'attendance kind counts');
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}')->'kind_counts'->'inspection',
          '{"haircut":1,"uniform":3,"bearing":1,"attitude":1,"logbook":1,"sec_procedures":1}'::jsonb, 'inspection kind counts (one row per flag)');
select is((select count(*)::int from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000002']::uuid[], '2026-03-14', '2026-03-14', 'planet-sports')),
          1, 'client_kind picks the inspection table (the Planet Sports row is not in the McDonald''s list)');
select is((select count(*)::int from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000002']::uuid[], '2026-03-14', '2026-03-14', 'mcdonalds') where category = 'inspection'),
          2, '... and the McDonald''s list holds its own two flags for that day');

-- inspection dates and period bounds are PHT; the upper bound is exclusive
select is((select row_date from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds') where row_key = 'insp-sec_procedures:a9c00009-0000-4000-8000-000000000004'),
          '2026-03-02'::date, '2026-03-01 23:30Z inspection is dated 03-02 (PHT)');
select is((select array_agg(inspection_id::text order by inspection_id::text) from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-02', '2026-03-02', 'mcdonalds') where category = 'inspection'),
          array['a9c00009-0000-4000-8000-000000000004', 'a9c00009-0000-4000-8000-000000000005'],
          'period 03-02..03-02: the 23:30Z row and the exact PHT-midnight row are in; 03-03 00:00 PHT and 03-01 23:59:59 PHT are out');
select is((select array_agg(inspection_id::text) from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-03', '2026-03-03', 'mcdonalds') where category = 'inspection'),
          array['a9c00009-0000-4000-8000-000000000006'], 'period 03-03..03-03 holds exactly the 03-03 00:00 PHT row (lower bound inclusive)');
select is((select array_agg(inspection_id::text) from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-01', '2026-03-01', 'mcdonalds') where category = 'inspection'),
          array['a9c00009-0000-4000-8000-000000000007'], 'period 03-01..03-01 holds the 23:59:59 PHT row only');

-- inspection guard resolution and display
select is((select guard_id || '/' || guard_name || '/' || guard_code from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000002']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds') where kind = 'attitude'),
          'a9c00002-0000-4000-8000-000000000013/Reyes, Pedro/NC-G3', 'typed name resolves to the one matching guard (employee name + code shown)');
select is((select coalesce(guard_id::text, 'null') || '/' || guard_name from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds') where kind = 'logbook'),
          'null/Lumbao Rodel', 'ambiguous typed name: no guard, the raw name is shown');
select is((select guard_name from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds') where kind = 'haircut'),
          'Santos, Maria B.', 'a guard_id wins over the typed name');

-- SA attribution
select is((select sa_name from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds') where kind = 'unmanned'),
          'Alpha, Amy', 'two SAs on one store: the alphabetically first one is attributed');
select is((select sa_name from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000002']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds') where kind = 'missing_end'),
          'Zeta, Sam', 'single SA store: that SA');
select is((select sa_id || '/' || sa_name from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds') where kind = 'haircut'),
          'a9c00002-0000-4000-8000-000000000001/Zeta, Sam', 'an inspection keeps its OWN sa_id, not the store''s attributed SA');

-- search: case-insensitive substring over guard name, code, detachment; wildcards are literal
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, '%', '{}')->'totals', '{"attendance":1,"uir":3,"inspection":1}'::jsonb,
          'search "%" matches only rows containing a literal % (the "100%" store)');
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, 'NC_G', '{}')->'totals', '{"attendance":0,"uir":0,"inspection":0}'::jsonb, 'search "NC_G": _ is not a wildcard');
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, '\', '{}')->'totals', '{"attendance":0,"uir":0,"inspection":0}'::jsonb, 'search "\": a backslash is literal');
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, 'nc-g2', '{}')->'totals', '{"attendance":2,"uir":2,"inspection":2}'::jsonb, 'search by guard code (case-insensitive)');
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, '  BETA ', '{}')->'totals', '{"attendance":1,"uir":3,"inspection":1}'::jsonb, 'search by detachment name (trimmed)');
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, '   ', '{}')->'totals', '{"attendance":7,"uir":6,"inspection":8}'::jsonb, 'blank search = no search');
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, 'santos', '{}')->'kind_counts'->'uir', '{"lacking":1,"for_revision":0,"rejected":1}'::jsonb,
          'kind counts honour the search (and list every kind)');

-- guard filter: unmanned rows stay, other guards' rows go; duty warnings untouched
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', 'a9c00002-0000-4000-8000-000000000011', null, '{}')->'kind_counts'->'attendance',
          '{"unmanned":1,"late_start":1,"missing_end":0,"seven_day":0,"two_off":0}'::jsonb, 'guard filter: the unmanned row is still listed, only that guard''s other rows remain');
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', 'a9c00002-0000-4000-8000-000000000011', null, '{}')->'totals', '{"attendance":2,"uir":2,"inspection":4}'::jsonb,
          'guard filter totals (inspections resolved by guard id)');
select is(jsonb_array_length(public.pgtap_nc_v('2026-03-01', '2026-03-31', 'a9c00002-0000-4000-8000-000000000011', null, '{}')->'duty_warnings'),
          1, 'guard filter does not touch duty warnings');

-- paging: 25 rows on one date, pages of 10
select is((select array_agg(n order by pg) from (
             select 1 pg, jsonb_array_length(public.pgtap_nc_v('2026-05-01', '2026-05-31', null, null, '{"inspection":{"offset":0,"limit":10}}')->'pages'->'inspection'->'rows') n
             union all select 2, jsonb_array_length(public.pgtap_nc_v('2026-05-01', '2026-05-31', null, null, '{"inspection":{"offset":10,"limit":10}}')->'pages'->'inspection'->'rows')
             union all select 3, jsonb_array_length(public.pgtap_nc_v('2026-05-01', '2026-05-31', null, null, '{"inspection":{"offset":20,"limit":10}}')->'pages'->'inspection'->'rows')) t),
          array[10, 10, 5], '25 same-date rows page as 10/10/5');
select is((select (public.pgtap_nc_v('2026-05-01', '2026-05-31', null, null, '{"inspection":{"offset":20,"limit":10}}')->'pages'->'inspection'->>'total')::int), 25, 'page total = 25');
select is((select count(distinct u)::int || '/' || count(*)::int from (
             select jsonb_array_elements(public.pgtap_nc_v('2026-05-01', '2026-05-31', null, null, format('{"inspection":{"offset":%s,"limit":10}}', o)::jsonb)->'pages'->'inspection'->'rows')->>'row_uid' u
               from generate_series(0, 20, 10) o) t),
          '25/25', 'the three pages hold all 25 row_uids, none twice');
select is((select jsonb_array_length(public.pgtap_nc_v('2026-05-01', '2026-05-31', null, null, '{"inspection":{"offset":0,"limit":0}}')->'pages'->'inspection'->'rows')), 1, 'limit is clamped up to 1');
select is((select jsonb_array_length(public.pgtap_nc_v('2026-05-01', '2026-05-31', null, null, '{"inspection":{"offset":-5,"limit":9999}}')->'pages'->'inspection'->'rows')), 25, 'limit is clamped to 5000, a negative offset to 0');
select is((select (public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{"attendance":{"kind":"late_start","offset":0,"limit":2}}')->'pages'->'attendance'->>'total')::int || '/'
           || jsonb_array_length(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{"attendance":{"kind":"late_start","offset":0,"limit":2}}')->'pages'->'attendance'->'rows')),
          '3/2', 'a kind pill filters the page and its total');
select is((select array(select jsonb_object_keys(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{"uir":{"offset":0,"limit":5}}')->'pages'))), array['uir'], 'only the requested categories get a page');
select is((select jsonb_array_length(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{"attendance":{"offset":0,"limit":3}}')->'pages'->'attendance'->'rows')), 3, 'a page is capped to its limit');
select is((select array_agg(r->>'row_date' order by o) from (select r, o from jsonb_array_elements(
              public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{"attendance":{"offset":0,"limit":3}}')->'pages'->'attendance'->'rows') with ordinality t(r, o)) q),
          array['2026-03-15', '2026-03-12', '2026-03-12'], 'pages are ordered newest date first');

-- keyset (export) paging
select is((select count(*)::int from (
             select u, lead(u) over (order by o) nxt, tup from (
               select r->>'row_uid' u, o, jsonb_build_object('row_date', r->>'row_date', 'row_at', r->'row_at', 'row_uid', r->>'row_uid') tup
                 from jsonb_array_elements(public.pgtap_nc_v('2026-06-01', '2026-06-30', null, null, '{"attendance":{"offset":0,"limit":100}}')->'pages'->'attendance'->'rows') with ordinality t(r, o)) q) w
            where nxt is not null
              and (select x->>'row_uid' from jsonb_array_elements(public.pgtap_nc_v('2026-06-01', '2026-06-30', null, null,
                     jsonb_build_object('attendance', jsonb_build_object('limit', 1, 'after', w.tup)))->'pages'->'attendance'->'rows') x) is distinct from nxt),
          0, 'keyset: for every row of a mixed NULL/non-NULL row_at day, after=<that row> limit 1 returns exactly the next row');
select is((select count(*)::int from jsonb_array_elements(public.pgtap_nc_v('2026-06-01', '2026-06-30', null, null, '{"attendance":{"offset":0,"limit":100}}')->'pages'->'attendance'->'rows') r where r->>'row_at' is null), 3,
          'the June day holds 3 NULL-row_at rows after 2 timed ones');
-- cursor = last non-NULL row: all three NULL rows follow, in row_uid order
select is((select array_agg(x->>'row_uid' order by o) from jsonb_array_elements(public.pgtap_nc_v('2026-06-01', '2026-06-30', null, null,
              jsonb_build_object('attendance', jsonb_build_object('limit', 100, 'after', jsonb_build_object('row_date', '2026-06-10', 'row_at', '2026-06-10T09:00:00+00:00', 'row_uid', 'inc:late_start:a9c00005-0000-4000-8000-000000000007'))))
              ->'pages'->'attendance'->'rows') with ordinality t(x, o)),
          (select array_agg(row_uid order by row_uid) from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000002']::uuid[], '2026-06-10', '2026-06-10', 'mcdonalds') where row_at is null and category = 'attendance'),
          'keyset: cursor = the last timed row -> the NULL block follows, nothing skipped');
-- cursor with NULL row_at: only NULL rows with a larger row_uid
select is((select count(*)::int from jsonb_array_elements(public.pgtap_nc_v('2026-06-01', '2026-06-30', null, null,
              jsonb_build_object('attendance', jsonb_build_object('limit', 100, 'after', jsonb_build_object('row_date', '2026-06-10', 'row_at', null, 'row_uid', 'inc:missing_end:a9c00006-0000-4000-8000-000000000002'))))
              ->'pages'->'attendance'->'rows')), 2, 'keyset: a NULL-row_at cursor continues with the NULL rows after it (and no timed row repeats)');

-- keyset survives a deletion between calls: after = row 10, then row 5 disappears; row 11 still comes first
create temp table nc_first_page on commit drop as
  select r->>'row_uid' as u, (r->>'inspection_id')::uuid as insp, o,
         jsonb_build_object('row_date', r->>'row_date', 'row_at', r->'row_at', 'row_uid', r->>'row_uid') as tup
    from jsonb_array_elements(public.pgtap_nc_v('2026-05-01', '2026-05-31', null, null, '{"inspection":{"offset":0,"limit":25}}')->'pages'->'inspection'->'rows') with ordinality t(r, o);
reset role;
delete from public.sa_inspections_sp where id = (select insp from nc_first_page where o = 5);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a9c00001-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select array_agg(x->>'row_uid' order by o) from jsonb_array_elements(public.pgtap_nc_v('2026-05-01', '2026-05-31', null, null,
              jsonb_build_object('inspection', jsonb_build_object('limit', 5000, 'after', (select tup from nc_first_page where o = 10))))->'pages'->'inspection'->'rows') with ordinality t(x, o)),
          (select array_agg(u order by o) from nc_first_page where o > 10),
          'keyset: after row 10, with row 5 deleted in between, rows 11..25 come back exactly (row 11 not skipped, none repeated)');
select is((select (public.pgtap_nc_v('2026-05-01', '2026-05-31', null, null, jsonb_build_object('inspection', jsonb_build_object('limit', 5, 'after', (select tup from nc_first_page where o = 10))))->'pages'->'inspection'->>'total')::int),
          24, 'the keyset page''s total still counts the whole (current) set');

-- leaderboards
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}')->'leaders'->'attendance'->'*'->'guard_count', '5'::jsonb, 'leaders: guard_count = distinct guards (unmanned rows have none)');
select is((select jsonb_agg(t->>'name' order by o) from jsonb_array_elements(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}')->'leaders'->'attendance'->'*'->'top') with ordinality x(t, o)),
          '["Santos, Maria B.", "Nene, Tito A.", "Rest, Rita", "Reyes, Pedro", "Streak, Sam"]'::jsonb, 'leaders: count desc, ties by name');
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}')->'leaders'->'attendance'->'*'->'top'->0,
          jsonb_build_object('guard_id', 'a9c00002-0000-4000-8000-000000000012', 'name', 'Santos, Maria B.', 'code', 'NC-G2', 'det', 'pgTAP NC Alpha Store', 'count', 2),
          'leaders: entry shape (det = detachment of the newest row)');
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}')->'leaders'->'attendance'->'late_start'->'guard_count', '2'::jsonb, 'leaders: per-kind guard_count');
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}')->'leaders'->'attendance'->'late_start'->'top'->0->>'count', '2', 'leaders: per-kind top');
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}')->'leaders'->'uir'->'for_revision', '{"guard_count":1,"top":[{"guard_id":"a9c00002-0000-4000-8000-000000000011","name":"Nene, Tito A.","code":"NC-G1","det":"pgTAP NC Alpha Store","count":1}]}'::jsonb,
          'leaders: another category/kind');
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}')->'leaders'->'inspection'->'two_off', null::jsonb, 'leaders only has the category''s own kinds');

-- duty warnings: a warning-only guard, enriched, independent of period / search / guard filter
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}')->'duty_warnings',
          jsonb_build_array(jsonb_build_object('guard_id', 'a9c00002-0000-4000-8000-000000000019', 'guard_name', 'Warning, Wanda', 'guard_code', 'NC-GW',
                'detachment_id', 'a9c00003-0000-4000-8000-000000000001', 'detachment_name', 'pgTAP NC Alpha Store', 'sa_name', 'Alpha, Amy',
                'current_streak', 5, 'latest_work_date', '2026-03-24', 'shift', 'DS', 'streak_bounded', false, 'streak_start_evidence', 'unknown',
                'action_key', 'warning:duty:a9c00002-0000-4000-8000-000000000019:2026-03-24')),
          'duty warning: enriched with name, code, detachment, SA and action_key');
select is(public.pgtap_nc_v('2025-01-01', '2025-01-02', 'a9c00002-0000-4000-8000-000000000011', 'zzz-no-match', '{}')->'duty_warnings',
          public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}')->'duty_warnings', 'duty warnings ignore period, search and guard filter');

-- non_compliance_actions
select is(public.non_compliance_actions(array['k-shared'], array['a9c00003-0000-4000-8000-000000000001']::uuid[])->'k-shared'->0->>'reason', null, 'actions: newest first (the for_discipline row has a NULL reason)');
select is((select jsonb_agg(a->>'action_type') from jsonb_array_elements(public.non_compliance_actions(array['k-shared'], array['a9c00003-0000-4000-8000-000000000001']::uuid[])->'k-shared') a),
          '["for_discipline", "reason"]'::jsonb, 'actions: same legacy key at two detachments, scope = D1 only -> only D1''s two actions');
select is((select jsonb_agg(a->>'reason') from jsonb_array_elements(public.non_compliance_actions(array['k-shared'], array['a9c00003-0000-4000-8000-000000000002']::uuid[])->'k-shared') a),
          '["note at D2"]'::jsonb, 'actions: scope = D2 -> only D2''s action');
select is(public.non_compliance_actions(array['k-shared'], array['a9c00003-0000-4000-8000-000000000001']::uuid[])->'k-shared'->1->>'submitted_by_name', 'pgTAP NC Sa1',
          'actions: submitter name resolved');
select is(public.non_compliance_actions(array['k-guard'], array['a9c00003-0000-4000-8000-000000000001']::uuid[])->'k-guard'->0->>'submitted_by_name', '(unknown)',
          'actions: a submitter with no name -> (unknown)');
select is(public.non_compliance_actions(array['no-such-key'], array['a9c00003-0000-4000-8000-000000000001']::uuid[]), '{}'::jsonb, 'actions: no match -> empty object');
select is(public.non_compliance_actions(array[]::text[], array['a9c00003-0000-4000-8000-000000000001']::uuid[]), '{}'::jsonb, 'actions: no keys -> empty object');
select lives_ok($$ select public.non_compliance_actions((select array_agg('k' || n) from generate_series(1, 2000) n), array['a9c00003-0000-4000-8000-000000000001']::uuid[]) $$, 'actions: 2,000 keys is allowed');
select throws_ok($$ select public.non_compliance_actions((select array_agg('k' || n) from generate_series(1, 2001) n), array['a9c00003-0000-4000-8000-000000000001']::uuid[]) $$,
                 '22023', null, 'actions: more than 2,000 keys is refused (22023)');

-- non_compliance_earliest
select is(public.non_compliance_earliest(array['a9c00003-0000-4000-8000-000000000005']::uuid[], 'mcdonalds'), '2026-01-09'::date,
          'earliest: the earlier of the UTC / PHT dates (inspection 01-09 17:00Z = 01-10 PHT; sound-off 01-10 23:30Z = 01-11 PHT)');
select is(public.non_compliance_earliest(array['a9c00003-0000-4000-8000-000000000005']::uuid[], 'planet-sports'), '2026-01-10'::date, 'earliest: client_kind picks the inspection table');
select is(public.non_compliance_earliest(array['a9c00003-0000-4000-8000-000000000006']::uuid[], 'mcdonalds'), null::date, 'earliest: nothing in scope -> NULL');
select ok(public.non_compliance_earliest(array['a9c00003-0000-4000-8000-000000000005']::uuid[], 'mcdonalds')
          <= (select min(row_date) from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000005']::uuid[], '2000-01-01', '2100-01-01', 'mcdonalds')),
          'earliest <= every row_date (cross-midnight late start and PHT inspection)');
select ok(public.non_compliance_earliest(array['a9c00003-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000002']::uuid[], 'mcdonalds')
          <= (select min(row_date) from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000002']::uuid[], '2000-01-01', '2100-01-01', 'mcdonalds')),
          'earliest <= every row_date over the D1/D2 fixture set');

reset role;

-- ===== the admin tier, not the literal 'admin' ==========================================================================
-- profiles_elevated_implies_admin means a department_manager normally carries 'admin' too; drop that constraint (rolled back)
-- to prove OUR gate keys on is_admin_tier(). The nested streak helpers still gate on is_sa_supervisor_or_admin() (literal
-- admin), so only the functions that do not call them are exercised here.
alter table public.profiles drop constraint profiles_elevated_implies_admin;
update public.profiles set roles = array['department_manager'] where id = 'a9c00001-0000-4000-8000-000000000005';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a9c00001-0000-4000-8000-000000000005","role":"authenticated"}', true);
select is(public.inspection_guard_name_match('Sg. Nene, Tito'), 'a9c00002-0000-4000-8000-000000000011'::uuid, 'admin tier without the literal admin role: name match is allowed');
select lives_ok($$ select public.non_compliance_earliest(array['a9c00003-0000-4000-8000-000000000005']::uuid[], 'mcdonalds') $$, 'admin tier without the literal admin role: earliest is allowed (the rows RLS shows it are a separate matter)');
select lives_ok($$ select public.non_compliance_actions(array['k-shared'], array['a9c00003-0000-4000-8000-000000000001']::uuid[]) $$, 'admin tier without the literal admin role: actions is allowed');
reset role;

-- ===== as SA2 (supervises D1 only; reads an inspection only when its sa_id is theirs) ===================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a9c00001-0000-4000-8000-000000000003","role":"authenticated"}', true);
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}')->'totals'->'inspection', '0'::jsonb, 'SA2: RLS hides every inspection that is not theirs');
select is(public.non_compliance_actions(array['k-shared'], array['a9c00003-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000002']::uuid[])->'k-shared'->0->>'reason', null,
          'SA2: sees the D1 actions (newest = the for_discipline row)');
select is((select jsonb_agg(a->>'action_type') from jsonb_array_elements(public.non_compliance_actions(array['k-shared'], array['a9c00003-0000-4000-8000-000000000001', 'a9c00003-0000-4000-8000-000000000002']::uuid[])->'k-shared') a),
          '["for_discipline", "reason"]'::jsonb, 'SA2: the D2 action (a store they do not supervise) is hidden by RLS');
select is(public.non_compliance_actions(array['k-d3'], array['a9c00003-0000-4000-8000-000000000003']::uuid[]), '{}'::jsonb, 'SA2: a key they cannot see under RLS returns nothing');
select ok((public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}')->'totals'->>'attendance')::int > 0, 'SA2: an SA gets a result');
reset role;

-- ===== as SA1 (reads the inspection whose sa_id is theirs) ================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a9c00001-0000-4000-8000-000000000002","role":"authenticated"}', true);
select is(public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}')->'totals'->'inspection', '2'::jsonb, 'SA1: only their own inspection (2 flags) is visible');
reset role;

-- ===== a plain guard and anon =============================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a9c00001-0000-4000-8000-000000000004","role":"authenticated"}', true);
select throws_ok($$ select public.pgtap_nc_v('2026-03-01', '2026-03-31', null, null, '{}') $$, '42501', 'Not authorized', 'plain guard: non_compliance_view is refused');
select throws_ok($$ select * from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds') $$, '42501', 'Not authorized', 'plain guard: non_compliance_rows is refused');
select throws_ok($$ select public.non_compliance_actions(array['k-shared'], array['a9c00003-0000-4000-8000-000000000001']::uuid[]) $$, '42501', 'Not authorized', 'plain guard: non_compliance_actions is refused');
select throws_ok($$ select public.non_compliance_earliest(array['a9c00003-0000-4000-8000-000000000001']::uuid[], 'mcdonalds') $$, '42501', 'Not authorized', 'plain guard: non_compliance_earliest is refused');
select throws_ok($$ select public.inspection_guard_name_match('Sg. Nene, Tito') $$, '42501', 'Not authorized', 'plain guard: inspection_guard_name_match is refused');
reset role;

set local role anon;
select throws_ok($$ select public.non_compliance_view(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds', null, null, '{}') $$, '42501', null, 'anon: non_compliance_view -> permission denied');
select throws_ok($$ select * from public.non_compliance_rows(array['a9c00003-0000-4000-8000-000000000001']::uuid[], '2026-03-01', '2026-03-31', 'mcdonalds') $$, '42501', null, 'anon: non_compliance_rows -> permission denied');
select throws_ok($$ select public.non_compliance_actions(array['k-shared'], array['a9c00003-0000-4000-8000-000000000001']::uuid[]) $$, '42501', null, 'anon: non_compliance_actions -> permission denied');
select throws_ok($$ select public.non_compliance_earliest(array['a9c00003-0000-4000-8000-000000000001']::uuid[], 'mcdonalds') $$, '42501', null, 'anon: non_compliance_earliest -> permission denied');
select throws_ok($$ select public.inspection_guard_name_match('Sg. Nene, Tito') $$, '42501', null, 'anon: inspection_guard_name_match -> permission denied');
reset role;

select * from finish();
rollback;
