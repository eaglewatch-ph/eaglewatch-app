-- Post Inspections PR2 — form builder schema.
-- One template per detachment; versions are draft (published_at IS NULL,
-- max one per template) or published (immutable); questions are typed
-- blocks with jsonb flag rules. Submissions (PR3) pin a version id.

-- ── inspection_templates ────────────────────────────────────────────
CREATE TABLE public.inspection_templates (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detachment_id      uuid NOT NULL UNIQUE REFERENCES public.detachments(id) ON DELETE CASCADE,
  name               text NOT NULL DEFAULT 'Post Inspection Form' CHECK (length(trim(name)) > 0),
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  current_version_id uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- ── inspection_template_versions ────────────────────────────────────
CREATE TABLE public.inspection_template_versions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id  uuid NOT NULL REFERENCES public.inspection_templates(id) ON DELETE CASCADE,
  version_no   integer NOT NULL CHECK (version_no >= 1),
  published_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (template_id, version_no)
);
-- At most one draft per template.
CREATE UNIQUE INDEX inspection_template_versions_one_draft_idx
  ON public.inspection_template_versions (template_id) WHERE published_at IS NULL;
CREATE INDEX inspection_template_versions_template_idx
  ON public.inspection_template_versions (template_id, version_no DESC);

-- current_version_id FK (deferred until versions table exists).
ALTER TABLE public.inspection_templates
  ADD CONSTRAINT inspection_templates_current_version_fk
  FOREIGN KEY (current_version_id) REFERENCES public.inspection_template_versions(id)
  ON DELETE SET NULL;

-- ── inspection_questions ────────────────────────────────────────────
-- question_key survives version clones (same template); cross-template
-- copies regenerate it. No updated_at: drafts are replaced wholesale.
CREATE TABLE public.inspection_questions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id    uuid NOT NULL REFERENCES public.inspection_template_versions(id) ON DELETE CASCADE,
  question_key  uuid NOT NULL DEFAULT gen_random_uuid(),
  section_label text NOT NULL DEFAULT '',
  label         text NOT NULL CHECK (length(trim(label)) > 0),
  type          text NOT NULL CHECK (type IN
    ('choice','checklist_cina','yes_no','time','number','short_text','long_text','photo')),
  options       jsonb NOT NULL DEFAULT '[]'::jsonb,
  required      boolean NOT NULL DEFAULT true,
  flag_rule     jsonb,
  sort_order    integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (version_id, question_key)
);
CREATE INDEX inspection_questions_version_idx
  ON public.inspection_questions (version_id, sort_order);

-- ── RLS ─────────────────────────────────────────────────────────────
-- Read: admins, or supervisors of the owning detachment (they render the
-- published form when filing, PR3). Write: admins only.
ALTER TABLE public.inspection_templates         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inspection_template_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inspection_questions         ENABLE ROW LEVEL SECURITY;

CREATE POLICY inspection_templates_select ON public.inspection_templates
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR EXISTS (
        SELECT 1 FROM public.detachment_supervisors ds
        JOIN public.employees e ON ds.employee_id = e.id
        WHERE ds.detachment_id = inspection_templates.detachment_id
          AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      )
    )
  );
CREATE POLICY inspection_templates_write ON public.inspection_templates
  FOR ALL TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));

-- versions scope through their template.
CREATE POLICY inspection_template_versions_select ON public.inspection_template_versions
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR EXISTS (
        SELECT 1 FROM public.inspection_templates t
        JOIN public.detachment_supervisors ds ON ds.detachment_id = t.detachment_id
        JOIN public.employees e ON ds.employee_id = e.id
        WHERE t.id = inspection_template_versions.template_id
          AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      )
    )
  );
CREATE POLICY inspection_template_versions_write ON public.inspection_template_versions
  FOR ALL TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));

-- questions scope through version → template.
CREATE POLICY inspection_questions_select ON public.inspection_questions
  FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user()) AND (
      (SELECT public.is_admin())
      OR EXISTS (
        SELECT 1 FROM public.inspection_template_versions v
        JOIN public.inspection_templates t ON t.id = v.template_id
        JOIN public.detachment_supervisors ds ON ds.detachment_id = t.detachment_id
        JOIN public.employees e ON ds.employee_id = e.id
        WHERE v.id = inspection_questions.version_id
          AND (e.user_id = (SELECT auth.uid()) OR (SELECT auth.uid()) = ANY (e.linked_user_ids))
      )
    )
  );
CREATE POLICY inspection_questions_write ON public.inspection_questions
  FOR ALL TO authenticated
  USING ((SELECT public.is_active_user()) AND (SELECT public.is_admin()))
  WITH CHECK ((SELECT public.is_active_user()) AND (SELECT public.is_admin()));

-- ── Grants ──────────────────────────────────────────────────────────
GRANT SELECT, INSERT, UPDATE, DELETE ON public.inspection_templates         TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.inspection_template_versions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.inspection_questions         TO authenticated;
GRANT ALL ON public.inspection_templates         TO service_role;
GRANT ALL ON public.inspection_template_versions TO service_role;
GRANT ALL ON public.inspection_questions         TO service_role;

-- ── updated_at touch triggers (one-function-per-table convention) ───
CREATE OR REPLACE FUNCTION public.inspection_templates_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp
AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END; $$;
REVOKE EXECUTE ON FUNCTION public.inspection_templates_touch_updated_at() FROM public, anon, authenticated;
CREATE TRIGGER inspection_templates_touch_trg BEFORE UPDATE ON public.inspection_templates
  FOR EACH ROW EXECUTE FUNCTION public.inspection_templates_touch_updated_at();

CREATE OR REPLACE FUNCTION public.inspection_template_versions_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, extensions, pg_temp
AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END; $$;
REVOKE EXECUTE ON FUNCTION public.inspection_template_versions_touch_updated_at() FROM public, anon, authenticated;
CREATE TRIGGER inspection_template_versions_touch_trg BEFORE UPDATE ON public.inspection_template_versions
  FOR EACH ROW EXECUTE FUNCTION public.inspection_template_versions_touch_updated_at();

-- ── RPCs (SECURITY INVOKER — table RLS admin-write policies gate) ───

-- Create the next draft version, optionally cloning questions from a
-- source version (same template = keep question_key; cross-template copy
-- passes p_regenerate_keys = true).
CREATE OR REPLACE FUNCTION public.create_inspection_template_draft(
  p_template_id uuid,
  p_source_version_id uuid DEFAULT NULL,
  p_regenerate_keys boolean DEFAULT false
) RETURNS uuid
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_next integer;
  v_id uuid;
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.inspection_template_versions
    WHERE template_id = p_template_id AND published_at IS NULL
  ) THEN
    RAISE EXCEPTION 'This form already has a draft in progress.';
  END IF;
  SELECT COALESCE(MAX(version_no), 0) + 1 INTO v_next
    FROM public.inspection_template_versions WHERE template_id = p_template_id;
  INSERT INTO public.inspection_template_versions (template_id, version_no)
    VALUES (p_template_id, v_next) RETURNING id INTO v_id;
  IF p_source_version_id IS NOT NULL THEN
    INSERT INTO public.inspection_questions
      (version_id, question_key, section_label, label, type, options, required, flag_rule, sort_order)
    SELECT v_id,
           CASE WHEN p_regenerate_keys THEN gen_random_uuid() ELSE question_key END,
           section_label, label, type, options, required, flag_rule, sort_order
      FROM public.inspection_questions
     WHERE version_id = p_source_version_id
     ORDER BY sort_order;
  END IF;
  RETURN v_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.create_inspection_template_draft(uuid, uuid, boolean) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.create_inspection_template_draft(uuid, uuid, boolean) TO authenticated, service_role;

-- Replace a draft's full question set atomically. Refuses published
-- versions; optional optimistic lock on the version's updated_at.
-- Returns the version's new updated_at (callers chain it into publish).
CREATE OR REPLACE FUNCTION public.replace_inspection_draft_questions(
  p_version_id uuid,
  p_questions jsonb,
  p_expected_updated_at timestamptz DEFAULT NULL
) RETURNS timestamptz
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_row public.inspection_template_versions;
  v_now timestamptz := now();
BEGIN
  SELECT * INTO v_row FROM public.inspection_template_versions
    WHERE id = p_version_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Form version not found.';
  END IF;
  IF v_row.published_at IS NOT NULL THEN
    RAISE EXCEPTION 'Published versions cannot be edited — create a new draft.';
  END IF;
  IF p_expected_updated_at IS NOT NULL AND v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'Another admin edited this draft. Refresh and try again.';
  END IF;
  DELETE FROM public.inspection_questions WHERE version_id = p_version_id;
  INSERT INTO public.inspection_questions
    (version_id, question_key, section_label, label, type, options, required, flag_rule, sort_order)
  SELECT p_version_id,
         COALESCE(NULLIF(q->>'question_key','')::uuid, gen_random_uuid()),
         COALESCE(q->>'section_label',''),
         q->>'label',
         q->>'type',
         COALESCE(q->'options','[]'::jsonb),
         COALESCE((q->>'required')::boolean, true),
         CASE WHEN q->'flag_rule' = 'null'::jsonb THEN NULL ELSE q->'flag_rule' END,
         COALESCE((q->>'sort_order')::integer, 0)
    FROM jsonb_array_elements(p_questions) AS q;
  UPDATE public.inspection_template_versions SET updated_at = v_now WHERE id = p_version_id;
  RETURN v_now;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.replace_inspection_draft_questions(uuid, jsonb, timestamptz) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.replace_inspection_draft_questions(uuid, jsonb, timestamptz) TO authenticated, service_role;

-- Publish a draft: stamp published_at and point the template at it.
CREATE OR REPLACE FUNCTION public.publish_inspection_template_version(
  p_version_id uuid,
  p_expected_updated_at timestamptz DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_row public.inspection_template_versions;
BEGIN
  SELECT * INTO v_row FROM public.inspection_template_versions
    WHERE id = p_version_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Form version not found.';
  END IF;
  IF v_row.published_at IS NOT NULL THEN
    RAISE EXCEPTION 'This version is already published.';
  END IF;
  IF p_expected_updated_at IS NOT NULL AND v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'Another admin edited this draft. Refresh and try again.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.inspection_questions WHERE version_id = p_version_id) THEN
    RAISE EXCEPTION 'Add at least one question before publishing.';
  END IF;
  UPDATE public.inspection_template_versions
     SET published_at = now(), updated_at = now()
   WHERE id = p_version_id;
  UPDATE public.inspection_templates
     SET current_version_id = p_version_id, updated_at = now()
   WHERE id = v_row.template_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.publish_inspection_template_version(uuid, timestamptz) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.publish_inspection_template_version(uuid, timestamptz) TO authenticated, service_role;
