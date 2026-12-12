-- One baseline lookup for the whole active detachment list, so the guard
-- sound-off form can show the threshold for the store the guard actually
-- picks rather than the one they are assigned to.
--
-- This function deliberately contains NO rule of its own: it calls
-- prescribed_hours_for_shift per (detachment, shift) cell, which is the same
-- function apply_soundoff_to_dtr uses to set dtr_entries.is_extension /
-- is_undertime. Keeping one copy is the point — three ad-hoc re-implementations
-- of this lookup (the sound-off page, the offline identity seeder, and the
-- trusted hidden form field) are exactly what defects D3/D4 were.
--
-- Rows whose baseline is NULL (no permanent 'increase' IDOF row covering that
-- date/shift — 28 active detachments today) are omitted; a missing entry and a
-- NULL entry mean the same thing to every caller, so we ship the smaller payload.

CREATE OR REPLACE FUNCTION public.prescribed_hours_matrix(p_work_date date)
RETURNS TABLE (detachment_id uuid, shift text, hours numeric)
LANGUAGE sql
STABLE
AS $$
  SELECT d.id, s.shift, public.prescribed_hours_for_shift(d.id, p_work_date, s.shift)
    FROM public.detachments d
   CROSS JOIN (VALUES ('DS'), ('NS')) AS s(shift)
   WHERE d.status <> 'terminated'
     AND public.prescribed_hours_for_shift(d.id, p_work_date, s.shift) IS NOT NULL;
$$;

COMMENT ON FUNCTION public.prescribed_hours_matrix(date) IS
  'Per-(detachment, shift) prescribed hours for every non-terminated detachment on a date. Wraps prescribed_hours_for_shift; holds no rule of its own. See docs/runbooks/extension-signals.md.';

REVOKE EXECUTE ON FUNCTION public.prescribed_hours_matrix(date) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.prescribed_hours_matrix(date) TO authenticated, service_role;
