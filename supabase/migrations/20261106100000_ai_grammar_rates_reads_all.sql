-- supabase/migrations/20261106100000_ai_grammar_rates_reads_all.sql
--
-- AI grammar review: let a viewer whose own SELECT policy reads EVERY row skip the readable-id
-- pre-read (#1650, follow-up of #1641 R2-F1). Plan: docs/superpowers/plans/2026-11-05-ai-grammar-rates-reads-all.md.
-- Proven on a PRIVATE local stack only (scripts/test_ai_grammar_3d.sql, part 6).
-- Production application needs the owner's explicit go for THIS migration
-- (apply_migration, never `supabase db push`).
--
-- Rule kept: behaviour = RLS. The four service-role rates/coaching functions return counts and narrative
-- text for the reports in p_report_ids (the ids the CALLER can SELECT, read by the TS layer with the
-- caller's own cookie client). For a viewer whose policy admits every row that read pages tens of thousands
-- of ids through PostgREST for nothing. This migration adds:
--   1. public.ai_grammar_viewer_reads_all(p_kind): does the CALLER's SELECT policy read every row of that
--      kind? SECURITY INVOKER, so auth.uid() and RLS on profiles are the caller's own; it only answers
--      about the caller themself. 'uir' = the read-all arm of "guard_uirs: read scoped"
--      (20261008150100), 'ci' = the read-all arm of "sa_critical_incidents: read own or higher"
--      (20261029100100). Any other kind, a NULL kind, or no uid in the claims = false.
--   2. ONE trailing parameter p_all_readable boolean DEFAULT false on the four functions. true skips ONLY the
--      p_report_ids filter (the scope arrays and every other filter still apply); false/NULL is byte-for-byte
--      the behaviour of 20261104100000 (null p_report_ids = empty, fail closed). The DEFAULT keeps the
--      deployed app's named-arg calls resolving (schema lands before code). The 5-/6-arg signatures of
--      20261104100000 are dropped here (a stale one would make every old-shape call ambiguous).
--
-- DRIFT: the helper is a copy of two policy arms. scripts/check-ai-grammar-read-all.mjs (replay job of
-- migration-replay.yml) pins both policies' complete definitions, the absence of any RESTRICTIVE
-- SELECT/ALL policy, and this helper's body, so a later policy rewrite (admin-tier batches B3-B5) cannot
-- silently leave the shortcut wider than RLS. Recovery: revert the consumer, or make the helper return false;
-- the new signatures stay and the pre-read path keeps working against them.

-- Drop the 20261104100000 signatures (one new trailing parameter changes the identity). Inside a DO block
-- with lock_timeout set INSIDE it (a top-level SET LOCAL is a no-op when a file is applied statement by
-- statement; the MCP apply path also refuses a top-level DROP). Same pattern as 20261104100000.
DO $drop_old_rates$ BEGIN
  SET LOCAL lock_timeout = '3s';
  DROP FUNCTION IF EXISTS public.ai_grammar_ci_sa_rates(timestamptz, timestamptz, uuid[], uuid[], uuid[]);
  DROP FUNCTION IF EXISTS public.ai_grammar_sa_coaching(uuid, timestamptz, timestamptz, uuid[], uuid[], uuid[]);
  DROP FUNCTION IF EXISTS public.ai_grammar_uir_guard_rates(timestamptz, timestamptz, uuid[], uuid[], uuid[]);
  DROP FUNCTION IF EXISTS public.ai_grammar_guard_coaching(uuid, timestamptz, timestamptz, uuid[], uuid[], uuid[]);
END $drop_old_rates$;

-- ---------------------------------------------------------------------------
-- Helper: does the CALLER's own SELECT policy read every row of this kind?
-- admin-tier-ok: ai_grammar_viewer_reads_all — the 'uir' arm is a deliberate VERBATIM copy of the legacy "guard_uirs: read scoped" read-all arm (roles && array['supervisor','admin']); equivalence with RLS beats style, and scripts/check-ai-grammar-read-all.mjs pins both policies and this body so the batches B3-B5 that rewrite the policy must rewrite this helper in the same PR
-- ---------------------------------------------------------------------------
create or replace function public.ai_grammar_viewer_reads_all(p_kind text)
returns boolean
language sql
stable
security invoker
set search_path = ''
as $fn$
  select coalesce(
    case p_kind
      when 'uir' then
        (select public.is_active_user())
        and (select roles from public.profiles where id = (select auth.uid())) && array['supervisor','admin']::text[]
      when 'ci' then
        (select public.is_active_user()) and (select public.is_admin_tier())
      else false
    end,
    false)
$fn$;
revoke execute on function public.ai_grammar_viewer_reads_all(text) from public, anon;
grant execute on function public.ai_grammar_viewer_reads_all(text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- C1: per-SA CI rates. Body is 20261104100000 verbatim apart from p_all_readable
-- (true = the p_report_ids predicate is skipped; the scope arrays still apply).
-- ---------------------------------------------------------------------------
create or replace function public.ai_grammar_ci_sa_rates(
  p_from timestamptz, p_to timestamptz, p_store_ids uuid[], p_detachment_ids uuid[], p_report_ids uuid[],
  p_all_readable boolean default false)
returns jsonb
language sql
stable
set search_path = public
as $fn$
  with scoped as (
    select c.id, c.sa_id
      from public.sa_critical_incidents c
     where c.deleted_at is null
       and (coalesce(p_all_readable, false) or c.id = any (coalesce(p_report_ids, '{}'::uuid[])))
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
revoke execute on function public.ai_grammar_ci_sa_rates(timestamptz, timestamptz, uuid[], uuid[], uuid[], boolean) from public, anon, authenticated;
grant execute on function public.ai_grammar_ci_sa_rates(timestamptz, timestamptz, uuid[], uuid[], uuid[], boolean) to service_role;

-- C2: per-SA CI coaching (same change).
create or replace function public.ai_grammar_sa_coaching(
  p_sa_id uuid, p_from timestamptz, p_to timestamptz, p_store_ids uuid[], p_detachment_ids uuid[], p_report_ids uuid[],
  p_all_readable boolean default false)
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
       and (coalesce(p_all_readable, false) or c.id = any (coalesce(p_report_ids, '{}'::uuid[])))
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
revoke execute on function public.ai_grammar_sa_coaching(uuid, timestamptz, timestamptz, uuid[], uuid[], uuid[], boolean) from public, anon, authenticated;
grant execute on function public.ai_grammar_sa_coaching(uuid, timestamptz, timestamptz, uuid[], uuid[], uuid[], boolean) to service_role;

-- UIR per-guard rates + coaching (same change; p_report_ids stays DEFAULT NULL on this pair).
create or replace function public.ai_grammar_uir_guard_rates(
  p_from timestamptz, p_to timestamptz, p_store_ids uuid[], p_detachment_ids uuid[], p_report_ids uuid[] default null,
  p_all_readable boolean default false)
returns jsonb
language sql
stable
set search_path = public
as $fn$
  with scoped as (
    select u.id, u.guard_id
      from public.guard_uirs u
     where u.deleted_at is null
       and (coalesce(p_all_readable, false) or u.id = any (coalesce(p_report_ids, '{}'::uuid[])))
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
revoke execute on function public.ai_grammar_uir_guard_rates(timestamptz, timestamptz, uuid[], uuid[], uuid[], boolean) from public, anon, authenticated;
grant execute on function public.ai_grammar_uir_guard_rates(timestamptz, timestamptz, uuid[], uuid[], uuid[], boolean) to service_role;

create or replace function public.ai_grammar_guard_coaching(
  p_guard_id uuid, p_from timestamptz, p_to timestamptz, p_store_ids uuid[], p_detachment_ids uuid[], p_report_ids uuid[] default null,
  p_all_readable boolean default false)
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
       and (coalesce(p_all_readable, false) or u.id = any (coalesce(p_report_ids, '{}'::uuid[])))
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
revoke execute on function public.ai_grammar_guard_coaching(uuid, timestamptz, timestamptz, uuid[], uuid[], uuid[], boolean) from public, anon, authenticated;
grant execute on function public.ai_grammar_guard_coaching(uuid, timestamptz, timestamptz, uuid[], uuid[], uuid[], boolean) to service_role;
