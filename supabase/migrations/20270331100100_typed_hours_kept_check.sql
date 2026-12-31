-- supabase/migrations/20270331100100_typed_hours_kept_check.sql
-- #676, second step: the check that no refusal in the OLD log format is left over. Apply it AFTER 20270331100000, as its own transaction. It changes no data and no function.
--
-- WHY A SECOND FILE: a refusal that was already running while 20270331100000 was applied finishes with the old dtr_log_soundoff_refusal() (raw clock hours, raw updated_at). It can commit its line after
-- that file's own check, and the new logger would not recognise the line as the same refusal: it would log a repeat a second time. Only a later transaction can see such a line.
-- HOW: a refusal owns a transaction id before it reaches the logger (its sound-off or its record is already written or locked), so once every transaction older than this one has ended, every old-format
-- line is visible and no new one can come. The wait takes no lock, so it holds up nobody.
-- WHAT STOPS IT: a refusal logged on a hand-edited record that still stands as it was logged (same updated_at), but whose time or hours are not what the new logger would compare. A line on a record
-- that was written since cannot be repeated, so it does not count. A line in the new format whose record is hand-edited again before this file runs can stop it too: harmless, look and retry.
--
-- PRE-CHECK on production before applying: 20270331100000 is live, and no old transaction is still open:
--   select pid, now() - xact_start as age, state from pg_stat_activity where backend_xid is not null and xact_start < now() - interval '20 seconds';   -- expected: no rows
-- ROLLBACK: none, nothing is changed.

DO $drain$
DECLARE
  v_me    xid8 := pg_current_xact_id();
  v_tries integer := 0;
  v_count bigint;
BEGIN
  -- the oldest running transaction is this one = all older ones have ended (each test takes a new snapshot)
  WHILE pg_snapshot_xmin(pg_current_snapshot()) < v_me LOOP
    v_tries := v_tries + 1;
    IF v_tries > 300 THEN
      RAISE EXCEPTION '#676 check stopped, nothing changed: a transaction older than this one was still open after 30 seconds. Retry when it has ended.';
    END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;

  SELECT count(*) INTO v_count
    FROM public.dtr_source_conflicts c
    JOIN public.dtr_entries d ON d.guard_id = c.guard_id AND d.work_date = c.work_date
   WHERE c.to_source = 'soundoff' AND c.resolution = 'kept_prior' AND c.was_manually_edited
     AND d.manually_edited_at IS NOT NULL
     AND c.prior_updated_at IS NOT DISTINCT FROM d.updated_at
     AND (c.prior_updated_at IS DISTINCT FROM GREATEST(d.updated_at, d.manually_edited_at)
          OR c.prior_hours_worked IS DISTINCT FROM CASE WHEN d.source = 'dar' THEN d.hours_worked ELSE COALESCE(d.hours_rendered, d.hours_worked) END);
  IF v_count > 0 THEN
    RAISE EXCEPTION '#676 check stopped, nothing changed: % refused sound-off line(s) on hand-edited DTR records are in the old log format. 20270331100000 stays live; look at those rows.', v_count;
  END IF;
END $drain$;
