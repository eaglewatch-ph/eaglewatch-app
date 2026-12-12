-- Proof for migration 20270118130100 (#2938): the client signing token of public.dmc_sign_tokens is not readable by any signed-in account,
-- and no signed-in account writes the table (#3032; only the service role does, through sendForDigitalSigning and the client portal). Run by `supabase test db` as the REAL session roles (`set local role` +
-- request.jwt.claims). Everything rolls back; synthetic fixtures only.
--
-- Failures this catches in production:
--   * a view-only admin (classification restricted 'write' or 'all' on manhour-dmc) selecting a live token and signing a DMC as the client at
--     /client-portal/dmc/<token>;
--   * the same admin inserting a token of their own choosing (the signing link is then known without ever reading one), or revoking / deleting
--     the client's live token;
--   * the column grant going too far (an editor admin or super admin reading token back) or too far the other way (the detail page's status
--     indicator, which reads revoked_at / expires_at / last_seen_at / created_at, or the service-role writes failing);
--   * an admin restricted 'read' on manhour-dmc (the page refuses them, sendForDigitalSigning refuses them) still reading every client's signing
--     status, or writing, through the FOR ALL edit policy that is OR'ed with the view policy;
--   * an admin whose only classification is 'all'-restricted on manhour-dmc (the page refuses them) still reading every client's signing
--     status through the table;
--   * anon reaching the table at all;
--   * an older build (Vercel Skew Protection keeps a pre-deploy tab on it) logging the raw token as the audit resource_id of 'dmc.token_issued'
--     after the cutover revoke, where a super admin reads it.
--   * (#3032) an editor admin, who may edit the section, writing the table through PostgREST: rewriting a client's live token / expiry so the
--     emailed link dies and the editor holds a working one, issuing a link of their own choosing for a paper-only client (the opt-in and email
--     checks live only in sendForDigitalSigning), deleting the row that records who issued a link, or revoking a link (an old-build tab that
--     still revokes-then-inserts would kill a link it can no longer replace); or the service role (sendForDigitalSigning, client portal) losing
--     the writes it needs.
--   * (#3032 R2/R3) dmc_issue_sign_token, service_role only (a signed-in editor calling it through PostgREST would replace the client's link with no
--     audit row and no email): a view-only / all- / read-restricted admin issuing one anyway (the
--     old INSERT policy refused them in the database; the function must too), a link for a paper-only client, anon executing it, two sends for
--     one client + period leaving anything but exactly ONE live link (the second send must revoke the first's token, never the other way round).
--   * (#3183) a DMC editor posting a crafted period code (markup, even one an editor wrote into a live document; a voided-only, signed-only or another client's period; NULL / blank) getting a stored
--     token for a period that does not exist, and so a company-branded email with chosen text beside a real signing link.
--   * (PR #3294 R3) a DMC editor editing an unsigned document's period_end so the client email names a period outside the payroll calendar; and the period
--     bounds returned for the email (earliest start / latest end of the live unsigned documents, a signed one excluded).
-- Actors: E admin, unrestricted classification · V admin restricted 'write' on manhour-dmc · W admin restricted 'all' · R admin restricted 'read' · S super_admin.
begin;
create extension if not exists pgtap with schema extensions;
select plan(99);

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('29380000-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
-- rows a statement changed (a row an RLS policy hides is simply not counted, with no error)
create function pg_temp.n(q text) returns int language plpgsql as $f$ declare c int; begin execute q; get diagnostics c = row_count; return c; end $f$;
grant execute on function pg_temp.u(int), pg_temp.n(text) to public;

-- ---- fixtures ------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
select pg_temp.u(n), 'pgtap-dst-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 7) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['manhour'] where id = pg_temp.u(1);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['accounting'] where id = pg_temp.u(2);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['hr'] where id = pg_temp.u(3);
update public.profiles set roles = array['super_admin'], status = 'active', admin_classifications = '{}' where id = pg_temp.u(4);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['operations'] where id = pg_temp.u(5);
-- 6 / 7: admins with NO restriction on manhour-dmc but restricted on the PARENT 'manhour' section ('read' / 'all'): the Manhour layout refuses them (#3175 R2-F2)
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['discipline'] where id = pg_temp.u(6);
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['materials'] where id = pg_temp.u(7);
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('accounting', 'manhour-dmc', 'write'), ('hr', 'manhour-dmc', 'all'), ('operations', 'manhour-dmc', 'read'),
  ('discipline', 'manhour', 'read'), ('materials', 'manhour', 'all') on conflict do nothing;
insert into public.clients (id, name, signature_mode, dmc_portal_email) values ('29380000-0000-4000-8000-0000000c0001', 'pgTAP DST client', 'digital', 'dst@pgtap.invalid');
insert into public.clients (id, name) values ('29380000-0000-4000-8000-0000000c0002', 'pgTAP DST paper client');
insert into public.clients (id, name, signature_mode, dmc_portal_email) values ('29380000-0000-4000-8000-0000000c0003', 'pgTAP DST other digital client', 'digital', 'dst-other@pgtap.invalid');
insert into public.dmc_sign_tokens (token, client_id, period_code, expires_at, created_by)
values ('pgtap-live-token', '29380000-0000-4000-8000-0000000c0001', 'DST1', now() + interval '14 days', pg_temp.u(1));
-- documents for the period checks (#3183): DST2 live, DST3 only voided, DST4 a voided one beside a live one, DST5 only signed, '<b>x</b>' a live
-- one an editor wrote with a crafted code, DST6 a live one of ANOTHER digital client (c0003)
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day, active)
values ('29380000-0000-4000-8000-0000000ba001', 9382, 1, 15, 16, 20, true);
insert into public.detachments (id, name, area, city, client_id, start_date, batch_id, store_group)
values ('29380000-0000-4000-8000-0000000d0001', 'pgTAP DST S1', 'NCR', 'Pgtap City', '29380000-0000-4000-8000-0000000c0001', '2024-01-01', '29380000-0000-4000-8000-0000000ba001', 7);
-- the payroll calendar the documents must match (PR #3294 R3-B1): DST2 / DST4 on the first batch; DST7 (a document whose period_end was edited) and DST8 (two
-- detachments on two batches with different windows, plus a signed document with other dates) for the period-bounds checks
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day, active)
values ('29380000-0000-4000-8000-0000000ba002', 9383, 1, 15, 16, 20, true);
insert into public.detachments (id, name, area, city, client_id, start_date, batch_id, store_group)
values ('29380000-0000-4000-8000-0000000d0002', 'pgTAP DST S2', 'NCR', 'Pgtap City', '29380000-0000-4000-8000-0000000c0001', '2024-01-01', '29380000-0000-4000-8000-0000000ba002', 7);
-- DST9 (PR #3294 R4-B1): client c0001's document points at a detachment of ANOTHER client (c0003) whose batch calendar the dates match
insert into public.detachments (id, name, area, city, client_id, start_date, batch_id, store_group)
values ('29380000-0000-4000-8000-0000000d0003', 'pgTAP DST S3', 'NCR', 'Pgtap City', '29380000-0000-4000-8000-0000000c0003', '2024-01-01', '29380000-0000-4000-8000-0000000ba001', 7);
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status) values
  ('DST9', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba001', 'closed'),
  ('DST2', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba001', 'closed'),
  ('DST4', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba001', 'closed'),
  ('DST7', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba001', 'closed'),
  ('DST8', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba001', 'closed'),
  ('DST8', '2025-10-25', '2025-11-10', '29380000-0000-4000-8000-0000000ba002', 'closed');
insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, voided_at, signed_at) values
  ('29380000-0000-4000-8000-0000000d0001', '29380000-0000-4000-8000-0000000c0001', 'DST7', 'payroll', '2025-11-01', '2025-12-31', null, null),
  ('29380000-0000-4000-8000-0000000d0001', '29380000-0000-4000-8000-0000000c0001', 'DST8', 'payroll', '2025-11-01', '2025-11-15', null, null),
  ('29380000-0000-4000-8000-0000000d0002', '29380000-0000-4000-8000-0000000c0001', 'DST8', 'payroll', '2025-10-25', '2025-11-10', null, null),
  ('29380000-0000-4000-8000-0000000d0002', '29380000-0000-4000-8000-0000000c0001', 'DST8', 'billing', '2025-09-01', '2025-09-07', null, now()),
  ('29380000-0000-4000-8000-0000000d0001', '29380000-0000-4000-8000-0000000c0001', 'DST2', 'payroll', '2025-11-01', '2025-11-15', null, null),
  ('29380000-0000-4000-8000-0000000d0001', '29380000-0000-4000-8000-0000000c0001', 'DST3', 'payroll', '2025-11-01', '2025-11-15', now(), null),
  ('29380000-0000-4000-8000-0000000d0001', '29380000-0000-4000-8000-0000000c0001', 'DST4', 'billing', '2025-11-01', '2025-11-15', now(), null),
  ('29380000-0000-4000-8000-0000000d0001', '29380000-0000-4000-8000-0000000c0001', 'DST4', 'payroll', '2025-11-01', '2025-11-15', null, null),
  ('29380000-0000-4000-8000-0000000d0001', '29380000-0000-4000-8000-0000000c0001', 'DST5', 'payroll', '2025-11-01', '2025-11-15', null, now()),
  ('29380000-0000-4000-8000-0000000d0001', '29380000-0000-4000-8000-0000000c0001', '<b>x</b>', 'payroll', '2025-11-01', '2025-11-15', null, null),
  ('29380000-0000-4000-8000-0000000d0001', '29380000-0000-4000-8000-0000000c0003', 'DST6', 'payroll', '2025-11-01', '2025-11-15', null, null),
  ('29380000-0000-4000-8000-0000000d0003', '29380000-0000-4000-8000-0000000c0001', 'DST9', 'payroll', '2025-11-01', '2025-11-15', null, null);

-- #3314: a sheet is generated while its store is in batch A, then the store moves to batch B. dmc_documents.batch_id names the batch whose payroll
-- calendar gave the sheet its dates; the send must check the sheet against THAT calendar, not the store's current batch.
--   DST10: only batch A's calendar has the code. DST11: both batches have it, with different dates. DST12: the sheet's own batch (A) calendar is edited
--   after generation while the store's new batch (B) has dates equal to the sheet's (a check against the current batch would let it through).
--   DST13: a sheet with no batch (made before the column existed) keeps the old check against the store's current batch.
insert into public.detachments (id, name, area, city, client_id, start_date, batch_id, store_group) values
  ('29380000-0000-4000-8000-0000000d0004', 'pgTAP DST S4', 'NCR', 'Pgtap City', '29380000-0000-4000-8000-0000000c0001', '2024-01-01', '29380000-0000-4000-8000-0000000ba001', 7),
  ('29380000-0000-4000-8000-0000000d0005', 'pgTAP DST S5', 'NCR', 'Pgtap City', '29380000-0000-4000-8000-0000000c0001', '2024-01-01', '29380000-0000-4000-8000-0000000ba001', 7),
  ('29380000-0000-4000-8000-0000000d0006', 'pgTAP DST S6', 'NCR', 'Pgtap City', '29380000-0000-4000-8000-0000000c0001', '2024-01-01', '29380000-0000-4000-8000-0000000ba001', 7),
  ('29380000-0000-4000-8000-0000000d0007', 'pgTAP DST S7', 'NCR', 'Pgtap City', '29380000-0000-4000-8000-0000000c0001', '2024-01-01', '29380000-0000-4000-8000-0000000ba001', 7);
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status) values
  ('DST10', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba001', 'closed'),
  ('DST11', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba001', 'closed'),
  ('DST11', '2025-11-05', '2025-11-20', '29380000-0000-4000-8000-0000000ba002', 'closed'),
  ('DST12', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba001', 'closed'),
  ('DST12', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba002', 'closed'),
  ('DST13', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba001', 'closed');
-- The sheets are inserted WITHOUT batch_id while their stores are in batch A: the BEFORE INSERT trigger stamps A. DST13 is a sheet made before the column existed
-- (batch_id nulled after the insert).
insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end) values
  ('29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'DST10', 'payroll', '2025-11-01', '2025-11-15'),
  ('29380000-0000-4000-8000-0000000d0005', '29380000-0000-4000-8000-0000000c0001', 'DST11', 'payroll', '2025-11-01', '2025-11-15'),
  ('29380000-0000-4000-8000-0000000d0006', '29380000-0000-4000-8000-0000000c0001', 'DST12', 'payroll', '2025-11-01', '2025-11-15'),
  ('29380000-0000-4000-8000-0000000d0007', '29380000-0000-4000-8000-0000000c0001', 'DST13', 'payroll', '2025-11-01', '2025-11-15');
-- #3314. Failure caught: the stamp trigger is missing or stamps nothing, so the sheet carries no batch and a later batch move of its store refuses the send.
select is((select count(*)::int from public.dmc_documents where period_code in ('DST10', 'DST11', 'DST12', 'DST13') and batch_id = '29380000-0000-4000-8000-0000000ba001'), 4,
          'an insert with no batch_id gets its store''s current batch (the trigger stamps A)');
-- Failure caught: the trigger overwrites an explicit value, so a regenerated sheet loses the batch of the sheet it was copied from.
insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, batch_id)
values ('29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'DST14', 'payroll', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba002');
select is((select batch_id from public.dmc_documents where period_code = 'DST14'), '29380000-0000-4000-8000-0000000ba002'::uuid,
          'an explicit batch_id on insert is kept');
delete from public.dmc_documents where period_code = 'DST14';
update public.dmc_documents set batch_id = null where period_code = 'DST13';
-- R1-B1 (#3314 review): DST15 is a sheet stamped with batch A whose detachment is then handed to ANOTHER client (c0003). The stamp keeps the calendar join
-- alive, so only an independent detachment-and-client match refuses it; the DST9 case above is inserted already mismatched (batch NULL) and cannot show this.
insert into public.detachments (id, name, area, city, client_id, start_date, batch_id, store_group) values
  ('29380000-0000-4000-8000-0000000d0008', 'pgTAP DST S8', 'NCR', 'Pgtap City', '29380000-0000-4000-8000-0000000c0001', '2024-01-01', '29380000-0000-4000-8000-0000000ba001', 7);
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status) values
  ('DST15', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba001', 'closed');
insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end) values
  ('29380000-0000-4000-8000-0000000d0008', '29380000-0000-4000-8000-0000000c0001', 'DST15', 'payroll', '2025-11-01', '2025-11-15');
update public.detachments set client_id = '29380000-0000-4000-8000-0000000c0003' where id = '29380000-0000-4000-8000-0000000d0008';
-- batch A's calendar for DST12 is edited after the sheet was generated; then all four stores move to batch B
update public.payroll_periods set end_date = '2025-11-20' where period_code = 'DST12' and batch_id = '29380000-0000-4000-8000-0000000ba001';
update public.detachments set batch_id = '29380000-0000-4000-8000-0000000ba002' where id in ('29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000d0005', '29380000-0000-4000-8000-0000000d0006', '29380000-0000-4000-8000-0000000d0007');

-- ---- deny: the view-only admin (restricted 'write') ----------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"29380000-0000-4000-8000-0000000a0002","role":"authenticated"}', true);
select throws_ok($$select token from public.dmc_sign_tokens$$, '42501', null, 'a view-only admin cannot select token');
select throws_ok($$select * from public.dmc_sign_tokens$$, '42501', null, 'a view-only admin cannot select * (it includes token)');
select throws_ok($$insert into public.dmc_sign_tokens (token, client_id, period_code, expires_at, created_by)
                   values ('pgtap-forged', '29380000-0000-4000-8000-0000000c0001', 'DST1', now() + interval '14 days', '29380000-0000-4000-8000-0000000a0002')$$,
                 '42501', 'permission denied for table dmc_sign_tokens', 'a view-only admin inserts no token of their own choosing');
select throws_ok($$update public.dmc_sign_tokens set revoked_at = now() where client_id = '29380000-0000-4000-8000-0000000c0001' and period_code = 'DST1' and revoked_at is null$$, '42501', 'permission denied for table dmc_sign_tokens',
                 'a view-only admin revokes no token (UPDATE is not granted)');
select throws_ok($$delete from public.dmc_sign_tokens where period_code = 'DST1'$$, '42501', null, 'a view-only admin deletes no token (DELETE is not granted)');
-- allow: the status indicator keeps working for the view-only admin
select is((select count(*)::int from public.dmc_sign_tokens where client_id = '29380000-0000-4000-8000-0000000c0001' and period_code = 'DST1' and revoked_at is null and expires_at > now()), 1,
          'a view-only admin still reads the status columns (the detail page indicator)');
select lives_ok($$select client_id, period_code, expires_at, revoked_at, last_seen_at, created_at, created_by from public.dmc_sign_tokens order by created_at desc limit 1$$,
                'a view-only admin reads every granted column the page selects and orders by');
-- deny: the all-restricted admin
select set_config('request.jwt.claims', '{"sub":"29380000-0000-4000-8000-0000000a0003","role":"authenticated"}', true);
select is((select count(*)::int from public.dmc_sign_tokens), 0, 'an all-restricted admin sees no signing status rows at all (no view of the section)');
select throws_ok($$select token from public.dmc_sign_tokens$$, '42501', null, 'an all-restricted admin cannot select token');
select throws_ok($$insert into public.dmc_sign_tokens (token, client_id, period_code, expires_at, created_by)
                   values ('pgtap-forged', '29380000-0000-4000-8000-0000000c0001', 'DST1', now() + interval '14 days', '29380000-0000-4000-8000-0000000a0003')$$,
                 '42501', 'permission denied for table dmc_sign_tokens', 'an all-restricted admin inserts no token');
-- deny: the read-restricted admin (cannot view the section; must not get the rows through the edit policy either)
select set_config('request.jwt.claims', '{"sub":"29380000-0000-4000-8000-0000000a0005","role":"authenticated"}', true);
select is((select count(*)::int from public.dmc_sign_tokens), 0, 'a read-restricted admin sees no signing status rows (no view of the section)');
select throws_ok($$insert into public.dmc_sign_tokens (token, client_id, period_code, expires_at, created_by)
                   values ('pgtap-forged', '29380000-0000-4000-8000-0000000c0001', 'DST1', now() + interval '14 days', '29380000-0000-4000-8000-0000000a0005')$$,
                 '42501', 'permission denied for table dmc_sign_tokens', 'a read-restricted admin inserts no token');
select throws_ok($$update public.dmc_sign_tokens set revoked_at = now() where client_id = '29380000-0000-4000-8000-0000000c0001' and period_code = 'DST1' and revoked_at is null$$, '42501', 'permission denied for table dmc_sign_tokens',
                 'a read-restricted admin revokes no token (UPDATE is not granted)');
select throws_ok($$delete from public.dmc_sign_tokens where period_code = 'DST1'$$, '42501', null, 'a read-restricted admin deletes no token (DELETE is not granted)');
-- deny (#3175 R2-F2): restricted on the PARENT 'manhour' section only (actor 6 'read', actor 7 'all'; manhour-dmc open). Catches a child-key-only
-- view predicate that shows them every client's signing status although the Manhour layout refuses them.
select set_config('request.jwt.claims', '{"sub":"29380000-0000-4000-8000-0000000a0006","role":"authenticated"}', true);
select is((select count(*)::int from public.dmc_sign_tokens), 0, 'an admin read-restricted on the parent manhour section sees no signing status rows');
select set_config('request.jwt.claims', '{"sub":"29380000-0000-4000-8000-0000000a0007","role":"authenticated"}', true);
select is((select count(*)::int from public.dmc_sign_tokens), 0, 'an admin all-restricted on the parent manhour section sees no signing status rows');
reset role;
select is((select count(*)::int from public.dmc_sign_tokens where period_code = 'DST1' and token = 'pgtap-live-token' and revoked_at is null), 1,
          'the refused writes left the live token exactly as it was, with no forged one beside it');
select is((select count(*)::int from public.dmc_sign_tokens where token = 'pgtap-forged'), 0, 'no forged token row exists');


-- ---- deny (#3032): the editor admin and the super admin write nothing; the editor still reads the status and not the token -----------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"29380000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok($$select token from public.dmc_sign_tokens$$, '42501', null, 'an editor admin cannot select token either');
select throws_ok($$insert into public.dmc_sign_tokens (token, client_id, period_code, expires_at, created_by)
                   values ('pgtap-chosen', '29380000-0000-4000-8000-0000000c0001', 'DST1', now() + interval '3650 days', '29380000-0000-4000-8000-0000000a0001')$$,
                 '42501', 'permission denied for table dmc_sign_tokens', 'an editor admin issues no signing link of their own choosing (INSERT is not granted)');
select throws_ok($$update public.dmc_sign_tokens set revoked_at = now() where client_id = '29380000-0000-4000-8000-0000000c0001' and period_code = 'DST1' and revoked_at is null$$, '42501', 'permission denied for table dmc_sign_tokens',
                 'an editor admin revokes no link (UPDATE is not granted: an old-build tab cannot kill a link it can no longer replace)');
select throws_ok($$update public.dmc_sign_tokens set token = 'pgtap-chosen' where period_code = 'DST1'$$, '42501', null, 'an editor admin cannot rewrite token');
select throws_ok($$update public.dmc_sign_tokens set expires_at = now() + interval '3650 days' where period_code = 'DST1'$$, '42501', null, 'an editor admin cannot rewrite expires_at');
select throws_ok($$delete from public.dmc_sign_tokens where period_code = 'DST1'$$, '42501', null, 'an editor admin cannot delete a token row');
select is((select count(*)::int from public.dmc_sign_tokens where client_id = '29380000-0000-4000-8000-0000000c0001' and period_code = 'DST1' and revoked_at is null and expires_at > now()), 1,
          'an editor admin still sees the live link status');
-- a super admin with no classification
select set_config('request.jwt.claims', '{"sub":"29380000-0000-4000-8000-0000000a0004","role":"authenticated"}', true);
select throws_ok($$select token from public.dmc_sign_tokens$$, '42501', null, 'a super admin cannot select token either');
select throws_ok($$update public.dmc_sign_tokens set revoked_at = now() where client_id = '29380000-0000-4000-8000-0000000c0001' and period_code = 'DST1' and revoked_at is null$$, '42501', 'permission denied for table dmc_sign_tokens',
                 'a super admin revokes no link through a session either');
select throws_ok($$insert into public.dmc_sign_tokens (token, client_id, period_code, expires_at, created_by)
                   values ('pgtap-chosen', '29380000-0000-4000-8000-0000000c0001', 'DST1', now() + interval '14 days', '29380000-0000-4000-8000-0000000a0004')$$,
                 '42501', 'permission denied for table dmc_sign_tokens', 'a super admin issues no link through a session either');
reset role;
select is((select count(*)::int from public.dmc_sign_tokens where client_id = '29380000-0000-4000-8000-0000000c0001'), 1, 'the refused writes left exactly the one live token');

-- ---- the audit event of an issued link never keeps a token ----------------------------------------------------------------------
insert into public.audit_log (action, resource_type, resource_id, metadata) values
  ('dmc.token_issued', 'dmc_sign_tokens', 'pgtap-old-build-raw-token', '{"client_id":"c1","period_code":"P1"}'),
  ('dmc.token_issued', 'dmc_sign_tokens', 'c2:P2', '{"client_id":"c2","period_code":"P2"}'),
  ('dmc.other_event', 'dmc_sign_tokens', 'pgtap-keep-me', '{"client_id":"c3","period_code":"P3"}');
select is((select resource_id from public.audit_log where action = 'dmc.token_issued' and metadata->>'client_id' = 'c1'), 'c1:P1',
          'an older build logging the raw token as resource_id is stored as client_id:period_code');
select is((select resource_id from public.audit_log where action = 'dmc.token_issued' and metadata->>'client_id' = 'c2'), 'c2:P2',
          'the new action''s client_id:period_code passes through unchanged');
select is((select resource_id from public.audit_log where action = 'dmc.other_event' and metadata->>'client_id' = 'c3'), 'pgtap-keep-me',
          'an event of another action is not touched');

-- ---- anon and the service role ---------------------------------------------------------------------------------------------------
set local role anon;
select throws_ok($$select client_id from public.dmc_sign_tokens$$, '42501', null, 'anon reads nothing');
select throws_ok($$insert into public.dmc_sign_tokens (token, client_id, period_code, expires_at)
                   values ('pgtap-anon', '29380000-0000-4000-8000-0000000c0001', 'DST1', now() + interval '14 days')$$, '42501', null, 'anon inserts nothing');
reset role;
set local role service_role;
select is((select count(*)::int from public.dmc_sign_tokens where token = 'pgtap-live-token'), 1, 'the service role still reads token (the client portal)');
-- allow: the service role keeps its writes (client portal, e2e seed): insert a token, revoke the other live ones
select lives_ok($$insert into public.dmc_sign_tokens (token, client_id, period_code, expires_at, created_by)
                  values ('pgtap-new-token', '29380000-0000-4000-8000-0000000c0001', 'DST1', now() + interval '14 days', '29380000-0000-4000-8000-0000000a0001')$$,
                'the service role keeps INSERT on the table (grant check; the issuing function writes as its owner)');
select is(pg_temp.n($q$update public.dmc_sign_tokens set revoked_at = now() where client_id = '29380000-0000-4000-8000-0000000c0001' and period_code = 'DST1' and revoked_at is null and token <> 'pgtap-new-token'$q$), 1,
          'the service role keeps UPDATE on the table (grant check; revokes the other live token of the client and period)');
select is((select count(*)::int from public.dmc_sign_tokens where client_id = '29380000-0000-4000-8000-0000000c0001' and period_code = 'DST1' and revoked_at is null and token = 'pgtap-new-token'), 1,
          'the new token is the live one, the old one is revoked');
select is(pg_temp.n($q$update public.dmc_sign_tokens set last_seen_at = now() where token = 'pgtap-live-token'$q$), 1, 'the service role still stamps last_seen_at (the client portal)');
reset role;

-- ---- dmc_issue_sign_token (#3032 R2/R3): the one way a link is issued, service_role only, the actor re-checked inside --------------------
insert into public.dmc_sign_tokens (token, client_id, period_code, expires_at, created_by)
values ('pgtap-dst2-old', '29380000-0000-4000-8000-0000000c0001', 'DST2', now() + interval '14 days', pg_temp.u(1));
-- deny first (R3-B1): a signed-in editor calling the function straight through PostgREST would revoke the client's link and read a live token
-- with no audit row and no email: the function is not executable by authenticated at all
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"29380000-0000-4000-8000-0000000a0001","role":"authenticated"}', true);
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST2')$$, '42501', 'permission denied for function dmc_issue_sign_token', 'a signed-in editor admin cannot call the function directly');
reset role;
-- allow: the service role (sendForDigitalSigning) issues for an editor admin as p_actor
set local role service_role;
select is((select count(*)::int from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST2')), 1, 'the service role issues a signing link for an editor admin');
reset role;
select is((select count(*)::int from public.dmc_sign_tokens where client_id = '29380000-0000-4000-8000-0000000c0001' and period_code = 'DST2' and revoked_at is null and expires_at > now()), 1,
          'exactly one live link after the send');
select is((select revoked_at is not null from public.dmc_sign_tokens where token = 'pgtap-dst2-old'), true, 'the older link of the same client and period is revoked');
select is((select count(*)::int from public.dmc_sign_tokens where client_id = '29380000-0000-4000-8000-0000000c0001' and period_code = 'DST2' and revoked_at is null
             and created_by = pg_temp.u(1) and length(token) = 64 and expires_at between now() + interval '13 days' and now() + interval '15 days'), 1,
          'the new link is stamped with the issuer, a server-made 64-character token and a 14-day expiry');
-- allow: a second send (super admin) replaces the first send's link, never the reverse
set local role service_role;
-- the contact changed after the sender's page read it: the function must return the address it validated NOW (the one the link is emailed to)
reset role;
update public.clients set dmc_portal_email = 'dst-new@pgtap.invalid' where id = '29380000-0000-4000-8000-0000000c0001';
set local role service_role;
select is((select recipient_email from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0004', '29380000-0000-4000-8000-0000000c0001', 'DST2')), 'dst-new@pgtap.invalid',
          'the service role issues a signing link for a super admin, and the function returns the client''s current portal address (not a stale one)');
reset role;
select is((select count(*)::int || '/' || count(*) filter (where revoked_at is null)::int from public.dmc_sign_tokens where client_id = '29380000-0000-4000-8000-0000000c0001' and period_code = 'DST2'), '3/1',
          'after two sends: three rows, exactly one live (the second send revoked the first send''s link)');
-- deny: view-only (write-restricted), all-restricted and read-restricted admins; a paper-only client; anon
set local role service_role;
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0002', '29380000-0000-4000-8000-0000000c0001', 'DST2')$$, '42501', 'not authorized', 'a view-only admin cannot be the actor of a signing link');
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0003', '29380000-0000-4000-8000-0000000c0001', 'DST2')$$, '42501', 'not authorized', 'an all-restricted admin cannot be the actor of a signing link');
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0005', '29380000-0000-4000-8000-0000000c0001', 'DST2')$$, '42501', 'not authorized', 'a read-restricted admin cannot be the actor of a signing link');
-- deny (#3175 R3-B2): actors 6 / 7 may edit manhour-dmc but are restricted on the PARENT 'manhour' ('read' / 'all'). A Manhour restriction committed while the call waited for
-- the lock is read by this re-check; a child-key-only check revokes the client's live links and hands the barred caller a fresh one.
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0006', '29380000-0000-4000-8000-0000000c0001', 'DST2')$$, '42501', 'not authorized', 'an admin read-restricted on the parent manhour section cannot be the actor of a signing link');
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0007', '29380000-0000-4000-8000-0000000c0001', 'DST2')$$, '42501', 'not authorized', 'an admin all-restricted on the parent manhour section cannot be the actor of a signing link');
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0002', 'DST2')$$, '22023', 'Client is not opted into digital signing.', 'no link is issued for a paper-only client');
reset role;
set local role anon;
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST2')$$, '42501', null, 'anon cannot execute the function');
reset role;
select is((select count(*)::int || '/' || count(*) filter (where revoked_at is null)::int from public.dmc_sign_tokens where period_code = 'DST2'), '3/1',
          'the refused calls changed nothing: still exactly one live link');

-- #3183: the link is issued only for a period the client really has a live DMC for. Failure caught: a crafted period code (markup, a made-up
-- or voided period, NULL / blank) gets a stored token, then a client email carrying that text beside a real signing link.
set local role service_role;
select is((select count(*)::int from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST4')), 1,
          'allow: a period with a live DMC issues a link, a voided document beside it does not hide it');
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', '<b>x</b>')$$, '22023', 'Nothing left to sign for this client and period.',
                 'deny: a markup period code is refused even though a live document of the client carries it (an editor can write any code)');
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST5')$$, '22023', 'Nothing left to sign for this client and period.',
                 'deny: a period whose only document is already signed is refused (the portal would open on "Nothing to sign")');
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST6')$$, '22023', 'Nothing left to sign for this client and period.',
                 'deny: a period that only another digital client has a live document for is refused');
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST3')$$, '22023', 'Nothing left to sign for this client and period.',
                 'deny: a period whose only document is voided is refused');
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', NULL::text)$$, '22023', 'Nothing left to sign for this client and period.',
                 'deny: a NULL period code is refused (it would take no advisory lock)');
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', '   ')$$, '22023', 'Nothing left to sign for this client and period.',
                 'deny: a blank period code is refused');
-- PR #3294 R3-B1: a DMC editor can write period_start / period_end of an unsigned row directly; the dates become the period named in the client email.
-- Failure caught: DST7's document says it ends Dec 31 while its batch calendar ends Nov 15, and the client is emailed the Dec 31 end.
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST7')$$, '22023', 'A DMC for this period does not match the payroll calendar.',
                 'deny: a live unsigned document whose period_end differs from its detachment batch calendar is refused');
-- PR #3294 R4-B1: the document's client and detachment are independent columns a DMC editor can write. Failure caught: client A's document naming client B's
-- detachment, with dates matching B's batch calendar, qualifies, and A is sent a link to a sheet of B's detachment.
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST9')$$, '22023', 'A DMC for this period does not match the payroll calendar.',
                 'deny: a live unsigned document whose detachment belongs to another client is refused');
-- R3-B2/B3: the bounds come back from the function: earliest start / latest end of the live unsigned documents, each on its own batch calendar; the signed one (other dates) is out
select is((select period_start::text || '/' || period_end::text from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST8')), '2025-10-25/2025-11-15',
          'allow: the returned period bounds are the calendar dates of the unsigned documents and exclude the signed one');
-- #3314: allow: the store moved from batch A to batch B after the sheet was made. Failure caught: the whole client-period send refused with "does not match
-- the payroll calendar" because batch B's calendar lacks the code (DST10) or has other dates (DST11), though the sheet matches the calendar it was made from.
select is((select period_start::text || '/' || period_end::text from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST10')), '2025-11-01/2025-11-15',
          'allow: a sheet made under batch A signs after its store moved to batch B, which has no such period code');
select is((select period_start::text || '/' || period_end::text from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST11')), '2025-11-01/2025-11-15',
          'allow: a sheet made under batch A signs after its store moved to batch B, whose calendar has other dates for the code');
-- deny: the sheet's OWN batch calendar edited after generation still blocks, though the store's new batch has dates equal to the sheet's
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST12')$$, '22023', 'A DMC for this period does not match the payroll calendar.',
                 'deny: a sheet whose own batch calendar was edited after generation is refused');
-- deny: a sheet with no batch keeps the old check against the store's current batch (B has no DST13)
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST13')$$, '22023', 'A DMC for this period does not match the payroll calendar.',
                 'deny: a sheet with no batch is still checked against the current batch of its store');
-- R1-B1: failure caught: a stamped sheet passes the calendar join on its recorded batch although its detachment now belongs to another client, and the old
-- client is sent a signing link to a sheet that is no longer its own (the portal lists sheets by client + period only)
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST15')$$, '22023', 'A DMC for this period does not match the payroll calendar.',
                 'deny: a stamped sheet whose detachment was moved to another client is refused');
reset role;
select is((select count(*)::int from public.dmc_sign_tokens where period_code in ('<b>x</b>', 'DST3', 'DST5', 'DST6', 'DST7', 'DST9', 'DST12', 'DST13', 'DST15', '   ') or period_code is null), 0,
          'the refused period codes left no token row behind');

-- The one-step save (#3314, redesign after review round 3): Generate saves its sheet through dmc_insert_generated_sheet, stating the batch it checked the dates against. d0004's
-- store is in batch B (ba002) by now. DST16: B's calendar has 11-01..11-15, and so does A's (ba001), so a check of the dates alone cannot tell A from B (R3-B3). d0010 is a
-- store of the client with no batch (R3-B4). Each PDF path the function is given exists in storage, except the one the missing-file case names.
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status) values
  ('DST16', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba002', 'closed'),
  ('DST16', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba001', 'closed');
insert into public.detachments (id, name, area, city, client_id, start_date, batch_id, store_group)
values ('29380000-0000-4000-8000-0000000d0010', 'pgTAP DST S10', 'NCR', 'Pgtap City', '29380000-0000-4000-8000-0000000c0001', '2024-01-01', null, 7);
insert into storage.objects (bucket_id, name) values
  ('dmc-documents', '29380000-0000-4000-8000-0000000d0004/DST16/payroll/unsigned-1.pdf'),
  ('dmc-documents', '29380000-0000-4000-8000-0000000d0004/DST16/billing/unsigned-2.pdf'),
  ('dmc-documents', '29380000-0000-4000-8000-0000000d0010/DST16/billing/unsigned-3.pdf');
create function pg_temp.save(p_actor int, p_det uuid, p_client uuid, p_type text, p_end date, p_batch uuid, p_path text) returns uuid language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(p_actor), 'role', 'authenticated')::text, true);
  select document_id from public.dmc_insert_generated_sheet(p_det, p_client, 'DST16', p_type, '2025-11-01', p_end, p_batch, p_path, 'Prep', null, '7', '{}'::jsonb);
$$;
grant execute on function pg_temp.save(int, uuid, uuid, text, date, uuid, text) to public;
-- grants. Failure caught: the function is callable by anon (no in-body actor) or not by the signed-in editor the action runs as.
select is(has_function_privilege('anon', 'public.dmc_insert_generated_sheet(uuid, uuid, text, text, date, date, uuid, text, text, text, text, jsonb)', 'EXECUTE'), false,
          'deny: anon cannot execute dmc_insert_generated_sheet');
select is(has_function_privilege('authenticated', 'public.dmc_insert_generated_sheet(uuid, uuid, text, text, date, date, uuid, text, text, text, text, jsonb)', 'EXECUTE'), true,
          'allow: authenticated can execute dmc_insert_generated_sheet');
set local role authenticated;
-- allow: the super admin saves the payroll sheet under the batch it checked; the sheet records that batch
select isnt(pg_temp.save(4, '29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'payroll', '2025-11-15', '29380000-0000-4000-8000-0000000ba002',
                         '29380000-0000-4000-8000-0000000d0004/DST16/payroll/unsigned-1.pdf'), null, 'allow: a DMC editor saves a generated sheet through the function');
select is((select batch_id from public.dmc_documents where period_code = 'DST16' and period_type = 'payroll'), '29380000-0000-4000-8000-0000000ba002'::uuid,
          'allow: the saved sheet records the batch its dates were checked against');
-- deny: the rights (#3175, the dmc_documents_admin_all policy). Failure caught: an admin without the DMC edit right, or barred from viewing the DMC / Manhour section, saves a sheet.
select throws_ok($$select pg_temp.save(2, '29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'billing', '2025-11-15', '29380000-0000-4000-8000-0000000ba002', '29380000-0000-4000-8000-0000000d0004/DST16/billing/unsigned-2.pdf')$$,
                 '42501', 'not authorized', 'deny: an admin restricted from editing the DMC section cannot save a sheet');
select throws_ok($$select pg_temp.save(5, '29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'billing', '2025-11-15', '29380000-0000-4000-8000-0000000ba002', '29380000-0000-4000-8000-0000000d0004/DST16/billing/unsigned-2.pdf')$$,
                 '42501', 'not authorized', 'deny: an admin restricted from viewing the DMC section cannot save a sheet');
select throws_ok($$select pg_temp.save(6, '29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'billing', '2025-11-15', '29380000-0000-4000-8000-0000000ba002', '29380000-0000-4000-8000-0000000d0004/DST16/billing/unsigned-2.pdf')$$,
                 '42501', 'not authorized', 'deny: an admin restricted from viewing the parent Manhour section cannot save a sheet');
-- deny: stale. R3-B3, failure caught: Generate checked the dates under batch A, the store moved to batch B with IDENTICAL dates during the upload, and the sheet is recorded under B,
-- so a later correction of A's calendar no longer blocks it.
select throws_ok($$select pg_temp.save(1, '29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'billing', '2025-11-15', '29380000-0000-4000-8000-0000000ba001', '29380000-0000-4000-8000-0000000d0004/DST16/billing/unsigned-2.pdf')$$,
                 'EWD01', 'stale', 'deny: a store now in another batch (with identical dates) is refused as stale');
-- R1-B3, failure caught: the batch is still the store's, but its calendar no longer has these dates for the code, and a sheet that blocks the client's whole send is saved
select throws_ok($$select pg_temp.save(1, '29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'billing', '2025-11-20', '29380000-0000-4000-8000-0000000ba002', '29380000-0000-4000-8000-0000000d0004/DST16/billing/unsigned-2.pdf')$$,
                 'EWD01', 'stale', 'deny: dates that are not the batch calendar''s are refused as stale');
-- R3-B4, failure caught: the store lost its batch during the upload and the sheet is saved with none (it then follows whichever batch the store gets next)
select throws_ok($$select pg_temp.save(1, '29380000-0000-4000-8000-0000000d0010', '29380000-0000-4000-8000-0000000c0001', 'billing', '2025-11-15', '29380000-0000-4000-8000-0000000ba002',
                                       '29380000-0000-4000-8000-0000000d0010/DST16/billing/unsigned-3.pdf')$$,
                 'EWD01', 'stale', 'deny: a store with no batch is refused as stale');
-- failure caught: the store was handed to another client during the upload and the sheet is saved for the client that no longer owns it
select throws_ok($$select pg_temp.save(1, '29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0003', 'billing', '2025-11-15', '29380000-0000-4000-8000-0000000ba002', '29380000-0000-4000-8000-0000000d0004/DST16/billing/unsigned-2.pdf')$$,
                 'EWD01', 'stale', 'deny: a store that is not the named client''s is refused as stale');
-- failure caught: a sheet is saved pointing at a PDF that was never uploaded
select throws_ok($$select pg_temp.save(1, '29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'billing', '2025-11-15', '29380000-0000-4000-8000-0000000ba002', '29380000-0000-4000-8000-0000000d0004/DST16/billing/unsigned-9.pdf')$$,
                 '22023', 'invalid input', 'deny: a PDF path that is not in storage is refused');
-- allow (positive arm of the denials above, same inputs but the right batch, dates and client): an unrestricted DMC editor saves the billing sheet
select isnt(pg_temp.save(1, '29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'billing', '2025-11-15', '29380000-0000-4000-8000-0000000ba002', '29380000-0000-4000-8000-0000000d0004/DST16/billing/unsigned-2.pdf'), null,
            'allow: the same save with the store''s batch, its calendar dates and its client succeeds');
select set_config('request.jwt.claims', '{"sub":"29380000-0000-4000-8000-0000000a0004","role":"authenticated"}', true);
-- A session never writes a sheet directly (20270210100200). Failure caught: an editor's raw PostgREST insert bypasses the batch and calendar check of the function.
select throws_ok($$insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end, batch_id)
                   values ('29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'DST17', 'payroll', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba001')$$,
                 '42501', 'A DMC sheet is saved through Generate.', 'deny: a session cannot insert a sheet directly');
-- R1-B2 / R3-B2: batch_id, detachment_id and client_id are the sheet's provenance. Failure caught: an editor repoints a sheet at a batch whose calendar still carries its dates, or
-- moves it to another store and back so that it is re-stamped with the store's later batch, and a sheet the check refused is eligible again.
select throws_ok($$update public.dmc_documents set batch_id = '29380000-0000-4000-8000-0000000ba001' where period_code = 'DST16' and period_type = 'payroll'$$, '42501',
                 'The store, client and payroll batch of a DMC sheet are set by the system.', 'deny: a session update of batch_id is refused');
select throws_ok($$update public.dmc_documents set detachment_id = '29380000-0000-4000-8000-0000000d0001' where period_code = 'DST16' and period_type = 'payroll'$$, '42501',
                 'The store, client and payroll batch of a DMC sheet are set by the system.', 'deny: a session moving a sheet to another store is refused');
select throws_ok($$update public.dmc_documents set client_id = '29380000-0000-4000-8000-0000000c0003' where period_code = 'DST16' and period_type = 'payroll'$$, '42501',
                 'The store, client and payroll batch of a DMC sheet are set by the system.', 'deny: a session changing the client of a sheet is refused');
select lives_ok($$update public.dmc_documents set group_label = 'pgTAP' where period_code = 'DST16' and period_type = 'payroll'$$,
                'allow: a session update that leaves the store, client and batch alone still works');
reset role;
select is((select count(*)::int from public.dmc_documents where period_code in ('DST16', 'DST17')), 2,
          'the refused saves left no sheet behind (only the two allowed ones)');

-- R4-B2 (#3314 review): the PDF is this save's own upload. Failure caught: a store handed from client A to client B keeps its voided sheet's PDF path (same store, code, type), and the
-- RPC saves A's PDF as B's new sheet (the unique index covers live sheets only, never pdf_path). Generate always uploads a fresh `unsigned-<ms>.pdf` with the service role, so a path
-- any sheet row (voided or not) already names is never a legitimate save.
update public.dmc_documents set voided_at = now(), voided_reason = 'pgTAP' where period_code = 'DST16' and period_type = 'payroll';
set local role authenticated;
select throws_ok($$select pg_temp.save(1, '29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'payroll', '2025-11-15', '29380000-0000-4000-8000-0000000ba002', '29380000-0000-4000-8000-0000000d0004/DST16/payroll/unsigned-1.pdf')$$,
                 '22023', 'invalid input', 'deny: a PDF path that a voided sheet already holds is refused');
select throws_ok($$select pg_temp.save(1, '29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'billing', '2025-11-15', '29380000-0000-4000-8000-0000000ba002', '29380000-0000-4000-8000-0000000d0004/DST16/billing/unsigned-2.pdf')$$,
                 '22023', 'invalid input', 'deny: a PDF path that a live sheet already holds is refused');
reset role;
-- R5-B1 (#3314 review): the PDF is fresh. Failure caught: an upload left in storage by a refused save (or any old object at an unused path of the store) is offered later, e.g.
-- after a void and a client transfer, and saved as the new client's sheet. Generate renders, uploads and saves in one request, so its own upload is seconds old.
insert into storage.objects (bucket_id, name, created_at) values ('dmc-documents', '29380000-0000-4000-8000-0000000d0004/DST16/payroll/unsigned-6.pdf', now() - interval '1 hour');
set local role authenticated;
select throws_ok($$select pg_temp.save(1, '29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'payroll', '2025-11-15', '29380000-0000-4000-8000-0000000ba002', '29380000-0000-4000-8000-0000000d0004/DST16/payroll/unsigned-6.pdf')$$,
                 '22023', 'invalid input', 'deny: a PDF that was uploaded long before the save is refused');
reset role;
-- R4-B1 (#3314 review): the closed-period rule holds at save time. Failure caught: Generate saw the period closed, an admin reopened it while the PDF rendered, and the sheet is saved
-- for an open period (the action's own check ran before the render).
insert into storage.objects (bucket_id, name) values ('dmc-documents', '29380000-0000-4000-8000-0000000d0004/DST16/payroll/unsigned-5.pdf');
update public.payroll_periods set status = 'open' where period_code = 'DST16' and batch_id = '29380000-0000-4000-8000-0000000ba002';
set local role authenticated;
select throws_ok($$select pg_temp.save(1, '29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'payroll', '2025-11-15', '29380000-0000-4000-8000-0000000ba002', '29380000-0000-4000-8000-0000000d0004/DST16/payroll/unsigned-5.pdf')$$,
                 'EWD01', 'stale', 'deny: a period reopened since Generate checked it is refused as stale');
reset role;
update public.payroll_periods set status = 'closed' where period_code = 'DST16' and batch_id = '29380000-0000-4000-8000-0000000ba002';
set local role authenticated;
-- allow (positive arm of the two denials above): a fresh path for the closed period saves, although the store's earlier payroll sheet is voided
select isnt(pg_temp.save(1, '29380000-0000-4000-8000-0000000d0004', '29380000-0000-4000-8000-0000000c0001', 'payroll', '2025-11-15', '29380000-0000-4000-8000-0000000ba002', '29380000-0000-4000-8000-0000000d0004/DST16/payroll/unsigned-5.pdf'), null,
            'allow: a fresh PDF path for a closed period saves, whatever the voided sheets before it');
reset role;

-- R1-B6 (#3314 review): the batch a sheet was made under is gone. Failure caught: ON DELETE SET NULL erased the recorded batch and turned the sheet into a "no batch" one, checked
-- against its store's CURRENT batch: A's calendar was corrected so the send was refused, the store sits in B whose calendar still matches, and deleting A made the send succeed.
-- DST20: stamped A (ba003), A's calendar then corrected, store moved to B (ba004, same dates), A deleted (its calendar rows cascade away): the send stays refused.
insert into public.payroll_batches (id, batch_number, start_day, end_day, receive_hours_day, release_pay_day, active) values
  ('29380000-0000-4000-8000-0000000ba003', 9384, 1, 15, 16, 20, true), ('29380000-0000-4000-8000-0000000ba004', 9385, 1, 15, 16, 20, true);
insert into public.detachments (id, name, area, city, client_id, start_date, batch_id, store_group)
values ('29380000-0000-4000-8000-0000000d0009', 'pgTAP DST S9', 'NCR', 'Pgtap City', '29380000-0000-4000-8000-0000000c0001', '2024-01-01', '29380000-0000-4000-8000-0000000ba003', 7);
insert into public.payroll_periods (period_code, start_date, end_date, batch_id, status) values
  ('DST20', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba003', 'closed'), ('DST20', '2025-11-01', '2025-11-15', '29380000-0000-4000-8000-0000000ba004', 'closed');
insert into public.dmc_documents (detachment_id, client_id, period_code, period_type, period_start, period_end)
values ('29380000-0000-4000-8000-0000000d0009', '29380000-0000-4000-8000-0000000c0001', 'DST20', 'payroll', '2025-11-01', '2025-11-15');
update public.payroll_periods set end_date = '2025-11-20' where period_code = 'DST20' and batch_id = '29380000-0000-4000-8000-0000000ba003';
update public.detachments set batch_id = '29380000-0000-4000-8000-0000000ba004' where id = '29380000-0000-4000-8000-0000000d0009';
delete from public.payroll_batches where id = '29380000-0000-4000-8000-0000000ba003';
select is((select batch_id from public.dmc_documents where period_code = 'DST20'), '29380000-0000-4000-8000-0000000ba003'::uuid,
          'deleting a batch leaves the batch a sheet was made under recorded on it (no foreign key turns it into "no batch")');
set local role service_role;
select throws_ok($$select * from public.dmc_issue_sign_token('29380000-0000-4000-8000-0000000a0001', '29380000-0000-4000-8000-0000000c0001', 'DST20')$$, '22023', 'A DMC for this period does not match the payroll calendar.',
                 'deny: a sheet whose batch was deleted is refused, not checked against the store''s new batch');
reset role;

-- R4-B2: an old authenticated-callable overload must not survive the upgrade
select is((select count(*)::int from pg_proc where proname = 'dmc_issue_sign_token' and pronamespace = 'public'::regnamespace), 1, 'exactly one dmc_issue_sign_token exists (no old overload survives)');

select * from finish();
rollback;
