-- 20270310100100_ao_control_no_number_old_orders.sql
--
-- One-time: number the Assignment Orders filed before 20270310100000 (#396, owner decision 2026-12-23; printed copies on file will then differ).
-- Per effective date, continuing after the day's counter (0 when it has none), in (created_at, id) order. Cancelled ones included. A number already there is
-- kept and an issued number (even of a deleted order) is never reused. Only ao_control_no is written (the rev version moves with it; one audit row each).
--
-- BACKUP (private schema): backups.ao_control_no_backfill_20270310 = every row numbered (its old value was NULL) and backups.ao_control_no_days_20270310 =
-- the counters as they were. UNDO (owner's go only; clears only rows that still hold the number given here; counters stay, so nothing is ever reissued):
-- undo> UPDATE public.guard_movement_reports r SET ao_control_no = NULL FROM backups.ao_control_no_backfill_20270310 b WHERE r.id = b.movement_id AND r.ao_control_no = b.assigned_no;
--
-- Safe to run twice; a database with nothing to number (replay from zero) returns before any assertion.
DO $number$
DECLARE
  v_todo      integer;
  v_done      integer;
  v_postings  bigint;
  v_lenders   bigint;
  problems    text[] := '{}';
BEGIN
  SET LOCAL lock_timeout = '5s';

  SELECT count(*) INTO v_todo FROM public.guard_movement_reports r
   WHERE r.ao_control_no IS NULL AND r.movement_type IN ('assignment_order', 'for_interview', 'for_ojt')
     AND r.effective_date BETWEEN DATE '2000-01-01' AND DATE '2099-12-31';
  IF v_todo = 0 THEN
    RAISE NOTICE '20270310100100: no order to number, skipping';
    RETURN;
  END IF;

  -- no filing and no direct allocator call may take a number while the old ones are counted; a clash with a filing in flight aborts one side whole: rerun
  LOCK TABLE public.guard_movement_reports, public.ao_control_no_days IN SHARE ROW EXCLUSIVE MODE;

  CREATE SCHEMA IF NOT EXISTS backups;
  REVOKE ALL ON SCHEMA backups FROM PUBLIC, anon, authenticated;
  -- table-grant-ok: ao_control_no_backfill_20270310: private undo copy, no role is meant to reach it
  CREATE TABLE IF NOT EXISTS backups.ao_control_no_backfill_20270310 (
    movement_id    uuid PRIMARY KEY,
    effective_date date NOT NULL,
    assigned_no    text NOT NULL,
    numbered_at    timestamptz NOT NULL
  );
  -- table-grant-ok: ao_control_no_days_20270310: private copy of the counters, no role is meant to reach it
  CREATE TABLE IF NOT EXISTS backups.ao_control_no_days_20270310 AS SELECT * FROM public.ao_control_no_days;
  REVOKE ALL ON backups.ao_control_no_backfill_20270310, backups.ao_control_no_days_20270310 FROM PUBLIC, anon, authenticated;

  CREATE TEMP TABLE _ao_before ON COMMIT DROP AS
    SELECT r.id, r.ao_control_no FROM public.guard_movement_reports r WHERE r.ao_control_no IS NOT NULL;
  SELECT count(*) INTO v_postings FROM public.guard_request_postings;
  SELECT count(*) INTO v_lenders FROM public.licence_dayoff_released_lenders;

  INSERT INTO backups.ao_control_no_backfill_20270310 AS k (movement_id, effective_date, assigned_no, numbered_at)
  SELECT t.id, t.effective_date, to_char(t.effective_date, 'YY-MM-DD') || '-' || (COALESCE(d.last_seq, 0) + t.rn)::text, now()
    FROM (SELECT r.id, r.effective_date, row_number() OVER (PARTITION BY r.effective_date ORDER BY r.created_at, r.id) AS rn
            FROM public.guard_movement_reports r
           WHERE r.ao_control_no IS NULL AND r.movement_type IN ('assignment_order', 'for_interview', 'for_ojt')
             AND r.effective_date BETWEEN DATE '2000-01-01' AND DATE '2099-12-31') t
    LEFT JOIN public.ao_control_no_days d ON d.day = t.effective_date
  ON CONFLICT (movement_id) DO UPDATE SET effective_date = EXCLUDED.effective_date, assigned_no = EXCLUDED.assigned_no, numbered_at = EXCLUDED.numbered_at;

  UPDATE public.guard_movement_reports r SET ao_control_no = k.assigned_no
    FROM backups.ao_control_no_backfill_20270310 k
   WHERE k.movement_id = r.id AND k.numbered_at = now() AND r.ao_control_no IS NULL;
  GET DIAGNOSTICS v_done = ROW_COUNT;

  IF EXISTS (SELECT 1 FROM public.guard_movement_reports r
              WHERE r.ao_control_no IS NULL AND r.movement_type IN ('assignment_order', 'for_interview', 'for_ojt')
                AND r.effective_date BETWEEN DATE '2000-01-01' AND DATE '2099-12-31') THEN
    problems := problems || 'orders are still unnumbered'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM _ao_before b JOIN public.guard_movement_reports r ON r.id = b.id WHERE r.ao_control_no IS DISTINCT FROM b.ao_control_no) THEN
    problems := problems || 'an earlier number changed'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM public.guard_movement_reports r WHERE r.ao_control_no IS NOT NULL GROUP BY r.ao_control_no HAVING count(*) > 1) THEN
    problems := problems || 'a number is held twice'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM public.guard_movement_reports r CROSS JOIN LATERAL public._ao_control_no_parse(r.ao_control_no) x
               LEFT JOIN public.ao_control_no_days d ON d.day = x.o_day
              WHERE x.o_day IS NOT NULL AND (d.last_seq IS NULL OR d.last_seq < x.o_seq)) THEN
    problems := problems || 'a day counter is below its highest number'::text;
  END IF;
  -- the parser reads at most nine suffix digits: a longer number passes the counter check above while its counter stays behind
  IF EXISTS (SELECT 1 FROM backups.ao_control_no_backfill_20270310 k CROSS JOIN LATERAL public._ao_control_no_parse(k.assigned_no) x
              WHERE k.numbered_at = now() AND (x.o_day IS DISTINCT FROM k.effective_date OR x.o_seq IS NULL)) THEN
    problems := problems || 'a new number cannot be read back by the day counter'::text;
  END IF;
  -- the AFTER UPDATE cleanup triggers also fire for cancelled / unapplied rows: they must have had nothing left to remove
  IF (SELECT count(*) FROM public.guard_request_postings) <> v_postings THEN
    problems := problems || 'a guard request posting record was removed'::text;
  END IF;
  IF (SELECT count(*) FROM public.licence_dayoff_released_lenders) <> v_lenders THEN
    problems := problems || 'a licence day-off evidence record was removed'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '20270310100100: %', array_to_string(problems, '; ');
  END IF;
  RAISE NOTICE '20270310100100: numbered % order(s)', v_done;
END
$number$;
