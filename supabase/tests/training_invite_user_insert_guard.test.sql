-- Proof for 20270120100000_training_invite_user_insert_guard.sql, run by `supabase test db`.
--
-- Under test (#2983): the training-invite landing creates the invite's login with app_metadata.training_invite_id. Auth's admin createUser
-- INSERTs the row first (no marker, unconfirmed), then UPDATEs raw_app_meta_data (marker), then UPDATEs email_confirmed_at (the link). The
-- BEFORE INSERT OR UPDATE OF raw_app_meta_data trigger on auth.users re-checks that invite under a row lock in the SAME transaction as the
-- marker write, so an invite revoked (deleted, expired, consumed) before it stops the whole createUser before anything is linked.
--   deny:  a marker naming a deleted / expired / consumed invite, an invite sent to another address, an unknown or non-UUID id
--          raises; no auth user, no profile, and the employee stays unlinked.
--   allow: a live invite for the same address (any case, padded) creates the user, strips the marker and links the employee as before.
--   a sign-up without the marker (normal sign-up, Google, admin createUser) is untouched.
--   grants: the trigger function is not callable by anon / authenticated / PUBLIC.
-- The lock order (invite first) cannot be shown in one session; it is the FOR SHARE read in the function body.
--
-- Both write paths are covered: the marker on the INSERT, and the marker added by an UPDATE (what Auth really does).
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(45);

create function pg_temp.a(n int) returns uuid language sql immutable as $f$ select ('d1d1d1d1-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.e(n int) returns uuid language sql immutable as $f$ select ('d2d2d2d2-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.i(n int) returns uuid language sql immutable as $f$ select ('d3d3d3d3-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.addr(n int) returns text language sql immutable as $f$ select 'pgtap-ig-' || n || '@pgtap.invalid' $f$;
-- an on-duty guard carrying the address of account <n>, with a live invite (id pg_temp.i(n)) sent to it
create function pg_temp.mk(n int) returns void language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, guard_code, email)
  values (pg_temp.e(n), 'guard', 'on_duty', 'PGT-IG-' || n, pg_temp.addr(n));
  insert into public.training_invites (id, employee_id, token_hash, sent_to, expires_at)
  values (pg_temp.i(n), pg_temp.e(n), encode(sha256(convert_to('pgtap-ig-token-' || n, 'UTF8')), 'hex'), pg_temp.addr(n), now() + interval '1 day');
end $f$;
-- the Auth admin createUser insert: confirmed address, optional training_invite_id marker
create function pg_temp.mint(n int, p_marker text) returns void language plpgsql as $f$
begin
  insert into auth.users (id, email, aud, role, email_confirmed_at, raw_app_meta_data)
  values (pg_temp.a(n), pg_temp.addr(n), 'authenticated', 'authenticated', now(),
          '{"provider":"email","providers":["email"]}'::jsonb || case when p_marker is null then '{}'::jsonb else jsonb_build_object('training_invite_id', p_marker) end);
end $f$;
create function pg_temp.sql_mint(n int, p_marker text) returns text language sql as $f$
  select format('select pg_temp.mint(%s, %L)', n, p_marker)
$f$;
-- how much of the account exists: auth user | profile | employee primary slot
create function pg_temp.state(n int) returns text language sql as $f$
  select (select count(*) from auth.users where id = pg_temp.a(n))::text || '|' || (select count(*) from public.profiles where id = pg_temp.a(n))::text
         || '|' || (select coalesce(user_id::text, '-') from public.employees where id = pg_temp.e(n))
$f$;

-- ===== deny: the invite is no longer live =====================================================================================
-- (a) deleted between the route's re-read and createUser
select pg_temp.mk(1);
delete from public.training_invites where id = pg_temp.i(1);
select throws_ok(pg_temp.sql_mint(1, pg_temp.i(1)::text), 'P0001', 'training invite is not valid', 'deleted invite: the auth.users insert raises');
select is(pg_temp.state(1), '0|0|-', 'deleted invite: no auth user, no profile, employee unlinked');

-- (b) expired
select pg_temp.mk(2);
update public.training_invites set expires_at = now() - interval '1 minute' where id = pg_temp.i(2);
select throws_ok(pg_temp.sql_mint(2, pg_temp.i(2)::text), 'P0001', 'training invite is not valid', 'expired invite: the auth.users insert raises');
select is(pg_temp.state(2), '0|0|-', 'expired invite: no auth user, no profile, employee unlinked');

-- (c) consumed
select pg_temp.mk(3);
update public.training_invites set consumed_at = now() where id = pg_temp.i(3);
select throws_ok(pg_temp.sql_mint(3, pg_temp.i(3)::text), 'P0001', 'training invite is not valid', 'consumed invite: the auth.users insert raises');
select is(pg_temp.state(3), '0|0|-', 'consumed invite: no auth user, no profile, employee unlinked');

-- (d) the invite was re-sent to another address: it no longer proves this one
select pg_temp.mk(4);
update public.training_invites set sent_to = pg_temp.addr(94) where id = pg_temp.i(4);
select throws_ok(pg_temp.sql_mint(4, pg_temp.i(4)::text), 'P0001', 'training invite is not valid', 'invite sent to another address: the insert raises');
select is(pg_temp.state(4), '0|0|-', 'invite sent to another address: no auth user, no profile, employee unlinked');

-- (e) a marker naming no invite at all
select pg_temp.mk(5);
select throws_ok(pg_temp.sql_mint(5, 'd3d3d3d3-0000-4000-8000-0000000000ff'), 'P0001', 'training invite is not valid', 'unknown invite id: the insert raises');
select is(pg_temp.state(5), '0|0|-', 'unknown invite id: no auth user, no profile, employee unlinked');

-- (f) a marker that is not a UUID
select pg_temp.mk(6);
select throws_ok(pg_temp.sql_mint(6, 'not-a-uuid'), 'P0001', 'training invite is not valid', 'non-UUID marker: the insert raises');
select is(pg_temp.state(6), '0|0|-', 'non-UUID marker: no auth user, no profile, employee unlinked');

-- (g) a marker that is JSON but not a string
select pg_temp.mk(7);
select throws_ok($q$insert into auth.users (id, email, aud, role, email_confirmed_at, raw_app_meta_data)
  values (pg_temp.a(7), pg_temp.addr(7), 'authenticated', 'authenticated', now(), '{"training_invite_id": {"x": 1}}'::jsonb)$q$,
  'P0001', 'training invite is not valid', 'non-string marker: the insert raises');
select is(pg_temp.state(7), '0|0|-', 'non-string marker: no auth user, no profile, employee unlinked');

-- ===== allow: a live invite for the same address ==============================================================================
-- address compare ignores case and padding, as the route normalises sent_to (trim + lower)
select pg_temp.mk(10);
update public.training_invites set sent_to = '  ' || upper(pg_temp.addr(10)) || ' ' where id = pg_temp.i(10);
select lives_ok(pg_temp.sql_mint(10, pg_temp.i(10)::text), 'live invite: the auth.users insert succeeds');
select is(pg_temp.state(10), '1|1|' || pg_temp.a(10), 'live invite: user and profile exist, handle_new_user linked the employee by email as before');
select is((select status || ':' || roles::text from public.profiles where id = pg_temp.a(10)), 'active:{guard}', 'live invite: the profile is active with the guard role');
select is((select raw_app_meta_data from auth.users where id = pg_temp.a(10)), '{"provider":"email","providers":["email"]}'::jsonb,
          'live invite: the marker is stripped, the rest of app_metadata is kept');
select is((select consumed_at is null from public.training_invites where id = pg_temp.i(10)), true, 'live invite: the guard does not consume the invite (the callback does)');

-- ===== untouched: no marker ===================================================================================================
-- a normal sign-up whose address matches an employee with a revoked invite is not this trigger's business
select pg_temp.mk(20);
delete from public.training_invites where id = pg_temp.i(20);
select lives_ok(pg_temp.sql_mint(20, null), 'no marker: the insert succeeds even though the employee''s invite is gone');
select is(pg_temp.state(20), '1|1|' || pg_temp.a(20), 'no marker: user and profile exist, linked by email as before');
select is((select raw_app_meta_data from auth.users where id = pg_temp.a(20)), '{"provider":"email","providers":["email"]}'::jsonb, 'no marker: app_metadata untouched');

-- ===== the UPDATE path: what Auth's createUser really does ===================================================================
-- an unconfirmed login as Auth inserts it (no marker), then the marker written by an UPDATE of raw_app_meta_data
create function pg_temp.plain_insert(n int) returns void language plpgsql as $f$
begin
  insert into auth.users (id, email, aud, role, raw_app_meta_data)
  values (pg_temp.a(n), pg_temp.addr(n), 'authenticated', 'authenticated', '{"provider":"email","providers":["email"]}'::jsonb);
end $f$;
create function pg_temp.set_marker(n int, p_marker text) returns void language sql as $f$
  update auth.users set raw_app_meta_data = raw_app_meta_data || jsonb_build_object('training_invite_id', p_marker) where id = pg_temp.a(n)
$f$;
-- the same write with triggers off (session_replication_role = replica): a marker stored before the guard existed (postgres does not own auth.users)
create function pg_temp.set_marker_untriggered(n int, p_marker text) returns void language plpgsql as $f$
begin
  set local session_replication_role = replica;
  perform pg_temp.set_marker(n, p_marker);
  set local session_replication_role = origin;
end $f$;
create function pg_temp.sql_set_marker(n int, p_marker text) returns text language sql as $f$ select format('select pg_temp.set_marker(%s, %L)', n, p_marker) $f$;
create function pg_temp.meta(n int) returns jsonb language sql as $f$ select raw_app_meta_data from auth.users where id = pg_temp.a(n) $f$;
create function pg_temp.confirm(n int) returns void language sql as $f$ update auth.users set email_confirmed_at = now() where id = pg_temp.a(n) $f$;
create function pg_temp.slot(n int) returns text language sql as $f$ select coalesce(user_id::text, '-') from public.employees where id = pg_temp.e(n) $f$;

-- deny: the invite was deleted after the row was inserted, before the marker write
select pg_temp.mk(30); select pg_temp.plain_insert(30);
delete from public.training_invites where id = pg_temp.i(30);
select throws_ok(pg_temp.sql_set_marker(30, pg_temp.i(30)::text), 'P0001', 'training invite is not valid', 'marker UPDATE naming a deleted invite: raises');
select is(pg_temp.meta(30)::text || ' ' || pg_temp.slot(30), '{"provider": "email", "providers": ["email"]} -', 'deleted invite via UPDATE: app_metadata unchanged, employee unlinked');

-- deny: expired
select pg_temp.mk(31); select pg_temp.plain_insert(31);
update public.training_invites set expires_at = now() - interval '1 minute' where id = pg_temp.i(31);
select throws_ok(pg_temp.sql_set_marker(31, pg_temp.i(31)::text), 'P0001', 'training invite is not valid', 'marker UPDATE naming an expired invite: raises');
select is(pg_temp.meta(31)::text || ' ' || pg_temp.slot(31), '{"provider": "email", "providers": ["email"]} -', 'expired invite via UPDATE: app_metadata unchanged, employee unlinked');

-- allow: valid invite, then the confirm UPDATE links (the whole createUser sequence)
select pg_temp.mk(32); select pg_temp.plain_insert(32);
select lives_ok(pg_temp.sql_set_marker(32, pg_temp.i(32)::text), 'marker UPDATE naming a live invite: succeeds');
select is(pg_temp.meta(32), '{"provider":"email","providers":["email"]}'::jsonb, 'live invite via UPDATE: marker stripped');
select is(pg_temp.slot(32), '-', 'live invite via UPDATE: nothing linked before the address is confirmed');
-- Auth rewrites its whole in-memory user: a second marker-carrying write in the same transaction re-passes and strips again
select lives_ok(pg_temp.sql_set_marker(32, pg_temp.i(32)::text), 'second marker UPDATE in the same transaction: re-passes');
select is(pg_temp.meta(32), '{"provider":"email","providers":["email"]}'::jsonb, 'second marker UPDATE: marker stripped again');
select pg_temp.confirm(32);
select is(pg_temp.slot(32) || ' ' || (select status || ':' || roles::text from public.profiles where id = pg_temp.a(32)), pg_temp.a(32) || ' active:{guard}', 'confirm UPDATE after a live invite: employee linked, profile active');

-- allow: a marker already resting in the stored row (the app deployed before this trigger existed; the invite is spent by now). A later
-- Auth write that carries the whole app_metadata back must not brick the login: the marker is stripped without a re-check.
select pg_temp.mk(34); select pg_temp.plain_insert(34);
select pg_temp.set_marker_untriggered(34, pg_temp.i(34)::text);
update public.training_invites set consumed_at = now() where id = pg_temp.i(34);
select is(pg_temp.meta(34) ? 'training_invite_id', true, 'precondition: the marker rests in the stored row');
select lives_ok($q$update auth.users set raw_app_meta_data = raw_app_meta_data || '{"role_hint":"x"}'::jsonb where id = pg_temp.a(34)$q$,
                'resting marker, invite consumed: a whole-app_metadata write succeeds');
select is(pg_temp.meta(34), '{"provider":"email","providers":["email"],"role_hint":"x"}'::jsonb, 'resting marker: stripped, the rest written as given');

-- deny: the stored marker does not excuse a DIFFERENT invite id written over it (OLD value differs, so it is checked)
select pg_temp.mk(35); select pg_temp.plain_insert(35);
select pg_temp.set_marker_untriggered(35, pg_temp.i(35)::text);
delete from public.training_invites where id = pg_temp.i(35);
select throws_ok(pg_temp.sql_set_marker(35, 'd3d3d3d3-0000-4000-8000-0000000000fe'), 'P0001', 'training invite is not valid', 'resting marker replaced by another dead invite id: raises');

-- untouched: an app_metadata write without the marker
select pg_temp.mk(33); select pg_temp.plain_insert(33);
delete from public.training_invites where id = pg_temp.i(33);
select lives_ok($q$update auth.users set raw_app_meta_data = raw_app_meta_data || '{"role_hint":"x"}'::jsonb where id = pg_temp.a(33)$q$, 'app_metadata UPDATE without the marker: succeeds');
select is(pg_temp.meta(33), '{"provider":"email","providers":["email"],"role_hint":"x"}'::jsonb, 'app_metadata UPDATE without the marker: written as given');

-- ===== the trigger and its grants ============================================================================================
select is((select count(*)::int from pg_trigger t where t.tgrelid = 'auth.users'::regclass and t.tgname = 'guard_training_invite_user_insert' and not t.tgisinternal
             and (t.tgtype & 2) = 2 and (t.tgtype & 4) = 4 and (t.tgtype & 16) = 16 and (t.tgtype & 1) = 1), 1, 'BEFORE INSERT OR UPDATE row trigger exists on auth.users');
select is((select prosecdef from pg_proc where oid = 'public.guard_training_invite_user_insert()'::regprocedure), true, 'the trigger function is SECURITY DEFINER');
select is((select proconfig::text from pg_proc where oid = 'public.guard_training_invite_user_insert()'::regprocedure), '{search_path=public}', 'search_path is pinned');
select is(has_function_privilege('anon', 'public.guard_training_invite_user_insert()', 'EXECUTE'), false, 'anon cannot execute the trigger function');
select is(has_function_privilege('authenticated', 'public.guard_training_invite_user_insert()', 'EXECUTE'), false, 'authenticated cannot execute the trigger function');
select is(has_function_privilege('public', 'public.guard_training_invite_user_insert()', 'EXECUTE'), false, 'PUBLIC cannot execute the trigger function');

-- the guard fires for the role Auth inserts as: a direct call as an API role still cannot reach the function
set local role authenticated;
select throws_ok($q$select public.guard_training_invite_user_insert()$q$, '42501', null, 'authenticated cannot call the trigger function directly');
reset role;

select * from finish();
rollback;
