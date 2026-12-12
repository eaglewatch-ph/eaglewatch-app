-- Proof for migration 20270121100000_email_retry_queue: public.email_retry_queue holds recipient addresses and full email bodies, so it is
-- service_role only. Executed as the real session roles (`set local role`) against the fully replayed schema. Run by `supabase test db`.
--   catalog: RLS on, no policy, PUBLIC / anon / authenticated hold nothing (table or column level)
--   allow  : service_role inserts, reads, updates and deletes a row; the defaults are 0 attempts, a due time and a 24 h expiry
--   deny   : authenticated and anon can neither select nor insert (42501 at the grant, not an RLS filter)
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(15);

select ok((select relrowsecurity from pg_class where oid = 'public.email_retry_queue'::regclass), 'RLS is enabled on email_retry_queue');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'email_retry_queue'), 0, 'email_retry_queue has no policy');
select ok(not has_table_privilege('authenticated', 'public.email_retry_queue', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_any_column_privilege('authenticated', 'public.email_retry_queue', 'SELECT, INSERT, UPDATE, REFERENCES'),
          'authenticated holds nothing on email_retry_queue (table or column level)');
select ok(not has_table_privilege('anon', 'public.email_retry_queue', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          and not has_any_column_privilege('anon', 'public.email_retry_queue', 'SELECT, INSERT, UPDATE, REFERENCES'),
          'anon holds nothing on email_retry_queue (table or column level)');
select is((select count(*)::int from pg_class c, lateral aclexplode(c.relacl) a where c.oid = 'public.email_retry_queue'::regclass and a.grantee = 0),
          0, 'PUBLIC holds nothing on email_retry_queue');
select ok(has_table_privilege('service_role', 'public.email_retry_queue', 'SELECT')
          and has_table_privilege('service_role', 'public.email_retry_queue', 'INSERT')
          and has_table_privilege('service_role', 'public.email_retry_queue', 'UPDATE')
          and has_table_privilege('service_role', 'public.email_retry_queue', 'DELETE'),
          'service_role has SELECT, INSERT, UPDATE and DELETE on email_retry_queue');

-- ---- allow: service_role ----------------------------------------------------------------------------------------------------------------
set local role service_role;
insert into public.email_retry_queue (to_email, subject, html, source, kind, idempotency_key)
  values ('retry-recipient@pgtap.invalid', 'pgtap subject', '<p>pgtap</p>', 'admin', 'pgtap.kind', 'pgtap-key-1');
select is((select count(*)::int from public.email_retry_queue where to_email = 'retry-recipient@pgtap.invalid'), 1, 'service_role inserts and reads a row');
select ok((select attempts = 0 and next_attempt_at > now() and expires_at > now() + interval '23 hours' and expires_at < now() + interval '25 hours'
             from public.email_retry_queue where to_email = 'retry-recipient@pgtap.invalid'),
          'a new row starts at 0 attempts, due in the future, expiring in about 24 h');
update public.email_retry_queue set attempts = attempts + 1, last_error = 'pgtap' where to_email = 'retry-recipient@pgtap.invalid';
select is((select attempts from public.email_retry_queue where to_email = 'retry-recipient@pgtap.invalid'), 1, 'service_role updates a row');
-- #3172: a delivered retry is kept (stamped), not deleted; a new row is pending (delivered_at NULL).
select ok((select delivered_at is null from public.email_retry_queue where to_email = 'retry-recipient@pgtap.invalid'), 'a new row is pending: delivered_at is NULL');
update public.email_retry_queue set delivered_at = now() where to_email = 'retry-recipient@pgtap.invalid';
select ok((select delivered_at is not null from public.email_retry_queue where to_email = 'retry-recipient@pgtap.invalid'), 'service_role stamps delivered_at');
reset role;

-- ---- deny: session roles ------------------------------------------------------------------------------------------------------------------
set local role authenticated;
select throws_ok($$ select 1 from public.email_retry_queue $$, '42501', null, 'authenticated cannot select from email_retry_queue');
select throws_ok($$ insert into public.email_retry_queue (to_email, subject, html, source, kind) values ('x@pgtap.invalid', 's', 'h', 'admin', 'k') $$,
                 '42501', null, 'authenticated cannot insert into email_retry_queue');
reset role;
set local role anon;
select throws_ok($$ select 1 from public.email_retry_queue $$, '42501', null, 'anon cannot select from email_retry_queue');
select throws_ok($$ insert into public.email_retry_queue (to_email, subject, html, source, kind) values ('x@pgtap.invalid', 's', 'h', 'admin', 'k') $$,
                 '42501', null, 'anon cannot insert into email_retry_queue');
reset role;

select * from finish();
rollback;
