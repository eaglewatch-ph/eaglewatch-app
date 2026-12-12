-- Tracks SA / admin actions on a non-compliance deviation row. Deviation rows
-- themselves are computed from views (no persistent row id), so we anchor by
-- the synthetic key the UI generates (e.g., "late_start:<guard>:<date>") and
-- denormalize guard/detachment for filtering + RLS.

CREATE TABLE IF NOT EXISTS public.deviation_actions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deviation_key   text NOT NULL,
  action_type     text NOT NULL CHECK (action_type IN ('reason', 'for_discipline', 'approved')),
  reason          text,
  submitted_by    uuid NOT NULL REFERENCES auth.users(id),
  submitted_at    timestamptz NOT NULL DEFAULT now(),

  -- Denormalized context for RLS + filtering
  guard_id           uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  detachment_id      uuid REFERENCES public.detachments(id) ON DELETE SET NULL,
  deviation_category text CHECK (deviation_category IN ('attendance', 'uir', 'inspection', 'warning')),
  deviation_kind     text
);

CREATE INDEX IF NOT EXISTS idx_deviation_actions_key   ON public.deviation_actions(deviation_key);
CREATE INDEX IF NOT EXISTS idx_deviation_actions_guard ON public.deviation_actions(guard_id);
CREATE INDEX IF NOT EXISTS idx_deviation_actions_det   ON public.deviation_actions(detachment_id);

ALTER TABLE public.deviation_actions ENABLE ROW LEVEL SECURITY;

CREATE POLICY "deviation_actions: read scoped" ON public.deviation_actions
  FOR SELECT TO authenticated
  USING (
    (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['admin','supervisor']::text[]
    OR submitted_by = auth.uid()
    OR (
      (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['sa']::text[]
      AND detachment_id IN (
        SELECT ds.detachment_id FROM public.detachment_supervisors ds
        JOIN public.employees e ON e.id = ds.employee_id
        WHERE e.user_id = auth.uid()
      )
    )
  );

CREATE POLICY "deviation_actions: insert by role" ON public.deviation_actions
  FOR INSERT TO authenticated
  WITH CHECK (
    submitted_by = auth.uid()
    AND (
      (
        action_type = 'approved'
        AND (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['admin','supervisor']::text[]
      )
      OR (
        action_type IN ('reason', 'for_discipline')
        AND (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['sa','admin','supervisor']::text[]
      )
    )
  );

GRANT SELECT, INSERT ON public.deviation_actions TO authenticated;
