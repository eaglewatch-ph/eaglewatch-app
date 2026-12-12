-- Return _reseed_exit_date() to the honest rule now that the READER is fixed.
--
-- 20260727190000 made this function compensate for a defect it could not see:
-- the Glide export writes the trailing 5-value block (Date Resigned .. ATM
-- Number) one column LEFT of its headers from 2026-06-03 on, so the payload
-- arrived with every exit date under the wrong key. That function therefore
-- tried the SHIFTED column first — correct for the data it was handed, but
-- compensating in the wrong layer.
--
-- scripts/roster_sheet_columns.py now detects the shift and reads the correct
-- physical cell, so payloads carry each date under its true key. With a
-- correct payload the shifted-first order becomes actively WRONG: for a
-- guard carrying both a prior resignation and a later dismissal it would
-- prefer the older resignation.
--
-- The two changes are coupled and must ship together.
--
-- Re-verified against the 6 rows (of 11,002) that populate two columns: with
-- corrected reading, status-first reproduces the value already in the DB on
-- every one (checked on two guards: the date already in the DB, D1, is kept).
--
-- Values written by the 20260727200000 backfill are unaffected: they were
-- derived from the shifted sheets under the shifted-first rule, which yields
-- the same dates a corrected read yields.

CREATE OR REPLACE FUNCTION public._reseed_exit_date(
  p_status     text,
  p_start_date date,
  p_resigned   date,
  p_dismissed  date,
  p_backed_out date,
  p_awol       date
)
RETURNS date
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = public
AS $$
  SELECT CASE
    WHEN d IS NOT NULL AND (p_start_date IS NULL OR d >= p_start_date)
    THEN d
  END
  FROM (
    SELECT CASE
      WHEN p_status IS NULL THEN NULL
      WHEN p_status <> ALL (ARRAY['resigned','dismissed','backout','awol_permanent','deceased'])
        THEN NULL
      ELSE COALESCE(
        -- 1) the column that belongs to this status. With the reader fixed
        --    this is simply correct.
        CASE p_status
          WHEN 'resigned'       THEN p_resigned
          WHEN 'dismissed'      THEN p_dismissed
          WHEN 'backout'        THEN p_backed_out
          WHEN 'awol_permanent' THEN p_awol
          ELSE NULL                                  -- 'deceased' has no column
        END,
        -- 2) last resort for an odd row whose own column is blank (e.g.
        --    'deceased'): the most recent date present. GREATEST ignores NULLs.
        GREATEST(p_resigned, p_dismissed, p_backed_out, p_awol)
      )
    END AS d
  ) s
$$;

COMMENT ON FUNCTION public._reseed_exit_date(text, date, date, date, date, date) IS
  'Resolve a guard''s exit date from the roster master sheet''s four exit-date columns. Uses the status-appropriate column, falling back to the most recent date present. Assumes the caller read the sheet through scripts/roster_sheet_columns.py, which corrects the export''s one-column-left shift. Returns NULL for non-terminal statuses and for any date earlier than the episode start.';
