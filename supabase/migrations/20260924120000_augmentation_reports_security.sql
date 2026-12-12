-- 20260924120000_augmentation_reports_security.sql
--
-- Close the augmentation-report write gaps found by the 2026-09-23 Codex review
-- (confirmed on the live catalog by an adversarial Fable pass). Prod had ZERO
-- augmentation_reports rows when this was written, so nothing was exploited and
-- no data needs repair — this lands before anyone starts using the workflow.
--
-- 1. "aug: insert own" checked only `is_active_user() AND submitted_by =
--    auth.uid()`. Every column the approval workflow owns was writable on
--    INSERT, straight through PostgREST with the anon key + any session:
--      * review_status = 'approved' (the CHECK allows it) — a guard could file
--        an already-approved report for ANY detachment, widening the DAR post
--        picker and every approved-report reader;
--      * idof_entry_id = <any idof_entries.id> — and unapprove_augmentation_report
--        then ran `DELETE FROM idof_entries WHERE id = r.idof_entry_id`, so an
--        admin's routine Un-approve deleted whatever ledger line the filer had
--        pointed at, including a PERMANENT billed one;
--      * reviewer_id / reviewed_at / completed_at / completed_by — forged review
--        and closeout trails.
--    The new check pins the workflow columns to their filing state and scopes the
--    detachment EXACTLY the way the app path does (supervisors-portal
--    daily-reports actions.ts: requireSupervisorOrAdmin + assertDetachmentAccess):
--    an admin, or a profile holding the supervisor ROLE whose own employee
--    record (user_id, or an alias login in linked_user_ids) is on that
--    detachment's detachment_supervisors roster. Deliberately NOT
--    is_inspection_supervisor(): that helper checks no role (an SA with a roster
--    row would pass, and the app rejects SAs) and admits temporary DAR coverage
--    judged by now() with a 12-hour tail, which the filing action never grants
--    (Codex recheck, 2026-09-24).
--
-- 2. The three service-role RPCs that touch the linked ledger row now only touch
--    a row that really is this report's temporary line (`augmentation_report_id
--    = r.id AND post_type = 'temporary'`) — belt and braces behind (1), and it
--    also covers any row forged before this migration.
--
-- 3. set_augmentation_report_end_date refused nothing but end < start: it moved
--    the end date of a completed or rejected report (reopening a closed ledger
--    window with no status change). It now requires pending/approved. The
--    ownership/detachment check lives in the server action
--    (setAugmentationEndDate) — auth.uid() is NULL under the service role, so it
--    cannot live here (see 20260904175000).
--
-- 4. hours had no bounds; approve copies it into idof_entries.hours_per_day.
--    A per-guard daily figure outside (0, 24] is never real.
--
-- GRANTS: CREATE OR REPLACE keeps the existing ACL (service_role only, per
-- 20260904175000), and the functions_born_closed event trigger (20260923140000)
-- strips PUBLIC at creation anyway. Both are restated explicitly below so this
-- file is correct on its own, whatever the starting ACL.

BEGIN;

-- ── 1. Insert policy ────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "aug: insert own" ON public.augmentation_reports;
CREATE POLICY "aug: insert own" ON public.augmentation_reports
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT public.is_active_user())
    AND submitted_by = (SELECT auth.uid())
    AND review_status = 'pending'
    AND idof_entry_id IS NULL
    AND reviewer_id IS NULL
    AND reviewed_at IS NULL
    AND reviewer_notes IS NULL
    AND completed_at IS NULL
    AND completed_by IS NULL
    AND (
      (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid()))
        @> ARRAY['admin'::text]
      OR (
        (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid()))
          @> ARRAY['supervisor'::text]
        AND EXISTS (
          SELECT 1
            FROM public.detachment_supervisors ds
            JOIN public.employees e ON e.id = ds.employee_id
           WHERE ds.detachment_id = augmentation_reports.detachment_id
             AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
        )
      )
    )
  );

-- ── 4. Hours bound ──────────────────────────────────────────────────────────
ALTER TABLE public.augmentation_reports
  DROP CONSTRAINT IF EXISTS augmentation_reports_hours_check;
ALTER TABLE public.augmentation_reports
  ADD CONSTRAINT augmentation_reports_hours_check
  CHECK (hours IS NULL OR (hours > 0 AND hours <= 24));

-- ── 2 + 3. RPCs (bodies restated from the LIVE prod definitions, 2026-09-24) ─
CREATE OR REPLACE FUNCTION public.set_augmentation_report_end_date(p_report_id uuid, p_end_date date, p_actor uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE r public.augmentation_reports%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.augmentation_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'report % not found', p_report_id; END IF;
  IF r.review_status NOT IN ('pending', 'approved') THEN
    RAISE EXCEPTION 'report % is %; only a pending or approved report can change its end date',
      p_report_id, r.review_status;
  END IF;
  IF p_end_date < r.report_date THEN RAISE EXCEPTION 'end_date < report_date'; END IF;
  UPDATE public.augmentation_reports SET end_date = p_end_date, updated_at = now() WHERE id = p_report_id;
  IF r.idof_entry_id IS NOT NULL THEN
    UPDATE public.idof_entries SET end_date = p_end_date
     WHERE id = r.idof_entry_id AND augmentation_report_id = r.id AND post_type = 'temporary';
  END IF;
END $function$;

CREATE OR REPLACE FUNCTION public.unapprove_augmentation_report(p_report_id uuid, p_reviewer uuid, p_reason text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE r public.augmentation_reports%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.augmentation_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'report % not found', p_report_id; END IF;
  IF r.review_status <> 'approved' THEN RAISE EXCEPTION 'report % is not approved', p_report_id; END IF;
  IF coalesce(btrim(p_reason),'') = '' THEN RAISE EXCEPTION 'reason required'; END IF;
  IF r.idof_entry_id IS NOT NULL THEN
    DELETE FROM public.idof_entries
     WHERE id = r.idof_entry_id AND augmentation_report_id = r.id AND post_type = 'temporary';
  END IF;
  UPDATE public.augmentation_reports
    SET idof_entry_id = NULL, review_status = 'rejected', reviewer_notes = p_reason,
        reviewer_id = p_reviewer, reviewed_at = now(), updated_at = now()
    WHERE id = p_report_id;
END $function$;

CREATE OR REPLACE FUNCTION public.complete_augmentation_report(p_report_id uuid, p_actor uuid, p_final_end_date date DEFAULT NULL::date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE r public.augmentation_reports%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.augmentation_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'report % not found', p_report_id; END IF;
  IF r.review_status <> 'approved' THEN RAISE EXCEPTION 'report % is not approved', p_report_id; END IF;
  IF p_final_end_date IS NOT NULL AND p_final_end_date <> r.end_date THEN
    IF p_final_end_date < r.report_date THEN RAISE EXCEPTION 'end_date < report_date'; END IF;
    UPDATE public.augmentation_reports SET end_date = p_final_end_date WHERE id = p_report_id;
    IF r.idof_entry_id IS NOT NULL THEN
      UPDATE public.idof_entries SET end_date = p_final_end_date
       WHERE id = r.idof_entry_id AND augmentation_report_id = r.id AND post_type = 'temporary';
    END IF;
  END IF;
  UPDATE public.augmentation_reports
    SET review_status = 'completed', completed_at = now(), completed_by = p_actor, updated_at = now()
    WHERE id = p_report_id;
END $function$;

REVOKE EXECUTE ON FUNCTION public.set_augmentation_report_end_date(uuid, date, uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.unapprove_augmentation_report(uuid, uuid, text)     FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.complete_augmentation_report(uuid, uuid, date)      FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.set_augmentation_report_end_date(uuid, date, uuid) TO service_role;
GRANT  EXECUTE ON FUNCTION public.unapprove_augmentation_report(uuid, uuid, text)     TO service_role;
GRANT  EXECUTE ON FUNCTION public.complete_augmentation_report(uuid, uuid, date)      TO service_role;

-- ── Postcondition (accumulate, raise once) ──────────────────────────────────
DO $verify$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_check text;
  v_fn text;
BEGIN
  SELECT with_check INTO v_check FROM pg_policies
   WHERE schemaname = 'public' AND tablename = 'augmentation_reports' AND policyname = 'aug: insert own';
  IF v_check IS NULL THEN
    problems := problems || format('policy "aug: insert own" is missing');
  ELSE
    IF v_check NOT LIKE '%review_status = ''pending''%' THEN
      problems := problems || format('"aug: insert own" does not pin review_status to pending');
    END IF;
    IF v_check NOT LIKE '%idof_entry_id IS NULL%' THEN
      problems := problems || format('"aug: insert own" does not pin idof_entry_id to NULL');
    END IF;
    IF v_check NOT LIKE '%detachment_supervisors%' THEN
      problems := problems || format('"aug: insert own" has no detachment scope');
    END IF;
    IF v_check NOT LIKE '%ARRAY[''supervisor''::text]%' THEN
      problems := problems || format('"aug: insert own" does not require the supervisor role');
    END IF;
    IF v_check LIKE '%is_inspection_supervisor%' THEN
      problems := problems || format('"aug: insert own" admits DAR coverage windows the filing action does not');
    END IF;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.augmentation_reports'::regclass
                    AND conname = 'augmentation_reports_hours_check') THEN
    problems := problems || format('augmentation_reports_hours_check is missing');
  END IF;

  FOREACH v_fn IN ARRAY ARRAY[
    'public.set_augmentation_report_end_date(uuid, date, uuid)',
    'public.unapprove_augmentation_report(uuid, uuid, text)',
    'public.complete_augmentation_report(uuid, uuid, date)'
  ] LOOP
    IF has_function_privilege('anon', v_fn, 'EXECUTE') THEN
      problems := problems || format('anon can EXECUTE %s', v_fn);
    END IF;
    IF has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
      problems := problems || format('authenticated can EXECUTE %s', v_fn);
    END IF;
    IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
      problems := problems || format('service_role cannot EXECUTE %s', v_fn);
    END IF;
    IF (SELECT prosrc FROM pg_proc WHERE oid = v_fn::regprocedure)
       NOT LIKE '%augmentation_report_id = r.id AND post_type = ''temporary''%' THEN
      problems := problems || format('%s does not guard the linked ledger row', v_fn);
    END IF;
  END LOOP;

  IF (SELECT prosrc FROM pg_proc WHERE oid = 'public.set_augmentation_report_end_date(uuid, date, uuid)'::regprocedure)
     NOT LIKE '%NOT IN (''pending'', ''approved'')%' THEN
    problems := problems || format('set_augmentation_report_end_date has no status guard');
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION '20260924120000: % postcondition(s) failed:%', cardinality(problems),
      E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END
$verify$;

COMMIT;
