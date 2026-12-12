-- The nightly auto-return follows the ONE return rule, skips busy guards, handles each guard atomically and tells admins (PR 4b, migration C of 4b).
--
-- PURPOSE. public.cron_return_due_borrowed() (20260603150100) sent EVERY guard with a due loan back to that loan's prior store, row by row,
-- with no ORDER BY: a guard with two open loans was restored by whichever loan the scan reached first (Home or Site A), a guard who had
-- resigned, gone on leave or been moved by an Assignment Order since was left alone but the loan was stamped without anyone being told, a
-- guard another transaction held locked stalled or aborted the whole nightly run, and one failing row (a raising trigger) rolled back every
-- other guard's return. It also never looked at the home store: a guard could be put back on a store that had been terminated meanwhile.
-- This migration replaces it, SAME signature, SECURITY DEFINER, service_role-only EXECUTE, with:
--
-- 1. THE ONE RETURN RULE (plan O20, the same as gm_return_borrowed in 20261118120100). A loan X is restorable only when ALL hold:
--      (a) X is the guard's ONLY open loan (on_duty_borrowed, review_status borrowed, returned_at NULL);
--      (b) X.prior_status is not NULL and not 'borrowed' (so prior_detachment_id is the exact home);
--      (c) the employee row shows X's state: status 'borrowed' and detachment = COALESCE(X.borrowed_to_detachment_id, X.prior_detachment_id).
--    Restorable -> status 'on_duty', detachment = X.prior_detachment_id, returned_at = now(), returned_by stays NULL (the null-actor,
--    same-instant flip that compute_deployment_stats hunk (d) counts as a filed return). Otherwise the DUE loans are stamped only and the
--    guard is left exactly as they are. No timestamp ever decides ownership.
--
-- 2. B9 (owner decision 2026-11-12, "close loan, leave guard, notify"). For the restorable sole loan the function asks
--    public.gm_closed_store_conflict(cur_status, cur_det, 'on_duty', prior_detachment_id) (p_lock default true; 3a, 20261111210000) AFTER the
--    employee and loan locks. A conflict (the home store is terminated) does NOT move the guard: the loan is stamped, counted, and the
--    not_moved notice is raised. The loan is then closed, so the next run does not repeat the notice. A loan that is NOT restorable never
--    calls the helper (a stamp moves nobody). #1778's planned 3b has nothing left to change on this cron.
--
-- 3. LOCKS (O11). Per guard, ORDER BY guard_id: the employee row FOR NO KEY UPDATE SKIP LOCKED; then the guard's open loans, ORDER BY id,
--    FOR NO KEY UPDATE SKIP LOCKED, their ids collected into an array (never count(*) .. FOR UPDATE, which PostgreSQL rejects); a guard whose
--    row or any open loan is locked by someone else is SKIPPED as a whole (retried tomorrow: expected_return < today stays true). The open
--    loans are counted AFTER the employee lock (every writer that files a loan takes the employee row first), so a guard with fewer locked
--    loans than open loans is skipped too and the sole-loan test is never judged from half the loans. Lock order everywhere: employee row,
--    then the loans, then (inside the helper) the store row FOR SHARE; the same order as gm_return_borrowed / gm_cancel_loan_safely /
--    gm_commit_transition. SKIP LOCKED (not a wait) also avoids a deadlock with bulk_undo_guard_movement, which locks the movement first
--    (#1713). The number of skipped guards is logged once at the end, constant text. lock_timeout is not relied on.
--
-- 4. PER-GUARD ATOMICITY (O25). Each guard runs in its own BEGIN .. EXCEPTION WHEN OTHERS block: the stamps, the restore, its audit row and
--    the notice commit or roll back together. A failure (a raising trigger, a failing notice insert, 55P03 inside the helper) skips just that
--    guard with a RAISE WARNING (constant text, the guard id only, h14); its loans stay due for tomorrow and the other guards are unaffected.
--    The return value counts only loans actually stamped (the count of one guard is added after its block committed). OTHERS never catches
--    query_canceled, so a statement timeout still stops the run.
--
-- 5. THE ADMIN NOTICE (O17, O18). One row in public.admin_notifications per guard per run, written directly by this SECURITY DEFINER function
--    (the table has no INSERT policy for sessions; pattern of notify_new_website_lead), gated on the registry kill switch
--    (notification_registry source 'admin', key 'deployment.loan_return_check', seeded below): enabled = false writes no notice and the loans
--    are processed all the same. reason 'several_loans' = the guard had two or more open loans (due ones stamped, guard untouched);
--    'not_moved' = the sole loan was only stamped (not restorable, or B9's closed home store). NO notice for a plain restorable loan. Constant
--    title and body per reason (no name); resource_type 'employees', resource_id = the guard, payload {guard_id, guard_code, reason,
--    loans_closed}. lib/notifications/admin-notification-href.ts opens Borrowed Guards on the guard code.
--
-- cron.schedule('borrowed-auto-return', ...) of 20260603150100 is NOT repeated: it calls this function by name.
-- Header (h33): the live body carried exactly ONE SET, search_path = public; the ONE deliberate change is search_path = public, pg_temp
-- (pinned by lib/deployment-stats/__tests__/cron-return-body-parity.test.ts). No lock_timeout is added: the loop never waits on a row; the
-- helper carries its own 5 s.
--
-- DEPLOY (owner go, per the plan's "Deploy order" C; migration A and B first). Dry run inside begin; ... rollback; including
--   select public.cron_return_due_borrowed();
-- and a read of the notices it would insert (select type, title, resource_id, payload from public.admin_notifications where type =
-- 'deployment.loan_return_check') BEFORE the rollback: the dry run stamps real loans inside the transaction, nothing persists. Apply with
-- ONE apply_migration. Effect checks (never the ledger): md5(pg_get_functiondef) and proconfig = {search_path=public, pg_temp};
-- has_function_privilege: service_role true, anon / authenticated false, no PUBLIC entry in proacl; the registry row exists and is enabled;
-- the cron job 'borrowed-auto-return' still calls the function. The first run after the apply can close several loans at once (every
-- sole loan the old rule would have moved but the new rule only stamps, plus the several-loan guards) and writes one notice for each.
--
-- ROLLBACK: restore the 20260603150100 body and the 20260907100000 ACL verbatim:
--   sed -n '8,39p' supabase/migrations/20260603150100_cron_return_due_borrowed.sql      (CREATE OR REPLACE .. $function$;)
--   REVOKE EXECUTE ON FUNCTION public.cron_return_due_borrowed() FROM PUBLIC, anon, authenticated;
--   GRANT  EXECUTE ON FUNCTION public.cron_return_due_borrowed() TO service_role;
-- and silence the notice kind (a registry row is data; it is switched off, not deleted):
--   UPDATE public.notification_registry SET enabled = false WHERE source = 'admin' AND key = 'deployment.loan_return_check';
--
-- admin-tier-ok: cron_return_due_borrowed — no caller role is checked (pg_cron / service_role only); the 'admin' literal in the body is the notification_registry.source value of the kill-switch lookup, not a role test.
-- replay-ok: the closing DO block reads only pg_catalog entries this migration has just created or replaced (the function, its settings and
-- its grants); it names no production row and holds on a from-zero replay exactly as on production.

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. the registry row of the notice kind (data only; ON CONFLICT DO NOTHING keeps an owner's later change)
-- ---------------------------------------------------------------------------------------------------------------------------------
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'deployment.loan_return_check',
   'Borrowed guard: check placement after the nightly return',
   'The nightly auto-return closed a due loan without moving the guard back (the guard has other open loans, was already moved, resigned or is on leave, or the home store has closed). Open Borrowed Guards (Returned) and check where the guard is posted.',
   'Deployment', 'medium', true, true,
   ARRAY['in_app']::text[], false,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"},{"t":"department_manager_global"},{"t":"owner"}]'::jsonb,
   false, '2026-11-18')
ON CONFLICT (source, key) DO NOTHING;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. the function
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cron_return_due_borrowed()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_today     date := (now() at time zone 'Asia/Manila')::date;
  v_count     int := 0;
  v_skipped   int := 0;
  g           record;
  l           record;
  v_cur_status text;
  v_cur_det    uuid;
  v_open       int;
  v_ids        uuid[];
  v_due_ids    uuid[];
  v_pstatus    text;
  v_prior      uuid;
  v_to         uuid;
  v_conf       jsonb;
  v_reason     text;
  v_blk        int;
  v_rows       int;
  v_enabled    boolean;
  v_code       text;
BEGIN
  FOR g IN
    SELECT DISTINCT guard_id
      FROM public.guard_movement_reports
     WHERE movement_type = 'on_duty_borrowed'
       AND review_status = 'borrowed'
       AND returned_at IS NULL
       AND expected_return IS NOT NULL
       AND expected_return < v_today
     ORDER BY guard_id
  LOOP
    v_blk := 0;
    BEGIN
      -- the guard first; a row held by another transaction (or gone) skips this guard as a whole
      SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = g.guard_id FOR NO KEY UPDATE SKIP LOCKED;
      IF NOT FOUND THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;

      -- every open loan of the guard, counted under the guard lock, then locked in id order; a busy loan skips the guard
      SELECT count(*)::int INTO v_open
        FROM public.guard_movement_reports x
       WHERE x.guard_id = g.guard_id AND x.movement_type = 'on_duty_borrowed' AND x.review_status = 'borrowed' AND x.returned_at IS NULL;
      v_ids := ARRAY[]::uuid[];
      v_due_ids := ARRAY[]::uuid[];
      FOR l IN
        SELECT m.id, m.expected_return, m.prior_status, m.prior_detachment_id, m.borrowed_to_detachment_id
          FROM public.guard_movement_reports m
         WHERE m.guard_id = g.guard_id AND m.movement_type = 'on_duty_borrowed' AND m.review_status = 'borrowed' AND m.returned_at IS NULL
         ORDER BY m.id
           FOR NO KEY UPDATE SKIP LOCKED
      LOOP
        v_ids := v_ids || l.id;
        IF l.expected_return IS NOT NULL AND l.expected_return < v_today THEN
          v_due_ids := v_due_ids || l.id;
        END IF;
        v_pstatus := l.prior_status;
        v_prior := l.prior_detachment_id;
        v_to := l.borrowed_to_detachment_id;
      END LOOP;
      IF cardinality(v_ids) < v_open THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;
      IF cardinality(v_due_ids) = 0 THEN
        CONTINUE;   -- nothing is due any more (returned or changed since the scan)
      END IF;

      -- the one return rule: restorable only for the sole open loan, with a provable home and the guard in the loan's state
      IF cardinality(v_ids) = 1
         AND v_pstatus IS NOT NULL AND v_pstatus <> 'borrowed'
         AND v_cur_status = 'borrowed'
         AND v_cur_det IS NOT DISTINCT FROM COALESCE(v_to, v_prior) THEN
        v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, 'on_duty', v_prior);
        IF v_conf IS NULL THEN
          UPDATE public.employees e SET status = 'on_duty', detachment_id = v_prior WHERE e.id = g.guard_id;
          GET DIAGNOSTICS v_rows = ROW_COUNT;
          IF v_rows = 0 THEN
            RAISE EXCEPTION 'cron_return_due_borrowed: the guard record was not updated' USING ERRCODE = 'P0002';
          END IF;
          v_reason := NULL;            -- restored: no notice
        ELSE
          v_reason := 'not_moved';     -- the home store has closed: loan closed, guard left where they are
        END IF;
      ELSIF cardinality(v_ids) >= 2 THEN
        v_reason := 'several_loans';
      ELSE
        v_reason := 'not_moved';
      END IF;

      UPDATE public.guard_movement_reports m SET returned_at = now() WHERE m.id = ANY (v_due_ids) AND m.returned_at IS NULL;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows <> cardinality(v_due_ids) THEN
        RAISE EXCEPTION 'cron_return_due_borrowed: a loan was not updated' USING ERRCODE = 'P0002';
      END IF;
      v_blk := v_rows;

      IF v_reason IS NOT NULL THEN
        SELECT r.enabled INTO v_enabled FROM public.notification_registry r WHERE r.source = 'admin' AND r.key = 'deployment.loan_return_check';
        IF v_enabled IS TRUE THEN
          SELECT e.guard_code INTO v_code FROM public.employees e WHERE e.id = g.guard_id;
          INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, status, payload)
          VALUES ('deployment.loan_return_check', 'medium',
                  CASE v_reason WHEN 'several_loans' THEN 'Borrowed guard has several loans: check placement'
                                ELSE 'Borrowed guard was not moved back: check placement' END,
                  CASE v_reason WHEN 'several_loans' THEN 'A guard with more than one open loan had a due loan closed overnight. The guard was not moved. Open Borrowed Guards (Returned) and check where the guard is posted.'
                                ELSE 'A due loan was closed overnight but the guard was left where they are. Open Borrowed Guards (Returned) and check where the guard is posted.' END,
                  'employees', g.guard_id, 'unread',
                  jsonb_build_object('guard_id', g.guard_id, 'guard_code', v_code, 'reason', v_reason, 'loans_closed', v_blk));
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- this guard only: its stamp, restore, audit row and notice are rolled back together; the loans stay due for tomorrow
      v_blk := 0;
      RAISE WARNING 'cron_return_due_borrowed: a guard was skipped after an error (guard id %)', g.guard_id;
    END;
    v_count := v_count + v_blk;
  END LOOP;

  IF v_skipped > 0 THEN
    RAISE LOG 'cron_return_due_borrowed: % guard(s) skipped because a row was locked', v_skipped;
  END IF;
  RETURN v_count;
END;
$function$;

COMMENT ON FUNCTION public.cron_return_due_borrowed() IS
  'Nightly auto-return (PR 4b C): per guard, ORDER BY guard_id, in its own exception block; employee then open loans FOR NO KEY UPDATE SKIP LOCKED (a busy guard is skipped). The guard''s ONLY open loan, restorable (prior_status not NULL / borrowed, guard in the loan''s state) and not onto a closed store -> guard back on duty at the prior store, no notice. Otherwise the DUE loans are stamped only, the guard untouched, and one admin_notifications row (deployment.loan_return_check: several_loans / not_moved) per guard. Returns the number of loans stamped.';

-- Callers reach this only via pg_cron (definer context): EXECUTE service_role only (re-asserted, h28).
REVOKE ALL ON FUNCTION public.cron_return_due_borrowed() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cron_return_due_borrowed() TO service_role;

-- ============================================================================================================
-- postcondition: the effect, not the ledger
-- ============================================================================================================
DO $verify_cron_return$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_fn     constant regprocedure := 'public.cron_return_due_borrowed()'::regprocedure;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn AND p.prosecdef AND p.prorettype = 'integer'::regtype
                    AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'the function is not SECURITY DEFINER returning integer with exactly search_path=public, pg_temp'::text;
  END IF;
  IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE')
     OR has_function_privilege('anon', v_fn, 'EXECUTE') OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_fn AND x.grantee = 0) THEN
    problems := problems || 'the function is not EXECUTE-able by service_role only'::text;
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'cron_return_due_borrowed' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    problems := problems || 'cron_return_due_borrowed has more than one overload'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'cron_return_due_borrowed postcondition failed: %', array_to_string(problems, '; ') USING ERRCODE = '55000';
  END IF;
END
$verify_cron_return$;
