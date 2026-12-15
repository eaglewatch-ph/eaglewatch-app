-- Non-compliance: a late start is judged in Manila time against the store's own saved shift start.
--
-- WHY. v_dtr_noncompliance_incidents flagged `late_start` from the UTC clock of the Start sound-off (the session time zone is UTC) against
-- fixed 08:30 / 20:30 cut-offs, and dated the row with the UTC date. So a 07:30 PHT day-shift start (23:30 UTC) was flagged late and filed
-- on the previous day, a 10:00 PHT start was not flagged, and a store that opens at its own time was judged against the wrong clock.
--
-- THE CHANGE (only the late_start branch of the view; everything else is copied verbatim from 20261109100001_non_compliance_view.sql):
--   * Late = the Start sound-off is MORE than 15 minutes after the store's saved shift start for the sound-off's shift, compared in
--     Asia/Manila time in whole minutes. Exactly 15 minutes is not late (same grace as LATE_GRACE_MINUTES in lib/dmc/cell-compliance.ts).
--   * The saved start is the explicit window on detachments: DS = duty_ds_start when duty_ds_start AND duty_ds_end are both set; NS =
--     duty_ns_start when duty_ns_start AND duty_ns_end are both set (as buildWindow's source 'explicit' in the Store Shifts code).
--     A store/shift without a saved window gets NO late_start row (no fallback time).
--   * incident_date for late_start is the Manila date of the Start; incident_at stays the sound-off instant.
--   * Midnight wrap: diff = Start minute-of-day - saved-start minute-of-day, normalised into (-720, 720] by +-1440. So a night start saved
--     at 18:00 and a Start at 00:40 next day is 6 h 40 min late, and a saved 00:00 with a Start at 23:55 is 5 minutes early.
--   * A soft-deleted Start (deleted_at set) raises nothing, and neither does an SA-backfilled Start: the backfill writer stamps it at exactly
--     12:00:00 Manila time as a date anchor, not a real filing time (the same timestamp isNoonPhtAnchor in lib/datetime/pht.ts refuses; the
--     DTR panel's minutesAfterShiftStart uses the same rule and the same wrap).
-- Same columns, order and types as before (CREATE OR REPLACE VIEW).
-- security_invoker and the grants (authenticated SELECT only, anon nothing) are re-asserted and checked below. The function near the end
-- of 20261109100001 (non_compliance_earliest) takes least(UTC date, PHT date) for late starts: still correct (conservative), left alone.
--
-- SAFETY STOP (action keys). A late_start row is keyed late_start:<guard>:<incident_date>, and the date moves from the UTC date to the
-- Manila date. An existing reason / for-discipline / approved action keyed by the old UTC date would therefore detach from its incident or
-- attach to another day, and no rule can tell those cases apart safely. There were none when this was written, so this migration does not
-- try to move keys: it REFUSES. deviation_actions is ALWAYS locked (SHARE) first, so an in-flight record_deviation_action insert cannot slip
-- past the check, and an EXACT fingerprint of the late_start-keyed rows is computed under that lock: '<count>:<md5>', where md5 is taken over
-- string_agg of one line per row, ORDER BY id: id | deviation_key | action_type | guard_id | detachment_id | submitted_at (UTC ISO text).
-- No such rows: the migration continues. Otherwise it aborts the whole migration (nothing is changed) unless the session setting
-- app.late_start_actions_reviewed equals that exact fingerprint. Path: review the actions (re-date by hand where needed), then re-run this
-- migration in a session with SET app.late_start_actions_reviewed = '<fingerprint from the refusal message>'. Any insert, delete or edit of
-- those rows (including a re-dated key) since the review changes the fingerprint and refuses again, so nothing slips through.
-- COUNT. late_start_unchecked_store_count() backs the "Late start is not checked at N stores" note with one scoped count (it replaces a TS
-- download of every Start).
--
-- RELEASE: owner go before it reaches prod (auto-apply on merge when enabled). BACKOUT: re-apply the late_start branch of 20261109100001.

-- Safety stop: refuse rather than guess. Matches on the key column (not deviation_kind), the same key format the view builds.
-- Passes only with no late_start rows, or a reviewed fingerprint that still matches the locked table (see SAFETY STOP above).
DO $guard$
DECLARE
  v_n  bigint;
  v_fp text;
BEGIN
  -- Blocks concurrent inserts/updates until this transaction commits, so an uncommitted record_deviation_action insert cannot be missed.
  LOCK TABLE public.deviation_actions IN SHARE MODE;
  -- Exact fingerprint: count + md5 of every late_start-keyed row (id, key, action type, guard, detachment, submitted_at as UTC ISO text).
  SELECT count(*),
         count(*)::text || ':' || coalesce(md5(string_agg(
           format('%s|%s|%s|%s|%s|%s', a.id, a.deviation_key, a.action_type, a.guard_id, a.detachment_id,
                  to_char(a.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),
           E'\n' ORDER BY a.id)), 'none')
    INTO v_n, v_fp
    FROM public.deviation_actions a WHERE starts_with(a.deviation_key, 'late_start:');
  IF v_n = 0 THEN
    RETURN;
  END IF;
  IF coalesce(current_setting('app.late_start_actions_reviewed', true), '') = v_fp THEN
    RETURN;
  END IF;
  RAISE EXCEPTION 'late_start action(s) exist (fingerprint %); they are keyed by the old UTC date. Review them, then re-run this migration in a session with SET app.late_start_actions_reviewed = ''%''. Any insert, delete or edit of those rows since the review changes the fingerprint and refuses again.', v_fp, v_fp;
END
$guard$;

CREATE OR REPLACE VIEW public.v_dtr_noncompliance_incidents AS
 SELECT d.guard_id,
    d.detachment_id,
    d.work_date AS incident_date,
    'missing_start'::text AS incident_type,
    NULL::timestamp with time zone AS incident_at,
    d.shift,
    d.id AS source_id
   FROM dtr_entries d
  WHERE d.status = 'present'::text AND d.time_in IS NULL AND d.time_out IS NOT NULL
UNION ALL
 SELECT d.guard_id,
    d.detachment_id,
    d.work_date AS incident_date,
    'missing_end'::text AS incident_type,
    NULL::timestamp with time zone AS incident_at,
    d.shift,
    d.id AS source_id
   FROM dtr_entries d
  WHERE d.status = 'present'::text AND d.time_in IS NOT NULL AND d.time_out IS NULL
    AND d.work_date < (now() AT TIME ZONE 'Asia/Manila')::date
UNION ALL
 SELECT d.guard_id,
    d.detachment_id,
    d.work_date AS incident_date,
    'sa_corrected_no_soundoff'::text AS incident_type,
    NULL::timestamp with time zone AS incident_at,
    d.shift,
    d.id AS source_id
   FROM dtr_entries d
  WHERE d.edit_reason_code = 'no_soundoff_submitted'::text
UNION ALL
 SELECT s.guard_id,
    s.detachment_id,
    (s.submitted_at AT TIME ZONE 'Asia/Manila')::date AS incident_date,
    'late_start'::text AS incident_type,
    s.submitted_at AS incident_at,
    s.shift,
    s.id AS source_id
   FROM guard_soundoffs s
     JOIN detachments d ON d.id = s.detachment_id
  WHERE s.type = 'start'::text
    AND s.deleted_at IS NULL
    AND (s.submitted_at AT TIME ZONE 'Asia/Manila')::time <> TIME '12:00:00'
    AND ((s.shift = 'DS'::text AND d.duty_ds_start IS NOT NULL AND d.duty_ds_end IS NOT NULL
         AND (((((EXTRACT(hour FROM (s.submitted_at AT TIME ZONE 'Asia/Manila'))::int * 60
                + EXTRACT(minute FROM (s.submitted_at AT TIME ZONE 'Asia/Manila'))::int
                - (EXTRACT(hour FROM d.duty_ds_start)::int * 60 + EXTRACT(minute FROM d.duty_ds_start)::int) + 719) % 1440) + 1440) % 1440) - 719) > 15)
      OR (s.shift = 'NS'::text AND d.duty_ns_start IS NOT NULL AND d.duty_ns_end IS NOT NULL
         AND (((((EXTRACT(hour FROM (s.submitted_at AT TIME ZONE 'Asia/Manila'))::int * 60
                + EXTRACT(minute FROM (s.submitted_at AT TIME ZONE 'Asia/Manila'))::int
                - (EXTRACT(hour FROM d.duty_ns_start)::int * 60 + EXTRACT(minute FROM d.duty_ns_start)::int) + 719) % 1440) + 1440) % 1440) - 719) > 15))
UNION ALL
 SELECT d.guard_id,
    d.detachment_id,
    d.work_date AS incident_date,
    'missed_day_off_soundoff'::text AS incident_type,
    NULL::timestamp with time zone AS incident_at,
    d.shift,
    d.id AS source_id
   FROM dtr_entries d
     LEFT JOIN guard_soundoffs s
       ON s.guard_id = d.guard_id
      AND s.submitted_at::date = d.work_date
      AND s.type = 'day_off'::text
  WHERE d.status = 'day_off'::text AND s.id IS NULL;

ALTER VIEW public.v_dtr_noncompliance_incidents SET (security_invoker = true);

-- ---------------------------------------------------------------------------
-- The note's store count: stores in the scope with NO saved window (start AND end) on a shift that has a live Start in the period.
-- SECURITY INVOKER: counts what the viewer's RLS shows, as the table reads it replaces. Period dates are Manila days.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.late_start_unchecked_store_count(p_detachment_ids uuid[], p_period_start date, p_period_end date)
 RETURNS integer
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  SELECT count(*)::int
    FROM public.detachments d
   WHERE d.id = ANY (p_detachment_ids)
     AND ((NOT (d.duty_ds_start IS NOT NULL AND d.duty_ds_end IS NOT NULL)
           AND EXISTS (SELECT 1 FROM public.guard_soundoffs s
                        WHERE s.detachment_id = d.id AND s.type = 'start' AND s.shift = 'DS' AND s.deleted_at IS NULL
                          AND s.submitted_at >= (p_period_start::timestamp AT TIME ZONE 'Asia/Manila')
                          AND s.submitted_at <  ((p_period_end + 1)::timestamp AT TIME ZONE 'Asia/Manila')))
       OR (NOT (d.duty_ns_start IS NOT NULL AND d.duty_ns_end IS NOT NULL)
           AND EXISTS (SELECT 1 FROM public.guard_soundoffs s
                        WHERE s.detachment_id = d.id AND s.type = 'start' AND s.shift = 'NS' AND s.deleted_at IS NULL
                          AND s.submitted_at >= (p_period_start::timestamp AT TIME ZONE 'Asia/Manila')
                          AND s.submitted_at <  ((p_period_end + 1)::timestamp AT TIME ZONE 'Asia/Manila'))));
$function$;

-- definer-grant-ok: INVOKER, not DEFINER; the revoke/grant is the explicit grant h28 asks for (authenticated only, anon nothing).
REVOKE EXECUTE ON FUNCTION public.late_start_unchecked_store_count(uuid[], date, date) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.late_start_unchecked_store_count(uuid[], date, date) TO authenticated;

DO $verify$
DECLARE
  v_opts  text[];
  v_last  text;
  v_def   text;
BEGIN
  SELECT c.reloptions INTO v_opts FROM pg_class c WHERE c.oid = 'public.v_dtr_noncompliance_incidents'::regclass;
  IF NOT (coalesce(v_opts, '{}') @> ARRAY['security_invoker=true']) THEN
    RAISE EXCEPTION 'v_dtr_noncompliance_incidents lost security_invoker = true';
  END IF;
  IF has_table_privilege('anon', 'public.v_dtr_noncompliance_incidents', 'select')
     OR NOT has_table_privilege('authenticated', 'public.v_dtr_noncompliance_incidents', 'select') THEN
    RAISE EXCEPTION 'v_dtr_noncompliance_incidents grants changed (authenticated SELECT only, anon nothing)';
  END IF;
  SELECT a.attname::text INTO v_last FROM pg_attribute a
   WHERE a.attrelid = 'public.v_dtr_noncompliance_incidents'::regclass AND a.attnum > 0 AND NOT a.attisdropped
   ORDER BY a.attnum DESC LIMIT 1;
  IF v_last IS DISTINCT FROM 'source_id' THEN
    RAISE EXCEPTION 'v_dtr_noncompliance_incidents: source_id must be the last column (found %)', v_last;
  END IF;
  v_def := pg_get_viewdef('public.v_dtr_noncompliance_incidents'::regclass);
  IF v_def NOT LIKE '%duty_ds_start%' OR v_def NOT LIKE '%duty_ns_start%' THEN
    RAISE EXCEPTION 'v_dtr_noncompliance_incidents: the late_start branch does not read the saved shift starts';
  END IF;

  IF has_function_privilege('anon', 'public.late_start_unchecked_store_count(uuid[], date, date)', 'execute')
     OR NOT has_function_privilege('authenticated', 'public.late_start_unchecked_store_count(uuid[], date, date)', 'execute') THEN
    RAISE EXCEPTION 'late_start_unchecked_store_count grants changed (authenticated only, anon nothing)';
  END IF;

  RAISE NOTICE 'v_dtr_noncompliance_incidents: late_start judged in Manila time against the saved shift start; security_invoker + grants intact';
END
$verify$;
