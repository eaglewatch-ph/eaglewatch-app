-- Isolation guard of the super_admin floor (migration 20270110100000, issue #2119 round-2 R2-B1).
-- The floor serialises removals with an advisory lock and then counts the surviving active super_admins. That only works under READ
-- COMMITTED: under REPEATABLE READ / SERIALIZABLE the count keeps the transaction's old snapshot after the lock is granted, so it would
-- miss a concurrent removal that already committed (write skew). The trigger therefore refuses a removal outside READ COMMITTED.
-- This lives in its OWN file because the isolation level can only be set before the first query of a transaction, and
-- super_admin_floor_active_and_cron_gate.test.sql already runs in a READ COMMITTED `begin;`. A single session cannot interleave two
-- transactions, so the proof is the refusal itself: a removal that the floor would otherwise ALLOW (a second active super_admin exists)
-- is refused here with 23514 and the READ COMMITTED message, and the same removals succeed under READ COMMITTED (see the other file, "two active super_admins").
-- Synthetic fixtures only; everything rolls back.
begin isolation level repeatable read;
create extension if not exists pgtap with schema extensions;
select plan(10);

select is(current_setting('transaction_isolation'), 'repeatable read', 'setup: this file runs under REPEATABLE READ');

create temp table fi_id (tag text primary key, id uuid not null unique, status text not null, roles text[] not null);
insert into fi_id (tag, id, status, roles) values
  ('sa_a',     '21190000-0000-4000-8000-0000000000a1', 'active',   array['super_admin', 'admin']),
  ('sa_b',     '21190000-0000-4000-8000-0000000000a2', 'active',   array['super_admin', 'admin']),  -- the survivor: the floor alone would allow removing sa_a
  ('sa_inact', '21190000-0000-4000-8000-0000000000a3', 'inactive', array['super_admin', 'admin']),
  ('guard',    '21190000-0000-4000-8000-0000000000a4', 'active',   array['guard']);
insert into auth.users (id, email, aud, role)
select id, 'pgtap-floor-iso-' || tag || '@pgtap.invalid', 'authenticated', 'authenticated' from fi_id;
update public.profiles p set roles = i.roles, status = i.status from fi_id i where p.id = i.id;

-- an active survivor exists (two fixtures, plus any seed super_admin), so only the isolation guard can refuse these
select ok((select count(*) from public.profiles where roles @> array['super_admin']::text[] and status = 'active') >= 2,
          'setup: at least two active super_admins exist, so the floor itself would allow removing one');

select throws_ok($$update public.profiles set status = 'inactive' where id = '21190000-0000-4000-8000-0000000000a1'$$, '23514', 'super_admin floor: removing, demoting or deactivating a SuperAdmin must run under READ COMMITTED',
                 'REPEATABLE READ: deactivating an active super_admin is refused');
select throws_ok($$update public.profiles set status = 'pending' where id = '21190000-0000-4000-8000-0000000000a1'$$, '23514', 'super_admin floor: removing, demoting or deactivating a SuperAdmin must run under READ COMMITTED',
                 'REPEATABLE READ: setting an active super_admin pending is refused');
select throws_ok($$update public.profiles set roles = array['admin'] where id = '21190000-0000-4000-8000-0000000000a1'$$, '23514', 'super_admin floor: removing, demoting or deactivating a SuperAdmin must run under READ COMMITTED',
                 'REPEATABLE READ: dropping the super_admin role from an active one is refused');
select throws_ok($$delete from public.profiles where id = '21190000-0000-4000-8000-0000000000a1'$$, '23514', 'super_admin floor: removing, demoting or deactivating a SuperAdmin must run under READ COMMITTED',
                 'REPEATABLE READ: deleting an active super_admin is refused');

-- nothing was removed
select is((select count(*)::int from public.profiles where id = '21190000-0000-4000-8000-0000000000a1' and status = 'active'
             and roles @> array['super_admin']::text[]), 1, 'the refused removals left the active super_admin untouched');

-- the guard sits only on the floor-changing removal path: everything else still works under REPEATABLE READ
select lives_ok($$update public.profiles set status = 'pending' where id = '21190000-0000-4000-8000-0000000000a3'$$,
                'REPEATABLE READ: changing an inactive super_admin is not a removal and is allowed');
select lives_ok($$update public.profiles set status = 'inactive' where id = '21190000-0000-4000-8000-0000000000a4'$$,
                'REPEATABLE READ: deactivating a non-super_admin is allowed');
select lives_ok($$update public.profiles set roles = array['super_admin', 'admin', 'supervisor'] where id = '21190000-0000-4000-8000-0000000000a1'$$,
                'REPEATABLE READ: an unrelated role change on an active super_admin (still active) is allowed');

select finish();
rollback;
