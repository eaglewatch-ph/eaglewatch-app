-- supabase/migrations/20261104100000_ai_grammar_3d_ci_rates_queue_filter.sql
--
-- AI grammar review, PR 3d-2: CI per-SA correction rates + coaching (C1, C2),
-- UIR pending-suggestion candidates and a queue id filter (U3).
-- Proven on a PRIVATE local stack only (scripts/test_ai_grammar_3d.sql).
-- Production application needs the owner's explicit go for THIS migration
-- (apply_migration, never `supabase db push`).
--
-- The three new ai_grammar_* functions bypass RLS (service role only): the
-- p_store_ids / p_detachment_ids arrays are the ONLY scoping defence and the
-- TypeScript action layer decides who may pass them. Nothing here is reachable
-- by anon/authenticated. Each returns ONE jsonb value so PostgREST's 1,000-row
-- cap (supabase/config.toml max-rows) can never truncate it.
--
-- The two CI functions (ai_grammar_ci_sa_rates, ai_grammar_sa_coaching) take a
-- REQUIRED p_report_ids uuid[]: the exact set of CI ids the CALLER can SELECT
-- (the TS layer reads sa_critical_incidents with the caller's own cookie client,
-- so the CI RLS policy decides). The store/detachment scope the action layer
-- computes (resolveRatesScope = own UNION head-client stores/detachments) is
-- broader than the CI SELECT policy (no head-client arm; private peer incidents
-- stay private), and these functions return counts and narrative text, so scope
-- alone would show a head SA reports they cannot open. p_report_ids is ANDed with
-- the scope arrays (it can narrow, never widen); null reads as empty, so a caller
-- that omits it gets nothing (fail closed). The old 4-arg / 5-arg signatures are
-- dropped (DO block: the MCP apply path refuses a top-level DROP) so no caller can
-- ever resolve to a version without the filter.
--
-- The two UIR twins (ai_grammar_uir_guard_rates, ai_grammar_guard_coaching, first created in
-- 20260928110300) get the SAME required p_report_ids for the same reason: resolveRatesScope's
-- head-client stores/detachments are wider than "guard_uirs: read scoped" (no head-client arm; a
-- head SA's wider UIR reach comes only through a supervisor role), so an SA-only head SA would
-- otherwise read counts and narrative text of UIRs they cannot open. Same mechanics: new
-- signature, old 4-arg / 5-arg ones dropped here (they ARE in production, so the drop and the
-- re-create share this migration's transaction), null = none. UNLIKE the CI pair (new in this PR),
-- p_report_ids on these two is DEFAULT NULL, exactly like p_only_ids on uir_queue_section: the
-- schema lands before the code, and the production app still calls them with the old named args;
-- with the default that call resolves and fails closed (an EMPTY result) instead of erroring until
-- the deploy lands. Omitting the ids therefore returns nothing, never everything.
--
-- uir_queue_section gains ONE trailing parameter (p_only_ids). The drop and the
-- create sit in the same migration transaction, so no caller ever sees zero or
-- two overloads; an old caller that omits p_only_ids resolves to the new
-- signature through its DEFAULT NULL. p_only_ids is applied in ADDITION to the
-- scope predicate (AND), so it can narrow a result but never widen it.

-- Drop the pre-filter signatures (they exist only where an earlier draft of this
-- file ran; a no-op everywhere else). Inside a DO block with lock_timeout set
-- INSIDE it (a top-level SET LOCAL is a no-op when a file is applied statement by
-- statement; see 20261029100100_sa_ci_accessibility_linked_read.sql).
DO $drop_old_ci$ BEGIN
  SET LOCAL lock_timeout = '3s';
  DROP FUNCTION IF EXISTS public.ai_grammar_ci_sa_rates(timestamptz, timestamptz, uuid[], uuid[]);
  DROP FUNCTION IF EXISTS public.ai_grammar_sa_coaching(uuid, timestamptz, timestamptz, uuid[], uuid[]);
  -- The UIR pair (20260928110300): the pre-filter signatures exist in production.
  DROP FUNCTION IF EXISTS public.ai_grammar_uir_guard_rates(timestamptz, timestamptz, uuid[], uuid[]);
  DROP FUNCTION IF EXISTS public.ai_grammar_guard_coaching(uuid, timestamptz, timestamptz, uuid[], uuid[]);
END $drop_old_ci$;

-- ---------------------------------------------------------------------------
-- C1: per-SA CI rates (twin of ai_grammar_uir_guard_rates, grouped by sa_id).
-- null/null scope = all detachments (the TS layer refuses that for non-admins).
-- p_report_ids = the CI ids the caller may read (ANDed; null = none).
-- ---------------------------------------------------------------------------
create or replace function public.ai_grammar_ci_sa_rates(
  p_from timestamptz, p_to timestamptz, p_store_ids uuid[], p_detachment_ids uuid[], p_report_ids uuid[])
returns jsonb
language sql
stable
set search_path = public
as $fn$
  with scoped as (
    select c.id, c.sa_id
      from public.sa_critical_incidents c
     where c.deleted_at is null
       and c.id = any (coalesce(p_report_ids, '{}'::uuid[]))
       and c.incident_date >= p_from and c.incident_date < p_to
       and (
         (p_store_ids is null and p_detachment_ids is null)
         or c.store_id = any (coalesce(p_store_ids, '{}'::uuid[]))
         or c.detachment_id = any (coalesce(p_detachment_ids, '{}'::uuid[]))
       )
  ),
  checked as (
    select distinct s.id as report_id
      from scoped s
      join public.ai_grammar_checks k on k.kind = 'ci' and k.report_id = s.id
  ),
  proposed as (
    select distinct s.id as report_id
      from scoped s
      join public.ai_grammar_checks k on k.kind = 'ci' and k.report_id = s.id
     where k.suggested_text <> k.original_text
  ),
  accepted as (
    select distinct s.id as report_id
      from scoped s
      join public.report_text_history h on h.kind = 'ci' and h.report_id = s.id
     where h.source in ('ai_approved', 'ai_edited')
  ),
  per_sa as (
    select s.sa_id,
           count(distinct ck.report_id) as checked,
           count(distinct pr.report_id) as proposed,
           count(distinct ac.report_id) as accepted
      from scoped s
      left join checked ck on ck.report_id = s.id
      left join proposed pr on pr.report_id = s.id
      left join accepted ac on ac.report_id = s.id
     group by s.sa_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'sa_id', sa_id, 'checked', checked, 'proposed', proposed, 'accepted', accepted
         )), '[]'::jsonb)
    from per_sa
$fn$;
revoke execute on function public.ai_grammar_ci_sa_rates(timestamptz, timestamptz, uuid[], uuid[], uuid[]) from public, anon, authenticated;
grant execute on function public.ai_grammar_ci_sa_rates(timestamptz, timestamptz, uuid[], uuid[], uuid[]) to service_role;

-- ---------------------------------------------------------------------------
-- C2: per-SA CI coaching (twin of ai_grammar_guard_coaching): category counts,
-- a monthly per-CI proposed trend (grouped by the CI's own PHT incident month,
-- one boolean per CI, never per check) and up to 200 latest pairs.
-- p_report_ids = the CI ids the caller may read (ANDed; null = none).
-- ---------------------------------------------------------------------------
create or replace function public.ai_grammar_sa_coaching(
  p_sa_id uuid, p_from timestamptz, p_to timestamptz, p_store_ids uuid[], p_detachment_ids uuid[], p_report_ids uuid[])
returns jsonb
language sql
stable
set search_path = public
as $fn$
  with scoped as (
    select c.id, c.incident_date,
           date_trunc('month', c.incident_date at time zone 'Asia/Manila') as incident_month_wall
      from public.sa_critical_incidents c
     where c.deleted_at is null and c.sa_id = p_sa_id
       and c.id = any (coalesce(p_report_ids, '{}'::uuid[]))
       and c.incident_date >= p_from and c.incident_date < p_to
       and (
         (p_store_ids is null and p_detachment_ids is null)
         or c.store_id = any (coalesce(p_store_ids, '{}'::uuid[]))
         or c.detachment_id = any (coalesce(p_detachment_ids, '{}'::uuid[]))
       )
  ),
  checks as (
    select k.* from public.ai_grammar_checks k
      join scoped s on s.id = k.report_id
     where k.kind = 'ci'
  ),
  cats as (
    select cat, count(*) as n from checks, unnest(categories) as cat group by cat
  ),
  ci_checks as (
    select s.id, s.incident_month_wall, bool_or(k.suggested_text <> k.original_text) as any_proposed
      from scoped s
      join public.ai_grammar_checks k on k.kind = 'ci' and k.report_id = s.id
     group by s.id, s.incident_month_wall
  ),
  monthly as (
    select to_char(incident_month_wall, 'YYYY-MM') as month,
           count(*) as checked,
           count(*) filter (where any_proposed) as proposed
      from ci_checks
     group by 1
  ),
  pairs as (
    select original_text, suggested_text, created_at
      from checks
     where suggested_text <> original_text
     order by created_at desc
     limit 200
  )
  select jsonb_build_object(
    'categories', coalesce((select jsonb_object_agg(cat, n) from cats), '{}'::jsonb),
    'monthlyTrend', coalesce((select jsonb_agg(jsonb_build_object('month', month, 'checked', checked, 'proposed', proposed) order by month) from monthly), '[]'::jsonb),
    'pairs', coalesce((select jsonb_agg(jsonb_build_object('original', original_text, 'suggested', suggested_text) order by created_at desc) from pairs), '[]'::jsonb)
  )
$fn$;
revoke execute on function public.ai_grammar_sa_coaching(uuid, timestamptz, timestamptz, uuid[], uuid[], uuid[]) from public, anon, authenticated;
grant execute on function public.ai_grammar_sa_coaching(uuid, timestamptz, timestamptz, uuid[], uuid[], uuid[]) to service_role;

-- ---------------------------------------------------------------------------
-- UIR per-guard rates + coaching, now with p_report_ids (the UIR ids the caller can
-- SELECT; ANDed with the scope arrays; null/omitted = none, via DEFAULT NULL). Bodies are
-- 20260928110300 verbatim apart from the added id predicate and parameter.
-- ---------------------------------------------------------------------------
create or replace function public.ai_grammar_uir_guard_rates(
  p_from timestamptz, p_to timestamptz, p_store_ids uuid[], p_detachment_ids uuid[], p_report_ids uuid[] default null)
returns jsonb
language sql
stable
set search_path = public
as $fn$
  with scoped as (
    select u.id, u.guard_id
      from public.guard_uirs u
     where u.deleted_at is null
       and u.id = any (coalesce(p_report_ids, '{}'::uuid[]))
       and u.incident_date >= p_from and u.incident_date < p_to
       and (
         (p_store_ids is null and p_detachment_ids is null)
         or u.store_id = any (coalesce(p_store_ids, '{}'::uuid[]))
         or u.detachment_id = any (coalesce(p_detachment_ids, '{}'::uuid[]))
       )
  ),
  checked as (
    select distinct s.id as report_id
      from scoped s
      join public.ai_grammar_checks c on c.kind = 'uir' and c.report_id = s.id
  ),
  proposed as (
    select distinct s.id as report_id
      from scoped s
      join public.ai_grammar_checks c on c.kind = 'uir' and c.report_id = s.id
     where c.suggested_text <> c.original_text
  ),
  accepted as (
    select distinct s.id as report_id
      from scoped s
      join public.report_text_history h on h.kind = 'uir' and h.report_id = s.id
     where h.source in ('ai_approved', 'ai_edited')
  ),
  per_guard as (
    select s.guard_id,
           count(distinct ck.report_id) as checked,
           count(distinct pr.report_id) as proposed,
           count(distinct ac.report_id) as accepted
      from scoped s
      left join checked ck on ck.report_id = s.id
      left join proposed pr on pr.report_id = s.id
      left join accepted ac on ac.report_id = s.id
     group by s.guard_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'guard_id', guard_id, 'checked', checked, 'proposed', proposed, 'accepted', accepted
         )), '[]'::jsonb)
    from per_guard
$fn$;
revoke execute on function public.ai_grammar_uir_guard_rates(timestamptz, timestamptz, uuid[], uuid[], uuid[]) from public, anon, authenticated;
grant execute on function public.ai_grammar_uir_guard_rates(timestamptz, timestamptz, uuid[], uuid[], uuid[]) to service_role;

create or replace function public.ai_grammar_guard_coaching(
  p_guard_id uuid, p_from timestamptz, p_to timestamptz, p_store_ids uuid[], p_detachment_ids uuid[], p_report_ids uuid[] default null)
returns jsonb
language sql
stable
set search_path = public
as $fn$
  -- Codex P2-13: the trend must be a per-UIR proposed RATE, not a per-CHECK
  -- count. A single UIR can carry many check rows (one per field, and BOTH
  -- review and filing stage), so counting rows over-weights heavily-checked
  -- reports and can print e.g. 16.7% (1 of 6 check rows proposed) where the
  -- spec's UIR-based rate is 100% (1 of 1 UIR had a proposal). Aggregate a
  -- per-UIR boolean FIRST (`any_proposed` = at least one of its checks, any
  -- stage, differs from the original), grouped by the UIR's OWN incident_date
  -- PHT month (the same cohort `scoped` already filters by) — never by
  -- check.created_at, which can land a check for an older incident in a
  -- LATER month than the incident itself. The wall-clock-first month
  -- computation mirrors ai_grammar_pht_month_bounds (Task B3, Codex P1-2):
  -- truncate in PHT wall-clock, then format that SAME naive value — never a
  -- timestamptz, which would re-introduce the session-TimeZone bug.
  with scoped as (
    select u.id, u.incident_date,
           date_trunc('month', u.incident_date at time zone 'Asia/Manila') as incident_month_wall
      from public.guard_uirs u
     where u.deleted_at is null and u.guard_id = p_guard_id
       and u.id = any (coalesce(p_report_ids, '{}'::uuid[]))
       and u.incident_date >= p_from and u.incident_date < p_to
       and (
         (p_store_ids is null and p_detachment_ids is null)
         or u.store_id = any (coalesce(p_store_ids, '{}'::uuid[]))
         or u.detachment_id = any (coalesce(p_detachment_ids, '{}'::uuid[]))
       )
  ),
  checks as (
    select c.* from public.ai_grammar_checks c
      join scoped s on s.id = c.report_id
     where c.kind = 'uir'
  ),
  cats as (
    select cat, count(*) as n from checks, unnest(categories) as cat group by cat
  ),
  -- One row per CHECKED UIR (any stage, any field), with a per-UIR boolean —
  -- never a per-check row — feeding the monthly trend below.
  uir_checks as (
    select s.id, s.incident_month_wall, bool_or(c.suggested_text <> c.original_text) as any_proposed
      from scoped s
      join public.ai_grammar_checks c on c.kind = 'uir' and c.report_id = s.id
     group by s.id, s.incident_month_wall
  ),
  monthly as (
    select to_char(incident_month_wall, 'YYYY-MM') as month,
           count(*) as checked,
           count(*) filter (where any_proposed) as proposed
      from uir_checks
     group by 1
  ),
  pairs as (
    select original_text, suggested_text, created_at
      from checks
     where suggested_text <> original_text
     order by created_at desc
     limit 200
  )
  select jsonb_build_object(
    'categories', coalesce((select jsonb_object_agg(cat, n) from cats), '{}'::jsonb),
    'monthlyTrend', coalesce((select jsonb_agg(jsonb_build_object('month', month, 'checked', checked, 'proposed', proposed) order by month) from monthly), '[]'::jsonb),
    'pairs', coalesce((select jsonb_agg(jsonb_build_object('original', original_text, 'suggested', suggested_text) order by created_at desc) from pairs), '[]'::jsonb)
  )
$fn$;
revoke execute on function public.ai_grammar_guard_coaching(uuid, timestamptz, timestamptz, uuid[], uuid[], uuid[]) from public, anon, authenticated;
grant execute on function public.ai_grammar_guard_coaching(uuid, timestamptz, timestamptz, uuid[], uuid[], uuid[]) to service_role;

-- ---------------------------------------------------------------------------
-- U3: pending UIRs that MAY carry an AI suggestion. A superset filter only:
-- the TypeScript side still classifies each one (accepted, rejected and
-- edited-away texts are not pending). A check counts whatever its stage:
-- a filing-time check keeps its filing_token after it binds to the report and
-- ai_grammar_field_state reads both stages, so a guard's "Keep mine" suggestion
-- is a real pending suggestion.
--
-- Scope contract (the TS layer never passes null/null):
--   p_all = true   -> every detachment (admin path); the arrays are ignored.
--   p_all = false  -> ONLY the arrays; a null array counts as empty, so
--                     (false, null, null) returns [].
-- A null p_all is treated as false (fail closed).
-- ---------------------------------------------------------------------------
create or replace function public.ai_grammar_uir_pending_candidates(
  p_all boolean, p_store_ids uuid[], p_detachment_ids uuid[])
returns jsonb
language sql
stable
set search_path = public
as $fn$
  select coalesce(jsonb_agg(u.id order by u.id), '[]'::jsonb)
    from public.guard_uirs u
   where u.review_status = 'pending'
     and u.deleted_at is null
     and (
       coalesce(p_all, false)
       or u.store_id = any (coalesce(p_store_ids, '{}'::uuid[]))
       or u.detachment_id = any (coalesce(p_detachment_ids, '{}'::uuid[]))
     )
     and exists (
       select 1 from public.ai_grammar_checks c
        where c.kind = 'uir' and c.report_id = u.id
          and c.suggested_text <> c.original_text
     )
$fn$;
revoke execute on function public.ai_grammar_uir_pending_candidates(boolean, uuid[], uuid[]) from public, anon, authenticated;
grant execute on function public.ai_grammar_uir_pending_candidates(boolean, uuid[], uuid[]) to service_role;

-- ---------------------------------------------------------------------------
-- U3: uir_queue_section with a trailing p_only_ids filter ($10). Body is
-- otherwise the one from 20260811090000 (stable paging, u.id last in ORDER BY),
-- with every SET pin carried over (search_path = public; STABLE; SECURITY
-- INVOKER, so RLS still applies to the caller).
-- ---------------------------------------------------------------------------
-- The DROP sits in a DO block: the Supabase MCP apply path refuses a TOP-LEVEL DROP
-- (same pattern as 20261029100100_sa_ci_accessibility_linked_read.sql), and prod must run
-- exactly this file. lock_timeout is set INSIDE the block (a top-level SET LOCAL is a
-- no-op when a file is applied statement by statement). If the block times out nothing
-- of it applied and the whole file fails before the CREATE, so two overloads never persist.
DO $drop_uir$ BEGIN
  SET LOCAL lock_timeout = '3s';
  DROP FUNCTION IF EXISTS public.uir_queue_section(uuid[], uuid[], text, uuid, text, timestamptz, timestamptz, text, boolean, integer, integer);
END $drop_uir$;

create or replace function public.uir_queue_section(
  p_store_ids       uuid[],
  p_detachment_ids  uuid[],
  p_status          text,
  p_store_id        uuid        DEFAULT NULL,
  p_guard           text        DEFAULT NULL,
  p_from            timestamptz DEFAULT NULL,
  p_to              timestamptz DEFAULT NULL,
  p_order_col       text        DEFAULT NULL,
  p_order_asc       boolean     DEFAULT false,
  p_page            integer     DEFAULT 1,
  p_page_size       integer     DEFAULT 10,
  p_only_ids        uuid[]      DEFAULT NULL
)
RETURNS TABLE (
  id              uuid,
  uir_ref         text,
  incident_date   timestamptz,
  created_at      timestamptz,
  incident_type   text,
  risk_category   text,
  review_status   text,
  store_id        uuid,
  store_name      text,
  detachment_id   uuid,
  detachment_name text,
  guard_id        uuid,
  guard_name      text,
  reviewed_at     timestamptz,
  reviewer_id     uuid,
  reviewer_notes  text,
  approved_at     timestamptz,
  approved_by     uuid,
  rejected_at     timestamptz,
  rejected_by     uuid,
  rejection_reason text,
  revised_at      timestamptz,
  total_count     bigint
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $fn$
DECLARE
  v_date_col  text;
  v_order_sql text;
  v_offset    integer;
BEGIN
  v_date_col := CASE p_status
    WHEN 'pending'      THEN 'u.created_at'
    WHEN 'for_revision' THEN 'u.reviewed_at'
    WHEN 'approved'     THEN 'u.approved_at'
    WHEN 'rejected'     THEN 'u.rejected_at'
    ELSE 'u.created_at'
  END;

  v_order_sql := CASE p_order_col
    WHEN 'guard_name'      THEN 'g.full_name'
    WHEN 'detachment_name' THEN 'd.name'
    WHEN 'risk_category'   THEN 'u.risk_category'
    WHEN 'incident_type'   THEN 'u.incident_type'
    WHEN 'created_at'      THEN 'u.created_at'
    WHEN 'incident_date'   THEN 'u.incident_date'
    WHEN 'reviewed_at'     THEN 'u.reviewed_at'
    WHEN 'approved_at'     THEN 'u.approved_at'
    WHEN 'rejected_at'     THEN 'u.rejected_at'
    ELSE v_date_col
  END;

  v_offset := GREATEST(p_page - 1, 0) * GREATEST(p_page_size, 1);

  RETURN QUERY EXECUTE format($q$
    SELECT u.id, u.uir_ref, u.incident_date, u.created_at,
           u.incident_type, u.risk_category, u.review_status,
           u.store_id, s.name, u.detachment_id, d.name,
           u.guard_id, g.full_name,
           u.reviewed_at, u.reviewer_id, u.reviewer_notes,
           u.approved_at, u.approved_by,
           u.rejected_at, u.rejected_by, u.rejection_reason, u.revised_at,
           count(*) OVER() AS total_count
    FROM public.guard_uirs u
    LEFT JOIN public.stores      s ON s.id = u.store_id
    LEFT JOIN public.detachments d ON d.id = u.detachment_id
    LEFT JOIN public.employees   g ON g.id = u.guard_id
    WHERE u.review_status = $1
      AND u.deleted_at IS NULL
      AND (u.store_id = ANY($2) OR u.detachment_id = ANY($3))
      AND ($4::uuid IS NULL OR u.store_id = $4)
      AND ($5::text IS NULL OR g.full_name ILIKE '%%' || $5 || '%%')
      AND ($6::timestamptz IS NULL OR %1$s >= $6)
      AND ($7::timestamptz IS NULL OR %1$s <= $7)
      AND ($10::uuid[] IS NULL OR u.id = ANY($10))
    ORDER BY %2$s %3$s NULLS LAST, u.id
    LIMIT $8 OFFSET $9
  $q$, v_date_col, v_order_sql, CASE WHEN p_order_asc THEN 'ASC' ELSE 'DESC' END)
  USING p_status, p_store_ids, p_detachment_ids, p_store_id, p_guard,
        p_from, p_to, GREATEST(p_page_size, 1), v_offset, p_only_ids;
END;
$fn$;
revoke all on function public.uir_queue_section(uuid[], uuid[], text, uuid, text, timestamptz, timestamptz, text, boolean, integer, integer, uuid[]) from public, anon;
grant execute on function public.uir_queue_section(uuid[], uuid[], text, uuid, text, timestamptz, timestamptz, text, boolean, integer, integer, uuid[]) to authenticated, service_role;
