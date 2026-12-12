-- Top-up for the D3/D4 repair (20260728092000).
--
-- The data repair landed ~37 minutes before the code fix reached production,
-- and guards kept filing in that window. Seven rows arrived through the OLD
-- path: four carry a home-detachment baseline that leaves no divergence once
-- corrected (a guard who worked their full 12 h post, filed as 2 h of overtime
-- against a 10 h baseline), and one carries an unanchored work_date.
--
-- This re-asserts the same invariant as the original backfill rather than
-- targeting those seven ids: every UPDATE is guarded by IS DISTINCT FROM, so
-- it is a no-op on rows already correct and idempotent if re-run. That also
-- makes it self-healing for anything else that slipped through the window.
--
-- No new snapshot: 20260728092000's `_bak_duty_extensions_20260728` /
-- `_bak_undertime_reports_20260728` predate every row this can touch.
--
-- Replay-safe: on a from-zero database both temp tables come back empty and
-- every statement matches nothing.

CREATE TEMP TABLE _ext_topup ON COMMIT DROP AS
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

UPDATE public.duty_extensions e
   SET review_status  = 'voided',
       reviewer_notes = 'System: the sound-off this row was filed from has been deleted.'
  FROM _ext_topup f
 WHERE f.id = e.id AND f.so_deleted;

UPDATE public.duty_extensions e
   SET work_date = f.true_wd
  FROM _ext_topup f
 WHERE f.id = e.id AND NOT f.so_deleted AND f.true_presc IS NULL
   AND e.work_date IS DISTINCT FROM f.true_wd;

UPDATE public.duty_extensions e
   SET work_date        = f.true_wd,
       prescribed_hours = f.true_presc,
       extension_hours  = round(f.actual_hours - f.true_presc, 2)
  FROM _ext_topup f
 WHERE f.id = e.id AND NOT f.so_deleted AND f.true_presc IS NOT NULL
   AND f.actual_hours > f.true_presc
   AND (e.work_date        IS DISTINCT FROM f.true_wd
     OR e.prescribed_hours IS DISTINCT FROM f.true_presc);

UPDATE public.duty_extensions e
   SET work_date        = f.true_wd,
       prescribed_hours = f.true_presc,
       extension_hours  = round(f.actual_hours - f.true_presc, 2),
       review_status    = 'voided',
       reviewer_notes   = format(
         'System: baseline corrected to %sh for this store and shift (was %sh). '
         'Declared %sh leaves no extension to review.',
         f.true_presc, e.prescribed_hours, f.actual_hours)
  FROM _ext_topup f
 WHERE f.id = e.id AND NOT f.so_deleted AND f.true_presc IS NOT NULL
   AND f.actual_hours <= f.true_presc;

CREATE TEMP TABLE _und_topup ON COMMIT DROP AS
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
  FROM _und_topup f
 WHERE f.id = u.id AND f.so_deleted;

UPDATE public.undertime_reports u
   SET work_date = f.true_wd
  FROM _und_topup f
 WHERE f.id = u.id AND NOT f.so_deleted AND f.true_presc IS NULL
   AND u.work_date IS DISTINCT FROM f.true_wd;

UPDATE public.undertime_reports u
   SET work_date        = f.true_wd,
       prescribed_hours = f.true_presc,
       shortage_hours   = round(f.true_presc - f.actual_hours, 2)
  FROM _und_topup f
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
  FROM _und_topup f
 WHERE f.id = u.id AND NOT f.so_deleted AND f.true_presc IS NOT NULL
   AND f.actual_hours >= f.true_presc;
