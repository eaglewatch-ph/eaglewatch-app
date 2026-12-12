-- Step 8: tighten the 7 remaining 1-10 rating CHECKs to 1-5. Per user
-- decision (2026-05-07), historical >5 values are halved via ROUND(col/2.0)::int
-- so the sentiment is preserved (10/10 = 5/5, 9/10 = 5/5, 8/10 = 4/5, ...).
UPDATE public.sa_inspections_sp SET bearing_rating              = ROUND(bearing_rating              / 2.0)::int WHERE bearing_rating              > 5;
UPDATE public.sa_inspections_sp SET uniform_appearance_rating   = ROUND(uniform_appearance_rating   / 2.0)::int WHERE uniform_appearance_rating   > 5;
UPDATE public.sa_inspections_sp SET alertness_rating            = ROUND(alertness_rating            / 2.0)::int WHERE alertness_rating            > 5;
UPDATE public.sa_inspections_sp SET politeness_rating           = ROUND(politeness_rating           / 2.0)::int WHERE politeness_rating           > 5;
UPDATE public.sa_inspections_sp SET cellphone_compliance_rating = ROUND(cellphone_compliance_rating / 2.0)::int WHERE cellphone_compliance_rating > 5;
UPDATE public.sa_inspections_sp SET uir_rating                  = ROUND(uir_rating                  / 2.0)::int WHERE uir_rating                  > 5;
UPDATE public.sa_inspections_sp SET critical_incident_rating    = ROUND(critical_incident_rating    / 2.0)::int WHERE critical_incident_rating    > 5;

ALTER TABLE public.sa_inspections_sp
  DROP CONSTRAINT IF EXISTS sa_inspections_sp_bearing_rating_check,
  DROP CONSTRAINT IF EXISTS sa_inspections_sp_uniform_appearance_rating_check,
  DROP CONSTRAINT IF EXISTS sa_inspections_sp_alertness_rating_check,
  DROP CONSTRAINT IF EXISTS sa_inspections_sp_politeness_rating_check,
  DROP CONSTRAINT IF EXISTS sa_inspections_sp_cellphone_compliance_rating_check,
  DROP CONSTRAINT IF EXISTS sa_inspections_sp_uir_rating_check,
  DROP CONSTRAINT IF EXISTS sa_inspections_sp_critical_incident_rating_check;

ALTER TABLE public.sa_inspections_sp
  ADD CONSTRAINT sa_inspections_sp_bearing_rating_check              CHECK (bearing_rating              BETWEEN 1 AND 5),
  ADD CONSTRAINT sa_inspections_sp_uniform_appearance_rating_check   CHECK (uniform_appearance_rating   BETWEEN 1 AND 5),
  ADD CONSTRAINT sa_inspections_sp_alertness_rating_check            CHECK (alertness_rating            BETWEEN 1 AND 5),
  ADD CONSTRAINT sa_inspections_sp_politeness_rating_check           CHECK (politeness_rating           BETWEEN 1 AND 5),
  ADD CONSTRAINT sa_inspections_sp_cellphone_compliance_rating_check CHECK (cellphone_compliance_rating BETWEEN 1 AND 5),
  ADD CONSTRAINT sa_inspections_sp_uir_rating_check                  CHECK (uir_rating                  BETWEEN 1 AND 5),
  ADD CONSTRAINT sa_inspections_sp_critical_incident_rating_check    CHECK (critical_incident_rating    BETWEEN 1 AND 5);

COMMENT ON COLUMN public.sa_inspections_sp.bearing_rating              IS 'Rubric changed from 1-10 to 1-5 on 2026-05-08; pre-cutover values halved (ROUND(col/2.0)).';
COMMENT ON COLUMN public.sa_inspections_sp.uniform_appearance_rating   IS 'Rubric changed from 1-10 to 1-5 on 2026-05-08; pre-cutover values halved (ROUND(col/2.0)).';
COMMENT ON COLUMN public.sa_inspections_sp.alertness_rating            IS 'Rubric changed from 1-10 to 1-5 on 2026-05-08; pre-cutover values halved (ROUND(col/2.0)).';
COMMENT ON COLUMN public.sa_inspections_sp.politeness_rating           IS 'Rubric changed from 1-10 to 1-5 on 2026-05-08; pre-cutover values halved (ROUND(col/2.0)).';
COMMENT ON COLUMN public.sa_inspections_sp.cellphone_compliance_rating IS 'Rubric changed from 1-10 to 1-5 on 2026-05-08; pre-cutover values halved (ROUND(col/2.0)).';
COMMENT ON COLUMN public.sa_inspections_sp.uir_rating                  IS 'Rubric changed from 1-10 to 1-5 on 2026-05-08; pre-cutover values halved (ROUND(col/2.0)).';
COMMENT ON COLUMN public.sa_inspections_sp.critical_incident_rating    IS 'Rubric changed from 1-10 to 1-5 on 2026-05-08; pre-cutover values halved (ROUND(col/2.0)).';
