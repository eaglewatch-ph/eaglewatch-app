-- The nightly auto-return reports its own failures: count the errored guards, log them once, tell admins once (#1923, follow-up of PR 4b / #1918 R1-F3).
--
-- PURPOSE. public.cron_return_due_borrowed() (20261118120200) isolates every guard in its own BEGIN .. EXCEPTION WHEN OTHERS block (owner
-- decision O25) and, on a failure, rolls that guard back with a RAISE WARNING and carries on. Before 4b one failing row aborted the run, so
-- pg_cron recorded a failed job; now a cause that hits EVERY guard of one kind (the admin_notifications INSERT refused by a later constraint or
-- trigger, a raising trigger on guard_movement_reports) repeats each night with the job green, a lower count, the loans still open and due, and
-- nobody told. Per-guard isolation stays; this migration adds only visibility:
--   1. every errored guard is counted, and the SQLSTATE of the FIRST error is kept (a 5-character code, never SQLERRM: h14);
--   2. at the end, when the count is not zero, ONE RAISE WARNING (constant text + the count + that SQLSTATE), the way the skipped guards are
--      logged once (a WARNING, not LOG: the default log_min_messages keeps it, a LOG line would not reach the log it is meant to flag);
--   3. and ONE row in public.admin_notifications, kind 'deployment.loan_return_errors' (registry row seeded below, 'System' topic, audience
--      owner + global department managers, the audience of cron.health_alert and detachment.geocode_cron_errors; href: Cron Health, case in
--      lib/notifications/admin-notification-href.ts), gated on the registry kill switch like the per-guard notice. It is written in its OWN
--      BEGIN .. EXCEPTION sub-block: if the notice cannot be written that is a WARNING only. The function never raises at the end, because a
--      RAISE EXCEPTION there would roll back the returns that succeeded. Constant title and body (no name); payload {errors, returned,
--      skipped, first_sqlstate}; resource_type 'cron', no resource id.
-- No other behaviour changes: the same locks, the same one return rule, the same per-guard notices and return value.
--
-- Header (h28 / h33): CREATE OR REPLACE, the SAME signature and return type (no DROP), SECURITY DEFINER, SET search_path TO 'public', 'pg_temp'
-- (the only SET of 20261118120200, carried unchanged; pinned by lib/deployment-stats/__tests__/cron-return-body-parity.test.ts), the comment
-- refreshed and the grants re-asserted (service_role only). The cron job 'borrowed-auto-return' calls the function by name and is untouched.
-- The rollback runbook docs/runbooks/2026-11-18-return-now-filed-rollback.sql reverses migration D's compute_deployment_stats only and does
-- not touch this function.
--
-- DEPLOY (owner go). Dry run inside begin; ... rollback;. Apply with ONE apply_migration. Effect checks (never the ledger): the function source
-- contains 'deployment.loan_return_errors'; proconfig = {search_path=public, pg_temp}; has_function_privilege: service_role true, anon /
-- authenticated false, no PUBLIC entry in proacl; the registry row exists and is enabled.
--
-- ROLLBACK: re-run 20261118120200's function statement verbatim (CREATE OR REPLACE .. $function$;), its COMMENT, and
--   REVOKE ALL ON FUNCTION public.cron_return_due_borrowed() FROM PUBLIC, anon, authenticated;
--   GRANT  EXECUTE ON FUNCTION public.cron_return_due_borrowed() TO service_role;
-- and silence the kind (a registry row is data; it is switched off, not deleted):
--   UPDATE public.notification_registry SET enabled = false WHERE source = 'admin' AND key = 'deployment.loan_return_errors';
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
  ('admin', 'deployment.loan_return_errors',
   'Nightly borrowed-guard return had errors',
   'The nightly job that sends borrowed guards back could not process one or more guards (the loans stay open for the next night). Open Cron Health and ask engineering to check the database log of the borrowed-auto-return job.',
   'System', 'high', true, true,
   ARRAY['in_app']::text[], false,
   '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb,
   false, '2026-11-22')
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
  v_errors    int := 0;
  v_first_state text;
  v_notice_on boolean;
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
      -- count it, and keep the SQLSTATE of the FIRST failure only (a 5-character code, never the message: h14)
      IF v_errors = 0 THEN v_first_state := SQLSTATE; END IF;
      v_errors := v_errors + 1;
    END;
    v_count := v_count + v_blk;
  END LOOP;

  IF v_skipped > 0 THEN
    RAISE LOG 'cron_return_due_borrowed: % guard(s) skipped because a row was locked', v_skipped;
  END IF;

  -- Visibility of a systematic failure (#1923): per-guard isolation (O25) keeps the successful returns, so a cause that hits every guard
  -- of one kind would otherwise leave the job green with a lower count. Logged once, constant text, then ONE admin notice. The notice has
  -- its own sub-block: if it cannot be written that is a WARNING only. Never raise an error here: it would roll back the returns above.
  IF v_errors > 0 THEN
    RAISE WARNING 'cron_return_due_borrowed: % guard(s) failed and were left for tomorrow (first SQLSTATE %)', v_errors, v_first_state;
    BEGIN
      SELECT r.enabled INTO v_notice_on FROM public.notification_registry r WHERE r.source = 'admin' AND r.key = 'deployment.loan_return_errors';
      IF v_notice_on IS TRUE THEN
        INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, status, payload)
        VALUES ('deployment.loan_return_errors', 'high',
                'The nightly borrowed-guard return had errors',
                'The nightly job that sends borrowed guards back could not process some guards and left their loans open for tomorrow. If this repeats, ask engineering to check the database log for the job borrowed-auto-return.',
                'cron', NULL, 'unread',
                jsonb_build_object('errors', v_errors, 'returned', v_count, 'skipped', v_skipped, 'first_sqlstate', v_first_state));
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'cron_return_due_borrowed: the error notice could not be written';
    END;
  END IF;

  RETURN v_count;
END;
$function$;

COMMENT ON FUNCTION public.cron_return_due_borrowed() IS
  'Nightly auto-return (PR 4b C): per guard, ORDER BY guard_id, in its own exception block; employee then open loans FOR NO KEY UPDATE SKIP LOCKED (a busy guard is skipped). The guard''s ONLY open loan, restorable (prior_status not NULL / borrowed, guard in the loan''s state) and not onto a closed store -> guard back on duty at the prior store, no notice. Otherwise the DUE loans are stamped only, the guard untouched, and one admin_notifications row (deployment.loan_return_check: several_loans / not_moved) per guard. Returns the number of loans stamped. A guard whose block fails is skipped (WARNING); the failures are counted, logged once, and one admin_notifications row (deployment.loan_return_errors) is written in its own sub-block (#1923).';

-- Callers reach this only via pg_cron (definer context): EXECUTE service_role only (re-asserted, h28).
REVOKE ALL ON FUNCTION public.cron_return_due_borrowed() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cron_return_due_borrowed() TO service_role;

-- ============================================================================================================
-- postcondition: the effect, not the ledger
-- ============================================================================================================
DO $verify_cron_return_errors$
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
  IF (SELECT p.prosrc FROM pg_proc p WHERE p.oid = v_fn) NOT LIKE '%deployment.loan_return_errors%' THEN
    problems := problems || 'the function body does not carry the error notice'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'cron_return_due_borrowed error-report postcondition failed: %', array_to_string(problems, '; ') USING ERRCODE = '55000';
  END IF;
END
$verify_cron_return_errors$;
