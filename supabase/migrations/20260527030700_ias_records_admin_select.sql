-- 20260527_030700_ias_records_admin_select.sql
-- Widens ias_records SELECT to admin/discipline_officer/accounting roles.
-- The existing ias_records_select policy requires parent_movement_id ∈
-- guard_movement_reports — that policy was written when every IAS row was
-- linked to a guard_movement (RBTD overhaul). Plan C escalates from
-- biometric_violations where parent_movement_id is NULL, leaving the row
-- unreadable to anyone (including the user who inserted it).
--
-- This is additive: the existing policy stays. The new policy OR's onto it.

CREATE POLICY ias_records_select_admin ON public.ias_records
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.roles && ARRAY['admin','discipline_officer','accounting']::text[]
  ));

COMMENT ON POLICY ias_records_select_admin ON public.ias_records IS
  'Admin/discipline/accounting can SELECT any IAS row. Sibling to ias_records_select which guards parent_movement-linked rows for non-admin viewers.';
