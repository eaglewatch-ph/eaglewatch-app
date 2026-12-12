-- detachment_shift_change_requests INSERT: align sa_or_admin_insert with requestShiftChange's scope.
--
-- requestShiftChange (app/dashboard/admin/master-lists/stores/duty-actions.ts) is CURRENTLY UNWIRED to any UI; nothing
-- calls it yet. Its scope check (getManpowerEditableDetachmentIds, lib/dtr-scope.ts) admits any detachment of a client
-- where the caller is a 'Security Assistant' on at least one detachment, plus every detachment of a client the caller
-- heads (sa_head_client_ids()), matching the employee by user_id OR linked_user_ids. The policy from 20261008063000 only
-- admitted an SA assigned to THAT detachment via e.user_id, so the first same-client / head / linked-login caller would
-- pass the action and be refused by RLS. This restates the policy with the action's scope; the arms are copied from
-- branch_guard_slots_sa_insert (20261008150000), the other manpower write policy that already carries them.
--
-- Unchanged: is_active_user(), requested_by = auth.uid(), the admin arm (verbatim), and the SELECT / UPDATE policies.
-- ALTER (not DROP + CREATE): the policy already exists as FOR INSERT TO authenticated (20261008063000), and an in-place
-- WITH CHECK change keeps its name, command and roles with no window where the table has no INSERT policy.
ALTER POLICY sa_or_admin_insert ON public.detachment_shift_change_requests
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
        JOIN public.detachments asg_d ON asg_d.id = ds.detachment_id
        JOIN public.detachments tgt_d ON tgt_d.id = detachment_shift_change_requests.detachment_id
        WHERE ds."position" = 'Security Assistant'
          AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
          AND asg_d.client_id = tgt_d.client_id
      )
      OR EXISTS (
        SELECT 1 FROM public.detachments hd
        WHERE hd.id = detachment_shift_change_requests.detachment_id
          AND hd.client_id IN (SELECT public.sa_head_client_ids())
      )
    )
  );
