-- supabase/migrations/20260928110300_ai_grammar_rates_and_coaching.sql
--
-- AI grammar review, PR 2b per-guard correction rates + coaching (spec
-- §17.4.4, O11, O13). BOTH functions bypass RLS (service role) — the
-- p_store_ids / p_detachment_ids filter is the ONLY scoping defence, and the
-- TS action layer (Task B16) is responsible for refusing a non-admin caller
-- who passes both arrays null. Nothing here is reachable by anon/authenticated.

-- Codex recheck finding 6: returns ONE jsonb row — an array of per-guard
-- objects — rather than `returns table(...)` (SETOF, one row per guard).
-- PostgREST caps every REST/RPC response at 1,000 rows server-side
-- (supabase/config.toml `max-rows = 1000`) REGARDLESS of role, so a range
-- spanning 1,001+ guards under the old shape would silently drop the
-- excess. A single jsonb array is exactly ONE result row no matter how many
-- guards it packs in, which makes that truncation structurally impossible —
-- the same pattern Task B15's batch-candidate bundling already uses.
create or replace function public.ai_grammar_uir_guard_rates(
  p_from timestamptz, p_to timestamptz, p_store_ids uuid[], p_detachment_ids uuid[])
returns jsonb
language sql
stable
set search_path = public
as $fn$
  with scoped as (
    select u.id, u.guard_id
      from public.guard_uirs u
     where u.deleted_at is null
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
revoke execute on function public.ai_grammar_uir_guard_rates(timestamptz, timestamptz, uuid[], uuid[]) from public, anon, authenticated;
grant execute on function public.ai_grammar_uir_guard_rates(timestamptz, timestamptz, uuid[], uuid[]) to service_role;

-- Coaching: category counts, a monthly proposed-rate trend, and up to 200
-- latest (original, suggested) pairs — one jsonb payload (the shared brief's
-- interface names ONE function; three separate result shapes would need
-- three RPCs for no benefit, since the TS action reads all three together).
create or replace function public.ai_grammar_guard_coaching(
  p_guard_id uuid, p_from timestamptz, p_to timestamptz, p_store_ids uuid[], p_detachment_ids uuid[])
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
revoke execute on function public.ai_grammar_guard_coaching(uuid, timestamptz, timestamptz, uuid[], uuid[]) from public, anon, authenticated;
grant execute on function public.ai_grammar_guard_coaching(uuid, timestamptz, timestamptz, uuid[], uuid[]) to service_role;
