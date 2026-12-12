-- ================================================================
-- Migration 032: Guard Movement Reports
--
-- Supervisor-submitted log of guard status changes (leaves, suspension,
-- AWOL, etc). On admin acknowledge, the matching value is copied to
-- employees.status. Pending rows do NOT affect the roster.
-- ================================================================

CREATE TABLE IF NOT EXISTS public.guard_movement_reports (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  submitted_by      uuid        NOT NULL REFERENCES auth.users(id),
  supervisor_id     uuid        NOT NULL REFERENCES public.employees(id),
  guard_id          uuid        NOT NULL REFERENCES public.employees(id),
  detachment_id     uuid        NOT NULL REFERENCES public.detachments(id),

  movement_type     text        NOT NULL CHECK (movement_type IN (
                                  'on_educational_leave','on_vacation_leave','on_paternity_leave','on_maternity_leave',
                                  'on_201_completion_leave','on_training_leave','on_emergency_leave','on_sick_leave',
                                  'under_investigation','suspended','awol_confirmed'
                                )),
  effective_date    date        NOT NULL,
  expected_return   date,
  notes             text,
  photo_urls        text[]      NOT NULL DEFAULT '{}',

  review_status     text        NOT NULL DEFAULT 'pending'
                                CHECK (review_status IN ('pending','acknowledged','flagged')),
  reviewer_id       uuid        REFERENCES auth.users(id),
  reviewed_at       timestamptz,
  reviewer_notes    text,
  applied_to_status boolean     NOT NULL DEFAULT false,

  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS gmv_det_date_idx  ON public.guard_movement_reports (detachment_id, effective_date);
CREATE INDEX IF NOT EXISTS gmv_guard_date_idx ON public.guard_movement_reports (guard_id, effective_date);
CREATE INDEX IF NOT EXISTS gmv_status_idx    ON public.guard_movement_reports (review_status);

ALTER TABLE public.guard_movement_reports ENABLE ROW LEVEL SECURITY;

CREATE POLICY "gmv: insert own"
  ON public.guard_movement_reports FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "gmv: read scoped"
  ON public.guard_movement_reports FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
    OR (
      (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['supervisor']::text[]
      AND EXISTS (
        SELECT 1
        FROM public.detachment_supervisors ds
        JOIN public.employees e ON e.id = ds.employee_id
        WHERE ds.detachment_id = guard_movement_reports.detachment_id
          AND e.user_id = auth.uid()
      )
    )
  );

CREATE POLICY "gmv: admin update"
  ON public.guard_movement_reports FOR UPDATE TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);
