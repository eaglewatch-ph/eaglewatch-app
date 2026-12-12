-- Functions born closed — an event trigger that removes the hardwired PUBLIC
-- EXECUTE from every routine created in, or moved into, `public`.
--
-- WHY A TRIGGER. Postgres gives every new function EXECUTE to PUBLIC:
-- acldefault('f', owner) is {owner=X, =X}, and get_user_default_acl() merges
-- pg_default_acl onto it ADD-only, so no ALTER DEFAULT PRIVILEGES can remove it
-- (measured in 20260907130000). PUBLIC reaches `anon` (the key in the browser
-- bundle) and `authenticated` (every signed-in account). Until now the only lock
-- was a hand-written REVOKE … FROM PUBLIC in each migration, and a forgotten one
-- ships the function open with no error.
--
-- WHY PUBLIC ONLY. ddl_command_end cannot tell a brand-new function from a
-- CREATE OR REPLACE of an existing one. Revoking role grants here would strip
-- `authenticated` from the 156 functions pages call the next time one is
-- replaced. Nothing on prod depends on PUBLIC (measured 2026-09-23: 0 of 259
-- application routines hold it, swept by 20260916123000), so removing PUBLIC is
-- safe on both paths.
--
-- ORDER. The trigger fires at the end of the CREATE statement, BEFORE the
-- migration's own `GRANT EXECUTE … TO authenticated` on the next line, so an
-- intended grant always survives. Consequence (accepted 2026-09-23): a function
-- a signed-in session evaluates — RPC, RLS helper, invoker view, nested invoker
-- helper — must be GRANTed to `authenticated` explicitly, or it fails with
-- `permission denied for function`. Loud, not open. New tables have had the same
-- contract since 20260907140000 — through default privileges, which work for
-- tables because acldefault gives a table nothing for PUBLIC. Functions need
-- this trigger because acldefault gives them PUBLIC.
--
-- SUPAUTILS. Applied as `postgres` (not a superuser, not a reserved role), so
-- supautils lets it create the trigger and fires it for our DDL. It skips
-- superusers and reserved roles, so platform DDL by supabase_admin is untouched.
--
-- ROLLBACK: DROP EVENT TRIGGER functions_born_closed;
--           DROP FUNCTION public.functions_born_closed();
-- The sweep below changes nothing on prod, so nothing else needs undoing.
--
-- Watched by the `function-*` and `born-closed-*` arms of
-- `npm run verify:relation-grants` (replay) and `audit:relation-drift` (weekly,
-- prod). The tag list is pinned against scripts/lib/relation-grant-invariant.mjs
-- BORN_CLOSED_TRIGGER by scripts/__tests__/relation-grant-invariant.test.ts.

create or replace function public.functions_born_closed()
returns event_trigger
language plpgsql
security invoker
set search_path = pg_catalog
as $fn$
declare
  cmd record;
begin
  for cmd in
    select c.objid, c.object_identity
    from pg_event_trigger_ddl_commands() c
    where c.classid = 'pg_proc'::regclass
      and c.schema_name = 'public'
      and not c.in_extension
  loop
    -- An extension member (pg_trgm, unaccent) keeps the grants its extension
    -- script gave it; its owner is supabase_admin and it is not ours to close.
    continue when exists (
      select 1 from pg_depend d
      where d.classid = 'pg_proc'::regclass
        and d.objid = cmd.objid
        and d.deptype = 'e'
    );

    -- search_path is pg_catalog, so regprocedure prints schema-qualified.
    execute format('revoke execute on routine %s from public', cmd.objid::regprocedure);

    -- FAIL CLOSED. A REVOKE by a role that is not the owner only warns, so read
    -- the result back and abort the DDL rather than let it ship open.
    if exists (
      select 1
      from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where p.oid = cmd.objid
        and a.grantee = 0
        and a.privilege_type = 'EXECUTE'
    ) then
      raise exception
        'functions_born_closed: % still grants EXECUTE to PUBLIC after the revoke — refusing to let it ship open',
        cmd.object_identity
        using hint = 'The revoke ran as ' || current_user || ', who does not own it (e.g. after ALTER … OWNER TO). '
                  || 'Revoke EXECUTE FROM PUBLIC as the owner first, then retry.';
    end if;
  end loop;
end
$fn$;

-- The trigger function exists before the trigger does, so it locks itself by
-- hand. It returns event_trigger and cannot be called directly anyway (0A000).
revoke all on function public.functions_born_closed() from public, anon, authenticated;

drop event trigger if exists functions_born_closed;
create event trigger functions_born_closed
  on ddl_command_end
  when tag in ('CREATE FUNCTION', 'CREATE PROCEDURE', 'CREATE AGGREGATE',
               'ALTER FUNCTION', 'ALTER PROCEDURE', 'ALTER ROUTINE', 'ALTER AGGREGATE')
  execute function public.functions_born_closed();

-- >>> sweep
-- One-time sweep over the SAME population the trigger guards. On prod this
-- closes nothing (0 PUBLIC, 0 anon on 2026-09-23). In a from-zero replay it
-- closes the routines that replay open because prod was fixed out of band, so the
-- replay matches prod. Each one is named, so a replay-only straggler that the
-- e2e suite leaned on is visible in the log. No RAISE on zero rows (lint:replay).
do $sweep$
declare
  r record;
  n int := 0;
begin
  for r in
    select p.oid::regprocedure as fn
    from pg_proc p
    join pg_namespace ns on ns.oid = p.pronamespace
    where ns.nspname = 'public'
      and not exists (
        select 1 from pg_depend d
        where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e'
      )
      and exists (
        select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        where a.privilege_type = 'EXECUTE'
          and (a.grantee = 0 or a.grantee = 'anon'::regrole)
      )
  loop
    execute format('revoke execute on routine %s from public, anon', r.fn);
    raise notice 'functions_born_closed sweep: closed %', r.fn;
    n := n + 1;
  end loop;
  raise notice 'functions_born_closed sweep: closed % routine(s) (0 expected on production)', n;
end
$sweep$;
-- <<< sweep

-- Fail loud, with a POSITIVE control, so the block can't pass by asking
-- about a role that can execute nothing.
-- replay-ok: catalog assertions only — the NOT FOUND is about the event trigger
-- this same file creates above, and every probe is created here, so an empty
-- from-zero database satisfies every check exactly as production does.
do $verify$
declare
  want_tags text[] := array['CREATE FUNCTION', 'CREATE PROCEDURE', 'CREATE AGGREGATE',
                            'ALTER FUNCTION', 'ALTER PROCEDURE', 'ALTER ROUTINE', 'ALTER AGGREGATE'];
  t        record;
  open_n   int;
  open_ls  text;
begin
  -- 1. The trigger is there, enabled, on the right event, function and tags.
  select * into t from pg_event_trigger where evtname = 'functions_born_closed';
  if not found then
    raise exception 'functions_born_closed: the event trigger does not exist';
  end if;
  if t.evtenabled not in ('O', 'A')
     or t.evtevent <> 'ddl_command_end'
     or t.evtfoid <> 'public.functions_born_closed()'::regprocedure
     or not (t.evttags @> want_tags) then
    raise exception 'functions_born_closed is misconfigured: enabled=% event=% tags=%',
      t.evtenabled, t.evtevent, t.evttags;
  end if;

  -- 6 (run first). POSITIVE CONTROL: outside `public` the trigger does not
  -- apply, so a new function there IS executable by anon. If this is false,
  -- has_function_privilege() is not measuring what the checks below assume.
  execute 'create schema zz_born_closed_probe';
  execute 'create function zz_born_closed_probe.ctl() returns int language sql immutable as ''select 1''';
  if not has_function_privilege('anon', 'zz_born_closed_probe.ctl()', 'EXECUTE') then
    raise exception 'functions_born_closed: positive control failed — anon cannot execute an ungated function outside public, so the checks below would pass for the wrong reason';
  end if;
  execute 'drop schema zz_born_closed_probe cascade';

  -- 2. A new function with no REVOKE is born closed to both session roles.
  execute 'create function public.zz_born_closed_probe_a() returns int language sql immutable as ''select 1''';
  if has_function_privilege('anon', 'public.zz_born_closed_probe_a()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.zz_born_closed_probe_a()', 'EXECUTE') then
    raise exception 'functions_born_closed: a new function was born open';
  end if;

  -- 3. The migration's own GRANT, issued after the CREATE, survives.
  execute 'create function public.zz_born_closed_probe_b() returns int language sql immutable as ''select 1''';
  execute 'grant execute on function public.zz_born_closed_probe_b() to authenticated';
  if not has_function_privilege('authenticated', 'public.zz_born_closed_probe_b()', 'EXECUTE') then
    raise exception 'functions_born_closed: an explicit GRANT to authenticated did not survive';
  end if;
  if has_function_privilege('anon', 'public.zz_born_closed_probe_b()', 'EXECUTE') then
    raise exception 'functions_born_closed: granting authenticated left anon open';
  end if;

  -- 4. CREATE OR REPLACE keeps the role grant (the trigger revokes PUBLIC only).
  execute 'create or replace function public.zz_born_closed_probe_b() returns int language sql immutable as ''select 2''';
  if not has_function_privilege('authenticated', 'public.zz_born_closed_probe_b()', 'EXECUTE') then
    raise exception 'functions_born_closed: CREATE OR REPLACE stripped the authenticated grant';
  end if;

  execute 'drop function public.zz_born_closed_probe_a()';
  execute 'drop function public.zz_born_closed_probe_b()';

  -- 5. The population the trigger guards is fully closed.
  select count(*), string_agg(p.oid::regprocedure::text, ', ' order by p.oid::regprocedure::text)
    into open_n, open_ls
  from pg_proc p
  join pg_namespace ns on ns.oid = p.pronamespace
  where ns.nspname = 'public'
    and not exists (
      select 1 from pg_depend d
      where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e'
    )
    and exists (
      select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where a.privilege_type = 'EXECUTE'
        and (a.grantee = 0 or a.grantee = 'anon'::regrole)
    );
  if open_n > 0 then
    raise exception '% routine(s) in public still grant EXECUTE to PUBLIC or anon: %', open_n, open_ls;
  end if;

  raise notice 'functions_born_closed OK — trigger live on % tag(s), every application routine in public closed to PUBLIC and anon',
    array_length(t.evttags, 1);
end
$verify$;
