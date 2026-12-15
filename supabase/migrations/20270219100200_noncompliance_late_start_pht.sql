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
-- Same columns, order and types as before (CREATE OR REPLACE VIEW). The late_start branch keeps having no deleted_at filter, as before.
-- security_invoker and the grants (authenticated SELECT only, anon nothing) are re-asserted and checked below. The function near the end
-- of 20261109100001 (non_compliance_earliest) takes least(UTC date, PHT date) for late starts: still correct (conservative), left alone.
--
-- RELEASE: owner go before it reaches prod (auto-apply on merge when enabled). BACKOUT: re-apply the late_start branch of 20261109100001.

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

  RAISE NOTICE 'v_dtr_noncompliance_incidents: late_start judged in Manila time against the saved shift start; security_invoker + grants intact';
END
$verify$;
