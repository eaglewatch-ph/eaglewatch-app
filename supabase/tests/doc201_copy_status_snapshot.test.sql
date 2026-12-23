-- doc201_copy_status_snapshot (migration 20261123100000, issue #1894 remainder): the whole filtered projection as ONE jsonb array, for the
-- whole-projection readers (packs, CSV export, ?copy= cohort, Overview Hard copies lists). Proves: the snapshot equals the concatenation of doc201_copy_status's pages (default sort) for the same arguments (no
-- filter, hard_missing, one detachment, other filters, an empty detachment); every element has exactly the 40 RETURNS TABLE columns of
-- doc201_copy_status; the count matches doc201_copy_status_count; bad p_today / filter raise 22023; the function is SECURITY INVOKER with the
-- siblings' settings; anon cannot execute; and RLS holds under REAL roles (a guard sees only their own rows, an explicit detachment they cannot
-- see yields []). It also covers the narrow sibling doc201_copy_status_list (migration 20270128100200, issue #3381): for every filter / detachment
-- arm above it returns the snapshot's rows, same order, projected to its 23 keys; same grants, settings and 22023 errors. Run by `supabase test db`; everything rolls back, synthetic fixtures only.
-- Dates come from the database clock (PHT today); the projection takes its day as an argument, so "overdue" is reached by asking at today + 4.
begin;
create extension if not exists pgtap with schema extensions;
select plan(44);

create function pg_temp.uid(n int) returns uuid language sql immutable as $$ select ('d0c23c00-0000-4000-b000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('d0c23c00-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.did(n int) returns uuid language sql immutable as $$ select ('d0c23c00-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.sid(n int) returns uuid language sql immutable as $$ select ('d0c23c00-0000-4000-a000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Manila')::date $$;
create function pg_temp.asked() returns date language sql stable as $$ select pg_temp.today() + 4 $$;

-- users: 1 HR admin, 2 supervisor of D1, 3 guard (their own account, on D2)
insert into auth.users (id, email, aud, role)
select pg_temp.uid(n), 'pgtap-sn-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 3) n;
update public.profiles set roles = array['admin'], status = 'active', full_name = 'SN Admin' where id = pg_temp.uid(1);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'SN Sup D1' where id = pg_temp.uid(2);
update public.profiles set roles = array['guard'], status = 'active', full_name = 'SN Guard' where id = pg_temp.uid(3);

insert into public.clients (id, name) values ('d0c23c00-0000-4000-8000-0000000000d1', 'pgTAP SN Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
select pg_temp.did(n), 'pgTAP SN D' || n, 'NCR', 'Pgtap City', 'd0c23c00-0000-4000-8000-0000000000d1', '2025-01-01' from generate_series(1, 3) n;   -- D3 owes nothing
insert into public.document_types (id, key, label, requires_expiry) values
  ('d0c23c00-0000-4000-8000-00000000a001', 'pgtap_sn_a', 'pgTAP SN A (dated)', true),
  ('d0c23c00-0000-4000-8000-00000000a002', 'pgtap_sn_u', 'pgTAP SN U (never expires)', false);
update public.document_types set chase_hard_copy = true, hr_only = false where key like 'pgtap%';  -- these stand for existing types: chased, open to supervisors
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c23c00-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tu() returns uuid language sql immutable as $$ select 'd0c23c00-0000-4000-8000-00000000a002'::uuid $$;

-- guards g1..g9 on D1, g10 / g11 on D2 (g10 is the guard user's own employee row); e101 = the D1 supervisor
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
select pg_temp.eid(n), 'guard', 'on_duty', case when n in (10, 11) then pg_temp.did(2) else pg_temp.did(1) end, 'pgtap', 'sn-' || n,
       case when n = 10 then pg_temp.uid(3) end
  from generate_series(1, 11) n;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
values (pg_temp.eid(101), 'guard', 'on_duty', pg_temp.did(1), 'pgtap', 'sn-sup', pg_temp.uid(2));
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.did(1), pg_temp.eid(101));

create function pg_temp.mk(emp int, typ uuid, expiry date) returns uuid language sql as
  $$ insert into public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date)
     values (pg_temp.eid(emp), typ, '2025-01-01', expiry) returning id $$;
create function pg_temp.gen(emp int, typ uuid) returns uuid language sql as
  $$ select generation from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.sub(n int, emp int, typ uuid) returns uuid language sql as
  $$ insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
     values (pg_temp.sid(n), pg_temp.eid(emp), typ, pg_temp.did(1), 'pending', '2031-01-01', 'renewals/pgtap-sn-' || n, pg_temp.uid(1)) returning id $$;
create function pg_temp.pp(emp int, k text, kind text, plus int, role text, pemp uuid, puser uuid, eg uuid, sb uuid) returns void language plpgsql as $$
  declare j jsonb;
  begin
    j := public.doc201_record_hard_copy_promise(pg_temp.eid(emp), k, kind, pg_temp.today() + plus, role, pemp, puser, eg, sb, pg_temp.uid(1), pg_temp.today(), null);
    if j ->> 'status' is distinct from 'ok' then raise exception 'fixture write failed: %', j; end if;
  end $$;

-- ---- fixture documents (the parity fixture's mix: dated, undated, expired, promised, collected, pending renewal) ------------------
select pg_temp.mk(1, pg_temp.ta(), '2030-01-01');   -- g1  dated, hard copy missing
select pg_temp.mk(2, pg_temp.tu(), null);           -- g2  undated: a type that never expires
select pg_temp.mk(3, pg_temp.ta(), null);           -- g3  undated: a DATED type whose record has no expiry
select pg_temp.mk(4, pg_temp.ta(), '2020-01-01');   -- g4  expired
select pg_temp.mk(5, pg_temp.tu(), null);           -- g5  undated + a promise overdue on the asked day
select pg_temp.mk(6, pg_temp.ta(), '2030-01-01');   -- g6  dated + a promise still ahead
select pg_temp.mk(7, pg_temp.ta(), '2030-01-01');   -- g7  dated + an original a supervisor collected
select pg_temp.mk(8, pg_temp.ta(), '2030-01-01');   -- g8  dated + a pending renewal (pending lane) with an overdue promise on the submission
select pg_temp.mk(10, pg_temp.ta(), '2030-01-01');  -- g10 (D2) dated: the guard user's own document
select pg_temp.mk(11, pg_temp.tu(), null);          -- g11 (D2) undated + a promise ahead
select pg_temp.sub(1, 8, pg_temp.ta());
select pg_temp.pp(5, 'pgtap_sn_u', 'will_submit', 2, 'guard', pg_temp.eid(5), null, pg_temp.gen(5, pg_temp.tu()), null);
select pg_temp.pp(6, 'pgtap_sn_a', 'will_submit', 5, 'guard', pg_temp.eid(6), null, pg_temp.gen(6, pg_temp.ta()), null);
select pg_temp.pp(7, 'pgtap_sn_a', 'collected', 5, 'supervisor', null, pg_temp.uid(2), pg_temp.gen(7, pg_temp.ta()), null);
select pg_temp.pp(8, 'pgtap_sn_a', 'will_submit', 2, 'guard', pg_temp.eid(8), null, null, pg_temp.sid(1));
select pg_temp.pp(11, 'pgtap_sn_u', 'will_submit', 5, 'guard', pg_temp.eid(11), null, pg_temp.gen(11, pg_temp.tu()), null);

-- ---- the paged reference: doc201_copy_status's pages (default sort, 4 rows a page so the fixture crosses several page boundaries),
--      concatenated in page order. The snapshot must equal it exactly, order included.
create function pg_temp.paged(p_det uuid, p_filter text) returns jsonb language plpgsql as $$
  declare acc jsonb := '[]'::jsonb; page jsonb; off int := 0;
  begin
    loop
      select coalesce(jsonb_agg(to_jsonb(r) order by r.employee_id, r.doc_key, r.lane), '[]'::jsonb) into page
        from public.doc201_copy_status(pg_temp.asked(), p_det, null, p_filter, null, 4, off) r;
      acc := acc || page;
      exit when jsonb_array_length(page) < 4;
      off := off + 4;
    end loop;
    return acc;
  end $$;

-- structure
select ok(not (select prosecdef from pg_proc where oid = 'public.doc201_copy_status_snapshot(date,uuid,text)'::regprocedure)
          and (select provolatile from pg_proc where oid = 'public.doc201_copy_status_snapshot(date,uuid,text)'::regprocedure) = 's'
          and (select proconfig from pg_proc where oid = 'public.doc201_copy_status_snapshot(date,uuid,text)'::regprocedure) @> array['search_path=public', 'plan_cache_mode=force_custom_plan'],
  'S1. SECURITY INVOKER, STABLE, search_path = public and plan_cache_mode = force_custom_plan (doc201_copy_status''s settings)');
select ok(has_function_privilege('authenticated', 'public.doc201_copy_status_snapshot(date,uuid,text)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_copy_status_snapshot(date,uuid,text)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_copy_status_snapshot(date,uuid,text)', 'EXECUTE'),
  'S2. authenticated and service_role can execute it, anon cannot (PUBLIC revoked)');

-- the shape: exactly doc201_copy_status's RETURNS TABLE columns
create temp table cols as
  select a.n as name from pg_proc p, unnest(p.proargnames, p.proargmodes) as a(n, m)
   where p.oid = 'public.doc201_copy_status(date,uuid,uuid[],text,text,int,int,boolean)'::regprocedure and a.m = 't';
select is((select count(*) from cols), 40::bigint, 'K1. doc201_copy_status returns 40 columns (the contract CopyStatusRow mirrors)');
select is((select count(*) from (select distinct jsonb_object_keys(e) k from jsonb_array_elements(public.doc201_copy_status_snapshot(pg_temp.asked(), null, null)) e) q),
          40::bigint, 'K2. every snapshot element carries exactly 40 keys ...');
select is((select count(*) from (select k from (select distinct jsonb_object_keys(e) k from jsonb_array_elements(public.doc201_copy_status_snapshot(pg_temp.asked(), null, null)) e) q
                                  except select name from cols) x), 0::bigint, 'K3. ... and every one of them is a doc201_copy_status column (same names)');
select ok(not exists (select 1 from jsonb_array_elements(public.doc201_copy_status_snapshot(pg_temp.asked(), pg_temp.did(1), null)) e
                       where (select count(*) from jsonb_object_keys(e)) <> 40), 'K4. ... on every row (null columns are present as null, not omitted)');

-- the fixture bites (an empty-equals-empty pass is impossible)
select ok(jsonb_array_length(public.doc201_copy_status_snapshot(pg_temp.asked(), pg_temp.did(1), 'hard_missing')) >= 8, 'F1. D1 hard_missing lists at least the 8 current documents with no receipt');
select ok(exists (select 1 from jsonb_array_elements(public.doc201_copy_status_snapshot(pg_temp.asked(), pg_temp.did(1), null)) e where e ->> 'lane' = 'pending'),
          'F2. the pending lane (g8) is in the snapshot');

-- snapshot = concatenation of pages
select is(public.doc201_copy_status_snapshot(pg_temp.asked(), pg_temp.did(1), null), pg_temp.paged(pg_temp.did(1), null), 'E1. one detachment, no filter: snapshot = the pages');
select is(public.doc201_copy_status_snapshot(pg_temp.asked(), pg_temp.did(1), 'hard_missing'), pg_temp.paged(pg_temp.did(1), 'hard_missing'), 'E2. one detachment, hard_missing: snapshot = the pages');
select is(public.doc201_copy_status_snapshot(pg_temp.asked(), pg_temp.did(2), 'hard_missing'), pg_temp.paged(pg_temp.did(2), 'hard_missing'), 'E3. the other detachment, hard_missing: snapshot = the pages');
select is(public.doc201_copy_status_snapshot(pg_temp.asked(), null, 'hard_missing'), pg_temp.paged(null, 'hard_missing'), 'E4. every detachment, hard_missing (the export''s call): snapshot = the pages');
select is(public.doc201_copy_status_snapshot(pg_temp.asked(), null, null), pg_temp.paged(null, null), 'E5. every detachment, no filter: snapshot = the pages');
select is(public.doc201_copy_status_snapshot(pg_temp.asked(), pg_temp.did(1), 'promised'), pg_temp.paged(pg_temp.did(1), 'promised'), 'E6. promised: snapshot = the pages');
select is(public.doc201_copy_status_snapshot(pg_temp.asked(), pg_temp.did(1), 'promise_overdue'), pg_temp.paged(pg_temp.did(1), 'promise_overdue'), 'E7. promise_overdue: snapshot = the pages');
select is(public.doc201_copy_status_snapshot(pg_temp.asked(), pg_temp.did(1), 'with_supervisor'), pg_temp.paged(pg_temp.did(1), 'with_supervisor'), 'E8. with_supervisor: snapshot = the pages');
select is(public.doc201_copy_status_snapshot(pg_temp.asked(), pg_temp.did(1), 'both_missing'), pg_temp.paged(pg_temp.did(1), 'both_missing'), 'E9. both_missing: snapshot = the pages');
select is(jsonb_array_length(public.doc201_copy_status_snapshot(pg_temp.asked(), pg_temp.did(1), 'hard_missing')),
          public.doc201_copy_status_count(pg_temp.asked(), pg_temp.did(1), null, 'hard_missing')::int, 'E10. its length is doc201_copy_status_count for the same arguments');
select is(public.doc201_copy_status_snapshot(pg_temp.asked(), pg_temp.did(3), 'hard_missing'), '[]'::jsonb, 'E11. a detachment that owes nothing gives [] (an empty array, never null)');

-- validation
select throws_ok($$ select public.doc201_copy_status_snapshot(null, null, null) $$, '22023', 'doc201_copy_status_snapshot: p_today is required', 'V1. p_today is required');
select throws_ok($$ select public.doc201_copy_status_snapshot(current_date, null, 'nonsense') $$, '22023', 'doc201_copy_status_snapshot: unknown filter', 'V2. an unknown filter is refused');

-- ---- doc201_copy_status_list (20270128100200, #3381): the snapshot narrowed to the list readers' 23 keys ---------------------------------
-- the reference: the snapshot's elements, in its order, projected to the 23 keys (a narrowed version that drops, adds or reorders rows differs)
create function pg_temp.narrowed(p_det uuid, p_filter text) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg((select jsonb_object_agg(k, e -> k) from unnest(array['employee_id', 'guard_name', 'guard_code', 'detachment_id', 'detachment_name', 'doc_key', 'doc_label', 'record_id', 'is_expired', 'soft_state', 'hard_receipt_id', 'lane', 'lane_state', 'possession', 'deadline', 'due_date', 'overdue_days', 'promise_id', 'promised_by', 'promiser_role', 'promiser_name', 'collected_by_name', 'collected_on']) k) order by o), '[]'::jsonb)
    from jsonb_array_elements(public.doc201_copy_status_snapshot(pg_temp.asked(), p_det, p_filter)) with ordinality t(e, o) $$;

select ok(not (select prosecdef from pg_proc where oid = 'public.doc201_copy_status_list(date,uuid,text)'::regprocedure)
          and (select provolatile from pg_proc where oid = 'public.doc201_copy_status_list(date,uuid,text)'::regprocedure) = 's'
          and (select proconfig from pg_proc where oid = 'public.doc201_copy_status_list(date,uuid,text)'::regprocedure) @> array['search_path=public', 'plan_cache_mode=force_custom_plan'],
  'N1. the narrow list is SECURITY INVOKER, STABLE, search_path = public and plan_cache_mode = force_custom_plan (the snapshot''s settings)');
select ok(has_function_privilege('authenticated', 'public.doc201_copy_status_list(date,uuid,text)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_copy_status_list(date,uuid,text)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_copy_status_list(date,uuid,text)', 'EXECUTE'),
  'N2. authenticated and service_role can execute the narrow list, anon cannot (PUBLIC revoked)');
select is((select count(*) from (select distinct jsonb_object_keys(e) k from jsonb_array_elements(public.doc201_copy_status_list(pg_temp.asked(), null, null)) e) q),
          23::bigint, 'N3. every narrow element carries exactly 23 keys ...');
select is((select count(*) from (select distinct jsonb_object_keys(e) k from jsonb_array_elements(public.doc201_copy_status_list(pg_temp.asked(), null, null)) e) q
            where k <> all (array['employee_id', 'guard_name', 'guard_code', 'detachment_id', 'detachment_name', 'doc_key', 'doc_label', 'record_id', 'is_expired', 'soft_state', 'hard_receipt_id', 'lane', 'lane_state', 'possession', 'deadline', 'due_date', 'overdue_days', 'promise_id', 'promised_by', 'promiser_role', 'promiser_name', 'collected_by_name', 'collected_on'])), 0::bigint, 'N4. ... and they are the documented ones (nothing the CSV needs leaks in, nothing a list reader reads is missing)');
select ok(not exists (select 1 from jsonb_array_elements(public.doc201_copy_status_list(pg_temp.asked(), pg_temp.did(1), null)) e where (select count(*) from jsonb_object_keys(e)) <> 23),
          'N5. ... on every row (null columns are present as null, not omitted)');
select is(public.doc201_copy_status_list(pg_temp.asked(), pg_temp.did(1), null), pg_temp.narrowed(pg_temp.did(1), null), 'L1. one detachment, no filter: list = snapshot projected to the narrow keys, same rows and order');
select is(public.doc201_copy_status_list(pg_temp.asked(), pg_temp.did(1), 'hard_missing'), pg_temp.narrowed(pg_temp.did(1), 'hard_missing'), 'L2. one detachment, hard_missing: list = projected snapshot');
select is(public.doc201_copy_status_list(pg_temp.asked(), pg_temp.did(2), 'hard_missing'), pg_temp.narrowed(pg_temp.did(2), 'hard_missing'), 'L3. the other detachment, hard_missing: list = projected snapshot');
select is(public.doc201_copy_status_list(pg_temp.asked(), null, 'hard_missing'), pg_temp.narrowed(null, 'hard_missing'), 'L4. every detachment, hard_missing (the packs'' call): list = projected snapshot');
select is(public.doc201_copy_status_list(pg_temp.asked(), null, null), pg_temp.narrowed(null, null), 'L5. every detachment, no filter: list = projected snapshot');
select is(public.doc201_copy_status_list(pg_temp.asked(), pg_temp.did(1), 'promised'), pg_temp.narrowed(pg_temp.did(1), 'promised'), 'L6. promised: list = projected snapshot');
select is(public.doc201_copy_status_list(pg_temp.asked(), pg_temp.did(1), 'promise_overdue'), pg_temp.narrowed(pg_temp.did(1), 'promise_overdue'), 'L7. promise_overdue: list = projected snapshot');
select is(public.doc201_copy_status_list(pg_temp.asked(), pg_temp.did(1), 'with_supervisor'), pg_temp.narrowed(pg_temp.did(1), 'with_supervisor'), 'L8. with_supervisor: list = projected snapshot');
select is(public.doc201_copy_status_list(pg_temp.asked(), pg_temp.did(1), 'both_missing'), pg_temp.narrowed(pg_temp.did(1), 'both_missing'), 'L9. both_missing: list = projected snapshot');
select is(public.doc201_copy_status_list(pg_temp.asked(), pg_temp.did(3), 'hard_missing'), '[]'::jsonb, 'L10. a detachment that owes nothing gives [] (an empty array, never null)');
select throws_ok($$ select public.doc201_copy_status_list(null, null, null) $$, '22023', 'doc201_copy_status_list: p_today is required', 'NV1. p_today is required');
select throws_ok($$ select public.doc201_copy_status_list(current_date, null, 'nonsense') $$, '22023', 'doc201_copy_status_list: unknown filter', 'NV2. an unknown filter is refused');

-- RLS under REAL roles
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c23c00-0000-4000-b000-000000000003","role":"authenticated"}', true);   -- the guard (own employee g10, on D2)
select is((select count(*) from jsonb_array_elements(public.doc201_copy_status_snapshot(current_date, null, null)) e
            where e ->> 'employee_id' <> 'd0c23c00-0000-4000-9000-00000000000a'), 0::bigint, 'R1. a guard''s snapshot holds only their own rows (no other guard, no other detachment)');
select is(public.doc201_copy_status_snapshot(current_date, 'd0c23c00-0000-4000-8000-000000000001', null), '[]'::jsonb, 'R2. a detachment the caller cannot see yields [] (same as doc201_copy_status), never "missing" rows');
select is(public.doc201_copy_status_snapshot(current_date, null, null),
          (select coalesce(jsonb_agg(to_jsonb(r) order by r.employee_id, r.doc_key, r.lane), '[]'::jsonb) from public.doc201_copy_status(current_date, null, null, null, null, 1000, 0) r),
          'R3. ... and what the guard does see is what doc201_copy_status gives them');
select is(public.doc201_copy_status_list(current_date, null, null),
          (select coalesce(jsonb_agg((select jsonb_object_agg(k, e -> k) from unnest(array['employee_id', 'guard_name', 'guard_code', 'detachment_id', 'detachment_name', 'doc_key', 'doc_label', 'record_id', 'is_expired', 'soft_state', 'hard_receipt_id', 'lane', 'lane_state', 'possession', 'deadline', 'due_date', 'overdue_days', 'promise_id', 'promised_by', 'promiser_role', 'promiser_name', 'collected_by_name', 'collected_on']) k) order by o), '[]'::jsonb)
             from jsonb_array_elements(public.doc201_copy_status_snapshot(current_date, null, null)) with ordinality t(e, o)),
          'NR1. a guard''s narrow list is their own snapshot rows projected to the narrow keys (RLS holds on the sibling too)');
reset role;
set local role anon;
select throws_ok($$ select public.doc201_copy_status_snapshot(current_date, null, null) $$, '42501', null, 'R4. anon cannot call it');
select throws_ok($$ select public.doc201_copy_status_list(current_date, null, null) $$, '42501', null, 'NR2. anon cannot call the narrow list either');
reset role;

select * from finish();
rollback;
