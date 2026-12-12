-- Auto-close PR 2b, T5 (B3): the bypass guard for the IDOF "close automatically?" answer.
--
-- !!! APPLY ONLY ON ITS OWN EXPLICIT GO, AFTER THE 2b DEPLOY IS CONFIRMED LIVE. !!!
-- The live IDOF form writes qualifying lines (temporary, with an end date, the store's last) straight from the session; this trigger refuses
-- exactly that shape, so applying it BEFORE the 2b code (which writes through save_idof_entry) is live would make every temporary-line save
-- fail. Old code + this trigger is NOT harmless. Rollback: DROP TRIGGER idof_entries_auto_close_guard ON public.idof_entries (first, before
-- reverting any 2b code).
--
-- What it refuses, for SESSION roles only (current_user in authenticated / anon, the roles PostgREST switches to; invariant #17 "INVOKER guards
-- use current_user"; a session cannot change current_user):
--   (a) a statement that sets or changes any of the three answer columns (only save_idof_entry, running as service_role, may);
--   (b) a resulting row that is QUALIFYING (store active, temporary, end date, no other line ending later or open) with no answer.
-- service_role (the RPC, imports) and definer functions (augmentation RPCs run as the owner) are exempt by current_user. It takes NO lock (it
-- cannot invert the closer's lock order) and an unrelated update (flag, hours, accounting marks) does not fire it: the trigger column list
-- excludes them, so a legacy unanswered last line stays editable.

CREATE OR REPLACE FUNCTION public.idof_entries_auto_close_guard()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN new;
  END IF;
  IF tg_op = 'INSERT' THEN
    IF new.auto_close_when_ended IS NOT NULL OR new.auto_close_answered_by IS NOT NULL OR new.auto_close_answered_at IS NOT NULL THEN
      RAISE EXCEPTION 'The automatic-closing answer is saved through the IDOF form only.' USING ERRCODE = '23514';
    END IF;
  ELSIF new.auto_close_when_ended IS DISTINCT FROM old.auto_close_when_ended
     OR new.auto_close_answered_by IS DISTINCT FROM old.auto_close_answered_by
     OR new.auto_close_answered_at IS DISTINCT FROM old.auto_close_answered_at THEN
    RAISE EXCEPTION 'The automatic-closing answer is saved through the IDOF form only.' USING ERRCODE = '23514';
  END IF;
  IF new.post_type = 'temporary' AND new.end_date IS NOT NULL AND new.auto_close_when_ended IS NULL
     AND EXISTS (SELECT 1 FROM public.detachments d WHERE d.id = new.detachment_id AND d.status IN ('operational', 'single_post'))
     AND NOT EXISTS (SELECT 1 FROM public.idof_entries o
                      WHERE o.detachment_id = new.detachment_id AND o.id IS DISTINCT FROM new.id AND (o.end_date IS NULL OR o.end_date > new.end_date)) THEN
    RAISE EXCEPTION 'Choose whether this store should close automatically when this line ends.' USING ERRCODE = '23514';
  END IF;
  RETURN new;
END $$;

DROP TRIGGER IF EXISTS idof_entries_auto_close_guard ON public.idof_entries;
CREATE TRIGGER idof_entries_auto_close_guard
  BEFORE INSERT OR UPDATE OF post_type, end_date, detachment_id, auto_close_when_ended, auto_close_answered_by, auto_close_answered_at
  ON public.idof_entries FOR EACH ROW EXECUTE FUNCTION public.idof_entries_auto_close_guard();

-- ── Postcondition ───────────────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_fn regprocedure := to_regprocedure('public.idof_entries_auto_close_guard()');
  v_cfg text[];
  v_def text;
BEGIN
  IF v_fn IS NULL THEN
    problems := problems || format('function idof_entries_auto_close_guard() is missing');
  ELSE
    SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = v_fn::oid;
    IF (SELECT prosecdef FROM pg_proc WHERE oid = v_fn::oid) THEN problems := problems || format('idof_entries_auto_close_guard must be SECURITY INVOKER'); END IF;
    IF v_cfg IS NULL OR NOT (v_cfg @> ARRAY['search_path=public, pg_temp']) THEN problems := problems || format('idof_entries_auto_close_guard search_path is not pinned'); END IF;
    IF position('FOR UPDATE' IN (SELECT prosrc FROM pg_proc WHERE oid = v_fn::oid)) > 0 OR position('FOR SHARE' IN (SELECT prosrc FROM pg_proc WHERE oid = v_fn::oid)) > 0 THEN
      problems := problems || format('idof_entries_auto_close_guard must take no lock');
    END IF;
  END IF;
  SELECT pg_get_triggerdef(t.oid) INTO v_def FROM pg_trigger t WHERE t.tgrelid = 'public.idof_entries'::regclass AND t.tgname = 'idof_entries_auto_close_guard' AND NOT t.tgisinternal;
  IF v_def IS NULL THEN
    problems := problems || format('trigger idof_entries_auto_close_guard is missing');
  ELSIF v_def NOT LIKE 'CREATE TRIGGER%BEFORE INSERT OR UPDATE OF post_type, end_date, detachment_id, auto_close_when_ended, auto_close_answered_by, auto_close_answered_at ON%FOR EACH ROW%' THEN
    problems := problems || format('trigger idof_entries_auto_close_guard has the wrong shape: %s', v_def);
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'idof_auto_close_guard: % postcondition(s) failed:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END $$;
