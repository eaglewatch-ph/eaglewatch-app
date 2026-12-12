-- SAs can now hit the McDonald's manpower page and the server-action gates
-- accept their writes (see slot-actions.ts + duty-actions.ts). But the
-- underlying tables had admin-only RLS for INSERT/UPDATE/DELETE, so the
-- writes silently dropped (0 rows affected, no error) — the popover
-- closed but the slot stayed blank.
--
-- Add scoped SA write policies: an SA may write rows where the
-- detachment is in their detachment_supervisors list. Admins keep
-- unconditional access via the existing admin policies.

-- Helper predicate used in three tables. Inlined rather than a function
-- so RLS planner can optimize per-statement.

-- ──────────────────────────────────────────────────────────────────────
-- branch_guard_slots — SA can INSERT / UPDATE / DELETE rows in their
-- assigned detachments.
-- ──────────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "branch_guard_slots_sa_insert" ON public.branch_guard_slots;
CREATE POLICY "branch_guard_slots_sa_insert"
  ON public.branch_guard_slots FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = branch_guard_slots.detachment_id
        AND ds.position = 'Security Assistant'
        AND e.user_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "branch_guard_slots_sa_update" ON public.branch_guard_slots;
CREATE POLICY "branch_guard_slots_sa_update"
  ON public.branch_guard_slots FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = branch_guard_slots.detachment_id
        AND ds.position = 'Security Assistant'
        AND e.user_id = (SELECT auth.uid())
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = branch_guard_slots.detachment_id
        AND ds.position = 'Security Assistant'
        AND e.user_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "branch_guard_slots_sa_delete" ON public.branch_guard_slots;
CREATE POLICY "branch_guard_slots_sa_delete"
  ON public.branch_guard_slots FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = branch_guard_slots.detachment_id
        AND ds.position = 'Security Assistant'
        AND e.user_id = (SELECT auth.uid())
    )
  );

-- ──────────────────────────────────────────────────────────────────────
-- guard_slot_history — SA can INSERT audit rows for slot edits they made.
-- (No UPDATE/DELETE — history is append-only.)
-- ──────────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "guard_slot_history_sa_insert" ON public.guard_slot_history;
CREATE POLICY "guard_slot_history_sa_insert"
  ON public.guard_slot_history FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = guard_slot_history.detachment_id
        AND ds.position = 'Security Assistant'
        AND e.user_id = (SELECT auth.uid())
    )
  );

-- ──────────────────────────────────────────────────────────────────────
-- detachments — SA can UPDATE duty hours / sa_name_raw / store_group
-- for detachments they supervise. INSERT / DELETE stay admin-only.
-- ──────────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "detachments: sa_update" ON public.detachments;
CREATE POLICY "detachments: sa_update"
  ON public.detachments FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = detachments.id
        AND ds.position = 'Security Assistant'
        AND e.user_id = (SELECT auth.uid())
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.detachment_supervisors ds
      JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = detachments.id
        AND ds.position = 'Security Assistant'
        AND e.user_id = (SELECT auth.uid())
    )
  );
