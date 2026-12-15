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
-- ACTION KEYS. A late_start row is keyed late_start:<guard>:<incident_date>, and the date moved from the UTC date to the Manila date, so an
-- existing reason / for-discipline / approved action would attach to the wrong day. rekey_late_start_actions() (below, run once here) is
-- conservative: it moves the key late_start:<guard>:<D> at a store to the Manila date D' ONLY when ALL hold:
--   1. exactly ONE Start of that guard at that store (live OR trashed, filed before or after the actions) matches the OLD view's predicate on
--      the UTC date D (DS after 08:30 UTC, NS after 20:30 UTC; the old view had no deleted filter);
--   2. that one Start is live (the new view drops trashed Starts, so a trashed one has no incident to attach to);
--   3. it was submitted no later than the EARLIEST action on the key (the move takes every action on the key along);
--   4. its Manila date D' differs from D, and no action at that store already uses the D' key.
-- Anything else is left alone and only counted in a NOTICE. A no-op on an empty table. It runs ONCE: a marker comment on the function makes
-- every later call return 0 and move nothing (a replay would otherwise shift an already corrected action one more day).
-- COUNT. late_start_unchecked_store_count() backs the "Late start is not checked at N stores" note with one scoped count (it replaces a TS
-- download of every Start).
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
-- Re-key existing late_start actions from the UTC date to the Manila date.
-- Owner-run only (no grant to any API role): called once below, and by the pgTAP proof.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rekey_late_start_actions()
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  r        record;
  v_moved  int := 0;
  v_left   int := 0;
BEGIN
  IF pg_catalog.obj_description('public.rekey_late_start_actions()'::regprocedure, 'pg_proc') = 'ran once: late_start keys re-dated to Manila' THEN
    RETURN 0;
  END IF;
  -- Newest date first, so a chain (a key moving onto a date whose own key is moving on) resolves forward.
  -- n_match counts EVERY Start (live or trashed, filed before or after the actions) of that guard at that store that the OLD view's predicate
  -- could have flagged on the UTC date of the key, the old view having had no deleted_at filter.
  FOR r IN
    SELECT k.guard_id, k.detachment_id, k.deviation_key, k.old_d, k.first_action_at,
           count(s.id)::int AS n_match,
           coalesce(bool_and(s.deleted_at IS NULL), false) AS start_live,
           max(s.submitted_at) AS start_at,
           max((s.submitted_at AT TIME ZONE 'Asia/Manila')::date) AS new_d
      FROM (SELECT a.guard_id, a.detachment_id, a.deviation_key,
                   substring(a.deviation_key from '([0-9]{4}-[0-9]{2}-[0-9]{2})$')::date AS old_d,
                   min(a.submitted_at) AS first_action_at
              FROM public.deviation_actions a
             WHERE a.guard_id IS NOT NULL AND a.detachment_id IS NOT NULL
               AND a.deviation_key ~ ('^late_start:' || a.guard_id::text || ':[0-9]{4}-[0-9]{2}-[0-9]{2}$')
             GROUP BY a.guard_id, a.detachment_id, a.deviation_key) k
      LEFT JOIN public.guard_soundoffs s
        ON s.guard_id = k.guard_id AND s.detachment_id = k.detachment_id
       AND s.type = 'start'
       AND (s.submitted_at AT TIME ZONE 'UTC')::date = k.old_d
       -- the OLD view's predicate, on the UTC clock it ran under
       AND ((s.shift = 'DS' AND (EXTRACT(hour FROM (s.submitted_at AT TIME ZONE 'UTC'))::int * 60
                                 + EXTRACT(minute FROM (s.submitted_at AT TIME ZONE 'UTC'))::int) > 510)
         OR (s.shift = 'NS' AND (EXTRACT(hour FROM (s.submitted_at AT TIME ZONE 'UTC'))::int * 60
                                 + EXTRACT(minute FROM (s.submitted_at AT TIME ZONE 'UTC'))::int) > 1230))
     GROUP BY k.guard_id, k.detachment_id, k.deviation_key, k.old_d, k.first_action_at
     ORDER BY k.old_d DESC, k.guard_id, k.detachment_id
  LOOP
    -- The move rule is deliberately strict: leaving a key alone is always safe, a wrong move attaches an action to another incident.
    IF r.n_match = 1 AND r.start_live AND r.start_at <= r.first_action_at AND r.new_d <> r.old_d AND NOT EXISTS (
         SELECT 1 FROM public.deviation_actions a
          WHERE a.deviation_key = 'late_start:' || r.guard_id::text || ':' || to_char(r.new_d, 'YYYY-MM-DD')
            AND a.detachment_id = r.detachment_id) THEN
      UPDATE public.deviation_actions a
         SET deviation_key = 'late_start:' || r.guard_id::text || ':' || to_char(r.new_d, 'YYYY-MM-DD')
       WHERE a.deviation_key = r.deviation_key AND a.detachment_id = r.detachment_id
         AND a.guard_id = r.guard_id;
      v_moved := v_moved + 1;
    ELSE
      v_left := v_left + 1;
    END IF;
  END LOOP;
  COMMENT ON FUNCTION public.rekey_late_start_actions() IS 'ran once: late_start keys re-dated to Manila';
  RAISE NOTICE 'late_start action keys: % re-keyed to the Manila date, % left as is', v_moved, v_left;
  RETURN v_moved;
END
$function$;

REVOKE EXECUTE ON FUNCTION public.rekey_late_start_actions() FROM PUBLIC, anon, authenticated, service_role;
SELECT public.rekey_late_start_actions();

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
     OR NOT has_function_privilege('authenticated', 'public.late_start_unchecked_store_count(uuid[], date, date)', 'execute')
     OR has_function_privilege('authenticated', 'public.rekey_late_start_actions()', 'execute') THEN
    RAISE EXCEPTION 'late_start helper grants changed (count: authenticated only; re-key: nobody)';
  END IF;

  RAISE NOTICE 'v_dtr_noncompliance_incidents: late_start judged in Manila time against the saved shift start; security_invoker + grants intact';
END
$verify$;
