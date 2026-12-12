-- Neutral barracks occupancy keys (#1455): rename production's 40 sheet-loaded
-- barracks_occupancy rows to room-group + shift keys.
--
-- What it does, in plain words. The 40 rows that 20260819001000 loaded for the
-- Makati barracks carry a `dim` key built from the names of the people who host
-- the rooms. Nothing reads those keys except the stats page, which prints the
-- raw key as the row label. This renames them, in place, to:
--     rooms 1-4, day shift    -> room_1234_ds      (9 rows)
--     rooms 1-4, night shift  -> room_1234_ns      (5 rows)
--     rooms 1, 5-7, day shift   -> room_1567_ds    (6 rows)
--     rooms 1, 5-7, night shift -> room_1567_ns    (20 rows)
-- Values, days and source are untouched.
--
-- Why it matches on lengths and not on the old keys. Writing the old keys here
-- would put those people's names straight back into the repo, which is what
-- this change removes. Each old key is instead recognised by its first ten
-- characters (the room group) plus its exact length. The block insists on
-- exactly 40 matches with exactly those per-key counts, so a stray look-alike
-- key fails it loudly instead of being renamed. (LIKE is not used: `_` is a
-- LIKE wildcard.)
--
-- Why a database replayed from zero is not affected. The edited
-- 20260819001000 now loads the new keys directly, so a fresh replay (CI, local)
-- finds no old-key rows, prints a notice and returns; it also makes a second
-- run on production a no-op.
--
-- Only production's data changes: no new objects, no grants.

DO $rename$
DECLARE
  v_total   integer;
  v_a       integer;
  v_b       integer;
  v_c       integer;
  v_d       integer;
  v_clash   integer;
  v_before  jsonb;
  v_after   jsonb;
  v_updated integer;
BEGIN
  SELECT count(*) INTO v_total
    FROM public.deployment_stat_daily
   WHERE metric_key = 'barracks_occupancy'
     AND source = 'sheet'
     AND ((left(dim, 10) = 'room_1234_' AND length(dim) IN (28, 17))
       OR (left(dim, 10) = 'room_1567_' AND length(dim) IN (16, 15)));

  -- Nothing to rename: not production (or already renamed). Must stay ABOVE
  -- every assertion, or a from-zero replay dies here.
  IF v_total = 0 THEN
    RAISE NOTICE '20261014120000: no target rows — not prod, skipping';
    RETURN;
  END IF;

  SELECT count(*) FILTER (WHERE left(dim, 10) = 'room_1234_' AND length(dim) = 28),
         count(*) FILTER (WHERE left(dim, 10) = 'room_1234_' AND length(dim) = 17),
         count(*) FILTER (WHERE left(dim, 10) = 'room_1567_' AND length(dim) = 16),
         count(*) FILTER (WHERE left(dim, 10) = 'room_1567_' AND length(dim) = 15)
    INTO v_a, v_b, v_c, v_d
    FROM public.deployment_stat_daily
   WHERE metric_key = 'barracks_occupancy'
     AND source = 'sheet';

  IF v_total <> 40 OR v_a <> 9 OR v_b <> 5 OR v_c <> 6 OR v_d <> 20 THEN
    RAISE EXCEPTION '20261014120000: expected 40 target rows (9 / 5 / 6 / 20 per key), found % (% / % / % / %)',
      v_total, v_a, v_b, v_c, v_d;
  END IF;

  SELECT count(*) INTO v_clash
    FROM public.deployment_stat_daily
   WHERE metric_key = 'barracks_occupancy'
     AND dim IN ('room_1234_ds', 'room_1234_ns', 'room_1567_ds', 'room_1567_ns');
  IF v_clash <> 0 THEN
    RAISE EXCEPTION '20261014120000: % barracks_occupancy row(s) already carry one of the new keys — needs a human', v_clash;
  END IF;

  -- Per-day totals of the whole metric, before and after: a rename must not
  -- move a single occupant between days.
  SELECT COALESCE(jsonb_object_agg(day::text, total), '{}'::jsonb) INTO v_before
    FROM (SELECT day, sum(value) AS total
            FROM public.deployment_stat_daily
           WHERE metric_key = 'barracks_occupancy'
           GROUP BY day) s;

  UPDATE public.deployment_stat_daily
     SET dim = CASE
           WHEN left(dim, 10) = 'room_1234_' AND length(dim) = 28 THEN 'room_1234_ds'
           WHEN left(dim, 10) = 'room_1234_' AND length(dim) = 17 THEN 'room_1234_ns'
           WHEN left(dim, 10) = 'room_1567_' AND length(dim) = 16 THEN 'room_1567_ds'
           WHEN left(dim, 10) = 'room_1567_' AND length(dim) = 15 THEN 'room_1567_ns'
         END
   WHERE metric_key = 'barracks_occupancy'
     AND source = 'sheet'
     AND ((left(dim, 10) = 'room_1234_' AND length(dim) IN (28, 17))
       OR (left(dim, 10) = 'room_1567_' AND length(dim) IN (16, 15)));
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> 40 THEN
    RAISE EXCEPTION '20261014120000: renamed % rows, expected 40', v_updated;
  END IF;

  SELECT count(*) FILTER (WHERE dim = 'room_1234_ds'),
         count(*) FILTER (WHERE dim = 'room_1234_ns'),
         count(*) FILTER (WHERE dim = 'room_1567_ds'),
         count(*) FILTER (WHERE dim = 'room_1567_ns')
    INTO v_a, v_b, v_c, v_d
    FROM public.deployment_stat_daily
   WHERE metric_key = 'barracks_occupancy'
     AND source = 'sheet';
  IF v_a + v_b + v_c + v_d <> 40 OR v_a <> 9 OR v_b <> 5 OR v_c <> 6 OR v_d <> 20 THEN
    RAISE EXCEPTION '20261014120000: after the rename the new keys hold % / % / % / % rows, expected 9 / 5 / 6 / 20',
      v_a, v_b, v_c, v_d;
  END IF;

  SELECT count(*) INTO v_total
    FROM public.deployment_stat_daily
   WHERE metric_key = 'barracks_occupancy'
     AND source = 'sheet'
     AND ((left(dim, 10) = 'room_1234_' AND length(dim) IN (28, 17))
       OR (left(dim, 10) = 'room_1567_' AND length(dim) IN (16, 15)));
  IF v_total <> 0 THEN
    RAISE EXCEPTION '20261014120000: % old-key rows survived the rename', v_total;
  END IF;

  SELECT COALESCE(jsonb_object_agg(day::text, total), '{}'::jsonb) INTO v_after
    FROM (SELECT day, sum(value) AS total
            FROM public.deployment_stat_daily
           WHERE metric_key = 'barracks_occupancy'
           GROUP BY day) s;
  IF v_after IS DISTINCT FROM v_before THEN
    RAISE EXCEPTION '20261014120000: per-day barracks_occupancy totals changed by the rename';
  END IF;

  RAISE NOTICE '20261014120000: renamed 40 barracks_occupancy rows to neutral room-group keys';
END
$rename$;
