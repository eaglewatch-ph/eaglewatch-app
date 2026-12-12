-- supabase/migrations/20260518100000_guard_requests_tables.sql
--
-- Guard Requests feature: supervisor-initiated workflow with admin approval
-- for VL, Swap-DO, Consec-DO, and Transfer Detachment.
-- See docs/superpowers/specs/2026-05-18-guard-requests-design.md

CREATE TABLE IF NOT EXISTS public.guard_requests (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_type                text NOT NULL CHECK (request_type IN
                                ('vacation_leave','swap_day_off','consecutive_day_off','transfer')),
  status                      text NOT NULL DEFAULT 'pending' CHECK (status IN
                                ('pending','flagged','cancelled','approved')),

  -- Subjects
  subject_guard_id            uuid NOT NULL REFERENCES public.employees(id) ON DELETE RESTRICT,
  filing_supervisor_id        uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  detachment_id               uuid NOT NULL REFERENCES public.detachments(id) ON DELETE RESTRICT,

  -- Request fields
  start_date                  date NOT NULL,
  end_date                    date,                                  -- nullable for Transfer
  date_submitted              date NOT NULL,                         -- guard → supervisor handoff date
  reason                      text,
  location_during_leave       text,                                  -- VL only
  request_letter_url          text,
  proof_ticket_url            text,                                  -- VL only (required at app layer)

  -- Transfer-specific
  guard_address_changed       boolean,
  guard_new_address           text,
  guard_performance_rating    int CHECK (guard_performance_rating BETWEEN 1 AND 5),

  -- First field of the future Recruitment section
  unused_recruit_benefit      text,

  -- Supervisor's stance
  supervisor_recommendation   text CHECK (supervisor_recommendation IN ('yes','no','for_revision')),
  supervisor_reason           text,
  supervisor_remarks          text,

  -- Admin's stance
  admin_note                  text,
  admin_assigned_detachment_id uuid REFERENCES public.detachments(id) ON DELETE RESTRICT,

  -- Materialization linkage (set by cron when start_date arrives)
  materialized_movement_id    uuid REFERENCES public.guard_movement_reports(id) ON DELETE SET NULL,

  -- Status timestamps + actors
  filed_at                    timestamptz NOT NULL DEFAULT now(),
  approved_at                 timestamptz,
  approved_by                 uuid REFERENCES auth.users(id),
  flagged_at                  timestamptz,
  flagged_by                  uuid REFERENCES auth.users(id),
  cancelled_at                timestamptz,
  cancelled_by                uuid REFERENCES auth.users(id),
  cancelled_actor_role        text CHECK (cancelled_actor_role IN ('supervisor','admin')),

  created_at                  timestamptz NOT NULL DEFAULT now(),

  -- A row needs end_date for VL but can be null for Transfer
  CONSTRAINT chk_vl_dates  CHECK (request_type != 'vacation_leave' OR end_date IS NOT NULL),
  -- Consec-DO end is start_date + 1 (enforce at app layer to keep DB simple)
  -- Transfer: end_date stays null; effective_date is start_date

  -- 1-day requests: enforce sanity
  CONSTRAINT chk_dates_order CHECK (end_date IS NULL OR end_date >= start_date)
);

CREATE INDEX IF NOT EXISTS idx_guard_requests_status_start  ON public.guard_requests(status, start_date);
CREATE INDEX IF NOT EXISTS idx_guard_requests_subject_guard ON public.guard_requests(subject_guard_id);
CREATE INDEX IF NOT EXISTS idx_guard_requests_detachment    ON public.guard_requests(detachment_id);
CREATE INDEX IF NOT EXISTS idx_guard_requests_supervisor    ON public.guard_requests(filing_supervisor_id);

COMMENT ON TABLE  public.guard_requests IS 'Supervisor-initiated request workflow. Spec: docs/superpowers/specs/2026-05-18-guard-requests-design.md';
COMMENT ON COLUMN public.guard_requests.date_submitted IS 'Date guard handed the hardcopy letter to the supervisor (manual entry)';
COMMENT ON COLUMN public.guard_requests.materialized_movement_id IS 'Set by pg_cron when start_date arrives. Null until then.';

-- State-transition audit (one row per status change)
CREATE TABLE IF NOT EXISTS public.guard_request_audit (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id   uuid NOT NULL REFERENCES public.guard_requests(id) ON DELETE CASCADE,
  from_status  text,                                                 -- null on initial insert
  to_status    text NOT NULL,
  actor_id     uuid REFERENCES auth.users(id),                       -- null when actor is cron
  actor_role   text NOT NULL CHECK (actor_role IN ('supervisor','admin','cron')),
  reason       text,
  occurred_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_guard_request_audit_request ON public.guard_request_audit(request_id, occurred_at);

-- Co-guard vote rows (Swap/Consec only; seeded on submit)
CREATE TABLE IF NOT EXISTS public.guard_request_coguard_votes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id   uuid NOT NULL REFERENCES public.guard_requests(id) ON DELETE CASCADE,
  coguard_id   uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  vote         text NOT NULL DEFAULT 'no_response' CHECK (vote IN ('agree','disagree','no_response')),
  voted_at     timestamptz,
  notified_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (request_id, coguard_id)
);
CREATE INDEX IF NOT EXISTS idx_coguard_votes_request ON public.guard_request_coguard_votes(request_id);
CREATE INDEX IF NOT EXISTS idx_coguard_votes_coguard ON public.guard_request_coguard_votes(coguard_id);

-- RLS (read = any authenticated; writes via server actions only — service_role bypasses)
ALTER TABLE public.guard_requests              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.guard_request_audit         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.guard_request_coguard_votes ENABLE ROW LEVEL SECURITY;

CREATE POLICY "authenticated_read" ON public.guard_requests              FOR SELECT TO authenticated USING ((SELECT auth.role()) = 'authenticated');
CREATE POLICY "authenticated_read" ON public.guard_request_audit         FOR SELECT TO authenticated USING ((SELECT auth.role()) = 'authenticated');
CREATE POLICY "authenticated_read" ON public.guard_request_coguard_votes FOR SELECT TO authenticated USING ((SELECT auth.role()) = 'authenticated');
