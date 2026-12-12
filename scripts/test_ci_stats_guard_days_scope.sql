-- scripts/test_ci_stats_guard_days_scope.sql
--
-- Proves, with data, that `ci_stats`' `guard_days` cannot be SLICED by a non-admin —
-- and that the count they receive is unchanged, which is the half that must NOT
-- regress (AMENDMENTS D17b).
--
-- WHY THIS EXISTS. Before 20260918190000, the place filters (`client`, `area`, `city`,
-- `region`, `pc`, `det`, `sa`) reached the `gd` CTE for every caller, so a direct RPC
-- call turned this page into a manpower oracle. Measured on production 2026-09-18 as a
-- real `sa`+`supervisor` covering 20 McDonald's detachments and zero Planet Sports:
-- no filter 4,294 guard-days (identical to the admin's), `client=PlanetSports` 1,444,
-- `client=McDonalds` 2,743, `area=NCR` 2,601.
--
-- 🚨 WHAT THIS DOES NOT PROVE. `guard_soundoffs`' own SELECT policy admits every active
-- `admin`/`supervisor`/`sa` to EVERY row, and the same non-admin read 1,445 Planet
-- Sports start-sound-offs straight off the table in the same session. This file proves
-- the STATISTICS SURFACE no longer breaks manpower down for them; it does not prove the
-- data is unreachable, and nobody should read it that way. See the migration header.
--
-- THE THREE ARMS
--   1. CONTROL — an admin still slices: client A and client B give different answers.
--      Without this arm, "the non-admin's two answers match" is satisfied by a fixture
--      that never took, which is exactly how an empty table faked a pass in #1175.
--   2. The non-admin's answer is INVARIANT under the client filter.
--   3. ...and equals the admin's UNFILTERED total, so D17b's "the count is not secret,
--      and they still receive it" is preserved rather than quietly turned into a zero.
--
-- HOW TO RUN. Local stack only — it writes rows.
--
--   docker exec -i supabase_db_<project> psql -U postgres -d postgres \
--     -f - < scripts/test_ci_stats_guard_days_scope.sql
--
-- Everything is one transaction ending in ROLLBACK, so the shared local stack is left
-- as found (no `db reset`, and none must be run — other worktrees share it). Nothing in
-- CI runs this; re-run it by hand when touching the `gd` CTE or `ci_caller_is_admin()`.

begin;

do $proof$
declare
  v_client_a uuid;
  v_client_b uuid;
  v_det_a    uuid;
  v_det_b    uuid;
  v_emp      uuid;
  v_viewer   uuid := '00000000-0000-4000-8000-0000000000c1';
  v_admin    uuid := '00000000-0000-4000-8000-0000000000c2';
  v_from constant date := '2026-06-01';
  v_to   constant date := '2026-06-30';
  -- Distinct guard-days: `gd` groups by (guard_id, PHT day), so N guards x 1 day = N.
  v_days_a constant int := 7;
  v_days_b constant int := 3;
  v_admin_a int; v_admin_b int; v_admin_all int;
  v_view_a  int; v_view_b  int; v_view_all  int;
  problems text[] := '{}';
begin
  -- ---------------------------------------------------------------------------
  -- Fixture: two clients, one detachment each, different guard-day counts.
  -- ---------------------------------------------------------------------------
  insert into public.clients (name) values ('ZZ GD Client A') returning id into v_client_a;
  insert into public.clients (name) values ('ZZ GD Client B') returning id into v_client_b;

  insert into public.detachments (name, area, city, client_id, status)
  values ('ZZ GD Det A', 'NCR', 'Quezon City', v_client_a, 'operational') returning id into v_det_a;
  insert into public.detachments (name, area, city, client_id, status)
  values ('ZZ GD Det B', 'Luzon', 'Angeles', v_client_b, 'operational') returning id into v_det_b;

  insert into auth.users (id, email) values
    (v_viewer, 'zz-gd-viewer@example.test'), (v_admin, 'zz-gd-admin@example.test');

  insert into public.profiles (id, email, full_name, roles, status)
  values (v_viewer, 'zz-gd-viewer@example.test', 'ZZ GD Viewer', array['sa','supervisor']::text[], 'active')
  on conflict (id) do update set roles = excluded.roles, status = excluded.status;

  insert into public.profiles (id, email, full_name, roles, status)
  values (v_admin, 'zz-gd-admin@example.test', 'ZZ GD Admin', array['admin']::text[], 'active')
  on conflict (id) do update set roles = excluded.roles, status = excluded.status;

  insert into public.employees (full_name, employee_type, user_id)
  values ('ZZ GD Viewer', 'supervisor', v_viewer) returning id into v_emp;

  -- The viewer supervises A only. B is a client they have nothing to do with —
  -- the Planet Sports of this fixture.
  insert into public.detachment_supervisors (detachment_id, employee_id, position)
  values (v_det_a, v_emp, 'Supervisor');

  -- One 'start' sound-off per synthetic guard, all on the same PHT day, so the
  -- guard-day count equals the guard count. `guard_soundoffs.guard_id` is FK'd to
  -- `employees`, hence the data-modifying CTE rather than bare uuids.
  with new_guards as (
    insert into public.employees (full_name, employee_type)
    select 'ZZ GD Guard A ' || g, 'guard' from generate_series(1, v_days_a) g
    returning id
  )
  insert into public.guard_soundoffs (guard_id, submitted_by, type, detachment_id, submitted_at)
  select id, v_admin, 'start', v_det_a, '2026-06-10 09:00:00+08'::timestamptz from new_guards;

  with new_guards as (
    insert into public.employees (full_name, employee_type)
    select 'ZZ GD Guard B ' || g, 'guard' from generate_series(1, v_days_b) g
    returning id
  )
  insert into public.guard_soundoffs (guard_id, submitted_by, type, detachment_id, submitted_at)
  select id, v_admin, 'start', v_det_b, '2026-06-10 09:00:00+08'::timestamptz from new_guards;

  set local role authenticated;

  -- ---------------------------------------------------------------------------
  -- ARM 1, the control: an admin still slices by client.
  -- ---------------------------------------------------------------------------
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);

  v_admin_a := (public.ci_stats(jsonb_build_object('from', v_from::text, 'to', v_to::text,
    'by','month','basis','incident','client', v_client_a::text,
    'keys', jsonb_build_array('guard_days')))->'guard_days'->>'days')::int;
  v_admin_b := (public.ci_stats(jsonb_build_object('from', v_from::text, 'to', v_to::text,
    'by','month','basis','incident','client', v_client_b::text,
    'keys', jsonb_build_array('guard_days')))->'guard_days'->>'days')::int;
  v_admin_all := (public.ci_stats(jsonb_build_object('from', v_from::text, 'to', v_to::text,
    'by','month','basis','incident',
    'keys', jsonb_build_array('guard_days')))->'guard_days'->>'days')::int;

  if v_admin_a <> v_days_a or v_admin_b <> v_days_b then
    problems := problems || format(
      'CONTROL FAILED: an admin should slice %s/%s by client, got %s/%s. The fixture did not take — every arm below is vacuous.',
      v_days_a, v_days_b, v_admin_a, v_admin_b);
  end if;
  if v_admin_all < v_days_a + v_days_b then
    problems := problems || format(
      'CONTROL FAILED: the unfiltered total %s is below the %s guard-days this fixture inserted.',
      v_admin_all, v_days_a + v_days_b);
  end if;

  -- ---------------------------------------------------------------------------
  -- ARMS 2 and 3: the non-admin cannot slice, and still receives the total.
  -- ---------------------------------------------------------------------------
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_viewer, 'role', 'authenticated')::text, true);

  v_view_a := (public.ci_stats(jsonb_build_object('from', v_from::text, 'to', v_to::text,
    'by','month','basis','incident','client', v_client_a::text,
    'keys', jsonb_build_array('guard_days')))->'guard_days'->>'days')::int;
  v_view_b := (public.ci_stats(jsonb_build_object('from', v_from::text, 'to', v_to::text,
    'by','month','basis','incident','client', v_client_b::text,
    'keys', jsonb_build_array('guard_days')))->'guard_days'->>'days')::int;
  v_view_all := (public.ci_stats(jsonb_build_object('from', v_from::text, 'to', v_to::text,
    'by','month','basis','incident','area','Luzon',
    'keys', jsonb_build_array('guard_days')))->'guard_days'->>'days')::int;

  if v_view_a <> v_view_b then
    problems := problems || format(
      '🚨 ARM 2 FAILED — the non-admin can still SLICE guard_days by client: A=%s B=%s',
      v_view_a, v_view_b);
  end if;
  if v_view_all <> v_view_a then
    problems := problems || format(
      '🚨 ARM 2 FAILED — the non-admin can still slice guard_days by AREA: area=%s vs client=%s',
      v_view_all, v_view_a);
  end if;
  if v_view_a <> v_admin_all then
    problems := problems || format(
      'ARM 3 FAILED — D17b regression: the non-admin should still receive the org-wide total %s, got %s',
      v_admin_all, v_view_a);
  end if;

  reset role;

  if array_length(problems, 1) > 0 then
    raise exception E'ci_stats guard_days scope proof failed (% problem(s)):\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  end if;

  raise notice 'ci_stats guard_days scope: PASS — admin sliced %/% ; non-admin got % for every filter, == the org-wide total %.',
    v_admin_a, v_admin_b, v_view_a, v_admin_all;
end;
$proof$;

rollback;
