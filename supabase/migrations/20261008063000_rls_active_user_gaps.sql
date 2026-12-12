-- RLS active-user gaps (SA payroll backlog item 14).
--
-- 1. Real prod gaps. These write/read policies were `TO public` and never checked
--    is_active_user(), so a deactivated profile with a live session still passed
--    them (the McDo / Planet Sports pattern is `TO authenticated` +
--    `(SELECT public.is_active_user())`, as F5 / #1276 did for Planet Sports):
--      detachment_shift_change_requests: sa_or_admin_select, sa_or_admin_insert, admin_update
--      guard_movement_reports: "gmv: admin delete"
--      notification_settings: "Admins can manage notification settings"
--    Each is recreated with its prod predicate unchanged, plus the active-user
--    check, and narrowed to `authenticated` (anon never matched: auth.uid() is null).
--
-- 2. Replay drift (prod already has these; the repo did not). Restated verbatim
--    from prod's pg_policies (read 2026-10-08) so a from-zero replay matches prod:
--      sa_inspections_det "sa_inspections_det: sa insert"
--      inspection_share_tokens inspection_share_tokens_admin_all
--
-- Left alone on purpose: ias_records_no_delete is `TO public USING (false)` — it
-- admits nobody, so the active-user check would change nothing.
--
-- is_active_user() is already executable by authenticated (checked on prod 2026-10-08;
-- it predates the born-closed trigger and dozens of policies already call it).

-- 1. detachment_shift_change_requests -------------------------------------------

DROP POLICY IF EXISTS sa_or_admin_select ON public.detachment_shift_change_requests;
CREATE POLICY sa_or_admin_select ON public.detachment_shift_change_requests
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (
      requested_by = (SELECT auth.uid())
      OR EXISTS (
        SELECT 1 FROM public.profiles
        WHERE profiles.id = (SELECT auth.uid()) AND 'admin' = ANY (profiles.roles)
      )
    )
  );

DROP POLICY IF EXISTS sa_or_admin_insert ON public.detachment_shift_change_requests;
CREATE POLICY sa_or_admin_insert ON public.detachment_shift_change_requests
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT public.is_active_user())
    AND requested_by = (SELECT auth.uid())
    AND (
      EXISTS (
        SELECT 1 FROM public.profiles
        WHERE profiles.id = (SELECT auth.uid()) AND 'admin' = ANY (profiles.roles)
      )
      OR EXISTS (
        SELECT 1
        FROM public.detachment_supervisors ds
        JOIN public.employees e ON e.id = ds.employee_id
        WHERE ds.detachment_id = detachment_shift_change_requests.detachment_id
          AND ds.position = 'Security Assistant'
          AND e.user_id = (SELECT auth.uid())
      )
    )
  );

DROP POLICY IF EXISTS admin_update ON public.detachment_shift_change_requests;
CREATE POLICY admin_update ON public.detachment_shift_change_requests
  FOR UPDATE TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = (SELECT auth.uid()) AND 'admin' = ANY (profiles.roles)
    )
  );

-- guard_movement_reports ---------------------------------------------------------

DROP POLICY IF EXISTS "gmv: admin delete" ON public.guard_movement_reports;
CREATE POLICY "gmv: admin delete" ON public.guard_movement_reports
  FOR DELETE TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (SELECT profiles.roles FROM public.profiles WHERE profiles.id = (SELECT auth.uid()))
        @> ARRAY['admin'::text]
  );

-- notification_settings ----------------------------------------------------------

DROP POLICY IF EXISTS "Admins can manage notification settings" ON public.notification_settings;
CREATE POLICY "Admins can manage notification settings" ON public.notification_settings
  FOR ALL TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = (SELECT auth.uid()) AND 'admin' = ANY (profiles.roles)
    )
  );

-- 2. Replay drift: restate prod -------------------------------------------------

DROP POLICY IF EXISTS "sa_inspections_det: sa insert" ON public.sa_inspections_det;
CREATE POLICY "sa_inspections_det: sa insert" ON public.sa_inspections_det
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_active_user()) AND submitted_by = (SELECT auth.uid()));

DROP POLICY IF EXISTS inspection_share_tokens_admin_all ON public.inspection_share_tokens;
CREATE POLICY inspection_share_tokens_admin_all ON public.inspection_share_tokens
  FOR ALL TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = (SELECT auth.uid()) AND profiles.roles @> ARRAY['admin'::text]
    )
  )
  WITH CHECK (
    (SELECT public.is_active_user())
    AND EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = (SELECT auth.uid()) AND profiles.roles @> ARRAY['admin'::text]
    )
  );
