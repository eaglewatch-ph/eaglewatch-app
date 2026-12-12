-- Proof for the closed-store refusal on DMC free-text placeholders (PR 3b-1, task B11; migration 20261128100100_closed_store_request_awol_dmc.sql;
-- plan docs/superpowers/plans/2026-11-11-revert-closed-store-guard.md, Rev 4 resolution P2-4). Run by `supabase test db` on the replayed schema.
--
-- Under test
--   * public.dmc_store_served_in_period(det, period_start, period_end) -> boolean: the SQL twin of lib/detachments/served-on.ts
--     isServedInPeriod. STABLE SECURITY INVOKER, search_path pinned, EXECUTE service_role only.
--   * public.dmc_claim_free_text_placeholder(...): refuses a period the store did not serve with P0001 and the SAME constant text as the
--     TypeScript CLOSED_BEFORE_PERIOD (lib/dmc-add-guard.ts); a refusal writes nothing; an allowed claim, a reuse and an idempotent
--     retry behave exactly as before.
--
-- The truth table is ONE JSON table (lib/detachments/__fixtures__/served-in-period-cases.json), embedded below between the
-- `served-in-period-json` markers, and asserted by lib/detachments/__tests__/served-in-period-parity.test.ts against the TypeScript twin
-- (that test also checks this embedded text equals the JSON file). Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(62);

insert into auth.users (id, email, aud, role) values
  ('b6b6b6b6-0000-4000-8000-0000000000a1', 'pgtap-dmc-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'b6b6b6b6-0000-4000-8000-0000000000a1';
insert into public.clients (id, name) values ('b6b6b6b6-0000-4000-8000-0000000000c1', 'pgTAP DMC Client');

create function pg_temp.sid(n int) returns uuid language sql as $f$ select ('b6b6b6b6-0000-4000-8000-00000000' || lpad(n::text, 4, '0'))::uuid $f$;

-- ===== A. the shared truth table: one store per case, every check asserted through the SQL predicate ================================
-- served-in-period-json-begin
create temp table sp_cases as
select ord::int as n, c as j
  from jsonb_array_elements($json$
[
 {
  "id": "ACTIVE_OPERATIONAL",
  "status": "operational",
  "end_date": null,
  "closures": [],
  "checks": [
   {
    "start": "2020-01-01",
    "end": "2020-01-15",
    "allowed": true
   },
   {
    "start": "2030-01-01",
    "end": "2030-01-15",
    "allowed": true
   }
  ]
 },
 {
  "id": "ACTIVE_SINGLE_POST",
  "status": "single_post",
  "end_date": null,
  "closures": [],
  "checks": [
   {
    "start": "2026-10-01",
    "end": "2026-10-15",
    "allowed": true
   }
  ]
 },
 {
  "id": "TERMINATED_STRADDLES_END_DATE",
  "status": "terminated",
  "end_date": "2026-10-14",
  "closures": [],
  "checks": [
   {
    "start": "2026-10-01",
    "end": "2026-10-15",
    "allowed": true
   },
   {
    "start": "2026-10-10",
    "end": "2026-10-31",
    "allowed": true
   }
  ]
 },
 {
  "id": "TERMINATED_PERIOD_STARTS_AFTER_END_DATE",
  "status": "terminated",
  "end_date": "2026-10-14",
  "closures": [],
  "checks": [
   {
    "start": "2026-10-15",
    "end": "2026-10-31",
    "allowed": false
   },
   {
    "start": "2026-11-01",
    "end": "2026-11-15",
    "allowed": false
   }
  ]
 },
 {
  "id": "END_DATE_EQUALS_PERIOD_START",
  "status": "terminated",
  "end_date": "2026-10-14",
  "closures": [],
  "checks": [
   {
    "start": "2026-10-14",
    "end": "2026-10-28",
    "allowed": true
   }
  ]
 },
 {
  "id": "END_DATE_EQUALS_PERIOD_END",
  "status": "terminated",
  "end_date": "2026-10-14",
  "closures": [],
  "checks": [
   {
    "start": "2026-10-01",
    "end": "2026-10-14",
    "allowed": true
   }
  ]
 },
 {
  "id": "PERIOD_WHOLLY_BEFORE_END_DATE",
  "status": "terminated",
  "end_date": "2026-10-14",
  "closures": [],
  "checks": [
   {
    "start": "2026-09-01",
    "end": "2026-09-15",
    "allowed": true
   }
  ]
 },
 {
  "id": "SINGLE_DAY_PERIODS",
  "status": "terminated",
  "end_date": "2026-10-14",
  "closures": [],
  "checks": [
   {
    "start": "2026-10-14",
    "end": "2026-10-14",
    "allowed": true
   },
   {
    "start": "2026-10-15",
    "end": "2026-10-15",
    "allowed": false
   }
  ]
 },
 {
  "id": "UNDATED_TERMINATED",
  "status": "terminated",
  "end_date": null,
  "closures": [],
  "checks": [
   {
    "start": "2026-10-01",
    "end": "2026-10-15",
    "allowed": false
   },
   {
    "start": "2020-01-01",
    "end": "2020-01-15",
    "allowed": false
   }
  ]
 },
 {
  "id": "PERIOD_WHOLLY_INSIDE_A_CLOSURE",
  "status": "terminated",
  "end_date": "2026-10-31",
  "closures": [
   [
    "2026-10-01",
    "2026-10-10"
   ]
  ],
  "checks": [
   {
    "start": "2026-10-02",
    "end": "2026-10-09",
    "allowed": false
   },
   {
    "start": "2026-10-01",
    "end": "2026-10-10",
    "allowed": false
   }
  ]
 },
 {
  "id": "CLOSURE_COVERS_ONLY_PART_OF_THE_PERIOD",
  "status": "terminated",
  "end_date": "2026-10-31",
  "closures": [
   [
    "2026-10-01",
    "2026-10-10"
   ]
  ],
  "checks": [
   {
    "start": "2026-10-02",
    "end": "2026-10-11",
    "allowed": true
   },
   {
    "start": "2026-09-25",
    "end": "2026-10-05",
    "allowed": true
   }
  ]
 },
 {
  "id": "CLOSED_FOR_OVER_A_MONTH_THEN_SERVED",
  "status": "terminated",
  "end_date": "2026-10-20",
  "closures": [
   [
    "2026-09-01",
    "2026-10-01"
   ]
  ],
  "checks": [
   {
    "start": "2026-09-01",
    "end": "2026-10-31",
    "allowed": true
   },
   {
    "start": "2026-08-01",
    "end": "2026-10-31",
    "allowed": true
   }
  ]
 },
 {
  "id": "ADJACENT_CLOSURES_COVER_THE_WINDOW",
  "status": "terminated",
  "end_date": "2026-10-31",
  "closures": [
   [
    "2026-08-01",
    "2026-09-10"
   ],
   [
    "2026-09-11",
    "2026-10-31"
   ]
  ],
  "checks": [
   {
    "start": "2026-08-01",
    "end": "2026-10-31",
    "allowed": false
   }
  ]
 },
 {
  "id": "CLOSURES_WITH_A_ONE_DAY_GAP",
  "status": "terminated",
  "end_date": "2026-10-31",
  "closures": [
   [
    "2026-08-01",
    "2026-09-10"
   ],
   [
    "2026-09-12",
    "2026-10-31"
   ]
  ],
  "checks": [
   {
    "start": "2026-08-01",
    "end": "2026-10-31",
    "allowed": true
   }
  ]
 },
 {
  "id": "OVERLAPPING_CLOSURES",
  "status": "terminated",
  "end_date": "2026-10-31",
  "closures": [
   [
    "2026-10-01",
    "2026-10-06"
   ],
   [
    "2026-10-04",
    "2026-10-10"
   ]
  ],
  "checks": [
   {
    "start": "2026-10-02",
    "end": "2026-10-09",
    "allowed": false
   },
   {
    "start": "2026-10-02",
    "end": "2026-10-11",
    "allowed": true
   }
  ]
 },
 {
  "id": "CLOSURE_RUNS_PAST_END_DATE",
  "status": "terminated",
  "end_date": "2026-10-14",
  "closures": [
   [
    "2026-10-05",
    "2026-10-30"
   ]
  ],
  "checks": [
   {
    "start": "2026-10-05",
    "end": "2026-10-20",
    "allowed": false
   },
   {
    "start": "2026-10-04",
    "end": "2026-10-20",
    "allowed": true
   }
  ]
 },
 {
  "id": "CLOSURES_LISTED_OUT_OF_ORDER",
  "status": "terminated",
  "end_date": "2026-10-31",
  "closures": [
   [
    "2026-10-08",
    "2026-10-10"
   ],
   [
    "2026-10-01",
    "2026-10-07"
   ]
  ],
  "checks": [
   {
    "start": "2026-10-01",
    "end": "2026-10-10",
    "allowed": false
   },
   {
    "start": "2026-10-01",
    "end": "2026-10-11",
    "allowed": true
   }
  ]
 }
]
$json$::jsonb) with ordinality as t(c, ord);
-- served-in-period-json-end

do $d$
declare r record; v_id uuid; cl jsonb;
begin
  for r in select n, j from sp_cases order by n loop
    v_id := pg_temp.sid(100 + r.n);
    if r.j->>'status' = 'terminated' and (r.j->>'end_date') is null then
      -- a legacy undated termination: only the undo path may restore one (the termination trigger's own escape hatch)
      insert into public.detachments (id, name, area, city, client_id, start_date)
      values (v_id, 'pgTAP DMC parity ' || (r.j->>'id'), 'NCR', 'Pgtap City', 'b6b6b6b6-0000-4000-8000-0000000000c1', '2025-01-01');
      perform set_config('eaglewatch.restore_undated', 'on', true);
      update public.detachments set status = 'terminated' where id = v_id;
      perform set_config('eaglewatch.restore_undated', 'off', true);
    else
      insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)
      values (v_id, 'pgTAP DMC parity ' || (r.j->>'id'), 'NCR', 'Pgtap City', 'b6b6b6b6-0000-4000-8000-0000000000c1', '2025-01-01',
              r.j->>'status', (r.j->>'end_date')::date);
    end if;
    for cl in select * from jsonb_array_elements(r.j->'closures') loop
      insert into public.detachment_closures (detachment_id, closed_from, closed_to, batch_id)
      values (v_id, (cl->>0)::date, (cl->>1)::date, gen_random_uuid());
    end loop;
  end loop;
end $d$;

create function pg_temp.parity_failures() returns table (case_id text, detail text) language sql as $f$
  select c.j->>'id',
         string_agg(format('%s..%s: allowed=%s (expected %s)', chk->>'start', chk->>'end', x.allowed, chk->>'allowed'), '; ')
    from sp_cases c
   cross join lateral jsonb_array_elements(c.j->'checks') chk
   cross join lateral (select public.dmc_store_served_in_period(pg_temp.sid(100 + c.n), (chk->>'start')::date, (chk->>'end')::date) as allowed) x
   where x.allowed is distinct from (chk->>'allowed')::boolean
   group by 1
$f$;

select is((select count(*)::int from sp_cases), 17, 'parity: the table carries the expected number of cases');
select is((select count(*)::int from sp_cases c cross join lateral jsonb_array_elements(c.j->'checks')), 28,
          'parity: the table carries the expected number of checks (the loop below cannot pass vacuously)');
select set_config('TimeZone', 'UTC', true);
select is((select f.detail from pg_temp.parity_failures() f where f.case_id = c.j->>'id'), null, 'parity (UTC session): ' || (c.j->>'id'))
  from sp_cases c order by c.n;
select set_config('TimeZone', 'Asia/Manila', true);
select is((select f.detail from pg_temp.parity_failures() f where f.case_id = c.j->>'id'), null, 'parity (Asia/Manila session): ' || (c.j->>'id'))
  from sp_cases c order by c.n;
reset time zone;
select is(public.dmc_store_served_in_period(null, '2026-10-01', '2026-10-15'), false, 'predicate: a NULL / unknown store is never served');
select is(public.dmc_store_served_in_period(pg_temp.sid(9999), '2026-10-01', '2026-10-15'), false, 'predicate: an unknown store id is never served');

-- ===== B. shape and grants ===========================================================================================================
select is((select p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.dmc_store_served_in_period(uuid, date, date)')), false,
          'predicate: SECURITY INVOKER (adds no privilege)');
select is((select p.provolatile from pg_proc p where p.oid = to_regprocedure('public.dmc_store_served_in_period(uuid, date, date)')), 's',
          'predicate: STABLE');
select ok((select 'search_path=public, pg_temp' = any (p.proconfig) from pg_proc p where p.oid = to_regprocedure('public.dmc_store_served_in_period(uuid, date, date)')),
          'predicate: search_path pinned (h33)');
select ok(not has_function_privilege('anon', 'public.dmc_store_served_in_period(uuid, date, date)', 'execute')
          and not has_function_privilege('authenticated', 'public.dmc_store_served_in_period(uuid, date, date)', 'execute')
          and has_function_privilege('service_role', 'public.dmc_store_served_in_period(uuid, date, date)', 'execute'),
          'predicate: service_role only (h28)');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = to_regprocedure('public.dmc_store_served_in_period(uuid, date, date)') and a.grantee = 0), 0,
          'predicate: PUBLIC has no EXECUTE');
select is((select p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.dmc_claim_free_text_placeholder(uuid, text, date, date, uuid, text[])')), false,
          'claim: still SECURITY INVOKER');
select ok((select 'search_path=public, pg_temp' = any (p.proconfig) from pg_proc p where p.oid = to_regprocedure('public.dmc_claim_free_text_placeholder(uuid, text, date, date, uuid, text[])')),
          'claim: search_path still pinned (h33)');
select ok(not has_function_privilege('anon', 'public.dmc_claim_free_text_placeholder(uuid, text, date, date, uuid, text[])', 'execute')
          and not has_function_privilege('authenticated', 'public.dmc_claim_free_text_placeholder(uuid, text, date, date, uuid, text[])', 'execute')
          and has_function_privilege('service_role', 'public.dmc_claim_free_text_placeholder(uuid, text, date, date, uuid, text[])', 'execute'),
          'claim: still service_role only (h28)');
select is((select count(*)::int from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
            where p.oid = to_regprocedure('public.dmc_claim_free_text_placeholder(uuid, text, date, date, uuid, text[])') and a.grantee = 0), 0,
          'claim: PUBLIC has no EXECUTE');

-- ===== C. the claim RPC, as service_role (the only caller) ===========================================================================
-- Stores: OPEN (any period), CLOSED (last day 2026-10-14, one closure 2026-10-01..2026-10-10), UNDATED (legacy terminated, no end date)
insert into public.detachments (id, name, area, city, client_id, start_date) values
  (pg_temp.sid(1), 'pgTAP DMC open', 'NCR', 'Pgtap City', 'b6b6b6b6-0000-4000-8000-0000000000c1', '2025-01-01'),
  (pg_temp.sid(3), 'pgTAP DMC undated', 'NCR', 'Pgtap City', 'b6b6b6b6-0000-4000-8000-0000000000c1', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date) values
  (pg_temp.sid(2), 'pgTAP DMC closed', 'NCR', 'Pgtap City', 'b6b6b6b6-0000-4000-8000-0000000000c1', '2025-01-01', 'terminated', '2026-10-14');
insert into public.detachment_closures (detachment_id, closed_from, closed_to, batch_id) values (pg_temp.sid(2), '2026-10-01', '2026-10-10', gen_random_uuid());
select set_config('eaglewatch.restore_undated', 'on', true);
update public.detachments set status = 'terminated' where id = pg_temp.sid(3);
select set_config('eaglewatch.restore_undated', 'off', true);

-- the RPC, wrapped so a raise shows as a value ({"sqlstate","msg"}) and rolls back its own writes
create function pg_temp.claim(p_det uuid, p_name text, p_from date, p_to date) returns jsonb language plpgsql as $f$
declare v record;
begin
  select * into v from public.dmc_claim_free_text_placeholder(p_det, p_name, p_from, p_to, 'b6b6b6b6-0000-4000-8000-0000000000a1', array[]::text[]);
  return jsonb_build_object('guard_id', v.guard_id, 'outcome', v.outcome);
exception when others then
  return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm);
end $f$;
create function pg_temp.rows_for(p_det uuid) returns text language sql as $f$   -- 'placeholders|roster rows' at the store
  select (select count(*) from public.employees e where e.detachment_id = p_det and e.is_placeholder)::text || '|'
      || (select count(*) from public.dmc_added_guards g where g.detachment_id = p_det)::text
$f$;
create temp table t_c(k text primary key, reply jsonb);
grant all on t_c to service_role;
grant execute on function pg_temp.claim(uuid, text, date, date) to service_role;
grant execute on function pg_temp.rows_for(uuid) to service_role;

set local role service_role;
insert into t_c values
  ('open1',    pg_temp.claim(pg_temp.sid(1), 'Juan Dela Cruz', '2026-10-01', '2026-10-15')),
  ('open1b',   pg_temp.claim(pg_temp.sid(1), 'Juan Dela Cruz', '2026-10-01', '2026-10-15')),    -- idempotent retry, same roster
  ('open2',    pg_temp.claim(pg_temp.sid(1), 'Juan Dela Cruz', '2026-10-16', '2026-10-31')),    -- same name, next period: the holder is reused
  ('closed_ok',pg_temp.claim(pg_temp.sid(2), 'Maria Santos', '2026-10-01', '2026-10-15')),      -- the store served 10-11..10-14 of this period
  ('closed_ok2',pg_temp.claim(pg_temp.sid(2), 'Maria Santos', '2026-10-01', '2026-10-15'));     -- retry: already on the DMC
select is(t.reply->>'outcome', 'inserted', 'open store: a new placeholder is inserted') from t_c t where t.k = 'open1';
select is(t.reply->>'outcome', 'already_on_dmc', 'open store: the retry is idempotent (already on the DMC)') from t_c t where t.k = 'open1b';
select is((select o.reply->>'guard_id' from t_c o where o.k = 'open1b'), (select o.reply->>'guard_id' from t_c o where o.k = 'open1'), 'open store: the retry names the same guard');
select is(t.reply->>'outcome', 'reused', 'open store: the same name in the next period reuses the holder') from t_c t where t.k = 'open2';
select is(t.reply->>'outcome', 'inserted', 'closed store, period it served (straddles the last day): inserted as before') from t_c t where t.k = 'closed_ok';
select is(t.reply->>'outcome', 'already_on_dmc', 'closed store, served period: the retry is idempotent') from t_c t where t.k = 'closed_ok2';

select is(pg_temp.rows_for(pg_temp.sid(2)), '1|1', 'closed store: before any refusal, one placeholder and one roster row');
select is(pg_temp.claim(pg_temp.sid(2), 'Pedro Reyes', '2026-10-15', '2026-10-31'),
          jsonb_build_object('sqlstate', 'P0001', 'msg', 'This store closed before this period.'),
          'closed store, period starting after the last day: refused with P0001 and the constant TypeScript text');
select is(pg_temp.rows_for(pg_temp.sid(2)), '1|1', 'a refusal writes nothing (no placeholder, no roster row)');
select is(pg_temp.claim(pg_temp.sid(2), 'Pedro Reyes', '2026-10-02', '2026-10-09'),
          jsonb_build_object('sqlstate', 'P0001', 'msg', 'This store closed before this period.'),
          'closed store, period wholly inside a closure interval: refused');
select is(pg_temp.claim(pg_temp.sid(2), 'Maria Santos', '2026-11-01', '2026-11-15')->>'sqlstate', 'P0001',
          'closed store: an EXISTING placeholder name does not get a refused period through either');
select is(pg_temp.rows_for(pg_temp.sid(2)), '1|1', 'the existing placeholder keeps exactly its one roster row');
select is(pg_temp.claim(pg_temp.sid(3), 'Ana Lim', '2026-10-01', '2026-10-15')->>'sqlstate', 'P0001', 'legacy undated terminated store: refused');
select is(pg_temp.rows_for(pg_temp.sid(3)), '0|0', 'undated store: nothing written');
select is(pg_temp.claim(pg_temp.sid(9999), 'Nobody', '2026-10-01', '2026-10-15')->>'sqlstate', '23503',
          'an unknown store keeps its existing foreign-key failure (not turned into the closed-store text)');
reset role;

select * from finish();
rollback;
