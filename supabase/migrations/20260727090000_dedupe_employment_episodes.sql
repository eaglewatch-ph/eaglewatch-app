-- 20260727090000_dedupe_employment_episodes.sql
--
-- Cleans two classes of duplicate row out of employee_employment_episodes and
-- adds a uniqueness guard against the recurrence of the first class.
--
-- Audited 2026-07-27 over 11,974 episodes. Tenure math was NOT affected —
-- lib/experience/intervals.ts:mergeIntervals and v_guard_experience_days merge
-- overlapping intervals, and lostRows / the tenure health card / the guard
-- service-milestone fetcher all already key per guard. The two consumers that
-- did double-count (the attrition health card and the activity departures
-- feed) were fixed in code alongside this migration.
--
-- CLASS 1 — 112 extra null-dated 'unknown_legacy' placeholders across 100
-- guards, all inserted by the original backfill (20260527174712) in a single
-- transaction. They carry no dates, so nothing reads them; they are pure table
-- noise. Keep one per guard.
--
-- CLASS 2 — 4 guards each hold two terminal episodes for the SAME stint,
-- closed a day apart. Verified against guard_movement_reports: each guard has
-- exactly ONE resignation movement (filed 2026-05-29), so the second episode
-- is an artifact, not a second departure. Sequence: the real movement closed
-- the guard's original (xls_import) episode on 05-29; a reseed then briefly
-- flipped the guard back to a non-terminal status, which made trigger
-- _episode_lifecycle_on_status_change insert a fresh OPEN episode reusing the
-- employee's ORIGINAL start_date; re-applying the terminal status on 05-30
-- closed that phantom. Keep the original episode (earliest created_at), drop
-- the phantom.
--
-- NOT FIXED HERE — the trigger's reopen branch copies employees.start_date, so
-- any close -> reopen -> close cycle recreates an episode that overlaps the
-- previous one. That is why this migration does NOT add a
-- unique(employee_id, start_date) WHERE terminal index: a GENUINE rehire hits
-- the same path, and the index would make the resignation UPDATE fail outright.
-- Fixing the reopen to stamp the rehire date changes recorded tenure for every
-- rehired guard, so it needs its own decision rather than riding along here.

BEGIN;

-- CLASS 1: keep the lowest id per guard among the null-dated legacy placeholders.
WITH ranked AS (
  SELECT id,
         row_number() OVER (PARTITION BY employee_id ORDER BY id) AS rn
  FROM public.employee_employment_episodes
  WHERE exit_reason = 'unknown_legacy'
    AND start_date IS NULL
    AND end_date IS NULL
)
DELETE FROM public.employee_employment_episodes e
USING ranked r
WHERE e.id = r.id AND r.rn > 1;

-- CLASS 2: among terminal episodes sharing (employee_id, start_date), keep the
-- earliest-created one — the guard's original stint, closed by the real
-- movement — and drop the later phantom(s).
WITH ranked AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY employee_id, start_date
           ORDER BY created_at, id
         ) AS rn
  FROM public.employee_employment_episodes
  WHERE start_date IS NOT NULL
    AND exit_reason IN ('resigned','dismissed','backout','awol_permanent','deceased')
)
DELETE FROM public.employee_employment_episodes e
USING ranked r
WHERE e.id = r.id AND r.rn > 1;

-- Guard against CLASS 1 recurring. NULLS NOT DISTINCT (PG15+) is the point:
-- the placeholder rows are all-NULL on three of the four columns, and under
-- default NULL semantics a plain unique index would treat every one of them as
-- distinct and enforce nothing.
--
-- Deliberately scoped to EXACT duplicates so it cannot break a legitimate
-- close -> reopen -> close cycle (those rows differ in end_date). It therefore
-- does NOT prevent CLASS 2 — see the header note.
CREATE UNIQUE INDEX IF NOT EXISTS employee_employment_episodes_no_exact_dupes
  ON public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason)
  NULLS NOT DISTINCT;

COMMIT;
