-- 20270109100240_movement_apply_seq.sql
--
-- A movement carries the ORDER in which it was applied, taken from a sequence (#1752, review round 2, R2-B2).
--
-- WHY. "Is there a NEWER live movement of this guard?" (the real revert gm_commit_revert_checked, 20270109100250; the bulk undo,
-- 20270109100300; newerLiveMovement in lib/movements/status-transitions.ts) compared guard_movement_audit.changed_at, which defaults to now() = the
-- START of the writing transaction. Two applications for the same guard that overlap (the second waits on the guard's employees row lock) can
-- therefore be stamped in the opposite order to the one in which they really applied; a later cancel of the really-older one then passes the
-- newer-movement check and reverts the guard while the newer movement is live. clock_timestamp() in the audit trigger is NOT an option: the stats
-- readers join guard_movement_audit.changed_at = employees_status_audit.changed_at by equality. Neither audit table nor a reader is touched here.
--
-- WHAT THIS FILE DOES.
--   1. public.guard_movement_apply_seq: a bigint sequence. Owned by the migration role; every privilege revoked from PUBLIC, anon, authenticated,
--      service_role (only the DEFINER trigger below calls nextval).
--   2. guard_movement_reports.applied_seq bigint, nullable, NO default (no table rewrite; every existing row stays NULL: its order keeps coming from
--      the old rule). The table already grants SELECT / INSERT / UPDATE / DELETE to authenticated at table level, so no column grant changes.
--   3. public.guard_movement_reports_stamp_applied_seq() + trigger guard_movement_reports_stamp_applied_seq (BEFORE INSERT OR UPDATE, FOR EACH ROW;
--      SECURITY DEFINER, SET search_path = public, pg_temp, EXECUTE for nobody):
--        INSERT with applied_to_status = true            -> applied_seq := nextval(...)
--        INSERT otherwise                                  -> applied_seq := NULL (a client value is dropped)
--        UPDATE taking applied_to_status from not-true to true -> applied_seq := nextval(...) (a re-apply after back-to-pending gets a NEW, higher number)
--        any other UPDATE (a re-flag / re-acknowledge, an edit, back-to-pending) -> applied_seq := OLD.applied_seq (a client can never set or change it)
--      A BEFORE trigger runs at row-write time, i.e. AFTER the writer holds the guard's employees row lock (gm_file_movement: lock at
--      20270109100200:424, the report INSERT at :533; gm_commit_transition (20261227100100):664 lock, :728 gm_apply_update (when the plan carries an employee flip); bulk apply
--      (20261128100000):171/187 lock, :257 INSERT; the roster import: matched employees locked FOR NO KEY UPDATE before it writes movements), so numbers increase in the
--      order in which the guard's applications really serialize. Sequence numbers are not transactional: gaps are expected and harmless.
--   The audit trigger snapshots the whole row, so applied_seq appears in guard_movement_audit.new_row / old_row and in changed_fields of the update
--   that stamps it. The edit rules (appliedStateEvidence, bulk undo check 2) look only at movement_type / detachment_id / borrowed_to_detachment_id /
--   guard_id in changed_fields, so applied_seq is not an edit. No view or select * depends on the column list (security_invoker views read named columns).
--
-- ORDERING RULE (used by 20270109100250, 20270109100300 and newerLiveMovement): when BOTH movements carry applied_seq, the higher one was applied
-- later; otherwise the old rule (latest apply event in guard_movement_audit, else reviewed_at, else created_at; ties created_at, then id).
--
-- LIVE ORDER. Apply BEFORE the merge, with the same owner go as 20270109100200 and 20270109100250 (dry run first inside begin; ... rollback;;
-- never supabase db push). The new application reads applied_seq, so the column must exist from its first request; the old application ignores it.
-- Effect checks (never the ledger): information_schema.columns shows applied_seq bigint, is_nullable YES, column_default NULL;
-- pg_class relkind S for guard_movement_apply_seq whose relacl names only its owner; pg_trigger has guard_movement_reports_stamp_applied_seq (tgenabled O);
-- the trigger function has prosecdef true, proconfig search_path=public, pg_temp, and no EXECUTE for anon / authenticated / service_role / PUBLIC.
-- ROLLBACK (revert the application commit FIRST): DROP TRIGGER IF EXISTS guard_movement_reports_stamp_applied_seq ON public.guard_movement_reports;
-- then DROP FUNCTION IF EXISTS public.guard_movement_reports_stamp_applied_seq(); the column and the sequence may stay.
--
-- replay-ok: the closing DO block reads only pg_catalog entries this migration has just created; it holds on a from-zero replay exactly as on production.

-- table-grant-ok: guard_movement_apply_seq — server-only: no session role needs it; the SECURITY DEFINER trigger function below (owner) is the only caller of nextval, so every privilege is revoked.
CREATE SEQUENCE IF NOT EXISTS public.guard_movement_apply_seq AS bigint;
REVOKE ALL ON SEQUENCE public.guard_movement_apply_seq FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON SEQUENCE public.guard_movement_apply_seq IS 'The order in which movements were applied (#1752, R2-B2): stamped into guard_movement_reports.applied_seq by guard_movement_reports_stamp_applied_seq. No grants; gaps are normal.';

ALTER TABLE public.guard_movement_reports ADD COLUMN IF NOT EXISTS applied_seq bigint;
COMMENT ON COLUMN public.guard_movement_reports.applied_seq IS 'Order of application (#1752, R2-B2): nextval(guard_movement_apply_seq) taken when the row becomes applied (insert with applied_to_status, or an update not-true -> true). NULL for rows applied before this column existed and for rows never applied; set only by the trigger, a client value is discarded.';

CREATE OR REPLACE FUNCTION public.guard_movement_reports_stamp_applied_seq()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.applied_seq := CASE WHEN NEW.applied_to_status IS TRUE THEN nextval('public.guard_movement_apply_seq') END;
  ELSIF NEW.applied_to_status IS TRUE AND OLD.applied_to_status IS DISTINCT FROM TRUE THEN
    NEW.applied_seq := nextval('public.guard_movement_apply_seq');
  ELSE
    NEW.applied_seq := OLD.applied_seq;
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION public.guard_movement_reports_stamp_applied_seq() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.guard_movement_reports_stamp_applied_seq() IS 'BEFORE INSERT OR UPDATE trigger of guard_movement_reports (#1752, R2-B2): stamps applied_seq from guard_movement_apply_seq when the row becomes applied; otherwise keeps the old value (NULL on a non-applied insert), so a client can never set or change it. SECURITY DEFINER (the sequence has no grants), search_path pinned, EXECUTE for nobody.';

DROP TRIGGER IF EXISTS guard_movement_reports_stamp_applied_seq ON public.guard_movement_reports;
CREATE TRIGGER guard_movement_reports_stamp_applied_seq
  BEFORE INSERT OR UPDATE ON public.guard_movement_reports
  FOR EACH ROW EXECUTE FUNCTION public.guard_movement_reports_stamp_applied_seq();

-- replay-ok: reads the catalog only; no table rows are counted.
DO $verify_movement_apply_seq$
DECLARE
  v_fn constant regprocedure := 'public.guard_movement_reports_stamp_applied_seq()'::regprocedure;
  v_seq constant regclass := 'public.guard_movement_apply_seq'::regclass;
  problems text[] := ARRAY[]::text[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'guard_movement_reports' AND column_name = 'applied_seq'
                    AND data_type = 'bigint' AND is_nullable = 'YES' AND column_default IS NULL) THEN
    problems := problems || 'applied_seq is not a nullable bigint with no default'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = v_seq AND (c.relkind <> 'S' OR EXISTS (SELECT 1 FROM aclexplode(coalesce(c.relacl, acldefault('s', c.relowner))) x WHERE x.grantee <> c.relowner)))
     OR has_sequence_privilege('anon', v_seq, 'USAGE') OR has_sequence_privilege('authenticated', v_seq, 'USAGE')
     OR has_sequence_privilege('service_role', v_seq, 'USAGE') OR has_sequence_privilege('anon', v_seq, 'SELECT')
     OR has_sequence_privilege('authenticated', v_seq, 'SELECT') OR has_sequence_privilege('service_role', v_seq, 'SELECT') THEN
    problems := problems || 'the sequence is not closed to every session role'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_movement_reports'::regclass
                   AND t.tgname = 'guard_movement_reports_stamp_applied_seq' AND t.tgfoid = v_fn AND t.tgenabled = 'O'
                   AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2 AND (t.tgtype & 4) = 4 AND (t.tgtype & 16) = 16) THEN
    problems := problems || 'the BEFORE INSERT OR UPDATE row trigger is missing'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn
               AND NOT (p.prosecdef AND p.proconfig @> ARRAY['search_path=public, pg_temp'])) THEN
    problems := problems || 'trigger function is not SECURITY DEFINER with search_path=public, pg_temp'::text;
  END IF;
  IF has_function_privilege('anon', v_fn, 'EXECUTE') OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
     OR has_function_privilege('service_role', v_fn, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_fn AND x.grantee = 0) THEN
    problems := problems || 'trigger function is EXECUTE-able by a session role or PUBLIC'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'movement_apply_seq postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_movement_apply_seq$;
