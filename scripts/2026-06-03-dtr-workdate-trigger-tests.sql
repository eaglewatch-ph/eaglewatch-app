-- DTR work_date trigger logic tests. Safe: everything is inside BEGIN…ROLLBACK.
-- RED  = run as-is against the CURRENT (buggy) function  -> expect ERROR.
-- GREEN = paste the migration's CREATE FUNCTION bodies between `BEGIN;` and the
--         DO block (see Step 4) -> expect "ALL TRIGGER TESTS PASSED", no error.
BEGIN;
DO $$
DECLARE
  g  uuid;
  d  uuid;
  ub uuid;
  n  int;
  r  record;
BEGIN
  SELECT id, detachment_id INTO g, d
    FROM public.employees WHERE detachment_id IS NOT NULL LIMIT 1;
  SELECT submitted_by INTO ub FROM public.guard_soundoffs LIMIT 1;

  ----------------------------------------------------------------------------
  -- T1a DS early-morning shift: in 06:05 PHT, out 18:05 PHT, same PHT day.
  ----------------------------------------------------------------------------
  INSERT INTO public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered)
  VALUES (g, ub, d, 'DS', 'start', timestamptz '2099-03-10 06:05:00+08', NULL),
         (g, ub, d, 'DS', 'end',   timestamptz '2099-03-10 18:05:00+08', 12);

  SELECT count(*) INTO n FROM public.dtr_entries
   WHERE guard_id = g AND work_date BETWEEN '2099-03-09' AND '2099-03-11';
  IF n <> 1 THEN RAISE EXCEPTION 'T1a: expected 1 DS row, got %', n; END IF;

  SELECT * INTO r FROM public.dtr_entries WHERE guard_id = g AND work_date = '2099-03-10';
  IF r IS NULL THEN RAISE EXCEPTION 'T1a: no row on the PHT start date 2099-03-10'; END IF;
  IF r.time_in IS NULL OR r.time_out IS NULL THEN RAISE EXCEPTION 'T1a: shift split (in=%, out=%)', r.time_in, r.time_out; END IF;
  IF round(r.hours_worked) <> 12 THEN RAISE EXCEPTION 'T1a: hours_worked=% (want ~12)', r.hours_worked; END IF;

  ----------------------------------------------------------------------------
  -- T1b NS cross-midnight: in 18:00 PHT day1, out 06:00 PHT day2 -> ONE row on day1.
  ----------------------------------------------------------------------------
  INSERT INTO public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered)
  VALUES (g, ub, d, 'NS', 'start', timestamptz '2099-03-12 18:00:00+08', NULL),
         (g, ub, d, 'NS', 'end',   timestamptz '2099-03-13 06:00:00+08', 12);

  SELECT count(*) INTO n FROM public.dtr_entries
   WHERE guard_id = g AND work_date BETWEEN '2099-03-12' AND '2099-03-13';
  IF n <> 1 THEN RAISE EXCEPTION 'T1b: NS split into % rows (want 1)', n; END IF;

  SELECT * INTO r FROM public.dtr_entries WHERE guard_id = g AND work_date = '2099-03-12';
  IF r IS NULL THEN RAISE EXCEPTION 'T1b: NS not anchored to start date 2099-03-12'; END IF;
  IF r.time_in IS NULL OR r.time_out IS NULL THEN RAISE EXCEPTION 'T1b: NS row missing in/out'; END IF;
  IF round(r.hours_worked) <> 12 THEN RAISE EXCEPTION 'T1b: NS hours_worked=% (want ~12)', r.hours_worked; END IF;

  ----------------------------------------------------------------------------
  -- T1c orphan end (no preceding start) -> one row on its own PHT date, in=NULL.
  ----------------------------------------------------------------------------
  INSERT INTO public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered)
  VALUES (g, ub, d, 'DS', 'end', timestamptz '2099-04-01 18:00:00+08', 12);
  SELECT * INTO r FROM public.dtr_entries WHERE guard_id = g AND work_date = '2099-04-01';
  IF r IS NULL THEN RAISE EXCEPTION 'T1c: orphan end produced no row'; END IF;
  IF r.time_in IS NOT NULL THEN RAISE EXCEPTION 'T1c: orphan end should have NULL time_in'; END IF;

  ----------------------------------------------------------------------------
  -- T1d implicit day-off: a worked day then a gap -> no row on the gap day.
  ----------------------------------------------------------------------------
  INSERT INTO public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered)
  VALUES (g, ub, d, 'DS', 'start', timestamptz '2099-05-10 09:00:00+08', NULL),
         (g, ub, d, 'DS', 'end',   timestamptz '2099-05-10 19:00:00+08', 10);
  SELECT count(*) INTO n FROM public.dtr_entries WHERE guard_id = g AND work_date = '2099-05-11';
  IF n <> 0 THEN RAISE EXCEPTION 'T1d: gap day should have no row, got %', n; END IF;

  ----------------------------------------------------------------------------
  -- T1e start-start-end: a forgotten clock-out, then a fresh shift next day.
  --   S1 2099-06-01 08:00 (DS, never clocked out)
  --   S2 2099-06-02 08:00 (DS)
  --   E  2099-06-02 18:00 (DS, 10h)
  -- The end must pair with the MOST RECENT open start (S2, not S1): exercises
  -- ORDER BY submitted_at DESC LIMIT 1 + the NOT EXISTS intervening-end guard.
  -- Expected: 06-01 left open (time_in set, time_out NULL); 06-02 closed
  -- (both set, ~10h). If E wrongly paired with S1, 06-01 would gain a time_out
  -- (~34h) and 06-02 would keep a NULL time_out.
  ----------------------------------------------------------------------------
  INSERT INTO public.guard_soundoffs (guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered)
  VALUES (g, ub, d, 'DS', 'start', timestamptz '2099-06-01 08:00:00+08', NULL),
         (g, ub, d, 'DS', 'start', timestamptz '2099-06-02 08:00:00+08', NULL),
         (g, ub, d, 'DS', 'end',   timestamptz '2099-06-02 18:00:00+08', 10);

  SELECT count(*) INTO n FROM public.dtr_entries
   WHERE guard_id = g AND work_date BETWEEN '2099-06-01' AND '2099-06-02';
  IF n <> 2 THEN RAISE EXCEPTION 'T1e: expected 2 rows (06-01,06-02), got %', n; END IF;

  SELECT * INTO r FROM public.dtr_entries WHERE guard_id = g AND work_date = '2099-06-01';
  IF r IS NULL THEN RAISE EXCEPTION 'T1e: no row on the open-start date 2099-06-01'; END IF;
  IF r.time_in IS NULL THEN RAISE EXCEPTION 'T1e: 06-01 (S1) should keep its time_in'; END IF;
  IF r.time_out IS NOT NULL THEN RAISE EXCEPTION 'T1e: 06-01 (S1) left open but got time_out=% (end wrongly paired with S1?)', r.time_out; END IF;

  SELECT * INTO r FROM public.dtr_entries WHERE guard_id = g AND work_date = '2099-06-02';
  IF r IS NULL THEN RAISE EXCEPTION 'T1e: no row on the most-recent-start date 2099-06-02'; END IF;
  IF r.time_in IS NULL OR r.time_out IS NULL THEN RAISE EXCEPTION 'T1e: 06-02 (S2) should be closed (in=%, out=%)', r.time_in, r.time_out; END IF;
  IF round(r.hours_worked) <> 10 THEN RAISE EXCEPTION 'T1e: 06-02 hours_worked=% (want ~10)', r.hours_worked; END IF;

  RAISE NOTICE 'ALL TRIGGER TESTS PASSED';
END $$;
ROLLBACK;
