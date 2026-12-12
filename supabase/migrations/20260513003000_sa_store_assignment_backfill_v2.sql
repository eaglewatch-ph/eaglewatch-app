-- Second-pass backfill for legacy sa_store_assignments.
--
-- The 2026-05-08 backfill (memory: project_sa_assignment_dual_table.md)
-- migrated SAs known at that time but missed SAs assigned afterward
-- ([name removed] 20 stores, [name removed] 18 stores).
--
-- Symptom: SAs appear correctly on the supervisor dashboards (which
-- read detachment_supervisors), but are missing from the UIR filter
-- dropdown / lib/auth scope / lib/dmc-add-guard / approved-uir /
-- compliance — all of which still read sa_store_assignments.
--
-- This one-line fix backfills any SA → store pair implied by
-- detachment_supervisors that is missing from sa_store_assignments.
-- Idempotent via ON CONFLICT.

INSERT INTO public.sa_store_assignments (sa_id, store_id)
SELECT ds.employee_id, s.id
FROM public.detachment_supervisors ds
JOIN public.stores s ON s.detachment_id = ds.detachment_id
WHERE ds.position = 'Security Assistant'
ON CONFLICT (sa_id, store_id) DO NOTHING;
