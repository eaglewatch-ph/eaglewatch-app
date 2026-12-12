-- 20260728000100_reseed_exit_date_and_detach_counters.sql
--
-- Two fixes to `_reseed_employees_run` (the biweekly roster-reseed RPC):
--
--   A. It re-preserved a stale exit date on every round. The write is
--        end_date = COALESCE(_reseed_exit_date(...), e.end_date)
--      and `_reseed_exit_date` returns NULL for a non-terminal status. So for a
--      guard who left and was rehired, the COALESCE fell back to `e.end_date`
--      and carried the PREVIOUS stint's exit date forward forever, while
--      `start_date` advanced to the new hire date. 20260728000000 repaired the
--      22 rows already in that state; this stops the reseed re-creating them.
--
--   B. `detach_newly_set` overstated by ~8,700 every round. The counter asks
--      "sheet names a detachment AND the DB column is NULL", but the UPDATE
--      deliberately refuses to touch `detachment_id` for terminal-status rows
--      (they are NULLed on exit by design — see 20260610230000 / 20260727230000),
--      and the sheet still lists their last posting. So ~8,685 guards the RPC
--      was never going to move were reported as "newly assigned". The tell is
--      that on a re-run `detach_moved` drops to 0 while `detach_newly_set`
--      stays put. `detachment` (any change) and `detach_moved` carried the same
--      blind spot and get the same guard.
--
-- HOW THIS IS APPLIED — read before editing.
--
-- The function is ~430 lines. It is patched by TEXT SUBSTITUTION against the
-- LIVE `pg_get_functiondef`, not re-declared from scratch, because re-declaring
-- a shared function from scratch has silently dropped behaviour in this repo
-- twice (20260727110000 lost three things from `_episode_lifecycle_*`). Every
-- search string is asserted present, and asserted again after the rewrite, so a
-- future edit that reformats this code fails loudly instead of no-opping.
--
-- Constants are dollar-quoted so the embedded newlines and single quotes are
-- literal — an ordinary '...' literal would turn \n into a backslash and an n.

DO $mig$
DECLARE
  v_def text;
  v_hits int;

  -- A: the end_date assignment, byte-identical in all three match paths
  --    (direct code / previous code / name).
  c_write_old CONSTANT text := $q1$      end_date                = COALESCE(
                                  public._reseed_exit_date(
                                    COALESCE(i.status, e.status),
                                    COALESCE(i.date_hired, e.start_date),
                                    i.date_resigned, i.date_dismissed,
                                    i.date_backed_out, i.awol_date),
                                  e.end_date),$q1$;

  c_write_new CONSTANT text := $q2$      end_date                = CASE
                                  WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                  THEN COALESCE(
                                         public._reseed_exit_date(
                                           COALESCE(i.status, e.status),
                                           COALESCE(i.date_hired, e.start_date),
                                           i.date_resigned, i.date_dismissed,
                                           i.date_backed_out, i.awol_date),
                                         e.end_date)
                                  ELSE NULL END,$q2$;

  -- A (cont.): the matching "would change" counter, so the dry-run report and
  -- the write agree. The old counter only saw rows GAINING a date, so a rehire
  -- LOSING a stale one was invisible in the pre-apply diff.
  c_count_old CONSTANT text := $q3$    'end_date',         count(*) FILTER (WHERE public._reseed_exit_date(
                                                 COALESCE(i.status, e.status),
                                                 COALESCE(i.date_hired, e.start_date),
                                                 i.date_resigned, i.date_dismissed,
                                                 i.date_backed_out, i.awol_date) IS NOT NULL
                                           AND public._reseed_exit_date(
                                                 COALESCE(i.status, e.status),
                                                 COALESCE(i.date_hired, e.start_date),
                                                 i.date_resigned, i.date_dismissed,
                                                 i.date_backed_out, i.awol_date) IS DISTINCT FROM e.end_date),$q3$;

  c_count_new CONSTANT text := $q4$    'end_date',         count(*) FILTER (WHERE (CASE
                                             WHEN COALESCE(i.status, e.status) = ANY(v_terminal)
                                             THEN COALESCE(public._reseed_exit_date(
                                                    COALESCE(i.status, e.status),
                                                    COALESCE(i.date_hired, e.start_date),
                                                    i.date_resigned, i.date_dismissed,
                                                    i.date_backed_out, i.awol_date), e.end_date)
                                             ELSE NULL END) IS DISTINCT FROM e.end_date),$q4$;

  -- B: the three detachment counters.
  c_det_old CONSTANT text := $q5$    'detachment',       count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND i.detachment_id IS DISTINCT FROM e.detachment_id),$q5$;
  c_det_new CONSTANT text := $q6$    'detachment',       count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND i.detachment_id IS DISTINCT FROM e.detachment_id
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),$q6$;

  c_new_old CONSTANT text := $q7$    'detach_newly_set', count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NULL),$q7$;
  c_new_new CONSTANT text := $q8$    'detach_newly_set', count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NULL
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),$q8$;

  c_mov_old CONSTANT text := $q9$    'detach_moved',     count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NOT NULL AND i.detachment_id <> e.detachment_id),$q9$;
  c_mov_new CONSTANT text := $qa$    'detach_moved',     count(*) FILTER (WHERE i.detachment_id IS NOT NULL AND e.detachment_id IS NOT NULL AND i.detachment_id <> e.detachment_id
                                             AND COALESCE(i.status, e.status) <> ALL (v_terminal)),$qa$;
BEGIN
  v_def := pg_get_functiondef('public._reseed_employees_run(jsonb, boolean)'::regprocedure);

  v_hits := (length(v_def) - length(replace(v_def, c_write_old, ''))) / length(c_write_old);
  IF v_hits <> 3 THEN
    RAISE EXCEPTION 'expected 3 end_date assignment blocks (one per match path), found %', v_hits;
  END IF;
  IF position(c_count_old IN v_def) = 0 THEN
    RAISE EXCEPTION 'end_date change counter not found — has the counter block been reformatted?';
  END IF;
  IF position(c_det_old IN v_def) = 0
     OR position(c_new_old IN v_def) = 0
     OR position(c_mov_old IN v_def) = 0 THEN
    RAISE EXCEPTION 'one or more detachment counters not found — has the counter block been reformatted?';
  END IF;

  v_def := replace(v_def, c_write_old, c_write_new);   -- all 3 match paths
  v_def := replace(v_def, c_count_old, c_count_new);
  v_def := replace(v_def, c_det_old,   c_det_new);
  v_def := replace(v_def, c_new_old,   c_new_new);
  v_def := replace(v_def, c_mov_old,   c_mov_new);

  EXECUTE v_def;
END $mig$;

-- `pg_get_functiondef` emits CREATE OR REPLACE without grants, and REPLACE
-- preserves them — but restate them so a fresh replay lands in the same state.
REVOKE ALL ON FUNCTION public._reseed_employees_run(jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean) TO service_role;

-- Prove the patch landed rather than trusting the replace() returned something.
DO $verify$
DECLARE
  v_def text := pg_get_functiondef('public._reseed_employees_run(jsonb, boolean)'::regprocedure);
  v_guards int;
BEGIN
  IF (length(v_def) - length(replace(v_def, 'ELSE NULL END,', ''))) / length('ELSE NULL END,') <> 3 THEN
    RAISE EXCEPTION 'expected the end_date CASE guard on all 3 match paths after patch';
  END IF;
  v_guards := (length(v_def) - length(replace(v_def, 'COALESCE(i.status, e.status) <> ALL (v_terminal)', '')))
                / length('COALESCE(i.status, e.status) <> ALL (v_terminal)');
  IF v_guards <> 3 THEN
    RAISE EXCEPTION 'expected 3 terminal-status guards on the detachment counters after patch, found %', v_guards;
  END IF;
END $verify$;
