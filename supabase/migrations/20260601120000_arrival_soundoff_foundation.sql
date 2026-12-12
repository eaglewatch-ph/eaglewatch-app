-- Arrival Sound-off foundation: per-deployment arrival confirmation.
-- Distinct from guard_soundoffs (daily DTR attendance) — never writes to DTR.

CREATE TABLE IF NOT EXISTS public.deployment_soundoffs (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  movement_id      uuid        NOT NULL REFERENCES public.guard_movement_reports(id) ON DELETE CASCADE,
  guard_id         uuid        NOT NULL REFERENCES public.employees(id),
  detachment_id    uuid        REFERENCES public.detachments(id),
  recorded_by      uuid        NOT NULL REFERENCES auth.users(id),
  recorded_by_role text        NOT NULL CHECK (recorded_by_role IN ('guard','supervisor','admin')),
  method           text        NOT NULL CHECK (method IN ('verified','relayed')),
  sounded_off_at   timestamptz NOT NULL,
  latitude         float8,
  longitude        float8,
  photo_url        text,
  channel          text        NOT NULL DEFAULT 'in_app' CHECK (channel IN ('in_app','email','sms')),
  note             text,
  voided_at        timestamptz,
  voided_by        uuid        REFERENCES auth.users(id),
  void_reason      text,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS deployment_soundoffs_movement_idx ON public.deployment_soundoffs(movement_id);
CREATE INDEX IF NOT EXISTS deployment_soundoffs_guard_idx    ON public.deployment_soundoffs(guard_id);

-- Default-deny: enable RLS explicitly (don't rely on the project's auto-enable).
-- No policies yet — the table is dark behind ARRIVAL_SOUNDOFF_ENABLED (PR5a). With
-- RLS on + zero policies, authenticated/anon are denied and only service_role
-- bypasses; the explicit access policies land in PR5b alongside the capture flows.
ALTER TABLE public.deployment_soundoffs ENABLE ROW LEVEL SECURITY;

-- Cron bookkeeping for the arrival overdue/reminder sweep (PR5c): each fires once.
-- NOTE: we deliberately do NOT add a `shift` column here. guard_movement_reports
-- already carries the DS/NS shift in TWO pre-existing columns, each CHECK ('DS','NS'):
--   • ao_shift (migration 20260423103314) — written by the AO form via
--     createAOLikeMovement (Path B); this is where a manually-filed AO's shift lives.
--   • shift    (migration 20260429085218) — written by submitMovement/payload.ts
--     (Path A), used by import + the guard-requests materialization cron.
-- The new-movement form already captures DS/NS, so no form/write change is needed.
-- The arrival reader (PR5b) sources the shift as COALESCE(ao_shift, shift) so the
-- obligation derives uniformly across all AO write paths; paths that capture no
-- shift fall back to the end-of-effective-day deadline (see arrival-status.ts).
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS arrival_overdue_notified_at  timestamptz,
  ADD COLUMN IF NOT EXISTS arrival_reminder_sent_at     timestamptz;

ALTER TABLE public.detachments
  ADD COLUMN IF NOT EXISTS is_arrival_soundoff_enabled boolean NOT NULL DEFAULT false;

-- Post-2026-10-30 GRANT rule (CLAUDE.md): new public tables are not auto-exposed,
-- so grant explicitly. NOTE on this project specifically: an existing project-wide
-- ALTER DEFAULT PRIVILEGES still auto-grants full DML to `anon` on every new public
-- table regardless of this block — so the REAL gate for the dark launch is the
-- RLS-enabled + zero-policies posture above (default-deny for anon AND authenticated;
-- only service_role bypasses). The access policies land in PR5b with the capture flows.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.deployment_soundoffs TO authenticated;
GRANT ALL ON public.deployment_soundoffs TO service_role;
