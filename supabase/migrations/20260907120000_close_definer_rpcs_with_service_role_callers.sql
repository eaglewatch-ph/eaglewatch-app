-- Close the SECURITY DEFINER functions whose admin call sites moved to the
-- service key in this same PR. This is the second half of the trade that
-- 20260907100000 (PR #1049) deliberately left open: its GROUP B kept
-- `authenticated` on functions the admin pages still called as the signed-in
-- user, and its header names the follow-up decision — "identity check in the
-- body vs. moving those callers onto the service key". The owner chose the
-- latter. The callers moved, so the grant goes.
--
-- WHAT THE GRANT ACTUALLY BOUGHT AN ATTACKER, measured not assumed. Every
-- function below is SECURITY DEFINER and does NO authorization of its own —
-- at most an is_active_user() check, which only asks "is this account active",
-- a question every one of the ~697 guard logins answers yes to. Impersonating
-- a real active plain guard on production (rolled back, is_admin() = false):
--
--   workforce_lens_live_counts(180, true) .. 365 rows  (org-wide deployment
--                                            posture: every detachment's
--                                            headcount by bucket)
--   get_employee_status_counts()          ..  18 rows  (full org headcount by
--                                            status, incl. awol_notice_sent,
--                                            under_investigation)
--   pending_users_count()                 ..  13       (signup backlog)
--
-- The admin screens check permission on the page; the function did not, so a
-- guard could POST /rest/v1/rpc/<name> directly and skip that check entirely.
--
-- ---------------------------------------------------------------------------
-- WHAT IS DELIBERATELY *NOT* HERE — each exclusion is a finding, not an omission
-- ---------------------------------------------------------------------------
-- The 2026-09-05 ship report scoped "twelve functions any logged-in person can
-- still call". Caller triage cut that list down, and the reasons matter more
-- than the count:
--
--   get_current_duty_streaks / get_consecutive_streaks — KEEP `authenticated`.
--     These are not admin-only. A plain GUARD reads their own streak on their
--     own home dashboard (components/guard-home/cards/DutyStreakCard.tsx via
--     lib/dashboard/role-home/fetchers/guard/streak.ts); a SUPERVISOR reads the
--     fatigue card on the supervisors portal; an SA reaches the standalone
--     /dashboard/employees/[id]/consecutive-duty route. Revoking would take a
--     guard's own dashboard down. They also carry a BARE is_active_user()
--     guard with no `auth.uid() IS NOT NULL` pre-check, so they raise 42501
--     under the service role — moving the callers would break them twice over.
--
--   admin_orphaned_auth_users — KEEP, and do NOT move it to the service key.
--     It already self-gates: its body ends `and public.is_admin()`. A guard
--     calling it directly gets zero rows, which is the correct answer. Under
--     the service role auth.uid() is NULL, so is_admin() returns false and the
--     function would silently return ZERO rows to the admin dashboard — a
--     working screen quietly going blank, with no error to notice.
--
--   get_idof_headcount_actuals — real exposure, but NOT fixable grant-only.
--     Its guard is a bare `if not public.is_active_user()`, so the service role
--     raises 42501. Closing it needs the null-safe pre-check added to the body
--     (the p0 pattern already used by ten sibling functions). Body change =
--     its own PR, with its own verification.
--
--   ci_delivery_status — NOT OURS TO CLOSE. No caller exists in this repo; it
--     is reached on production through ci_stats / ci_stats_now / ci_stats_rows,
--     none of which exist in any migration here. They belong to the in-flight
--     Critical Incident statistics work. Revoking blind would break production
--     CI statistics with no code here to fix.
--
--   dmc_regenerate, get_cron_job_runs, get_queue_metrics,
--   detachment_posts_swap_order — ALREADY SAFE, and revoking would BREAK them.
--     Each carries its own in-body admin check (`IF NOT EXISTS (SELECT 1 FROM
--     profiles WHERE id = auth.uid() AND roles @> ARRAY['admin']) THEN RAISE`).
--     A guard calling one gets 'Forbidden: admin role required' today. That
--     check is NOT null-safe, so under the service role (auth.uid() = NULL) it
--     raises for the admin caller too. They need no fix; they must be left on
--     the session client. This is why "still granted to authenticated" is not
--     by itself a finding — the body has to be read.
--
--   recalc_deviations_for_detachment, training_gate_incomplete_counts — closed
--     by 20260907110000 (PR #1051). Disjoint from this file; either order works.
--
-- ---------------------------------------------------------------------------
-- DEPLOY ORDER
-- ---------------------------------------------------------------------------
-- 20260907100000 re-GRANTs `authenticated` on detachment_dependents,
-- fit_guard_signals and the three workforce_* functions (its GROUP B) and then
-- asserts that grant is PRESENT. Applied in stamp order — 100000 before
-- 120000 — that is the intended handover. Applied out of order, 100000 silently
-- re-opens all five and its own fail-loud block still passes, because its GRANT
-- runs before its assertion. 100000 is already merged to main, so the normal
-- path is correct; confirm live proacl after deploy regardless.
--
-- GRANT-ONLY, deliberately. No auth.uid() check is added to any body below:
-- every one of them now has a service-role caller, which has no auth.uid(), so
-- an identity check in the body would break the very call sites this PR fixed.
--
-- ---------------------------------------------------------------------------
-- WHY A MIGRATION CAN GO INERT HERE
-- ---------------------------------------------------------------------------
-- Schema `public` carries ALTER DEFAULT PRIVILEGES rules from TWO grantors
-- (postgres AND supabase_admin), each granting anon=X and authenticated=X on
-- every newly created function. CREATE OR REPLACE preserves privileges; DROP +
-- CREATE does not. That is how 20260601140000 sat inert for three months. Any
-- later migration that drops and recreates one of these must repeat its REVOKE.
-- ---------------------------------------------------------------------------

BEGIN;

REVOKE EXECUTE ON FUNCTION public.detachment_dependents(uuid)                  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.fit_guard_signals(uuid[])                    FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.workforce_lens_live_counts(integer, boolean) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.workforce_lens_history(date, date)           FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.workforce_rtb_stale_counts(integer)          FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.map_heat_activity(text, date, date)          FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.get_employee_status_counts()                 FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pending_users_count()                        FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.next_ias_blotter_no()                        FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.has_blocking_tag(uuid)                       FROM PUBLIC, anon, authenticated;

GRANT  EXECUTE ON FUNCTION public.detachment_dependents(uuid)                  TO service_role;
GRANT  EXECUTE ON FUNCTION public.fit_guard_signals(uuid[])                    TO service_role;
GRANT  EXECUTE ON FUNCTION public.workforce_lens_live_counts(integer, boolean) TO service_role;
GRANT  EXECUTE ON FUNCTION public.workforce_lens_history(date, date)           TO service_role;
GRANT  EXECUTE ON FUNCTION public.workforce_rtb_stale_counts(integer)          TO service_role;
GRANT  EXECUTE ON FUNCTION public.map_heat_activity(text, date, date)          TO service_role;
GRANT  EXECUTE ON FUNCTION public.get_employee_status_counts()                 TO service_role;
GRANT  EXECUTE ON FUNCTION public.pending_users_count()                        TO service_role;
GRANT  EXECUTE ON FUNCTION public.next_ias_blotter_no()                        TO service_role;
GRANT  EXECUTE ON FUNCTION public.has_blocking_tag(uuid)                       TO service_role;

-- ---------------------------------------------------------------------------
-- Fail loudly rather than ship a no-op. A REVOKE that does nothing looks
-- identical to a REVOKE that worked; 20260601140000 is the proof that the
-- difference matters. CI's "Replay from zero" job runs this file against an
-- empty database, so these assertions are exercised before production sees them.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  fn    text;
  v_oid oid;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.detachment_dependents(uuid)',
    'public.fit_guard_signals(uuid[])',
    'public.workforce_lens_live_counts(integer, boolean)',
    'public.workforce_lens_history(date, date)',
    'public.workforce_rtb_stale_counts(integer)',
    'public.map_heat_activity(text, date, date)',
    'public.get_employee_status_counts()',
    'public.pending_users_count()',
    'public.next_ias_blotter_no()',
    'public.has_blocking_tag(uuid)'
  ] LOOP
    v_oid := fn::regprocedure::oid;
    IF has_function_privilege('anon', v_oid, 'execute') THEN
      RAISE EXCEPTION 'anon can still execute %', fn;
    END IF;
    IF has_function_privilege('authenticated', v_oid, 'execute') THEN
      RAISE EXCEPTION 'authenticated can still execute % — the audit finding is NOT closed', fn;
    END IF;
    IF NOT has_function_privilege('service_role', v_oid, 'execute') THEN
      RAISE EXCEPTION 'service_role lost execute on % — the admin call site will break', fn;
    END IF;
  END LOOP;

  -- POSITIVE CONTROL. Every assertion above passes for the WRONG reason if
  -- has_function_privilege is answering about roles that do not exist, or if
  -- these functions were never granted in the first place — the whole block
  -- would be green on a database where nothing was ever locked down. So assert
  -- one function that MUST stay open to `authenticated`, and one that must stay
  -- open in a way this file did not touch.
  --
  -- training_gate_inputs() is deliberately never revoked: middleware.ts
  -- discards its error, so revoking it fails the training gate OPEN and silent.
  IF NOT has_function_privilege('authenticated', 'public.training_gate_inputs()'::regprocedure::oid, 'execute') THEN
    RAISE EXCEPTION 'control failed: authenticated lost execute on training_gate_inputs() — the training gate would fail OPEN';
  END IF;

  -- get_current_duty_streaks() is the exclusion this file argues for above: a
  -- plain guard reads their own streak through it. If a later change revokes
  -- it, a guard's home dashboard loses its streak card silently (the fetcher
  -- swallows the error and returns 0), so pin it here where it fails loudly.
  IF NOT has_function_privilege(
       'authenticated',
       'public.get_current_duty_streaks(uuid[], uuid, integer, date, boolean, text[])'::regprocedure::oid,
       'execute') THEN
    RAISE EXCEPTION 'control failed: authenticated lost execute on get_current_duty_streaks() — a guard''s own streak card would silently read 0';
  END IF;
END $$;

COMMIT;
