-- Broaden SA write scope on manpower from "their assigned detachments
-- only" to "any detachment under a client they're an SA for".
--
-- Reason: Planet Sports SAs cover for each other day-to-day. The
-- per-detachment scope was rejecting legitimate slot edits when one SA
-- updated another SA's branch. McDo SAs work the same way. Same change
-- applies to both client groups since the predicate compares client_id.
--
-- Affects:
--   - branch_guard_slots: INSERT / UPDATE / DELETE
--   - guard_slot_history: INSERT
--   - detachments:        UPDATE (duty hours / sa_name_raw / store_group)
--   - public.sa_save_duty_shift(): the RPC's internal scope check
--
-- New predicate: SA is an SA on SOME detachment whose client_id matches
-- the target row's detachment's client_id.

-- ──────────────────────────────────────────────────────────────────────
-- branch_guard_slots
-- ──────────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "branch_guard_slots_sa_insert" ON public.branch_guard_slots;
CREATE POLICY "branch_guard_slots_sa_insert"
  ON public.branch_guard_slots FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e        ON e.id = ds.employee_id
      JOIN public.detachments asg_d  ON asg_d.id = ds.detachment_id
      JOIN public.detachments tgt_d  ON tgt_d.id = branch_guard_slots.detachment_id
      WHERE ds.position = 'Security Assistant'
        AND e.user_id = (SELECT auth.uid())
        AND asg_d.client_id = tgt_d.client_id
    )
  );

DROP POLICY IF EXISTS "branch_guard_slots_sa_update" ON public.branch_guard_slots;
CREATE POLICY "branch_guard_slots_sa_update"
  ON public.branch_guard_slots FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e        ON e.id = ds.employee_id
      JOIN public.detachments asg_d  ON asg_d.id = ds.detachment_id
      JOIN public.detachments tgt_d  ON tgt_d.id = branch_guard_slots.detachment_id
      WHERE ds.position = 'Security Assistant'
        AND e.user_id = (SELECT auth.uid())
        AND asg_d.client_id = tgt_d.client_id
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e        ON e.id = ds.employee_id
      JOIN public.detachments asg_d  ON asg_d.id = ds.detachment_id
      JOIN public.detachments tgt_d  ON tgt_d.id = branch_guard_slots.detachment_id
      WHERE ds.position = 'Security Assistant'
        AND e.user_id = (SELECT auth.uid())
        AND asg_d.client_id = tgt_d.client_id
    )
  );

DROP POLICY IF EXISTS "branch_guard_slots_sa_delete" ON public.branch_guard_slots;
CREATE POLICY "branch_guard_slots_sa_delete"
  ON public.branch_guard_slots FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e        ON e.id = ds.employee_id
      JOIN public.detachments asg_d  ON asg_d.id = ds.detachment_id
      JOIN public.detachments tgt_d  ON tgt_d.id = branch_guard_slots.detachment_id
      WHERE ds.position = 'Security Assistant'
        AND e.user_id = (SELECT auth.uid())
        AND asg_d.client_id = tgt_d.client_id
    )
  );

-- ──────────────────────────────────────────────────────────────────────
-- guard_slot_history
-- ──────────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "guard_slot_history_sa_insert" ON public.guard_slot_history;
CREATE POLICY "guard_slot_history_sa_insert"
  ON public.guard_slot_history FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e        ON e.id = ds.employee_id
      JOIN public.detachments asg_d  ON asg_d.id = ds.detachment_id
      JOIN public.detachments tgt_d  ON tgt_d.id = guard_slot_history.detachment_id
      WHERE ds.position = 'Security Assistant'
        AND e.user_id = (SELECT auth.uid())
        AND asg_d.client_id = tgt_d.client_id
    )
  );

-- ──────────────────────────────────────────────────────────────────────
-- detachments — UPDATE only (INSERT/DELETE stay admin-only)
-- ──────────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "detachments: sa_update" ON public.detachments;
CREATE POLICY "detachments: sa_update"
  ON public.detachments FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e        ON e.id = ds.employee_id
      JOIN public.detachments asg_d  ON asg_d.id = ds.detachment_id
      WHERE ds.position = 'Security Assistant'
        AND e.user_id = (SELECT auth.uid())
        AND asg_d.client_id = detachments.client_id
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e        ON e.id = ds.employee_id
      JOIN public.detachments asg_d  ON asg_d.id = ds.detachment_id
      WHERE ds.position = 'Security Assistant'
        AND e.user_id = (SELECT auth.uid())
        AND asg_d.client_id = detachments.client_id
    )
  );

-- ──────────────────────────────────────────────────────────────────────
-- sa_save_duty_shift RPC — broaden its in-function scope check
-- ──────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.sa_save_duty_shift(
  p_detachment_id uuid,
  p_shift text,
  p_start time,
  p_end time
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  is_admin boolean;
  in_scope boolean;
BEGIN
  IF p_shift NOT IN ('ds', 'ns') THEN
    RAISE EXCEPTION 'shift must be ds or ns';
  END IF;

  SELECT 'admin' = ANY(COALESCE(roles, ARRAY[]::text[]))
    INTO is_admin
  FROM public.profiles WHERE id = auth.uid();

  IF NOT COALESCE(is_admin, false) THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e        ON e.id = ds.employee_id
      JOIN public.detachments asg_d  ON asg_d.id = ds.detachment_id
      JOIN public.detachments tgt_d  ON tgt_d.id = p_detachment_id
      WHERE ds.position = 'Security Assistant'
        AND e.user_id = auth.uid()
        AND asg_d.client_id = tgt_d.client_id
    ) INTO in_scope;
    IF NOT in_scope THEN
      RAISE EXCEPTION 'Forbidden: this detachment is not in your scope.';
    END IF;
  END IF;

  IF p_shift = 'ds' THEN
    UPDATE public.detachments
       SET duty_ds_start = p_start, duty_ds_end = p_end
     WHERE id = p_detachment_id;
  ELSE
    UPDATE public.detachments
       SET duty_ns_start = p_start, duty_ns_end = p_end
     WHERE id = p_detachment_id;
  END IF;
END;
$$;

COMMENT ON FUNCTION public.sa_save_duty_shift IS 'SA-or-admin path to update duty-shift times. SECURITY DEFINER; scoped to the four duty-time columns + client-wide SA scope (any SA on a detachment with the same client_id can save). auth.uid() resolves to the caller so detachment_shift_audit captures changed_by correctly.';
