-- SA payroll: own-or-admin RLS, linked logins, and a working override replace.
--
-- WHY. Four gaps on the SA payroll flow (prod pg_policies, re-read 2026-10-02):
--
-- 1. Linked logins are blind. Multi-login SAs keep several Google accounts on
--    one employees row (employees.linked_user_ids). The payroll ledger reads
--    sa_soundoffs and the four inspection tables under the SA's session, and
--    those SELECT policies admit only submitted_by = auth.uid(); every payroll
--    policy matches employees.user_id only. An SA who files from login A and
--    opens payroll from login B sees open duties that aren't there, understated
--    hours, and cannot even start or save their own DMC.
-- 2. Every SA and field supervisor reads every SA's payroll. The DMC and
--    override SELECT policies carry an elevated arm for 'sa' / 'supervisor'.
--    Every SA account carries 'supervisor', and the owner made the payroll
--    queue, detail, compliance, the SA-page picker, print, stats roll-up and PDF
--    admin-only (#1254). The override INSERT supervisor arm also let any of ~97
--    field supervisors write labels into ANY SA's DMC.
-- 3. sa_payroll_cell_overrides never had a DELETE policy, so saveCellOverride's
--    replace-DELETE silently deleted nothing and every re-save stacked a
--    duplicate hour row (155 extra rows on prod; cleaned up by the next
--    migration, which also makes stacking impossible).
-- 4. The submitted/approved edit lock (lib/sa-payroll/dmc-lock.ts) lived only
--    in saveCellOverride, so a direct PostgREST write could still relabel hours
--    on a DMC waiting for review or already approved.
--
-- HOW.
--   * Source tables (sa_soundoffs, sa_inspections_sp/_det,
--     sa_inspections_planet_sports_sp/_det): recreated from the LIVE text with
--     one change — the "own" arm also accepts sa_id = the caller's employee via
--     user_id OR linked_user_ids (the inline clause of
--     20260514003001_sa_scope_linked_user_ids.sql). Roles, is_active_user()
--     wrappers (and their absence on the two Planet Sports tables, which stay
--     TO public) and the admin/supervisor arm are unchanged.
--   * sa_payroll_dmcs SELECT / INSERT / UPDATE and sa_payroll_cell_overrides
--     SELECT / INSERT: own (primary OR linked) OR admin. The 'sa' and
--     'supervisor' arms are dropped. The UPDATE narrowing is belt-and-braces:
--     enforce_sa_payroll_dmc_columns (20260930170000) already refuses every
--     session UPDATE. "admin" = roles && ARRAY['admin'], the same rule as
--     getAdminAccess().isAdmin, which gates every admin SA payroll page, the
--     sidebar badge and the launchpad tile.
--   * New override DELETE policy: own OR admin.
--   * Override INSERT and DELETE are refused on a locked DMC — approved, or
--     pending AND submitted — for everyone, mirroring isDmcLocked(). A denied
--     (sent-back) DMC and a draft stay editable; the SA withdraws a pending
--     submission to edit again.
--
-- Readers checked before narrowing: no SECURITY DEFINER function touches these
-- two tables; the four v_sa_payroll_* views are security_invoker (inherit the
-- narrowing; their non-admin reader, the SA role-home card, filters to the
-- caller's own sa_id); the unsubmitted digest, nudges and all admin writes use
-- the service role. employees SELECT admits every active user, so the policy
-- subquery resolves the caller's own row for primary and linked logins.
--
-- Safe to apply before or after the code deploy.

-- BEGIN POLICIES
-- ── Payroll SOURCE tables: add the linked-login arm, keep everything else. ──
DROP POLICY IF EXISTS "sa_soundoffs: read own or admin" ON public.sa_soundoffs;
CREATE POLICY "sa_soundoffs: read own or admin" ON public.sa_soundoffs
  FOR SELECT TO authenticated
  USING (
    (SELECT is_active_user())
    AND (
      submitted_by = (SELECT auth.uid())
      OR sa_id IN (SELECT e.id FROM public.employees e
                   WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text, 'supervisor'::text]
    )
  );

DROP POLICY IF EXISTS "sa_inspections_sp: read own or higher" ON public.sa_inspections_sp;
CREATE POLICY "sa_inspections_sp: read own or higher" ON public.sa_inspections_sp
  FOR SELECT TO authenticated
  USING (
    (SELECT is_active_user())
    AND (
      submitted_by = (SELECT auth.uid())
      OR sa_id IN (SELECT e.id FROM public.employees e
                   WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text, 'supervisor'::text]
    )
  );

DROP POLICY IF EXISTS "sa_inspections_det: read own or higher" ON public.sa_inspections_det;
CREATE POLICY "sa_inspections_det: read own or higher" ON public.sa_inspections_det
  FOR SELECT TO authenticated
  USING (
    (SELECT is_active_user())
    AND (
      submitted_by = (SELECT auth.uid())
      OR sa_id IN (SELECT e.id FROM public.employees e
                   WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text, 'supervisor'::text]
    )
  );

DROP POLICY IF EXISTS "sa_inspections_planet_sports_sp: read own or higher" ON public.sa_inspections_planet_sports_sp;
CREATE POLICY "sa_inspections_planet_sports_sp: read own or higher" ON public.sa_inspections_planet_sports_sp
  FOR SELECT TO public
  USING (
    submitted_by = (SELECT auth.uid())
    OR sa_id IN (SELECT e.id FROM public.employees e
                 WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
    OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text, 'supervisor'::text]
  );

DROP POLICY IF EXISTS "sa_inspections_planet_sports_det: read own or higher" ON public.sa_inspections_planet_sports_det;
CREATE POLICY "sa_inspections_planet_sports_det: read own or higher" ON public.sa_inspections_planet_sports_det
  FOR SELECT TO public
  USING (
    submitted_by = (SELECT auth.uid())
    OR sa_id IN (SELECT e.id FROM public.employees e
                 WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
    OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text, 'supervisor'::text]
  );

-- ── sa_payroll_dmcs: own (primary OR linked) OR admin. ──
DROP POLICY IF EXISTS "sa_dmc: read own or sa+" ON public.sa_payroll_dmcs;
DROP POLICY IF EXISTS "sa_dmc: read own or admin" ON public.sa_payroll_dmcs;
CREATE POLICY "sa_dmc: read own or admin" ON public.sa_payroll_dmcs
  FOR SELECT TO authenticated
  USING (
    (SELECT is_active_user())
    AND (
      sa_id IN (SELECT e.id FROM public.employees e
                WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text]
    )
  );

DROP POLICY IF EXISTS "sa_dmc: sa insert own" ON public.sa_payroll_dmcs;
DROP POLICY IF EXISTS "sa_dmc: insert own or admin" ON public.sa_payroll_dmcs;
CREATE POLICY "sa_dmc: insert own or admin" ON public.sa_payroll_dmcs
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT is_active_user())
    AND (
      sa_id IN (SELECT e.id FROM public.employees e
                WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text]
    )
  );

DROP POLICY IF EXISTS "sa_dmc: sa update own / admin any" ON public.sa_payroll_dmcs;
DROP POLICY IF EXISTS "sa_dmc: update own or admin" ON public.sa_payroll_dmcs;
CREATE POLICY "sa_dmc: update own or admin" ON public.sa_payroll_dmcs
  FOR UPDATE TO authenticated
  USING (
    (SELECT is_active_user())
    AND (
      sa_id IN (SELECT e.id FROM public.employees e
                WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text]
    )
  )
  WITH CHECK (
    (SELECT is_active_user())
    AND (
      sa_id IN (SELECT e.id FROM public.employees e
                WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text]
    )
  );

-- ── sa_payroll_cell_overrides: own DMC (primary OR linked) OR admin. ──
DROP POLICY IF EXISTS "sa_dmc_override: read own or sa+" ON public.sa_payroll_cell_overrides;
DROP POLICY IF EXISTS "sa_dmc_override: read own or admin" ON public.sa_payroll_cell_overrides;
CREATE POLICY "sa_dmc_override: read own or admin" ON public.sa_payroll_cell_overrides
  FOR SELECT TO authenticated
  USING (
    (SELECT is_active_user())
    AND (
      payroll_dmc_id IN (
        SELECT d.id FROM public.sa_payroll_dmcs d
        WHERE d.sa_id IN (SELECT e.id FROM public.employees e
                          WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      )
      OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text]
    )
  );

-- Writes: own-or-admin AND the DMC is not locked (isDmcLocked in
-- lib/sa-payroll/dmc-lock.ts: approved, or pending AND submitted).
DROP POLICY IF EXISTS "sa_dmc_override: sa insert own" ON public.sa_payroll_cell_overrides;
DROP POLICY IF EXISTS "sa_dmc_override: insert own or admin, unlocked" ON public.sa_payroll_cell_overrides;
CREATE POLICY "sa_dmc_override: insert own or admin, unlocked" ON public.sa_payroll_cell_overrides
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT is_active_user())
    AND edited_by = (SELECT auth.uid())
    AND payroll_dmc_id IN (
      SELECT d.id FROM public.sa_payroll_dmcs d
      WHERE NOT (d.review_status = 'approved' OR (d.review_status = 'pending' AND d.submitted_at IS NOT NULL))
        AND (
          d.sa_id IN (SELECT e.id FROM public.employees e
                      WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
          OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text]
        )
    )
  );

DROP POLICY IF EXISTS "sa_dmc_override: delete own or admin, unlocked" ON public.sa_payroll_cell_overrides;
CREATE POLICY "sa_dmc_override: delete own or admin, unlocked" ON public.sa_payroll_cell_overrides
  FOR DELETE TO authenticated
  USING (
    (SELECT is_active_user())
    AND payroll_dmc_id IN (
      SELECT d.id FROM public.sa_payroll_dmcs d
      WHERE NOT (d.review_status = 'approved' OR (d.review_status = 'pending' AND d.submitted_at IS NOT NULL))
        AND (
          d.sa_id IN (SELECT e.id FROM public.employees e
                      WHERE e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
          OR (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid())) && ARRAY['admin'::text]
        )
    )
  );
-- END POLICIES
