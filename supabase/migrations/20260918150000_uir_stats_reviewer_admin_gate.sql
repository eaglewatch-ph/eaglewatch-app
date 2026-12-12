-- 20260918150000_uir_stats_reviewer_admin_gate.sql
--
-- The UIR Statistics REVIEWER dimension becomes admin-only in SQL, not only in
-- TypeScript.
--
-- THE GAP. Spec §6 makes reviewer names admin-only, and `lib/uir-stats/params.ts`
-- honours that: `toRpcInput` sets `include_reviewers` and forwards the `reviewer`
-- filter only when the server has resolved the caller as an admin. All four call
-- paths (the page, both server actions, the CSV export route) pass that flag
-- correctly. But `uir_stats(jsonb)`, `uir_stats_base(jsonb)` and
-- `uir_stats_reviewers()` are all EXECUTE-granted to `authenticated`, so the flag
-- is a REQUEST the caller writes, not a grant the server issues: a Security
-- Assistant with a valid session can `POST /rest/v1/rpc/uir_stats` with
-- `{"p":{"include_reviewers":true}}` and read back `by_reviewer` — every
-- reviewer's full name and their decision counts — and can pass `reviewer=<uuid>`
-- to narrow their own figures by an admin they are not entitled to ask about.
--
-- The live comment on the declaration claimed "profiles RLS is the second line".
-- It is not a line at all: `profiles` has one SELECT policy,
-- `authenticated_read_all`, whose USING is
-- `id = auth.uid() OR is_active_user()` — every active user may read every
-- profile row. Verified on prod 2026-09-18 (`pg_policies`).
--
-- THE FIX. The caller's own roles decide, inside the functions:
--   * `public.uir_stats_caller_is_admin()` — a SECURITY INVOKER predicate over the
--     caller's own `profiles` row, matching `isAdminRole` in `lib/roles.ts`
--     exactly (admin OR super_admin OR department_manager), so the SQL gate can
--     never be NARROWER than the TypeScript one and break an admin's page.
--   * `uir_stats` — the `include_reviewers` flag is ANDed with that predicate, so
--     a non-admin gets `by_reviewer: []`, which is exactly what `toRpcInput`
--     already produced for them.
--   * `uir_stats_base` — the `reviewer` filter is read only for an admin, so a
--     non-admin gets their whole cohort back, which is again what `toRpcInput`
--     already produced. This also covers `uir_stats_rows`, the drill-down row
--     list, which reads its cohort from the same function.
--   * `uir_stats_reviewers()` — the filter bar's dropdown returns no rows to a
--     non-admin instead of every reviewer's name.
-- Nothing changes for an admin, and no TypeScript call site changes behaviour.
--
-- WHY THE HASH PINS. `uir_stats` is a 56 KB body that several branches have edited
-- in the last fortnight, so a migration that RESTATES it installs its own
-- pre-image and silently reverts whatever landed in between. This edits the LIVE
-- body in place, pinning the input md5 (so it refuses to install over a body it
-- was not generated against — regenerate rather than force) and the output md5
-- (so a `replace()` that matched nothing cannot install happily). Live and
-- replay input for `uir_stats`: 55,652 chars, md5
-- 096be84c117376f177b41150a71ee86d, the exact body `20260916200000` (#1165)
-- asserts as ITS output — so a from-zero replay reaches this file with the same
-- bytes production has. Same shape for `uir_stats_base`: 5,748 chars, md5
-- e7fcbcb5c4b67c81255836eccb4555d0.
--
-- Both `SET`s are restated on every rebuild because `CREATE OR REPLACE ... SET`
-- REPLACES the whole proconfig array rather than merging into it; dropping
-- `plan_cache_mode = 'force_custom_plan'` costs a 10-50x regression from the
-- sixth call on a pooled connection, with no error at all.

-- =============================================================================
-- 1. The predicate.
--
-- SECURITY INVOKER on purpose: it runs as the caller, reads the caller's OWN
-- profile row (the `id = auth.uid()` arm of `authenticated_read_all` alone is
-- enough for that), and returns false under the service role, where `auth.uid()`
-- is NULL. Nothing in the app calls `uir_stats` on a service-role client, so that
-- false is unreachable in production; it is the safe direction regardless.
-- =============================================================================
create or replace function public.uir_stats_caller_is_admin()
returns boolean
language sql
stable
security invoker
set search_path = public
as $fn$
  select exists (
    select 1 from public.profiles p
    where p.id = (select auth.uid())
      and p.roles && array['admin', 'super_admin', 'department_manager']::text[]
  );
$fn$;

-- A new function is born with EXECUTE granted to PUBLIC whatever the default
-- privileges say, and CREATE OR REPLACE of an existing one keeps its ACL — so
-- these run unconditionally, and a from-zero replay lands where production is.
revoke execute on function public.uir_stats_caller_is_admin() from public, anon;
grant execute on function public.uir_stats_caller_is_admin() to authenticated, service_role;

-- =============================================================================
-- 2. uir_stats_reviewers() — the filter bar's Reviewer dropdown.
--
-- Restated in full rather than edited in place: 258 chars, one statement, and no
-- other branch has touched it. The admin arm is written first for the reader —
-- the planner is free to order the two conjuncts however it likes, so this is
-- about which condition the rule IS, not about skipping the `guard_uirs` scan.
-- =============================================================================
create or replace function public.uir_stats_reviewers()
returns table(id uuid, name text)
language sql
stable
security invoker
set search_path = public
as $fn$
  select p.id, p.full_name as name
  from public.profiles p
  where public.uir_stats_caller_is_admin()
    and p.id in (
    select coalesce(u.approved_by, u.rejected_by, u.reviewer_id)
    from public.guard_uirs u where u.deleted_at is null and u.review_status <> 'pending')
  order by p.full_name;
$fn$;

revoke execute on function public.uir_stats_reviewers() from public, anon;
grant execute on function public.uir_stats_reviewers() to authenticated, service_role;

-- =============================================================================
-- 3. uir_stats_base(jsonb) — the reviewer FILTER, for `uir_stats` and
--    `uir_stats_rows` alike.
-- =============================================================================
do $rebuild_base$
declare
  v_src text;
  v_new text;
  v_ret text;
begin
  select prosrc into v_src from pg_proc
   where oid = 'public.uir_stats_base(jsonb)'::regprocedure;

  -- A re-run: say so rather than failing the md5 check, which would read as drift.
  if position('uir_stats_caller_is_admin' in v_src) > 0 then
    raise notice 'uir_stats_base already gates the reviewer filter — skipping';
    return;
  end if;

  if md5(v_src) is distinct from 'e7fcbcb5c4b67c81255836eccb4555d0' then
    raise exception 'uir_stats_base reviewer gate: unexpected source md5 %, regenerate the edit from the live body rather than forcing it', md5(v_src);
  end if;

  v_new := replace(v_src,
$before$  v_reviewer  uuid := nullif(p->>'reviewer','')::uuid;
$before$,
$after$  -- Admin-only, like the reviewer NAMES in uir_stats: this function is
  -- EXECUTE-granted to `authenticated`, so the TypeScript gate in
  -- lib/uir-stats/params.ts cannot be the only one. A non-admin asking for a
  -- reviewer gets their whole cohort back, which is what dropping the parameter
  -- in toRpcInput already did.
  v_reviewer  uuid := case when public.uir_stats_caller_is_admin()
                        then nullif(p->>'reviewer','')::uuid end;
$after$);

  if md5(v_new) is distinct from '9604c1dd333a4d570be0597ed677e3ec' then
    raise exception 'uir_stats_base reviewer gate: target md5 mismatch %', md5(v_new);
  end if;

  -- The 25-column OUT list is read back out of the catalog rather than
  -- transcribed: a hand-restated `returns table(...)` is one more pre-image this
  -- migration would install, and `create or replace` rejects any drift in it with
  -- "cannot change return type" long after the md5 pin has already passed.
  v_ret := pg_get_function_result('public.uir_stats_base(jsonb)'::regprocedure);

  execute 'create or replace function public.uir_stats_base(p jsonb) returns '
    || v_ret
    || $head$
    language plpgsql stable security invoker
    set search_path = public
    set plan_cache_mode = 'force_custom_plan'
    as $head$ || quote_literal(v_new);
end
$rebuild_base$;

revoke execute on function public.uir_stats_base(jsonb) from public, anon;
grant execute on function public.uir_stats_base(jsonb) to authenticated, service_role;

-- =============================================================================
-- 4. uir_stats(jsonb) — the reviewer NAMES.
-- =============================================================================
do $rebuild_stats$
declare
  v_src text;
  v_new text;
begin
  select prosrc into v_src from pg_proc
   where oid = 'public.uir_stats(jsonb)'::regprocedure;

  if position('uir_stats_caller_is_admin' in v_src) > 0 then
    raise notice 'uir_stats already gates include_reviewers — skipping';
    return;
  end if;

  if md5(v_src) is distinct from '096be84c117376f177b41150a71ee86d' then
    raise exception 'uir_stats reviewer gate: unexpected source md5 %, regenerate the edit from the live body rather than forcing it', md5(v_src);
  end if;

  v_new := replace(v_src,
$before$  -- Reviewer names are admin-only (spec §6). The server action sets this flag; the
  -- client can never reach the RPC directly, and profiles RLS is the second line.
  v_reviewers boolean := coalesce(nullif(p->>'include_reviewers','')::boolean, false);
$before$,
$after$  -- Reviewer names are admin-only (spec §6), and the flag in `p` is a REQUEST, not a
  -- grant. `uir_stats` is EXECUTE-granted to `authenticated`, so an SA can POST
  -- /rest/v1/rpc/uir_stats with include_reviewers set and skip the server action
  -- entirely; `profiles` RLS is not a second line either, because
  -- `authenticated_read_all` lets every active user read every profile row. The
  -- caller's own roles decide, and the TypeScript flag can only narrow that.
  v_reviewers boolean := coalesce(nullif(p->>'include_reviewers','')::boolean, false)
                         and public.uir_stats_caller_is_admin();
$after$);

  if md5(v_new) is distinct from '942c9e8f1a1b0587394ca664defd123e' then
    raise exception 'uir_stats reviewer gate: target md5 mismatch %', md5(v_new);
  end if;

  execute $head$create or replace function public.uir_stats(p jsonb)
    returns jsonb language plpgsql stable security invoker
    set search_path = public
    set plan_cache_mode = 'force_custom_plan'
    as $head$ || quote_literal(v_new);
end
$rebuild_stats$;

revoke execute on function public.uir_stats(jsonb) from public, anon;
grant execute on function public.uir_stats(jsonb) to authenticated, service_role;

-- =============================================================================
-- Postconditions.
--
-- STRUCTURE and SHAPE only, deliberately. This migration is a syntactic rewrite,
-- so it is proved syntactically (the gate call is in each body, the flags and
-- SETs survived, the grants are where they should be) plus one live call per
-- rebuilt function to prove the new body PARSES — plpgsql plans a statement only
-- when it runs it, so a syntax error raises on the call, never on the install.
--
-- No arm here asserts "a non-admin sees no reviewers", because on a from-zero
-- replay the database is empty and that assertion would pass with the gate
-- deleted. The behavioural proof is a two-armed control against real production
-- rows, run under `set local role authenticated` with a real SA's JWT claims and
-- an admin's as the positive arm; it is recorded in
-- docs/reviews/2026-09-18-uir-stats-reviewer-gate.md.
--
-- replay-ok: shape assertions over a self-made call — no target rows
-- =============================================================================
do $verify$
declare
  problems text[] := '{}';
  v_res    jsonb;
  v_n      int;
begin
  -- The predicate exists, is INVOKER, and is closed to anon.
  if not exists (
    select 1 from pg_proc
     where oid = 'public.uir_stats_caller_is_admin()'::regprocedure
       and not prosecdef and provolatile = 's'
       and proconfig @> array['search_path=public']
  ) then
    problems := problems || format('uir_stats_caller_is_admin is missing, or is not a STABLE SECURITY INVOKER function with search_path pinned');
  end if;
  if has_function_privilege('anon', 'public.uir_stats_caller_is_admin()', 'execute') then
    problems := problems || format('anon can execute uir_stats_caller_is_admin');
  end if;
  if not has_function_privilege('authenticated', 'public.uir_stats_caller_is_admin()', 'execute') then
    problems := problems || format('authenticated cannot execute uir_stats_caller_is_admin');
  end if;

  -- With no JWT on the session, the caller is not an admin. (The POSITIVE arm of
  -- this control needs a real profile row and lives in the review note.)
  if public.uir_stats_caller_is_admin() then
    problems := problems || format('uir_stats_caller_is_admin returned true with no JWT claims set');
  end if;

  -- Each rebuilt body reaches the gate.
  if (select position('uir_stats_caller_is_admin' in prosrc)
        from pg_proc where oid = 'public.uir_stats(jsonb)'::regprocedure) = 0 then
    problems := problems || format('uir_stats does not gate include_reviewers on the caller''s role');
  end if;
  if (select position('uir_stats_caller_is_admin' in prosrc)
        from pg_proc where oid = 'public.uir_stats_base(jsonb)'::regprocedure) = 0 then
    problems := problems || format('uir_stats_base does not gate the reviewer filter on the caller''s role');
  end if;
  if (select position('uir_stats_caller_is_admin' in prosrc)
        from pg_proc where oid = 'public.uir_stats_reviewers()'::regprocedure) = 0 then
    problems := problems || format('uir_stats_reviewers does not gate its rows on the caller''s role');
  end if;

  -- Flags, SETs and body hashes survived the rebuild (CREATE OR REPLACE ... SET
  -- replaces proconfig wholesale).
  if not exists (
    select 1 from pg_proc where oid = 'public.uir_stats(jsonb)'::regprocedure
      and not prosecdef and provolatile = 's'
      and md5(prosrc) = '942c9e8f1a1b0587394ca664defd123e'
      and proconfig @> array['search_path=public', 'plan_cache_mode=force_custom_plan']
  ) then
    problems := problems || format('uir_stats lost its expected body, invoker flag or SETs');
  end if;
  if not exists (
    select 1 from pg_proc where oid = 'public.uir_stats_base(jsonb)'::regprocedure
      and not prosecdef and provolatile = 's'
      and md5(prosrc) = '9604c1dd333a4d570be0597ed677e3ec'
      and proconfig @> array['search_path=public', 'plan_cache_mode=force_custom_plan']
  ) then
    problems := problems || format('uir_stats_base lost its expected body, invoker flag or SETs');
  end if;

  -- The rebuilt bodies parse and still answer. An empty window returns the empty
  -- shapes, which is all this needs to prove.
  v_res := public.uir_stats(jsonb_build_object(
    'from', '1900-01-01', 'to', '1900-01-02', 'by', 'day', 'basis', 'incident',
    'include_reviewers', true, 'reviewer', '00000000-0000-0000-0000-000000000000',
    'keys', jsonb_build_array('by_reviewer', 'kpis')));
  if jsonb_typeof(v_res->'by_reviewer') <> 'array' then
    problems := problems || format('uir_stats by_reviewer came back as %s, not an array',
      coalesce(jsonb_typeof(v_res->'by_reviewer'), 'absent'));
  end if;
  if v_res->'kpis' is null then
    problems := problems || format('uir_stats stopped returning kpis');
  end if;

  select count(*) into v_n from public.uir_stats_base(jsonb_build_object(
    'from', '1900-01-01', 'to', '1900-01-02', 'basis', 'incident',
    'reviewer', '00000000-0000-0000-0000-000000000000'));
  if v_n <> 0 then
    problems := problems || format('uir_stats_base returned %s rows for an 1900 window', v_n);
  end if;

  select count(*) into v_n from public.uir_stats_reviewers();
  if v_n <> 0 then
    problems := problems || format('uir_stats_reviewers returned %s rows to a caller with no JWT claims', v_n);
  end if;

  if array_length(problems, 1) > 0 then
    raise exception E'uir_stats reviewer gate postcondition failed (% problem(s)):\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  end if;
end
$verify$;
