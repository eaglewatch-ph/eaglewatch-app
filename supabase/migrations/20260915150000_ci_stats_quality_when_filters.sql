-- 20260915150000_ci_stats_quality_when_filters.sql
--
-- Make the Critical Incident quality gauges and the When section mean what they say.
--
-- THE GAP. components/stats/QualityGauges renders six gauges under the hint "each gauge
-- is a filter". Three of them were not. `photos`, `video` and `cctv` are real
-- CiStatsParams keys; `gps`, `time_spent` and `filed24` are not, so those three fell
-- through to "open the drill panel" — and the panel showed them the CCTV funnel, which
-- is not what any of them measures. The same shortfall is why the hour x day grid and
-- the day-of-week bars are the only charts on the page that cannot be clicked: the UIR
-- dashboard's equivalents drill per cell, and CiStatsParams has no `hour` or `dow` to
-- drill INTO.
--
-- WHAT CHANGES. `ci_stats_base` gains five optional keys — gps, time_spent, filed24,
-- hour, dow — and one new value for the existing `cctv` key. Every one is a predicate
-- over a column `base` ALREADY selects and this relation ALREADY returns (has_gps,
-- time_spent_mins, created_at/incident_date, incident_date). Nothing is added to the
-- relation and nothing new is read. Null on every existing call, so every existing
-- caller's result and plan are untouched.
--
-- Putting them in the BASE is the same reasoning 20260914153000 gives for
-- `open_as_of`: ci_stats, ci_stats_rows and the CSV export all read ci_stats_base(p),
-- so a card, the drill panel behind it and that panel's export describe ONE set.
--
-- `cctv = 'no_form'` is the sixth gauge's own set. That gauge reads "forms on file among
-- requests", so the rows behind it are the gap — requested, no form — and none of the
-- four existing values says that: 'form' is its complement, 'requested' its denominator.
--
-- SEPARATELY, in ci_stats: `cctv.by_type` dropped a whole incident type whose CCTV was
-- handed to the police but never logged as requested, because it grouped with
-- `having count(*) filter (where cctv_requested) > 0` — the anomaly CctvFunnel computes
-- and shows a counter for, so the funnel counted footage the breakdown beside it could
-- not. MEASURED so it is not mistaken for a repair: ZERO such incidents exist on
-- production, all-time. It changes no visible figure; it is the latent case where the
-- two cards would disagree. 10 incidents ARE requested-with-no-form, which is the set
-- the new cctv='no_form' value opens.
--
-- HOW THIS FILE EDITS. Restating both bodies is 63 KB of dense SQL that would have to
-- pass through a model's own output on its way to `apply_migration`, which takes SQL as
-- a string — there is no file-path form and no local psql. So each body is read out of
-- pg_proc and edited by `replace()` with the needles this file was generated from.
--
-- IT IS IDEMPOTENT AND ORDER-INDEPENDENT, and that is not theoretical. The first version
-- asserted an exact md5 of the rebuilt body, which is the right guarantee while this file
-- is the only thing editing these functions — and within hours it was not: a parallel
-- session applied `ci_stats_series_client_id` to production on top of it (ledger
-- 20260915075834 against this file's own 20260915075008), growing ci_stats by 38
-- characters. The edits below survived, but an exact-md5 assertion would refuse to
-- install against any other starting state, including a from-zero replay once that
-- sibling lands with a filename that sorts before this one.
--
-- So each edit checks for ITSELF first: present, it is left alone; absent with its anchor
-- gone, that is the only real failure. The postcondition asserts every edit is present —
-- precise about what this file changes, blind to what anything else does. The md5s below
-- are kept as a NOTICE, useful when they match and never a reason to fail:
--   ci_stats_base  61513dda0d46ef9bab9997d098a76634
--   ci_stats       1f082a24d2ea10eadac1a3c43f62201a
-- generated from 369ef67839a41366eeb4dfb47c377fe6 (20260914153000) and
-- a1eeee63aca0b785046f1795f3ba51bc (20260911170000), both confirmed against production first.

-- ── ci_stats_base ────────────────────────────────────────────────────────────────────
do $rebuild$
declare
  problems text[] := '{}';
  v_src text;
  v_changed boolean := false;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname = 'ci_stats_base';
  if v_src is null then
    raise exception 'ci_stats_base does not exist — this migration edits it, it does not create it';
  end if;

  -- edit 0
  if position($bm0$nullif(p->>'time_spent','')::boolean as v_time_spent$bm0$ in v_src) > 0 then
    raise notice 'ci_stats_base: edit 0 is already present — leaving it alone';
  elsif position($bn0$      nullif(p->>'video','')::boolean  as v_video,
$bn0$ in v_src) = 0 then
    problems := problems || format('ci_stats_base: edit 0 is absent AND its anchor is gone — the live body is not one this migration can edit');
  else
    v_src := replace(v_src, $bn0$      nullif(p->>'video','')::boolean  as v_video,
$bn0$, $br0$      nullif(p->>'video','')::boolean  as v_video,
      -- The three quality gauges that had no filter behind them, and the two When
      -- keys. Every source column is already selected by `base` below; these are
      -- predicates over columns this relation has always returned, which is why
      -- they belong here rather than in each caller. Null on every existing call.
      nullif(p->>'gps','')::boolean        as v_gps,
      nullif(p->>'time_spent','')::boolean as v_time_spent,
      nullif(p->>'filed24','')::boolean    as v_filed24,
      -- PHT, matching ci_stats' own `incident_local`. Reading the hour off the raw
      -- timestamptz would bucket a 07:00 PHT incident as 23:00 the day before, and
      -- the heatmap the drill comes from is built in Manila time.
      nullif(p->>'hour','')::int           as v_hour,
      nullif(p->>'dow','')::int            as v_dow,
$br0$);
    v_changed := true;
  end if;

  -- edit 1
  if position($bm1$a.v_cctv = 'no_form'$bm1$ in v_src) > 0 then
    raise notice 'ci_stats_base: edit 1 is already present — leaving it alone';
  elsif position($bn1$         or (a.v_cctv = 'outstanding' and b.cctv_requested and not b.cctv_given_to_police))$bn1$ in v_src) = 0 then
    problems := problems || format('ci_stats_base: edit 1 is absent AND its anchor is gone — the live body is not one this migration can edit');
  else
    v_src := replace(v_src, $bn1$         or (a.v_cctv = 'outstanding' and b.cctv_requested and not b.cctv_given_to_police))$bn1$, $br1$         or (a.v_cctv = 'outstanding' and b.cctv_requested and not b.cctv_given_to_police)
         -- The sixth quality gauge measures forms-on-file AMONG requests, so the set
         -- behind it is the GAP: requested, no form. None of the four existing values
         -- expresses it -- 'form' is its complement and 'requested' is its denominator.
         or (a.v_cctv = 'no_form' and b.cctv_requested and not b.cctv_form))$br1$);
    v_changed := true;
  end if;

  -- edit 2
  if position($bm2$extract(isodow from (b.incident_date at time zone 'Asia/Manila'))::int = a.v_dow$bm2$ in v_src) > 0 then
    raise notice 'ci_stats_base: edit 2 is already present — leaving it alone';
  elsif position($bn2$    and (a.v_video  is null or (b.video_n > 0) = a.v_video)
$bn2$ in v_src) = 0 then
    problems := problems || format('ci_stats_base: edit 2 is absent AND its anchor is gone — the live body is not one this migration can edit');
  else
    v_src := replace(v_src, $bn2$    and (a.v_video  is null or (b.video_n > 0) = a.v_video)
$bn2$, $br2$    and (a.v_video  is null or (b.video_n > 0) = a.v_video)
    and (a.v_gps        is null or b.has_gps = a.v_gps)
    and (a.v_time_spent is null or (b.time_spent_mins is not null) = a.v_time_spent)
    -- The same expression ci_stats' `inp` computes as `filing_lag_h`, and the same
    -- `<= 24` its `filed_within_24h` counter applies. Written out rather than shared
    -- because `inp` is downstream of this relation; if one moves, move both.
    and (a.v_filed24    is null or (extract(epoch from b.created_at - b.incident_date) / 3600.0 <= 24) = a.v_filed24)
    and (a.v_hour is null or extract(hour   from (b.incident_date at time zone 'Asia/Manila'))::int = a.v_hour)
    and (a.v_dow  is null or extract(isodow from (b.incident_date at time zone 'Asia/Manila'))::int = a.v_dow)
$br2$);
    v_changed := true;
  end if;

  -- The POSTCONDITION, and the thing that is actually asserted: every edit is present.
  -- Not an md5 of the whole body — a sibling migration editing this same function for an
  -- unrelated reason is legitimate, and on a from-zero replay it may well run first.
  if position($bm0$nullif(p->>'time_spent','')::boolean as v_time_spent$bm0$ in v_src) = 0 then
    problems := problems || format('ci_stats_base: edit 0 is still not present after the rebuild');
  end if;
  if position($bm1$a.v_cctv = 'no_form'$bm1$ in v_src) = 0 then
    problems := problems || format('ci_stats_base: edit 1 is still not present after the rebuild');
  end if;
  if position($bm2$extract(isodow from (b.incident_date at time zone 'Asia/Manila'))::int = a.v_dow$bm2$ in v_src) = 0 then
    problems := problems || format('ci_stats_base: edit 2 is still not present after the rebuild');
  end if;
  if array_length(problems, 1) > 0 then
    raise exception E'ci_stats_base rebuild refused (% problem(s)):\n  - %', array_length(problems, 1), array_to_string(problems, E'\n  - ');
  end if;

  -- Informational only. A match means nothing else has touched ci_stats_base since this file was
  -- generated; a mismatch means something has, which is allowed.
  if md5(v_src) <> '61513dda0d46ef9bab9997d098a76634' then
    raise notice 'ci_stats_base: body is %, not the % this file was generated against — another migration has edited it too', md5(v_src), '61513dda0d46ef9bab9997d098a76634';
  end if;

  if not v_changed then
    raise notice 'ci_stats_base: already fully applied, nothing rewritten';
  else
    -- Every SET is restated: CREATE OR REPLACE ... SET REPLACES the whole proconfig
    -- array rather than merging into it, so an omitted pin evaporates in silence.
    execute $bhead$create or replace function public.ci_stats_base(p jsonb)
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
language sql stable security invoker set search_path = public$bhead$ || ' as ' || quote_literal(v_src);
  end if;
end;
$rebuild$;

-- ── ci_stats ────────────────────────────────────────────────────────────────────
do $rebuild$
declare
  problems text[] := '{}';
  v_src text;
  v_changed boolean := false;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname = 'ci_stats';
  if v_src is null then
    raise exception 'ci_stats does not exist — this migration edits it, it does not create it';
  end if;

  -- edit 0
  if position($sm0$having count(*) filter (where cctv_requested) > 0 or count(*) filter (where cctv_given) > 0$sm0$ in v_src) > 0 then
    raise notice 'ci_stats: edit 0 is already present — leaving it alone';
  elsif position($sn0$from inp group by 1 having count(*) filter (where cctv_requested) > 0) t)$sn0$ in v_src) = 0 then
    problems := problems || format('ci_stats: edit 0 is absent AND its anchor is gone — the live body is not one this migration can edit');
  else
    v_src := replace(v_src, $sn0$from inp group by 1 having count(*) filter (where cctv_requested) > 0) t)$sn0$, $sr0$from inp group by 1 having count(*) filter (where cctv_requested) > 0 or count(*) filter (where cctv_given) > 0) t)$sr0$);
    v_changed := true;
  end if;

  -- The POSTCONDITION, and the thing that is actually asserted: every edit is present.
  -- Not an md5 of the whole body — a sibling migration editing this same function for an
  -- unrelated reason is legitimate, and on a from-zero replay it may well run first.
  if position($sm0$having count(*) filter (where cctv_requested) > 0 or count(*) filter (where cctv_given) > 0$sm0$ in v_src) = 0 then
    problems := problems || format('ci_stats: edit 0 is still not present after the rebuild');
  end if;
  if array_length(problems, 1) > 0 then
    raise exception E'ci_stats rebuild refused (% problem(s)):\n  - %', array_length(problems, 1), array_to_string(problems, E'\n  - ');
  end if;

  -- Informational only. A match means nothing else has touched ci_stats since this file was
  -- generated; a mismatch means something has, which is allowed.
  if md5(v_src) <> '1f082a24d2ea10eadac1a3c43f62201a' then
    raise notice 'ci_stats: body is %, not the % this file was generated against — another migration has edited it too', md5(v_src), '1f082a24d2ea10eadac1a3c43f62201a';
  end if;

  if not v_changed then
    raise notice 'ci_stats: already fully applied, nothing rewritten';
  else
    -- Every SET is restated: CREATE OR REPLACE ... SET REPLACES the whole proconfig
    -- array rather than merging into it, so an omitted pin evaporates in silence.
    execute $shead$create or replace function public.ci_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker
  set search_path = public
  set plan_cache_mode = 'force_custom_plan'$shead$ || ' as ' || quote_literal(v_src);
  end if;
end;
$rebuild$;

-- The default ACL no longer grants EXECUTE to PUBLIC on a new function, but CREATE OR
-- REPLACE of an EXISTING one keeps its ACL — restated so a from-zero replay lands in the
-- same place production is.
revoke execute on function public.ci_stats_base(jsonb) from public, anon;
grant execute on function public.ci_stats_base(jsonb) to authenticated, service_role;
revoke execute on function public.ci_stats(jsonb) from public, anon;
grant execute on function public.ci_stats(jsonb) to authenticated, service_role;

-- =============================================================================
-- Postconditions. Every arm compares figures this block computes itself from the
-- functions it just wrote, so an empty database satisfies all of them and a from-zero
-- replay asserts exactly what production does. Nothing prod-keyed, no row counts.
-- Accumulated and raised ONCE, so a red log is a complete worklist.
--
-- replay-ok: shape assertions and self-comparing smoke calls only — no target rows
-- =============================================================================
do $verify$
declare
  problems text[] := '{}';
  v_src text;
  v_cfg text[];
  v_all bigint;
  v_narrowed bigint;
  v_key text;
  p jsonb := jsonb_build_object('from', '2000-01-01', 'to', '2000-01-02');
begin
  select prosrc, proconfig into v_src, v_cfg
  from pg_proc pr join pg_namespace n on n.oid = pr.pronamespace
  where n.nspname = 'public' and pr.proname = 'ci_stats_base';

  -- The hour and weekday arms must read Manila time. Off the raw timestamptz a 07:00 PHT
  -- incident buckets as 23:00 the day before, so a drill would open a cohort the heatmap
  -- above it never drew — and it would look plausible.
  if v_src not like '%extract(hour   from (b.incident_date at time zone ''Asia/Manila''))%' then
    problems := problems || format('ci_stats_base reads the drill hour outside Asia/Manila');
  end if;
  if v_src not like '%extract(isodow from (b.incident_date at time zone ''Asia/Manila''))%' then
    problems := problems || format('ci_stats_base reads the drill weekday outside Asia/Manila');
  end if;
  -- Pre-existing arms this file must not have disturbed.
  if v_src not like '%v_open_as_of%' then problems := problems || format('ci_stats_base lost its open_as_of arm'); end if;
  if v_src not like '%between a.v_from and a.v_to%' then problems := problems || format('ci_stats_base no longer applies its basis date window'); end if;
  if v_cfg is null or not ('search_path=public' = any(v_cfg)) then
    problems := problems || format('ci_stats_base lost its search_path pin');
  end if;

  select proconfig into v_cfg from pg_proc pr join pg_namespace n on n.oid = pr.pronamespace
  where n.nspname = 'public' and pr.proname = 'ci_stats';
  if v_cfg is null or not ('search_path=public' = any(v_cfg)) then
    problems := problems || format('ci_stats lost its search_path pin');
  end if;
  -- Dropping this costs 10-50x from the sixth call on one pooled connection, and nothing
  -- on screen changes, so only an assertion catches it.
  if v_cfg is null or not ('plan_cache_mode=force_custom_plan' = any(v_cfg)) then
    problems := problems || format('ci_stats lost its plan_cache_mode pin — CREATE OR REPLACE ... SET replaces proconfig rather than merging');
  end if;

  -- EXECUTION, not just shape: a plpgsql body is not name-resolved at CREATE, and a
  -- misspelled column in a new arm would otherwise ship green. Each new key is called on
  -- an empty window and must narrow rather than raise. Both counts are 0 on a fresh
  -- database, which is the point — these arms prove the calls PARSE and RUN.
  select count(*) into v_all from public.ci_stats_base(p);
  foreach v_key in array array['gps','time_spent','filed24'] loop
    select count(*) into v_narrowed from public.ci_stats_base(p || jsonb_build_object(v_key, false));
    if v_narrowed > v_all then
      problems := problems || format('ci_stats_base(%s=false) returned MORE rows than the unfiltered call', v_key);
    end if;
  end loop;
  select count(*) into v_narrowed from public.ci_stats_base(p || jsonb_build_object('hour', 3));
  if v_narrowed > v_all then problems := problems || format('ci_stats_base(hour) widened the set'); end if;
  select count(*) into v_narrowed from public.ci_stats_base(p || jsonb_build_object('dow', 5));
  if v_narrowed > v_all then problems := problems || format('ci_stats_base(dow) widened the set'); end if;
  select count(*) into v_narrowed from public.ci_stats_base(p || jsonb_build_object('cctv', 'no_form'));
  if v_narrowed > v_all then problems := problems || format('ci_stats_base(cctv=no_form) widened the set'); end if;
  perform public.ci_stats(p || jsonb_build_object('hour', 3, 'dow', 5, 'gps', false));

  if array_length(problems, 1) > 0 then
    raise exception E'% postcondition(s) failed:\n  - %', array_length(problems, 1), array_to_string(problems, E'\n  - ');
  end if;
end;
$verify$;
