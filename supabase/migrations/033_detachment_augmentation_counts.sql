-- Per-day Augmentation (DS/NS) counts manually input by a supervisor / admin
-- on the Manpower Matrix card. One row per (detachment, date).

CREATE TABLE IF NOT EXISTS public.detachment_augmentation_counts (
  detachment_id uuid       NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  report_date   date       NOT NULL,
  ds_count      integer    NOT NULL DEFAULT 0 CHECK (ds_count >= 0),
  ns_count      integer    NOT NULL DEFAULT 0 CHECK (ns_count >= 0),
  updated_by    uuid                REFERENCES auth.users(id),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (detachment_id, report_date)
);

ALTER TABLE public.detachment_augmentation_counts ENABLE ROW LEVEL SECURITY;

-- Admins can do anything
CREATE POLICY "aug_cnt: admin all"
  ON public.detachment_augmentation_counts
  FOR ALL TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);

-- Supervisors can SELECT/INSERT/UPDATE for detachments they are assigned to
CREATE POLICY "aug_cnt: supervisor read"
  ON public.detachment_augmentation_counts FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.detachment_supervisors ds
      JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = detachment_augmentation_counts.detachment_id
        AND e.user_id = auth.uid()
    )
  );

CREATE POLICY "aug_cnt: supervisor insert"
  ON public.detachment_augmentation_counts FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.detachment_supervisors ds
      JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = detachment_augmentation_counts.detachment_id
        AND e.user_id = auth.uid()
    )
  );

CREATE POLICY "aug_cnt: supervisor update"
  ON public.detachment_augmentation_counts FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.detachment_supervisors ds
      JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = detachment_augmentation_counts.detachment_id
        AND e.user_id = auth.uid()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.detachment_supervisors ds
      JOIN public.employees e ON e.id = ds.employee_id
      WHERE ds.detachment_id = detachment_augmentation_counts.detachment_id
        AND e.user_id = auth.uid()
    )
  );
