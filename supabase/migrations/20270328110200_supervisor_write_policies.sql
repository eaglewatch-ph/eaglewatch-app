-- The policies of the tables behind the Supervisors tab ask for the same rights as the screens that write and show them.
--   detachment_supervisors, detachment_supervisor_allowance: writing needs Clients edit, on top of the admin tier.
--   supervisor_profiles: writing needs Clients edit or HR edit, on top of the admin tier.
--   promotion_order_signatories: writing also needs Super Admin or Department Manager.
--   employee_classification_changes: reading goes through can_view_supervisor_records().
-- service_role and the SECURITY DEFINER writers are not affected.
--
-- BACKOUT: ALTER POLICY back to "(SELECT public.is_active_user()) AND (SELECT public.is_admin_tier())" for the six write policies, in the same USING / WITH CHECK
-- clauses as below, and ALTER POLICY ecc_read ON public.employee_classification_changes USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier())).
DO $policies$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  ALTER POLICY "detachment_supervisors: admin_insert" ON public.detachment_supervisors
    WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.can_edit_admin_section('clients')));
  ALTER POLICY "detachment_supervisors: admin_update" ON public.detachment_supervisors
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.can_edit_admin_section('clients')))
    WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.can_edit_admin_section('clients')));
  ALTER POLICY "detachment_supervisors: admin_delete" ON public.detachment_supervisors
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.can_edit_admin_section('clients')));
  ALTER POLICY "dsa: admin write" ON public.detachment_supervisor_allowance
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.can_edit_admin_section('clients')))
    WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()) AND (SELECT public.can_edit_admin_section('clients')));
  ALTER POLICY "supervisor_profiles: admin write" ON public.supervisor_profiles
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier())
           AND ((SELECT public.can_edit_admin_section('clients')) OR (SELECT public.can_edit_admin_section('human-resources'))))
    WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier())
           AND ((SELECT public.can_edit_admin_section('clients')) OR (SELECT public.can_edit_admin_section('human-resources'))));
  ALTER POLICY "po_signatories: admin write" ON public.promotion_order_signatories
    USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier())
           AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) && ARRAY['super_admin', 'department_manager']::text[])
    WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier())
           AND (SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) && ARRAY['super_admin', 'department_manager']::text[]);
  ALTER POLICY ecc_read ON public.employee_classification_changes
    USING ((SELECT public.can_view_supervisor_records()));
END
$policies$;
