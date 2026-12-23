-- Proof for 20270108100200_doc201_renewal_address.sql: the closed side table doc201_renewal_address and its three service-role-only
-- functions (doc201_renewal_address_waiting, doc201_renewal_decide_address, doc201_file_renewal_with_address). Run by `supabase test db`;
-- everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs, invented street names).
--
-- Failures this file catches (each assertion names its own):
--   S  structure / privileges: any session role (guard, supervisor, admin: all one Postgres role, `authenticated`) or anon reading a home address
--      through the table, a PostgREST embed or a function; the table in a realtime publication; a column grant sneaking past the table revoke.
--   C  the CHECKs the table keeps as a backstop (blank city on a proposal, a decision without a proposal, a half-stamped decision, over-long text).
--   W  doc201_renewal_address_waiting returning a row whose approval is only the provisional claim (copy failed), a rejected / withdrawn row,
--      a decided row, or a `same` row; or missing an import-confirmed proposal.
--   D  doc201_renewal_decide_address: applying on a row that cannot be decided; a second writer overwriting what a guard just changed; a free-text
--      city reaching the shared option list; blank / over-long / malformed input reaching a CHECK (which would echo the address); a second call
--      re-writing the employee; profiles.last_accessibility_at moving.
--   F  doc201_file_renewal_with_address: NOT NULL DEFAULT columns breaking (status, timestamps), the unique-index SQLSTATEs the TS branches rely on
--      changing, the promise CHECK no longer firing, a caller setting `status`, a parent row left without its address row.
--   R  the same denials under REAL roles (set local role).
--   U  audit_log keeping one address_decision history row per submission (a unique partial index).
begin;
create extension if not exists pgtap with schema extensions;
select plan(185);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
create function pg_temp.uid(n int) returns uuid language sql immutable as $$ select ('ad0a0000-0000-4000-b000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('ad0a0000-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.sid(n int) returns uuid language sql immutable as $$ select ('ad0a0000-0000-4000-a000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'ad0a0000-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tb() returns uuid language sql immutable as $$ select 'ad0a0000-0000-4000-8000-00000000a002'::uuid $$;
create function pg_temp.tc() returns uuid language sql immutable as $$ select 'ad0a0000-0000-4000-8000-00000000a003'::uuid $$;
create function pg_temp.hash(c char default 'a') returns text language sql immutable as $$ select repeat(c::text, 64) $$;

-- users: 1 admin, 2 supervisor, 10 guard (employee 1)
insert into auth.users (id, email, aud, role)
select pg_temp.uid(n), 'pgtap-ra-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from unnest(array[1, 2, 10, 20]) n;
update public.profiles set roles = array['admin'], status = 'active', full_name = 'RA Admin' where id = pg_temp.uid(1);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'RA Sup' where id = pg_temp.uid(2);
update public.profiles set roles = array['guard'], status = 'active', full_name = 'RA G1', last_accessibility_at = '2026-01-01 00:00:00+00' where id = pg_temp.uid(10);

insert into public.document_types (id, key, label, requires_expiry) values
  (pg_temp.ta(), 'pgtap_ra_a', 'pgTAP RA A', true), (pg_temp.tb(), 'pgtap_ra_b', 'pgTAP RA B', true), (pg_temp.tc(), 'pgtap_ra_c', 'pgTAP RA C', true);
update public.document_types set chase_hard_copy = true, hr_only = false where key like 'pgtap%';  -- these stand for existing types: chased, open to supervisors

-- employees 1..12, each with its own address on file ('pgtap N Old St', 'Old Brgy N', 'Pgtap Old City', 'Old Prov'); employee 1 is user 10
insert into public.employees (id, employee_type, status, first_name, last_name, user_id, street, barangay, city, province)
select pg_temp.eid(n), 'guard', 'on_duty', 'pgtap', 'ra-' || n, case n when 1 then pg_temp.uid(10) end,
       'pgtap ' || n || ' Old St', 'Old Brgy ' || n, 'Pgtap Old City', 'Old Prov'
  from generate_series(1, 12) n;
-- the managed city list: a listed city and an alias of it
insert into public.option_list_values (list_key, label) values ('city', 'Pgtap New City');
insert into public.option_list_aliases (list_key, alias_norm, option_id)
select 'city', 'pgtap renamed city', id from public.option_list_values where list_key = 'city' and label = 'Pgtap New City';

-- a submission of employee e / type t in status s with an address row (check c; the proposal when 'different')
create function pg_temp.sub(n int, e int, t uuid, s text, c text default 'different') returns void language plpgsql as $$
begin
  insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by)
  values (pg_temp.sid(n), pg_temp.eid(e), t, s, '2031-01-01', 'renewals/pgtap-ra-' || n, pg_temp.uid(1));
  insert into public.doc201_renewal_address (submission_id, address_check, proposed_street, proposed_barangay, proposed_city, proposed_province, address_on_file_hash)
  values (pg_temp.sid(n), c, case c when 'different' then 'pgtap  ' || n || ' New Ave' end, case c when 'different' then 'New Brgy' end,
          case c when 'different' then 'pgtap  new city' end, case c when 'different' then 'New Prov' end, pg_temp.hash());
end $$;
-- the durable evidence an apply committed
create function pg_temp.ev(n int, e int, t uuid) returns void language sql as $$
  insert into public.employee_document_events (submission_id, employee_id, document_type_id, kind, new_expiry)
  values (pg_temp.sid(n), pg_temp.eid(e), t, 'renewed', '2031-01-01') $$;

-- listed cities whose canonical label cannot be written: over 100 characters, and one holding a DEL control character (reached by alias)
insert into public.option_list_values (list_key, label) values ('city', repeat('L', 150)), ('city', 'Pgtap Ctl' || chr(127) || 'City');
insert into public.option_list_aliases (list_key, alias_norm, option_id)
select 'city', 'pgtap long alias', id from public.option_list_values where list_key = 'city' and label = repeat('L', 150)
union all
select 'city', 'pgtap ctl alias', id from public.option_list_values where list_key = 'city' and label = 'Pgtap Ctl' || chr(127) || 'City';

select pg_temp.sub(1, 1, pg_temp.ta(), 'approved');  select pg_temp.ev(1, 1, pg_temp.ta());    -- applied
select pg_temp.sub(2, 2, pg_temp.ta(), 'approved');  select pg_temp.ev(2, 2, pg_temp.ta());    -- kept_old
select pg_temp.sub(3, 3, pg_temp.ta(), 'approved');  select pg_temp.ev(3, 3, pg_temp.ta());    -- compare-and-swap
select pg_temp.sub(4, 4, pg_temp.ta(), 'approved');  select pg_temp.ev(4, 4, pg_temp.ta());    -- two renewals of ONE employee
select pg_temp.sub(14, 4, pg_temp.tb(), 'approved'); select pg_temp.ev(14, 4, pg_temp.tb());
select pg_temp.sub(5, 5, pg_temp.ta(), 'approved');  select pg_temp.ev(5, 5, pg_temp.ta());    -- input validation / not-listed city
select pg_temp.sub(6, 6, pg_temp.ta(), 'confirmed_by_import');                                 -- import-confirmed proposal
select pg_temp.sub(7, 7, pg_temp.ta(), 'pending');                                             -- not yet approved
select pg_temp.sub(8, 7, pg_temp.tb(), 'approved');                                            -- provisional claim: the copy failed, no event
select pg_temp.sub(9, 7, pg_temp.tc(), 'rejected');
select pg_temp.sub(10, 7, pg_temp.ta(), 'withdrawn');
select pg_temp.sub(11, 8, pg_temp.ta(), 'confirmed_by_import', 'same');                         -- guard confirmed the address on file
select pg_temp.sub(12, 8, pg_temp.tb(), 'approved');  select pg_temp.ev(12, 8, pg_temp.tb());   -- already decided
update public.doc201_renewal_address set address_decision = 'kept_old', address_decided_by = pg_temp.uid(1), address_decided_at = now()
 where submission_id = pg_temp.sid(12);
select pg_temp.sub(13, 9, pg_temp.ta(), 'approved'); select pg_temp.ev(13, 9, pg_temp.ta());    -- alias city
select pg_temp.sub(15, 10, pg_temp.ta(), 'approved'); select pg_temp.ev(15, 10, pg_temp.ta());  -- boundary lengths

-- decide as the approver, with the expected values read from the employee row exactly as the reviewer's detail loader would have
create function pg_temp.dec(n int, e int, d text, st text, br text, ci text, pr text) returns jsonb language sql as $$
  select public.doc201_renewal_decide_address(pg_temp.sid(n), pg_temp.uid(1), d, st, br, ci, pr, em.street, em.barangay, em.city, em.province)
    from public.employees em where em.id = pg_temp.eid(e) $$;
create function pg_temp.addr(e int) returns text language sql as $$
  select concat_ws('|', street, barangay, city, province) from public.employees where id = pg_temp.eid(e) $$;
create function pg_temp.decision(n int) returns text language sql as $$
  select address_decision from public.doc201_renewal_address where submission_id = pg_temp.sid(n) $$;

-- ---- S. structure and privileges ---------------------------------------------------------------------------------------
select ok((select relrowsecurity from pg_class where oid = 'public.doc201_renewal_address'::regclass)
          and not exists (select 1 from pg_policy where polrelid = 'public.doc201_renewal_address'::regclass),
  'S1. RLS is on and no policy exists (a policy would let a session role in)');
select ok(not has_table_privilege('anon', 'public.doc201_renewal_address', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
      and not has_table_privilege('authenticated', 'public.doc201_renewal_address', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
  'S2. anon and authenticated hold no table privilege (a guard / supervisor / admin session could read a home address)');
select is((select count(*) from pg_attribute where attrelid = 'public.doc201_renewal_address'::regclass and attnum > 0 and not attisdropped
            and (has_column_privilege('anon', attrelid, attnum, 'SELECT, INSERT, UPDATE, REFERENCES')
              or has_column_privilege('authenticated', attrelid, attnum, 'SELECT, INSERT, UPDATE, REFERENCES'))), 0::bigint,
  'S3. no column privilege for anon / authenticated either (a column grant would survive a table-level revoke)');
select is((select count(*) from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
            where c.oid = 'public.doc201_renewal_address'::regclass
              and a.grantee not in (c.relowner, (select oid from pg_roles where rolname = 'service_role'))), 0::bigint,
  'S4. relacl names only the owner and service_role (grantee 0 = PUBLIC would show here)');
select is((select count(*) from pg_attribute t, aclexplode(t.attacl) a
            where t.attrelid = 'public.doc201_renewal_address'::regclass and t.attacl is not null
              and a.grantee not in ((select relowner from pg_class where oid = t.attrelid), (select oid from pg_roles where rolname = 'service_role'))), 0::bigint,
  'S5. attacl (column ACLs) names nobody but the owner and service_role');
select ok(has_table_privilege('service_role', 'public.doc201_renewal_address', 'SELECT') and has_table_privilege('service_role', 'public.doc201_renewal_address', 'INSERT')
      and has_table_privilege('service_role', 'public.doc201_renewal_address', 'UPDATE') and has_table_privilege('service_role', 'public.doc201_renewal_address', 'DELETE'),
  'S6. ALLOW: service_role holds each of SELECT, INSERT, UPDATE, DELETE (checked one by one: a comma list is true when ANY is held)');
select is((select count(*) from pg_publication_tables where schemaname = 'public' and tablename = 'doc201_renewal_address'), 0::bigint,
  'S7. the table is in no publication (realtime would stream a home address to subscribers)');
select ok(not exists (select 1 from unnest(array['public.doc201_renewal_address_waiting(int, int)',
    'public.doc201_renewal_decide_address(uuid, uuid, text, text, text, text, text, text, text, text, text)',
    'public.doc201_file_renewal_with_address(jsonb, jsonb)']) f
  where has_function_privilege('anon', f, 'EXECUTE') or has_function_privilege('authenticated', f, 'EXECUTE')),
  'S8. none of the three functions is executable by anon / authenticated (nor PUBLIC)');
select ok((select bool_and(has_function_privilege('service_role', f, 'EXECUTE')) from unnest(array['public.doc201_renewal_address_waiting(int, int)',
    'public.doc201_renewal_decide_address(uuid, uuid, text, text, text, text, text, text, text, text, text)',
    'public.doc201_file_renewal_with_address(jsonb, jsonb)']) f),
  'S9. ALLOW: service_role can execute all three');
select ok(not has_function_privilege('anon', 'public.doc201_renewal_address_waiting_among(uuid[])', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.doc201_renewal_address_waiting_among(uuid[])', 'EXECUTE'),
  'S8b. DENY: the membership function is not executable by anon / authenticated (nor PUBLIC)');
select ok(has_function_privilege('service_role', 'public.doc201_renewal_address_waiting_among(uuid[])', 'EXECUTE')
      and exists (select 1 from pg_proc where oid = 'public.doc201_renewal_address_waiting_among(uuid[])'::regprocedure and not prosecdef
                   and exists (select 1 from unnest(proconfig) c where c like 'search_path=public, pg_temp%')),
  'S9b. ALLOW: service_role can execute it; it is SECURITY INVOKER with a pinned search_path');
select is((select count(*) from pg_proc where proname in ('doc201_renewal_address_waiting', 'doc201_renewal_decide_address', 'doc201_file_renewal_with_address')
            and (prosecdef or not exists (select 1 from unnest(proconfig) c where c like 'search_path=public, pg_temp%'))), 0::bigint,
  'S10. all three are SECURITY INVOKER with a pinned search_path (a DEFINER body would bypass the employees column guards the apply relies on)');
select ok(has_function_privilege('service_role', 'public._option_clean_text(text)', 'EXECUTE'),
  'S11. U1: service_role can execute the shared cleaner the decide / file functions call (else they would fail at runtime on this catalog)');

-- ---- C. the table CHECKs (a backstop: the functions validate first) -----------------------------------------------------
select pg_temp.sub(21, 8, pg_temp.tc(), 'pending');
select pg_temp.sub(22, 8, pg_temp.tb(), 'pending', 'same');
select throws_ok($$ update public.doc201_renewal_address set proposed_city = null where submission_id = pg_temp.sid(21) $$,
  '23514', null, 'C1. a different proposal with a NULL city is refused (an approver could be asked to apply a city-less address)');
select throws_ok($$ update public.doc201_renewal_address set proposed_city = '   ' where submission_id = pg_temp.sid(21) $$, '23514', null,
  'C2. ... a whitespace-only city is refused');
select throws_ok($$ update public.doc201_renewal_address set proposed_city = E'\t\t' where submission_id = pg_temp.sid(21) $$, '23514', null,
  'C3. ... and so is a tab-only city');
select throws_ok($$ update public.doc201_renewal_address set address_check = 'same' where submission_id = pg_temp.sid(21) $$, '23514', null,
  'C4. a `same` row carrying a proposed address is refused');
select throws_ok($$ update public.doc201_renewal_address set address_decision = 'applied' where submission_id = pg_temp.sid(21) $$, '23514', null,
  'C5. a decision without who / when is refused (a half-stamped decision cannot be audited)');
select throws_ok($$ update public.doc201_renewal_address
  set address_decision = 'kept_old', address_decided_by = pg_temp.uid(1), address_decided_at = now() where submission_id = pg_temp.sid(22) $$,
  '23514', null, 'C6. a decision on a `same` row is refused (nothing was proposed to decide)');
select lives_ok($$ update public.doc201_renewal_address set proposed_street = repeat('s', 200), proposed_barangay = repeat('b', 100),
  proposed_city = repeat('c', 100), proposed_province = repeat('p', 100) where submission_id = pg_temp.sid(21) $$,
  'C7. boundary: 200 / 100 / 100 / 100 characters are accepted');
select throws_ok($$ update public.doc201_renewal_address set proposed_street = repeat('s', 201) where submission_id = pg_temp.sid(21) $$, '23514', null,
  'C8. a 201-character street is refused');
select throws_ok($$ update public.doc201_renewal_address set proposed_city = repeat('c', 101) where submission_id = pg_temp.sid(21) $$, '23514', null,
  'C9. a 101-character city is refused');
select throws_ok($$ update public.doc201_renewal_address set address_on_file_hash = 'not-a-hash' where submission_id = pg_temp.sid(21) $$, '23514', null,
  'C10. the stale-check hash must be 64 hex characters (a plain-text address stored in its place is refused)');
select throws_ok($$ update public.doc201_renewal_address set address_check = 'maybe' where submission_id = pg_temp.sid(21) $$, '23514', null,
  'C11. address_check is same | different only');
delete from public.doc201_renewal_submissions where id in (pg_temp.sid(21), pg_temp.sid(22));

-- ---- W. doc201_renewal_address_waiting: exactly the rows an address decision may be taken on ----------------------------
select is((select array_agg(submission_id order by submission_id) from public.doc201_renewal_address_waiting()),
  array[pg_temp.sid(1), pg_temp.sid(2), pg_temp.sid(3), pg_temp.sid(4), pg_temp.sid(5), pg_temp.sid(6), pg_temp.sid(13), pg_temp.sid(14), pg_temp.sid(15)],
  'W1. waiting = approved + durable event, or confirmed_by_import, with check different and no decision; NOT pending, a copy-failed claim (no event), rejected, withdrawn, same, or decided');
select is((select count(*) from public.doc201_renewal_address_waiting(2)), 2::bigint, 'W2. p_limit caps the list');
select is((select count(*) from public.doc201_renewal_address_waiting(null)), 9::bigint, 'W3. a NULL limit returns all');
select is((select array_agg(submission_id) from (select submission_id from public.doc201_renewal_address_waiting(4, 0) union all select submission_id from public.doc201_renewal_address_waiting(4, 4)
                                                union all select submission_id from public.doc201_renewal_address_waiting(4, 8)) p),
  (select array_agg(submission_id) from public.doc201_renewal_address_waiting()), 'W4. pages of 4 at offsets 0 / 4 / 8 concatenate to the full list in the same order (no overlap, no gap)');
select is((select concat_ws('/', min(total_count), max(total_count)) from public.doc201_renewal_address_waiting(2, 3)), '9/9', 'W5. every page row carries the total before limit / offset');

-- doc201_renewal_address_waiting_among (20270115100100, #2831): the page's membership read is the same rule, restricted to the given ids
select is((select array_agg(submission_id order by submission_id) from public.doc201_renewal_address_waiting_among(
    (select array_agg(pg_temp.sid(n)) from generate_series(1, 15) n))),
  (select array_agg(submission_id order by submission_id) from public.doc201_renewal_address_waiting()),
  'W6. ALLOW: among a mixed set of ids it returns exactly the waiting ones (the same rule as the full list, one read)');
select is((select count(*) from public.doc201_renewal_address_waiting_among(
    array[pg_temp.sid(7), pg_temp.sid(8), pg_temp.sid(9), pg_temp.sid(10), pg_temp.sid(11), pg_temp.sid(12)])), 0::bigint,
  'W7. DENY: a pending, copy-failed claim, rejected, withdrawn, same or already-decided id is NOT returned (an approver could decide an address that is not decidable)');
select is((select array_agg(submission_id) from public.doc201_renewal_address_waiting_among(array[pg_temp.sid(1), pg_temp.sid(7), gen_random_uuid()])),
  array[pg_temp.sid(1)], 'W8. only the given ids come back: a waiting id outside the list, and an unknown id, are not returned');
select is((select count(*) from public.doc201_renewal_address_waiting_among(null)) + (select count(*) from public.doc201_renewal_address_waiting_among('{}'::uuid[])), 0::bigint,
  'W8b. a NULL or empty id list returns nothing');

-- extra fixtures (after the waiting-list assertions, which count the rows above): stored '' / double-space values, and employees with a geocoded home pin
insert into public.employees (id, employee_type, status, first_name, last_name, street, barangay, city, province, latitude, longitude, geocode_precision, geocoded_at)
select pg_temp.eid(n), 'guard', 'on_duty', 'pgtap', 'ra-' || n,
       case n when 13 then '1  Dbl St' else 'pgtap ' || n || ' Old St' end, 'Old Brgy ' || n, 'Pgtap Old City', case n when 13 then '' else 'Old Prov' end,
       case when n >= 15 then 14.5 end, case when n >= 15 then 121.0 end, case when n >= 15 then 'rooftop' end, case when n >= 15 then '2026-06-01 00:00:00+00'::timestamptz end
  from generate_series(13, 16) n;
select pg_temp.sub(16, 13, pg_temp.ta(), 'approved'); select pg_temp.ev(16, 13, pg_temp.ta());   -- stored double space and ''
select pg_temp.sub(17, 15, pg_temp.ta(), 'approved'); select pg_temp.ev(17, 15, pg_temp.ta());   -- pinned, moves
select pg_temp.sub(18, 16, pg_temp.ta(), 'approved'); select pg_temp.ev(18, 16, pg_temp.ta());   -- pinned, same address re-applied

-- ---- D. doc201_renewal_decide_address ---------------------------------------------------------------------------------
-- applied (employee 1, user 10 with last_accessibility_at set)
select is(pg_temp.dec(1, 1, 'applied', 'pgtap  1 New Ave', ' New Brgy ', 'pgtap  new city', 'New Prov') ->> 'status', 'applied',
  'D1. applied on an approved row with a durable event');
select is(pg_temp.addr(1), 'pgtap 1 New Ave|New Brgy|Pgtap New City|New Prov',
  'D2. the four columns were written once, cleaned, with the city in its canonical listed spelling');
select is((select to_jsonb(a) - 'proposed_street' - 'proposed_barangay' - 'proposed_city' - 'proposed_province' - 'address_decided_at' from public.doc201_renewal_address a where submission_id = pg_temp.sid(1)),
  jsonb_build_object('submission_id', pg_temp.sid(1), 'address_check', 'different', 'address_on_file_hash', pg_temp.hash(), 'address_decision', 'applied',
                     'address_decided_by', pg_temp.uid(1)),
  'D3. the decision and the actor are stamped');
select is((select address_decided_at from public.doc201_renewal_address where submission_id = pg_temp.sid(1)), now(), 'D4. decided_at is the transaction now()');
select is((select last_accessibility_at from public.profiles where id = pg_temp.uid(10)), '2026-01-01 00:00:00+00'::timestamptz,
  'D5. profiles.last_accessibility_at is untouched by applying (an approved address is not an Accessibility confirmation)');
update public.employees set street = 'pgtap sentinel' where id = pg_temp.eid(1);
select is(pg_temp.dec(1, 1, 'applied', 'pgtap overwrite', 'x', 'pgtap  new city', 'x') ->> 'status', 'already_decided',
  'D6. a second identical call is already_decided ...');
select is(pg_temp.addr(1), 'pgtap sentinel|New Brgy|Pgtap New City|New Prov', 'D7. ... and re-writes nothing (a retry cannot overwrite a later change)');
select is(pg_temp.dec(1, 1, 'kept_old', null, null, null, null) ->> 'decision', 'applied', 'D8. the opposite decision is already_decided_other and names the recorded one');
-- kept_old (employee 2)
select is(pg_temp.dec(2, 2, 'kept_old', 'pgtap ignored', 'x', 'y', 'z') ->> 'status', 'kept_old', 'D9. kept_old on an approved row with an event');
select is(pg_temp.addr(2), 'pgtap 2 Old St|Old Brgy 2|Pgtap Old City|Old Prov', 'D10. kept_old writes nothing to the employee');
select is(pg_temp.decision(2), 'kept_old', 'D11. ... and stamps the decision');
select is((select last_accessibility_at from public.profiles where id = pg_temp.uid(10)), '2026-01-01 00:00:00+00'::timestamptz, 'D12. last_accessibility_at still untouched after keep');
-- import-confirmed
select is(pg_temp.dec(6, 6, 'applied', 'pgtap 6 New Ave', null, 'Pgtap New City', null) ->> 'status', 'applied',
  'D13. a confirmed_by_import proposal is decidable (no human approved it, so it must not stay stuck)');
-- not decidable: nothing written, nothing stamped
select is(pg_temp.dec(7, 7, 'applied', 'pgtap 7 New Ave', null, 'Pgtap New City', null) ->> 'status', 'not_decidable', 'D14. a PENDING submission is not decidable');
select is(pg_temp.dec(8, 7, 'applied', 'pgtap 8 New Ave', null, 'Pgtap New City', null) ->> 'status', 'not_decidable',
  'D15. an approved claim with NO durable event (the copy failed and the claim is reverted to pending) is not decidable');
select is(pg_temp.dec(9, 7, 'applied', 'pgtap 9 New Ave', null, 'Pgtap New City', null) ->> 'status', 'not_decidable', 'D16. a rejected submission is never decidable');
select is(pg_temp.dec(10, 7, 'kept_old', null, null, null, null) ->> 'status', 'not_decidable', 'D17. a withdrawn submission is never decidable');
select is(pg_temp.addr(7), 'pgtap 7 Old St|Old Brgy 7|Pgtap Old City|Old Prov', 'D18. none of those wrote the employee');
select is((select count(*) from public.doc201_renewal_address where submission_id in (pg_temp.sid(7), pg_temp.sid(8), pg_temp.sid(9), pg_temp.sid(10)) and address_decision is not null),
  0::bigint, 'D19. ... or stamped a decision');
select is(pg_temp.dec(11, 8, 'applied', 'pgtap 11 New Ave', null, 'Pgtap New City', null) ->> 'status', 'nothing_to_decide', 'D20. a `same` row has nothing to decide');
select is(public.doc201_renewal_decide_address(gen_random_uuid(), pg_temp.uid(1), 'applied', 'a', null, 'Pgtap New City', null, null, null, null, null) ->> 'status',
  'no_address_row', 'D21. a submission with no address row (a legacy row) says so');
select is(pg_temp.dec(12, 8, 'kept_old', null, null, null, null) ->> 'status', 'already_decided', 'D22. a row decided before is already_decided');
-- compare-and-swap
select is(public.doc201_renewal_decide_address(pg_temp.sid(3), pg_temp.uid(1), 'applied', 'pgtap 3 New Ave', null, 'Pgtap New City', null,
    'pgtap 3 STALE St', 'Old Brgy 3', 'Pgtap Old City', 'Old Prov') ->> 'status', 'changed',
  'D23. the guard''s address no longer matches what the reviewer saw: changed');
select is(pg_temp.addr(3), 'pgtap 3 Old St|Old Brgy 3|Pgtap Old City|Old Prov', 'D24. ... and nothing was overwritten');
select is(pg_temp.decision(3), null, 'D25. ... and the decision is NOT stamped (the reviewer decides again on fresh values)');
select is(pg_temp.dec(3, 3, 'applied', 'pgtap 3 New Ave', null, 'Pgtap New City', null) ->> 'status', 'applied', 'D26. the retry with the fresh values applies');
-- two renewals of the same employee: the second reviewer saw the old address
select is(public.doc201_renewal_decide_address(pg_temp.sid(4), pg_temp.uid(1), 'applied', 'pgtap 4 First Ave', null, 'Pgtap New City', null,
    'pgtap 4 Old St', 'Old Brgy 4', 'Pgtap Old City', 'Old Prov') ->> 'status', 'applied', 'D27. first of two renewals of one employee applies');
select is(public.doc201_renewal_decide_address(pg_temp.sid(14), pg_temp.uid(1), 'applied', 'pgtap 4 Second Ave', null, 'Pgtap New City', null,
    'pgtap 4 Old St', 'Old Brgy 4', 'Pgtap Old City', 'Old Prov') ->> 'status', 'changed', 'D28. the second, decided against the same old values, gets changed');
select is(pg_temp.addr(4), 'pgtap 4 First Ave|Pgtap New City', 'D29. ... the first writer''s address stands (applied cleans a blank barangay / province to NULL)');
select is(pg_temp.decision(14), null, 'D30. ... and the second decision is unstamped');
-- the city must already be listed: a free-text city must never reach option_list_values
select is(pg_temp.dec(5, 5, 'applied', 'pgtap 5 New Ave', null, 'pgtap 99 Zzyzx Street Block 4', null) ->> 'status', 'city_not_listed',
  'D31. a street-like city string is refused');
select is((select count(*) from public.option_list_values where lower(label) like '%zzyzx%'), 0::bigint,
  'D32. ... and no option_list_values row was created (the employees trigger would have inserted it, readable by every signed-in user)');
select is(pg_temp.addr(5) || '/' || coalesce(pg_temp.decision(5), 'none'), 'pgtap 5 Old St|Old Brgy 5|Pgtap Old City|Old Prov/none', 'D33. ... the employee is untouched and the decision unstamped');
-- a listed city whose CANONICAL label is not writable: refused like an unlisted one, nothing written, decision unstamped
select is(pg_temp.dec(5, 5, 'applied', 'pgtap 5 New Ave', null, 'pgtap long alias', null) ->> 'status', 'city_not_listed',
  'D33a. a listed city whose canonical label is over 100 characters is refused');
select is(pg_temp.dec(5, 5, 'applied', 'pgtap 5 New Ave', null, 'pgtap ctl alias', null) ->> 'status', 'city_not_listed',
  'D33b. a listed city whose canonical label holds a control character is refused');
select is(pg_temp.addr(5) || '/' || coalesce(pg_temp.decision(5), 'none'), 'pgtap 5 Old St|Old Brgy 5|Pgtap Old City|Old Prov/none',
  'D33c. ... the employee is untouched and the decision unstamped');
select is((select count(*) from public.employees where city = repeat('L', 150) or city like '%' || chr(127) || '%'), 0::bigint,
  'D33d. ... and no employee carries either label');
select is(pg_temp.dec(13, 9, 'applied', 'pgtap 13 New Ave', null, 'PGTAP  Renamed City', null) ->> 'status', 'applied', 'D34. a city that is an ALIAS of a listed city is accepted');
select is((pg_temp.dec(13, 9, 'applied', 'x', null, 'Pgtap New City', null) ->> 'status') || '/' || (select city from public.employees where id = pg_temp.eid(9)), 'already_decided/Pgtap New City',
  'D35. ... and was saved under the listed label');
-- input validation: constant messages, raised before anything is read or written
select throws_ok($$ select pg_temp.dec(5, 5, 'applied', 'SECRET-STREET-TOKEN', 'b', null, 'p') $$, '22023', 'doc201_address_city_required',
  'D36. a NULL city is refused with a constant message (never echoing the typed street)');
select throws_ok($$ select pg_temp.dec(5, 5, 'applied', 'SECRET-STREET-TOKEN', 'b', '   ', 'p') $$, '22023', 'doc201_address_city_required', 'D37. a whitespace-only city');
select throws_ok($$ select pg_temp.dec(5, 5, 'applied', 'SECRET-STREET-TOKEN', 'b', E'\t \t', 'p') $$, '22023', 'doc201_address_city_required', 'D38. a tab-only city');
select throws_ok($$ select pg_temp.dec(5, 5, 'applied', repeat('s', 201), null, 'Pgtap New City', null) $$, '22023', 'doc201_address_too_long', 'D39. a 201-character street');
select throws_ok($$ select pg_temp.dec(5, 5, 'applied', null, repeat('b', 101), 'Pgtap New City', null) $$, '22023', 'doc201_address_too_long', 'D40. a 101-character barangay');
select throws_ok($$ select pg_temp.dec(5, 5, 'applied', null, null, 'Pgtap New City', repeat('p', 101)) $$, '22023', 'doc201_address_too_long', 'D41. a 101-character province');
select throws_ok($$ select pg_temp.dec(5, 5, 'applied', null, null, repeat('c', 101), null) $$, '22023', 'doc201_address_too_long', 'D42. a 101-character city');
select throws_ok($$ select pg_temp.dec(5, 5, 'maybe', null, null, null, null) $$, '22023', 'doc201_address_bad_decision', 'D43. an unknown decision');
select throws_ok($$ select public.doc201_renewal_decide_address(pg_temp.sid(5), null, 'kept_old', null, null, null, null, null, null, null, null) $$, '22023',
  'doc201_address_missing_argument', 'D44. a NULL actor (would otherwise reach a CHECK that echoes the row)');
select is(public.doc201_renewal_decide_address(pg_temp.sid(15), pg_temp.uid(1), 'applied', repeat('s', 200), repeat('b', 100), 'Pgtap New City', repeat('p', 100),
    'pgtap 10 Old St', 'Old Brgy 10', 'Pgtap Old City', 'Old Prov') ->> 'status', 'applied', 'D46. boundary: 200 / 100 / 100 / 100 characters apply');

-- R1-B2: the compare-and-swap is cleaned to cleaned, so the loader's normalised values (no double space, '' as NULL) are decidable; a real change still misses
select is(public.doc201_renewal_decide_address(pg_temp.sid(16), pg_temp.uid(1), 'applied', 'pgtap 16 New Ave', null, 'Pgtap New City', null,
    'STALE Dbl St', 'Old Brgy 13', 'Pgtap Old City', null) ->> 'status', 'changed',
  'D47. a real difference on a row that stores a double space still returns changed (the cleaned compare did not become a blind spot)');
select is(public.doc201_renewal_decide_address(pg_temp.sid(16), pg_temp.uid(1), 'applied', 'pgtap 16 New Ave', null, 'Pgtap New City', null,
    '1 Dbl St', 'Old Brgy 13', 'Pgtap Old City', null) ->> 'status', 'applied',
  'D48. the employee stores "1  Dbl St" and province "": the loader''s normalised "1 Dbl St" / NULL is still decidable (not changed forever)');
-- R1-B3: the home pin follows the address
select is(public.doc201_renewal_decide_address(pg_temp.sid(17), pg_temp.uid(1), 'applied', 'pgtap 17 New Ave', null, 'Pgtap New City', null,
    'pgtap 15 Old St', 'Old Brgy 15', 'Pgtap Old City', 'Old Prov') ->> 'status', 'applied', 'D49. (setup) a pinned employee moves');
select is((select concat_ws('/', (latitude is null)::text, (longitude is null)::text, (geocode_precision is null)::text, (geocoded_at is null)::text)
             from public.employees where id = pg_temp.eid(15)), 'true/true/true/true',
  'D50. a different address clears latitude / longitude / geocode_precision / geocoded_at in the same statement (the Fit distance must not keep the old home)');
select is(public.doc201_renewal_decide_address(pg_temp.sid(18), pg_temp.uid(1), 'applied', 'pgtap 16 Old St', 'Old Brgy 16', 'pgtap  old city', 'Other Prov',
    'pgtap 16 Old St', 'Old Brgy 16', 'Pgtap Old City', 'Old Prov') ->> 'status', 'applied', 'D51. (setup) the same street / barangay / city, another province');
select is((select concat_ws('/', latitude, longitude, geocode_precision) from public.employees where id = pg_temp.eid(16)), '14.5/121/rooftop',
  'D52. an applied address whose street / barangay / city are unchanged keeps the pin (a case-only city respelling resolves to the listed spelling)');
-- R1-B4: control characters, one case per writer
select throws_ok($$ select pg_temp.dec(5, 5, 'applied', 'a' || chr(127) || 'b', null, 'Pgtap New City', null) $$, '22023', 'doc201_address_bad_chars',
  'D53. decide refuses a DEL / C1 control character in the street (the app''s validator refuses it too)');

-- ---- F. doc201_file_renewal_with_address ---------------------------------------------------------------------------------
-- the payload shapes renewal-submit.ts sends: the 13 columns, plus the 9 promise columns when a hard-copy promise is made
create function pg_temp.payload(n int, e int, t uuid, with_promise boolean default false) returns jsonb language sql stable as $$
  select jsonb_build_object('id', pg_temp.sid(n), 'employee_id', pg_temp.eid(e), 'document_type_id', t, 'detachment_id', null, 'old_expiry', null,
           'proposed_expiry', '2031-01-01', 'issue_date', null, 'document_number', null, 'file_path', 'renewals/pgtap-ra-f' || n,
           'file_name', 'scan.pdf', 'file_size', 1234, 'mime_type', 'application/pdf', 'submitted_by', pg_temp.uid(1))
      || case when with_promise then jsonb_build_object('hard_copy_promise_id', gen_random_uuid(),
           'hard_copy_promised_by', ((now() at time zone 'Asia/Manila')::date + 5)::text, 'hard_copy_promise_made_at', now()::text,
           'hard_copy_promise_kind', 'will_submit', 'hard_copy_collected_on', null, 'hard_copy_promiser_role', 'guard',
           'hard_copy_promiser_employee_id', pg_temp.eid(e), 'hard_copy_promiser_user_id', null, 'hard_copy_promise_recorded_by', pg_temp.uid(1))
         else '{}'::jsonb end $$;
-- the answer the app sends: expected_* = the address on file the app read (employee e's CURRENT row, so a changed address needs an explicit stale value)
create function pg_temp.addrj(e int, c text, ci text default null, h text default null) returns jsonb language sql stable as $$
  select jsonb_build_object('address_check', c, 'proposed_street', case c when 'different' then 'pgtap  F Ave ' end, 'proposed_barangay', null,
                            'proposed_city', ci, 'proposed_province', null, 'address_on_file_hash', coalesce(h, repeat('b', 64)),
                            'expected_street', x.street, 'expected_barangay', x.barangay, 'expected_city', x.city, 'expected_province', x.province,
                            'expected_detachment_id', x.detachment_id::text, 'expected_status', x.status::text)
    from public.employees x where x.id = pg_temp.eid(e) $$;

select is(public.doc201_file_renewal_with_address(pg_temp.payload(31, 11, pg_temp.ta()), pg_temp.addrj(11, 'same')) ->> 'status', 'ok',
  'F1. files a submission without a promise (the real 13-column payload)');
select is((select concat_ws('/', status, (submitted_at is not null)::text, (created_at is not null)::text, (updated_at is not null)::text, (hard_copy_promise_id is null)::text)
            from public.doc201_renewal_submissions where id = pg_temp.sid(31)), 'pending/true/true/true/true',
  'F2. status = pending and the timestamps took their NOT NULL DEFAULTs (a plain jsonb_populate_record insert would fail 23502 on every address upload)');
select is((select address_check || '/' || num_nonnulls(proposed_street, proposed_barangay, proposed_city, proposed_province) from public.doc201_renewal_address
            where submission_id = pg_temp.sid(31)), 'same/0', 'F3. the address row was written in the same call');
select is(public.doc201_file_renewal_with_address(pg_temp.payload(32, 12, pg_temp.ta(), true), pg_temp.addrj(12, 'different', ' Pgtap  New City ')) ->> 'status', 'ok',
  'F4. files a submission WITH a hard-copy promise and a different address');
select is((select concat_ws('/', hard_copy_promise_kind, hard_copy_promiser_role, (hard_copy_promise_id is not null)::text) from public.doc201_renewal_submissions where id = pg_temp.sid(32)),
  'will_submit/guard/true', 'F5. the nine promise columns arrived');
select is((select concat_ws('|', proposed_street, proposed_city) from public.doc201_renewal_address where submission_id = pg_temp.sid(32)), 'pgtap F Ave|Pgtap New City',
  'F6. the proposal is stored cleaned (spaces collapsed and trimmed)');
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(33, 12, pg_temp.ta()), pg_temp.addrj(12, 'same')) $$, '23505', null,
  'F7. uq_drs_pending: a second pending renewal for the same employee and document type keeps SQLSTATE 23505 (the TS branch relies on it)');
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(34, 1, pg_temp.tb()) || '{"file_path":"renewals/pgtap-ra-f31"}', pg_temp.addrj(1, 'same')) $$,
  '23505', null, 'F8. uq_drs_file_path: a scan path already owned by another submission keeps SQLSTATE 23505');
select is((select count(*) from public.doc201_renewal_submissions where id in (pg_temp.sid(33), pg_temp.sid(34)))
        + (select count(*) from public.doc201_renewal_address where submission_id in (pg_temp.sid(33), pg_temp.sid(34))), 0::bigint,
  'F9. a refused filing leaves neither a parent row nor an address row');
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(35, 1, pg_temp.tc(), true) || '{"hard_copy_promised_by":null}', pg_temp.addrj(1, 'same')) $$,
  '23514', null, 'F10. drs_hard_copy_promise_chk still fires (a half promise)');
select is((select count(*) from public.doc201_renewal_submissions where id = pg_temp.sid(35)), 0::bigint, 'F11. ... and wrote nothing');
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(36, 1, pg_temp.tc()), pg_temp.addrj(1, 'different', null)) $$, '22023', 'doc201_address_city_required',
  'F12. a different address without a city is refused by the function (constant message)');
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(36, 1, pg_temp.tc()), pg_temp.addrj(1, 'different', E'\t')) $$, '22023', 'doc201_address_city_required',
  'F13. ... a tab-only city too');
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(36, 1, pg_temp.tc()), pg_temp.addrj(1, 'different', repeat('c', 101))) $$, '22023', 'doc201_address_too_long',
  'F14. ... a 101-character city');
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(36, 1, pg_temp.tc()), pg_temp.addrj(1, 'different', 'x') || '{"proposed_city": 12}') $$, '22023', 'doc201_address_bad_type',
  'F15. a number where the city string belongs');
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(36, 1, pg_temp.tc()), pg_temp.addrj(1, 'different', 'x') || '{"proposed_street": {"a": 1}}') $$, '22023', 'doc201_address_bad_type',
  'F16. an object where the street string belongs');
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(36, 1, pg_temp.tc()), pg_temp.addrj(1, 'maybe')) $$, '22023', 'doc201_address_bad_check', 'F17. an unknown address_check');
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(36, 1, pg_temp.tc()), pg_temp.addrj(1, 'same', null, 'NOT-A-HASH')) $$, '22023', 'doc201_address_bad_hash',
  'F18. a malformed on-file hash');
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(36, 1, pg_temp.tc()), pg_temp.addrj(1, 'same') || '{"proposed_city": "Pgtap New City"}') $$, '22023',
  'doc201_address_unexpected_proposal', 'F19. a `same` answer carrying a proposed address');
select throws_ok($$ select public.doc201_file_renewal_with_address('[]'::jsonb, pg_temp.addrj(1, 'same')) $$, '22023', 'doc201_address_bad_payload', 'F20. a non-object submission payload');
select is(public.doc201_file_renewal_with_address(pg_temp.payload(37, 3, pg_temp.tc()) || jsonb_build_object('status', 'approved', 'decided_by', pg_temp.uid(1), 'rejected_reason', 'x'),
    pg_temp.addrj(3, 'same')) ->> 'status', 'ok', 'F21. a payload that also names status / decided_by / rejected_reason is accepted ...');
select is((select concat_ws('/', status, (decided_by is null)::text, (rejected_reason is null)::text) from public.doc201_renewal_submissions where id = pg_temp.sid(37)), 'pending/true/true',
  'F22. ... and those keys are ignored (a caller cannot file a pre-approved submission)');

select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(38, 1, pg_temp.tc()), pg_temp.addrj(1, 'different', 'Pgtap New City') || jsonb_build_object('proposed_street', 'a' || chr(133) || 'b')) $$,
  '22023', 'doc201_address_bad_chars', 'D54. the filing function refuses a C1 control character in a proposed street');

-- the LESP licence upload key 'lesc' is filed under the stored document type security_license: the address row must be keyed to the returned submission id
insert into public.document_types (key, label, requires_expiry)
select 'security_license', 'pgTAP RA licence', true where not exists (select 1 from public.document_types where key = 'security_license');
select is(public.doc201_file_renewal_with_address(pg_temp.payload(41, 9, (select id from public.document_types where key = 'security_license')), pg_temp.addrj(9, 'different', 'Pgtap New City')) ->> 'submission_id',
  pg_temp.sid(41)::text, 'F12. LESC: filing under document type security_license returns the submission id');
select is((select a.address_check || '/' || a.proposed_city from public.doc201_renewal_address a
            join public.doc201_renewal_submissions s on s.id = a.submission_id and s.document_type_id = (select id from public.document_types where key = 'security_license')
           where a.submission_id = pg_temp.sid(41)), 'different/Pgtap New City', 'F13. ... and its address row is keyed to that submission (the reviewer finds the proposal by submission id, never by the lesc key)');

-- G. the filing compare-and-swap (HR changed the address after the app's read)
-- allow: the address on file still equals what the app read (also the cleaned null-safe forms: a blank barangay and a NULL province)
update public.employees set barangay = '', province = null where id = pg_temp.eid(8);
select is(public.doc201_file_renewal_with_address(pg_temp.payload(51, 8, pg_temp.ta()), pg_temp.addrj(8, 'same') || '{"expected_barangay": null}') ->> 'status', 'ok',
  'G1. ALLOW: the on-file address is unchanged (a blank stored value equals the expected NULL): the filing commits');
-- deny: the app read employee 10's address, then HR saved a new street before the filing
create temp table g_old as select street, barangay, city, province from public.employees where id = pg_temp.eid(10);
update public.employees set street = 'pgtap 10 Moved St' where id = pg_temp.eid(10);
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(52, 10, pg_temp.ta()),
    pg_temp.addrj(10, 'same') || (select jsonb_build_object('expected_street', street, 'expected_barangay', barangay, 'expected_city', city, 'expected_province', province) from g_old)) $$,
  'P0001', 'doc201_address_changed', 'G2. DENY: a stale on-file address is refused with the constant message');
select is((select count(*) from public.doc201_renewal_submissions where id = pg_temp.sid(52)) + (select count(*) from public.doc201_renewal_address where submission_id = pg_temp.sid(52)),
  0::bigint, 'G3. ... and neither the submission nor the address row was written');
select is(public.doc201_file_renewal_with_address(pg_temp.payload(52, 10, pg_temp.ta()), pg_temp.addrj(10, 'same')) ->> 'status', 'ok',
  'G4. ALLOW: answering again against the fresh address files');
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(53, 7, pg_temp.ta()), pg_temp.addrj(7, 'same') - 'expected_city') $$,
  '22023', 'doc201_address_bad_payload', 'G5. DENY: a payload without the expected_* keys cannot skip the compare-and-swap');

-- the gate the app authorized on (detachment, status) is compared in the same locked row
insert into public.clients (id, name) values ('ad0a0000-0000-4000-8000-00000000c001', 'pgTAP RA client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('ad0a0000-0000-4000-8000-00000000d001', 'pgTAP RA D1', 'NCR', 'Pgtap City', 'ad0a0000-0000-4000-8000-00000000c001', '2025-01-01');
create temp table g_gate1 as select pg_temp.addrj(10, 'same') as a;
update public.employees set detachment_id = 'ad0a0000-0000-4000-8000-00000000d001' where id = pg_temp.eid(10);
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(54, 10, pg_temp.tb()), (select a from g_gate1)) $$,
  'P0001', 'doc201_filing_gate_changed', 'G6. DENY: a transfer between the app''s read and the filing refuses it (the submission would record the old detachment)');
create temp table g_gate2 as select pg_temp.addrj(10, 'same') as a;
update public.employees set status = 'resigned' where id = pg_temp.eid(10);
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(54, 10, pg_temp.tb()), (select a from g_gate2)) $$,
  'P0001', 'doc201_filing_gate_changed', 'G7. DENY: a status change between the app''s read and the filing refuses it');
select is((select count(*) from public.doc201_renewal_submissions where id = pg_temp.sid(54)) + (select count(*) from public.doc201_renewal_address where submission_id = pg_temp.sid(54)),
  0::bigint, 'G8. ... and nothing was written');
select is(public.doc201_file_renewal_with_address(pg_temp.payload(54, 10, pg_temp.tb()), pg_temp.addrj(10, 'same')) ->> 'status', 'ok',
  'G9. ALLOW: the gate unchanged since the app read it (expected detachment and status equal the locked row): the filing commits');

-- cascade: deleting a submission removes its address row
delete from public.doc201_renewal_submissions where id in (pg_temp.sid(10), pg_temp.sid(31));
select is((select count(*) from public.doc201_renewal_address where submission_id in (pg_temp.sid(10), pg_temp.sid(31))), 0::bigint,
  'X1. the address row goes with its submission (the submit-side rollback deletes the parent only)');

-- ---- H. doc201_employee_gate_for_user (round 4): the supervisor's scope and the guard's address come from ONE statement ----------------
-- Failure caught: a transfer plus a reassignment between two reads handing a supervisor an address of a guard they never had scope over.
-- guard 21 (D1), guard 22 (D2), guard 23 (no detachment), supervisor 24 = user 2 assigned to D1 only; user 20 is reached through linked_user_ids
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('ad0a0000-0000-4000-8000-00000000d002', 'pgTAP RA D2', 'NCR', 'Pgtap City', 'ad0a0000-0000-4000-8000-00000000c001', '2025-01-01');
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id, linked_user_ids, street, barangay, city, province)
select pg_temp.eid(n), 'guard', 'on_duty',
       case n when 21 then 'ad0a0000-0000-4000-8000-00000000d001'::uuid when 22 then 'ad0a0000-0000-4000-8000-00000000d002'::uuid when 24 then 'ad0a0000-0000-4000-8000-00000000d001'::uuid end,
       'pgtap', 'ra-' || n, case n when 24 then pg_temp.uid(2) end,
       case n when 24 then array[pg_temp.uid(20)] else '{}'::uuid[] end,
       'pgtap ' || n || ' Old St', 'Old Brgy ' || n, 'Pgtap Old City', 'Old Prov'
  from unnest(array[21, 22, 23, 24]) n;
insert into public.detachment_supervisors (detachment_id, employee_id) values ('ad0a0000-0000-4000-8000-00000000d001', pg_temp.eid(24));
create function pg_temp.gate(e int, u uuid, a boolean default true) returns text language sql as $$
  select coalesce((select g.in_scope::text || '/' || coalesce(g.street, 'null') || '/' || coalesce(g.detachment_id::text, 'null')
                     from public.doc201_employee_gate_for_user(pg_temp.eid(e), u, a) g), 'norow') $$;
select is(pg_temp.gate(21, pg_temp.uid(2)), 'true/pgtap 21 Old St/ad0a0000-0000-4000-8000-00000000d001',
  'H1. ALLOW: a supervisor assigned to the guard''s detachment gets the gate row, in_scope and the address in one read');
select is(pg_temp.gate(21, pg_temp.uid(2), false), 'true/null/ad0a0000-0000-4000-8000-00000000d001',
  'H2. ... without p_with_address no address is returned (non-address documents)');
select is(pg_temp.gate(22, pg_temp.uid(2)), 'false/null/ad0a0000-0000-4000-8000-00000000d002',
  'H3. DENY: a supervisor of another detachment gets in_scope false and NO address');
update public.employees set detachment_id = 'ad0a0000-0000-4000-8000-00000000d002' where id = pg_temp.eid(21);
select is(pg_temp.gate(21, pg_temp.uid(2)), 'false/null/ad0a0000-0000-4000-8000-00000000d002',
  'H4. DENY: after the guard is transferred away the old supervisor gets no address (scope is judged on the row''s CURRENT detachment)');
insert into public.detachment_supervisors (detachment_id, employee_id) values ('ad0a0000-0000-4000-8000-00000000d002', pg_temp.eid(24));
select is(pg_temp.gate(21, pg_temp.uid(2)), 'true/pgtap 21 Old St/ad0a0000-0000-4000-8000-00000000d002',
  'H5. ALLOW: once the supervisor is assigned to the new detachment, the same read returns the address');
select is(pg_temp.gate(21, pg_temp.uid(20)), 'true/pgtap 21 Old St/ad0a0000-0000-4000-8000-00000000d002',
  'H6. ALLOW: a supervisor reached through linked_user_ids is in scope (the alias-aware rule of getAccessibleDetachmentIds)');
select is(pg_temp.gate(23, pg_temp.uid(2)), 'false/null/null', 'H7. DENY: a guard with no detachment is in nobody''s scope');
select is(pg_temp.gate(21, null), 'false/null/ad0a0000-0000-4000-8000-00000000d002', 'H8. DENY: a NULL user is in no scope');
select is((select count(*) from public.doc201_employee_gate_for_user(gen_random_uuid(), pg_temp.uid(2), true)), 0::bigint, 'H9. no such guard: no row');
select ok(not has_function_privilege('anon', 'public.doc201_employee_gate_for_user(uuid, uuid, boolean)', 'EXECUTE')
      and not has_function_privilege('authenticated', 'public.doc201_employee_gate_for_user(uuid, uuid, boolean)', 'EXECUTE'),
  'H10. DENY: the scoped gate read is not executable by anon / authenticated (nor PUBLIC): no session role can read an address through it');
select ok(has_function_privilege('service_role', 'public.doc201_employee_gate_for_user(uuid, uuid, boolean)', 'EXECUTE')
      and exists (select 1 from pg_proc where oid = 'public.doc201_employee_gate_for_user(uuid, uuid, boolean)'::regprocedure and not prosecdef
                   and exists (select 1 from unnest(proconfig) c where c like 'search_path=public, pg_temp%')),
  'H11. ALLOW: service_role can execute it; it is SECURITY INVOKER with a pinned search_path');

-- I. (round 5) a login held by TWO employee rows has an empty scope (lib/dtr-scope.ts getAccessibleDetachmentIds uses .maybeSingle()). Failure caught: the
-- scope join accepting either holder and granting the UNION of both employees' detachments. The one-holder trigger only blocks NEW links, so the legacy
-- duplicate is built with that trigger switched off inside this transaction.
alter table public.employees disable trigger trg_employees_one_holder_per_account;
insert into public.employees (id, employee_type, status, first_name, last_name, linked_user_ids, street, barangay, city, province)
values (pg_temp.eid(25), 'guard', 'on_duty', 'pgtap', 'ra-25', array[pg_temp.uid(2)], 'pgtap 25 Old St', 'Old Brgy 25', 'Pgtap Old City', 'Old Prov');
alter table public.employees enable trigger trg_employees_one_holder_per_account;
select is(pg_temp.gate(21, pg_temp.uid(2)), 'false/null/ad0a0000-0000-4000-8000-00000000d002',
  'I1. DENY: a login held by two employee rows has no scope: in_scope false and NO address, though one holder is assigned to the guard''s detachment');
select is(pg_temp.gate(21, pg_temp.uid(20)), 'true/pgtap 21 Old St/ad0a0000-0000-4000-8000-00000000d002',
  'I2. ALLOW: a login held by exactly one employee row keeps its scope (the duplicate check does not touch other logins)');
delete from public.employees where id = pg_temp.eid(25);
select is(pg_temp.gate(21, pg_temp.uid(2)), 'true/pgtap 21 Old St/ad0a0000-0000-4000-8000-00000000d002',
  'I3. ALLOW: once the duplicate holder is gone the supervisor is in scope again');

-- J. (round 5) the filing transaction re-checks a supervisor caller's scope (scope_user_id). Failure caught: a supervisor unassigned between the app's
-- gate read and the filing still filing for the guard (guard 21 is in D2; supervisor user 2 is assigned to D1 and D2 by the H fixtures).
select is(public.doc201_file_renewal_with_address(pg_temp.payload(61, 21, pg_temp.ta()), pg_temp.addrj(21, 'same') || jsonb_build_object('scope_user_id', pg_temp.uid(2))) ->> 'status', 'ok',
  'J1. ALLOW: the supervisor is still assigned to the guard''s detachment: the filing commits');
delete from public.detachment_supervisors where detachment_id = 'ad0a0000-0000-4000-8000-00000000d002' and employee_id = pg_temp.eid(24);
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(62, 21, pg_temp.tb()), pg_temp.addrj(21, 'same') || jsonb_build_object('scope_user_id', pg_temp.uid(2))) $$,
  'P0001', 'doc201_filing_gate_changed', 'J2. DENY: the supervisor was unassigned after the app''s gate read: the filing is refused with the gate-changed message');
select is((select count(*) from public.doc201_renewal_submissions where id = pg_temp.sid(62)) + (select count(*) from public.doc201_renewal_address where submission_id = pg_temp.sid(62)),
  0::bigint, 'J3. ... and nothing was written');
select is(public.doc201_file_renewal_with_address(pg_temp.payload(63, 21, pg_temp.tc()), pg_temp.addrj(21, 'same') || '{"scope_user_id": null}') ->> 'status', 'ok',
  'J4. ALLOW: a null scope_user_id (admin / HR / guard caller) makes no scope check: the same unassigned user''s guard still files');
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(64, 21, pg_temp.tb()), pg_temp.addrj(21, 'same') || '{"scope_user_id": "not-a-uuid"}') $$,
  '22023', 'doc201_address_bad_payload', 'J5. DENY: a scope_user_id that is not a uuid is refused with the constant message (no cast error echoing the input)');

-- K. (round 6) the filing locks the supervisor's OWN account link before it re-asks the scope verdict. Failure caught: an admin unlink / account move
-- (employees.user_id or linked_user_ids) committing between the in-transaction scope check and the inserts, so a supervisor who just lost the account
-- still files. A single session cannot interleave two transactions, so K1 proves the unlinked login is refused and K2 proves the holder-row FOR SHARE lock
-- is taken in the function body BEFORE the verdict is asked (the lock is what makes the unlink wait for the filing).
insert into public.detachment_supervisors (detachment_id, employee_id) values ('ad0a0000-0000-4000-8000-00000000d002', pg_temp.eid(24));
update public.employees set user_id = null where id = pg_temp.eid(24);
select throws_ok($$ select public.doc201_file_renewal_with_address(pg_temp.payload(65, 21, pg_temp.tb()), pg_temp.addrj(21, 'same') || jsonb_build_object('scope_user_id', pg_temp.uid(2))) $$,
  'P0001', 'doc201_filing_gate_changed', 'K1. DENY: the supervisor''s login was unlinked from the assigned employee row: the filing is refused even though the assignment row still exists');
select ok(exists (select 1 from pg_proc p where p.oid = 'public.doc201_file_renewal_with_address(jsonb, jsonb)'::regprocedure
                    and position('h.user_id = v_scope OR v_scope = ANY (h.linked_user_ids) FOR SHARE' in p.prosrc) > 0
                    and position('h.user_id = v_scope OR v_scope = ANY (h.linked_user_ids) FOR SHARE' in p.prosrc) < position('doc201_employee_gate_for_user(v_emp, v_scope' in p.prosrc)),
  'K2. the holder rows of scope_user_id are locked FOR SHARE before the scope verdict is asked (an unlink waits for the filing)');
-- (round 7) a lock that finds no row proves nothing: each refuses, and the holder's own assignment is locked, all BEFORE the verdict is asked.
select ok((select position('FOR SHARE;' || E'\n    IF NOT FOUND THEN' in p.prosrc) > 0
               and position('FOR SHARE OF ds;' || E'\n    IF NOT FOUND THEN' in p.prosrc) > 0
               and position('FOR SHARE OF ds;' in p.prosrc) < position('doc201_employee_gate_for_user(v_emp, v_scope' in p.prosrc)
               and position('h.user_id = v_scope OR v_scope = ANY (h.linked_user_ids) FOR SHARE;' in p.prosrc) < position('FOR SHARE OF ds;' in p.prosrc)
          from pg_proc p where p.oid = 'public.doc201_file_renewal_with_address(jsonb, jsonb)'::regprocedure),
  'K3. a holder lock that finds no row refuses, and so does the holder''s own assignment lock (FOR SHARE OF ds), both before the verdict is asked');

-- ---- R. under REAL roles -------------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"ad0a0000-0000-4000-b000-00000000000a","role":"authenticated"}', true);   -- guard
select throws_ok($$ select count(*) from public.doc201_renewal_address $$, '42501', null, 'R1. a guard session cannot select the table');
select throws_ok($$ select s.id, (select to_jsonb(a) from public.doc201_renewal_address a where a.submission_id = s.id) from public.doc201_renewal_submissions s $$,
  '42501', null, 'R2. ... nor embed it from the submissions (the PostgREST embed shape)');
select throws_ok($$ select count(*) from public.doc201_renewal_address_waiting() $$, '42501', null, 'R3. ... nor call the waiting list');
select throws_ok($$ select count(*) from public.doc201_renewal_address_waiting_among(array[gen_random_uuid()]) $$, '42501', null, 'R3b. ... nor the membership read');
select set_config('request.jwt.claims', '{"sub":"ad0a0000-0000-4000-b000-000000000002","role":"authenticated"}', true);   -- supervisor
select throws_ok($$ select count(*) from public.doc201_renewal_address $$, '42501', null, 'R4. a supervisor session cannot select the table');
select throws_ok($$ select s.id, (select to_jsonb(a) from public.doc201_renewal_address a where a.submission_id = s.id) from public.doc201_renewal_submissions s $$,
  '42501', null, 'R5. ... nor embed it');
select throws_ok($$ select public.doc201_renewal_decide_address(gen_random_uuid(), gen_random_uuid(), 'kept_old', null, null, null, null, null, null, null, null) $$,
  '42501', null, 'R6. ... nor call the decision function (it would write an employee''s address)');
select set_config('request.jwt.claims', '{"sub":"ad0a0000-0000-4000-b000-000000000001","role":"authenticated"}', true);   -- admin
select throws_ok($$ select count(*) from public.doc201_renewal_address $$, '42501', null, 'R7. an admin-shaped session cannot select the table either');
select throws_ok($$ select s.id, (select to_jsonb(a) from public.doc201_renewal_address a where a.submission_id = s.id) from public.doc201_renewal_submissions s $$,
  '42501', null, 'R8. ... nor embed it');
select throws_ok($$ insert into public.doc201_renewal_address (submission_id, address_check, address_on_file_hash) values (gen_random_uuid(), 'same', repeat('a', 64)) $$,
  '42501', null, 'R9. ... nor insert');
select throws_ok($$ update public.doc201_renewal_address set address_check = 'same' $$, '42501', null, 'R10. ... nor update');
select throws_ok($$ select public.doc201_file_renewal_with_address('{}'::jsonb, '{}'::jsonb) $$, '42501', null, 'R11. ... nor call the filing function');
select ok(not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'v_doc201_renewal_submissions'
                       and (column_name like 'address%' or column_name ~ '^proposed_(street|barangay|city|province)$')),
  'R12. the submissions view every signed-in role reads carries no address column');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.doc201_renewal_address $$, '42501', null, 'R13. anon cannot select the table');
select throws_ok($$ select count(*) from public.doc201_renewal_address_waiting() $$, '42501', null, 'R14. anon cannot call the waiting list');
select throws_ok($$ select count(*) from public.doc201_renewal_address_waiting_among(array[gen_random_uuid()]) $$, '42501', null, 'R14b. anon cannot call the membership read');
reset role;
set local role service_role;
select is((select count(*) from public.doc201_renewal_address where submission_id = 'ad0a0000-0000-4000-a000-000000000004'), 1::bigint, 'R15. ALLOW: service_role reads the table');
select is((select count(*) from public.doc201_renewal_address_waiting()), 2::bigint, 'R16. ALLOW: service_role calls the waiting list (rows 5 and 14 remain undecided)');
select is((select count(*) from public.doc201_renewal_address_waiting_among(array['ad0a0000-0000-4000-a000-000000000005'::uuid, 'ad0a0000-0000-4000-a000-00000000000e', 'ad0a0000-0000-4000-a000-000000000007'])),
  2::bigint, 'R16b. ALLOW: service_role calls the membership read (rows 5 and 14 are waiting, 7 is pending)');
select is(public.doc201_renewal_decide_address('ad0a0000-0000-4000-a000-000000000005', 'ad0a0000-0000-4000-b000-000000000001', 'kept_old', null, null, null, null, null, null, null, null) ->> 'status', 'kept_old',
  'R17. ALLOW: service_role decides (the same invoker function the approve action calls)');
reset role;

-- ---- A. doc201_apply_renewal claim check (20270108100400, required by 20270108100500) -----------------------------------
-- submissions 7 (pending), 8 (approved, no event yet), 9 (rejected) of employee 7; payload as the app sends it (claim_id = the attempt's own id)
create function pg_temp.cid(n int) returns uuid language sql immutable as $$ select ('ad0a0000-0000-4000-c000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.apl(n int, typ uuid, claim date, with_claim boolean default true, cid uuid default pg_temp.cid(1)) returns jsonb language sql as $$
  select jsonb_build_object('employee_id', pg_temp.eid(7), 'document_type_id', typ, 'submission_id', pg_temp.sid(n),
    'expiry_date', '2031-01-01'::date, 'document_number', 'N-A', 'file_path', 'p/a' || n, 'file_name', 'x', 'file_size', 1, 'mime_type', 'image/png',
    'reminded_thresholds', '[]'::jsonb, 'updated_by', pg_temp.uid(1), 'is_lesc', false, 'event_kind', 'renewed',
    'old_expiry', null, 'new_expiry', '2031-01-01'::date)
    || case when with_claim then jsonb_build_object('claim_expiry', claim, 'claim_id', cid) else '{}'::jsonb end $$;
select throws_ok($$ select public.doc201_apply_renewal(pg_temp.apl(9, pg_temp.tc(), '2031-01-01')) $$, 'P0001', 'doc201_claim_lost',
  'A1. DENY: a submission that was rejected meanwhile refuses the apply');
select is((select count(*) from public.employee_document_events where submission_id = pg_temp.sid(9))
        + (select count(*) from public.employee_document_records where employee_id = pg_temp.eid(7) and document_type_id = pg_temp.tc()), 0::bigint,
  'A2. ... and nothing was written (no event, no record)');
select throws_ok($$ select public.doc201_apply_renewal(pg_temp.apl(7, pg_temp.ta(), '2031-01-01')) $$, 'P0001', 'doc201_claim_lost',
  'A3. DENY: a claim put back to pending refuses the apply');
update public.doc201_renewal_submissions set approved_expiry = '2031-01-01', decided_by = pg_temp.uid(2), claim_id = pg_temp.cid(1) where id = pg_temp.sid(8);
select throws_ok($$ select public.doc201_apply_renewal(pg_temp.apl(8, pg_temp.tb(), '2031-01-01')) $$, 'P0001', 'doc201_claim_lost',
  'A4. DENY: a claim held by another reviewer refuses the apply');
update public.doc201_renewal_submissions set decided_by = pg_temp.uid(1) where id = pg_temp.sid(8);
select throws_ok($$ select public.doc201_apply_renewal(pg_temp.apl(8, pg_temp.tb(), '2032-02-02')) $$, 'P0001', 'doc201_claim_lost',
  'A5. DENY: a claim with a different approved_expiry refuses the apply');
select throws_ok($$ select public.doc201_apply_renewal(pg_temp.apl(8, pg_temp.tb(), '2031-01-01', true, pg_temp.cid(2))) $$, 'P0001', 'doc201_claim_lost',
  'A5b. DENY: the same reviewer and expiry with ANOTHER attempt''s claim_id is refused: an older call cannot consume a newer attempt''s claim');
select throws_ok($$ select public.doc201_apply_renewal(pg_temp.apl(8, pg_temp.tb(), '2031-01-01', false)) $$, 'P0001', 'doc201_claim_lost',
  'A5c. DENY: a payload for a submission without claim_id is refused (an old app instance cannot skip the check; 20270108100500)');
select lives_ok($$ select public.doc201_apply_renewal(pg_temp.apl(8, pg_temp.tb(), '2031-01-01')) $$, 'A6. ALLOW: the apply of the live claim succeeds');
select is((select status || '/' || coalesce(claim_id::text, 'null') || '/' || (applied_claim_id = pg_temp.cid(1))::text from public.doc201_renewal_submissions where id = pg_temp.sid(8)),
  'approved/null/true', 'A6b. ... it stays approved, consumed the claim (claim_id NULL) and recorded this attempt as applied (applied_claim_id)');
create function pg_temp.revert8() returns bigint language plpgsql as $$
declare n bigint;
begin
  update public.doc201_renewal_submissions set status = 'pending' where id = pg_temp.sid(8) and status = 'approved' and claim_id = pg_temp.cid(1);
  get diagnostics n = row_count;
  return n;
end $$;
select is(pg_temp.revert8(), 0::bigint, 'A6c. DENY: the app''s revert, guarded by claim_id, misses after the apply committed (status stays approved)');
select throws_ok($$ select public.doc201_apply_renewal(pg_temp.apl(8, pg_temp.tb(), '2031-01-01')) $$, 'P0001', 'doc201_claim_lost',
  'A6d. DENY: the same payload again is refused (the claim was consumed)');
select is((select count(*) from public.employee_document_events where submission_id = pg_temp.sid(8)), 1::bigint, 'A7. ... and wrote its event');
-- the table keeps only a SELECT policy, so a session role's UPDATE matches no row (the grant alone would allow it): literal ids, pg_temp is not reachable under the role
set local role authenticated;
with u as (update public.doc201_renewal_submissions set claim_id = 'ad0a0000-0000-4000-c000-0000000000ff', applied_claim_id = 'ad0a0000-0000-4000-c000-0000000000ff'
            where id = 'ad0a0000-0000-4000-a000-000000000008' returning 1)
select is((select count(*) from u), 0::bigint, 'A8. DENY: a session role cannot write the claim columns (a reviewer could not forge a claim_id)');
reset role;
select ok((select claim_id is null and applied_claim_id = pg_temp.cid(1) from public.doc201_renewal_submissions where id = pg_temp.sid(8)),
  'A9. ... and the row is unchanged (claim consumed, this attempt''s applied id intact)');

-- ---- U. one history row per address decision (20270215100100_audit_log_one_address_decision.sql) ---------------------------
-- Failure this block catches: two near-simultaneous decision calls both write a history row for one decision (finishAddress' check-then-insert
-- on audit_log lets both through). Rows are inserted as the privileged connection, as the service-role client does; the ids are synthetic text.
select lives_ok($$ insert into public.audit_log (action, resource_type, resource_id) values ('doc201_renewal.address_decision', 'doc201_renewal_submissions', 'pgtap-ra-dec-a') $$,
  'U1. ALLOW: the first address_decision row of a submission is written');
select lives_ok($$ insert into public.audit_log (action, resource_type, resource_id) values ('doc201_renewal.approve', 'doc201_renewal_submissions', 'pgtap-ra-dec-a') $$,
  'U2. ALLOW: another action on the same submission is not constrained');
select lives_ok($$ insert into public.audit_log (action, resource_type, resource_id) values ('doc201_renewal.address_decision', 'doc201_renewal_submissions', 'pgtap-ra-dec-b') $$,
  'U3. ALLOW: the decision row of a different submission is written');
select throws_ok($$ insert into public.audit_log (action, resource_type, resource_id) values ('doc201_renewal.address_decision', 'doc201_renewal_submissions', 'pgtap-ra-dec-a') $$,
  '23505', null, 'U4. DENY: a second address_decision row for the same submission is refused (unique_violation)');
select ok(exists (select 1 from pg_indexes where schemaname = 'public' and tablename = 'audit_log' and indexname = 'audit_log_one_address_decision_uq'
                   and indexdef like 'CREATE UNIQUE INDEX%' and indexdef like '%(resource_id)%' and indexdef like '%WHERE%doc201_renewal.address_decision%'),
  'U5. audit_log_one_address_decision_uq exists, is UNIQUE on resource_id and partial to the address_decision action');

select * from finish();
rollback;
