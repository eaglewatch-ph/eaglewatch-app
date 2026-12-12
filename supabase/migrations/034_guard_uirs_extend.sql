-- -------------------------------------------------------
-- 034: Extend guard_uirs to mirror SA critical-incident form
--      Add shortfall view (guards who soundoff'd but filed <2 UIRs)
-- -------------------------------------------------------

ALTER TABLE public.guard_uirs
  ADD COLUMN IF NOT EXISTS risk_category       text CHECK (risk_category IN ('blue','red','orange','green')),
  ADD COLUMN IF NOT EXISTS who_text            text,
  ADD COLUMN IF NOT EXISTS what_text           text,
  ADD COLUMN IF NOT EXISTS when_text           text,
  ADD COLUMN IF NOT EXISTS where_text          text,
  ADD COLUMN IF NOT EXISTS why_text            text,
  ADD COLUMN IF NOT EXISTS agency_notified     boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS guard_controllable  boolean,
  ADD COLUMN IF NOT EXISTS photo_urls          text[]  NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS email_recipients    text,
  ADD COLUMN IF NOT EXISTS approved_by         uuid REFERENCES auth.users(id),
  ADD COLUMN IF NOT EXISTS approved_at         timestamptz;

-- Tighten UPDATE policy: SA can only touch UIRs for stores they're assigned to.
-- Admin + supervisor keep blanket access.
DROP POLICY IF EXISTS "guard_uirs: sa admin update" ON public.guard_uirs;

CREATE POLICY "guard_uirs: sa update own stores"
  ON public.guard_uirs FOR UPDATE TO authenticated
  USING (
    (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['supervisor','admin']::text[]
    OR (
      (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['sa']::text[]
      AND store_id IS NOT NULL
      AND store_id IN (
        SELECT sa.store_id FROM public.sa_store_assignments sa
        JOIN public.employees e ON e.id = sa.sa_id
        WHERE e.user_id = auth.uid()
      )
    )
  )
  WITH CHECK (
    (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['supervisor','admin']::text[]
    OR (
      (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['sa']::text[]
      AND store_id IS NOT NULL
      AND store_id IN (
        SELECT sa.store_id FROM public.sa_store_assignments sa
        JOIN public.employees e ON e.id = sa.sa_id
        WHERE e.user_id = auth.uid()
      )
    )
  );

-- Also scope SELECT for SAs: they should only see UIRs for their assigned stores.
-- Guard keeps own submissions; supervisor/admin see all.
DROP POLICY IF EXISTS "guard_uirs: read own or higher" ON public.guard_uirs;

CREATE POLICY "guard_uirs: read scoped"
  ON public.guard_uirs FOR SELECT TO authenticated
  USING (
    submitted_by = auth.uid()
    OR (SELECT roles FROM public.profiles WHERE id = auth.uid()) && ARRAY['supervisor','admin']::text[]
    OR (
      (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['sa']::text[]
      AND store_id IS NOT NULL
      AND store_id IN (
        SELECT sa.store_id FROM public.sa_store_assignments sa
        JOIN public.employees e ON e.id = sa.sa_id
        WHERE e.user_id = auth.uid()
      )
    )
  );

-- Helpful indexes for the dashboard list/filter and shortfall join.
CREATE INDEX IF NOT EXISTS idx_guard_uirs_store_date   ON public.guard_uirs (store_id, incident_date DESC);
CREATE INDEX IF NOT EXISTS idx_guard_uirs_guard_date   ON public.guard_uirs (guard_id, incident_date DESC);
CREATE INDEX IF NOT EXISTS idx_guard_uirs_review_status ON public.guard_uirs (review_status);

-- -------------------------------------------------------
-- v_uir_shortfall_daily
-- For every (guard_id, report_date) where the guard filed a *start* soundoff,
-- expose the count of UIRs with incident_date on that date. Consumers filter
-- where uir_count < 2 to show shortfall rows.
-- -------------------------------------------------------
CREATE OR REPLACE VIEW public.v_uir_shortfall_daily AS
WITH starts AS (
  SELECT
    gs.guard_id,
    gs.store_id,
    gs.detachment_id,
    (gs.submitted_at AT TIME ZONE 'Asia/Manila')::date AS report_date
  FROM public.guard_soundoffs gs
  WHERE gs.type = 'start'
),
uir_counts AS (
  SELECT
    u.guard_id,
    (u.incident_date AT TIME ZONE 'Asia/Manila')::date AS report_date,
    COUNT(*)::int AS uir_count
  FROM public.guard_uirs u
  GROUP BY u.guard_id, (u.incident_date AT TIME ZONE 'Asia/Manila')::date
)
SELECT DISTINCT
  s.guard_id,
  e.full_name,
  e.guard_code,
  s.detachment_id,
  d.name AS detachment_name,
  s.store_id,
  st.name AS store_name,
  s.report_date,
  COALESCE(uc.uir_count, 0) AS uir_count
FROM starts s
LEFT JOIN uir_counts uc
  ON uc.guard_id = s.guard_id AND uc.report_date = s.report_date
LEFT JOIN public.employees   e  ON e.id  = s.guard_id
LEFT JOIN public.detachments d  ON d.id  = s.detachment_id
LEFT JOIN public.stores      st ON st.id = s.store_id;

GRANT SELECT ON public.v_uir_shortfall_daily TO authenticated;
