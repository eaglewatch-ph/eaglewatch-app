-- 20260708120200_detachment_areas_view.sql
-- Read-only alias so new "areas" code isn't coupled to the "quadrant" name.
-- Writes still go to inspection_quadrants (canonical); this is SELECT-only.
CREATE OR REPLACE VIEW public.detachment_areas AS
SELECT id, detachment_id, name, sort_order, color, created_at, updated_at
FROM public.inspection_quadrants;

ALTER VIEW public.detachment_areas SET (security_invoker = true);

GRANT SELECT ON public.detachment_areas TO authenticated;
GRANT SELECT ON public.detachment_areas TO service_role;
