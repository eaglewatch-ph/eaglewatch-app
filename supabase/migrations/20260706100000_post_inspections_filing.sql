-- Post Inspections PR3: supervisor filing.
-- inspection_submissions (one filed check) + inspection_answers (one row per
-- answered question, typed columns so PR4 can aggregate) + an atomic
-- parent+children insert RPC. filed_at is server-stamped (DEFAULT now() +
-- BEFORE INSERT trigger — never taken from the client, even via direct
-- PostgREST inserts). Round/date/distance are computed in the
-- server action; RLS INSERT pins submitted_by = auth.uid().

CREATE TABLE public.inspection_submissions (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id             uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  post_id                   uuid NOT NULL REFERENCES public.detachment_posts(id) ON DELETE RESTRICT,
  post_name_snapshot        text NOT NULL DEFAULT '',
  quadrant_id               uuid REFERENCES public.inspection_quadrants(id) ON DELETE SET NULL,
  shift                     text NOT NULL CHECK (shift IN ('DS','NS')),
  round_no                  integer CHECK (round_no BETWEEN 1 AND 24),
  inspection_date           date NOT NULL,
  template_version_id       uuid NOT NULL REFERENCES public.inspection_template_versions(id) ON DELETE RESTRICT,
  submitted_by              uuid NOT NULL REFERENCES auth.users(id),
  submitted_by_employee_id  uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  guard_id                  uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  guard_name_snapshot       text,
  dar_entry_id              uuid REFERENCES public.dar_entries(id) ON DELETE SET NULL,
  filed_at                  timestamptz NOT NULL DEFAULT now(),
  latitude                  double precision,
  longitude                 double precision,
  accuracy_m                double precision,
  distance_m                double precision,
  status                    text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','amended')),
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX inspection_submissions_det_date_idx
  ON public.inspection_submissions (detachment_id, inspection_date, shift);
CREATE INDEX inspection_submissions_post_date_idx
  ON public.inspection_submissions (post_id, inspection_date);
CREATE INDEX inspection_submissions_filer_idx
  ON public.inspection_submissions (submitted_by, inspection_date);
CREATE INDEX inspection_submissions_version_idx
  ON public.inspection_submissions (template_version_id);

CREATE TABLE public.inspection_answers (
  submission_id uuid NOT NULL REFERENCES public.inspection_submissions(id) ON DELETE CASCADE,
  question_id   uuid NOT NULL REFERENCES public.inspection_questions(id) ON DELETE CASCADE,
  -- Denormalized from inspection_questions so PR4 can aggregate the "same
  -- question" across template versions without joining through questions.
  question_key  uuid NOT NULL,
  value_text    text,
  value_number  numeric,
  value_time    time,
  value_choice  text,
  photo_url     text,
  -- Flag evaluated at submit (evaluateFlagRule server-side). PR5 turns these
  -- into findings; storing them now keeps PR3 submissions retro-processable.
  flagged       boolean NOT NULL DEFAULT false,
  flag_severity text CHECK (flag_severity IN ('warning','serious')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (submission_id, question_id)
);

CREATE INDEX inspection_answers_question_key_idx
  ON public.inspection_answers (question_key);

-- ── RLS ─────────────────────────────────────────────────────────────
-- SELECT: admins, or a supervisor of the detachment (same predicate as PR1/PR2).
ALTER TABLE public.inspection_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inspection_answers ENABLE ROW LEVEL SECURITY;

CREATE POLICY inspection_submissions_select ON public.inspection_submissions
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR EXISTS (
        SELECT 1 FROM public.detachment_supervisors ds
        JOIN public.employees e ON ds.employee_id = e.id
        WHERE ds.detachment_id = inspection_submissions.detachment_id
          AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      )
    )
  );

-- INSERT: same audience, and the row must be filed as yourself.
CREATE POLICY inspection_submissions_insert ON public.inspection_submissions
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT public.is_active_user()) AND submitted_by = (SELECT auth.uid()) AND (
      (SELECT public.is_admin())
      OR EXISTS (
        SELECT 1 FROM public.detachment_supervisors ds
        JOIN public.employees e ON ds.employee_id = e.id
        WHERE ds.detachment_id = inspection_submissions.detachment_id
          AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      )
    )
  );

-- UPDATE/DELETE: admin-only (the amend flow arrives with PR4's audit page).
CREATE POLICY inspection_submissions_admin_update ON public.inspection_submissions
  FOR UPDATE TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));
CREATE POLICY inspection_submissions_admin_delete ON public.inspection_submissions
  FOR DELETE TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));

-- Answers scope through the parent row (visible parent → visible answers;
-- the EXISTS subquery is itself RLS-filtered for the querying user).
CREATE POLICY inspection_answers_select ON public.inspection_answers
  FOR SELECT TO authenticated
  USING (
    EXISTS (SELECT 1 FROM public.inspection_submissions s WHERE s.id = inspection_answers.submission_id)
  );
-- INSERT: only onto YOUR OWN submission (or admin) — a bare visible-parent
-- check would let a same-detachment peer append answer rows to your filing.
CREATE POLICY inspection_answers_insert ON public.inspection_answers
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.inspection_submissions s
      WHERE s.id = inspection_answers.submission_id
        AND (s.submitted_by = (SELECT auth.uid()) OR (SELECT public.is_admin()))
    )
  );
CREATE POLICY inspection_answers_admin_update ON public.inspection_answers
  FOR UPDATE TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));
CREATE POLICY inspection_answers_admin_delete ON public.inspection_answers
  FOR DELETE TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));

-- ── Grants (hard rule: every new-table migration ships GRANTs) ──────
GRANT SELECT, INSERT, UPDATE, DELETE ON public.inspection_submissions TO authenticated;
GRANT ALL ON public.inspection_submissions TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.inspection_answers TO authenticated;
GRANT ALL ON public.inspection_answers TO service_role;

-- ── updated_at touch trigger (one-function-per-table convention) ────
CREATE OR REPLACE FUNCTION public.inspection_submissions_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp
AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END; $$;
REVOKE EXECUTE ON FUNCTION public.inspection_submissions_touch_updated_at() FROM public, anon, authenticated;
CREATE TRIGGER inspection_submissions_touch_trg BEFORE UPDATE ON public.inspection_submissions
  FOR EACH ROW EXECUTE FUNCTION public.inspection_submissions_touch_updated_at();

-- filed_at is an integrity field (round-timing compliance) — force it to the
-- server clock on every insert path, not just the RPC (a direct PostgREST
-- INSERT could otherwise supply an arbitrary filed_at).
CREATE OR REPLACE FUNCTION public.inspection_submissions_stamp_filed_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp
AS $$ BEGIN NEW.filed_at := now(); RETURN NEW; END; $$;
REVOKE EXECUTE ON FUNCTION public.inspection_submissions_stamp_filed_at() FROM public, anon, authenticated;
CREATE TRIGGER inspection_submissions_stamp_filed_at_trg
  BEFORE INSERT ON public.inspection_submissions
  FOR EACH ROW EXECUTE FUNCTION public.inspection_submissions_stamp_filed_at();

-- Atomic parent+children insert (pattern: PR2's replace_inspection_draft_questions).
-- SECURITY INVOKER: the caller's RLS INSERT policies gate both inserts.
-- filed_at is NOT accepted from the payload — DEFAULT now() stamps it.
CREATE OR REPLACE FUNCTION public.insert_inspection_submission(
  p_submission jsonb,
  p_answers jsonb
) RETURNS uuid
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  INSERT INTO public.inspection_submissions (
    detachment_id, post_id, post_name_snapshot, quadrant_id, shift, round_no,
    inspection_date, template_version_id, submitted_by, submitted_by_employee_id,
    guard_id, guard_name_snapshot, dar_entry_id,
    latitude, longitude, accuracy_m, distance_m
  ) VALUES (
    (p_submission->>'detachment_id')::uuid,
    (p_submission->>'post_id')::uuid,
    COALESCE(p_submission->>'post_name_snapshot', ''),
    NULLIF(p_submission->>'quadrant_id', '')::uuid,
    p_submission->>'shift',
    NULLIF(p_submission->>'round_no', '')::integer,
    (p_submission->>'inspection_date')::date,
    (p_submission->>'template_version_id')::uuid,
    (p_submission->>'submitted_by')::uuid,
    NULLIF(p_submission->>'submitted_by_employee_id', '')::uuid,
    NULLIF(p_submission->>'guard_id', '')::uuid,
    NULLIF(p_submission->>'guard_name_snapshot', ''),
    NULLIF(p_submission->>'dar_entry_id', '')::uuid,
    NULLIF(p_submission->>'latitude', '')::double precision,
    NULLIF(p_submission->>'longitude', '')::double precision,
    NULLIF(p_submission->>'accuracy_m', '')::double precision,
    NULLIF(p_submission->>'distance_m', '')::double precision
  ) RETURNING id INTO v_id;

  INSERT INTO public.inspection_answers (
    submission_id, question_id, question_key,
    value_text, value_number, value_time, value_choice, photo_url,
    flagged, flag_severity
  )
  SELECT
    v_id,
    (a->>'question_id')::uuid,
    (a->>'question_key')::uuid,
    a->>'value_text',
    NULLIF(a->>'value_number', '')::numeric,
    NULLIF(a->>'value_time', '')::time,
    a->>'value_choice',
    a->>'photo_url',
    COALESCE((a->>'flagged')::boolean, false),
    NULLIF(a->>'flag_severity', '')
  FROM jsonb_array_elements(p_answers) AS a;

  RETURN v_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.insert_inspection_submission(jsonb, jsonb) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.insert_inspection_submission(jsonb, jsonb) TO authenticated, service_role;
