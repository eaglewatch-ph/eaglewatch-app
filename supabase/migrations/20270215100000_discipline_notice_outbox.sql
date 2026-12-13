-- Discipline-case notice outbox (continues eaglewatch-ph/eaglewatch#3416). A Request Back To Duty whose saved row has rbtd_is_discipline_case = true owes the admins ONE
-- movement_discipline_case_filed notice. Until now submitMovement fired it fire-and-forget AFTER the save reply: when the database committed but the reply was lost (outcome unknown),
-- the function returned before notifying and a retry hit the one-open-RBTD refusal, so the notice was never sent. The row is committed with the flag, so the database already knows the
-- notice is owed: these columns make that explicit. Same shape as the McDo import notices (20270122110200_mcdo_import_commit_audit_outbox.sql).
--   discipline_notice_sent_at     NULL = not delivered yet; stamped once the notice went out (or was given up after 24 h)
--   discipline_notice_claim       the token of the deliverer that holds the row (lib/movements/discipline-notice.ts)
--   discipline_notice_claimed_at  when the claim was taken; a claim older than 15 minutes may be taken over
-- OWED = movement_type = 'request_back_to_duty' AND rbtd_is_discipline_case IS TRUE AND discipline_notice_sent_at IS NULL.
-- HISTORY: every row that exists when this file runs is born with sent_at stamped (the ADD COLUMN default is evaluated once and kept as the value of the existing rows; the default is dropped right
--   after, so a new row starts NULL). No row is rewritten, no trigger (the movement audit included) fires, and nothing historic becomes owed.
-- WRITERS: only the service role (the delivery module and its cron sweep). A session role has no INSERT / UPDATE privilege on the table (20270201110000); this BEFORE trigger is the second layer,
--   as for rbtd_approved_seq (20270128110300): a session that sets one of the three columns on an INSERT (pre-stamping sent_at would suppress the notice) or changes it on an UPDATE gets 42501.
--   The DEFINER entry points run as the owner and pass. gm_submit_movement / gm_file_movement take only columns of their allowlists, none of which is one of these.
-- Additive and harmless to the current app code (nothing reads or writes the columns until the delivery module ships). Apply BEFORE the app that uses it.
-- BACKOUT (owner script, one transaction): BEGIN; DROP TRIGGER guard_movement_reports_discipline_notice_guard ON public.guard_movement_reports; DROP FUNCTION public.guard_movement_reports_discipline_notice_guard();
--   DROP INDEX public.guard_movement_reports_discipline_notice_owed_idx; ALTER TABLE public.guard_movement_reports DROP COLUMN discipline_notice_sent_at, DROP COLUMN discipline_notice_claim, DROP COLUMN discipline_notice_claimed_at; COMMIT;
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (information_schema.columns); it names no production row and holds on a from-zero replay.
DO $pre_discipline_notice_outbox$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'guard_movement_reports' AND column_name = 'rbtd_is_discipline_case') THEN
    RAISE EXCEPTION 'discipline notice outbox: guard_movement_reports.rbtd_is_discipline_case is missing; nothing changed';
  END IF;
END
$pre_discipline_notice_outbox$;

-- DEFAULT now() is evaluated ONCE here and stored as the value every existing row reads (no rewrite); DROP DEFAULT right after keeps that value and leaves new rows NULL.
ALTER TABLE public.guard_movement_reports ADD COLUMN IF NOT EXISTS discipline_notice_sent_at timestamptz DEFAULT now();
ALTER TABLE public.guard_movement_reports ALTER COLUMN discipline_notice_sent_at DROP DEFAULT;
ALTER TABLE public.guard_movement_reports ADD COLUMN IF NOT EXISTS discipline_notice_claim uuid;
ALTER TABLE public.guard_movement_reports ADD COLUMN IF NOT EXISTS discipline_notice_claimed_at timestamptz;

COMMENT ON COLUMN public.guard_movement_reports.discipline_notice_sent_at IS 'Discipline-case notice outbox: NULL on a request_back_to_duty with rbtd_is_discipline_case = true means the admin notice is still owed; stamped when it went out or was given up after 24 h. Rows that existed when the column was added carry the migration time. Service role only.';
COMMENT ON COLUMN public.guard_movement_reports.discipline_notice_claim IS 'Discipline-case notice outbox: token of the deliverer that holds the row (lib/movements/discipline-notice.ts). Service role only.';
COMMENT ON COLUMN public.guard_movement_reports.discipline_notice_claimed_at IS 'Discipline-case notice outbox: when the claim was taken; a claim older than 15 minutes may be taken over. Service role only.';

-- the sweep reads the owed rows oldest first
CREATE INDEX IF NOT EXISTS guard_movement_reports_discipline_notice_owed_idx ON public.guard_movement_reports (created_at, id)
  WHERE movement_type = 'request_back_to_duty' AND rbtd_is_discipline_case IS TRUE AND discipline_notice_sent_at IS NULL;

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
            ELSE NEW.discipline_notice_sent_at IS DISTINCT FROM OLD.discipline_notice_sent_at OR NEW.discipline_notice_claim IS DISTINCT FROM OLD.discipline_notice_claim
              OR NEW.discipline_notice_claimed_at IS DISTINCT FROM OLD.discipline_notice_claimed_at
          END) THEN
    RAISE EXCEPTION 'guard_movement_reports: the discipline notice columns are written by the notice delivery only' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION public.guard_movement_reports_discipline_notice_guard() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS guard_movement_reports_discipline_notice_guard ON public.guard_movement_reports;
CREATE TRIGGER guard_movement_reports_discipline_notice_guard BEFORE INSERT OR UPDATE OF discipline_notice_sent_at, discipline_notice_claim, discipline_notice_claimed_at ON public.guard_movement_reports
  FOR EACH ROW EXECUTE FUNCTION public.guard_movement_reports_discipline_notice_guard();

-- replay-ok: reads the catalog only (pg_attribute, pg_trigger, pg_proc); no table rows are counted.
DO $post_discipline_notice_outbox$
DECLARE
  problems text[] := ARRAY[]::text[];
BEGIN
  IF (SELECT count(*) FROM pg_attribute WHERE attrelid = 'public.guard_movement_reports'::regclass AND NOT attisdropped
        AND attname IN ('discipline_notice_sent_at', 'discipline_notice_claim', 'discipline_notice_claimed_at')) <> 3 THEN
    problems := problems || format('the three discipline_notice_* columns are not all present');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
              WHERE d.adrelid = 'public.guard_movement_reports'::regclass AND a.attname = 'discipline_notice_sent_at') THEN
    problems := problems || format('discipline_notice_sent_at still has a default (a new row would be born stamped)');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND t.tgname = 'guard_movement_reports_discipline_notice_guard' AND NOT t.tgisinternal
                   AND t.tgtype & 31 = 23 AND t.tgenabled = 'O') THEN
    problems := problems || format('the guard trigger is missing or is not a BEFORE INSERT OR UPDATE row trigger');
  END IF;
  IF has_function_privilege('authenticated', to_regprocedure('public.guard_movement_reports_discipline_notice_guard()'), 'EXECUTE')
     OR has_function_privilege('anon', to_regprocedure('public.guard_movement_reports_discipline_notice_guard()'), 'EXECUTE') THEN
    problems := problems || format('the guard function is executable by a session role');
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'discipline notice outbox: % postcondition(s) did not hold\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_discipline_notice_outbox$;
