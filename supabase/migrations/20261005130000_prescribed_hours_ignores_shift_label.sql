-- prescribed_hours_for_shift stops reading the vestigial `idof_entries.shift`.
--
-- The DTR extension/undertime rules call
--   prescribed_hours_for_shift(detachment_id, work_date, 'DS' | 'NS')
-- to learn how many hours a shift is supposed to be, and the function picks the
-- IDOF row by the LEGACY LABEL: `p_shift = 'NS' AND e.shift = 'night'`. That is
-- the exact bug 20260918140000 fixed in its SQL twin idof_authorized_permanent,
-- left standing here.
--
-- `shift` is VESTIGIAL BY DESIGN, and has been since 2026-05-06:
--   * 20260506130000_idof_split_ds_ns_counts_and_remarks.sql:1-3 — the DS/NS
--     columns were added "so a single IDOF row can carry both shifts. Old
--     `shift` column + old `*_count` columns stay for backward compat".
--   * The WRITER settles it. app/dashboard/admin/clients/detachments/[id]/idofs/
--     actions.ts stamps the column as a formality:
--         const legacyShift = nsTotal > 0 && dsTotal === 0 ? 'night' : 'day'
--     Every dual-shift IDOF the form has ever produced is therefore labelled
--     'day'. Those rows are CORRECT, not mislabelled — which is also why
--     relabelling the data is not an option: `updateIdof` re-runs parse(), so
--     the next edit stamps 'day' straight back.
--
-- What the divergence does: a night shift at a site whose only covering IDOF
-- row is dual-shift (labelled 'day') finds NO row, so the function returns
-- NULL. NULL prescribed hours means upsert_dtr_from_soundoff,
-- upsert_dtr_from_dar and recalc_deviations_for_detachment skip the extension
-- and undertime evaluation entirely — a 12.5h night duty is never flagged.
-- (The day side is unaffected: the form labels dual-shift rows 'day', so DS
-- lookups land on them by accident of the default.)
--
-- Measured on prod 2026-10-05, dtr_entries rows with work_date >= 2026-08-01,
-- old vs new function over every row:
--   * DS: 7,238 rows, 0 change.
--   * NS: 6,295 rows, 3 change, all NULL -> 12.00, all at McDo Shell NLEX T4
--     (detachment 121cb894-bc1d-48b3-9e82-84c6f5ef4e75): 2026-09-26 (12.00h
--     rendered), 2026-09-27 (12.00h), 2026-09-28 (12.50h). is_extension is
--     false on all three today; the 12.50h one is the real extension that
--     has been invisible.
-- Prod also holds 17 IDOF rows created since 2026-06-15 that are labelled
-- 'day' yet carry night counts (12 increase, 5 decrease). Only the increase
-- rows matter here — this function reads request_type = 'increase' only — and
-- the old-vs-new replay above already covers every one a DTR row touches.
--
-- After apply: rows already stored keep their old NULL-derived flags until
-- they are re-derived. Run recalc_deviations_for_detachment for NLEX T4
-- (121cb894-bc1d-48b3-9e82-84c6f5ef4e75) over the affected window after this
-- migration is applied. This file is deliberately a PURE FUNCTION REPLACEMENT:
-- no prod-keyed data repair, nothing to replay-guard.
--
-- Body is the live one (verified against pg_get_functiondef on prod,
-- 2026-10-05, md5(prosrc) 4e2cfb023cb4a7c468a150c3ca45c71d), with ONLY the
-- label predicate replaced. A row now contributes to DS when it carries any
-- DS count on any weekday, to NS when it carries any NS count; p_shift IS NULL
-- still matches every row. Signature, return type, LANGUAGE sql STABLE,
-- request_type / post_type / date window, ORDER BY and LIMIT 1 are untouched.
--
-- Note the weekday-agnostic sum is deliberate and matches the old semantics
-- ("this row is a day/night row"), not authorizedGdsForDate's per-weekday
-- column — hours_per_day is one figure per row, not per weekday.

CREATE OR REPLACE FUNCTION public.prescribed_hours_for_shift(p_detachment_id uuid, p_work_date date, p_shift text)
 RETURNS numeric
 LANGUAGE sql
 STABLE
 -- CREATE OR REPLACE replaces proconfig wholesale: restate it.
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT e.hours_per_day
  FROM public.idof_entries e
  WHERE e.detachment_id = p_detachment_id
    AND e.request_type = 'increase'
    AND e.post_type = 'permanent'
    AND (e.start_date IS NULL OR e.start_date <= p_work_date)
    AND (e.end_date   IS NULL OR e.end_date   >= p_work_date)
    AND (
      p_shift IS NULL
      -- NB: no `e.shift` predicate. p_shift selects the COUNT family a row must
      -- carry; the legacy label is not consulted. See the header.
      OR (p_shift = 'DS' AND (
            COALESCE(e.mon_ds_count, 0) + COALESCE(e.tue_ds_count, 0) + COALESCE(e.wed_ds_count, 0)
          + COALESCE(e.thu_ds_count, 0) + COALESCE(e.fri_ds_count, 0) + COALESCE(e.sat_ds_count, 0)
          + COALESCE(e.sun_ds_count, 0)) > 0)
      OR (p_shift = 'NS' AND (
            COALESCE(e.mon_ns_count, 0) + COALESCE(e.tue_ns_count, 0) + COALESCE(e.wed_ns_count, 0)
          + COALESCE(e.thu_ns_count, 0) + COALESCE(e.fri_ns_count, 0) + COALESCE(e.sat_ns_count, 0)
          + COALESCE(e.sun_ns_count, 0)) > 0)
    )
  ORDER BY e.start_date DESC NULLS LAST
  LIMIT 1;
$function$;

-- CREATE OR REPLACE preserves an existing ACL, but a replay from zero runs this
-- as a plain CREATE. Restate the live grants (prod 2026-10-05:
-- {postgres=X, authenticated=X, service_role=X}; anon and PUBLIC closed by
-- 20260916123000) so prod and a from-zero rebuild agree. This is an INVOKER
-- function that nested INVOKER callers (the DTR triggers, recalc, the sound-off
-- action's rpc()) evaluate as the signed-in role, so authenticated must keep it.
REVOKE EXECUTE ON FUNCTION public.prescribed_hours_for_shift(uuid, date, text) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.prescribed_hours_for_shift(uuid, date, text) TO authenticated, service_role;

COMMENT ON FUNCTION public.prescribed_hours_for_shift(uuid, date, text) IS
  'IDOF hours_per_day for (detachment, date, DS|NS) from the latest covering '
  'permanent increase row. Selects the row by which DS/NS count columns it '
  'carries and IGNORES idof_entries.shift, a vestigial label the IDOF form '
  'stamps ''day'' on every dual-shift row. Do not add a shift predicate.';
