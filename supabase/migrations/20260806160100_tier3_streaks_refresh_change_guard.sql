-- Tier 3 item 12: refresh-consecutive-streaks pg_cron refreshes the full
-- matview every 5 minutes around the clock (1.76M ms in the June 15-Aug 6
-- stats window) even when nothing changed. Keep the */5 cadence (the
-- cron-health registry pins it) but skip the refresh when neither source
-- table of v_dtr_consecutive_streaks (dtr_entries, guard_movement_reports)
-- has been written since the last refresh. Signature = cumulative write
-- counters from pg_stat_user_tables (no table scan; a counter reset changes
-- the signature, which safely forces a refresh rather than skipping one).
-- The signature is computed BEFORE the refresh, so writes landing mid-refresh
-- change the next signature and cost one redundant refresh, never a skipped
-- one. Watermark lives in app_settings, the established internal K/V store.
-- Rewritten from the live pg_get_functiondef (2026-08-06); SECURITY DEFINER
-- and search_path preserved.

CREATE OR REPLACE FUNCTION public.refresh_consecutive_streaks()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_sig  text;
  v_prev text;
BEGIN
  SELECT string_agg(relname || ':' || n_tup_ins || '/' || n_tup_upd || '/' || n_tup_del,
                    ',' ORDER BY relname)
    INTO v_sig
    FROM pg_stat_user_tables
   WHERE schemaname = 'public'
     AND relname IN ('dtr_entries', 'guard_movement_reports');

  SELECT value INTO v_prev
    FROM app_settings
   WHERE key = 'matview_refresh.v_dtr_consecutive_streaks';

  IF v_prev IS NOT NULL AND v_prev = v_sig THEN
    RETURN;  -- no source-table writes since the last refresh
  END IF;

  REFRESH MATERIALIZED VIEW CONCURRENTLY public.v_dtr_consecutive_streaks;

  INSERT INTO app_settings (key, value, updated_at)
  VALUES ('matview_refresh.v_dtr_consecutive_streaks', v_sig, now())
  ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now();
END;
$function$;
