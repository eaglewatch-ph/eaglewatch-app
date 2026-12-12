-- Broaden every SA scope predicate that compared e.user_id = auth.uid()
-- to ALSO accept auth.uid() inside e.linked_user_ids (multi-account
-- support per migration `employees_linked_user_ids`). The bare-user_id
-- check missed SAs whose primary auth had moved to a linked alt.
--
-- Affects:
--   - branch_guard_slots: INSERT / UPDATE / DELETE
--   - guard_slot_history: INSERT
--   - detachments:        UPDATE (SA path)
--   - public.sa_save_duty_shift(): the RPC's in-function scope check
--
-- Same client-wide scope as 20260514000000_sa_manpower_writes_client_wide;
-- only the user-match clause widens.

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
        AND ( e.user_id = (SELECT auth.uid())
              OR (SELECT auth.uid()) = ANY(e.linked_user_ids) )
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
        AND ( e.user_id = (SELECT auth.uid())
              OR (SELECT auth.uid()) = ANY(e.linked_user_ids) )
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
        AND ( e.user_id = (SELECT auth.uid())
              OR (SELECT auth.uid()) = ANY(e.linked_user_ids) )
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
        AND ( e.user_id = (SELECT auth.uid())
              OR (SELECT auth.uid()) = ANY(e.linked_user_ids) )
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
        AND ( e.user_id = (SELECT auth.uid())
              OR (SELECT auth.uid()) = ANY(e.linked_user_ids) )
        AND asg_d.client_id = tgt_d.client_id
    )
  );

-- ──────────────────────────────────────────────────────────────────────
-- detachments — UPDATE only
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
        AND ( e.user_id = (SELECT auth.uid())
              OR (SELECT auth.uid()) = ANY(e.linked_user_ids) )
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
        AND ( e.user_id = (SELECT auth.uid())
              OR (SELECT auth.uid()) = ANY(e.linked_user_ids) )
        AND asg_d.client_id = detachments.client_id
    )
  );

-- ──────────────────────────────────────────────────────────────────────
-- sa_save_duty_shift RPC — same widen inside the function body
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
        AND ( e.user_id = auth.uid()
              OR auth.uid() = ANY(e.linked_user_ids) )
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
