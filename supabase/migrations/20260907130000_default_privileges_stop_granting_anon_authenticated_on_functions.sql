-- pg_default_acl Phase 2 — stop handing `anon` and `authenticated` an EXPLICIT
-- EXECUTE grant on every new function in `public`.
--
-- WHAT WAS THERE (prod, 2026-09-07):
--   pg_default_acl (postgres, public, 'f') = {postgres=X, anon=X, authenticated=X, service_role=X}
-- so every `CREATE FUNCTION` issued by role `postgres` — i.e. every migration —
-- minted a function with anon and authenticated named on its ACL, on top of the
-- hardwired PUBLIC=EXECUTE that Postgres adds to any new function.
--
-- 🚨 READ THIS BEFORE ASSUMING THIS MIGRATION MAKES NEW FUNCTIONS "BORN CLOSED".
-- IT DOES NOT, AND NO `ALTER DEFAULT PRIVILEGES` CAN.
-- `get_user_default_acl()` computes a new function's ACL as
--     acldefault('f', owner)  MERGED WITH  the pg_default_acl rows
-- and the merge is ADD-only (`aclmerge`, ACL_MODECHG_ADD). `acldefault` for a
-- function is `{owner=X, =X}` — that bare `=X` is PUBLIC. So the PUBLIC grant is
-- re-added no matter what this table says. Measured on prod in a rolled-back
-- block: with this migration applied, a fresh function is born
--     {=X/postgres, postgres=X/postgres, service_role=X/postgres}
-- and `has_function_privilege('anon', …, 'execute')` is still TRUE, via PUBLIC.
-- A per-function `REVOKE … FROM PUBLIC` remains mandatory. `lint:definer-grants`
-- is what enforces it; this migration does not replace that guard.
--
-- WHAT THIS MIGRATION IS ACTUALLY WORTH — proved by a two-arm probe on prod:
--   ARM A (before): CREATE FUNCTION f; REVOKE EXECUTE ON f FROM PUBLIC;
--     -> proacl {postgres=X, anon=X, authenticated=X, service_role=X}
--     -> anon=t, authenticated=t   ... STILL OPEN. The revoke looked done and
--        closed nothing, because the two explicit grants outlive it.
--   ARM B (after):  the same two statements
--     -> proacl {postgres=X, service_role=X}
--     -> anon=f, authenticated=f   ... CLOSED.
-- That is the footgun this removes: a partial revoke that reads as a fix and
-- isn't. It is a precondition for the per-function REVOKEs to work, not a hole
-- being plugged — effective privilege on a new function is UNCHANGED (PUBLIC
-- still covers both roles), so this migration cannot break a caller.
--
-- SCOPE — functions only, grantor `postgres` only.
--   * Tables ('r', anon=arwdDxtm) and sequences ('S', anon=rwU) are LEFT ALONE.
--     They are a bigger and genuinely different problem: `acldefault` gives a new
--     table NOTHING for PUBLIC, so there the default ACL IS the only source of
--     anon access and revoking it really would make new tables born closed.
--     Deliberately out of scope — the app relies on those grants today and it
--     needs its own PR. Tracked as Phase 3.
--   * The `supabase_admin` grantor row cannot be changed from here: role
--     `postgres` is not a member (`42501 permission denied to change default
--     privileges`), and the Supabase SQL editor also connects as `postgres`, so
--     the dashboard does not help either. It is also POINTLESS for functions:
--     the only public-schema functions supabase_admin owns are the 35 pg_trgm /
--     unaccent extension internals, and they carry `=X/supabase_admin` (PUBLIC)
--     anyway. No follow-up is owed on that arm.

alter default privileges for role postgres in schema public
  revoke execute on functions from public, anon, authenticated;

-- Fail loud. A grant migration that quietly no-ops is the failure mode this
-- whole workstream exists because of, so assert the end state — and carry a
-- POSITIVE control, so the block cannot pass by asking about nothing.
do $verify$
declare
  acl            text;
  probe_open     boolean;
  probe_closed_a boolean;
  probe_closed_b boolean;
begin
  select d.defaclacl::text into acl
  from pg_default_acl d
  join pg_namespace n on n.oid = d.defaclnamespace
  where n.nspname = 'public'
    and d.defaclobjtype = 'f'
    and d.defaclrole = 'postgres'::regrole;

  if acl is null then
    raise exception
      'pg_default_acl has no (postgres, public, functions) row — the REVOKE did not persist';
  end if;

  if acl ~ '\manon\M' or acl ~ '\mauthenticated\M' then
    raise exception
      'default privileges still name anon/authenticated on new functions: %', acl;
  end if;

  -- POSITIVE CONTROL: a new function with NO revoke must still be reachable by
  -- anon (through PUBLIC). If this arm is false, has_function_privilege() is
  -- answering about a role that does not exist and the negative arm below would
  -- pass for the wrong reason.
  execute 'create function public.zz_default_acl_probe_open() returns int language sql immutable as $f$ select 1 $f$';
  probe_open := has_function_privilege('anon', 'public.zz_default_acl_probe_open()', 'execute');

  -- THE INVARIANT: FROM PUBLIC alone now fully closes a brand-new function.
  execute 'create function public.zz_default_acl_probe_closed() returns int language sql immutable as $f$ select 1 $f$';
  execute 'revoke execute on function public.zz_default_acl_probe_closed() from public';
  probe_closed_a := has_function_privilege('anon', 'public.zz_default_acl_probe_closed()', 'execute');
  probe_closed_b := has_function_privilege('authenticated', 'public.zz_default_acl_probe_closed()', 'execute');

  execute 'drop function public.zz_default_acl_probe_open()';
  execute 'drop function public.zz_default_acl_probe_closed()';

  if not probe_open then
    raise exception
      'positive control failed: anon cannot execute an ungated new function, so the privilege check is not measuring what this asserts';
  end if;

  if probe_closed_a or probe_closed_b then
    raise exception
      'REVOKE … FROM PUBLIC still leaves a new function open (anon=%, authenticated=%)',
      probe_closed_a, probe_closed_b;
  end if;

  raise notice 'pg_default_acl phase 2 OK — new-function default is now %', acl;
end
$verify$;
