-- 20260924150000_authorized_guards_effective.sql
-- Owner decision 2026-09-24: every OPERATIONAL staffing verdict is judged
-- against permanent + temporary authorization (augmentation adds posts, a
-- temporary reduction removes them); billing stays permanent-only elsewhere.
--
-- authorized_guards_on_date is the one DB-side operational verdict that still
-- read permanent lines only. Its sole caller is recompute_dtr_flags, which flags
-- every `present` DTR row of a detachment-date 'duplicate_soundoff' once more
-- guards are present than are authorized. With 2 permanent posts plus an
-- approved 1-post augmentation, all three guards who sounded off were flagged.
--
-- 1. authorized_guards_on_date now returns the EFFECTIVE requirement, clamped
--    PER SHIFT like authorizedGdsForDateWithTemp (duty-utils.ts):
--      max(0, permDS + tempDS) + max(0, permNS + tempNS)
--    read from the canonical per-shift columns (sun_ds_count … sat_ns_count),
--    not the legacy per-day totals. A single cross-shift clamp let a DS
--    reduction cancel an NS requirement (perm DS 2 + NS 2, temp DS −3 → 1
--    instead of 2), and the legacy totals disagree with the per-shift columns
--    on 15 of 571 permanent lines on prod (2026-09-24); every TS reader already
--    uses the per-shift columns. Holiday overrides stay ignored here, as before.
-- 2. It returns NULL only when NOTHING is authorized that day — neither the
--    permanent lines nor the effective (permanent + temporary) total have a
--    positive shift: "no IDOF", the case the flag always skipped. A
--    temporary-only site (an approved augmentation with no permanent line) IS
--    judged against its augmentation, and an explicit ZERO (a permanent line a
--    temporary reduction took to 0) is a real requirement of zero.
-- 3. recompute_dtr_flags drops its `v_authorized > 0` guard, so present guards
--    over a zero effective requirement ARE flagged; NULL still means "no IDOF,
--    don't judge". Body otherwise restated verbatim from the LIVE prod
--    definition (2026-09-24), SECURITY DEFINER + search_path carried forward.
--
-- GRANTS restated from the live ACLs so this file is correct on its own:
-- authorized_guards_on_date → authenticated + service_role;
-- recompute_dtr_flags → service_role only (trigger-invoked definer).

CREATE OR REPLACE FUNCTION public.authorized_guards_on_date(p_detachment_id uuid, p_work_date date)
 RETURNS integer
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  WITH s AS (
    SELECT
      COALESCE(SUM(
      (CASE WHEN e.request_type = 'increase' THEN 1 ELSE -1 END) *
      (CASE EXTRACT(DOW FROM p_work_date)::int
         WHEN 0 THEN e.sun_ds_count WHEN 1 THEN e.mon_ds_count WHEN 2 THEN e.tue_ds_count
         WHEN 3 THEN e.wed_ds_count WHEN 4 THEN e.thu_ds_count WHEN 5 THEN e.fri_ds_count
         WHEN 6 THEN e.sat_ds_count END)
    ) FILTER (WHERE e.post_type IN ('permanent')), 0) AS perm_ds,
      COALESCE(SUM(
      (CASE WHEN e.request_type = 'increase' THEN 1 ELSE -1 END) *
      (CASE EXTRACT(DOW FROM p_work_date)::int
         WHEN 0 THEN e.sun_ns_count WHEN 1 THEN e.mon_ns_count WHEN 2 THEN e.tue_ns_count
         WHEN 3 THEN e.wed_ns_count WHEN 4 THEN e.thu_ns_count WHEN 5 THEN e.fri_ns_count
         WHEN 6 THEN e.sat_ns_count END)
    ) FILTER (WHERE e.post_type IN ('permanent')), 0) AS perm_ns,
      COALESCE(SUM(
      (CASE WHEN e.request_type = 'increase' THEN 1 ELSE -1 END) *
      (CASE EXTRACT(DOW FROM p_work_date)::int
         WHEN 0 THEN e.sun_ds_count WHEN 1 THEN e.mon_ds_count WHEN 2 THEN e.tue_ds_count
         WHEN 3 THEN e.wed_ds_count WHEN 4 THEN e.thu_ds_count WHEN 5 THEN e.fri_ds_count
         WHEN 6 THEN e.sat_ds_count END)
    ) FILTER (WHERE e.post_type IN ('permanent', 'temporary')), 0) AS eff_ds,
      COALESCE(SUM(
      (CASE WHEN e.request_type = 'increase' THEN 1 ELSE -1 END) *
      (CASE EXTRACT(DOW FROM p_work_date)::int
         WHEN 0 THEN e.sun_ns_count WHEN 1 THEN e.mon_ns_count WHEN 2 THEN e.tue_ns_count
         WHEN 3 THEN e.wed_ns_count WHEN 4 THEN e.thu_ns_count WHEN 5 THEN e.fri_ns_count
         WHEN 6 THEN e.sat_ns_count END)
    ) FILTER (WHERE e.post_type IN ('permanent', 'temporary')), 0) AS eff_ns
    FROM public.idof_entries e
    WHERE e.detachment_id = p_detachment_id
      AND e.post_type IN ('permanent', 'temporary')
      AND (e.start_date IS NULL OR e.start_date <= p_work_date)
      AND (e.end_date   IS NULL OR e.end_date   >= p_work_date)
  )
  SELECT CASE
    WHEN GREATEST(0, s.perm_ds) + GREATEST(0, s.perm_ns) = 0
     AND GREATEST(0, s.eff_ds)  + GREATEST(0, s.eff_ns)  = 0 THEN NULL
    ELSE (GREATEST(0, s.eff_ds) + GREATEST(0, s.eff_ns))::int
  END
  FROM s;
$function$;

CREATE OR REPLACE FUNCTION public.recompute_dtr_flags(p_detachment_id uuid, p_work_date date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_authorized int;
  v_present_count int;
  v_is_duplicate boolean;
BEGIN
  IF p_detachment_id IS NULL OR p_work_date IS NULL THEN
    RETURN;
  END IF;

  -- NULL = nothing authorized that day (don't judge); 0 = a real requirement of
  -- zero (a temporary reduction took it there) — see 20260924150000.
  v_authorized := public.authorized_guards_on_date(p_detachment_id, p_work_date);

  SELECT COUNT(*) INTO v_present_count
  FROM public.dtr_entries
  WHERE detachment_id = p_detachment_id
    AND work_date = p_work_date
    AND status = 'present';

  v_is_duplicate := v_authorized IS NOT NULL
                AND v_present_count > v_authorized;

  UPDATE public.dtr_entries d
  SET flag_type = CASE
    WHEN v_is_duplicate AND d.status = 'present' THEN 'duplicate_soundoff'
    WHEN d.status = 'day_off' AND (d.time_in IS NOT NULL OR d.time_out IS NOT NULL) THEN 'day_off_conflict'
    WHEN d.status = 'present' AND d.time_in IS NOT NULL AND d.time_out IS NULL THEN 'missing_end'
    WHEN d.status = 'present' AND d.time_in IS NULL AND d.time_out IS NOT NULL THEN 'missing_start'
    WHEN d.status = 'present'
         AND d.hours_rendered IS NOT NULL
         AND d.hours_worked   IS NOT NULL
         AND ABS(d.hours_rendered - d.hours_worked) > 0.5
         AND d.is_extension = false
         AND d.is_undertime = false
      THEN 'mismatch'
    WHEN d.is_extension = true THEN 'extension'
    WHEN d.is_undertime = true THEN 'undertime'
    ELSE NULL
  END
  WHERE d.detachment_id = p_detachment_id
    AND d.work_date     = p_work_date;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.authorized_guards_on_date(uuid, date) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.authorized_guards_on_date(uuid, date) TO authenticated, service_role;
REVOKE EXECUTE ON FUNCTION public.recompute_dtr_flags(uuid, date) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.recompute_dtr_flags(uuid, date) TO service_role;

-- ── 4. Refresh stored flags that disagree with the new verdict ─────────────
-- flag_type is persisted and only recomputed when a DTR row for that
-- detachment-date is written, so a completed day keeps whatever verdict was
-- current when its rows were last written (e.g. three guards on a 2 + 1
-- augmented site stay flagged). Selection is by the STORED state, not by
-- re-deriving the old verdict: a detachment-date is refreshed when its stored
-- duplicate_soundoff flags disagree with the new verdict — some present row
-- unflagged when it should be, or any flagged when none should be. (Re-deriving
-- the old verdict from today's IDOF misses days whose flags were written against
-- IDOF that has since changed, or that a data repair has since corrected.)
-- Bounded to work dates since 2026-07-01 — a fixed date, so a from-zero replay
-- is deterministic (it finds no rows). recompute_dtr_flags rewrites the whole
-- flag set for the pair with the same deterministic CASE a DTR edit would.
-- Measured on prod 2026-09-24 (before this ran): ~117 detachment-dates across
-- ~35 sites, all but McDo Mayapyap Cabanatuan (13 to flag) being flags to CLEAR
-- (McDo Timog Tobias 38, McDo Hilario Tarlac 16 — a dual-shift post read as
-- one guard). The NOTICE reports the real count.
DO $refresh$
DECLARE
  r record;
  v_n int := 0;
BEGIN
  FOR r IN
    WITH dd AS (
      SELECT detachment_id, work_date,
             count(*) FILTER (WHERE status = 'present') AS present,
             count(*) FILTER (WHERE status = 'present' AND flag_type = 'duplicate_soundoff') AS present_dup
        FROM public.dtr_entries
       WHERE work_date >= DATE '2026-07-01' AND detachment_id IS NOT NULL
       GROUP BY detachment_id, work_date
    ), v AS (
      SELECT dd.*, public.authorized_guards_on_date(dd.detachment_id, dd.work_date) AS new_auth
        FROM dd
    )
    SELECT detachment_id, work_date FROM v
     WHERE ((new_auth IS NOT NULL AND present > new_auth) AND present_dup < present)
        OR (NOT (new_auth IS NOT NULL AND present > new_auth) AND present_dup > 0)
  LOOP
    PERFORM public.recompute_dtr_flags(r.detachment_id, r.work_date);
    v_n := v_n + 1;
  END LOOP;
  RAISE NOTICE '20260924150000: refreshed duplicate_soundoff flags on % detachment-date(s)', v_n;
END
$refresh$;

-- ── Postcondition (accumulate, raise once) ──────────────────────────────────
DO $verify$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_src text;
  v_cfg text[];
  v_flag_src text;
BEGIN
  SELECT prosrc, proconfig INTO v_src, v_cfg FROM pg_proc
   WHERE oid = 'public.authorized_guards_on_date(uuid, date)'::regprocedure;
  IF v_src NOT LIKE '%post_type IN (''permanent'', ''temporary'')%' THEN
    problems := problems || format('authorized_guards_on_date does not net temporary lines');
  END IF;
  IF v_src NOT LIKE '%GREATEST(0, s.eff_ds) + GREATEST(0, s.eff_ns)%' THEN
    problems := problems || format('authorized_guards_on_date does not clamp per shift');
  END IF;
  -- coalesce: a function with NO config has proconfig NULL, and NOT (NULL @> …)
  -- is NULL — the IF would silently pass exactly when the pin is gone.
  IF NOT (coalesce(v_cfg, ARRAY[]::text[]) @> ARRAY['search_path=public, extensions, pg_temp']) THEN
    problems := problems || format('authorized_guards_on_date lost its search_path pin: %s', v_cfg::text);
  END IF;
  IF has_function_privilege('anon', 'public.authorized_guards_on_date(uuid, date)', 'EXECUTE') THEN
    problems := problems || format('anon can EXECUTE authorized_guards_on_date');
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.authorized_guards_on_date(uuid, date)', 'EXECUTE') THEN
    problems := problems || format('authenticated cannot EXECUTE authorized_guards_on_date');
  END IF;

  SELECT prosrc INTO v_flag_src FROM pg_proc
   WHERE oid = 'public.recompute_dtr_flags(uuid, date)'::regprocedure;
  IF v_flag_src LIKE '%v_authorized > 0%' THEN
    problems := problems || format('recompute_dtr_flags still skips a zero requirement');
  END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.recompute_dtr_flags(uuid, date)'::regprocedure) THEN
    problems := problems || format('recompute_dtr_flags is no longer SECURITY DEFINER');
  END IF;
  IF has_function_privilege('authenticated', 'public.recompute_dtr_flags(uuid, date)', 'EXECUTE') THEN
    problems := problems || format('authenticated can EXECUTE recompute_dtr_flags');
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '20260924150000: % postcondition(s) failed:%', cardinality(problems),
      E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;
