-- -------------------------------------------------------
-- sa_inspections_sp  (Report 2: SA Single Post Inspection)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sa_inspections_sp (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id           uuid        NOT NULL REFERENCES public.security_assistants(id),
  submitted_by    uuid        NOT NULL REFERENCES auth.users(id),
  store_id        uuid        REFERENCES public.stores(id) ON DELETE SET NULL,
  review_status   text        NOT NULL DEFAULT 'pending'
                              CHECK (review_status IN ('pending','reviewed','approved')),
  reviewer_notes  text,

  -- Header
  guard_name          text,
  guard_cellphone_type text,

  -- Inspector
  place_of_origin     text,
  travel_time_mins    integer,

  -- Location / Timing
  last_inspection_date    date,

  -- Guard Appearance
  bearing_rating          integer CHECK (bearing_rating BETWEEN 1 AND 10),
  haircut_facial_hair     text,
  uniform_checklist       text,
  uniform_appearance_rating integer CHECK (uniform_appearance_rating BETWEEN 1 AND 10),

  -- Attitude
  alertness_rating        integer CHECK (alertness_rating BETWEEN 1 AND 10),
  politeness_rating       integer CHECK (politeness_rating BETWEEN 1 AND 10),
  cellphone_compliance_rating integer CHECK (cellphone_compliance_rating BETWEEN 1 AND 10),

  -- Security Procedures
  uir_last_datetime       timestamptz,
  uir_rating              integer CHECK (uir_rating BETWEEN 1 AND 10),
  last_incident_report    text,
  critical_incident_rating integer CHECK (critical_incident_rating BETWEEN 1 AND 10),
  travel_path_signed      boolean NOT NULL DEFAULT false,
  health_declaration_done boolean NOT NULL DEFAULT false,
  opening_closing_checklist_done boolean NOT NULL DEFAULT false,

  -- Logbook Checking
  lfo_compliant           boolean NOT NULL DEFAULT false,
  tickler_policy_compliant boolean NOT NULL DEFAULT false,
  bag_inspection_compliant boolean NOT NULL DEFAULT false,
  midnight_sales_violation boolean NOT NULL DEFAULT false,
  parking_overstaying     boolean NOT NULL DEFAULT false,
  break_receipts_compliant boolean NOT NULL DEFAULT false,

  -- SA Audit
  violation_form_done     boolean NOT NULL DEFAULT false,
  alarm_backdoor_ok       boolean NOT NULL DEFAULT false,
  cctv_dvr_ok             boolean NOT NULL DEFAULT false,
  parking_monitored       boolean NOT NULL DEFAULT false,
  parking_slots_count     integer,
  time_spent_mins         integer,
  rm_mic_on_duty          boolean NOT NULL DEFAULT false,
  rm_mic_concerns         text,
  sa_recommendation       text,

  -- Photo + GPS
  photo_url       text,
  latitude        float8,
  longitude       float8,
  submitted_at    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.sa_inspections_sp ENABLE ROW LEVEL SECURITY;

CREATE POLICY "sa_inspections_sp: sa insert"
  ON public.sa_inspections_sp FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "sa_inspections_sp: read own or higher"
  ON public.sa_inspections_sp FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['admin','supervisor']::text[]
  );

CREATE POLICY "sa_inspections_sp: admin update"
  ON public.sa_inspections_sp FOR UPDATE TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- -------------------------------------------------------
-- sa_inspections_det  (Report 3: SA Detachment Inspection)
-- -------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sa_inspections_det (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id           uuid        NOT NULL REFERENCES public.security_assistants(id),
  submitted_by    uuid        NOT NULL REFERENCES auth.users(id),
  detachment_id   uuid        REFERENCES public.detachments(id) ON DELETE SET NULL,
  review_status   text        NOT NULL DEFAULT 'pending'
                              CHECK (review_status IN ('pending','reviewed','approved')),
  reviewer_notes  text,

  -- Basic Info
  travel_time_mins    integer,
  inspection_time     timestamptz,

  -- I. Standards
  cellphone_policy_ok     boolean NOT NULL DEFAULT false,
  firearms_policy_ok      boolean NOT NULL DEFAULT false,
  uniform_haircut_ok      boolean NOT NULL DEFAULT false,
  biometrics_ok           boolean NOT NULL DEFAULT false,
  logbook_recording_ok    boolean NOT NULL DEFAULT false,
  ddo_license_ok          boolean NOT NULL DEFAULT false,
  guard_post_jd_ok        boolean NOT NULL DEFAULT false,
  key_handling_ok         boolean NOT NULL DEFAULT false,
  frisking_policy_ok      boolean NOT NULL DEFAULT false,
  guard_mounting_ok       boolean NOT NULL DEFAULT false,

  -- II. Manpower
  forecast_schedule_ok    boolean NOT NULL DEFAULT false,
  accessibility_form_ok   boolean NOT NULL DEFAULT false,
  manpower_tracker_ok     boolean NOT NULL DEFAULT false,
  guard_list_ok           boolean NOT NULL DEFAULT false,
  post_rotation_ok        boolean NOT NULL DEFAULT false,
  shift_rotation_ok       boolean NOT NULL DEFAULT false,
  mdbdo_ratio_ok          boolean NOT NULL DEFAULT false,

  -- III. Reporting
  vehicle_stat_report_ok  boolean NOT NULL DEFAULT false,
  viber_text_formats_ok   boolean NOT NULL DEFAULT false,
  client_reports_ok       boolean NOT NULL DEFAULT false,

  -- IV. Equipment
  egts_chips_ok           boolean NOT NULL DEFAULT false,
  motorcycle_standard_ok  boolean NOT NULL DEFAULT false,
  agency_equipment_ok     boolean NOT NULL DEFAULT false,
  client_equipment_ok     boolean NOT NULL DEFAULT false,

  -- Operational
  guard_appraisal_done    boolean NOT NULL DEFAULT false,
  security_hazards_notes  text,
  total_violations        integer NOT NULL DEFAULT 0,
  remarks                 text,

  -- Photo + GPS
  photo_url       text,
  latitude        float8,
  longitude       float8,
  submitted_at    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.sa_inspections_det ENABLE ROW LEVEL SECURITY;

CREATE POLICY "sa_inspections_det: sa insert"
  ON public.sa_inspections_det FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "sa_inspections_det: read own or higher"
  ON public.sa_inspections_det FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['admin','supervisor']::text[]
  );

CREATE POLICY "sa_inspections_det: admin update"
  ON public.sa_inspections_det FOR UPDATE TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);
