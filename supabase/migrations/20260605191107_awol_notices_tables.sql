-- AWOL Notices — core tables (PR1 foundation). No letters/PDF yet.

-- One row per AWOL episode for a guard.
CREATE TABLE public.awol_cases (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id            uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  -- reason drives the (future) letter clause; vacation/other map to 'plain' + free clause.
  reason                 text NOT NULL DEFAULT 'plain'
                           CHECK (reason IN ('sick_leave','emergency_leave','plain')),
  reason_clause          text,
  last_duty_date         date,
  last_day_off           date,
  shift                  text,                      -- 'DS' | 'NS' | null
  detachment_id          uuid REFERENCES public.detachments(id),
  ao_control_no          text,
  period_code            text,                      -- covering period at open time (display)
  dmc_document_id        uuid REFERENCES public.dmc_documents(id),
  current_notice_sequence smallint NOT NULL DEFAULT 0,  -- 0 until 1st notice; 1-4
  -- hold/eligibility state computed by the sweep (so the UI groups cheaply):
  hold_state             text NOT NULL DEFAULT 'eligible'
                           CHECK (hold_state IN ('eligible','dmc_hold','no_attendance','needs_attention')),
  detection_reason       text,                      -- 'overdue_leave' | 'no_show' (why surfaced)
  confirmed_by           uuid REFERENCES public.profiles(id),
  confirmed_at           timestamptz,
  closed_at              timestamptz,
  closing_movement_id    uuid REFERENCES public.guard_movement_reports(id),
  outcome                text CHECK (outcome IN ('returned','permanent','cleared')),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);

-- One open case per guard (the off-ramp/closure invariant).
CREATE UNIQUE INDEX awol_cases_one_open_per_guard
  ON public.awol_cases (employee_id) WHERE closed_at IS NULL;
CREATE INDEX awol_cases_employee_idx ON public.awol_cases (employee_id);
CREATE INDEX awol_cases_open_idx ON public.awol_cases (hold_state) WHERE closed_at IS NULL;

-- One row per letter (1st-4th) under a case.
CREATE TABLE public.awol_notices (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id              uuid NOT NULL REFERENCES public.awol_cases(id) ON DELETE CASCADE,
  sequence             smallint NOT NULL CHECK (sequence BETWEEN 1 AND 4),
  awol_batch_id        uuid,                        -- FK added in A-batches task
  date_sent            date,
  pdf_path             text,
  approved_by          uuid REFERENCES public.profiles(id),
  approved_at          timestamptz,
  -- registry receipt (audited) — encoded after the post office returns the transmittal
  registry_receipt_no  text,
  registry_entered_by  uuid REFERENCES public.profiles(id),
  registry_entered_at  timestamptz,
  registry_edited_by   uuid REFERENCES public.profiles(id),
  registry_edited_at   timestamptz,
  registry_prev_value  text,
  -- delivery outcome
  delivery_status      text NOT NULL DEFAULT 'mailed'
                         CHECK (delivery_status IN ('mailed','delivered','returned')),
  returned_at          date,
  returned_reason      text,
  address_snapshot     text,                        -- which address the letter used
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (case_id, sequence)
);
CREATE INDEX awol_notices_case_idx ON public.awol_notices (case_id);
CREATE INDEX awol_notices_batch_idx ON public.awol_notices (awol_batch_id);

-- RLS: admins + supervisors + accounting read; writes admin-only at the app layer
-- (server actions use the service-role client for writes; reads via cookie client).
ALTER TABLE public.awol_cases   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.awol_notices ENABLE ROW LEVEL SECURITY;

CREATE POLICY awol_cases_read ON public.awol_cases FOR SELECT TO authenticated
  USING (public.is_active_user() AND (
    (SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) && ARRAY['admin','supervisor','accounting']::text[]
  ));
CREATE POLICY awol_notices_read ON public.awol_notices FOR SELECT TO authenticated
  USING (public.is_active_user() AND (
    (SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) && ARRAY['admin','supervisor','accounting']::text[]
  ));

GRANT SELECT ON public.awol_cases   TO authenticated;
GRANT SELECT ON public.awol_notices TO authenticated;
GRANT ALL    ON public.awol_cases   TO service_role;
GRANT ALL    ON public.awol_notices TO service_role;

-- touch_updated_at triggers (pinned search_path)
CREATE OR REPLACE FUNCTION public.awol_cases_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp
AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END; $$;
REVOKE EXECUTE ON FUNCTION public.awol_cases_touch_updated_at() FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS awol_cases_touch_trg ON public.awol_cases;
CREATE TRIGGER awol_cases_touch_trg BEFORE UPDATE ON public.awol_cases
  FOR EACH ROW EXECUTE FUNCTION public.awol_cases_touch_updated_at();

CREATE OR REPLACE FUNCTION public.awol_notices_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp
AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END; $$;
REVOKE EXECUTE ON FUNCTION public.awol_notices_touch_updated_at() FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS awol_notices_touch_trg ON public.awol_notices;
CREATE TRIGGER awol_notices_touch_trg BEFORE UPDATE ON public.awol_notices
  FOR EACH ROW EXECUTE FUNCTION public.awol_notices_touch_updated_at();
