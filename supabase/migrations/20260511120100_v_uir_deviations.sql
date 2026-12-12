-- Single view consolidating the three UIR deviation kinds the non-compliance
-- dashboard cares about: lacking (guard soundoff'd but filed <2 UIRs that day),
-- for_revision (SA returned the UIR), rejected (SA rejected the UIR).
-- The 'rejected' enum value already exists on guard_uirs.review_status (added
-- by migration 042_guard_uirs_overhaul).

CREATE OR REPLACE VIEW public.v_uir_deviations AS
SELECT
  s.guard_id,
  s.detachment_id,
  s.store_id,
  s.report_date     AS deviation_date,
  'lacking'::text   AS kind,
  NULL::uuid        AS uir_id,
  s.uir_count
FROM public.v_uir_shortfall_daily s
WHERE s.uir_count < 2

UNION ALL

SELECT
  u.guard_id,
  u.detachment_id,
  u.store_id,
  (u.incident_date AT TIME ZONE 'Asia/Manila')::date AS deviation_date,
  'for_revision'::text                               AS kind,
  u.id                                               AS uir_id,
  NULL::int                                          AS uir_count
FROM public.guard_uirs u
WHERE u.review_status = 'for_revision'

UNION ALL

SELECT
  u.guard_id,
  u.detachment_id,
  u.store_id,
  (u.incident_date AT TIME ZONE 'Asia/Manila')::date AS deviation_date,
  'rejected'::text                                   AS kind,
  u.id                                               AS uir_id,
  NULL::int                                          AS uir_count
FROM public.guard_uirs u
WHERE u.review_status = 'rejected';

GRANT SELECT ON public.v_uir_deviations TO authenticated;
