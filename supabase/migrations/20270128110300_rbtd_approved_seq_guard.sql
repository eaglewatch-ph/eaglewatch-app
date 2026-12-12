-- #2900 PR 3, file A4 (R1-B2): guard_movement_reports.rbtd_approved_seq is written by the movement functions only, as applied_seq is (20270109100240).
-- BEFORE: the column (20270128110000) rode the table-level UPDATE / INSERT grant of authenticated, so a Deployment editor could clear the approval stamp of an approved back-to-duty request;
--   the checked close (20270128110200) reads NULL as "approved before the stamp existed" and then accepts an otherwise eligible order that was applied BEFORE the approval.
-- NOW: a BEFORE INSERT OR UPDATE OF rbtd_approved_seq trigger refuses (42501) a session role (authenticated / anon) that sets the column on an INSERT or changes it on an UPDATE, at trigger depth 1.
--   The only writers are DEFINER functions (gm_review_movement stamps it at an approval and clears it when the approval is undone; gm_revert_movement derives from it), which run as the owner and pass.
-- Same shape as the exit-link guard of 20270128130000 (INVOKER trigger function, search_path pinned, EXECUTE for nobody). It adds no grant and changes no function.
-- R2-B3: the stamp no longer depends on the writer. A BEFORE UPDATE OF review_status trigger (SECURITY DEFINER, the sequence has no grants; as applied_seq's 20270109100240) stamps rbtd_approved_seq whenever a request
--   moves into approved_back_to_duty, so a Deployment editor's direct review_status update gets a stamp too (never a NULL "approved before the stamp" request). The walk-back into approved_back_to_duty
--   (from back_to_duty) keeps the original stamp when it carries one. It fires after the guard above (name order), which therefore never sees the stamp it takes.
-- R4-B1: the stamp is taken on EVERY entry into approved_back_to_duty (from needs_review, cancelled, withdrawn or any status, not only pending / flagged); only a walk-back from back_to_duty that already carries a stamp keeps it,
--   and a write that leaves the status approved changes nothing (an approval from before the stamp existed stays NULL = legacy).
-- R3-B1: the same trigger also fires BEFORE INSERT of a row born approved_back_to_duty (an admin-tier Deployment editor may insert one directly): it is stamped too, so the close never reads a NULL "approved before the stamp" on it.
-- R2-B4: public._gm_order_applied_clean(uuid) (owner-only, as _gm_prior_store_ok): did this record apply AS an assignment order (the apply-time audit snapshot) and stay one (no post-apply edit of its type / guard / stores: the R1-B1 audit
--   rule of gm_revert_movement / bulk undo). R3-B2: the application is identified by the applied_seq the audit snapshots carry (the order's current one), never by changed_at (an update's changed_at is its transaction START, so a transaction begun
--   before the apply can edit and restore the order with audit rows that sort before the apply row): the apply row is the one that takes that applied_seq, an edit is any update whose old and new snapshots both carry it. No applied_seq = false (fail closed). gm_review_movement's back-to-duty close (20270128110200) refuses bad_link unless it is true, so a leave applied and RETYPED to an order later can no longer close a request once HR puts the guard
--   back on duty at the store (hr_apply_employee_posting writes no movement). No apply-time audit = false (fail closed). Called at run time, so this file may follow the restatement.
-- BACKOUT (owner script, one transaction): BEGIN; SET LOCAL lock_timeout = '5s'; (first re-run the gm_review_movement statement of 20270128110200 without the _gm_order_applied_clean call, then) DROP FUNCTION public._gm_order_applied_clean(uuid); DROP TRIGGER guard_movement_reports_rbtd_approved_seq_stamp ON public.guard_movement_reports; DROP FUNCTION public.guard_movement_reports_rbtd_approved_seq_stamp();
--   DROP TRIGGER guard_movement_reports_rbtd_approved_seq_guard ON public.guard_movement_reports; DROP FUNCTION public.guard_movement_reports_rbtd_approved_seq_guard(); COMMIT;
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (information_schema.columns); it names no production row and holds on a from-zero replay.
DO $pre_rbtd_approved_seq_guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'guard_movement_reports' AND column_name = 'rbtd_approved_seq') THEN
    RAISE EXCEPTION 'rbtd_approved_seq guard: the column is missing (20270128110000 not applied); nothing changed';
  END IF;
END
$pre_rbtd_approved_seq_guard$;

CREATE OR REPLACE FUNCTION public.guard_movement_reports_rbtd_approved_seq_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  -- the approval stamp the back-to-duty close orders by: a session may not set, change or clear it (depth 1); the DEFINER functions run as the owner and pass
  IF pg_trigger_depth() = 1 AND current_user IN ('authenticated', 'anon')
     AND (CASE TG_OP WHEN 'INSERT' THEN NEW.rbtd_approved_seq IS NOT NULL ELSE NEW.rbtd_approved_seq IS DISTINCT FROM OLD.rbtd_approved_seq END) THEN
    RAISE EXCEPTION 'guard_movement_reports: rbtd_approved_seq is written by the movement review functions only' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION public.guard_movement_reports_rbtd_approved_seq_guard() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS guard_movement_reports_rbtd_approved_seq_guard ON public.guard_movement_reports;
CREATE TRIGGER guard_movement_reports_rbtd_approved_seq_guard BEFORE INSERT OR UPDATE OF rbtd_approved_seq ON public.guard_movement_reports
  FOR EACH ROW EXECUTE FUNCTION public.guard_movement_reports_rbtd_approved_seq_guard();

CREATE OR REPLACE FUNCTION public.guard_movement_reports_rbtd_approved_seq_stamp()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF TG_OP = 'INSERT' OR (OLD.review_status <> 'approved_back_to_duty' AND NOT (OLD.review_status = 'back_to_duty' AND OLD.rbtd_approved_seq IS NOT NULL)) THEN   -- every entry into approval (born approved, or from any other status); only a walk-back from back_to_duty that already carries a stamp, or a write that leaves it approved, keeps its stamp
    NEW.rbtd_approved_seq := nextval('public.guard_movement_apply_seq');   -- the approval's place in the apply order, taken whoever wrote the status (a session's direct insert or update included)
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION public.guard_movement_reports_rbtd_approved_seq_stamp() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS guard_movement_reports_rbtd_approved_seq_stamp ON public.guard_movement_reports;
CREATE TRIGGER guard_movement_reports_rbtd_approved_seq_stamp BEFORE INSERT OR UPDATE OF review_status ON public.guard_movement_reports
  FOR EACH ROW WHEN (NEW.review_status = 'approved_back_to_duty') EXECUTE FUNCTION public.guard_movement_reports_rbtd_approved_seq_stamp();

CREATE OR REPLACE FUNCTION public._gm_order_applied_clean(p_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH r AS (SELECT m.guard_id::text AS g, m.detachment_id::text AS d, m.borrowed_to_detachment_id::text AS b, m.applied_seq::text AS s FROM public.guard_movement_reports m
              WHERE m.id = p_id AND m.movement_type = 'assignment_order' AND m.applied_seq IS NOT NULL)
  SELECT EXISTS (SELECT 1 FROM public.guard_movement_audit a, r WHERE a.movement_id = p_id AND a.new_row->>'applied_to_status' = 'true' AND a.new_row->>'applied_seq' = r.s
                    AND (a.op = 'insert' OR (a.op = 'update' AND a.old_row->>'applied_seq' IS DISTINCT FROM r.s))
                    AND a.new_row->>'movement_type' = 'assignment_order' AND a.new_row->>'guard_id' IS NOT DISTINCT FROM r.g
                    AND a.new_row->>'detachment_id' IS NOT DISTINCT FROM r.d AND a.new_row->>'borrowed_to_detachment_id' IS NOT DISTINCT FROM r.b)
     AND NOT EXISTS (SELECT 1 FROM public.guard_movement_audit a, r WHERE a.movement_id = p_id AND a.op = 'update' AND a.old_row->>'applied_seq' = r.s AND a.new_row->>'applied_seq' = r.s
                    AND a.changed_fields && ARRAY['movement_type', 'guard_id', 'detachment_id', 'borrowed_to_detachment_id'])
$function$;
REVOKE ALL ON FUNCTION public._gm_order_applied_clean(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- replay-ok: reads the catalog only (pg_trigger, pg_proc); no table rows are counted.
DO $post_rbtd_approved_seq_guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND t.tgname = 'guard_movement_reports_rbtd_approved_seq_guard' AND NOT t.tgisinternal AND t.tgtype & 20 = 20 AND t.tgenabled = 'O')
     OR has_function_privilege('authenticated', to_regprocedure('public.guard_movement_reports_rbtd_approved_seq_guard()'), 'EXECUTE')
     OR has_function_privilege('anon', to_regprocedure('public.guard_movement_reports_rbtd_approved_seq_guard()'), 'EXECUTE') THEN
    RAISE EXCEPTION 'rbtd_approved_seq guard postcondition: the trigger is missing, does not cover INSERT and UPDATE, or its function is executable by a session role';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND t.tgname = 'guard_movement_reports_rbtd_approved_seq_stamp' AND NOT t.tgisinternal
                   AND t.tgtype & 31 = 23 AND t.tgenabled = 'O' AND t.tgqual IS NOT NULL AND p.prosecdef AND p.proconfig @> ARRAY['search_path=public, pg_temp'])
     OR has_function_privilege('authenticated', to_regprocedure('public.guard_movement_reports_rbtd_approved_seq_stamp()'), 'EXECUTE')
     OR has_function_privilege('anon', to_regprocedure('public.guard_movement_reports_rbtd_approved_seq_stamp()'), 'EXECUTE') THEN
    RAISE EXCEPTION 'rbtd_approved_seq stamp postcondition: the trigger is missing, is not a conditional BEFORE INSERT OR UPDATE row trigger, or its function is not DEFINER / is executable by a session role';
  END IF;
END
$post_rbtd_approved_seq_guard$;
DO $post_gm_order_applied_clean$
BEGIN
  IF to_regprocedure('public._gm_order_applied_clean(uuid)') IS NULL OR has_function_privilege('authenticated', to_regprocedure('public._gm_order_applied_clean(uuid)'), 'EXECUTE')
     OR has_function_privilege('anon', to_regprocedure('public._gm_order_applied_clean(uuid)'), 'EXECUTE') OR has_function_privilege('service_role', to_regprocedure('public._gm_order_applied_clean(uuid)'), 'EXECUTE') THEN
    RAISE EXCEPTION '_gm_order_applied_clean postcondition: the helper is missing or executable by a session role';
  END IF;
END
$post_gm_order_applied_clean$;
