-- ================================================================
-- Migration 031: Daily Reports (Guard Mounting + Augmentation)
--
-- Supervisor-submitted, admin-reviewed daily operational reports.
-- RLS follows the migration-006 pattern:
--   insert: submitted_by = auth.uid()
--   select: submitter OR role in (supervisor, admin) scoped to
--           supervisor's assigned detachments (admin sees all)
--   update: admin only
-- ================================================================

CREATE TABLE IF NOT EXISTS public.guard_mounting_reports (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  submitted_by    uuid        NOT NULL REFERENCES auth.users(id),
  supervisor_id   uuid        NOT NULL REFERENCES public.employees(id),
  detachment_id   uuid        NOT NULL REFERENCES public.detachments(id),

  report_date     date        NOT NULL,
  shift           text        NOT NULL CHECK (shift IN ('day','night')),
  guards_mounted  jsonb       NOT NULL,
  remarks         text,
  photo_urls      text[]      NOT NULL DEFAULT '{}',

  review_status   text        NOT NULL DEFAULT 'pending'
                              CHECK (review_status IN ('pending','acknowledged','flagged')),
  reviewer_id     uuid        REFERENCES auth.users(id),
  reviewed_at     timestamptz,
  reviewer_notes  text,

  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS guard_mounting_reports_det_date_idx
  ON public.guard_mounting_reports (detachment_id, report_date);
CREATE INDEX IF NOT EXISTS guard_mounting_reports_status_idx
  ON public.guard_mounting_reports (review_status);

ALTER TABLE public.guard_mounting_reports ENABLE ROW LEVEL SECURITY;

CREATE POLICY "gmr: insert own"
  ON public.guard_mounting_reports FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "gmr: read scoped"
  ON public.guard_mounting_reports FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
    OR (
      (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['supervisor']::text[]
      AND EXISTS (
        SELECT 1
        FROM public.detachment_supervisors ds
        JOIN public.employees e ON e.id = ds.employee_id
        WHERE ds.detachment_id = guard_mounting_reports.detachment_id
          AND e.user_id = auth.uid()
      )
    )
  );

CREATE POLICY "gmr: admin update"
  ON public.guard_mounting_reports FOR UPDATE TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);


CREATE TABLE IF NOT EXISTS public.augmentation_reports (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  submitted_by         uuid        NOT NULL REFERENCES auth.users(id),
  supervisor_id        uuid        NOT NULL REFERENCES public.employees(id),
  detachment_id        uuid        NOT NULL REFERENCES public.detachments(id),

  report_date          date        NOT NULL,
  shift                text        NOT NULL CHECK (shift IN ('day','night')),
  augmenting_guard_id  uuid        NOT NULL REFERENCES public.employees(id),
  covered_guard_id     uuid        REFERENCES public.employees(id),
  reason               text        NOT NULL,
  hours                numeric(5,2),
  photo_urls           text[]      NOT NULL DEFAULT '{}',

  review_status        text        NOT NULL DEFAULT 'pending'
                                   CHECK (review_status IN ('pending','acknowledged','flagged')),
  reviewer_id          uuid        REFERENCES auth.users(id),
  reviewed_at          timestamptz,
  reviewer_notes       text,

  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS augmentation_reports_det_date_idx
  ON public.augmentation_reports (detachment_id, report_date);
CREATE INDEX IF NOT EXISTS augmentation_reports_status_idx
  ON public.augmentation_reports (review_status);

ALTER TABLE public.augmentation_reports ENABLE ROW LEVEL SECURITY;

CREATE POLICY "aug: insert own"
  ON public.augmentation_reports FOR INSERT TO authenticated
  WITH CHECK (submitted_by = auth.uid());

CREATE POLICY "aug: read scoped"
  ON public.augmentation_reports FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
    OR (
      (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['supervisor']::text[]
      AND EXISTS (
        SELECT 1
        FROM public.detachment_supervisors ds
        JOIN public.employees e ON e.id = ds.employee_id
        WHERE ds.detachment_id = augmentation_reports.detachment_id
          AND e.user_id = auth.uid()
      )
    )
  );

CREATE POLICY "aug: admin update"
  ON public.augmentation_reports FOR UPDATE TO authenticated
  USING ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]);
