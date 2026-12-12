-- UIR Statistics: give uir_stats_base a "site has no Security Assistant" filter.
--
-- WHY. The Notable Changes strip has always been able to SAY "47 pending at 3 sites with
-- no Security Assistant on record" (data_quality.pending_without_sa / sites_without_sa,
-- 20260907210000) and never been able to SHOW it. Its drill sent `status=pending` and
-- nothing else, so clicking the line opened EVERY pending UIR in the window: the count in
-- the sentence and the count in the panel disagreed, and the restriction the sentence is
-- ABOUT was the half that was lost. No existing drill key can express it, because every
-- other filter narrows to a VALUE and this one narrows to an ABSENCE -- which is why this
-- finding needed an engine change and its sibling (the streak insight's window) did not.
--
-- WHAT CHANGES. One optional jsonb key, `nosa`, tri-state exactly like the existing
-- `agency` / `ctrl` / `photos` / `gps` flags:
--
--   absent  -> no restriction at all (every existing caller; behaviour identical)
--   true    -> only rows whose site has no Security Assistant
--   false   -> only rows whose site has one
--
-- "No SA" is `x.sa_id is null` on the site dimension this function already builds -- the
-- same expression data_quality counts -- so the filter and the figure cannot drift.
--
-- SCOPE. uir_stats and uir_stats_rows both call uir_stats_base and pass `p` straight
-- through (the `bl` and `dec_w` CTEs rebuild it with `p || jsonb_build_object(...)`,
-- which preserves the key), so this ONE function is the whole engine change. No other
-- function, view, table, policy or grant moves, and nothing about the existing result
-- changes for a caller that does not send the key.
--
-- 🚨 CREATE OR REPLACE REPLACES the whole proconfig array rather than merging into it, so
-- BOTH pins are restated below verbatim. Dropping plan_cache_mode here would cost ~15x in
-- production only, from the sixth execution on a pooled PostgREST connection, with no
-- error and no wrong answer (CLAUDE.md; 20260907230000).
--
-- The body below is 20260907180000's, byte for byte, plus the two lines named above.
-- md5(prosrc) before: 892fe95079acfe739212c1b26ae1570c (5,550 bytes, matching prod when
-- this was written). After: e7fcbcb5c4b67c81255836eccb4555d0 (5748 bytes).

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
  -- Tri-state "the site has no Security Assistant", like agency/ctrl/photos/gps.
  v_nosa      boolean := nullif(p->>'nosa','')::boolean;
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
    and (v_nosa     is null or (x.sa_id is null) = v_nosa)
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

-- replay-ok: catalog and smoke assertions only. The RAISEs compare pg_get_function_result
--            and proconfig against literals, and every count below is compared to ITSELF
--            under a different filter -- so the block holds at zero rows and is a no-op on
--            an empty database rather than a prod-keyed repair.
do $do$
declare
  v_cfg text[];
  v_all int;
  v_no_sa int;
  v_has_sa int;
begin
  -- 1. A plpgsql body is NOT name-resolved at CREATE time, so a mistyped column would be
  --    accepted here and only raise when a page called it. The smoke calls below force
  --    resolution of the new branch.
  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'uir_stats_base') then
    raise exception 'uir_stats_base is missing after this migration';
  end if;

  -- 2. Both proconfig pins survived the replace. This is the one that fails SILENTLY.
  select p.proconfig into v_cfg
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname = 'uir_stats_base';
  if not (v_cfg @> array['search_path=public'] and v_cfg @> array['plan_cache_mode=force_custom_plan']) then
    raise exception 'uir_stats_base lost a proconfig pin: %', v_cfg;
  end if;

  -- 3. The filter PARTITIONS the set: true + false = the unfiltered total. Holds at zero
  --    rows, so it replays from an empty database.
  select count(*) into v_all from public.uir_stats_base(
    jsonb_build_object('from', '2000-01-01', 'to', '2100-12-31', 'basis', 'submitted'));
  select count(*) into v_no_sa from public.uir_stats_base(
    jsonb_build_object('from', '2000-01-01', 'to', '2100-12-31', 'basis', 'submitted', 'nosa', true));
  select count(*) into v_has_sa from public.uir_stats_base(
    jsonb_build_object('from', '2000-01-01', 'to', '2100-12-31', 'basis', 'submitted', 'nosa', false));
  if v_no_sa + v_has_sa <> v_all then
    raise exception 'nosa does not partition uir_stats_base: % + % <> %', v_no_sa, v_has_sa, v_all;
  end if;

  -- 4. An ABSENT key means "no restriction", never false -- every existing caller relies
  --    on it, and nullif(p->>'nosa','')::boolean is exactly where that would go wrong.
  if v_all < v_no_sa then
    raise exception 'an absent nosa key narrowed the set: % < %', v_all, v_no_sa;
  end if;

  raise notice 'uir_stats_base nosa: % rows = % with no SA + % with one', v_all, v_no_sa, v_has_sa;
end
$do$;
