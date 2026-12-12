-- RLS proof for issue #2798 (migrations 20270116100800 policies, 20270116100700 scaffold RPC): writing public.clients through a session needs the Clients EDIT right, not just the admin tier.
-- Executed as the real session roles (set local role + request.jwt.claims). Run by `supabase test db` (scripts/verify.mjs db step). Synthetic fixtures only; everything rolls back.
--   * allow: an admin with the Clients edit right (super admin, free classification) still UPDATEs (incl. uirs_required) / INSERTs / DELETEs
--   * deny: an admin whose classification has a 'write' or 'all' restriction on Clients changes 0 rows (UPDATE / DELETE) and cannot INSERT
--   * INSERT depends on the Clients right ALONE: a Website Leads editor who only views Clients cannot insert directly, and a Clients editor restricted on Website Leads still can
--   * website_leads_scaffold_client(): allow = a Website Leads editor who only views Clients creates a name-only client and stamps the won inquiry (or links an existing client);
--     deny = no Website Leads edit right / non-admin / inactive / anon write nothing; a reserved SP name, a missing client, a lead that is not won, converted or already scaffolded is refused
--   * the RPC binds the client to the inquiry's own company (R6-B1: a name or client that is not that company is refused; R7-B2: a new client is named exactly the trimmed company), links the existing same-name client instead of
--     inserting a twin (R6-B3), refuses a non-object meta without inserting (R6-B4); the two-session races (R6-B2 revocation vs the RPC, R6-B3 two leads of one company) are
--     proven in scripts/sql-arms/20270116100700-website-leads-scaffold-client-races.mjs; public.normalize_client_name() gives the TypeScript function's output for the shared fixture list
--   * deny: a non-admin and an inactive admin
begin;
create extension if not exists pgtap with schema extensions;
select plan(49);

insert into auth.users (id, email, aud, role) values
  ('f6000000-0000-4000-8000-000000000001', 'pgtap-ce-sa@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f6000000-0000-4000-8000-000000000002', 'pgtap-ce-free@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f6000000-0000-4000-8000-000000000003', 'pgtap-ce-write@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f6000000-0000-4000-8000-000000000004', 'pgtap-ce-all@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f6000000-0000-4000-8000-000000000005', 'pgtap-ce-sup@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f6000000-0000-4000-8000-000000000006', 'pgtap-ce-inact@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin','super_admin'], status = 'active' where id = 'f6000000-0000-4000-8000-000000000001';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment'] where id = 'f6000000-0000-4000-8000-000000000002';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['accounting'] where id = 'f6000000-0000-4000-8000-000000000003';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['materials'] where id = 'f6000000-0000-4000-8000-000000000004';
update public.profiles set roles = array['supervisor'], status = 'active', admin_classifications = array['deployment'] where id = 'f6000000-0000-4000-8000-000000000005';
update public.profiles set roles = array['admin','super_admin'], status = 'inactive' where id = 'f6000000-0000-4000-8000-000000000006';
-- accounting: view-only on Clients AND website-leads ('write' restricted); materials: view-only on Clients ('all' restricted) but free on website-leads;
-- deployment: free on Clients but view-only on website-leads, so its INSERT proves the Clients right alone is enough
delete from public.admin_section_restrictions where section_key in ('clients', 'website-leads');
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('accounting', 'clients', 'write'), ('accounting', 'website-leads', 'write'), ('materials', 'clients', 'all'), ('deployment', 'website-leads', 'write');

-- a session write that reports its row count (0 = RLS hid the row)
create function pg_temp.upd(p_sql text) returns integer language plpgsql as $f$
declare n integer;
begin execute p_sql; get diagnostics n = row_count; return n; end;
$f$;
grant execute on function pg_temp.upd(text) to public;

-- one client row per actor (each actor updates then deletes its own)
insert into public.clients (id, name) values
  ('c6000000-0000-4000-8000-000000000001', 'pgTAP CE client 1'), ('c6000000-0000-4000-8000-000000000002', 'pgTAP CE client 2'),
  ('c6000000-0000-4000-8000-000000000003', 'pgTAP CE client 3'), ('c6000000-0000-4000-8000-000000000004', 'pgTAP CE client 4'),
  ('c6000000-0000-4000-8000-000000000005', 'pgTAP CE client 5'), ('c6000000-0000-4000-8000-000000000006', 'pgTAP CE client 6');

-- ---- allow: super admin
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select lives_ok($$ insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('operations', 'website-leads', 'write') $$,
  'a super admin still writes a website-leads restriction (the edit-right lock trigger is SECURITY DEFINER, so RLS does not stop it taking the advisory key)');
select is(pg_temp.upd('update public.clients set uirs_required = true, name = ''pgTAP CE client 1b'' where id = ''c6000000-0000-4000-8000-000000000001'''), 1,
  'a Clients editor (super admin) still updates a client, uirs_required included (the edit-right gate must not lock real editors out)');
select lives_ok($$ insert into public.clients (name) values ('pgTAP CE new by sa') $$, 'a Clients editor (super admin) still creates a client');
select is(pg_temp.upd('delete from public.clients where id = ''c6000000-0000-4000-8000-000000000001'''), 1, 'a Clients editor (super admin) still deletes a client');

-- ---- allow: admin with a free classification
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select is(pg_temp.upd('update public.clients set logo_public = true, name = ''pgTAP CE client 2b'' where id = ''c6000000-0000-4000-8000-000000000002'''), 1,
  'an admin whose classification has no Clients restriction still updates a client');
select lives_ok($$ insert into public.clients (name) values ('pgTAP CE new by free') $$, 'an admin with no Clients restriction still creates a client (and is restricted on website-leads: INSERT needs the Clients right alone)');
select is(pg_temp.upd('delete from public.clients where id = ''c6000000-0000-4000-8000-000000000002'''), 1, 'an admin with no Clients restriction still deletes a client');

-- ---- deny: classification restricted from writing Clients ('write'; also restricted on website-leads)
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
select is(pg_temp.upd('update public.clients set name = ''pgTAP CE hijacked 3'' where id = ''c6000000-0000-4000-8000-000000000003'''), 0,
  'a Clients view-only admin (write restriction) changes no client row through the Data API (the hole in #2798)');
select is(pg_temp.upd('update public.clients set uirs_required = true where id = ''c6000000-0000-4000-8000-000000000003'''), 0,
  'a Clients view-only admin (write restriction) cannot flip uirs_required');
select is(pg_temp.upd('delete from public.clients where id = ''c6000000-0000-4000-8000-000000000003'''), 0,
  'a Clients view-only admin (write restriction) deletes no client row');
select throws_ok($$ insert into public.clients (name) values ('pgTAP CE new by write') $$, '42501', null,
  'an admin restricted from writing both Clients and website-leads cannot insert a client');

-- ---- deny: classification restricted from ALL on Clients only (free on website-leads)
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is(pg_temp.upd('update public.clients set name = ''pgTAP CE hijacked 4'' where id = ''c6000000-0000-4000-8000-000000000004'''), 0,
  'a Clients view-only admin (all restriction) changes no client row through the Data API');
select is(pg_temp.upd('delete from public.clients where id = ''c6000000-0000-4000-8000-000000000004'''), 0,
  'a Clients view-only admin (all restriction) deletes no client row');
select is((select count(*)::int from public.clients where id = 'c6000000-0000-4000-8000-000000000004'), 1,
  'reads are untouched: the Clients view-only admin still reads the client');
select throws_ok($$ insert into public.clients (name) values ('pgTAP CE new by website-leads editor') $$, '42501', null,
  'a Website Leads editor who only views Clients cannot insert a client directly (bulkScaffoldClients goes through website_leads_scaffold_client)');

-- ---- deny: non-admin and inactive admin
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
select is(pg_temp.upd('update public.clients set name = ''pgTAP CE hijacked 5'' where id = ''c6000000-0000-4000-8000-000000000005'''), 0, 'a non-admin updates no client row');
select is(pg_temp.upd('delete from public.clients where id = ''c6000000-0000-4000-8000-000000000005'''), 0, 'a non-admin deletes no client row');
select throws_ok($$ insert into public.clients (name) values ('pgTAP CE new by supervisor') $$, '42501', null, 'a non-admin cannot insert a client');

select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000006","role":"authenticated"}', true);
select is(pg_temp.upd('update public.clients set name = ''pgTAP CE hijacked 6'' where id = ''c6000000-0000-4000-8000-000000000006'''), 0, 'an inactive super admin updates no client row');
select throws_ok($$ insert into public.clients (name) values ('pgTAP CE new by inactive') $$, '42501', null, 'an inactive super admin cannot insert a client');

-- ---- the denied writes left the data alone
reset role;
select is((select name from public.clients where id = 'c6000000-0000-4000-8000-000000000003'), 'pgTAP CE client 3', 'the denied writes left the client row unchanged');

-- ---- website_leads_scaffold_client(): fixtures (won leads; i4 not won; i5 already converted)
insert into public.website_inquiries (id, company, contact_person, status, meta) values
  ('e6000000-0000-4000-8000-000000000001', 'pgTAP WL co 1', 'pgTAP', 'won', '{}'),
  ('e6000000-0000-4000-8000-000000000002', 'pgTAP CE client 4', 'pgTAP', 'won', '{}'),
  ('e6000000-0000-4000-8000-000000000003', 'pgTAP WL co 3', 'pgTAP', 'won', '{}'),
  ('e6000000-0000-4000-8000-000000000004', 'pgTAP WL co 4', 'pgTAP', 'new', '{}'),
  ('e6000000-0000-4000-8000-000000000005', 'pgTAP WL co 5', 'pgTAP', 'won', '{"converted":{"detachment_id":"d","client_id":null,"at":"x","by":null}}'),
  ('e6000000-0000-4000-8000-000000000006', 'McDonalds', 'pgTAP', 'won', '{}'),
  ('e6000000-0000-4000-8000-000000000007', 'pgTAP WL co 7', 'pgTAP', 'won', '{}'),
  ('e6000000-0000-4000-8000-000000000008', 'pgTAP WL co 8', 'pgTAP', 'won', '{}'),
  ('e6000000-0000-4000-8000-000000000009', 'Inc.', 'pgTAP', 'won', '{}'),
  ('e6000000-0000-4000-8000-00000000000a', 'pgTAP WL Co 1 Inc.', 'pgTAP', 'won', '{}'),
  ('e6000000-0000-4000-8000-00000000000b', 'pgTAP WL co 11', 'pgTAP', 'won', '[]'),
  ('e6000000-0000-4000-8000-00000000000c', '  pgTAP WL Zed Inc  ', 'pgTAP', 'won', '{}');

-- ---- allow: actor 4 views Clients only ('all' restriction) but edits Website Leads
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select lives_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000001', null, '  pgTAP WL co 1  ') $$,
  'a Website Leads editor who only views Clients creates the client for a won lead through the RPC');
select lives_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000002', 'c6000000-0000-4000-8000-000000000004', null) $$,
  'the same editor links an existing client to a second won lead');
select throws_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000001', null, 'pgTAP WL again') $$, 'P0001', 'website_lead_not_open',
  'an already scaffolded lead is refused (no second client for the same lead)');
select throws_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000004', null, 'pgTAP WL not won') $$, 'P0001', 'website_lead_not_open',
  'a lead that is not won is refused');
select throws_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000005', null, 'pgTAP WL converted') $$, 'P0001', 'website_lead_not_open',
  'a lead already converted to a detachment is refused');
select throws_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000006', null, 'McDonalds') $$, 'P0001', 'website_lead_reserved_name',
  'a reserved SP client name is refused (the definer insert would skip trg_clients_reserved_sp_names)');
select throws_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000007', 'c6000000-0000-4000-8000-0000000000ff', null) $$, 'P0001', 'website_lead_client_missing',
  'linking a client that does not exist is refused');
select throws_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000007', null, null) $$, 'P0001', 'website_lead_bad_args',
  'neither a client nor a name is refused');
select throws_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000008', null, 'pgTAP WL unrelated name') $$, 'P0001', 'website_lead_name_mismatch',
  'a name that is not the inquiry''s company is refused (R6-B1: no client under an unrelated name)');
select throws_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000008', 'c6000000-0000-4000-8000-000000000004', null) $$, 'P0001', 'website_lead_name_mismatch',
  'linking a client that is not the inquiry''s company is refused (R6-B1)');
select throws_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000009', null, 'Inc') $$, 'P0001', 'website_lead_name_mismatch',
  'a company that normalizes to nothing is refused even when the name normalizes to nothing too');
select lives_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-00000000000a', null, 'pgTAP WL Co 1 Inc.') $$,
  'a second lead of the same company (same normalized name) is scaffolded');
select throws_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-00000000000b', null, 'pgTAP WL co 11') $$, 'P0001', 'website_lead_not_open',
  'a won lead whose meta is not a JSON object is refused (R6-B4: the stamp could not be kept, so a retry would insert another client)');
select lives_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-00000000000c', null, 'pgTAP WL Zed 東京, LLC!') $$,
  'a name that only normalizes equal to the company (extra punctuation, non-Latin text, a legal suffix) is accepted as the match test');

-- ---- deny: no Website Leads edit right (actor 2 restricted on website-leads, actor 3 too), a non-admin, an inactive admin: each gets 42501 and writes nothing
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select throws_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000003', null, 'pgTAP WL denied 2') $$, '42501', null,
  'a Clients editor restricted from writing Website Leads cannot scaffold a client');
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000003","role":"authenticated"}', true);
select throws_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000003', null, 'pgTAP WL denied 3') $$, '42501', null,
  'an admin restricted from writing Website Leads and Clients cannot scaffold a client');
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000005","role":"authenticated"}', true);
select throws_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000003', null, 'pgTAP WL denied 5') $$, '42501', null,
  'a non-admin cannot scaffold a client');
select set_config('request.jwt.claims', '{"sub":"f6000000-0000-4000-8000-000000000006","role":"authenticated"}', true);
select throws_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000003', null, 'pgTAP WL denied 6') $$, '42501', null,
  'an inactive super admin cannot scaffold a client');
reset role;
set local role anon;
select throws_ok($$ select public.website_leads_scaffold_client('e6000000-0000-4000-8000-000000000003', null, 'pgTAP WL denied anon') $$, '42501', null,
  'anon cannot execute the RPC at all');
reset role;
select is((select count(*)::int from public.clients where name = 'pgTAP WL co 1'), 1, 'the RPC inserted exactly one client, with the name trimmed');
select is((select array_agg(name) from public.clients where name like 'pgTAP WL Zed%'), array['pgTAP WL Zed Inc'],
  'the new client is named exactly the trimmed company of the locked inquiry, never the caller''s p_name (R7-B2)');
select is((select count(*)::int from public.clients where name like 'pgTAP WL%' and name not in ('pgTAP WL co 1', 'pgTAP WL Zed Inc')), 0,
  'no refused call (denied, reserved, not open, wrong name, non-object meta) inserted a client, and the same-company lead inserted none');
select is((select meta -> 'client_scaffold' ->> 'client_id' from public.website_inquiries where id = 'e6000000-0000-4000-8000-000000000001'),
  (select id::text from public.clients where name = 'pgTAP WL co 1'), 'the created client is stamped on the lead');
select is((select (meta -> 'client_scaffold' ->> 'client_id') || ':' || (meta -> 'client_scaffold' ->> 'matched') from public.website_inquiries where id = 'e6000000-0000-4000-8000-00000000000a'),
  (select id::text from public.clients where name = 'pgTAP WL co 1') || ':true', 'the same-company lead is stamped with the existing client, matched = true (R6-B3: no twin)');
select is((select (meta -> 'client_scaffold' ->> 'by') || ':' || (meta -> 'client_scaffold' ->> 'matched') from public.website_inquiries where id = 'e6000000-0000-4000-8000-000000000001'),
  'f6000000-0000-4000-8000-000000000004:false', 'the stamp records the caller and matched = false for a created client');
select is((select (meta -> 'client_scaffold' ->> 'client_id') || ':' || (meta -> 'client_scaffold' ->> 'matched') from public.website_inquiries where id = 'e6000000-0000-4000-8000-000000000002'),
  'c6000000-0000-4000-8000-000000000004:true', 'the linked client is stamped with matched = true');
select is((select meta from public.website_inquiries where id = 'e6000000-0000-4000-8000-000000000003'), '{}'::jsonb, 'a lead the denied callers tried to scaffold is untouched');

-- ---- normalize_client_name() parity: the same fixture list lib/website-leads/__tests__/client-match.test.ts runs through normalizeClientName (the Vitest test compares this block verbatim)
select is((select array_agg(v.i) from (values
-- BEGIN client-name parity values
  (U&'', U&''),
  (U&'   ', U&''),
  (U&'Globe Telecom, Inc.', U&'globe telecom'),
  (U&'globe telecom', U&'globe telecom'),
  (U&'  ACME   Co.  ', U&'acme'),
  (U&'Allied Security Services', U&'allied security services'),
  (U&'Allied Security', U&'allied security'),
  (U&'Smith & Sons Ltd.', U&'smith sons'),
  (U&'Inc', U&''),
  (U&'Co. Company LLC', U&''),
  (U&'co-op Corporation', U&'op'),
  (U&'coinc incorporated', U&'coinc'),
  (U&'A1-B2 Limited', U&'a1 b2'),
  (U&'Caf\00e9 \00d1and\00fa Corp', U&'cafe nandu'),
  (U&'Cafe\0301 N\0303andu\0301 Corp', U&'cafe nandu'),
  (U&'Zo\00eb\2019s Co', U&'zoe s'),
  (U&'\0130stanbul Ltd', U&'istanbul'),
  (U&'Stra\00dfe Inc', U&'stra e'),
  (U&'\ff21\ff22\ff23 Holdings', U&'holdings'),
  (U&'Mc Donalds', U&'mc donalds'),
  (U&'McDonald\2019s', U&'mcdonald s'),
  (U&'Tab\0009New\000aLine Inc', U&'tab new line'),
  (U&'pgTAP WL co 1', U&'pgtap wl 1'),
  (U&'pgTAP WL Co 1 Inc.', U&'pgtap wl 1'),
  (U&'\212a Corp', U&'k')
-- END client-name parity values
) as v(i, e) where public.normalize_client_name(v.i) is distinct from v.e), null::text[], 'normalize_client_name gives normalizeClientName''s output for every parity fixture');

select * from finish();
rollback;
