-- pipeline: apply-after-deploy
-- Column grants of public.detachments and public.clients: logins read the columns the screens need; contact details are read by the server.
--
--   detachments   112 columns open to logins; closed: the client's recipient list and contact person, the site's phone and
--                 e-mail, the DMC signatory, the franchise owner
--   clients       17 columns open to logins; closed: the recipient, copy and blind-copy lists, the DMC portal e-mail and signatory
--   ci_detachments_with_recipient()  new: the ids of the sites that have a recipient of their own or through their client; ids only
--   ci_stats(jsonb)                  has_recipient comes from that function; edited in place, nothing else in the body changes
--   detachments_pool_integrity()     reads the parent's six columns it checks instead of the whole row
--
-- The service role keeps every column. Insert, update and delete grants and all row rules are unchanged; no data change.
-- A column added to either table later is closed to logins until a migration opens it. The app side of the list is TABLES in
-- scripts/check-private-column-reads.mjs.
-- APPLY: only after the deploy that carries the matching application code is live.
-- LOCKS: no table lock is asked for; lock_timeout is 2 s and the transaction is capped at 20 s. A time-out applies nothing.
-- Proof: supabase/tests/rls_site_company_contact_columns.test.sql.
--
-- BACKOUT: run the block below FIRST, then revert the application code.
-- backout begins
-- DO $backout$
-- BEGIN
--   PERFORM set_config('lock_timeout', '2s', true);
--   PERFORM set_config('transaction_timeout', '20s', true);
--   GRANT SELECT ON public.detachments TO authenticated;
--   GRANT SELECT ON public.clients TO authenticated;
-- END $backout$;
-- backout ends
-- The three functions stay as this file leaves them: they work under either grant state.

DO $unit$
DECLARE
  v_open_detachments constant text[] := ARRAY[
    'id', 'name', 'status', 'area', 'city', 'client_id', 'batch_id', 'ds_count', 'ns_count', 'out_count',
    'augment_count', 'reliever_ratio', 'auth_ds_mon', 'auth_ds_tue', 'auth_ds_wed', 'auth_ds_thu', 'auth_ds_fri',
    'auth_ds_sat', 'auth_ds_sun', 'auth_ns_mon', 'auth_ns_tue', 'auth_ns_wed', 'auth_ns_thu', 'auth_ns_fri',
    'auth_ns_sat', 'auth_ns_sun', 'red_ds_mon', 'red_ds_tue', 'red_ds_wed', 'red_ds_thu', 'red_ds_fri', 'red_ds_sat',
    'red_ds_sun', 'red_ns_mon', 'red_ns_tue', 'red_ns_wed', 'red_ns_thu', 'red_ns_fri', 'red_ns_sat', 'red_ns_sun',
    'height_req', 'education_req', 'uniform_type', 'iot_required', 'additional_req', 'ojt_days',
    'final_interview_done', 'remarks', 'created_at', 'detachment_id', 'address_1', 'address_2', 'photo_url',
    'shift_cutoff_time', 'start_date', 'end_date', 'map_embed_url', 'store_type', 'store_group', 'store_code',
    'has_parking', 'has_cctv', 'has_alarm', 'sa_name_raw', 'duty_time_ds', 'duty_time_ns', 'duty_hrs_override',
    'duty_ds_start', 'duty_ds_end', 'duty_ns_start', 'duty_ns_end', 'allows_consecutive_do', 'timekeeping_mode',
    'md_bdo_pattern', 'dar_submit_deadline_minutes', 'relief_travel_buffer_minutes', 'dc_day_off', 'adc_day_off',
    'supervisor_day_off', 'is_dar_enabled', 'dar_enabled_at', 'dar_enabled_by_user_id', 'is_arrival_soundoff_enabled',
    'arrival_grace_minutes', 'arrival_reminder_minutes', 'arrival_escalation_tier1_minutes',
    'arrival_escalation_tier2_minutes', 'latitude', 'longitude', 'geocode_precision', 'geocode_source', 'geocoded_at',
    'geocode_stale', 'geocode_query', 'drift_reconciled_at', 'drift_reconciled_by', 'ddo_shift_hours',
    'ddo_email_paused', 'ddo_auto_email_enabled', 'ddo_email_day', 'promotion_order_date', 'min_years_experience',
    'dtr_filing_start_date', 'dtr_filing_start_source', 'dar_owns_hours_from', 'parent_detachment_id',
    'is_main_office', 'ppe_exposed', 'ojt_allowance', 'lady_guard_required', 'lg_height_req', 'final_interview_by'];
  v_open_clients constant text[] := ARRAY[
    'id', 'name', 'created_at', 'is_dmc_enabled', 'signature_mode', 'logo_url', 'logo_public', 'partner_since',
    'sectors', 'ddo_email_paused', 'ddo_auto_email_enabled', 'ddo_email_day', 'gapless_store_groups', 'client_number',
    'client_group_id', 'uirs_required', 'uirs_required_since'];
  v_problems text[] := '{}';
  v_probe    text[] := '{}';
  v_writes   text[] := '{}';
  v_rec      record;
  v_col      record;
  v_open     text[];
  v_extra    text;
  v_missing  text;
  v_state    text;
  v_src      text;
  v_out      text;
  v_fn       record;
  v_role     constant text := current_setting('role');
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('transaction_timeout', '20s', true);
  PERFORM set_config('search_path', 'public, pg_temp', true);

  -- The write grants as they are before this file, compared at the end.
  SELECT array_agg(format('%s %s %s', t.tbl, p.priv, has_table_privilege('authenticated', format('public.%I', t.tbl), p.priv))
                   ORDER BY t.tbl, p.priv)
    INTO v_writes
    FROM unnest(ARRAY['detachments', 'clients']) AS t(tbl)
   CROSS JOIN unnest(ARRAY['INSERT', 'UPDATE', 'DELETE']) AS p(priv);

  -- 1. Which sites have a recipient of their own or through their client. Ids only. The definer's rights are for the two
  -- recipient columns; a signed-in request is answered only for an active account, as the two tables' read rules do. A
  -- request with no claims is judged by the session's role, so that only a plain database session or the service role passes.
  CREATE OR REPLACE FUNCTION public.ci_detachments_with_recipient()
   RETURNS SETOF uuid
   LANGUAGE sql
   STABLE
   SECURITY DEFINER
   SET search_path TO 'public', 'pg_temp'
  AS $function$
    select d.id
      from public.detachments d
      left join public.clients cl on cl.id = d.client_id
     where (coalesce(array_length(d.client_email_recipients, 1), 0) > 0
            or coalesce(array_length(cl.client_email_recipients, 1), 0) > 0)
       and (coalesce((select auth.role()), current_setting('role')) in ('none', 'service_role')
            or (select public.is_active_user()));
  $function$;
  REVOKE EXECUTE ON FUNCTION public.ci_detachments_with_recipient() FROM PUBLIC, anon;
  GRANT EXECUTE ON FUNCTION public.ci_detachments_with_recipient() TO authenticated, service_role;

  -- 2. ci_stats: edit the LIVE body where it read the two columns (pattern: 20260915160000). No whole-body pin.
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = to_regprocedure('public.ci_stats(jsonb)');
  IF v_src IS NULL THEN
    RAISE EXCEPTION 'ci_stats(jsonb) does not exist; this file edits it';
  END IF;
  IF position('ci_detachments_with_recipient' IN v_src) > 0 THEN
    RAISE NOTICE 'ci_stats already reads ci_detachments_with_recipient(); not edited';
  ELSE
    IF position($anchor$           (coalesce(array_length(d.client_email_recipients, 1), 0) > 0
            or coalesce(array_length(cl.client_email_recipients, 1), 0) > 0) as has_recipient$anchor$ IN v_src) = 0 THEN
      RAISE EXCEPTION 'ci_stats: the has_recipient anchor is not in the live body; regenerate the edit instead of forcing it';
    END IF;
    -- One uncorrelated set, hashed once per call: never one function call per site.
    v_out := replace(v_src,
      $anchor$           (coalesce(array_length(d.client_email_recipients, 1), 0) > 0
            or coalesce(array_length(cl.client_email_recipients, 1), 0) > 0) as has_recipient$anchor$,
      $edit$           d.id in (select public.ci_detachments_with_recipient()) as has_recipient$edit$);
    IF length(v_out) - length(v_src) <> -82 THEN
      RAISE EXCEPTION 'ci_stats: the has_recipient edit changed % characters, expected -82', length(v_out) - length(v_src);
    END IF;
    -- CREATE OR REPLACE replaces the whole proconfig, so both settings are restated.
    EXECUTE $head$CREATE OR REPLACE FUNCTION public.ci_stats(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SECURITY INVOKER
 SET search_path = public
 SET plan_cache_mode = 'force_custom_plan'$head$ || ' AS ' || quote_literal(v_out);
  END IF;

  -- 3. The sub-detachment rules: the same body, reading only the parent's columns it checks (a whole-row read is refused
  -- once a column of the table is closed).
CREATE OR REPLACE FUNCTION public.detachments_pool_integrity()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_today      date := public.detachment_today_pht();
  v_parent     record;
  v_new_live   boolean := NEW.status <> 'terminated' AND (NEW.end_date IS NULL OR NEW.end_date >= v_today);
  v_old_live   boolean;
  v_relevant   boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_relevant := NEW.parent_detachment_id IS DISTINCT FROM OLD.parent_detachment_id
               OR NEW.client_id            IS DISTINCT FROM OLD.client_id
               OR NEW.area                 IS DISTINCT FROM OLD.area
               OR NEW.status               IS DISTINCT FROM OLD.status
               OR NEW.end_date             IS DISTINCT FROM OLD.end_date
               OR NEW.is_main_office       IS DISTINCT FROM OLD.is_main_office;
    IF NOT v_relevant THEN
      RETURN NEW;
    END IF;
    v_old_live := OLD.status <> 'terminated' AND (OLD.end_date IS NULL OR OLD.end_date >= v_today);
  END IF;

  -- (a) NEW is a sub.
  IF NEW.parent_detachment_id IS NOT NULL THEN
    IF NEW.parent_detachment_id = NEW.id THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A detachment can''t be its own main detachment.';
    END IF;
    SELECT parent_detachment_id, is_main_office, client_id, area, status, end_date INTO v_parent
      FROM public.detachments WHERE id = NEW.parent_detachment_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'The chosen main detachment no longer exists.';
    END IF;
    IF v_parent.parent_detachment_id IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The chosen main detachment is itself a sub-detachment — pick its main detachment instead.';
    END IF;
    IF NEW.is_main_office OR v_parent.is_main_office THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The Eaglewatch main office can''t be part of a main/sub group.';
    END IF;
    IF v_parent.client_id IS DISTINCT FROM NEW.client_id OR v_parent.area IS DISTINCT FROM NEW.area THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A sub-detachment must have the same company and area as its main detachment.';
    END IF;
    IF TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM public.detachments c WHERE c.parent_detachment_id = NEW.id) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'This detachment has its own sub-detachments, so it can''t become a sub-detachment.';
    END IF;
    IF v_new_live AND NOT (v_parent.status <> 'terminated' AND (v_parent.end_date IS NULL OR v_parent.end_date >= v_today)) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'A live sub-detachment needs a live main detachment — reactivate the main detachment first, or unlink it.';
    END IF;
  END IF;

  -- (b) NEW is a main (has subs). Only an UPDATE can have subs already.
  IF TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM public.detachments c WHERE c.parent_detachment_id = NEW.id) THEN
    IF NEW.client_id IS DISTINCT FROM OLD.client_id OR NEW.area IS DISTINCT FROM OLD.area THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Unlink this detachment''s sub-detachments before changing its company or area.';
    END IF;
    IF NEW.is_main_office THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The Eaglewatch main office can''t be part of a main/sub group.';
    END IF;
    IF v_old_live AND NOT v_new_live AND EXISTS (
         SELECT 1 FROM public.detachments c
          WHERE c.parent_detachment_id = NEW.id
            AND c.status <> 'terminated' AND (c.end_date IS NULL OR c.end_date >= v_today)) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Terminate or unlink its live sub-detachments before ending this main detachment.';
    END IF;
  END IF;

  RETURN NEW;
END
$function$;

  -- 4. The grants.
  REVOKE SELECT ON public.detachments FROM authenticated;
  GRANT SELECT (
    id, name, status, area, city, client_id, batch_id, ds_count, ns_count, out_count, augment_count, reliever_ratio,
    auth_ds_mon, auth_ds_tue, auth_ds_wed, auth_ds_thu, auth_ds_fri, auth_ds_sat, auth_ds_sun, auth_ns_mon,
    auth_ns_tue, auth_ns_wed, auth_ns_thu, auth_ns_fri, auth_ns_sat, auth_ns_sun, red_ds_mon, red_ds_tue, red_ds_wed,
    red_ds_thu, red_ds_fri, red_ds_sat, red_ds_sun, red_ns_mon, red_ns_tue, red_ns_wed, red_ns_thu, red_ns_fri,
    red_ns_sat, red_ns_sun, height_req, education_req, uniform_type, iot_required, additional_req, ojt_days,
    final_interview_done, remarks, created_at, detachment_id, address_1, address_2, photo_url, shift_cutoff_time,
    start_date, end_date, map_embed_url, store_type, store_group, store_code, has_parking, has_cctv, has_alarm,
    sa_name_raw, duty_time_ds, duty_time_ns, duty_hrs_override, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end,
    allows_consecutive_do, timekeeping_mode, md_bdo_pattern, dar_submit_deadline_minutes, relief_travel_buffer_minutes,
    dc_day_off, adc_day_off, supervisor_day_off, is_dar_enabled, dar_enabled_at, dar_enabled_by_user_id,
    is_arrival_soundoff_enabled, arrival_grace_minutes, arrival_reminder_minutes, arrival_escalation_tier1_minutes,
    arrival_escalation_tier2_minutes, latitude, longitude, geocode_precision, geocode_source, geocoded_at,
    geocode_stale, geocode_query, drift_reconciled_at, drift_reconciled_by, ddo_shift_hours, ddo_email_paused,
    ddo_auto_email_enabled, ddo_email_day, promotion_order_date, min_years_experience, dtr_filing_start_date,
    dtr_filing_start_source, dar_owns_hours_from, parent_detachment_id, is_main_office, ppe_exposed, ojt_allowance,
    lady_guard_required, lg_height_req, final_interview_by
  ) ON public.detachments TO authenticated;

  REVOKE SELECT ON public.clients FROM authenticated;
  GRANT SELECT (
    id, name, created_at, is_dmc_enabled, signature_mode, logo_url, logo_public, partner_since, sectors,
    ddo_email_paused, ddo_auto_email_enabled, ddo_email_day, gapless_store_groups, client_number, client_group_id,
    uirs_required, uirs_required_since
  ) ON public.clients TO authenticated;

  -- 5. Post-conditions, accumulated and raised once.
  FOR v_rec IN
    SELECT t.tbl, format('public.%I', t.tbl)::regclass AS rel
      FROM unnest(ARRAY['detachments', 'clients']) AS t(tbl)
  LOOP
    v_open := CASE v_rec.tbl WHEN 'detachments' THEN v_open_detachments ELSE v_open_clients END;

    -- The columns a login can read are exactly the open list.
    SELECT string_agg(a.attname::text, ' ' ORDER BY a.attname) INTO v_extra
      FROM pg_attribute a
     WHERE a.attrelid = v_rec.rel AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attname::text <> ALL (v_open)
       AND has_column_privilege('authenticated', v_rec.rel, a.attnum, 'SELECT');
    SELECT string_agg(o.col, ' ' ORDER BY o.col) INTO v_missing
      FROM unnest(v_open) AS o(col)
      LEFT JOIN pg_attribute a ON a.attrelid = v_rec.rel AND a.attname = o.col AND a.attnum > 0 AND NOT a.attisdropped
     WHERE a.attnum IS NULL OR NOT has_column_privilege('authenticated', v_rec.rel, a.attnum, 'SELECT');
    IF v_extra IS NOT NULL THEN
      v_problems := v_problems || format('%s: a login still reads %s', v_rec.rel, v_extra);
    END IF;
    IF v_missing IS NOT NULL THEN
      v_problems := v_problems || format('%s: a login does not read %s', v_rec.rel, v_missing);
    END IF;
    IF has_table_privilege('authenticated', v_rec.rel, 'SELECT') THEN
      v_problems := v_problems || format('%s: a table-wide SELECT is left for authenticated', v_rec.rel);
    END IF;

    IF has_table_privilege('anon', v_rec.rel, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_any_column_privilege('anon', v_rec.rel, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
      v_problems := v_problems || format('%s: anon holds a privilege', v_rec.rel);
    END IF;

    SELECT string_agg(a.attname::text, ' ' ORDER BY a.attname) INTO v_missing
      FROM pg_attribute a
     WHERE a.attrelid = v_rec.rel AND a.attnum > 0 AND NOT a.attisdropped
       AND NOT has_column_privilege('service_role', v_rec.rel, a.attnum, 'SELECT');
    IF v_missing IS NOT NULL THEN
      v_problems := v_problems || format('%s: the service role does not read %s', v_rec.rel, v_missing);
    END IF;

    IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = v_rec.rel) THEN
      v_problems := v_problems || format('%s: row level security is off', v_rec.rel);
    END IF;

    -- A rule of any command, on any table, that names a closed column would refuse its whole command.
    FOR v_col IN
      SELECT DISTINCT p.polrelid::regclass::text AS tbl, p.polname::text AS pol, a.attname::text AS col
        FROM pg_depend d
        JOIN pg_policy p ON p.oid = d.objid AND d.classid = 'pg_policy'::regclass
        JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
       WHERE d.refclassid = 'pg_class'::regclass AND d.refobjid = v_rec.rel AND d.refobjsubid > 0
         AND a.attname::text <> ALL (v_open)
       ORDER BY 1, 2, 3
    LOOP
      v_problems := v_problems || format('policy %s on %s names %s.%s', v_col.pol, v_col.tbl, v_rec.rel, v_col.col);
    END LOOP;

    -- A view that names a closed column goes dark (caller rights) or is not reached by the revoke (owner rights).
    -- Accepted only when no login and no visitor can select any of its columns.
    FOR v_col IN
      SELECT DISTINCT v.oid::regclass::text AS vw, a.attname::text AS col
        FROM pg_depend d
        JOIN pg_rewrite r ON r.oid = d.objid AND d.classid = 'pg_rewrite'::regclass
        JOIN pg_class v ON v.oid = r.ev_class
        JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
       WHERE d.refclassid = 'pg_class'::regclass AND d.refobjid = v_rec.rel AND d.refobjsubid > 0
         AND v.oid <> v_rec.rel
         AND a.attname::text <> ALL (v_open)
         AND (has_any_column_privilege('authenticated', v.oid, 'SELECT') OR has_any_column_privilege('anon', v.oid, 'SELECT'))
       ORDER BY 1, 2
    LOOP
      v_problems := v_problems || format('view %s names %s.%s and a session role can select from it', v_col.vw, v_rec.rel, v_col.col);
    END LOOP;

    -- One real read per column as a login. Results are kept in v_probe, because the role is back before they are judged.
    -- The handler hides nothing: every code other than the expected one, a lock time-out included, is listed and stops the file.
    FOR v_col IN
      SELECT a.attname::text AS col FROM pg_attribute a
       WHERE a.attrelid = v_rec.rel AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum
    LOOP
      v_state := 'answered';
      PERFORM set_config('role', 'authenticated', true);
      BEGIN
        EXECUTE format('SELECT %I FROM %s LIMIT 1', v_col.col, v_rec.rel);
      EXCEPTION WHEN OTHERS THEN
        v_state := SQLSTATE;
      END;
      PERFORM set_config('role', v_role, true);
      IF v_state <> (CASE WHEN v_col.col = ANY (v_open) THEN 'answered' ELSE '42501' END) THEN
        v_probe := v_probe || format('%s.%s: a read as authenticated gave %s', v_rec.rel, v_col.col, v_state);
      END IF;
    END LOOP;
  END LOOP;
  v_problems := v_problems || v_probe;

  IF v_writes IS DISTINCT FROM (
       SELECT array_agg(format('%s %s %s', t.tbl, p.priv, has_table_privilege('authenticated', format('public.%I', t.tbl), p.priv))
                        ORDER BY t.tbl, p.priv)
         FROM unnest(ARRAY['detachments', 'clients']) AS t(tbl)
        CROSS JOIN unnest(ARRAY['INSERT', 'UPDATE', 'DELETE']) AS p(priv)) THEN
    v_problems := v_problems || format('a write grant of authenticated changed; before: %s', array_to_string(v_writes, ', '));
  END IF;

  -- The three functions.
  SELECT p.prosecdef, p.proretset, p.provolatile, p.proconfig, p.prorettype INTO v_fn
    FROM pg_proc p WHERE p.oid = 'public.ci_detachments_with_recipient()'::regprocedure;
  IF NOT v_fn.prosecdef OR NOT v_fn.proretset OR v_fn.provolatile <> 's' OR v_fn.prorettype <> 'uuid'::regtype
     OR v_fn.proconfig IS NULL OR NOT ('search_path=public, pg_temp' = ANY (v_fn.proconfig))
     OR NOT has_function_privilege('authenticated', 'public.ci_detachments_with_recipient()', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.ci_detachments_with_recipient()', 'EXECUTE')
     OR has_function_privilege('anon', 'public.ci_detachments_with_recipient()', 'EXECUTE') THEN
    v_problems := v_problems || format('ci_detachments_with_recipient() is not as expected');
  END IF;

  SELECT p.prosecdef, p.proconfig, p.prosrc INTO v_fn FROM pg_proc p WHERE p.oid = 'public.ci_stats(jsonb)'::regprocedure;
  IF v_fn.prosecdef OR v_fn.proconfig IS NULL
     OR NOT ('search_path=public' = ANY (v_fn.proconfig))
     OR NOT ('plan_cache_mode=force_custom_plan' = ANY (v_fn.proconfig))
     OR position('client_email_recipients' IN v_fn.prosrc) > 0
     OR position('ci_detachments_with_recipient' IN v_fn.prosrc) = 0
     OR NOT has_function_privilege('authenticated', 'public.ci_stats(jsonb)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.ci_stats(jsonb)', 'EXECUTE') THEN
    v_problems := v_problems || format('ci_stats(jsonb) is not as expected');
  END IF;
  -- A real call as a login: a closed column left anywhere in the statement refuses it, even on an empty window.
  v_state := 'answered';
  PERFORM set_config('role', 'authenticated', true);
  BEGIN
    PERFORM public.ci_stats(jsonb_build_object('from', '1900-01-01', 'to', '1900-01-02', 'by', 'day', 'basis', 'incident',
                                               'keys', jsonb_build_array('delivery', 'meta')));
  EXCEPTION WHEN OTHERS THEN
    v_state := SQLSTATE;
  END;
  PERFORM set_config('role', v_role, true);
  IF v_state <> 'answered' THEN
    v_problems := v_problems || format('ci_stats(jsonb): a call as authenticated gave %s', v_state);
  END IF;

  SELECT p.prosecdef, p.proconfig, p.prosrc INTO v_fn FROM pg_proc p
   WHERE p.oid = 'public.detachments_pool_integrity()'::regprocedure;
  IF v_fn.prosecdef OR v_fn.proconfig IS NULL OR NOT ('search_path=public, pg_temp' = ANY (v_fn.proconfig))
     OR position('ROWTYPE' IN v_fn.prosrc) > 0 OR v_fn.prosrc ~* 'select\s+\*'
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.detachments'::regclass AND NOT t.tgisinternal
                       AND t.tgfoid = 'public.detachments_pool_integrity()'::regprocedure AND t.tgenabled <> 'D') THEN
    v_problems := v_problems || format('detachments_pool_integrity() is not as expected');
  END IF;

  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'site and company columns: nothing applied: %', array_to_string(v_problems, '; ');
  END IF;
END $unit$;

-- Repeated at the top level, where lint:definer-grants and the weekly grant-drift audit read grants; the block above sets them.
REVOKE EXECUTE ON FUNCTION public.ci_detachments_with_recipient() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ci_detachments_with_recipient() TO authenticated, service_role;
