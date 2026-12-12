-- 20260918190000_ci_stats_guard_days_scope.sql
--
-- Two edits to public.ci_stats, from the 2026-09-18 audit
-- (docs/reviews/2026-09-18-ci-stats-dimension-gate.md):
--
--   1. a non-admin can no longer SLICE `guard_days` by client / area / city /
--      region / PC / detachment / SA;
--   2. `markers.go_lives` is removed — it has no consumer on this page.
--
-- =============================================================================
-- 1. guard_days — the slice, not the count
-- =============================================================================
-- `guard_days` is org-wide by design and stays that way. AMENDMENTS D17b is
-- explicit: "Do NOT also strip guard_days. It is a denominator, not a rate, and
-- the non-admin's browser already receives it in the page's own RSC payload."
-- D11a's `showGuardDays: isAdmin` is a WRONG-MATHS gate (own incidents divided
-- by everyone's guard-days), not a secrecy one. Neither note is being reversed
-- here and the count a non-admin receives is UNCHANGED.
--
-- What neither note contemplated is that the place filters reach `gd` too, so a
-- direct RPC call turned the statistics page into a manpower oracle for cohorts
-- the caller has nothing to do with. Measured on production 2026-09-18 as a real
-- `sa`+`supervisor` who covers 20 McDonald's detachments and zero Planet Sports:
--
--     no client filter   4,294 guard-days   (== the admin's answer)
--     client=PlanetSports 1,444
--     client=McDonalds    2,743
--     area=NCR            2,601
--
-- After this migration the first line is all they can get: for a non-admin the
-- place filters are not applied to `gd` at all, so the number is invariant under
-- filtering rather than being a queryable breakdown. The tile that would display
-- it still renders "—" for them (D11a), so nothing visible changes for any role.
--
-- 🚨 THIS IS NOT A CONTAINMENT BOUNDARY, AND MUST NOT BE READ AS ONE.
-- `guard_soundoffs`' own SELECT policy is
--     is_active_user() AND (submitted_by = auth.uid()
--                           OR roles && array['admin','supervisor','sa'])
-- — every active supervisor and SA may read EVERY sound-off row. Measured in the
-- same session, the same non-admin read 1,445 Planet Sports start-sound-offs
-- straight off the table via PostgREST. So this migration closes a convenient
-- oracle on the statistics surface; it does NOT make agency-wide manpower
-- unreachable, and no future reader should conclude from "guard_days is gated"
-- that the underlying data is protected. The only thing that would contain it is
-- narrowing that policy, which is a far larger change (87 supervisors read that
-- table through DMC/DTR/payroll) and is deliberately NOT attempted here.
--
-- =============================================================================
-- 2. markers.go_lives — dead weight
-- =============================================================================
-- `markers.go_lives` is built on every `when`-section request, serialized into
-- every viewer's payload, and never drawn: `CalendarHeatmap` reads only
-- `markers.holidays`, and a repo-wide search finds no other CI reader. (UIR's
-- `DailyTrendCard` renders its own equivalent — that one stays.)
--
-- Its scoping was correct (`d.id in (select detachment_id from inp)`) and was
-- proven with a fixture in #1175. Removing the field retires both the field and
-- that proof: `scripts/test_ci_stats_markers_scope.sql` is deleted in this
-- change, because a test whose subject no longer exists is worse than no test.
--
-- `markers` itself STAYS — `holidays` has a live consumer — so `CI_RESULT_KEYS`,
-- `lib/ci-stats/keys.ts` and `npm run lint:stats-keys` are untouched. Only
-- `CiStatsResult['markers']` loses a field.
--
-- =============================================================================
-- Method
-- =============================================================================
-- `ci_stats` is a 43 KB body that several branches edit each week, so this file
-- edits the LIVE body in place, anchored on the two regions it changes, and
-- refuses to install if an anchor is missing. Deliberately no whole-body md5 pin
-- (a sibling migration editing this function for an unrelated reason is
-- legitimate); the anchors plus the postconditions are the checks that matter.
--
-- Both proconfig pins are restated because CREATE OR REPLACE ... SET REPLACES the
-- whole proconfig array rather than merging into it; dropping
-- plan_cache_mode='force_custom_plan' costs 421 ms -> 6,485 ms on the sixth
-- execution of a pooled statement, with no error at all (npm run lint:plan-cache).
--
-- Replays from zero cleanly: function definitions and grants only, no row
-- assumptions, nothing prod-keyed, nothing to RAISE on an empty database.

-- =============================================================================
-- The predicate, as ONE helper
-- =============================================================================
-- Two copies of an authorization test is how the two come to differ, so this is
-- extracted from ci_delivery_visible() (20260911130000) verbatim rather than
-- restated, and that function now delegates to it. Its behaviour is therefore
-- UNCHANGED — this is a rename-with-an-alias, not a widening.
--
-- Deliberately `roles @> array['admin']` and NOT the three-role predicate
-- uir_stats_caller_is_admin() uses. The two agree on every profile today
-- (mergeAdminRoles() injects 'admin' for every admin tier), and matching the
-- sibling gate in this same feature matters more here than matching the other
-- page's: a CI reader comparing the delivery gate with the guard-day gate must
-- not find two different definitions of "admin".
--
-- DEFINER + pinned search_path, mirroring its source: it reads public.profiles,
-- and the caller may not be able to.
--
-- 🚨 NULL-SAFE for service_role, deliberately — under the service role auth.uid()
-- is NULL (the cron, every createAdminClient() reader), and a gate without this
-- arm refuses the admin client too. `auth.role() <> 'anon'` keeps that arm
-- STRUCTURAL rather than merely grant-dependent: auth.uid() is also NULL for
-- anon, so without the conjunct the arm's safety would rest entirely on anon
-- holding no EXECUTE anywhere in the call chain.
create or replace function public.ci_caller_is_admin()
returns boolean
language sql stable security definer set search_path = public
as $fn$
  select (auth.uid() is null and coalesce(auth.role(), '') <> 'anon')
      or exists (
           select 1 from public.profiles p
           where p.id = auth.uid()
             and p.status = 'active'
             and p.roles @> array['admin']::text[]
         )
$fn$;
revoke execute on function public.ci_caller_is_admin() from public, anon;
grant execute on function public.ci_caller_is_admin() to authenticated, service_role;

-- ci_delivery_visible() keeps its name and its callers (ci_delivery_status and
-- ci_stats_base both reference it by name) and now delegates. Same STABLE,
-- DEFINER, pinned-search_path shape; same answer for every caller.
create or replace function public.ci_delivery_visible()
returns boolean
language sql stable security definer set search_path = public
as $fn$
  select public.ci_caller_is_admin()
$fn$;
revoke execute on function public.ci_delivery_visible() from public, anon;
grant execute on function public.ci_delivery_visible() to authenticated, service_role;

-- =============================================================================
-- ci_stats — two anchored in-place edits
-- =============================================================================
do $rebuild$
declare
  v_src     text;
  v_changed boolean := false;
  -- 🚨 EVERY append below goes through format(), including the ones with nothing
  -- to interpolate. `problems || '<literal>'` does NOT append an element: with an
  -- untyped literal Postgres resolves `||` to array || array, tries to read the
  -- sentence as an array literal, and dies with `malformed array literal: "…"` on
  -- the FIRST problem — so the operator never sees the message, and the
  -- accumulator never accumulates. format() returns a typed text, which resolves
  -- to array || element. Caught by scripts/sql-arms/20260918190000-ci-stats-guard-days.mjs,
  -- whose "both anchors drift" arm asserts TWO problems in one refusal.
  problems  text[] := '{}';

  -- Edit 1: the gd CTE's place filters, gated. Dollar-quoted with REAL newlines --
  -- adjacent E'' literals do not concatenate, and the anchor must match the live
  -- body byte for byte.
  c_gd_anchor constant text := $a1$    where gs.type = 'start'
      and gs.submitted_at between v_from and v_to
      and (v_client is null or dd.client_id = v_client)
      and (v_area   is null or dd.area = v_area)
      and (v_city   is null or dd.city = v_city)
      and (v_region is null or mm.region = v_region)
      and (v_pc     is null or mm.pc = v_pc)
      and (v_det    is null or gs.detachment_id = v_det)
      and (v_sa     is null or ss.sa_id = v_sa)
$a1$;
  c_gd_edit constant text := $e1$    where gs.type = 'start'
      and gs.submitted_at between v_from and v_to
      -- A NON-ADMIN's guard-days ignore every place filter: they get the same
      -- org-wide count whatever the page is filtered to, so the figure cannot be
      -- used to break agency manpower down by a client or area they have nothing
      -- to do with (20260918190000). The count itself is unchanged and still
      -- reaches them (D17b), and the tile stays hidden for them (D11a).
      -- One scalar subquery, evaluated once as an InitPlan, not seven.
      and (not (select public.ci_caller_is_admin())
           or ((v_client is null or dd.client_id = v_client)
           and (v_area   is null or dd.area = v_area)
           and (v_city   is null or dd.city = v_city)
           and (v_region is null or mm.region = v_region)
           and (v_pc     is null or mm.pc = v_pc)
           and (v_det    is null or gs.detachment_id = v_det)
           and (v_sa     is null or ss.sa_id = v_sa)))
$e1$;

  -- Edit 2: markers loses go_lives. `holidays` absorbs the closing paren go_lives
  -- used to carry, so the jsonb_build_object still balances.
  c_mk_anchor constant text := $a2$ from hol),
      'go_lives', (select coalesce(jsonb_agg(jsonb_build_object('date', d.start_date, 'site', d.name, 'detachment_id', d.id) order by d.start_date), '[]'::jsonb)
          from public.detachments d where d.start_date between v_from_d and v_to_d and d.id in (select detachment_id from inp))) end
$a2$;
  c_mk_edit constant text := $e2$ from hol)) end
$e2$;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'ci_stats' and p.pronargs = 1;
  if v_src is null then
    raise exception 'ci_stats does not exist — this migration edits it, it does not create it';
  end if;

  -- ---- edit 1 -------------------------------------------------------------
  if position('not (select public.ci_caller_is_admin())' in v_src) > 0 then
    raise notice 'ci_stats: guard_days is already gated — skipping edit 1';
  elsif position(c_gd_anchor in v_src) = 0 then
    problems := problems || format('ci_stats: the gd place-filter anchor is not in the live body — it has been edited since this migration was written; regenerate the edit rather than forcing it');
  else
    v_src := replace(v_src, c_gd_anchor, c_gd_edit);
    v_changed := true;
  end if;

  -- ---- edit 2 -------------------------------------------------------------
  if position($g$'go_lives'$g$ in v_src) = 0 then
    raise notice 'ci_stats: markers.go_lives is already gone — skipping edit 2';
  elsif position(c_mk_anchor in v_src) = 0 then
    problems := problems || format('ci_stats: the markers.go_lives anchor is not in the live body — regenerate the edit rather than forcing it');
  else
    v_src := replace(v_src, c_mk_anchor, c_mk_edit);
    v_changed := true;
  end if;

  if array_length(problems, 1) > 0 then
    raise exception E'ci_stats rebuild refused (% problem(s)):\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  end if;

  -- Both edits present in the text about to be installed, whether this run made
  -- them or a previous one did.
  if position('not (select public.ci_caller_is_admin())' in v_src) = 0 then
    raise exception 'ci_stats: the guard_days gate is still absent after the rebuild';
  end if;
  if position($g$'go_lives'$g$ in v_src) > 0 then
    raise exception 'ci_stats: markers.go_lives is still present after the rebuild';
  end if;

  if not v_changed then
    raise notice 'ci_stats: already fully applied, nothing rewritten';
  else
    -- Every SET restated: CREATE OR REPLACE ... SET REPLACES the whole proconfig
    -- array rather than merging into it, so an omitted pin evaporates in silence.
    execute $head$create or replace function public.ci_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker
  set search_path = public
  set plan_cache_mode = 'force_custom_plan'$head$ || ' as ' || quote_literal(v_src);
  end if;
end;
$rebuild$;

-- The default ACL no longer grants EXECUTE to PUBLIC on a new function, but CREATE
-- OR REPLACE of an EXISTING one keeps its ACL — restated so a from-zero replay lands
-- where production is.
revoke execute on function public.ci_stats(jsonb) from public, anon;
grant execute on function public.ci_stats(jsonb) to authenticated, service_role;

-- =============================================================================
-- Postconditions. Shape only: every arm reads what this file just wrote, or calls
-- the function over an empty window, so a from-zero replay asserts exactly what
-- production does. Nothing prod-keyed, no row counts.
--
-- replay-ok: shape assertions over a self-made call — no target rows
-- =============================================================================
do $verify$
declare
  problems text[] := '{}';
  v_src    text;
  v_row    jsonb;
  v_cfg    text[];
begin
  select prosrc, proconfig into v_src, v_cfg from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'ci_stats' and p.pronargs = 1;

  if position('not (select public.ci_caller_is_admin())' in v_src) = 0 then
    problems := problems || format('ci_stats does not gate guard_days on ci_caller_is_admin()');
  end if;
  if position($g$'go_lives'$g$ in v_src) > 0 then
    problems := problems || format('ci_stats still emits markers.go_lives');
  end if;
  -- The pins are the silent-failure class this project has been bitten by.
  if not (v_cfg @> array['search_path=public'] and v_cfg @> array['plan_cache_mode=force_custom_plan']) then
    problems := problems || format('ci_stats lost a proconfig pin: %s', v_cfg::text);
  end if;

  -- The helper exists, is DEFINER, and pins its search_path.
  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'ci_caller_is_admin'
      and p.prosecdef and p.proconfig @> array['search_path=public']
  ) then
    problems := problems || format('ci_caller_is_admin is missing, is not SECURITY DEFINER, or does not pin search_path');
  end if;
  -- ...and neither it nor the delegating gate may be reachable by anon.
  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('ci_caller_is_admin', 'ci_delivery_visible')
      and (has_function_privilege('anon', p.oid, 'EXECUTE')
           or has_function_privilege('public', p.oid, 'EXECUTE'))
  ) then
    problems := problems || format('anon or PUBLIC holds EXECUTE on ci_caller_is_admin / ci_delivery_visible');
  end if;

  -- The delivery gate now delegates rather than carrying its own copy.
  if position('ci_caller_is_admin' in (
        select prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'ci_delivery_visible')) = 0 then
    problems := problems || format('ci_delivery_visible no longer delegates to ci_caller_is_admin — the two predicates can now drift');
  end if;

  -- An empty window proves the edited SQL PARSES and both keys still build: plpgsql
  -- only plans a statement when it runs it, so a bad edit raises on the call, never
  -- on the install.
  v_row := public.ci_stats(jsonb_build_object(
    'from', '1900-01-01', 'to', '1900-01-02', 'by', 'day', 'basis', 'incident',
    'keys', jsonb_build_array('guard_days', 'markers')));
  if v_row->'guard_days'->'days' is null then
    problems := problems || format('ci_stats no longer returns guard_days.days');
  end if;
  if v_row->'markers'->'holidays' is null then
    problems := problems || format('ci_stats no longer returns markers.holidays');
  end if;
  if v_row->'markers' ? 'go_lives' then
    problems := problems || format('ci_stats still returns markers.go_lives at runtime');
  end if;

  if array_length(problems, 1) > 0 then
    raise exception E'ci_stats guard_days/markers postcondition failed (% problem(s)):\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  end if;
end;
$verify$;
