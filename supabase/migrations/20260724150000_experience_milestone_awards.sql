-- 20260724150000_experience_milestone_awards.sql
-- Loyalty-award lifecycle tracking for service-milestone anniversaries
-- (Experience page → Awards worklist). The worklist computes milestone rows
-- from facts; a DB row exists only once a milestone is ACTIONED, joined on
-- (employee_id, milestone_years, anniversary_date).
-- Lifecycle: pending (implicit — no row) → prepared → awarded, plus skipped
-- (e.g. guard left before handover; reachable from pending or prepared).
-- Each transition stamps who/when/optional note; Revert steps back one state
-- (prepared→pending deletes the row). CHECKs keep stamps consistent with the
-- status (awarded rows retain prepared stamps — strict two-step lifecycle).
-- RLS mirrors employee_prior_employment (same admin-managed HR-file pattern):
-- is_active_user()-gated, SELECT admin/supervisor/accounting, writes admin-only.

CREATE TABLE public.experience_milestone_awards (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id      uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  milestone_years  int  NOT NULL CHECK (milestone_years > 0),
  anniversary_date date NOT NULL,
  status           text NOT NULL CHECK (status IN ('prepared','awarded','skipped')),
  prepared_at      timestamptz,
  prepared_by      uuid REFERENCES public.profiles(id),
  prepared_note    text,
  awarded_at       timestamptz,
  awarded_by       uuid REFERENCES public.profiles(id),
  awarded_note     text,
  skipped_at       timestamptz,
  skipped_by       uuid REFERENCES public.profiles(id),
  skipped_note     text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ema_prepared_stamped CHECK (status <> 'prepared' OR prepared_at IS NOT NULL),
  CONSTRAINT ema_awarded_stamped  CHECK (status <> 'awarded'  OR (prepared_at IS NOT NULL AND awarded_at IS NOT NULL)),
  CONSTRAINT ema_skipped_stamped  CHECK (status <> 'skipped'  OR skipped_at IS NOT NULL)
);

CREATE UNIQUE INDEX experience_milestone_awards_unique
  ON public.experience_milestone_awards (employee_id, milestone_years, anniversary_date);
CREATE INDEX experience_milestone_awards_anniv_idx
  ON public.experience_milestone_awards (anniversary_date);

ALTER TABLE public.experience_milestone_awards ENABLE ROW LEVEL SECURITY;

CREATE POLICY experience_milestone_awards_select ON public.experience_milestone_awards
  FOR SELECT TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
          WHERE p.id = (SELECT auth.uid())
          AND p.roles && ARRAY['admin','supervisor','accounting']::text[])));

CREATE POLICY experience_milestone_awards_insert ON public.experience_milestone_awards
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
              WHERE p.id = (SELECT auth.uid())
              AND p.roles && ARRAY['admin']::text[])));

CREATE POLICY experience_milestone_awards_update ON public.experience_milestone_awards
  FOR UPDATE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
          WHERE p.id = (SELECT auth.uid())
          AND p.roles && ARRAY['admin']::text[])));

CREATE POLICY experience_milestone_awards_delete ON public.experience_milestone_awards
  FOR DELETE TO authenticated
  USING ((SELECT public.is_active_user()) AND (EXISTS (SELECT 1 FROM profiles p
          WHERE p.id = (SELECT auth.uid())
          AND p.roles && ARRAY['admin']::text[])));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.experience_milestone_awards TO authenticated;
GRANT ALL ON public.experience_milestone_awards TO service_role;
