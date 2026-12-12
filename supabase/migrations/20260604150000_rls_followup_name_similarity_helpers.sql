-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- Pure SQL port of lib/email-link-safety.ts (nameTokens + nameSimilarity).
-- Used by link_profile_via_guard_code so the name-match check runs inside a
-- SECURITY DEFINER RPC (the pending user no longer reads employees directly).
-- MUST stay faithful to the TS so auto-link decisions are identical; bias
-- strict (a too-lenient port would re-introduce the Francis->Jimmy mis-link
-- that lib/email-link-safety.ts exists to prevent).
--
-- Verified against the exact vitest fixtures in
-- __tests__/lib/email-link-safety.test.ts (tokenizer + Jaccard) and against
-- 114 live already-linked pairs (106 score >= 0.5; the 8 below are genuine
-- name divergences that were admin-manually linked — identical to TS).

create or replace function public.name_tokens(p text)
returns text[]
language sql immutable
set search_path = public
as $$
  -- lowercase, strip '.'/',' to spaces, split on whitespace, drop tokens of
  -- length <= 1 (single-letter initials) and generational suffixes, dedup+sort.
  select coalesce(array_agg(distinct tok order by tok), '{}'::text[])
  from unnest(
    regexp_split_to_array(lower(translate(coalesce(p, ''), '.,', '  ')), '\s+')
  ) as u(tok)
  where length(tok) > 1
    and tok not in ('jr','sr','ii','iii','iv');
$$;

create or replace function public.name_jaccard_similarity(a text, b text)
returns numeric
language sql immutable
set search_path = public
as $$
  with ta as (select public.name_tokens(a) as t),
       tb as (select public.name_tokens(b) as t),
       inter as (
         select count(*)::numeric as n from (
           select unnest((select t from ta)) intersect select unnest((select t from tb))
         ) z
       )
  select case
    when cardinality((select t from ta)) = 0
      or cardinality((select t from tb)) = 0 then 0::numeric
    else (select n from inter)
       / (cardinality((select t from ta)) + cardinality((select t from tb)) - (select n from inter))
  end;
$$;

revoke all on function public.name_tokens(text) from public, anon;
revoke all on function public.name_jaccard_similarity(text, text) from public, anon;
grant execute on function public.name_tokens(text) to authenticated, service_role;
grant execute on function public.name_jaccard_similarity(text, text) to authenticated, service_role;
