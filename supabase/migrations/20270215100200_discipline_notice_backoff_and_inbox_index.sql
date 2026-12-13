-- Discipline-case notice outbox, follow-ups to 20270215100000 (continues eaglewatch-ph/eaglewatch#3416). Two independent changes in one file.
-- (1) INDEX (issue #119): the delivery's "is the notice already in the inbox" check reads notifications by (kind = 'movement_discipline_case_filed', related_movement_id = $1). related_movement_id
--   was added without an index (20260526120001_rbtd_overhaul.sql), so each delivery was a scan of notifications. A partial index holds only the discipline-case rows, so it stays tiny.
-- (2) BACK-OFF (issue #118): the sweep's keyset cursor only advances within one run, so 21+ older owed rows that keep failing slowly spent every run's start budget on themselves and a deliverable
--   row filed after them was never attempted before its 24 h give-up. The back-off is persisted on the row:
--   discipline_notice_attempts          unsuccessful deliveries so far (each unsuccessful delivery adds one)
--   discipline_notice_next_attempt_at   the sweep leaves the row alone until then; NULL = due now (a new row is born due)
--   Written by lib/movements/discipline-notice.ts after an unsuccessful delivery (15 min doubling, capped at 2 h). The submit kick and the guard-retry kick ignore it. A stamp or a give-up leaves both columns as
--   they are (the row is no longer owed, so nothing reads them).
-- WRITERS: as for the three existing columns, only the service role. The guard trigger function is replaced (same SET search_path, same REVOKE) and the trigger recreated so a session that sets
--   either new column on an INSERT (non-default) or changes it on an UPDATE gets 42501.
-- Additive and harmless to the current app code (nothing reads or writes the new columns until the delivery module ships). Apply BEFORE the app that uses it.
-- BACKOUT (owner script, one transaction): BEGIN; DROP INDEX public.notifications_discipline_case_movement_idx; DROP TRIGGER guard_movement_reports_discipline_notice_guard ON public.guard_movement_reports;
--   ALTER TABLE public.guard_movement_reports DROP COLUMN discipline_notice_attempts, DROP COLUMN discipline_notice_next_attempt_at;
--   then re-run the CREATE OR REPLACE FUNCTION + CREATE TRIGGER of 20270215100000 (they name only the three original columns); COMMIT;
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (information_schema.columns); it names no production row and holds on a from-zero replay.
DO $pre_discipline_notice_backoff$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'guard_movement_reports' AND column_name = 'discipline_notice_sent_at') THEN
    RAISE EXCEPTION 'discipline notice back-off: guard_movement_reports.discipline_notice_sent_at is missing (20270215100000 not applied); nothing changed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'notifications' AND column_name = 'related_movement_id') THEN
    RAISE EXCEPTION 'discipline notice back-off: notifications.related_movement_id is missing; nothing changed';
  END IF;
END
$pre_discipline_notice_backoff$;

-- (1) the delivery's inbox check
CREATE INDEX IF NOT EXISTS notifications_discipline_case_movement_idx ON public.notifications (related_movement_id)
  WHERE kind = 'movement_discipline_case_filed';

-- (2) the back-off columns. A constant DEFAULT is not a table rewrite; next_attempt_at is NULL for every row (due now).
ALTER TABLE public.guard_movement_reports ADD COLUMN IF NOT EXISTS discipline_notice_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE public.guard_movement_reports ADD COLUMN IF NOT EXISTS discipline_notice_next_attempt_at timestamptz;

COMMENT ON COLUMN public.guard_movement_reports.discipline_notice_attempts IS 'Discipline-case notice outbox: how many deliveries of the owed notice were unsuccessful (lib/movements/discipline-notice.ts). Service role only.';
COMMENT ON COLUMN public.guard_movement_reports.discipline_notice_next_attempt_at IS 'Discipline-case notice outbox back-off: the cron sweep leaves the row alone until this time; NULL = due now. Set after an unsuccessful delivery (15 min doubling, capped at 2 h). Service role only.';

CREATE OR REPLACE FUNCTION public.guard_movement_reports_discipline_notice_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  -- the notice outbox: a session may not set or change it (depth 1); the DEFINER functions and the service role run as another role and pass
  IF pg_trigger_depth() = 1 AND current_user IN ('authenticated', 'anon')
     AND (CASE TG_OP
            WHEN 'INSERT' THEN NEW.discipline_notice_sent_at IS NOT NULL OR NEW.discipline_notice_claim IS NOT NULL OR NEW.discipline_notice_claimed_at IS NOT NULL
              OR NEW.discipline_notice_attempts <> 0 OR NEW.discipline_notice_next_attempt_at IS NOT NULL
            ELSE NEW.discipline_notice_sent_at IS DISTINCT FROM OLD.discipline_notice_sent_at OR NEW.discipline_notice_claim IS DISTINCT FROM OLD.discipline_notice_claim
              OR NEW.discipline_notice_claimed_at IS DISTINCT FROM OLD.discipline_notice_claimed_at
              OR NEW.discipline_notice_attempts IS DISTINCT FROM OLD.discipline_notice_attempts OR NEW.discipline_notice_next_attempt_at IS DISTINCT FROM OLD.discipline_notice_next_attempt_at
          END) THEN
    RAISE EXCEPTION 'guard_movement_reports: the discipline notice columns are written by the notice delivery only' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION public.guard_movement_reports_discipline_notice_guard() FROM PUBLIC, anon, authenticated, service_role;
-- CREATE OR REPLACE TRIGGER (no top-level DROP: the file is applied verbatim) swaps in the new column list.
CREATE OR REPLACE TRIGGER guard_movement_reports_discipline_notice_guard BEFORE INSERT OR UPDATE OF discipline_notice_sent_at, discipline_notice_claim, discipline_notice_claimed_at, discipline_notice_attempts, discipline_notice_next_attempt_at ON public.guard_movement_reports
  FOR EACH ROW EXECUTE FUNCTION public.guard_movement_reports_discipline_notice_guard();

-- replay-ok: reads the catalog only (pg_attribute, pg_attrdef, pg_trigger, pg_proc, pg_index); no table rows are counted.
DO $post_discipline_notice_backoff$
DECLARE
  problems text[] := ARRAY[]::text[];
BEGIN
  IF (SELECT count(*) FROM pg_attribute WHERE attrelid = 'public.guard_movement_reports'::regclass AND NOT attisdropped
        AND attname IN ('discipline_notice_attempts', 'discipline_notice_next_attempt_at')) <> 2 THEN
    problems := problems || format('the two back-off columns are not both present');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.guard_movement_reports'::regclass AND attname = 'discipline_notice_attempts' AND attnotnull) THEN
    problems := problems || format('discipline_notice_attempts is not NOT NULL');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
                  WHERE d.adrelid = 'public.guard_movement_reports'::regclass AND a.attname = 'discipline_notice_attempts' AND pg_get_expr(d.adbin, d.adrelid) = '0') THEN
    problems := problems || format('discipline_notice_attempts does not default to 0');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
              WHERE d.adrelid = 'public.guard_movement_reports'::regclass AND a.attname = 'discipline_notice_next_attempt_at') THEN
    problems := problems || format('discipline_notice_next_attempt_at has a default (a new row would not be due)');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND t.tgname = 'guard_movement_reports_discipline_notice_guard' AND NOT t.tgisinternal
                   AND t.tgtype & 31 = 23 AND t.tgenabled = 'O'
                   AND pg_get_triggerdef(t.oid) LIKE '%discipline_notice_attempts%' AND pg_get_triggerdef(t.oid) LIKE '%discipline_notice_next_attempt_at%') THEN
    problems := problems || format('the guard trigger is missing, is not a BEFORE INSERT OR UPDATE row trigger, or does not watch the back-off columns');
  END IF;
  IF has_function_privilege('authenticated', to_regprocedure('public.guard_movement_reports_discipline_notice_guard()'), 'EXECUTE')
     OR has_function_privilege('anon', to_regprocedure('public.guard_movement_reports_discipline_notice_guard()'), 'EXECUTE') THEN
    problems := problems || format('the guard function is executable by a session role');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
                  WHERE i.indrelid = 'public.notifications'::regclass AND c.relname = 'notifications_discipline_case_movement_idx' AND i.indisvalid AND i.indpred IS NOT NULL) THEN
    problems := problems || format('the partial index notifications_discipline_case_movement_idx is missing or not valid');
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'discipline notice back-off: % postcondition(s) did not hold\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_discipline_notice_backoff$;
