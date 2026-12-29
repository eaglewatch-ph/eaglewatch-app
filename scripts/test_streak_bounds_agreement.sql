-- Regression test: v_dtr_consecutive_streaks.streak_bounded / .streak_start_evidence
-- still agree with duty_streak_is_bounded() / duty_streak_start_evidence(),
-- AND no filed duty day is missing from the matview altogether (arm C6).
--
-- WHY THIS EXISTS
-- Migration 20260905130000_precompute_streak_bounds.sql moved both values out of
-- two per-row SECURITY DEFINER functions and into the matview, computed set-based
-- at refresh time (a UNION of two semi-joins). The functions were deliberately
-- KEPT as the single-row reference implementation. Nothing enforces that the two
-- stay in step: the next person to touch the matview SQL -- for example turning
-- the UNION back into an `OR` of two EXISTS, or adding a third bounding rule to
-- only one side -- gets no error, just quietly wrong "no rest day" numbers on the
-- SA non-compliance dashboards. This test is that enforcement.
--
-- HOW TO RUN
--   Supabase MCP: mcp__plugin_supabase_supabase__execute_sql against the LIVE
--   prod ref rpsofnajoxtapqclvfyp ("EWI App (Singapore)"). Paste this whole file
--   as one query -- the statements share a session and the temp tables must too.
--   psql: \i scripts/test_streak_bounds_agreement.sql
--
--   PASS  -> a one-row summary whose `verdict` column starts with PASS.
--   FAIL  -> the run ERRORs; the message names the arm and the counts.
--
-- SAFETY
-- Read-only against every real table. The only things it creates are three TEMP
-- tables, which die with the session. It does NOT refresh the matview.
--
-- COST
-- ~12k evaluations of the reference-function pair plus ONE full recompute of the
-- matview definition, landed in _streak_live_rows and reused by both C3 and C6.
-- Comfortably inside the 2 min statement timeout; well over the MCP transport
-- timeout if you widen it to every row instead of every key (see "PER KEY, NOT
-- PER ROW" below) or re-execute the definition per arm.
--
-- ---------------------------------------------------------------------------
-- THE FIVE EVIDENCE VALUES (20270314110000), in this order of precedence, on the day before a run:
--   rested · unknown · absent (that day is filed absent) · after_break (no duty in the six days before it) ·
--   unfiled_off (a blank day within a week of the last duty). Both sides judge all five; C3 compares them.
--   The summary counts keys per value: a 0 means this run never exercised that rule.
--
-- ---------------------------------------------------------------------------
-- WHAT IS COMPARED, AND WHY IT IS NOT FLAKY
--
-- The matview is a SNAPSHOT; the reference functions read the LIVE tables. Every
-- DTR entry filed since the last refresh makes the two legitimately differ, so a
-- bare "stored columns vs functions" check would go red on ordinary traffic and
-- get muted. This test therefore compares TWO claim sets against the same
-- reference functions inside one MVCC snapshot:
--
--   source='live'    the matview's OWN defining SQL, read from pg_matviews and
--                    re-executed here. Same live tables as the functions, so any
--                    disagreement is a pure LOGIC difference. THIS IS THE GATE.
--   source='stored'  the committed matview contents. Disagreement here with the
--                    live arm clean means the SNAPSHOT is stale, not that the SQL
--                    is wrong -- advisory below the threshold, fatal above it.
--
-- Reading the definition from pg_matviews rather than restating it means this
-- test cannot drift from what is actually deployed.
--
-- PER KEY, NOT PER ROW
-- Both functions are pure in (guard_id, day_before[, detachment_id]), so the
-- 20,896 duty rows collapse to ~5,820 distinct keys and the check runs in
-- seconds instead of minutes. The dedup would hide a matview that stamped two
-- different values on one key, so arm C4a asserts that never happens.
--
-- prev_date IS RECONSTRUCTED as work_date - duty_streak_days, because the matview
-- does not project the `prev_date` it computes internally. C4c pins that
-- reconstruction down from the data instead of trusting it.
--
-- ---------------------------------------------------------------------------
-- PROVED TO FAIL, 2026-09-07 (do not trust a green run you have not falsified)
--
-- Arm C1 proves the comparison catches a wrong value. That is not the same as
-- proving the C3 GATE catches a wrong matview, or that C6 catches a matview that
-- eats rows, so both were fed deliberately regressed copies of the definition
-- (full log + runnable harness in the NEGATIVE CONTROL appendix at the foot of
-- this file). Re-run 2026-09-07 after 20260907160000:
--
--   B_neuter_rest_arm         filed-rest-row arm of `bounded` disabled
--                             -> 8,207 rows mismatch. C3 fires.
--   C_reopen_leave_window     leave window back to the vacuous
--                             `expected_return IS NULL OR ...`
--                             -> 29 rows wrongly credited as rested. C3 fires.
--   E_prefix_behaviour_full   the exact pre-20260907160000 definition
--                             -> 107 rows mismatch AND 71 filed duty rows
--                                swallowed. C3 and C6 both fire. This is the
--                                shipped bug, and C6 is the arm that sees it.
--   A_drop_leave_holiday      'leave' and 'holiday' dropped from the filed-rest
--                             arm, leaving 'day_off'
--                             -> 0. C3 does NOT fire. NOT A BUG IN THE TEST:
--                                public.dtr_entries currently holds ZERO rows
--                                with status 'leave' or 'holiday' (whole table),
--                                so those two statuses are dead branches in the
--                                matview AND in duty_streak_is_bounded() alike,
--                                and no read-only check can tell them apart.
--   D_exclude_duty_rows_too   `typed` re-widened to exclude `present` rows again
--                             -> 0, correctly: once the window closes at the
--                                first duty day, no `present` row is inside one.
--                                The two halves of 20260907160000 are not
--                                independent -- see the appendix before
--                                "simplifying" either away.
--
-- KNOWN COVERAGE LIMIT, therefore: this test cannot detect a change to a bounding
-- rule that prod data never exercises. The summary reports how many streak-start
-- keys each rule actually covers (bounded_by_* columns) so the gap is visible
-- rather than assumed. Measured 2026-09-07, after 20260907160000, over 5,846
-- keys: day_off 1,970, leave 0, holiday 0, acknowledged leave movement 29
-- (evidence: rested 1,994, filing_gap 3,579, unknown 273). day_off is the
-- population mutation B breaks and the leave-movement arm is the one mutation C
-- breaks, so both coverage numbers are backed by a mutation that actually fires.
-- If leave/holiday ever start being filed, this test starts covering them with
-- no change; the movement arm is real but thin.
-- Closing the gap properly needs synthetic fixtures written inside a rolled-back
-- transaction, which is a prod-write decision and deliberately not done here.
--
-- ---------------------------------------------------------------------------
-- THE HOLE C1-C5 COULD NOT SEE, AND WHY C6 EXISTS (added 2026-09-07)
--
-- Everything above compares two verdicts about a streak that EXISTS. When
-- v_dtr_consecutive_streaks DROPPED duty rows before computing anything -- which
-- it did for every guard under an open-ended acknowledged leave, because
-- `(expected_return IS NULL OR day < expected_return)` is true forever -- the
-- matview and the reference functions agreed perfectly that those guards were
-- not working, and this file went green over 71 missing duty days for 21 guards.
-- One had been back on duty and filing daily since 2026-08-17: 17 consecutive
-- days, never flagged by the 7th-day rule, invisible to the fatigue sweep.
--
-- 20260907160000 closed the window at LEAST(expected_return, first `present` DTR
-- row on/after effective_date). Arm C6 is the standing proof: every `present`
-- row in dtr_entries must appear in the recompute. It is written against the
-- matview's OUTPUT, not against a copy of the window SQL, so it cannot drift
-- from what is deployed and it fires for any future change that starts eating
-- duty rows for any reason at all.
--
-- Generalise from it: an agreement test between two implementations of the same
-- rule is blind by construction to rows neither implementation is given.
-- ---------------------------------------------------------------------------

DROP TABLE IF EXISTS _streak_claims;
DROP TABLE IF EXISTS _streak_findings;

DROP TABLE IF EXISTS _streak_live_rows;

-- The matview's own defining SQL, re-executed once against the live tables. Both
-- the 'live' claim set (C3) and the leave-window tripwire (C6) read this, so the
-- ~700 ms recompute happens once rather than per arm.
CREATE TEMP TABLE _streak_live_rows (
  guard_id              uuid,
  detachment_id         uuid,
  work_date             date,
  duty_streak_days      bigint,
  off_streak_days       bigint,
  shift                 text,
  streak_bounded        boolean,
  streak_start_evidence text
);

CREATE TEMP TABLE _streak_claims (
  source                text    NOT NULL,
  guard_id              uuid    NOT NULL,
  prev_date             date    NOT NULL,
  detachment_id         uuid,
  claimed_bounded       boolean,
  claimed_evidence      text,
  rows_for_key          int     NOT NULL,
  bounded_inconsistent  boolean NOT NULL DEFAULT false,
  evidence_inconsistent boolean NOT NULL DEFAULT false
);

-- ---------------------------------------------------------------------------
-- Claim set 1: the committed matview contents.
-- ---------------------------------------------------------------------------
INSERT INTO _streak_claims
  (source, guard_id, prev_date, detachment_id, claimed_bounded, claimed_evidence,
   rows_for_key, bounded_inconsistent, evidence_inconsistent)
SELECT 'stored',
       s.guard_id,
       s.work_date - s.duty_streak_days::int,
       s.detachment_id,
       bool_and(s.streak_bounded),
       min(s.streak_start_evidence),
       count(*)::int,
       bool_and(s.streak_bounded) IS DISTINCT FROM bool_or(s.streak_bounded),
       min(s.streak_start_evidence) IS DISTINCT FROM max(s.streak_start_evidence)
  FROM public.v_dtr_consecutive_streaks s
 WHERE s.duty_streak_days IS NOT NULL
 GROUP BY s.guard_id, s.work_date - s.duty_streak_days::int, s.detachment_id;

-- ---------------------------------------------------------------------------
-- Claim set 2: the matview's own defining SQL, re-executed against live tables.
-- ---------------------------------------------------------------------------
DO $live$
DECLARE
  v_def text;
BEGIN
  SELECT definition INTO v_def
    FROM pg_matviews
   WHERE schemaname = 'public' AND matviewname = 'v_dtr_consecutive_streaks';

  IF v_def IS NULL THEN
    RAISE EXCEPTION
      'SETUP FAIL: public.v_dtr_consecutive_streaks is not a materialized view (or does not exist). Migration 20260905130000 is the one that creates it.';
  END IF;

  -- pg_matviews.definition is deparsed and terminated with ';'; strip it so the
  -- text can be wrapped in a subquery.
  v_def := rtrim(btrim(v_def), ';');

  EXECUTE
    'INSERT INTO _streak_live_rows
       (guard_id, detachment_id, work_date, duty_streak_days, off_streak_days,
        shift, streak_bounded, streak_start_evidence)
     SELECT l.guard_id, l.detachment_id, l.work_date, l.duty_streak_days,
            l.off_streak_days, l.shift, l.streak_bounded, l.streak_start_evidence
       FROM (' || v_def || ') l';
END
$live$;

-- C6 probes this by key, and the whole-row scan below is over every DTR row.
CREATE INDEX ON _streak_live_rows (guard_id, work_date);
ANALYZE _streak_live_rows;

INSERT INTO _streak_claims
  (source, guard_id, prev_date, detachment_id, claimed_bounded, claimed_evidence,
   rows_for_key, bounded_inconsistent, evidence_inconsistent)
SELECT 'live',
       l.guard_id,
       l.work_date - l.duty_streak_days::int,
       l.detachment_id,
       bool_and(l.streak_bounded),
       min(l.streak_start_evidence),
       count(*)::int,
       bool_and(l.streak_bounded) IS DISTINCT FROM bool_or(l.streak_bounded),
       min(l.streak_start_evidence) IS DISTINCT FROM max(l.streak_start_evidence)
  FROM _streak_live_rows l
 WHERE l.duty_streak_days IS NOT NULL
 GROUP BY l.guard_id, l.work_date - l.duty_streak_days::int, l.detachment_id;

-- ---------------------------------------------------------------------------
-- Claim set 3: POSITIVE CONTROLS.
--
-- A comparison that silently stopped comparing -- an arm that selects zero rows,
-- a `<>` that goes NULL-blind, a leg someone deleted -- passes this file just as
-- loudly as a healthy schema does. So deliberately wrong claims go through the
-- SAME comparison query as the real ones, and C1 fails the run if they are NOT
-- caught. One representative per (bounded, evidence) combination present in the
-- data, so every shape of value is proven detectable in both directions.
-- ---------------------------------------------------------------------------
WITH pool AS (
  SELECT DISTINCT ON (s.streak_bounded, s.streak_start_evidence)
         s.guard_id,
         s.work_date - s.duty_streak_days::int AS prev_date,
         s.detachment_id,
         s.streak_bounded,
         s.streak_start_evidence
    FROM public.v_dtr_consecutive_streaks s
   WHERE s.duty_streak_days IS NOT NULL
   ORDER BY s.streak_bounded, s.streak_start_evidence, s.guard_id, s.work_date
)
INSERT INTO _streak_claims
  (source, guard_id, prev_date, detachment_id, claimed_bounded, claimed_evidence, rows_for_key)
-- untouched: must come back CLEAN, or the comparison is crying wolf
SELECT 'control_clean', p.guard_id, p.prev_date, p.detachment_id,
       p.streak_bounded, p.streak_start_evidence, 1 FROM pool p
UNION ALL
-- boolean flipped, evidence left correct: only the bounded leg may fire
SELECT 'control_bounded', p.guard_id, p.prev_date, p.detachment_id,
       NOT p.streak_bounded, p.streak_start_evidence, 1 FROM pool p
UNION ALL
-- evidence swapped for a different legal value: only the evidence leg may fire
SELECT 'control_evidence', p.guard_id, p.prev_date, p.detachment_id,
       p.streak_bounded,
       CASE WHEN p.streak_start_evidence = 'rested' THEN 'unknown' ELSE 'rested' END,
       1 FROM pool p
UNION ALL
-- both NULL: catches a comparison written with `<>` instead of IS DISTINCT FROM,
-- which would evaluate to NULL and report a missing value as agreement
SELECT 'control_null', p.guard_id, p.prev_date, p.detachment_id,
       NULL::boolean, NULL::text, 1 FROM pool p;

-- ---------------------------------------------------------------------------
-- THE comparison. Every arm above -- real and control -- goes through this one
-- query, which is the only place the reference functions are called.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE _streak_findings AS
SELECT c.*,
       (c.claimed_bounded
          IS DISTINCT FROM public.duty_streak_is_bounded(c.guard_id, c.prev_date))
         AS bounded_mismatch,
       (c.claimed_evidence
          IS DISTINCT FROM public.duty_streak_start_evidence(c.guard_id, c.prev_date, c.detachment_id))
         AS evidence_mismatch
  FROM _streak_claims c;

-- ---------------------------------------------------------------------------
-- Assertions.
-- ---------------------------------------------------------------------------
DO $assert$
DECLARE
  v_pool_combos     int;
  v_controls        int;
  v_bad             int;
  v_live_keys       int;
  v_live_true       int;
  v_live_false      int;
  v_live_evidence   int;
  v_stored_keys     int;
  v_stored_bad      int;
  v_probe_total     int;
  v_probe_missing   int;
  v_guards          int;
  v_detail          text;
BEGIN
  ---------------------------------------------------------------------------
  -- C1  FALSIFIABILITY. Run this first: if the controls do not fire, nothing
  --     below this line means anything.
  ---------------------------------------------------------------------------
  SELECT count(*) INTO v_controls
    FROM _streak_findings WHERE source LIKE 'control%';
  SELECT count(DISTINCT (claimed_bounded, claimed_evidence)) INTO v_pool_combos
    FROM _streak_claims WHERE source = 'control_clean';

  IF v_controls = 0 OR v_pool_combos = 0 THEN
    RAISE EXCEPTION
      'C1 FAIL (controls never ran): % control rows over % value combinations. The matview is empty or the control arm selected nothing, so a passing verdict here would be vacuous.',
      v_controls, v_pool_combos;
  END IF;

  IF v_pool_combos < 2 THEN
    RAISE EXCEPTION
      'C1 FAIL (controls too narrow): only % distinct (streak_bounded, streak_start_evidence) combination(s) exist in the matview, so the controls cannot prove both legs of the comparison detect a wrong value.',
      v_pool_combos;
  END IF;

  SELECT count(*) INTO v_bad
    FROM _streak_findings
   WHERE source = 'control_clean' AND (bounded_mismatch OR evidence_mismatch);
  IF v_bad > 0 THEN
    RAISE EXCEPTION
      'C1 FAIL (false positive): % uncorrupted control row(s) were reported as mismatching. The comparison is wrong, not the data.',
      v_bad;
  END IF;

  SELECT count(*) INTO v_bad
    FROM _streak_findings
   WHERE source = 'control_bounded' AND (NOT bounded_mismatch OR evidence_mismatch);
  IF v_bad > 0 THEN
    RAISE EXCEPTION
      'C1 FAIL (bounded leg blind): % control row(s) with streak_bounded deliberately inverted were not flagged on the bounded leg alone. duty_streak_is_bounded() is not actually being compared.',
      v_bad;
  END IF;

  SELECT count(*) INTO v_bad
    FROM _streak_findings
   WHERE source = 'control_evidence' AND (bounded_mismatch OR NOT evidence_mismatch);
  IF v_bad > 0 THEN
    RAISE EXCEPTION
      'C1 FAIL (evidence leg blind): % control row(s) with streak_start_evidence deliberately swapped were not flagged on the evidence leg alone. duty_streak_start_evidence() is not actually being compared.',
      v_bad;
  END IF;

  SELECT count(*) INTO v_bad
    FROM _streak_findings
   WHERE source = 'control_null' AND (NOT bounded_mismatch OR NOT evidence_mismatch);
  IF v_bad > 0 THEN
    RAISE EXCEPTION
      'C1 FAIL (NULL-blind): % control row(s) claiming NULL for both columns were not flagged. The comparison is using `<>` semantics somewhere and reads a missing value as agreement.',
      v_bad;
  END IF;

  ---------------------------------------------------------------------------
  -- C2  COVERAGE FLOOR. A comparison over three rows would pass C3 forever.
  ---------------------------------------------------------------------------
  SELECT count(*),
         count(*) FILTER (WHERE claimed_bounded),
         count(*) FILTER (WHERE NOT claimed_bounded),
         count(DISTINCT claimed_evidence)
    INTO v_live_keys, v_live_true, v_live_false, v_live_evidence
    FROM _streak_findings WHERE source = 'live';

  IF v_live_keys < 1000 THEN
    RAISE EXCEPTION
      'C2 FAIL (too little data): only % streak-start keys recomputed from the live definition (expected thousands). Either the matview definition changed shape or the source tables were truncated -- the agreement check below would be meaningless.',
      v_live_keys;
  END IF;

  IF v_live_true = 0 OR v_live_false = 0 OR v_live_evidence < 2 THEN
    RAISE EXCEPTION
      'C2 FAIL (degenerate values): live arm has % bounded=true, % bounded=false and % distinct evidence value(s). A column stuck on one value agrees with anything.',
      v_live_true, v_live_false, v_live_evidence;
  END IF;

  ---------------------------------------------------------------------------
  -- C3  THE GATE. The matview's own SQL, run against the same live tables the
  --     reference functions read, must produce exactly what they produce.
  ---------------------------------------------------------------------------
  SELECT count(*) INTO v_bad
    FROM _streak_findings
   WHERE source = 'live' AND (bounded_mismatch OR evidence_mismatch);

  IF v_bad > 0 THEN
    SELECT string_agg(
             format('guard=%s prev=%s det=%s matview=(%s, %s) functions=(%s, %s)',
                    f.guard_id, f.prev_date, coalesce(f.detachment_id::text, 'NULL'),
                    coalesce(f.claimed_bounded::text, 'NULL'),
                    coalesce(f.claimed_evidence, 'NULL'),
                    coalesce(public.duty_streak_is_bounded(f.guard_id, f.prev_date)::text, 'NULL'),
                    coalesce(public.duty_streak_start_evidence(f.guard_id, f.prev_date, f.detachment_id), 'NULL')),
             ' | ')
      INTO v_detail
      FROM (SELECT * FROM _streak_findings
             WHERE source = 'live' AND (bounded_mismatch OR evidence_mismatch)
             ORDER BY guard_id, prev_date LIMIT 5) f;

    RAISE EXCEPTION
      'C3 FAIL (LOGIC REGRESSION): v_dtr_consecutive_streaks disagrees with duty_streak_is_bounded()/duty_streak_start_evidence() on % of % streak-start keys, reading the same live rows. The matview SQL and the reference functions have diverged -- fix one of them, do not widen this test. First % offender(s): %',
      v_bad, v_live_keys, least(v_bad, 5), v_detail;
  END IF;

  ---------------------------------------------------------------------------
  -- C4  STRUCTURAL INVARIANTS the per-key comparison depends on.
  ---------------------------------------------------------------------------
  -- C4a  One streak-start key must carry one value, or the dedup above hid a
  --      disagreement inside the matview itself.
  SELECT count(*) INTO v_bad
    FROM _streak_findings
   WHERE source IN ('stored', 'live') AND (bounded_inconsistent OR evidence_inconsistent);
  IF v_bad > 0 THEN
    RAISE EXCEPTION
      'C4a FAIL (key not single-valued): % streak-start key(s) carry more than one streak_bounded/streak_start_evidence value across their rows. Grouping by key is no longer sound and C3 above under-reports.',
      v_bad;
  END IF;

  -- C4b  The NULL contract the callers rely on: both columns are NULL on
  --      day_off rows and never NULL on duty rows.
  SELECT count(*) INTO v_bad
    FROM public.v_dtr_consecutive_streaks s
   WHERE (s.duty_streak_days IS NULL
            AND (s.streak_bounded IS NOT NULL OR s.streak_start_evidence IS NOT NULL))
      OR (s.duty_streak_days IS NOT NULL
            AND (s.streak_bounded IS NULL OR s.streak_start_evidence IS NULL));
  IF v_bad > 0 THEN
    RAISE EXCEPTION
      'C4b FAIL (NULL contract): % row(s) break it. day_off rows must have both columns NULL; duty rows must have both set. get_current_duty_streaks() and lib/fatigue/fatigue-sweep.ts both branch on NULL here.',
      v_bad;
  END IF;

  -- C4c  prev_date = work_date - duty_streak_days is only correct if
  --      duty_streak_days really counts a run of consecutive filed duty days.
  --      Proven from the data, not assumed: day N of a run has day N-1 the day
  --      before, and day 1 of a run has no duty row the day before.
  SELECT count(*) INTO v_bad
    FROM public.v_dtr_consecutive_streaks s
   WHERE (s.duty_streak_days > 1
            AND NOT EXISTS (SELECT 1 FROM public.v_dtr_consecutive_streaks p
                             WHERE p.guard_id = s.guard_id
                               AND p.work_date = s.work_date - 1
                               AND p.duty_streak_days = s.duty_streak_days - 1))
      OR (s.duty_streak_days = 1
            AND EXISTS (SELECT 1 FROM public.v_dtr_consecutive_streaks p
                         WHERE p.guard_id = s.guard_id
                           AND p.work_date = s.work_date - 1
                           AND p.duty_streak_days IS NOT NULL));
  IF v_bad > 0 THEN
    RAISE EXCEPTION
      'C4c FAIL (streak counter no longer consecutive): % row(s) break the run. This test derives the day before a streak as work_date - duty_streak_days; that derivation is now wrong, so C3 compared the wrong dates and its PASS is worthless.',
      v_bad;
  END IF;

  ---------------------------------------------------------------------------
  -- C5  SNAPSHOT FRESHNESS. Advisory: the committed matview lags live writes by
  --     design, so a handful of drifting keys is ordinary traffic, not a bug.
  --     Gross drift is not -- it means refresh_consecutive_streaks() has stopped
  --     running and the dashboards are serving stale streaks.
  ---------------------------------------------------------------------------
  SELECT count(*), count(*) FILTER (WHERE bounded_mismatch OR evidence_mismatch)
    INTO v_stored_keys, v_stored_bad
    FROM _streak_findings WHERE source = 'stored';

  IF v_stored_keys > 0 AND v_stored_bad > greatest(50, (v_stored_keys / 100)) THEN
    RAISE EXCEPTION
      'C5 FAIL (matview grossly stale): % of % stored streak-start keys disagree with the reference functions while the live arm (C3) is clean, so the SQL is fine and the SNAPSHOT is not. Check the refresh cron, then: select public.refresh_consecutive_streaks();',
      v_stored_bad, v_stored_keys;
  END IF;

  ---------------------------------------------------------------------------
  -- C6  LEAVE-WINDOW TRIPWIRE (gate). Added with 20260907160000.
  --
  --     C1-C5 all compare two ways of judging a streak that EXISTS. They are
  --     structurally blind to the bug 20260907160000 fixed, where duty rows were
  --     dropped from `typed` before any streak was computed: both sides simply
  --     agreed about a guard who appeared not to be working. 71 duty days across
  --     21 guards were invisible that way -- including 17 consecutive days for
  --     one guard who had been back on duty since 2026-08-17 -- and every check
  --     above stayed green throughout.
  --
  --     The invariant that closes it: a leave window now ends at
  --     LEAST(expected_return, first `present` DTR row on/after effective_date),
  --     so no `present` row can fall inside one, so EVERY `present` row in
  --     dtr_entries must come out the other side of the matview. `day_off` rows
  --     inside a window are still dropped on purpose (a guard on leave must not
  --     accrue 2-consecutive-day-off deviations) -- the count is reported in the
  --     summary rather than asserted.
  --
  --     Deliberately expressed against the matview's OUTPUT, not against a
  --     restatement of the window SQL: this arm cannot drift from the deployed
  --     definition, and it fires for any future change that starts eating duty
  --     rows, whatever the reason.
  ---------------------------------------------------------------------------
  -- C6a  FALSIFIABILITY. Keys that cannot exist must be reported missing, or the
  --      probe below is matching everything and C6b is vacuous.
  SELECT count(*),
         count(*) FILTER (WHERE NOT EXISTS (
           SELECT 1 FROM _streak_live_rows l
            WHERE l.guard_id = p.guard_id AND l.work_date = p.work_date))
    INTO v_probe_total, v_probe_missing
    FROM (SELECT d.guard_id, d.work_date + 10000 AS work_date
            FROM public.dtr_entries d
           WHERE d.status = 'present'
           ORDER BY d.guard_id, d.work_date
           LIMIT 50) p;

  IF v_probe_total = 0 OR v_probe_missing <> v_probe_total THEN
    RAISE EXCEPTION
      'C6a FAIL (tripwire blind): % of % impossible probe key(s) (a real guard, 10,000 days later) were reported as PRESENT in the recompute. The missing-row probe matches anything, so C6b below proves nothing.',
      v_probe_total - v_probe_missing, v_probe_total;
  END IF;

  -- C6b  THE GATE.
  SELECT count(*), count(DISTINCT d.guard_id)
    INTO v_bad, v_guards
    FROM public.dtr_entries d
   WHERE d.status = 'present'
     AND NOT EXISTS (SELECT 1 FROM _streak_live_rows l
                      WHERE l.guard_id = d.guard_id AND l.work_date = d.work_date);

  IF v_bad > 0 THEN
    SELECT string_agg(format('guard=%s work_date=%s', x.guard_id, x.work_date), ' | ')
      INTO v_detail
      FROM (SELECT d.guard_id, d.work_date
              FROM public.dtr_entries d
             WHERE d.status = 'present'
               AND NOT EXISTS (SELECT 1 FROM _streak_live_rows l
                                WHERE l.guard_id = d.guard_id AND l.work_date = d.work_date)
             ORDER BY d.work_date DESC, d.guard_id
             LIMIT 5) x;

    RAISE EXCEPTION
      'C6b FAIL (duty days swallowed): % filed `present` DTR row(s) across % guard(s) do not appear in v_dtr_consecutive_streaks. Those duty days are invisible to the 7th-day rule on the SA non-compliance dashboards AND to the guard-fatigue sweep, and no other arm of this test can see it because both sides agree the guard was not working. Expected 0 since 20260907160000. Most recent %: %',
      v_bad, v_guards, least(v_bad, 5), v_detail;
  END IF;
END
$assert$;

-- ---------------------------------------------------------------------------
-- Summary. Reached only when every assertion above passed.
-- ---------------------------------------------------------------------------
SELECT
  'PASS - matview agrees with duty_streak_is_bounded() / duty_streak_start_evidence()'
    || CASE WHEN f.stored_drift > 0
            THEN format(' (advisory: %s of %s stored keys lag live writes; harmless unless it keeps growing - select public.refresh_consecutive_streaks();)',
                        f.stored_drift, f.stored_keys)
            ELSE '' END                                            AS verdict,
  f.live_keys                                                      AS live_keys_compared,
  f.live_rows                                                      AS live_rows_covered,
  f.stored_keys                                                    AS stored_keys_compared,
  f.stored_rows                                                    AS stored_rows_covered,
  f.stored_drift                                                   AS stored_keys_lagging,
  f.controls                                                       AS controls_fired,
  -- Which bounding rules the run actually exercised. A 0 here means that rule is
  -- UNTESTED by this run -- prod data never triggers it -- not that it is broken.
  -- See KNOWN COVERAGE LIMIT in the header.
  c.by_day_off                                                     AS bounded_by_day_off,
  c.by_leave                                                       AS bounded_by_leave,
  c.by_holiday                                                     AS bounded_by_holiday,
  c.by_leave_movement                                              AS bounded_by_leave_movement,
  c.ev_rested                                                      AS evidence_rested,
  c.ev_absent                                                      AS evidence_absent,
  c.ev_after_break                                                 AS evidence_after_break,
  c.ev_unfiled_off                                                 AS evidence_unfiled_off,
  c.ev_unknown                                                     AS evidence_unknown,
  (SELECT count(*) FROM public.v_dtr_consecutive_streaks)          AS matview_rows,
  -- C6 context. `duty_rows_swallowed` is asserted 0 above and repeated here so a
  -- green run says so out loud. The other two are the deliberate suppression and
  -- the residual open-ended leave: watch them, do not assert them.
  0                                                                AS duty_rows_swallowed,
  (SELECT count(*) FROM public.dtr_entries d
    WHERE d.status = 'day_off'
      AND NOT EXISTS (SELECT 1 FROM _streak_live_rows l
                       WHERE l.guard_id = d.guard_id AND l.work_date = d.work_date))
                                                                   AS dayoff_rows_inside_leave_window,
  (SELECT count(*) FROM public.guard_movement_reports m
    WHERE m.movement_type = ANY (ARRAY['on_201_completion_leave','on_educational_leave',
            'on_emergency_leave','on_maternity_leave','on_paternity_leave',
            'on_sick_leave','on_training_leave','on_vacation_leave'])
      AND m.review_status = 'acknowledged'
      AND m.expected_return IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.dtr_entries r
                       WHERE r.guard_id = m.guard_id AND r.status = 'present'
                         AND r.work_date >= m.effective_date))      AS leave_windows_still_open,
  now()                                                            AS checked_at
FROM (
  SELECT
    count(*) FILTER (WHERE source = 'live')                              AS live_keys,
    coalesce(sum(rows_for_key) FILTER (WHERE source = 'live'), 0)        AS live_rows,
    count(*) FILTER (WHERE source = 'stored')                            AS stored_keys,
    coalesce(sum(rows_for_key) FILTER (WHERE source = 'stored'), 0)      AS stored_rows,
    count(*) FILTER (WHERE source = 'stored'
                       AND (bounded_mismatch OR evidence_mismatch))      AS stored_drift,
    count(*) FILTER (WHERE source LIKE 'control%'
                       AND (bounded_mismatch OR evidence_mismatch))      AS controls
  FROM _streak_findings
) f
CROSS JOIN (
  SELECT
    count(*) FILTER (WHERE EXISTS (
      SELECT 1 FROM public.dtr_entries r
       WHERE r.guard_id = k.guard_id AND r.work_date = k.prev_date
         AND r.status = 'day_off'))                                      AS by_day_off,
    count(*) FILTER (WHERE EXISTS (
      SELECT 1 FROM public.dtr_entries r
       WHERE r.guard_id = k.guard_id AND r.work_date = k.prev_date
         AND r.status = 'leave'))                                        AS by_leave,
    count(*) FILTER (WHERE EXISTS (
      SELECT 1 FROM public.dtr_entries r
       WHERE r.guard_id = k.guard_id AND r.work_date = k.prev_date
         AND r.status = 'holiday'))                                      AS by_holiday,
    -- Mirrors arm 2 of `bounded` as rewritten by 20260907160000: all EIGHT leave
    -- types from guard_movement_reports_movement_type_check, and a window that
    -- ends at the guard's own return to duty.
    count(*) FILTER (WHERE EXISTS (
      SELECT 1 FROM public.guard_movement_reports m
       WHERE m.guard_id = k.guard_id
         AND m.movement_type = ANY (ARRAY['on_201_completion_leave','on_educational_leave',
               'on_emergency_leave','on_maternity_leave','on_paternity_leave',
               'on_sick_leave','on_training_leave','on_vacation_leave'])
         AND m.review_status = 'acknowledged'
         AND k.prev_date >= m.effective_date
         AND (LEAST(m.expected_return, (SELECT min(r.work_date) FROM public.dtr_entries r
                                         WHERE r.guard_id = m.guard_id AND r.status = 'present'
                                           AND r.work_date >= m.effective_date)) IS NULL
              OR k.prev_date < LEAST(m.expected_return, (SELECT min(r.work_date) FROM public.dtr_entries r
                                         WHERE r.guard_id = m.guard_id AND r.status = 'present'
                                           AND r.work_date >= m.effective_date)))))
                                                                         AS by_leave_movement,
    count(*) FILTER (WHERE k.claimed_evidence = 'rested')                AS ev_rested,
    count(*) FILTER (WHERE k.claimed_evidence = 'absent')                AS ev_absent,
    count(*) FILTER (WHERE k.claimed_evidence = 'after_break')           AS ev_after_break,
    count(*) FILTER (WHERE k.claimed_evidence = 'unfiled_off')           AS ev_unfiled_off,
    count(*) FILTER (WHERE k.claimed_evidence = 'unknown')               AS ev_unknown
  FROM _streak_findings k
 WHERE k.source = 'live'
) c;

-- ===========================================================================
-- APPENDIX -- NEGATIVE CONTROL (run by hand when you change anything above)
--
-- Everything above can pass because it is genuinely healthy, or because the C3
-- gate and the C6 tripwire stopped looking. This tells the two apart: it feeds
-- both a deliberately regressed copy of the matview definition and shows what
-- they report. Read-only -- the mutated SQL is only ever executed as a
-- subquery, nothing on prod is redefined.
--
-- A mutation that is CAUGHT reports a non-zero count on the arm it targets. A
-- mutation that reports 0 everywhere is a hole in this test's coverage -- work
-- out which rule prod data never exercises before you dismiss it (see KNOWN
-- COVERAGE LIMIT in the header).
--
-- Last run 2026-09-07 against rpsofnajoxtapqclvfyp, immediately after
-- 20260907160000 was applied. `c3` = rows whose streak_bounded disagrees with
-- duty_streak_is_bounded(); `c6` = filed `present` rows the mutated definition
-- drops (arm C6b).
--
--   A_drop_leave_holiday      c3     0   c6   0   UNCOVERED, and known: prod
--                                                 holds zero dtr_entries rows
--                                                 with status 'leave'/'holiday',
--                                                 so the branch is dead in the
--                                                 matview and in the reference
--                                                 function alike.
--   B_neuter_rest_arm         c3 8,207   c6   0   C3 fires (the filed-rest arm).
--   C_reopen_leave_window     c3    29   c6   0   C3 fires. The window reverts to
--                                                 the vacuous
--                                                 `expected_return IS NULL OR ...`
--                                                 form, so 29 rows are wrongly
--                                                 credited as rested -- but no
--                                                 duty row is dropped, because
--                                                 `typed` still excludes day_off
--                                                 only.
--   D_exclude_duty_rows_too   c3     0   c6   0   NOTHING FIRES, and that is
--                                                 correct: with the window
--                                                 closing at the first duty day,
--                                                 no `present` row is ever inside
--                                                 one, so re-widening the `typed`
--                                                 exclusion back over `present`
--                                                 rows changes nothing. The
--                                                 day_off-only narrowing is
--                                                 defence in depth; the window is
--                                                 the load-bearing half.
--   E_prefix_behaviour_full   c3   107   c6  71   C + D together = the exact
--                                                 pre-20260907160000 definition.
--                                                 C6b fires on all 71 swallowed
--                                                 duty rows -- this is the proof
--                                                 that arm C6 detects the bug it
--                                                 was written for, and that
--                                                 C1-C5 alone did not (they ran
--                                                 green over those 71 rows for
--                                                 weeks).
--
-- Read D and E together before "simplifying" either half of the fix away.
--
-- DROP TABLE IF EXISTS _mut_rows;
-- CREATE TEMP TABLE _mut_rows (
--   mutation text, guard_id uuid, work_date date, detachment_id uuid,
--   duty_streak_days bigint, claimed_bounded boolean, claimed_evidence text);
--
-- DO $mut$
-- DECLARE v_def text; v_mut text; m record;
-- BEGIN
--   SELECT rtrim(btrim(definition), ';') INTO v_def FROM pg_matviews
--    WHERE schemaname='public' AND matviewname='v_dtr_consecutive_streaks';
--
--   FOR m IN SELECT * FROM (VALUES
--     ('A_drop_leave_holiday',
--      'r.status = ANY (ARRAY[''day_off''::text, ''leave''::text, ''holiday''::text])',
--      'r.status = ANY (ARRAY[''day_off''::text])'),
--     ('B_neuter_rest_arm',
--      'r.status = ANY (ARRAY[''day_off''::text, ''leave''::text, ''holiday''::text])',
--      'r.status = ANY (ARRAY[''__never__''::text])'),
--     ('C_reopen_leave_window',
--      'LEAST(m.expected_return, fp.first_present)',
--      'm.expected_return'),
--     ('D_exclude_duty_rows_too',
--      '(d.status <> ''day_off''::text) OR ',
--      ''),
--     -- E is C and D applied together: the pre-20260907160000 definition.
--     ('E_prefix_behaviour_full',
--      '(d.status <> ''day_off''::text) OR ',
--      '')
--   ) AS t(name, find, repl)
--   LOOP
--     -- A mutation that no longer matches would silently test nothing.
--     IF position(m.find in v_def) = 0 THEN
--       RAISE EXCEPTION 'NEGATIVE CONTROL BROKEN: mutation % found no target in the deparsed definition', m.name;
--     END IF;
--     v_mut := replace(v_def, m.find, m.repl);
--     IF m.name = 'E_prefix_behaviour_full' THEN
--       IF position('LEAST(m.expected_return, fp.first_present)' in v_mut) = 0 THEN
--         RAISE EXCEPTION 'NEGATIVE CONTROL BROKEN: mutation E found no LEAST target';
--       END IF;
--       v_mut := replace(v_mut, 'LEAST(m.expected_return, fp.first_present)', 'm.expected_return');
--     END IF;
--     EXECUTE 'INSERT INTO _mut_rows SELECT ' || quote_literal(m.name) ||
--             ', l.guard_id, l.work_date, l.detachment_id, l.duty_streak_days,
--                 l.streak_bounded, l.streak_start_evidence
--                FROM (' || v_mut || ') l';
--   END LOOP;
-- END $mut$;
--
-- SELECT k.mutation,
--        count(*) AS rows_produced,
--        count(*) FILTER (WHERE k.duty_streak_days IS NOT NULL
--          AND k.claimed_bounded IS DISTINCT FROM
--              public.duty_streak_is_bounded(k.guard_id, k.work_date - k.duty_streak_days::int))
--          AS c3_bounded_mismatch,
--        (SELECT count(*) FROM public.dtr_entries d
--          WHERE d.status = 'present'
--            AND NOT EXISTS (SELECT 1 FROM _mut_rows x
--                             WHERE x.mutation = k.mutation
--                               AND x.guard_id = d.guard_id AND x.work_date = d.work_date))
--          AS c6_duty_rows_swallowed
--   FROM _mut_rows k GROUP BY k.mutation ORDER BY k.mutation;
-- ===========================================================================
