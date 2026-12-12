-- 20260911130000_ci_delivery_status_admin_gate.sql
--
-- (Stamped 20260911120000 originally; bumped to ...130000 because main landed
-- 20260911120000_uir_stats_decided_deleted_streaks.sql on the same stamp while
-- this branch was open. The pre-push hook and a local run see only THIS tree,
-- so the collision only surfaces on the CI merge ref — check-migration-versions
-- caught it there.)
--
-- Closes two findings from the independent Codex review of PR #1074
-- (2026-09-11, gpt-6-astra): finding 1c (authorization) and the D4 half of
-- finding 1. No data is touched; this is three function definitions.
--
-- ---------------------------------------------------------------------------
-- FINDING 1c — ci_delivery_status HAD NO AUTHORIZATION AT ALL
-- ---------------------------------------------------------------------------
-- It is SECURITY DEFINER, granted EXECUTE to `authenticated`, and its 305-char
-- body reads email_delivery_events and returns the delivery outcome for ANY
-- provider_message_id handed to it. No role test, no is_active_user(), no
-- check that the caller may see the incident that message belongs to. Measured
-- on the live catalog 2026-09-11: prosecdef = true, authenticated may execute,
-- and the body matches neither is_active_user nor profiles nor auth.uid nor
-- roles. So any signed-in account could POST /rest/v1/rpc/ci_delivery_status
-- and use it as a delivery oracle, while D3 makes delivery data admin-only
-- everywhere it is displayed.
--
-- 🚨 THIS IS NOT THE QUESTION THE SEPTEMBER GRANT AUDIT ANSWERED. That audit
-- filed ci_delivery_status as a VERIFIED NON-FINDING, and it was right: it
-- asked "may this grant be revoked?", and the answer is no — the function is a
-- nested helper reached through ci_stats / ci_stats_now / ci_stats_rows, which
-- are SECURITY INVOKER, so the CALLER needs EXECUTE and revoking it breaks
-- production CI statistics (the rule 20260908000000 exists to document). This
-- migration asks the other question — "does the function authorize its caller?"
-- — and fixes that instead. The grant is deliberately left in place.
--
-- The remedy is the house pattern for a LEAF helper, stated in
-- 20260908000000's own header: a DEFINER body with an in-body gate. It fits
-- here for the same reason it fitted get_consecutive_streaks — this function
-- has no RLS of its own to lose; it reads one table and returns one enum.
--
-- ---------------------------------------------------------------------------
-- WHY A SENTINEL AND NOT JUST A NULL — THE D4 TRAP
-- ---------------------------------------------------------------------------
-- ci_stats_base's one call site reads
--     coalesce(public.ci_delivery_status(...), 'no_record')
-- so a gate that returns NULL to a non-admin would silently re-label EVERY
-- emailed incident as 'no_record'. D4 in the AMENDMENTS file is explicit that
-- 'no_record' means "genuinely no email_delivery_events row" — it is a data
-- quality signal, surfaced as data_quality.no_delivery_record. Conflating
-- "you may not see this" with "there is nothing to see" would put a lie in the
-- payload and in that counter. The reviewer flagged exactly this.
--
-- So ci_stats_base decides FIRST and emits a distinct 'redacted' value. The
-- delivery buckets in ci_stats (`count(*) filter (where delivery_status =
-- 'failed')`, ... 'no_record') match none of them, so a non-admin's delivery
-- object and no_delivery_record counter both come back ZERO rather than wrong.
-- ci_stats itself (36 KB) is therefore NOT rebuilt by this migration.
--
-- ---------------------------------------------------------------------------
-- WHAT IS CARRIED FORWARD VERBATIM, AND HOW THAT IS PROVEN
-- ---------------------------------------------------------------------------
-- ci_stats_base is restated in full because CREATE OR REPLACE has no partial
-- form. Its body was extracted from 20260905131000 and hashed BEFORE editing:
-- md5(prosrc) on production = md5 of the repo text = e707c0e5d15b35a964ee69e84f09460c
-- (len 5180), so the file and the live function were identical and this rebuild
-- starts from what is actually running. Exactly one expression changed, and the
-- generator asserted the new length equals the old plus the length delta of
-- that one substitution — a second, independent edit could not pass that check.
--
-- `set search_path = public` is carried forward on every function. ci_stats_base
-- carries NO plan-cache pin because it never had one (production proconfig is
-- {search_path=public}); ci_stats keeps its force_custom_plan pin and is not
-- touched. See CLAUDE.md on CREATE OR REPLACE replacing the whole proconfig
-- array — npm run lint:plan-cache replays this.
--
-- Replays from zero cleanly: three CREATE OR REPLACE statements and grants, no
-- row assumptions, no prod-keyed data, nothing to RAISE on an empty database.

-- =============================================================================
-- 1. The gate, as its own helper
-- =============================================================================
-- One predicate, used by BOTH the leaf gate and ci_stats_base's sentinel
-- decision. Two copies of an authorization test is how the two come to differ.
--
-- DEFINER + pinned search_path, mirroring ci_viewer_detachment_ids() in
-- 20260905140000 (the sibling helper in this same feature): it reads
-- public.profiles, and the caller may not be able to.
--
-- 🚨 NULL-SAFE FOR service_role, deliberately. Under the service role
-- auth.uid() is NULL — that is the cron (app/api/cron/ci-ops-digest) and every
-- createAdminClient() reader. A gate written `roles @> array['admin']` without
-- this arm refuses the admin client too, which is the failure mode
-- 20260907120000 records for dmc_regenerate and its three siblings.
--
-- ...and `auth.role() <> 'anon'` makes that arm STRUCTURAL rather than merely
-- grant-dependent (Fable review gate, 2026-09-11). auth.uid() is also NULL for
-- `anon`, so as written the arm's safety rested entirely on anon holding no
-- EXECUTE anywhere in the call chain. That is true today — every function in
-- this family carries `revoke ... from public, anon` and the postcondition below
-- asserts it — but it is exactly the property this project loses by accident:
-- the old default ACL granted anon EXECUTE on every NEW function, which is why
-- those revokes are restated in the first place. If anon ever regained EXECUTE
-- on ci_stats or ci_stats_rows, the NULL arm would have turned the browser key
-- into an admin-equivalent delivery oracle. One conjunct removes that coupling;
-- service_role and direct postgres sessions are unaffected (neither reports
-- 'anon'), and verify:relation-grants polices RELATION grants, not function
-- EXECUTE, so nothing else would have caught it.
create or replace function public.ci_delivery_visible()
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
revoke execute on function public.ci_delivery_visible() from public, anon;
grant execute on function public.ci_delivery_visible() to authenticated, service_role;

-- =============================================================================
-- 2. The leaf helper, now gated
-- =============================================================================
-- Body is the original 305-char text (md5 40351e9459030f0e9d5ad03cbadcdc92,
-- verified against production 2026-09-11) with the gate added as a conjunct, so
-- an unauthorized caller gets NULL rather than the delivery outcome. The
-- `p_message_id is not null` guard is kept exactly as it was.
--
-- Returning NULL rather than raising is deliberate: ci_stats_base calls this for
-- every emailed row and a RAISE would take the whole statistics page down for
-- every SA and supervisor. The sentinel in part 3 is what keeps NULL from being
-- read as D4's 'no_record'. Direct callers get NULL, which is the correct answer
-- to "tell me about a message you may not ask about".
create or replace function public.ci_delivery_status(p_message_id text)
returns text
language sql stable security definer set search_path = public
as $fn$
  select e.event_type
  from public.email_delivery_events e
  where p_message_id is not null and e.provider_message_id = p_message_id
    and (select public.ci_delivery_visible())
  order by array_position(array['failed','bounced','complained','delivery_delayed','delivered','sent'], e.event_type) nulls last,
           e.occurred_at desc
  limit 1
$fn$;
-- CREATE OR REPLACE preserves the existing ACL; these are restated because a
-- new function on this project is born with an anon EXECUTE grant from the old
-- default ACL, and this house has been bitten by that before.
revoke execute on function public.ci_delivery_status(text) from public, anon;
grant execute on function public.ci_delivery_status(text) to authenticated, service_role;

-- =============================================================================
-- 3. ci_stats_base — one expression changed, everything else verbatim
-- =============================================================================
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
      nullif(p->>'video','')::boolean  as v_video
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
    and (case a.v_basis when 'filed' then b.created_at when 'resolved' then b.resolved_at
                        when 'emailed' then b.reviewed_at else b.incident_date end) between a.v_from and a.v_to;
$fn$;
revoke execute on function public.ci_stats_base(jsonb) from public, anon;
grant execute on function public.ci_stats_base(jsonb) to authenticated, service_role;

-- =============================================================================
-- 4. Postconditions — assert the catalog this file just wrote
-- =============================================================================
-- Asserts only what these three statements created, so it holds identically on
-- production and on a from-zero replay. No row counts, nothing prod-keyed.
do $verify$
declare
  problems text[] := '{}';
  v_base_src text;
begin
  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'ci_delivery_visible'
      and p.prosecdef and p.proconfig @> array['search_path=public']
  ) then
    problems := problems || 'ci_delivery_visible is missing, not SECURITY DEFINER, or has no pinned search_path';
  end if;

  -- The hardening conjunct must survive a rewrite of the gate.
  if (select prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'ci_delivery_visible') not like '%auth.role()%' then
    problems := problems || 'ci_delivery_visible no longer excludes anon from its auth.uid() IS NULL arm — that arm is for service_role, and anon also has a null auth.uid(), so its safety would rest only on anon holding no EXECUTE in the call chain';
  end if;

  -- The point of the file: the leaf must consult the gate.
  if (select prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'ci_delivery_status') not like '%ci_delivery_visible%' then
    problems := problems || 'ci_delivery_status no longer consults ci_delivery_visible — the gate is gone and any authenticated caller is a delivery oracle again';
  end if;

  -- ...and the D4 sentinel must be the thing that decides, BEFORE the coalesce.
  select prosrc into v_base_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'ci_stats_base';
  if v_base_src not like '%''redacted''%' then
    problems := problems || 'ci_stats_base lost the redacted sentinel — a non-admin''s delivery rows would coalesce into no_record and corrupt data_quality.no_delivery_record (D4)';
  end if;
  if v_base_src not like '%ci_delivery_visible%' then
    problems := problems || 'ci_stats_base no longer decides visibility itself';
  end if;

  -- anon must reach none of the three.
  if has_function_privilege('anon', 'public.ci_delivery_visible()', 'EXECUTE')
     or has_function_privilege('anon', 'public.ci_delivery_status(text)', 'EXECUTE')
     or has_function_privilege('anon', 'public.ci_stats_base(jsonb)', 'EXECUTE') then
    problems := problems || 'anon holds EXECUTE on one of the three functions';
  end if;

  -- ...and authenticated must still reach all three, or CI statistics goes dark
  -- for every SA and supervisor. This is the positive direction, which a
  -- revoke-everything reading of this file would break.
  if not (has_function_privilege('authenticated', 'public.ci_delivery_visible()', 'EXECUTE')
      and has_function_privilege('authenticated', 'public.ci_delivery_status(text)', 'EXECUTE')
      and has_function_privilege('authenticated', 'public.ci_stats_base(jsonb)', 'EXECUTE')) then
    problems := problems || 'authenticated LOST EXECUTE on one of the three — ci_stats is SECURITY INVOKER, so the nested helpers must stay granted to the calling role (see 20260908000000)';
  end if;

  if array_length(problems, 1) > 0 then
    raise exception E'% postcondition(s) failed:\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  end if;
  raise notice 'ci_delivery_status is gated on ci_delivery_visible (admin, or service_role via the auth.uid() IS NULL arm); ci_stats_base emits the redacted sentinel so D4''s no_record keeps its meaning; anon reaches none of the three and authenticated reaches all three';
end
$verify$;

-- =============================================================================
-- 5. ci_stats_now — a SQL-computed past_target per case (review finding 9)
-- =============================================================================
-- The digest decided "is this case past target" in TypeScript, from a value SQL
-- had already ROUNDED:
--
--     cases  ->  'age_days', round(o.age_d)          -- whole days
--     tiles  ->  count(*) from opn where age_d > v_resolve_days   -- exact
--     ops-digest.ts -> now.cases.filter(c => c.age_days > target)
--
-- So a case aged 14.25 days counted in tiles.past_target and was OMITTED from
-- both digests (round(14.25) = 14, and 14 > 14 is false). If it was the only
-- outstanding item, buildOpsDigest returned null and the cron reported
-- "nothing outstanding" — a silent miss, on the one surface whose entire job is
-- not to miss things. Reported by the Codex review of PR #1074 (2026-09-11,
-- finding 9); it applies to buildOpsDigest AND buildOwnerDigests, which both
-- read now.cases.
--
-- Fixed at the source rather than in the reader: each case now carries the same
-- predicate the tile uses, against the same v_resolve_days, so the digest and
-- the tile agree BY CONSTRUCTION instead of by two roundings happening to match.
-- `age_days` keeps its rounding, because it is a DISPLAY value and every reader
-- of it renders it — nothing about the presentation changes.
--
-- Body carried forward verbatim apart from that one addition: md5(prosrc) on
-- production = md5 of the repo text = e2452a4f66aee4994710a6dff35a9f0d (len
-- 4579), and the generator asserted the new length equals the old plus the
-- length delta of the single substitution. proconfig is {search_path=public} on
-- production, with no plan-cache pin, and that is carried forward unchanged.
create or replace function public.ci_stats_now(p jsonb)
returns jsonb
language plpgsql stable security invoker set search_path = public
as $fn$
declare
  v_resolve_days numeric := coalesce(nullif(p->'targets'->>'resolve_days','')::numeric, 14);
  v_email_days   numeric := coalesce(nullif(p->'targets'->>'email_days','')::numeric, 2);
  v_p jsonb := (p - 'from' - 'to' - 'by' - 'basis' - 'stage' - 'cmp')
               || jsonb_build_object('from', '2000-01-01', 'to', '2100-12-31', 'basis', 'filed', 'stage', jsonb_build_array('open', 'resolved'));
  v_result jsonb;
begin
  with live as materialized (
    select b.*, extract(epoch from now() - b.created_at) / 86400.0 as age_d,
           case when b.cctv_given then 'given' when b.cctv_form then 'form' when b.cctv_requested then 'requested' else 'none' end as cctv_state
    from public.ci_stats_base(v_p) b
  ),
  opn as (select * from live where stage = 'open'),
  names_u as (select pr.id, pr.full_name from public.profiles pr where pr.id in (select assigned_to from opn where assigned_to is not null)),
  names_sa as (select e.id, e.full_name from public.employees e where e.id in (select sa_id from opn))
  select jsonb_build_object(
    'generated_at', now(),
    'targets', jsonb_build_object('resolve_days', v_resolve_days, 'email_days', v_email_days),
    'tiles', jsonb_build_object(
      'open',            (select count(*) from opn),
      'past_target',     (select count(*) from opn where age_d > v_resolve_days),
      'past_30d',        (select count(*) from opn where age_d > 30),
      'oldest_days',     (select coalesce(round(max(age_d)), 0) from opn),
      'oldest_ref',      (select incident_ref from opn order by created_at limit 1),
      'oldest_id',       (select id from opn order by created_at limit 1),
      'median_age_days', (select round(coalesce(percentile_cont(0.5) within group (order by age_d), 0)::numeric, 1) from opn),
      'awaiting_email',  (select count(*) from live where stage = 'resolved'),
      'awaiting_past_target', (select count(*) from live where stage = 'resolved' and extract(epoch from now() - resolved_at) / 86400.0 > v_email_days),
      'cctv_outstanding', (select count(*) from opn where cctv_requested and not cctv_given),
      'cctv_no_form',     (select count(*) from opn where cctv_requested and not cctv_form)),
    'owners', (select coalesce(jsonb_agg(jsonb_build_object('user_id', uid, 'name', nm, 'open', n, 'oldest_days', od, 'past_target', pt) order by n desc, nm), '[]'::jsonb)
        from (select o.assigned_to uid, nu.full_name nm, count(*) n, round(max(age_d)) od, count(*) filter (where age_d > v_resolve_days) pt
              from opn o left join names_u nu on nu.id = o.assigned_to group by 1, 2) t),
    'age_buckets', (select jsonb_build_object('lt7', count(*) filter (where age_d < 7), 'd7_14', count(*) filter (where age_d >= 7 and age_d < 14),
        'd14_30', count(*) filter (where age_d >= 14 and age_d < 30), 'gt30', count(*) filter (where age_d >= 30)) from opn),
    'cases', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', o.id, 'ref', o.incident_ref, 'age_days', round(o.age_d), 'past_target', (o.age_d > v_resolve_days), 'criticality', o.criticality, 'risk', o.risk, 'type', o.incident_type,
        'site', o.site_name, 'detachment_id', o.detachment_id, 'owner_id', o.assigned_to, 'owner_name', nu.full_name, 'sa_name', ns.full_name,
        'cctv_state', o.cctv_state, 'created_at', o.created_at,
        'blockers', (select coalesce(jsonb_agg(x), '[]'::jsonb) from unnest(array[
            case when o.photo_count = 0 then 'no_photos' end,
            case when o.time_spent_mins is null then 'no_time_spent' end,
            case when o.time_spent_mins between 0 and 1 then 'time_spent_suspicious' end,
            case when o.cctv_requested and not o.cctv_form then 'cctv_form_missing' end,
            case when o.cctv_requested and not o.cctv_given then 'cctv_not_given' end,
            case when o.cctv_given and not o.cctv_form then 'cctv_given_no_form' end,
            case when o.detachment_id is null then 'no_site' end]) x where x is not null)
      ) order by o.created_at), '[]'::jsonb)
      from (select * from opn order by created_at limit 200) o
      left join names_u nu on nu.id = o.assigned_to
      left join names_sa ns on ns.id = o.sa_id),
    'awaiting', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'ref', incident_ref, 'site', site_name, 'detachment_id', detachment_id, 'type', incident_type, 'risk', risk, 'criticality', criticality,
        'resolved_at', resolved_at, 'days', round(extract(epoch from now() - resolved_at) / 86400.0, 1)) order by resolved_at), '[]'::jsonb) from live where stage = 'resolved')
  ) into v_result;
  return v_result;
end;
$fn$;
revoke execute on function public.ci_stats_now(jsonb) from public, anon;
grant execute on function public.ci_stats_now(jsonb) to authenticated, service_role;

do $verify_now$
begin
  if (select prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'ci_stats_now') not like '%''past_target'', (o.age_d > v_resolve_days)%' then
    raise exception 'ci_stats_now no longer emits a per-case past_target computed from the EXACT age — the digest would fall back to comparing a rounded age and silently miss cases the tile counts (review finding 9)';
  end if;
  if not has_function_privilege('authenticated', 'public.ci_stats_now(jsonb)', 'EXECUTE')
     or has_function_privilege('anon', 'public.ci_stats_now(jsonb)', 'EXECUTE') then
    raise exception 'ci_stats_now grants are wrong: authenticated must hold EXECUTE and anon must not';
  end if;
  raise notice 'ci_stats_now emits past_target per case from the exact age, matching tiles.past_target';
end
$verify_now$;
