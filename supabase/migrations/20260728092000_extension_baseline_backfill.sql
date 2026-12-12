-- Repair duty_extensions / undertime_reports against the baseline the DTR has
-- used all along (prescribed_hours_for_shift on the PICKED detachment) and the
-- work_date the DTR cell uses (soundoff_work_date). See D3/D4 in
-- docs/runbooks/extension-signals.md.
--
-- Why this is safe to do at all: only 3 of 6,239 rows have ever been actioned,
-- so nobody has approved money against these numbers. This cleans an unworked
-- inbox; it does not restate approved billing.
--
-- SAFETY:
--   • pending rows ONLY. The 3 approved rows are never touched — a human
--     approved them and restating an approved figure is not this migration's
--     call. One of them has a wrong baseline; it is reported, not rewritten.
--   • Rows with no soundoff_id are untouched: nothing to derive from.
--   • Voided rows leave reviewer_id / reviewed_at NULL so a system withdrawal
--     can never be read as a human decision.
--   • Full snapshots first. Do NOT drop these until the owner accepts — they
--     come out together with _bak_dtr_is_extension_20260727.

CREATE TABLE public._bak_duty_extensions_20260728   AS SELECT * FROM public.duty_extensions;
CREATE TABLE public._bak_undertime_reports_20260728 AS SELECT * FROM public.undertime_reports;

-- ---------------------------------------------------------------------------
-- duty_extensions
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE _ext_fix ON COMMIT DROP AS
SELECT e.id,
       public.soundoff_work_date(s.guard_id, s.type, s.submitted_at) AS true_wd,
       public.prescribed_hours_for_shift(
         e.detachment_id,
         public.soundoff_work_date(s.guard_id, s.type, s.submitted_at),
         s.shift)                                                    AS true_presc,
       (s.deleted_at IS NOT NULL)                                    AS so_deleted,
       e.actual_hours
  FROM public.duty_extensions e
  JOIN public.guard_soundoffs s ON s.id = e.soundoff_id
 WHERE e.review_status = 'pending';

-- Class 2 — the sound-off was withdrawn, so the queue row documents nothing.
UPDATE public.duty_extensions e
   SET review_status  = 'voided',
       reviewer_notes = 'System: the sound-off this row was filed from has been deleted.'
  FROM _ext_fix f
 WHERE f.id = e.id AND f.so_deleted;

-- Class 3 — store posts no IDOF for that shift: the baseline is unknowable, so
-- only the date is repaired. Inventing a number here is what D3 was.
UPDATE public.duty_extensions e
   SET work_date = f.true_wd
  FROM _ext_fix f
 WHERE f.id = e.id AND NOT f.so_deleted AND f.true_presc IS NULL
   AND e.work_date IS DISTINCT FROM f.true_wd;

-- Class 4 — still a real extension against the correct baseline.
UPDATE public.duty_extensions e
   SET work_date        = f.true_wd,
       prescribed_hours = f.true_presc,
       extension_hours  = round(f.actual_hours - f.true_presc, 2)
  FROM _ext_fix f
 WHERE f.id = e.id AND NOT f.so_deleted AND f.true_presc IS NOT NULL
   AND f.actual_hours > f.true_presc
   AND (e.work_date        IS DISTINCT FROM f.true_wd
     OR e.prescribed_hours IS DISTINCT FROM f.true_presc);

-- Classes 5 & 6 — with the right baseline there is no extension to approve.
-- (In an UPDATE, references to the target table's own columns read the
-- PRE-update value, so e.prescribed_hours below is the old baseline.)
UPDATE public.duty_extensions e
   SET work_date        = f.true_wd,
       prescribed_hours = f.true_presc,
       extension_hours  = round(f.actual_hours - f.true_presc, 2),
       review_status    = 'voided',
       reviewer_notes   = format(
         'System: baseline corrected to %sh for this store and shift (was %sh). '
         'Declared %sh leaves no extension to review.',
         f.true_presc, e.prescribed_hours, f.actual_hours)
  FROM _ext_fix f
 WHERE f.id = e.id AND NOT f.so_deleted AND f.true_presc IS NOT NULL
   AND f.actual_hours <= f.true_presc;

-- ---------------------------------------------------------------------------
-- undertime_reports — same five moves, mirrored
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE _und_fix ON COMMIT DROP AS
SELECT u.id,
       public.soundoff_work_date(s.guard_id, s.type, s.submitted_at) AS true_wd,
       public.prescribed_hours_for_shift(
         u.detachment_id,
         public.soundoff_work_date(s.guard_id, s.type, s.submitted_at),
         s.shift)                                                    AS true_presc,
       (s.deleted_at IS NOT NULL)                                    AS so_deleted,
       u.actual_hours
  FROM public.undertime_reports u
  JOIN public.guard_soundoffs s ON s.id = u.soundoff_id
 WHERE u.review_status = 'pending';

UPDATE public.undertime_reports u
   SET review_status  = 'voided',
       reviewer_notes = 'System: the sound-off this row was filed from has been deleted.'
  FROM _und_fix f
 WHERE f.id = u.id AND f.so_deleted;

UPDATE public.undertime_reports u
   SET work_date = f.true_wd
  FROM _und_fix f
 WHERE f.id = u.id AND NOT f.so_deleted AND f.true_presc IS NULL
   AND u.work_date IS DISTINCT FROM f.true_wd;

UPDATE public.undertime_reports u
   SET work_date        = f.true_wd,
       prescribed_hours = f.true_presc,
       shortage_hours   = round(f.true_presc - f.actual_hours, 2)
  FROM _und_fix f
 WHERE f.id = u.id AND NOT f.so_deleted AND f.true_presc IS NOT NULL
   AND f.actual_hours < f.true_presc
   AND (u.work_date        IS DISTINCT FROM f.true_wd
     OR u.prescribed_hours IS DISTINCT FROM f.true_presc);

UPDATE public.undertime_reports u
   SET work_date        = f.true_wd,
       prescribed_hours = f.true_presc,
       shortage_hours   = round(f.true_presc - f.actual_hours, 2),
       review_status    = 'voided',
       reviewer_notes   = format(
         'System: baseline corrected to %sh for this store and shift (was %sh). '
         'Declared %sh leaves no shortfall to review.',
         f.true_presc, u.prescribed_hours, f.actual_hours)
  FROM _und_fix f
 WHERE f.id = u.id AND NOT f.so_deleted AND f.true_presc IS NOT NULL
   AND f.actual_hours >= f.true_presc;
