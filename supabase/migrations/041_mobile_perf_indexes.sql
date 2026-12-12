-- Performance indexes for commonly queried columns
-- Existing indexes cover: dtr_entries(detachment_id, work_date), guard_movement_reports, duty_extensions, undertime_reports, guard_uirs, sa_payroll, dmc_added_guards

CREATE INDEX IF NOT EXISTS idx_employees_detachment_id
  ON public.employees(detachment_id);

CREATE INDEX IF NOT EXISTS idx_employees_type_status
  ON public.employees(employee_type, status);

CREATE INDEX IF NOT EXISTS idx_idof_entries_det_post
  ON public.idof_entries(detachment_id, post_type);

CREATE INDEX IF NOT EXISTS idx_guard_soundoffs_det_submitted
  ON public.guard_soundoffs(detachment_id, submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_det_supervisors_det_position
  ON public.detachment_supervisors(detachment_id, position);

CREATE INDEX IF NOT EXISTS idx_det_supervisors_emp_position
  ON public.detachment_supervisors(employee_id, position);

CREATE INDEX IF NOT EXISTS idx_leave_applications_guard_dates
  ON public.leave_applications(guard_id, leave_start, leave_end);
