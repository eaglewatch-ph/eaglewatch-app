-- 20260914153000_ci_stats_base_open_as_of.sql
--
-- Give the CI flow card's "Open at end" bars rows to open.
--
-- THE GAP. resolution.flow draws three series and, since 20260911170000, each is its own
-- cohort on its own date: `new` is filed-basis, `resolved` is resolved-basis, and
-- `open_at_end` is a STOCK at each bucket boundary — computed by a lateral over the
-- date-window-free `stock` set as
--
--   created_at < bucket_end  and  (resolved_at is null or resolved_at >= bucket_end)
--
-- Only `new` was drillable. The other two bars were numbers with nothing behind them,
-- and for `open_at_end` that was not an oversight: **no combination of the existing
-- params can express it.** `stage` is the stage a case is in NOW, so "open" excludes a
-- case that was open at the end of August and has been resolved since — exactly the
-- cases the bar counts. The predicate has to move into the base relation.
--
-- WHAT CHANGES. `ci_stats_base` gains one optional key, `open_as_of` (a PHT date,
-- meaning "still open at 00:00 PHT on that date" = open at the end of the previous day,
-- which is precisely the `pb.bucket + interval` boundary the lateral uses). Null on
-- every existing call, so every existing caller's result and plan are untouched.
--
-- Putting it in the BASE rather than in ci_stats_rows is the point: ci_stats,
-- ci_stats_rows and the CSV export all read ci_stats_base(p), so the drill panel's KPI
-- strip, its row list and its export describe one set. Splitting the predicate across
-- them is how a panel comes to disagree with its own header.
--
-- NOTHING ELSE CHANGES. The body below is 20260911130000's, verbatim (md5(prosrc)
-- e32f1ac3a2fbe6059c3d1eac273edb69 on production at the time of writing), plus the two
-- additions above. ci_stats, ci_stats_now and ci_stats_rows are untouched.
--
-- THE PINS ARE RESTATED ON PURPOSE. `CREATE OR REPLACE FUNCTION ... SET search_path`
-- REPLACES the whole proconfig array rather than merging into it. ci_stats_base carries
-- search_path and no plan-cache pin today; both are restated exactly.

create or replace function public.ci_stats_base(p jsonb)
returns table (
  id uuid, incident_ref text, status text, stage text, review_status text,
  risk text, incident_type text, criticality int, agency_rating int, guard_rating int,
  incident_date timestamptz, created_at timestamptz, resolved_at timestamptz, reviewed_at timestamptz, last_emailed_at timestamptz,
  cctv_requested_at timestamptz, cctv_form_uploaded_at timestamptz, cctv_given_at timestamptz,
  basis_ts timestamptz,
  cctv_requested boolean, cctv_form boolean, cctv_given boolean,
  photo_count int, video_count int, has_gps boolean, time_spent_mins int,
  sa_id uuid, submitted_by uuid, assigned_to uuid, resolved_by uuid,
  client_id uuid, client_name text, area text, city text, detachment_id uuid, site_name text,
  mcdo_region text, mcdo_pc text, delivery_status text, resent boolean
)
language sql stable security invoker set search_path = public
as $fn$
  with args as (
    select
      ((p->>'from') || 'T00:00:00+08:00')::timestamptz     as v_from,
      ((p->>'to')   || 'T23:59:59.999+08:00')::timestamptz as v_to,
      coalesce(nullif(p->>'basis',''), 'incident')         as v_basis,
      coalesce((select array_agg(x) from jsonb_array_elements_text(p->'stage') x), array['open','resolved','emailed']) as v_stages,
      (select array_agg(x) from jsonb_array_elements_text(p->'risk') x)  as v_risk,
      coalesce(nullif(p->>'crit_min','')::int, 1)  as v_crit_min,
      coalesce(nullif(p->>'crit_max','')::int, 10) as v_crit_max,
      (select array_agg(x) from jsonb_array_elements_text(p->'type') x)  as v_types,
      nullif(p->>'client','')::uuid   as v_client,
      nullif(p->>'area','')           as v_area,
      nullif(p->>'city','')           as v_city,
      nullif(p->>'region','')         as v_region,
      nullif(p->>'pc','')             as v_pc,
      nullif(p->>'det','')::uuid      as v_det,
      nullif(p->>'sa','')::uuid       as v_sa,
      nullif(p->>'owner','')::uuid    as v_owner,
      nullif(p->>'resolver','')::uuid as v_resolver,
      nullif(p->>'cctv','')           as v_cctv,
      nullif(p->>'photos','')::boolean as v_photos,
      nullif(p->>'video','')::boolean  as v_video,
      -- The boundary of an AS-OF stock read: "still open at 00:00 PHT on this date",
      -- i.e. open at the END of the day before it. Null on every ordinary call, so the
      -- plan and the result of every existing caller are unchanged.
      nullif(p->>'open_as_of','')::date as v_open_as_of
  ),
  base as (
    select c.id, c.incident_ref, c.status, c.review_status, c.risk_category, c.incident_type,
           c.criticality_rating, c.agency_rating, c.guard_rating,
           c.incident_date, c.created_at, c.resolved_at, c.reviewed_at, c.last_emailed_at,
           c.cctv_requested_at, c.cctv_form_uploaded_at, c.cctv_given_at,
           c.cctv_requested, (c.cctv_form_url is not null) as cctv_form, c.cctv_given_to_police,
           coalesce(array_length(c.photo_urls, 1), 0) as photo_n,
           coalesce(array_length(c.video_urls, 1), 0) as video_n,
           (c.latitude is not null) as has_gps, c.time_spent_mins,
           c.sa_id, c.submitted_by, c.assigned_to, c.resolved_by, c.detachment_id,
           case c.status when 'unresolved' then 'open' when 'resolved' then 'resolved' else 'emailed' end as stage,
           d.client_id, cl.name as client_name, d.area, d.city, d.name as site_name,
           m.region as mcdo_region, m.pc as mcdo_pc,
           case when c.status <> 'email_sent' then null
                when not (select public.ci_delivery_visible()) then 'redacted'
                else coalesce(public.ci_delivery_status(c.last_email_recipients->>'messageId'), 'no_record') end as delivery_status,
           (c.last_emailed_at is not null and c.reviewed_at is not null
              and c.last_emailed_at > c.reviewed_at + interval '1 minute') as resent
    from public.sa_critical_incidents c
    left join public.detachments d on d.id = c.detachment_id
    left join public.clients cl on cl.id = d.client_id
    left join public.mcdo_stores m on m.detachment_id = c.detachment_id
    where c.deleted_at is null
  )
  select b.id, b.incident_ref, b.status, b.stage, b.review_status,
         b.risk_category, b.incident_type, b.criticality_rating::int, b.agency_rating::int, b.guard_rating::int,
         b.incident_date, b.created_at, b.resolved_at, b.reviewed_at, b.last_emailed_at,
         b.cctv_requested_at, b.cctv_form_uploaded_at, b.cctv_given_at,
         case a.v_basis when 'filed' then b.created_at when 'resolved' then b.resolved_at
                        when 'emailed' then b.reviewed_at else b.incident_date end as basis_ts,
         b.cctv_requested, b.cctv_form, b.cctv_given_to_police,
         b.photo_n, b.video_n, b.has_gps, b.time_spent_mins,
         b.sa_id, b.submitted_by, b.assigned_to, b.resolved_by,
         b.client_id, b.client_name, b.area, b.city, b.detachment_id, b.site_name,
         b.mcdo_region, b.mcdo_pc, b.delivery_status, b.resent
  from base b cross join args a
  where b.stage = any(a.v_stages)
    and (a.v_risk  is null or b.risk_category = any(a.v_risk))
    and ((a.v_crit_min <= 1 and a.v_crit_max >= 10) or b.criticality_rating between a.v_crit_min and a.v_crit_max)
    and (a.v_types is null or b.incident_type = any(a.v_types))
    and (a.v_client   is null or b.client_id = a.v_client)
    and (a.v_area     is null or b.area = a.v_area)
    and (a.v_city     is null or b.city = a.v_city)
    and (a.v_region   is null or b.mcdo_region = a.v_region)
    and (a.v_pc       is null or b.mcdo_pc = a.v_pc)
    and (a.v_det      is null or b.detachment_id = a.v_det)
    and (a.v_sa       is null or b.sa_id = a.v_sa)
    and (a.v_owner    is null or coalesce(b.assigned_to, b.resolved_by) = a.v_owner)
    and (a.v_resolver is null or b.resolved_by = a.v_resolver)
    and (a.v_cctv is null
         or (a.v_cctv = 'requested'   and b.cctv_requested)
         or (a.v_cctv = 'form'        and b.cctv_form)
         or (a.v_cctv = 'given'       and b.cctv_given_to_police)
         or (a.v_cctv = 'outstanding' and b.cctv_requested and not b.cctv_given_to_police))
    and (a.v_photos is null or (b.photo_n > 0) = a.v_photos)
    and (a.v_video  is null or (b.video_n > 0) = a.v_video)
    -- AS OF: filed before the boundary and not yet resolved at it. This is the SAME
    -- predicate ci_stats' resolution.flow.open_at_end lateral applies to `stock`
    -- (20260911170000), lifted here so that ci_stats_rows, the CSV export and the drill
    -- panel's own KPI strip can all describe the pile the bar counted. Without it
    -- "open at end of period" was a number with no rows behind it: no combination of
    -- from/to/basis/stage expresses it, because `stage` is the stage a case is in NOW
    -- and a case open then may well be resolved today.
    and (a.v_open_as_of is null or (
          b.created_at < (a.v_open_as_of::text || 'T00:00:00+08:00')::timestamptz
          and (b.resolved_at is null or b.resolved_at >= (a.v_open_as_of::text || 'T00:00:00+08:00')::timestamptz)))
    and (case a.v_basis when 'filed' then b.created_at when 'resolved' then b.resolved_at
                        when 'emailed' then b.reviewed_at else b.incident_date end) between a.v_from and a.v_to;
$fn$;

-- The default ACL no longer grants EXECUTE to PUBLIC on a new function, but CREATE OR
-- REPLACE of an EXISTING one keeps its ACL — restated so a from-zero replay lands in the
-- same place production is.
revoke execute on function public.ci_stats_base(jsonb) from public, anon;
grant execute on function public.ci_stats_base(jsonb) to authenticated, service_role;

-- =============================================================================
-- Postconditions — assert only what this file wrote, so it holds identically on
-- production and on a from-zero replay. No row counts, nothing prod-keyed.
-- =============================================================================
do $verify$
declare
  problems text[] := '{}';
  v_src text;
  v_cfg text[];
begin
  select prosrc, proconfig into v_src, v_cfg
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname = 'ci_stats_base';

  if v_src is null then
    problems := problems || 'ci_stats_base is missing';
  else
    if v_src not like '%v_open_as_of%' then
      problems := problems || 'ci_stats_base has no open_as_of arm — the flow card''s "Open at end" drill would silently return the whole window';
    end if;
    -- The as-of predicate must keep BOTH halves. Dropping the resolved_at half turns
    -- "open at the boundary" into "filed before it", which is a different, larger set
    -- that still looks plausible on screen.
    if v_src not like '%resolved_at is null or b.resolved_at >=%' then
      problems := problems || 'ci_stats_base''s open_as_of arm lost its resolved_at half';
    end if;
    -- The basis window must still be applied; the new arm is in addition to it.
    if v_src not like '%between a.v_from and a.v_to%' then
      problems := problems || 'ci_stats_base no longer applies its basis date window';
    end if;
  end if;

  if not (v_cfg @> array['search_path=public']) then
    problems := problems || 'ci_stats_base lost its pinned search_path — CREATE OR REPLACE ... SET replaces proconfig, it does not merge';
  end if;

  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace, aclexplode(p.proacl) g
    where n.nspname = 'public' and p.proname = 'ci_stats_base'
      and pg_get_userbyid(g.grantee) = 'anon'
  ) then
    problems := problems || 'anon holds EXECUTE on ci_stats_base';
  end if;

  if array_length(problems, 1) is not null then
    raise exception 'ci_stats_base open_as_of postconditions failed: %', array_to_string(problems, ' | ');
  end if;
end
$verify$;
