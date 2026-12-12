-- UIR Statistics: fix the uir_stats_base query shape.
--
-- Problem (measured on production, 7 Sep 2026, as service_role):
--   one uir_stats_base call over a 30-day window took 442 ms and touched 28,755
--   buffers to return 3,817 rows from a 9,004-row table; the whole uir_stats call
--   took 2,222 ms / 111,413 buffers against a 1,500 ms budget (spec section 6).
--
-- Root cause: the function extracted its ~25 filter values in a one-row `args`
-- CTE that was CROSS JOINed to guard_uirs. That single construct broke the plan
-- in two different ways depending on whether the function was inlined:
--
--   * Not inlined (the live case -- a SET clause makes a SQL function
--     un-inlinable): every filter value stayed an opaque reference into the jsonb
--     parameter. The planner could not fold `case v_basis ... else incident_date
--     end` down to a bare column, so no index on incident_date was usable and it
--     fell back to a parallel seq scan; and every selectivity estimate collapsed
--     to rows=1, which made it pick nested-loop index scans for detachments,
--     clients and mcdo_stores -- each re-executed once per output row (3,817
--     loops each, 24,745 of the 28,755 buffers, 93% of the I/O).
--
--   * Inlined (removing the SET clause, which was tried and measured): the `args`
--     CTE gets flattened, so each v_* expression is re-evaluated per row per
--     predicate reference -- rebuilding the jsonb ~25 times per row. That made
--     uir_stats take 14,886 ms, 6.7x WORSE. Inlining is not the fix.
--
-- Fix, three changes, none of which alters the result set:
--   1. LANGUAGE plpgsql, with the filter values extracted ONCE into local
--      variables. plpgsql is never inlined, so the per-row re-evaluation above
--      cannot happen, and the values reach the query as plan parameters -- which
--      a custom plan folds to real constants, restoring the estimates.
--   2. The date predicate is written as three explicit arms over plain columns
--      instead of a CASE, so `incident_date between ... ` is index-eligible
--      (guard_uirs_incident_date_live_idx / guard_uirs_not_deleted_idx) and the
--      two dead arms fold away once v_basis is known.
--   3. The site dimension (detachment + client + mcdo store + Security Assistant)
--      is built once as a MATERIALIZED CTE and hash-joined, instead of three
--      correlated left joins. A CTE scan has no index, so this forces a hash join
--      and removes the per-row nested loops regardless of what the planner
--      estimates -- it does not rely on the estimate being right.
--
-- The dimension rewrite is safe because guard_uirs.detachment_id is NOT NULL with
-- a foreign key to detachments (0 orphans on prod), mcdo_stores.detachment_id is
-- unique (max 1 store per detachment) and sa_of_det is grouped by detachment_id,
-- so no row can fan out and no row can lose a match.
--
-- Result set, column order and types are unchanged. uir_stats (2 calls) and
-- uir_stats_rows (1 call) are the only callers and are untouched.
--
-- The definition also pins plan_cache_mode = 'force_custom_plan'. Added
-- 2026-09-08, after the fact: the rewrite above cured the CUSTOM plan and left
-- the generic one intact, and from the SIXTH execution on a pooled PostgREST
-- connection Postgres plans this function generically. Measured on prod, same
-- parameters, custom vs generic: 73 ms -> 1,349 ms on the 30-day window (18x),
-- and 105 ms -> 3,669 ms on the all-history backlog call (35x).
--
-- 🚨 It is written HERE, in the definition, and not only in
-- 20260907230000_uir_stats_force_custom_plan.sql where it first landed as an
-- `alter function`. `CREATE OR REPLACE FUNCTION ... SET search_path` REPLACES
-- the whole proconfig array rather than merging into it, so an alter-only pin
-- evaporates the next time any migration restates this body — silently, with no
-- error. Proven on prod inside a rolled-back transaction. 20260907230000 still
-- runs after this and re-asserts both pins against the deployed function; the
-- two halves answer different questions, and this one is what a from-zero
-- replay gets. Enforced from here on by `npm run lint:plan-cache`.

create or replace function public.uir_stats_base(p jsonb)
returns table (
  id uuid, guard_id uuid, store_id uuid, detachment_id uuid,
  review_status text, risk_category text, incident_type text,
  incident_date timestamptz, created_at timestamptz, decided_at timestamptz,
  basis_ts timestamptz, agency_notified boolean, guard_controllable boolean,
  has_photo boolean, has_gps boolean, rejection_reason text, decider_id uuid,
  client_id uuid, client_name text, area text, city text, site_name text,
  mcdo_region text, mcdo_pc text, sa_id uuid
)
language plpgsql
stable
security invoker
set search_path to 'public'
set plan_cache_mode = 'force_custom_plan'
as $function$
declare
  -- Every filter value is read out of the jsonb exactly once, here. Doing this
  -- in a CROSS JOINed CTE instead is what caused the regression.
  v_from      timestamptz := ((p->>'from') || 'T00:00:00+08:00')::timestamptz;
  v_to        timestamptz := ((p->>'to')   || 'T23:59:59.999+08:00')::timestamptz;
  v_basis     text := coalesce(nullif(p->>'basis',''), 'incident');
  v_statuses  text[] := coalesce(
                          (select array_agg(x) from jsonb_array_elements_text(p->'status') x),
                          array['pending','for_revision','approved','rejected']);
  v_risk      text[] := (select array_agg(x) from jsonb_array_elements_text(p->'risk') x);
  v_types     text[] := (select array_agg(x) from jsonb_array_elements_text(p->'type') x);
  v_store_ids uuid[] := (select array_agg(x::uuid) from jsonb_array_elements_text(p->'store_ids') x);
  v_det_ids   uuid[] := (select array_agg(x::uuid) from jsonb_array_elements_text(p->'detachment_ids') x);
  v_scoped    boolean := ((p ? 'store_ids') or (p ? 'detachment_ids'));
  v_client    uuid := nullif(p->>'client','')::uuid;
  v_area      text := nullif(p->>'area','');
  v_city      text := nullif(p->>'city','');
  v_region    text := nullif(p->>'region','');
  v_pc        text := nullif(p->>'pc','');
  v_det       uuid := nullif(p->>'det','')::uuid;
  v_store     uuid := nullif(p->>'store','')::uuid;
  v_sa        uuid := nullif(p->>'sa','')::uuid;
  v_guard     uuid := nullif(p->>'guard','')::uuid;
  v_reviewer  uuid := nullif(p->>'reviewer','')::uuid;
  v_agency    boolean := nullif(p->>'agency','')::boolean;
  v_ctrl      boolean := nullif(p->>'ctrl','')::boolean;
  v_photos    boolean := nullif(p->>'photos','')::boolean;
  v_gps       boolean := nullif(p->>'gps','')::boolean;
  v_hour      int := nullif(p->>'hour','')::int;
  v_dow       int := nullif(p->>'dow','')::int;
begin
  return query
  with site as materialized (
    select
      d.id          as detachment_id,
      d.client_id   as client_id,
      c.name        as client_name,
      d.area        as area,
      d.city        as city,
      d.name        as site_name,
      m.region      as mcdo_region,
      m.pc          as mcdo_pc,
      s.sa_id       as sa_id
    from public.detachments d
    left join public.clients     c on c.id = d.client_id
    left join public.mcdo_stores m on m.detachment_id = d.id
    left join (
      select ds.detachment_id, (array_agg(ds.employee_id order by e.full_name))[1] as sa_id
      from public.detachment_supervisors ds
      join public.employees e on e.id = ds.employee_id
      where ds.position = 'Security Assistant'
      group by ds.detachment_id
    ) s on s.detachment_id = d.id
  )
  select
    u.id, u.guard_id, u.store_id, u.detachment_id,
    u.review_status, u.risk_category, u.incident_type,
    u.incident_date, u.created_at,
    coalesce(u.approved_at, u.rejected_at, u.reviewed_at) as decided_at,
    case v_basis
      when 'submitted' then u.created_at
      when 'decided'   then coalesce(u.approved_at, u.rejected_at, u.reviewed_at)
      else u.incident_date end as basis_ts,
    u.agency_notified, u.guard_controllable,
    (coalesce(array_length(u.photo_urls, 1), 0) > 0 or u.photo_url is not null) as has_photo,
    (u.latitude is not null) as has_gps,
    u.rejection_reason,
    coalesce(u.approved_by, u.rejected_by, u.reviewer_id) as decider_id,
    x.client_id, x.client_name, x.area, x.city, x.site_name,
    x.mcdo_region, x.mcdo_pc, x.sa_id
  from public.guard_uirs u
  left join site x on x.detachment_id = u.detachment_id
  where u.deleted_at is null
    and (not v_scoped
         or u.store_id = any(coalesce(v_store_ids, '{}'::uuid[]))
         or u.detachment_id = any(coalesce(v_det_ids, '{}'::uuid[])))
    and u.review_status = any(v_statuses)
    and (v_risk  is null or coalesce(u.risk_category, 'none') = any(v_risk))
    and (v_types is null or u.incident_type = any(v_types))
    and (v_client   is null or x.client_id = v_client)
    and (v_area     is null or x.area = v_area)
    and (v_city     is null or x.city = v_city)
    and (v_region   is null or x.mcdo_region = v_region)
    and (v_pc       is null or x.mcdo_pc = v_pc)
    and (v_det      is null or u.detachment_id = v_det)
    and (v_store    is null or u.store_id = v_store)
    and (v_sa       is null or x.sa_id = v_sa)
    and (v_guard    is null or u.guard_id = v_guard)
    and (v_reviewer is null or coalesce(u.approved_by, u.rejected_by, u.reviewer_id) = v_reviewer)
    and (v_agency   is null or u.agency_notified = v_agency)
    and (v_ctrl     is null or u.guard_controllable = v_ctrl)
    and (v_photos   is null or
         (coalesce(array_length(u.photo_urls, 1), 0) > 0 or u.photo_url is not null) = v_photos)
    and (v_gps      is null or (u.latitude is not null) = v_gps)
    and (v_hour     is null or extract(hour   from (u.incident_date at time zone 'Asia/Manila'))::int = v_hour)
    and (v_dow      is null or extract(isodow from (u.incident_date at time zone 'Asia/Manila'))::int = v_dow)
    -- Three arms over plain columns instead of a CASE, so the range stays
    -- index-eligible. v_basis is never null (coalesced above), so the third arm
    -- is exactly the CASE's ELSE branch.
    and ((v_basis = 'submitted' and u.created_at between v_from and v_to)
      or (v_basis = 'decided'
          and coalesce(u.approved_at, u.rejected_at, u.reviewed_at) between v_from and v_to)
      or (v_basis not in ('submitted','decided')
          and u.incident_date between v_from and v_to));
end
$function$;

-- replay-ok: catalog and smoke assertions only — the RAISE compares pg_get_function_result
--             against a literal, and the all-zero UUIDs are sentinels chosen to match
--             nothing. No assertion here depends on a row existing, so this block is a
--             no-op on an empty database rather than a prod-keyed repair.
--
-- Self-verification. This runs on every from-zero replay and on the prod apply.
--
-- It exists because this migration converts uir_stats_base from LANGUAGE sql to
-- LANGUAGE plpgsql, and a plpgsql body is NOT name-resolved at CREATE time: a
-- mistyped column would be accepted here and only raise when a page called it.
-- The smoke calls below force resolution of every branch. They assert nothing
-- about the data, so they pass on an empty database.
do $$
declare
  v_expected text := 'TABLE(id uuid, guard_id uuid, store_id uuid, detachment_id uuid, '
    || 'review_status text, risk_category text, incident_type text, '
    || 'incident_date timestamp with time zone, created_at timestamp with time zone, '
    || 'decided_at timestamp with time zone, basis_ts timestamp with time zone, '
    || 'agency_notified boolean, guard_controllable boolean, has_photo boolean, '
    || 'has_gps boolean, rejection_reason text, decider_id uuid, client_id uuid, '
    || 'client_name text, area text, city text, site_name text, mcdo_region text, '
    || 'mcdo_pc text, sa_id uuid)';
  v_actual text := pg_get_function_result('public.uir_stats_base(jsonb)'::regprocedure);
  v_n bigint;
begin
  -- 1. The result signature is a contract. uir_stats reads these columns twice and
  --    uir_stats_rows reads them once; dropping or reordering one breaks both.
  if v_actual is distinct from v_expected then
    raise exception 'uir_stats_base result signature changed.%  expected: %  actual: %',
      chr(10), v_expected, v_actual;
  end if;

  -- 2. Every basis arm, so all three date predicates are resolved and typed.
  select count(*) into v_n from public.uir_stats_base(
    '{"from":"2026-01-01","to":"2026-01-02","basis":"incident"}'::jsonb);
  select count(*) into v_n from public.uir_stats_base(
    '{"from":"2026-01-01","to":"2026-01-02","basis":"submitted"}'::jsonb);
  select count(*) into v_n from public.uir_stats_base(
    '{"from":"2026-01-01","to":"2026-01-02","basis":"decided"}'::jsonb);
  -- an absent/blank basis must fall through to the incident arm
  select count(*) into v_n from public.uir_stats_base(
    '{"from":"2026-01-01","to":"2026-01-02"}'::jsonb);

  -- 3. Every filter family, so each reference into the site dimension is resolved.
  select count(*) into v_n from public.uir_stats_base(('{"from":"2026-01-01","to":"2026-01-02"}'::jsonb)
    || jsonb_build_object(
         'client',   '00000000-0000-0000-0000-000000000000',
         'area',     'x', 'city', 'x', 'region', 'x', 'pc', 'x',
         'det',      '00000000-0000-0000-0000-000000000000',
         'store',    '00000000-0000-0000-0000-000000000000',
         'sa',       '00000000-0000-0000-0000-000000000000',
         'guard',    '00000000-0000-0000-0000-000000000000',
         'reviewer', '00000000-0000-0000-0000-000000000000'));
  select count(*) into v_n from public.uir_stats_base(('{"from":"2026-01-01","to":"2026-01-02"}'::jsonb)
    || jsonb_build_object(
         'agency', 'true', 'ctrl', 'false', 'photos', 'true', 'gps', 'false',
         'hour', '10', 'dow', '3',
         'status', jsonb_build_array('pending','approved'),
         'risk',   jsonb_build_array('none'),
         'type',   jsonb_build_array('Other Information')));
  -- 4. Both scope shapes, including the empty-array side of a partial scope.
  select count(*) into v_n from public.uir_stats_base(('{"from":"2026-01-01","to":"2026-01-02"}'::jsonb)
    || jsonb_build_object(
         'detachment_ids', jsonb_build_array('00000000-0000-0000-0000-000000000000'),
         'store_ids',      jsonb_build_array()));

  -- 5. The two callers must still plan and run against the new signature.
  select count(*) into v_n from public.uir_stats_rows(
    '{"from":"2026-01-01","to":"2026-01-02","basis":"incident"}'::jsonb, null, 10);
  perform public.uir_stats('{"from":"2026-01-01","to":"2026-01-02","basis":"incident"}'::jsonb);
end $$;
