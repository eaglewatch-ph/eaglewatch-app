-- Proof for historical reports of closed stores (supabase/migrations/20261121100000_historical_served_stores.sql; plan
-- docs/superpowers/plans/2026-11-11-auto-close-followups.md, "Shared SQL helpers (2a)" and T1 Step 0). Run by `supabase test db`
-- (scripts/verify.mjs `db` step) on the replayed schema, as the real session roles (`set local role` + request.jwt.claims) wherever the
-- routine is reachable by a session. Everything rolls back; synthetic fixtures only (fixed UUIDs 5a5a5a5a-..., .invalid addresses).
--
-- Under test
--   * public.detachment_served_on(id, status, end_date, date)   INVOKER; authenticated + service_role
--   * public.detachment_status_on(id, date)                      INVOKER; service_role ONLY (denial tests: ordinary, inactive, admin, SA, anon)
--   * public.dar_dashboard_metrics                               run as an active SA's claims (INVOKER: closures are read under RLS)
--   * public.dar_days_without_core / dar_days_without (admin-tier wrapper, DEFINER) / dar_not_filed_digest_v2 (service_role)
--   * public.prescribed_hours_matrix                             run as an active SA's claims
--   * public.v_single_post_dtr / v_single_post_soundoffs         service_role only; session-timezone tests (UTC vs Asia/Manila)
--   * pinned, unchanged by decision: compute_dar_roster_snapshot, snapshot_kpis_for_date (a closed store leaves tomorrow's cohort)
--
-- The ONE parity case table (S1, S2, undo, boundaries, legacy shapes) is embedded below and is asserted, value for value, by
-- lib/detachments/__tests__/served-on.test.ts against the TypeScript twin (that test also checks this embedded text equals the JSON file).
--
-- Dates: T = detachment_today_pht(). Parity cases use fixed absolute 2026 dates (all in the past).
begin;
create extension if not exists pgtap with schema extensions;
select plan(94);

-- ---- users, client -------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('b5b5b5b5-0000-4000-8000-0000000000a1', 'pgtap-hs-admin@pgtap.invalid',          'authenticated', 'authenticated'),
  ('b5b5b5b5-0000-4000-8000-0000000000a2', 'pgtap-hs-admin-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b5b5b5b5-0000-4000-8000-0000000000a3', 'pgtap-hs-plain@pgtap.invalid',          'authenticated', 'authenticated'),
  ('b5b5b5b5-0000-4000-8000-0000000000a4', 'pgtap-hs-sa@pgtap.invalid',             'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active'   where id = 'b5b5b5b5-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], status = 'inactive' where id = 'b5b5b5b5-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['guard'], status = 'active'   where id = 'b5b5b5b5-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['sa'],    status = 'active'   where id = 'b5b5b5b5-0000-4000-8000-0000000000a4';
insert into public.clients (id, name) values ('b5b5b5b5-0000-4000-8000-0000000000c1', 'pgTAP HS Client');

-- ---- helpers (superuser only; never called inside a role-switched section) ---------------------------------------------------------------
create function pg_temp.sid(n int) returns uuid language sql as $f$ select ('5a5a5a5a-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
-- Replace a store's history with explicit rows: [{at, old, new, kind?}]
create function pg_temp.sethist(p_id uuid, p_rows jsonb) returns void language plpgsql as $f$
declare h jsonb;
begin
  delete from public.detachment_status_history where detachment_id = p_id;
  for h in select * from jsonb_array_elements(p_rows) loop
    insert into public.detachment_status_history (detachment_id, changed_at, old_status, new_status, kind)
    values (p_id, (h->>'at')::timestamptz, h->>'old', h->>'new', coalesce(h->>'kind', 'change'));
  end loop;
end $f$;
create function pg_temp.mkstore(n int, p_status text default 'operational', p_dar boolean default false) returns uuid language plpgsql as $f$
declare v_id uuid := pg_temp.sid(n);
begin
  insert into public.detachments (id, name, area, city, client_id, start_date, status, is_dar_enabled, dar_submit_deadline_minutes)
  values (v_id, 'pgTAP HS ' || n, 'NCR', 'Pgtap City', 'b5b5b5b5-0000-4000-8000-0000000000c1', '2025-01-01', p_status, p_dar,
          120);
  return v_id;
end $f$;
create function pg_temp.guid(n int) returns uuid language sql as $f$ select ('5a5a5a5a-0000-4000-8000-000000004' || lpad(n::text, 3, '0'))::uuid $f$;
create function pg_temp.mkguard(n int, p_det uuid) returns uuid language plpgsql as $f$
declare v_id uuid := pg_temp.guid(n);
begin
  insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
  values (v_id, 'guard', 'on_duty', p_det, 'pgtap', 'hs' || n);
  return v_id;
end $f$;
create function pg_temp.mkdtr(p_det uuid, p_guard uuid, p_date date) returns void language sql as $f$
  insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift) values (p_guard, p_det, p_date, 'present', 'DS')
$f$;
-- A sound-off at "<date> <time> PHT"
create function pg_temp.mkso(p_det uuid, p_guard uuid, p_type text, p_date date, p_time time) returns void language sql as $f$
  insert into public.guard_soundoffs (guard_id, detachment_id, submitted_by, type, shift, submitted_at)
  values (p_guard, p_det, 'b5b5b5b5-0000-4000-8000-0000000000a1', p_type, 'DS', (p_date::timestamp + p_time) at time zone 'Asia/Manila')
$f$;

-- ===== A. the parity table: both helpers, three session time zones ===========================================================================
-- parity-json-begin
create temp table hs_cases as
select ord::int as n, c as j
  from jsonb_array_elements($json$
[
 {
  "id": "ACTIVE_OPERATIONAL",
  "status": "operational",
  "end_date": null,
  "closures": [],
  "history": [
   {
    "at": "2025-01-01T09:00:00+08:00",
    "old": null,
    "new": "operational"
   }
  ],
  "checks": [
   {
    "date": "2026-01-10",
    "served": true,
    "kind": "operational"
   },
   {
    "date": "2024-12-31",
    "served": true,
    "kind": null
   }
  ]
 },
 {
  "id": "ACTIVE_FLIPPED",
  "status": "single_post",
  "end_date": null,
  "closures": [],
  "history": [
   {
    "at": "2025-01-01T09:00:00+08:00",
    "old": null,
    "new": "operational"
   },
   {
    "at": "2026-01-10T10:00:00+08:00",
    "old": "operational",
    "new": "single_post"
   }
  ],
  "checks": [
   {
    "date": "2026-01-09",
    "served": true,
    "kind": "operational"
   },
   {
    "date": "2026-01-10",
    "served": true,
    "kind": "single_post"
   },
   {
    "date": "2026-01-11",
    "served": true,
    "kind": "single_post"
   }
  ]
 },
 {
  "id": "FLIP_PHT_2359",
  "status": "single_post",
  "end_date": null,
  "closures": [],
  "history": [
   {
    "at": "2025-01-01T09:00:00+08:00",
    "old": null,
    "new": "operational"
   },
   {
    "at": "2026-01-10T23:59:00+08:00",
    "old": "operational",
    "new": "single_post"
   }
  ],
  "checks": [
   {
    "date": "2026-01-09",
    "served": true,
    "kind": "operational"
   },
   {
    "date": "2026-01-10",
    "served": true,
    "kind": "single_post"
   }
  ]
 },
 {
  "id": "FLIP_PHT_0001",
  "status": "single_post",
  "end_date": null,
  "closures": [],
  "history": [
   {
    "at": "2025-01-01T09:00:00+08:00",
    "old": null,
    "new": "operational"
   },
   {
    "at": "2026-01-11T00:01:00+08:00",
    "old": "operational",
    "new": "single_post"
   }
  ],
  "checks": [
   {
    "date": "2026-01-10",
    "served": true,
    "kind": "operational"
   },
   {
    "date": "2026-01-11",
    "served": true,
    "kind": "single_post"
   }
  ]
 },
 {
  "id": "ACTIVE_WITH_PAST_CLOSURE",
  "status": "single_post",
  "end_date": null,
  "closures": [
   [
    "2026-01-20",
    "2026-01-21"
   ]
  ],
  "history": [
   {
    "at": "2025-01-01T09:00:00+08:00",
    "old": null,
    "new": "single_post"
   }
  ],
  "checks": [
   {
    "date": "2026-01-19",
    "served": true,
    "kind": "single_post"
   },
   {
    "date": "2026-01-20",
    "served": true,
    "kind": "single_post"
   },
   {
    "date": "2026-01-22",
    "served": true,
    "kind": "single_post"
   }
  ]
 },
 {
  "id": "S1_CORRECTED_END_DATE",
  "status": "terminated",
  "end_date": "2026-02-10",
  "closures": [],
  "history": [
   {
    "at": "2026-01-05T09:00:00+08:00",
    "old": null,
    "new": "single_post"
   },
   {
    "at": "2026-02-01T09:00:00+08:00",
    "old": "single_post",
    "new": "terminated"
   },
   {
    "at": "2026-02-12T09:00:00+08:00",
    "old": "terminated",
    "new": "terminated",
    "kind": "correction"
   }
  ],
  "checks": [
   {
    "date": "2026-01-04",
    "served": true,
    "kind": null
   },
   {
    "date": "2026-02-05",
    "served": true,
    "kind": "single_post"
   },
   {
    "date": "2026-02-10",
    "served": true,
    "kind": "single_post"
   },
   {
    "date": "2026-02-11",
    "served": false,
    "kind": null
   }
  ]
 },
 {
  "id": "S2_MISTAKE_THEN_REAL_TERMINATION",
  "status": "terminated",
  "end_date": "2026-03-09",
  "closures": [],
  "history": [
   {
    "at": "2025-01-01T09:00:00+08:00",
    "old": null,
    "new": "operational"
   },
   {
    "at": "2026-01-20T09:00:00+08:00",
    "old": "operational",
    "new": "terminated"
   },
   {
    "at": "2026-01-22T09:00:00+08:00",
    "old": "terminated",
    "new": "operational",
    "kind": "reopen"
   },
   {
    "at": "2026-03-10T09:00:00+08:00",
    "old": "operational",
    "new": "terminated"
   }
  ],
  "checks": [
   {
    "date": "2026-01-19",
    "served": true,
    "kind": "operational"
   },
   {
    "date": "2026-01-20",
    "served": true,
    "kind": "operational"
   },
   {
    "date": "2026-01-21",
    "served": true,
    "kind": "operational"
   },
   {
    "date": "2026-03-09",
    "served": true,
    "kind": "operational"
   },
   {
    "date": "2026-03-10",
    "served": false,
    "kind": null
   }
  ]
 },
 {
  "id": "S2_GENUINE_REOPEN",
  "status": "terminated",
  "end_date": "2026-03-09",
  "closures": [
   [
    "2026-01-20",
    "2026-01-21"
   ]
  ],
  "history": [
   {
    "at": "2025-01-01T09:00:00+08:00",
    "old": null,
    "new": "operational"
   },
   {
    "at": "2026-01-20T09:00:00+08:00",
    "old": "operational",
    "new": "terminated"
   },
   {
    "at": "2026-01-22T09:00:00+08:00",
    "old": "terminated",
    "new": "operational",
    "kind": "reopen"
   },
   {
    "at": "2026-03-10T09:00:00+08:00",
    "old": "operational",
    "new": "terminated"
   }
  ],
  "checks": [
   {
    "date": "2026-01-19",
    "served": true,
    "kind": "operational"
   },
   {
    "date": "2026-01-20",
    "served": false,
    "kind": null
   },
   {
    "date": "2026-01-21",
    "served": false,
    "kind": null
   },
   {
    "date": "2026-01-22",
    "served": true,
    "kind": "operational"
   },
   {
    "date": "2026-03-09",
    "served": true,
    "kind": "operational"
   },
   {
    "date": "2026-03-10",
    "served": false,
    "kind": null
   }
  ]
 },
 {
  "id": "UNDO_OF_MISTAKEN_CLOSURE",
  "status": "single_post",
  "end_date": null,
  "closures": [],
  "history": [
   {
    "at": "2025-01-01T09:00:00+08:00",
    "old": null,
    "new": "single_post"
   },
   {
    "at": "2026-04-01T09:00:00+08:00",
    "old": "single_post",
    "new": "terminated"
   },
   {
    "at": "2026-04-02T09:00:00+08:00",
    "old": "terminated",
    "new": "single_post",
    "kind": "undo"
   }
  ],
  "checks": [
   {
    "date": "2026-03-31",
    "served": true,
    "kind": "single_post"
   },
   {
    "date": "2026-04-01",
    "served": true,
    "kind": "single_post"
   },
   {
    "date": "2026-04-02",
    "served": true,
    "kind": "single_post"
   }
  ]
 },
 {
  "id": "FORMERLY_OPERATIONAL",
  "status": "terminated",
  "end_date": "2026-02-10",
  "closures": [],
  "history": [
   {
    "at": "2025-01-01T09:00:00+08:00",
    "old": null,
    "new": "operational"
   },
   {
    "at": "2026-02-11T09:00:00+08:00",
    "old": "operational",
    "new": "terminated"
   }
  ],
  "checks": [
   {
    "date": "2026-02-05",
    "served": true,
    "kind": "operational"
   },
   {
    "date": "2026-02-10",
    "served": true,
    "kind": "operational"
   },
   {
    "date": "2026-02-11",
    "served": false,
    "kind": null
   }
  ]
 },
 {
  "id": "FLIPPED_THEN_TERMINATED",
  "status": "terminated",
  "end_date": "2026-01-31",
  "closures": [],
  "history": [
   {
    "at": "2025-01-01T09:00:00+08:00",
    "old": null,
    "new": "operational"
   },
   {
    "at": "2026-01-10T10:00:00+08:00",
    "old": "operational",
    "new": "single_post"
   },
   {
    "at": "2026-02-01T09:00:00+08:00",
    "old": "single_post",
    "new": "terminated"
   }
  ],
  "checks": [
   {
    "date": "2026-01-09",
    "served": true,
    "kind": "operational"
   },
   {
    "date": "2026-01-10",
    "served": true,
    "kind": "single_post"
   },
   {
    "date": "2026-01-31",
    "served": true,
    "kind": "single_post"
   },
   {
    "date": "2026-02-01",
    "served": false,
    "kind": null
   }
  ]
 },
 {
  "id": "LEGACY_DATED_NO_HISTORY",
  "status": "terminated",
  "end_date": "2026-02-10",
  "closures": [],
  "history": [],
  "checks": [
   {
    "date": "2026-02-05",
    "served": true,
    "kind": "active"
   },
   {
    "date": "2026-02-10",
    "served": true,
    "kind": "active"
   },
   {
    "date": "2026-02-11",
    "served": false,
    "kind": null
   }
  ]
 },
 {
  "id": "LEGACY_UNDATED_NO_HISTORY",
  "status": "terminated",
  "end_date": null,
  "closures": [],
  "history": [],
  "checks": [
   {
    "date": "2025-06-01",
    "served": false,
    "kind": null
   },
   {
    "date": "2026-02-05",
    "served": false,
    "kind": null
   }
  ]
 },
 {
  "id": "LEGACY_ACTIVE_NO_HISTORY",
  "status": "single_post",
  "end_date": null,
  "closures": [],
  "history": [],
  "checks": [
   {
    "date": "2026-02-05",
    "served": true,
    "kind": "single_post"
   }
  ]
 },
 {
  "id": "LEGACY_FLIPPED_LATER_NO_INSERT_ROW",
  "status": "operational",
  "end_date": null,
  "closures": [],
  "history": [
   {
    "at": "2026-02-01T09:00:00+08:00",
    "old": "single_post",
    "new": "operational"
   }
  ],
  "checks": [
   {
    "date": "2026-01-15",
    "served": true,
    "kind": "single_post"
   },
   {
    "date": "2026-02-01",
    "served": true,
    "kind": "operational"
   }
  ]
 }
]
$json$::jsonb) with ordinality as t(c, ord);
-- parity-json-end

do $d$
declare r record; v_id uuid; h jsonb; cl jsonb;
begin
  for r in select n, j from hs_cases order by n loop
    v_id := pg_temp.sid(100 + r.n);
    if r.j->>'status' = 'terminated' and (r.j->>'end_date') is null then
      -- a legacy undated termination: only the undo path may restore one (the guard's stated intent)
      perform pg_temp.mkstore(100 + r.n, 'operational');
      perform set_config('eaglewatch.restore_undated', 'on', true);
      update public.detachments set status = 'terminated' where id = v_id;
      perform set_config('eaglewatch.restore_undated', 'off', true);
    else
      insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)
      values (v_id, 'pgTAP HS parity ' || (r.j->>'id'), 'NCR', 'Pgtap City', 'b5b5b5b5-0000-4000-8000-0000000000c1', '2025-01-01',
              r.j->>'status', (r.j->>'end_date')::date);
    end if;
    perform pg_temp.sethist(v_id, r.j->'history');
    for cl in select * from jsonb_array_elements(r.j->'closures') loop
      insert into public.detachment_closures (detachment_id, closed_from, closed_to, batch_id)
      values (v_id, (cl->>0)::date, (cl->>1)::date, gen_random_uuid());
    end loop;
  end loop;
end $d$;

create function pg_temp.parity_failures() returns table (case_id text, detail text) language sql as $f$
  select c.j->>'id',
         string_agg(format('%s: served=%s kind=%s (expected %s/%s)', chk->>'date', x.served, coalesce(x.kind, 'null'),
                           chk->>'served', coalesce(chk->>'kind', 'null')), '; ')
    from hs_cases c
   cross join lateral jsonb_array_elements(c.j->'checks') chk
    join public.detachments d on d.id = pg_temp.sid(100 + c.n)
   cross join lateral (select public.detachment_served_on(d.id, d.status, d.end_date, (chk->>'date')::date) as served,
                              public.detachment_status_on(d.id, (chk->>'date')::date) as kind) x
   where x.served is distinct from (chk->>'served')::boolean
      or x.kind is distinct from (chk->>'kind')
   group by 1
$f$;

select is((select count(*)::int from public.detachments where id in (select pg_temp.sid(100 + n) from hs_cases)), 15,
          'parity: every case store exists');
select is((select count(*)::int from hs_cases c cross join lateral jsonb_array_elements(c.j->'checks')), 45,
          'parity: the table carries the expected number of checks (the loop below cannot pass vacuously)');

select set_config('TimeZone', 'UTC', true);
select is((select f.detail from pg_temp.parity_failures() f where f.case_id = c.j->>'id'), null, 'parity (UTC session): ' || (c.j->>'id'))
  from hs_cases c order by c.n;
select set_config('TimeZone', 'Asia/Manila', true);
select is((select f.detail from pg_temp.parity_failures() f where f.case_id = c.j->>'id'), null, 'parity (Asia/Manila session): ' || (c.j->>'id'))
  from hs_cases c order by c.n;
select set_config('TimeZone', 'America/Los_Angeles', true);
select is((select f.detail from pg_temp.parity_failures() f where f.case_id = c.j->>'id'), null, 'parity (Los Angeles session): ' || (c.j->>'id'))
  from hs_cases c order by c.n;
reset time zone;

-- ===== B. grants and denials ==================================================================================================================
select ok(has_function_privilege('service_role', 'public.soundoff_work_date(uuid, text, timestamptz)', 'execute'),
          'service_role can execute soundoff_work_date (v_single_post_soundoffs needs it)');
select ok(not has_function_privilege('anon', 'public.detachment_served_on(uuid, text, date, date)', 'execute')
          and has_function_privilege('authenticated', 'public.detachment_served_on(uuid, text, date, date)', 'execute')
          and has_function_privilege('service_role', 'public.detachment_served_on(uuid, text, date, date)', 'execute'),
          'detachment_served_on: authenticated + service_role, not anon');
select ok(not has_function_privilege('anon', 'public.detachment_status_on(uuid, date)', 'execute')
          and not has_function_privilege('authenticated', 'public.detachment_status_on(uuid, date)', 'execute')
          and has_function_privilege('service_role', 'public.detachment_status_on(uuid, date)', 'execute'),
          'detachment_status_on: service_role only');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select throws_ok($$select public.detachment_status_on('5a5a5a5a-0000-4000-8000-000000000101'::uuid, '2026-01-10')$$, '42501', null,
                 'detachment_status_on: an ordinary session is denied');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok($$select public.detachment_status_on('5a5a5a5a-0000-4000-8000-000000000101'::uuid, '2026-01-10')$$, '42501', null,
                 'detachment_status_on: an INACTIVE admin session is denied');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$select public.detachment_status_on('5a5a5a5a-0000-4000-8000-000000000101'::uuid, '2026-01-10')$$, '42501', null,
                 'detachment_status_on: an active ADMIN session is denied (history is not exposed to sessions)');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a4","role":"authenticated"}', true);
select throws_ok($$select public.detachment_status_on('5a5a5a5a-0000-4000-8000-000000000101'::uuid, '2026-01-10')$$, '42501', null,
                 'detachment_status_on: an active SA session is denied');
select lives_ok($$select public.detachment_served_on('5a5a5a5a-0000-4000-8000-000000000101'::uuid, 'terminated', '2026-02-10', '2026-02-05')$$,
                'detachment_served_on: a session can evaluate it');
reset role;
set local role anon;
select throws_ok($$select public.detachment_status_on('5a5a5a5a-0000-4000-8000-000000000101'::uuid, '2026-01-10')$$, '42501', null,
                 'detachment_status_on: anon is denied');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(public.detachment_status_on('5a5a5a5a-0000-4000-8000-000000000102'::uuid, '2026-01-11'), 'single_post',
          'detachment_status_on: service_role reads history and classifies');
reset role;

-- ===== C/D/E fixtures: five DAR sites =========================================================================================================
-- 201 control (stays operational)   202 closes (end T-5)   203 closes (end T-5) with a genuine closure T-9..T-8
-- 204 manually closed "today" (end T-1)   205 legacy undated termination
do $d$
declare i int; v_id uuid;
begin
  for i in 201..205 loop
    v_id := pg_temp.mkstore(i, 'operational', true);
    insert into public.detachment_posts (id, detachment_id, post_code, post_name, is_active, created_at)
    values (gen_random_uuid(), v_id, 'P1', 'Post 1', true, '2020-01-01T00:00:00Z');
    -- a permanent increase line: prescribed_hours_for_shift('DS') = 12 for any date
    insert into public.idof_entries (detachment_id, request_type, shift, post_type, start_date, mon_ds_count, hours_per_day)
    values (v_id, 'increase', 'day', 'permanent', '2025-01-01', 1, 12);
  end loop;
  -- 202 and 201 filed their DAR on T-6
  insert into public.dar_entries (detachment_id, post_id, work_date, shift, status_code, draft_or_submitted)
  select p.detachment_id, p.id, public.detachment_today_pht() - 6, 'DS', 'present', 'submitted'
    from public.detachment_posts p where p.detachment_id in (pg_temp.sid(201), pg_temp.sid(202));
end $d$;

-- "before" snapshots: store 202 is still operational (superuser, an active SA session, an admin-tier session)
select set_config('hs.m_su_before', (select coalesce(jsonb_agg(to_jsonb(m) order by m.detachment_id), '[]')::text
  from public.dar_dashboard_metrics(public.detachment_today_pht() - 8, public.detachment_today_pht() - 5, array[pg_temp.sid(202)]) m), false);
select set_config('hs.core_before', (select coalesce(jsonb_agg(to_jsonb(c) order by c.day_state, c.deadline_at), '[]')::text
  from (select * from public.dar_days_without_core(public.detachment_today_pht() - 6, array[pg_temp.sid(202)], now())
        union all select * from public.dar_days_without_core(public.detachment_today_pht() - 5, array[pg_temp.sid(202)], now())) c), false);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a4","role":"authenticated"}', true);
select set_config('hs.m_sa_before', (select coalesce(jsonb_agg(to_jsonb(m) order by m.detachment_id), '[]')::text
  from public.dar_dashboard_metrics(public.detachment_today_pht() - 8, public.detachment_today_pht() - 5,
                                    array['5a5a5a5a-0000-4000-8000-000000000202']::uuid[]) m), false);
select set_config('hs.pm_before', (select coalesce(jsonb_agg(to_jsonb(m) order by m.detachment_id, m.shift), '[]')::text
  from (select * from public.prescribed_hours_matrix(public.detachment_today_pht() - 6)
        union all select * from public.prescribed_hours_matrix(public.detachment_today_pht() - 5)) m
 where m.detachment_id = '5a5a5a5a-0000-4000-8000-000000000202'), false);
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select set_config('hs.dw_before', (select coalesce(jsonb_agg(to_jsonb(w) order by w.cutoff_date, w.day_state), '[]')::text
  from (select * from public.dar_days_without(public.detachment_today_pht() - 6, array['5a5a5a5a-0000-4000-8000-000000000202']::uuid[])
        union all select * from public.dar_days_without(public.detachment_today_pht() - 5, array['5a5a5a5a-0000-4000-8000-000000000202']::uuid[])) w), false);
reset role;

-- now close them (the termination guard wants a last day served; with no uid in the claims the superuser may)
select set_config('request.jwt.claims', '', true);
update public.detachments set status = 'terminated', end_date = public.detachment_today_pht() - 5 where id in (pg_temp.sid(202), pg_temp.sid(203));
update public.detachments set status = 'terminated', end_date = public.detachment_today_pht() - 1 where id = pg_temp.sid(204);
insert into public.detachment_closures (detachment_id, closed_from, closed_to, batch_id)
values (pg_temp.sid(203), public.detachment_today_pht() - 9, public.detachment_today_pht() - 8, gen_random_uuid());
select set_config('eaglewatch.restore_undated', 'on', true);
update public.detachments set status = 'terminated' where id = pg_temp.sid(205);
select set_config('eaglewatch.restore_undated', 'off', true);

-- ===== C. dar_dashboard_metrics (an active SA's session) ====================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a4","role":"authenticated"}', true);
select is((select coalesce(jsonb_agg(to_jsonb(m) order by m.detachment_id), '[]')::text
             from public.dar_dashboard_metrics(public.detachment_today_pht() - 8, public.detachment_today_pht() - 5,
                                               array['5a5a5a5a-0000-4000-8000-000000000202']::uuid[]) m),
          current_setting('hs.m_sa_before'), 'metrics (SA session): a closed store''s days up to its last day are identical before and after the close');
select results_eq(
  $$select detachment_id, total_eligible_days from public.dar_dashboard_metrics(public.detachment_today_pht() - 8, public.detachment_today_pht() - 2,
      array['5a5a5a5a-0000-4000-8000-000000000201','5a5a5a5a-0000-4000-8000-000000000202','5a5a5a5a-0000-4000-8000-000000000203',
            '5a5a5a5a-0000-4000-8000-000000000204','5a5a5a5a-0000-4000-8000-000000000205']::uuid[]) order by 1$$,
  $$values ('5a5a5a5a-0000-4000-8000-000000000201'::uuid, 7), ('5a5a5a5a-0000-4000-8000-000000000202'::uuid, 4),
           ('5a5a5a5a-0000-4000-8000-000000000203'::uuid, 3), ('5a5a5a5a-0000-4000-8000-000000000204'::uuid, 7)$$,
  'metrics (SA session): active unchanged (7), closed T-5 = 4 days, closed with a T-9..T-8 closure = 3 days, closed T-1 = 7, undated termination absent');
select is((select count(*)::int from public.dar_dashboard_metrics(public.detachment_today_pht() - 4, public.detachment_today_pht() - 2,
             array['5a5a5a5a-0000-4000-8000-000000000202','5a5a5a5a-0000-4000-8000-000000000203']::uuid[])), 0,
          'metrics (SA session): no row for days after the last day served');
select is((select count(*)::int from public.dar_dashboard_metrics(public.detachment_today_pht() - 9, public.detachment_today_pht() - 8,
             array['5a5a5a5a-0000-4000-8000-000000000203']::uuid[])), 0,
          'metrics (SA session): the closure interval itself is not eligible');
reset role;
select is((select coalesce(jsonb_agg(to_jsonb(m) order by m.detachment_id), '[]')::text
             from public.dar_dashboard_metrics(public.detachment_today_pht() - 8, public.detachment_today_pht() - 5, array[pg_temp.sid(202)]) m),
          current_setting('hs.m_su_before'), 'metrics (full visibility incl. the filed DAR): identical before and after the close');
select is((select completion_pct from public.dar_dashboard_metrics(public.detachment_today_pht() - 6, public.detachment_today_pht() - 6, array[pg_temp.sid(202)])),
          100.0::numeric, 'metrics: the closed store''s filing on T-6 still counts');

-- ===== D. days without (core, admin wrapper, digest) ========================================================================================
select is((select coalesce(jsonb_agg(to_jsonb(c) order by c.day_state, c.deadline_at), '[]')::text
             from (select * from public.dar_days_without_core(public.detachment_today_pht() - 6, array[pg_temp.sid(202)], now())
                   union all select * from public.dar_days_without_core(public.detachment_today_pht() - 5, array[pg_temp.sid(202)], now())) c),
          current_setting('hs.core_before'), 'core: a closed store on T-6 and on its last day T-5 is identical to before the close');
select is((select day_state from public.dar_days_without_core(public.detachment_today_pht() - 4, array[pg_temp.sid(202)], now())), 'not_counted',
          'core: the day after the last day served is not_counted');
select is((select day_state from public.dar_days_without_core(public.detachment_today_pht() - 5, array[pg_temp.sid(202)], now())), 'missed',
          'core: the last day served itself counts (no DAR filed -> missed)');
select is((select day_state from public.dar_days_without_core(public.detachment_today_pht() - 6, array[pg_temp.sid(202)], now())), 'filed',
          'core: the closed store''s filing is seen');
select is((select day_state from public.dar_days_without_core(public.detachment_today_pht() - 8, array[pg_temp.sid(203)], now())), 'not_counted',
          'core: a day inside a genuine closure interval is not_counted');
select is((select day_state from public.dar_days_without_core(public.detachment_today_pht() - 7, array[pg_temp.sid(203)], now())), 'missed',
          'core: a served day of the store with a closure counts');
select is((select day_state from public.dar_days_without_core(public.detachment_today_pht() - 6, array[pg_temp.sid(205)], now())), 'not_counted',
          'core: an undated terminated store is never counted');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select coalesce(jsonb_agg(to_jsonb(w) order by w.cutoff_date, w.day_state), '[]')::text
             from (select * from public.dar_days_without(public.detachment_today_pht() - 6, array['5a5a5a5a-0000-4000-8000-000000000202']::uuid[])
                   union all select * from public.dar_days_without(public.detachment_today_pht() - 5, array['5a5a5a5a-0000-4000-8000-000000000202']::uuid[])) w),
          current_setting('hs.dw_before'), 'wrapper (admin-tier session): identical before and after the close for days up to the last day');
select isnt((select day_state from public.dar_days_without(public.detachment_today_pht() - 1, array['5a5a5a5a-0000-4000-8000-000000000204']::uuid[])),
            'not_counted', 'wrapper: a store manually closed today (end_date = yesterday) is counted for yesterday');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((select count(*)::int from public.dar_not_filed_digest_v2(public.detachment_today_pht() - 1)
            where detachment_id = '5a5a5a5a-0000-4000-8000-000000000204'), 0,
          'digest v2 (null cohort): the manually closed store with end_date = yesterday is absent (present-tense cohort, pinned)');
select is((select count(*)::int from public.dar_not_filed_digest_v2(public.detachment_today_pht() - 1)
            where detachment_id = '5a5a5a5a-0000-4000-8000-000000000201'), 1,
          'digest v2: the open control store is present (the filter is only the closed stores'' absence)');
select is((select count(*)::int from public.dar_not_filed_digest(public.detachment_today_pht() - 1)
            where detachment_id = '5a5a5a5a-0000-4000-8000-000000000204'), 0,
          'old digest: the manually closed store is absent too (unchanged)');
reset role;

-- ===== E. prescribed_hours_matrix (an active SA's session) ====================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a4","role":"authenticated"}', true);
select is((select coalesce(jsonb_agg(to_jsonb(m) order by m.detachment_id, m.shift), '[]')::text
             from (select * from public.prescribed_hours_matrix(public.detachment_today_pht() - 6)
                   union all select * from public.prescribed_hours_matrix(public.detachment_today_pht() - 5)) m
            where m.detachment_id = '5a5a5a5a-0000-4000-8000-000000000202'),
          current_setting('hs.pm_before'), 'matrix (SA session): a closed store''s prescribed hours on T-6 and T-5 are identical to before the close');
select results_eq(
  $$select detachment_id from public.prescribed_hours_matrix(public.detachment_today_pht() - 6)
     where detachment_id::text like '5a5a5a5a-0000-4000-8000-0000000002%' order by 1$$,
  $$values ('5a5a5a5a-0000-4000-8000-000000000201'::uuid), ('5a5a5a5a-0000-4000-8000-000000000202'::uuid),
           ('5a5a5a5a-0000-4000-8000-000000000203'::uuid), ('5a5a5a5a-0000-4000-8000-000000000204'::uuid)$$,
  'matrix (SA session) T-6: open + all three dated closed stores, never the undated termination');
select results_eq(
  $$select detachment_id from public.prescribed_hours_matrix(public.detachment_today_pht() - 8)
     where detachment_id::text like '5a5a5a5a-0000-4000-8000-0000000002%' order by 1$$,
  $$values ('5a5a5a5a-0000-4000-8000-000000000201'::uuid), ('5a5a5a5a-0000-4000-8000-000000000202'::uuid),
           ('5a5a5a5a-0000-4000-8000-000000000204'::uuid)$$,
  'matrix (SA session) T-8: the store with a closure T-9..T-8 is not in it');
select results_eq(
  $$select detachment_id from public.prescribed_hours_matrix(public.detachment_today_pht() - 4)
     where detachment_id::text like '5a5a5a5a-0000-4000-8000-0000000002%' order by 1$$,
  $$values ('5a5a5a5a-0000-4000-8000-000000000201'::uuid), ('5a5a5a5a-0000-4000-8000-000000000204'::uuid)$$,
  'matrix (SA session) T-4: stores closed on T-5 are gone, the one closed T-1 and the open one remain');
reset role;

-- ===== F. single-post reconciliation views ==================================================================================================
-- 301 single_post, active                         302 single_post, closed T-5 below (the "before/after" store)
-- 303 formerly OPERATIONAL, closed T-5            304 operational -> single_post on T-8 (10:00 PHT) -> closed T-5
-- 305 legacy dated (T-5), no history              306 legacy undated, no history
-- 307 single_post terminated T-6 with last day T-7, corrected on T-3 to T-5 (Codex scenario S1)
-- E = T-5 is the last day served of every closed store.
select set_config('request.jwt.claims', '', true);  -- no uid: the termination guard lets the server change a store's status
alter table public.guard_soundoffs disable trigger trg_upsert_dtr;  -- keep the DTR fixture exactly what this test inserts (rolled back)
do $d$
declare
  i int;
  t date := public.detachment_today_pht();
  e date := public.detachment_today_pht() - 5;
begin
  perform pg_temp.mkstore(301, 'single_post');
  perform pg_temp.mkstore(302, 'single_post');
  for i in 303..306 loop perform pg_temp.mkstore(i, 'operational'); end loop;
  perform pg_temp.mkstore(307, 'single_post');
  for i in 301..307 loop perform pg_temp.mkguard(i, pg_temp.sid(i)); end loop;
  -- DTR rows (work_date is already the business day)
  perform pg_temp.mkdtr(pg_temp.sid(s.n), pg_temp.guid(s.n), t + s.d)
    from (values (301, -6), (301, -4), (302, -6), (302, -4), (303, -6), (304, -10), (304, -6), (304, -4), (305, -6), (306, -6),
                 (307, -6), (307, -5), (307, -4)) s(n, d);
  -- sound-offs, one guard per scenario
  for i in 401..406 loop perform pg_temp.mkguard(i, pg_temp.sid(302)); end loop;
  perform pg_temp.mkguard(407, pg_temp.sid(304)); perform pg_temp.mkguard(408, pg_temp.sid(304));
  perform pg_temp.mkguard(409, pg_temp.sid(301)); perform pg_temp.mkguard(410, pg_temp.sid(303));
  perform pg_temp.mkguard(411, pg_temp.sid(307)); perform pg_temp.mkguard(412, pg_temp.sid(307));
  perform pg_temp.mkguard(413, pg_temp.sid(305)); perform pg_temp.mkguard(414, pg_temp.sid(306));
  perform pg_temp.mkguard(415, pg_temp.sid(302));
  -- 302 (closes on E): PHT-midnight edges, 07:00 / 08:00, a night shift that ends the next morning, and a start the day after the last day
  perform pg_temp.mkso(pg_temp.sid(302), pg_temp.guid(401), 'start', e - 1, '00:01');
  perform pg_temp.mkso(pg_temp.sid(302), pg_temp.guid(402), 'start', e - 1, '23:59');
  perform pg_temp.mkso(pg_temp.sid(302), pg_temp.guid(403), 'start', e,     '07:00');
  perform pg_temp.mkso(pg_temp.sid(302), pg_temp.guid(404), 'start', e,     '08:00');
  perform pg_temp.mkso(pg_temp.sid(302), pg_temp.guid(405), 'start', e,     '19:30');
  perform pg_temp.mkso(pg_temp.sid(302), pg_temp.guid(405), 'end',   e + 1, '06:05');  -- belongs to its Start's day, E
  perform pg_temp.mkso(pg_temp.sid(302), pg_temp.guid(406), 'start', e + 1, '19:30');  -- after the last day served
  perform pg_temp.mkso(pg_temp.sid(302), pg_temp.guid(415), 'start', e,     '10:00');
  perform pg_temp.mkso(pg_temp.sid(302), pg_temp.guid(415), 'end',   e + 3, '18:00');  -- a LATE End (filed 3 days after the last day) still belongs to E
  perform pg_temp.mkso(pg_temp.sid(304), pg_temp.guid(407), 'start', t - 8, '07:30');  -- flip day (flip at 10:00 PHT): the later status wins
  perform pg_temp.mkso(pg_temp.sid(304), pg_temp.guid(408), 'start', t - 9, '22:00');  -- the day before the flip: still operational
  perform pg_temp.mkso(pg_temp.sid(301), pg_temp.guid(409), 'start', t - 2, '10:00');  -- active single-post store
  perform pg_temp.mkso(pg_temp.sid(303), pg_temp.guid(410), 'start', e - 1, '10:00');  -- formerly operational
  perform pg_temp.mkso(pg_temp.sid(307), pg_temp.guid(411), 'start', e,     '10:00');  -- inside the corrected last day
  perform pg_temp.mkso(pg_temp.sid(307), pg_temp.guid(412), 'start', e + 1, '10:00');  -- after it
  perform pg_temp.mkso(pg_temp.sid(305), pg_temp.guid(413), 'start', e - 1, '10:00');  -- legacy dated, no history
  perform pg_temp.mkso(pg_temp.sid(306), pg_temp.guid(414), 'start', e - 1, '10:00');  -- legacy undated
  -- histories and closes
  perform pg_temp.sethist(pg_temp.sid(301), '[{"at":"2025-01-01T09:00:00+08:00","old":null,"new":"single_post"}]');
  perform pg_temp.sethist(pg_temp.sid(302), '[{"at":"2025-01-01T09:00:00+08:00","old":null,"new":"single_post"}]');
end $d$;

-- before/after for 302: while it is still an active single-post store, capture its rows up to its coming last day
select set_config('hs.f_dtr_before', (select coalesce(jsonb_agg(to_jsonb(v) order by v.work_date, v.id), '[]')::text
  from (select id, guard_id, detachment_id, work_date from public.v_single_post_dtr
         where detachment_id = pg_temp.sid(302) and work_date <= public.detachment_today_pht() - 5) v), false);
select set_config('hs.f_so_before', (select coalesce(jsonb_agg(to_jsonb(v) order by v.work_date, v.id), '[]')::text
  from (select id, guard_id, type, submitted_at, work_date from public.v_single_post_soundoffs
         where detachment_id = pg_temp.sid(302) and work_date <= public.detachment_today_pht() - 5) v), false);

do $d$
declare t date := public.detachment_today_pht(); e date := public.detachment_today_pht() - 5;
begin
  update public.detachments set status = 'terminated', end_date = e where id in (pg_temp.sid(302), pg_temp.sid(303), pg_temp.sid(304), pg_temp.sid(305), pg_temp.sid(307));
  perform set_config('eaglewatch.restore_undated', 'on', true);
  update public.detachments set status = 'terminated' where id = pg_temp.sid(306);
  perform set_config('eaglewatch.restore_undated', 'off', true);
  perform pg_temp.sethist(pg_temp.sid(302), jsonb_build_array(
    jsonb_build_object('at', '2025-01-01T09:00:00+08:00', 'old', null, 'new', 'single_post'),
    jsonb_build_object('at', ((t - 4)::timestamp + time '09:00') at time zone 'Asia/Manila', 'old', 'single_post', 'new', 'terminated')));
  perform pg_temp.sethist(pg_temp.sid(303), jsonb_build_array(
    jsonb_build_object('at', '2025-01-01T09:00:00+08:00', 'old', null, 'new', 'operational'),
    jsonb_build_object('at', ((t - 4)::timestamp + time '09:00') at time zone 'Asia/Manila', 'old', 'operational', 'new', 'terminated')));
  perform pg_temp.sethist(pg_temp.sid(304), jsonb_build_array(
    jsonb_build_object('at', '2025-01-01T09:00:00+08:00', 'old', null, 'new', 'operational'),
    jsonb_build_object('at', ((t - 8)::timestamp + time '10:00') at time zone 'Asia/Manila', 'old', 'operational', 'new', 'single_post'),
    jsonb_build_object('at', ((t - 4)::timestamp + time '09:00') at time zone 'Asia/Manila', 'old', 'single_post', 'new', 'terminated')));
  perform pg_temp.sethist(pg_temp.sid(305), '[]');
  perform pg_temp.sethist(pg_temp.sid(306), '[]');
  -- 307: closed on T-6 with last day T-7, corrected on T-3 to T-5 (history rows record both; the live end_date is the corrected one)
  perform pg_temp.sethist(pg_temp.sid(307), jsonb_build_array(
    jsonb_build_object('at', '2025-01-01T09:00:00+08:00', 'old', null, 'new', 'single_post'),
    jsonb_build_object('at', ((t - 6)::timestamp + time '09:00') at time zone 'Asia/Manila', 'old', 'single_post', 'new', 'terminated'),
    jsonb_build_object('at', ((t - 3)::timestamp + time '09:00') at time zone 'Asia/Manila', 'old', 'terminated', 'new', 'terminated', 'kind', 'correction')));
end $d$;

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((select coalesce(jsonb_agg(to_jsonb(v) order by v.work_date, v.id), '[]')::text
  from (select id, guard_id, detachment_id, work_date from public.v_single_post_dtr
         where detachment_id = '5a5a5a5a-0000-4000-8000-000000000302' and work_date <= public.detachment_today_pht() - 5) v),
  current_setting('hs.f_dtr_before'), 'v_single_post_dtr: rows up to the last day are identical before and after the store closes');
select is((select coalesce(jsonb_agg(to_jsonb(v) order by v.work_date, v.id), '[]')::text
  from (select id, guard_id, type, submitted_at, work_date from public.v_single_post_soundoffs
         where detachment_id = '5a5a5a5a-0000-4000-8000-000000000302' and work_date <= public.detachment_today_pht() - 5) v),
  current_setting('hs.f_so_before'), 'v_single_post_soundoffs: rows up to the last day are identical before and after the store closes');
select ok(exists (select 1 from public.v_single_post_soundoffs
                where guard_id = '5a5a5a5a-0000-4000-8000-000000004415' and type = 'end' and work_date = public.detachment_today_pht() - 5),
          'v_single_post_soundoffs: an End filed 2+ days after the last day is kept, on its Start''s day (no submitted_at cut-off)');
reset role;

-- The full expectation, under two session time zones: identical rows both times.
--   DTR  : 301 T-6, T-4 (active) · 302 T-6 · 304 T-6 (from the flip day on) · 307 T-6, T-5 (corrected last day) · 303/305/306 nothing
--   sound-offs (business day = soundoff_work_date): 301 start T-2 · 302 start E-1 x2 (00:01 and 23:59 PHT), end x2 on E (one filed at E+3) and start x4 on E
--     (07:00, 08:00, 19:30 NS; its End at E+1 06:05 belongs to E) · 304 start T-8 (07:30 on the flip day) · 307 start E
--     absent: 302 start E+1, 304 start T-9 (still operational), 303, 305, 306, 307 start E+1
select set_config('TimeZone', 'UTC', true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq(
  $$select detachment_id, work_date from public.v_single_post_dtr where detachment_id::text like '5a5a5a5a-0000-4000-8000-0000000003%' order by 1, 2$$,
  $$values ('5a5a5a5a-0000-4000-8000-000000000301'::uuid, public.detachment_today_pht() - 6), ('5a5a5a5a-0000-4000-8000-000000000301'::uuid, public.detachment_today_pht() - 4),
           ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 6),
           ('5a5a5a5a-0000-4000-8000-000000000304'::uuid, public.detachment_today_pht() - 6),
           ('5a5a5a5a-0000-4000-8000-000000000307'::uuid, public.detachment_today_pht() - 6), ('5a5a5a5a-0000-4000-8000-000000000307'::uuid, public.detachment_today_pht() - 5)$$,
  'v_single_post_dtr (UTC session): single-post days only; a formerly operational / legacy / undated / post-last-day row is absent');
select results_eq(
  $$select detachment_id, work_date, type from public.v_single_post_soundoffs where detachment_id::text like '5a5a5a5a-0000-4000-8000-0000000003%' order by 1, 2, 3$$,
  $$values ('5a5a5a5a-0000-4000-8000-000000000301'::uuid, public.detachment_today_pht() - 2, 'start'),
           ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 6, 'start'), ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 6, 'start'),
           ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 5, 'end'), ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 5, 'end'),
           ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 5, 'start'), ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 5, 'start'),
           ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 5, 'start'), ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 5, 'start'),
           ('5a5a5a5a-0000-4000-8000-000000000304'::uuid, public.detachment_today_pht() - 8, 'start'),
           ('5a5a5a5a-0000-4000-8000-000000000307'::uuid, public.detachment_today_pht() - 5, 'start')$$,
  'v_single_post_soundoffs (UTC session): PHT business days, last day inclusive, NS End on its Start''s day, flip day later status wins');
reset role;
select set_config('TimeZone', 'Asia/Manila', true);
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq(
  $$select detachment_id, work_date from public.v_single_post_dtr where detachment_id::text like '5a5a5a5a-0000-4000-8000-0000000003%' order by 1, 2$$,
  $$values ('5a5a5a5a-0000-4000-8000-000000000301'::uuid, public.detachment_today_pht() - 6), ('5a5a5a5a-0000-4000-8000-000000000301'::uuid, public.detachment_today_pht() - 4),
           ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 6),
           ('5a5a5a5a-0000-4000-8000-000000000304'::uuid, public.detachment_today_pht() - 6),
           ('5a5a5a5a-0000-4000-8000-000000000307'::uuid, public.detachment_today_pht() - 6), ('5a5a5a5a-0000-4000-8000-000000000307'::uuid, public.detachment_today_pht() - 5)$$,
  'v_single_post_dtr (Asia/Manila session): the same rows');
select results_eq(
  $$select detachment_id, work_date, type from public.v_single_post_soundoffs where detachment_id::text like '5a5a5a5a-0000-4000-8000-0000000003%' order by 1, 2, 3$$,
  $$values ('5a5a5a5a-0000-4000-8000-000000000301'::uuid, public.detachment_today_pht() - 2, 'start'),
           ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 6, 'start'), ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 6, 'start'),
           ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 5, 'end'), ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 5, 'end'),
           ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 5, 'start'), ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 5, 'start'),
           ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 5, 'start'), ('5a5a5a5a-0000-4000-8000-000000000302'::uuid, public.detachment_today_pht() - 5, 'start'),
           ('5a5a5a5a-0000-4000-8000-000000000304'::uuid, public.detachment_today_pht() - 8, 'start'),
           ('5a5a5a5a-0000-4000-8000-000000000307'::uuid, public.detachment_today_pht() - 5, 'start')$$,
  'v_single_post_soundoffs (Asia/Manila session): the same rows');
reset role;
reset time zone;

-- non-service roles are denied on both views
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b5b5b5b5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$select 1 from public.v_single_post_dtr limit 1$$, '42501', null, 'v_single_post_dtr: an authenticated (admin) session is denied');
select throws_ok($$select 1 from public.v_single_post_soundoffs limit 1$$, '42501', null, 'v_single_post_soundoffs: an authenticated (admin) session is denied');
reset role;
set local role anon;
select throws_ok($$select 1 from public.v_single_post_dtr limit 1$$, '42501', null, 'v_single_post_dtr: anon is denied');
select throws_ok($$select 1 from public.v_single_post_soundoffs limit 1$$, '42501', null, 'v_single_post_soundoffs: anon is denied');
reset role;

-- A sound-off in the Trash is not evidence (20270423100000). Added after the exact expectations above, which it must not disturb: at
-- single-post store 301, guard 409 has a live Start on T-2 and guard 416 has one the same day that is then moved to the Trash.
select set_config('request.jwt.claims', '', true);
do $d$
begin
  perform pg_temp.mkguard(416, pg_temp.sid(301));
  perform pg_temp.mkso(pg_temp.sid(301), pg_temp.guid(416), 'start', public.detachment_today_pht() - 2, '11:00');
  update public.guard_soundoffs set deleted_at = now() where guard_id = pg_temp.guid(416);
end $d$;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq(
  $$select guard_id from public.v_single_post_soundoffs where detachment_id = '5a5a5a5a-0000-4000-8000-000000000301' order by 1$$,
  $$values ('5a5a5a5a-0000-4000-8000-000000004409'::uuid)$$,
  'v_single_post_soundoffs: a sound-off in the Trash is absent while its live neighbour is present');
reset role;

-- ===== G. present-tense routines, pinned (unchanged by decision) ============================================================================
-- compute_dar_roster_snapshot: the nightly snapshot; p_date is only the snapshot key and the cohort is live, so a store closed last night
-- is absent from tonight's snapshot while an open one is present.
select public.compute_dar_roster_snapshot(public.detachment_today_pht());
select ok(exists (select 1 from public.detachment_roster_snapshots where detachment_id = pg_temp.sid(201) and snapshot_date = public.detachment_today_pht()),
          'roster snapshot: an open DAR store is in tonight''s snapshot');
select ok(not exists (select 1 from public.detachment_roster_snapshots where detachment_id in (pg_temp.sid(202), pg_temp.sid(204)) and snapshot_date = public.detachment_today_pht()),
          'roster snapshot: a closed store (even one with end_date = yesterday) is absent from tonight''s snapshot');

-- snapshot_kpis_for_date: live-column KPIs over the active cohort. With only 201 (open, filed today) and 202 (closed, enrolled) DAR-enabled,
-- the DAR compliance KPI is 100 when the closed store is outside the cohort (it would be 50 if it were counted).
update public.detachments set is_dar_enabled = false where is_dar_enabled and id not in (pg_temp.sid(201), pg_temp.sid(202));
insert into public.dar_entries (detachment_id, post_id, work_date, shift, status_code, draft_or_submitted)
select p.detachment_id, p.id, public.detachment_today_pht(), 'DS', 'present', 'submitted' from public.detachment_posts p where p.detachment_id = pg_temp.sid(201);
select public.snapshot_kpis_for_date(public.detachment_today_pht());
select is((select value from public.kpi_daily_snapshots where kpi_key = 'dar_compliance_pct' and day = public.detachment_today_pht()), 100::numeric,
          'KPI snapshot: a closed store is outside the DAR cohort (present-tense by decision)');

select * from finish();
rollback;
