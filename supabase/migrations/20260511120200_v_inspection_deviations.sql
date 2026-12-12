-- Per-inspection-row deviation flags for the non-compliance dashboard.
-- UNION across the McDo (sa_inspections_sp) and Planet Sports
-- (sa_inspections_planet_sports_sp) tables; client_kind discriminator lets
-- consumers filter without joining detachments.
--
-- Deviation rules:
--   haircut_flagged    : any uniform_hygiene_deviations[] entry with type='haircut'
--   uniform_flagged    : any entry with type='uniform'
--   bearing_low        : bearing_rating < 3
--   attitude_low       : any of alertness/politeness/cellphone_compliance < 3
--   logbook_flagged    : logbook_rating < 3 (the spec says "<3 score"; the 6
--                        boolean fields are supporting detail, not the trigger,
--                        because they default to FALSE so 100% of records would
--                        otherwise flag)
--   sec_procedures_low : uir_rating OR critical_incident_rating < 3
--
-- Ratings are 1–5 since 2026-05-08 (migration 20260508100000); NULL means not rated.

CREATE OR REPLACE VIEW public.v_inspection_deviations AS
SELECT
  i.id,
  'mcdonalds'::text                                                          AS client_kind,
  i.guard_id,
  i.guard_name,
  i.store_id                                                                 AS detachment_id,
  i.sa_id,
  i.submitted_at,
  EXISTS (SELECT 1 FROM jsonb_array_elements(i.uniform_hygiene_deviations) e
          WHERE e->>'type' = 'haircut')                                      AS haircut_flagged,
  EXISTS (SELECT 1 FROM jsonb_array_elements(i.uniform_hygiene_deviations) e
          WHERE e->>'type' = 'uniform')                                      AS uniform_flagged,
  (i.bearing_rating IS NOT NULL AND i.bearing_rating < 3)                    AS bearing_low,
  (
       (i.alertness_rating IS NOT NULL AND i.alertness_rating < 3)
    OR (i.politeness_rating IS NOT NULL AND i.politeness_rating < 3)
    OR (i.cellphone_compliance_rating IS NOT NULL AND i.cellphone_compliance_rating < 3)
  )                                                                          AS attitude_low,
  (i.logbook_rating IS NOT NULL AND i.logbook_rating < 3)                                                                          AS logbook_flagged,
  (
       (i.uir_rating IS NOT NULL AND i.uir_rating < 3)
    OR (i.critical_incident_rating IS NOT NULL AND i.critical_incident_rating < 3)
  )                                                                          AS sec_procedures_low
FROM public.sa_inspections_sp i

UNION ALL

SELECT
  i.id,
  'planet-sports'::text,
  i.guard_id,
  i.guard_name,
  i.store_id,
  i.sa_id,
  i.submitted_at,
  EXISTS (SELECT 1 FROM jsonb_array_elements(i.uniform_hygiene_deviations) e
          WHERE e->>'type' = 'haircut'),
  EXISTS (SELECT 1 FROM jsonb_array_elements(i.uniform_hygiene_deviations) e
          WHERE e->>'type' = 'uniform'),
  (i.bearing_rating IS NOT NULL AND i.bearing_rating < 3),
  (
       (i.alertness_rating IS NOT NULL AND i.alertness_rating < 3)
    OR (i.politeness_rating IS NOT NULL AND i.politeness_rating < 3)
    OR (i.cellphone_compliance_rating IS NOT NULL AND i.cellphone_compliance_rating < 3)
  ),
  (i.logbook_rating IS NOT NULL AND i.logbook_rating < 3),
  (
       (i.uir_rating IS NOT NULL AND i.uir_rating < 3)
    OR (i.critical_incident_rating IS NOT NULL AND i.critical_incident_rating < 3)
  )
FROM public.sa_inspections_planet_sports_sp i;

GRANT SELECT ON public.v_inspection_deviations TO authenticated;
