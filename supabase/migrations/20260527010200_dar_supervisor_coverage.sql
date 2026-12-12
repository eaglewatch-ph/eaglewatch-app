-- supabase/migrations/20260527_010200_dar_supervisor_coverage.sql
-- Temporary cross-detachment supervisor coverage for DAR filing.
-- Used when a detachment's regular supervisors are unavailable (leave, etc.).

CREATE TABLE public.dar_supervisor_coverage (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id            uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  covering_employee_id     uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  covering_from            date NOT NULL,
  covering_until           date NOT NULL,
  reason                   text,
  granted_by_user_id       uuid REFERENCES auth.users(id),
  revoked_at               timestamptz,
  revoked_by_user_id       uuid REFERENCES auth.users(id),
  created_at               timestamptz NOT NULL DEFAULT now(),
  CHECK (covering_until >= covering_from)
);

CREATE INDEX idx_dar_cov_det_date
  ON public.dar_supervisor_coverage(detachment_id, covering_from, covering_until)
  WHERE revoked_at IS NULL;

CREATE INDEX idx_dar_cov_employee
  ON public.dar_supervisor_coverage(covering_employee_id)
  WHERE revoked_at IS NULL;

ALTER TABLE public.dar_supervisor_coverage ENABLE ROW LEVEL SECURITY;

-- Read: authenticated users (covering supervisor must see their own rows;
-- admins see all; detachment supervisors see their own detachment's rows)
CREATE POLICY dar_cov_read ON public.dar_supervisor_coverage
  FOR SELECT TO authenticated
  USING (
    (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
    OR EXISTS (
      SELECT 1 FROM public.detachment_supervisors ds
      JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = dar_supervisor_coverage.detachment_id
        AND (e.user_id = auth.uid() OR auth.uid() = ANY(e.linked_user_ids))
    )
    OR EXISTS (
      SELECT 1 FROM public.employees e
      WHERE e.id = dar_supervisor_coverage.covering_employee_id
        AND (e.user_id = auth.uid() OR auth.uid() = ANY(e.linked_user_ids))
    )
  );

-- Write: admin OR active supervisor of the detachment
CREATE POLICY dar_cov_write ON public.dar_supervisor_coverage
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
    OR EXISTS (
      SELECT 1 FROM public.detachment_supervisors ds
      JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = dar_supervisor_coverage.detachment_id
        AND (e.user_id = auth.uid() OR auth.uid() = ANY(e.linked_user_ids))
    )
  );

CREATE POLICY dar_cov_update ON public.dar_supervisor_coverage
  FOR UPDATE TO authenticated
  USING (
    (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
    OR (
      granted_by_user_id = auth.uid()
      AND EXISTS (
        SELECT 1 FROM public.detachment_supervisors ds
        JOIN public.employees e ON e.id = ds.employee_id
        WHERE ds.detachment_id = dar_supervisor_coverage.detachment_id
          AND (e.user_id = auth.uid() OR auth.uid() = ANY(e.linked_user_ids))
      )
    )
  );

COMMENT ON TABLE public.dar_supervisor_coverage IS
  'Temporary cross-detachment DAR filing delegation. Spec §5.2.';
