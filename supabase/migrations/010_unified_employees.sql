-- ============================================================
-- 010_unified_employees.sql
-- Unifies guards + supervisors + security_assistants into a single
-- `employees` table with a discriminator column `employee_type`.
--
-- - Preserves existing IDs so FKs from reports/trackers stay valid.
-- - Repoints FK constraints to employees(id).
-- - Drops the three old tables.
-- - Expands status to cover all 26 detailed categories (shared across all types).
-- - Adds: guard_code (unique), is_non_confirming, personal info fields, address fields.
-- ============================================================

-- -------------------------------------------------------
-- 1. Create unified employees table
-- -------------------------------------------------------
CREATE TABLE public.employees (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  employee_type      text        NOT NULL CHECK (employee_type IN ('guard','supervisor','sa')),

  -- Unique identifier
  guard_code         text,
  is_non_confirming  boolean     NOT NULL DEFAULT false,

  -- Personal info
  first_name         text,
  middle_name        text,
  last_name          text,
  suffix             text,
  full_name          text,
  gender             text        CHECK (gender IN ('male','female')),
  birth_date         date,
  height_feet        integer     CHECK (height_feet BETWEEN 0 AND 8),
  height_inches      integer     CHECK (height_inches BETWEEN 0 AND 11),
  civil_status       text        CHECK (civil_status IN ('single','married','widowed','separated','divorced')),
  religion           text,
  educational_attainment text,
  employment_type    text        CHECK (employment_type IN ('regular','probationary','reliever','contractual')),
  photo_url          text,
  contact_number     text,

  -- Address
  street             text,
  barangay           text,
  city               text,
  province           text,
  postal_code        text,

  -- Assignment
  store_id           uuid        REFERENCES public.stores(id) ON DELETE SET NULL,
  detachment_id      uuid        REFERENCES public.detachments(id) ON DELETE SET NULL,
  position           text,
  shift              text        CHECK (shift IN ('DS','NS')),

  -- Supervisor-specific (legacy fields kept)
  gss_number             text,
  license_task_number    text,
  license_expiry_date    date,
  training_01b6_batch    text,
  training_01b6_win_batch  text,
  training_01b6_jgss_batch text,
  training_bsoc_batch    text,
  training_cut_batch     text,
  date_changed_order     date,
  probation_order_date   date,
  interview_date         date,
  supervisor_training_date date,
  rate                   numeric(10,2),
  remarks                text,

  -- SA-specific
  area               text,
  google_form_name   text,

  -- Unified status (26 detailed categories)
  status             text        NOT NULL DEFAULT 'for_interview'
                                 CHECK (status IN (
                                   'for_interview','for_ojt',
                                   'issued_assignment_order','on_duty',
                                   'on_sick_leave','on_emergency_leave','on_vacation_leave','on_maternity_leave',
                                   'on_paternity_leave','on_201_completion_leave','on_training_leave','on_educational_leave',
                                   'under_investigation','suspended','awol_unverified','awol_confirmed','awol_notice_sent',
                                   'reserve','floating','quarantine','on_lockdown','no_transportation',
                                   'deceased','dismissed','awol_permanent','resigned','backout'
                                 )),

  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX employees_guard_code_unique
  ON public.employees (guard_code) WHERE guard_code IS NOT NULL;

ALTER TABLE public.employees ENABLE ROW LEVEL SECURITY;

CREATE POLICY "employees: authenticated read"
  ON public.employees FOR SELECT TO authenticated USING (true);

CREATE POLICY "employees: admin write"
  ON public.employees FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- -------------------------------------------------------
-- 2. Migrate data from guards → employees
-- -------------------------------------------------------
INSERT INTO public.employees (
  id, user_id, employee_type,
  full_name, gss_number, store_id, detachment_id,
  position, shift, contact_number,
  status, created_at
)
SELECT
  id, user_id, 'guard',
  full_name, gss_number, store_id, detachment_id,
  position, shift, contact_number,
  CASE status
    WHEN 'active'   THEN 'on_duty'
    WHEN 'absent'   THEN 'awol_unverified'
    WHEN 'leave'    THEN 'on_vacation_leave'
    WHEN 'reliever' THEN 'reserve'
    WHEN 'day_off'  THEN 'on_duty'
    WHEN 'on_hold'  THEN 'under_investigation'
    ELSE 'on_duty'
  END,
  created_at
FROM public.guards;

-- Migrate supervisors → employees
INSERT INTO public.employees (
  id, user_id, employee_type,
  full_name, gss_number, detachment_id, position,
  license_task_number, license_expiry_date,
  training_01b6_batch, training_01b6_win_batch, training_01b6_jgss_batch,
  training_bsoc_batch, training_cut_batch,
  date_changed_order, probation_order_date, interview_date, supervisor_training_date,
  rate, remarks,
  status, created_at
)
SELECT
  id, user_id, 'supervisor',
  full_name, gss_number, detachment_id, position,
  license_task_number, license_expiry_date,
  training_01b6_batch, training_01b6_win_batch, training_01b6_jgss_batch,
  training_bsoc_batch, training_cut_batch,
  date_changed_order, probation_order_date, interview_date, supervisor_training_date,
  rate, remarks,
  CASE status
    WHEN 'active'   THEN 'on_duty'
    WHEN 'inactive' THEN 'resigned'
    ELSE 'on_duty'
  END,
  created_at
FROM public.supervisors;

-- Migrate security_assistants → employees
INSERT INTO public.employees (
  id, user_id, employee_type,
  full_name, area, google_form_name,
  status, created_at
)
SELECT
  id, user_id, 'sa',
  full_name, area, google_form_name,
  CASE status
    WHEN 'active'   THEN 'on_duty'
    WHEN 'inactive' THEN 'resigned'
    ELSE 'on_duty'
  END,
  created_at
FROM public.security_assistants;

-- -------------------------------------------------------
-- 3. Repoint FK constraints to employees(id)
-- -------------------------------------------------------
-- guard_soundoffs
ALTER TABLE public.guard_soundoffs DROP CONSTRAINT IF EXISTS guard_soundoffs_guard_id_fkey;
ALTER TABLE public.guard_soundoffs ADD CONSTRAINT guard_soundoffs_guard_id_fkey
  FOREIGN KEY (guard_id) REFERENCES public.employees(id) ON DELETE CASCADE;

-- guard_uirs
ALTER TABLE public.guard_uirs DROP CONSTRAINT IF EXISTS guard_uirs_guard_id_fkey;
ALTER TABLE public.guard_uirs ADD CONSTRAINT guard_uirs_guard_id_fkey
  FOREIGN KEY (guard_id) REFERENCES public.employees(id) ON DELETE CASCADE;

-- leave_applications
ALTER TABLE public.leave_applications DROP CONSTRAINT IF EXISTS leave_applications_guard_id_fkey;
ALTER TABLE public.leave_applications ADD CONSTRAINT leave_applications_guard_id_fkey
  FOREIGN KEY (guard_id) REFERENCES public.employees(id) ON DELETE CASCADE;

-- leave_3rd_day_status
ALTER TABLE public.leave_3rd_day_status DROP CONSTRAINT IF EXISTS leave_3rd_day_status_guard_id_fkey;
ALTER TABLE public.leave_3rd_day_status ADD CONSTRAINT leave_3rd_day_status_guard_id_fkey
  FOREIGN KEY (guard_id) REFERENCES public.employees(id) ON DELETE CASCADE;

-- back_to_duty_requests
ALTER TABLE public.back_to_duty_requests DROP CONSTRAINT IF EXISTS back_to_duty_requests_guard_id_fkey;
ALTER TABLE public.back_to_duty_requests ADD CONSTRAINT back_to_duty_requests_guard_id_fkey
  FOREIGN KEY (guard_id) REFERENCES public.employees(id) ON DELETE CASCADE;

-- beyond_12_hours
ALTER TABLE public.beyond_12_hours DROP CONSTRAINT IF EXISTS beyond_12_hours_guard_id_fkey;
ALTER TABLE public.beyond_12_hours ADD CONSTRAINT beyond_12_hours_guard_id_fkey
  FOREIGN KEY (guard_id) REFERENCES public.employees(id) ON DELETE CASCADE;

-- dtr_entries
ALTER TABLE public.dtr_entries DROP CONSTRAINT IF EXISTS dtr_entries_guard_id_fkey;
ALTER TABLE public.dtr_entries ADD CONSTRAINT dtr_entries_guard_id_fkey
  FOREIGN KEY (guard_id) REFERENCES public.employees(id) ON DELETE CASCADE;

-- sa_soundoffs
ALTER TABLE public.sa_soundoffs DROP CONSTRAINT IF EXISTS sa_soundoffs_sa_id_fkey;
ALTER TABLE public.sa_soundoffs ADD CONSTRAINT sa_soundoffs_sa_id_fkey
  FOREIGN KEY (sa_id) REFERENCES public.employees(id) ON DELETE CASCADE;

-- sa_inspections_sp
ALTER TABLE public.sa_inspections_sp DROP CONSTRAINT IF EXISTS sa_inspections_sp_sa_id_fkey;
ALTER TABLE public.sa_inspections_sp ADD CONSTRAINT sa_inspections_sp_sa_id_fkey
  FOREIGN KEY (sa_id) REFERENCES public.employees(id);

-- sa_inspections_det
ALTER TABLE public.sa_inspections_det DROP CONSTRAINT IF EXISTS sa_inspections_det_sa_id_fkey;
ALTER TABLE public.sa_inspections_det ADD CONSTRAINT sa_inspections_det_sa_id_fkey
  FOREIGN KEY (sa_id) REFERENCES public.employees(id);

-- sa_critical_incidents
ALTER TABLE public.sa_critical_incidents DROP CONSTRAINT IF EXISTS sa_critical_incidents_sa_id_fkey;
ALTER TABLE public.sa_critical_incidents ADD CONSTRAINT sa_critical_incidents_sa_id_fkey
  FOREIGN KEY (sa_id) REFERENCES public.employees(id);

-- sa_accessibility_reports
ALTER TABLE public.sa_accessibility_reports DROP CONSTRAINT IF EXISTS sa_accessibility_reports_sa_id_fkey;
ALTER TABLE public.sa_accessibility_reports ADD CONSTRAINT sa_accessibility_reports_sa_id_fkey
  FOREIGN KEY (sa_id) REFERENCES public.employees(id);

-- sa_store_assignments
ALTER TABLE public.sa_store_assignments DROP CONSTRAINT IF EXISTS sa_store_assignments_sa_id_fkey;
ALTER TABLE public.sa_store_assignments ADD CONSTRAINT sa_store_assignments_sa_id_fkey
  FOREIGN KEY (sa_id) REFERENCES public.employees(id) ON DELETE CASCADE;

-- -------------------------------------------------------
-- 4. Drop old tables (now unused)
-- -------------------------------------------------------
DROP TABLE public.guards               CASCADE;
DROP TABLE public.supervisors          CASCADE;
DROP TABLE public.security_assistants  CASCADE;
