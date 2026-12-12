-- Proof for the saved-count stand-in in public.authorized_guards_on_date (migration 20261222100200_saved_count_standin_sql.sql,
-- the SQL mirror of countLedgerForStore, CLAUDE.md invariant #3 / #2336 / #2386). Run by `supabase test db`.
--
-- Under test: authorized_guards_on_date(uuid, date) — SECURITY INVOKER, EXECUTE for authenticated + service_role only. For an ACTIVE
-- store (operational | single_post) that no PERMANENT idof_entries row covers (any of its 14 counts > 0, any dates) and whose saved
-- ds_count + ns_count > 0, the function reads a stand-in permanent `increase` line (14 counts = ds_count / ns_count, start = the
-- store's start_date, NULL = unbounded, no end) next to the store's real IDOF rows, so the saved count plus the live temporary delta
-- decides the day, clamped at 0 PER SHIFT. recompute_dtr_flags reads it: without the stand-in a saved-count store is never judged.
--
-- Each assertion names the production failure it catches. Synthetic data only (.invalid addresses, fixed UUIDs, fixed dates so the
-- result never depends on today); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(27);

-- ---- fixtures, created as the privileged connection --------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a0a0a0a0-0000-4000-8000-0000000000a1', 'pgtap-active@pgtap.invalid',   'authenticated', 'authenticated'),
  ('a0a0a0a0-0000-4000-8000-0000000000b1', 'pgtap-inactive@pgtap.invalid', 'authenticated', 'authenticated');
-- handle_new_user() creates each profile; the roles / status below are set by hand.
update public.profiles set roles = array['sa'], status = 'active'   where id = 'a0a0a0a0-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['sa'], status = 'inactive' where id = 'a0a0a0a0-0000-4000-8000-0000000000b1';

insert into public.clients (id, name) values ('c1c1c1c1-0000-4000-8000-000000000001', 'pgTAP saved-count client');

-- A: saved 2/0, start_date NULL.            B: saved 2/0 + a temporary +1 DS line.
-- C: covered (permanent DS 1), saved 5/5.   D: terminated, saved 2/2 (the guard needs a last day).
-- E: saved 0/0.                             F: saved 3/0 whose only permanent line ENDED 2026-06-30.
-- G: single_post, saved 1/0.                H: saved 2/0, start_date 2026-12-01.
-- J: saved 2/1 + a temporary -3 DS line that starts 2026-11-19 (cross-shift clamp).
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date, ds_count, ns_count) values
  ('d0d0d0d0-0000-4000-8000-00000000000a', 'pgTAP A saved 2/0',          'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', null,         'operational', null,         2, 0),
  ('d0d0d0d0-0000-4000-8000-00000000000b', 'pgTAP B saved 2/0 + temp',   'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', null,         'operational', null,         2, 0),
  ('d0d0d0d0-0000-4000-8000-00000000000c', 'pgTAP C covered stale 5/5',  'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', null,         'operational', null,         5, 5),
  ('d0d0d0d0-0000-4000-8000-00000000000d', 'pgTAP D terminated 2/2',     'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', null,         'terminated',  '2026-10-01', 2, 2),
  ('d0d0d0d0-0000-4000-8000-00000000000e', 'pgTAP E saved 0/0',          'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', null,         'operational', null,         0, 0),
  ('d0d0d0d0-0000-4000-8000-00000000000f', 'pgTAP F ended permanent',    'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', null,         'operational', null,         3, 0),
  ('d0d0d0d0-0000-4000-8000-000000000010', 'pgTAP G single post saved',  'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', null,         'single_post', null,         1, 0),
  ('d0d0d0d0-0000-4000-8000-000000000011', 'pgTAP H starts 2026-12-01',  'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', '2026-12-01', 'operational', null,         2, 0),
  ('d0d0d0d0-0000-4000-8000-000000000012', 'pgTAP J saved 2/1 + temp -3','NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', null,         'operational', null,         2, 1);

-- idof_entries: (id, detachment, request, post, start, end, 7 DS counts Sun..Sat, 7 NS counts)
insert into public.idof_entries (id, detachment_id, request_type, shift, post_type, start_date, end_date,
  sun_ds_count, mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count,
  sun_ns_count, mon_ns_count, tue_ns_count, wed_ns_count, thu_ns_count, fri_ns_count, sat_ns_count) values
  ('e0e0e0e0-0000-4000-8000-000000000001', 'd0d0d0d0-0000-4000-8000-00000000000b', 'increase', 'day', 'temporary', '2026-01-01', null,         1, 1, 1, 1, 1, 1, 1,  0, 0, 0, 0, 0, 0, 0),
  ('e0e0e0e0-0000-4000-8000-000000000002', 'd0d0d0d0-0000-4000-8000-00000000000c', 'increase', 'day', 'permanent', '2026-01-01', null,         1, 1, 1, 1, 1, 1, 1,  0, 0, 0, 0, 0, 0, 0),
  ('e0e0e0e0-0000-4000-8000-000000000003', 'd0d0d0d0-0000-4000-8000-00000000000f', 'increase', 'day', 'permanent', '2026-01-01', '2026-06-30', 2, 2, 2, 2, 2, 2, 2,  0, 0, 0, 0, 0, 0, 0),
  ('e0e0e0e0-0000-4000-8000-000000000004', 'd0d0d0d0-0000-4000-8000-000000000012', 'decrease', 'day', 'temporary', '2026-11-19', null,         3, 3, 3, 3, 3, 3, 3,  0, 0, 0, 0, 0, 0, 0);

-- ---- the saved count decides, as the privileged connection --------------------------------------------------------------------
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-00000000000a', '2026-11-18'), 2,
  'A saved 2/0 with no IDOF: the day total is 2 (a stand-in that is missing leaves NULL: the store is never judged)');
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-00000000000b', '2026-11-18'), 3,
  'B saved 2/0 plus a live temporary +1: 3 (the temporary delta must net onto the saved count)');
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-00000000000c', '2026-11-18'), 1,
  'C covered by a permanent line (DS 1) with a stale saved 5/5: the IDOF figure 1, never the saved count');
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-00000000000d', '2026-11-18'), null::int,
  'D terminated with saved 2/2: NULL (a terminated store must never revive from its saved count)');
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-00000000000e', '2026-11-18'), null::int,
  'E saved 0/0: NULL (nothing authorizes the day, so recompute_dtr_flags does not judge it)');
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-00000000000f', '2026-11-18'), null::int,
  'F saved 3 whose only permanent line ENDED: the ledger answer (NULL), not 3 (a covered store never falls back to its saved count)');
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-00000000000f', '2026-03-10'), 2,
  'F inside the ended line''s window the line decides: 2, not the saved 3');
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-000000000010', '2026-11-18'), 1,
  'G single_post saved 1/0: 1 (single_post counts as active, like DETACHMENT_ACTIVE_STATUSES)');

-- ---- #2386: the saved count applies from the store's start_date -----------------------------------------------------------------
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-000000000011', '2026-11-30'), null::int,
  'H saved 2/0 starting 2026-12-01: NULL the day before (no demand before the store started)');
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-000000000011', '2026-12-01'), 2,
  'H on its start date the saved count applies: 2 (the bound is inclusive)');
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-00000000000a', '2020-01-01'), 2,
  'A with a NULL start_date applies on a date far in the past (NULL = unbounded; a sentinel that is too late would give NULL)');
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-00000000000a', '2030-06-15'), 2,
  'A with a NULL start_date applies on a date far in the future');

-- ---- per-shift clamp (a single cross-shift clamp would give 0 here) -------------------------------------------------------------
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-000000000012', '2026-11-18'), 3,
  'J saved 2/1 before its temporary -3 starts: 3 (both shifts count)');
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-000000000012', '2026-11-19'), 1,
  'J saved 2/1 with a temporary -3 DS: the DS shift clamps at 0 and the NS guard stays, so 1 (a cross-shift clamp would give 0)');

-- ---- contract: SECURITY INVOKER, pinned search_path, EXECUTE allowed / denied ---------------------------------------------------
select is((select prosecdef from pg_proc where oid = 'public.authorized_guards_on_date(uuid, date)'::regprocedure), false,
  'authorized_guards_on_date stays SECURITY INVOKER (a DEFINER copy would read stores the caller cannot see)');
select ok((select coalesce(proconfig, array[]::text[]) @> array['search_path=public, extensions, pg_temp']
             from pg_proc where oid = 'public.authorized_guards_on_date(uuid, date)'::regprocedure),
  'authorized_guards_on_date keeps its search_path pin (CREATE OR REPLACE replaces proconfig, so a restatement must carry it)');
select ok((select prosecdef and coalesce(proconfig, array[]::text[]) @> array['search_path=public']
             from pg_proc where oid = 'public.compute_demand_snapshot(date)'::regprocedure),
  'compute_demand_snapshot stays SECURITY DEFINER with search_path = public');
select ok(has_function_privilege('authenticated', 'public.authorized_guards_on_date(uuid, date)', 'EXECUTE'),
  'allow: authenticated can EXECUTE authorized_guards_on_date (RLS policies and the DTR flow evaluate it as the caller)');
select ok(has_function_privilege('service_role', 'public.authorized_guards_on_date(uuid, date)', 'EXECUTE'),
  'allow: service_role can EXECUTE authorized_guards_on_date');
select is((select bool_or(has_function_privilege(r, 'public.authorized_guards_on_date(uuid, date)', 'EXECUTE')) from unnest(array['anon', 'public']) r), false,
  'deny: neither anon nor PUBLIC can EXECUTE authorized_guards_on_date (the replacement restated REVOKE ... FROM PUBLIC, anon)');
select ok(has_function_privilege('service_role', 'public.compute_demand_snapshot(date)', 'EXECUTE'),
  'allow: service_role (the nightly cron and the Recompute button) can EXECUTE compute_demand_snapshot');
select is((select bool_or(has_function_privilege(r, 'public.compute_demand_snapshot(date)', 'EXECUTE')) from unnest(array['anon', 'authenticated', 'public']) r), false,
  'deny: anon, authenticated and PUBLIC cannot EXECUTE compute_demand_snapshot (a dropped REVOKE would let any signed-in user rewrite today''s snapshot)');

-- ---- as the real session roles --------------------------------------------------------------------------------------------------
set local role anon;
select throws_ok($$select public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-00000000000a', '2026-11-18')$$, '42501', null,
  'deny: an anon session calling authorized_guards_on_date gets permission denied');
reset role;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-00000000000a', '2026-11-18'), 2,
  'allow: an active signed-in user (RLS lets it read the store) gets the saved-count figure 2');
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-00000000000b', '2026-11-18'), 3,
  'allow: the same session sees the live temporary line (the stand-in reads detachments, the temporary delta reads idof_entries, both under RLS)');
reset role;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-00000000000a', '2026-11-18'), null::int,
  'deny: an INACTIVE user cannot see the store under RLS, so the stand-in is not there and the answer is NULL (INVOKER contract)');
select is(public.authorized_guards_on_date('d0d0d0d0-0000-4000-8000-00000000000c', '2026-11-18'), null::int,
  'deny: the same inactive user gets NULL for a covered store too (its IDOF rows are hidden as well, as before this change)');
reset role;

select * from finish();
rollback;
