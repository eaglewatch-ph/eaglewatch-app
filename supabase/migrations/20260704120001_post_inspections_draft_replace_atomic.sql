-- Post Inspections PR2 review fix: make "replace an existing draft with a
-- copy" atomic. The action's delete-then-clone was two autocommitted calls;
-- a clone failure after the delete lost the old draft. New optional
-- p_replace_draft_id deletes the outgoing draft inside the same
-- transaction as the new draft's insert. Signature changes (3 → 4 params),
-- so drop the old overload to avoid PostgREST ambiguity.
DROP FUNCTION IF EXISTS public.create_inspection_template_draft(uuid, uuid, boolean);

CREATE FUNCTION public.create_inspection_template_draft(
  p_template_id uuid,
  p_source_version_id uuid DEFAULT NULL,
  p_regenerate_keys boolean DEFAULT false,
  p_replace_draft_id uuid DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_next integer;
  v_id uuid;
BEGIN
  IF p_replace_draft_id IS NOT NULL THEN
    DELETE FROM public.inspection_template_versions
     WHERE id = p_replace_draft_id
       AND template_id = p_template_id
       AND published_at IS NULL;
  END IF;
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
REVOKE EXECUTE ON FUNCTION public.create_inspection_template_draft(uuid, uuid, boolean, uuid) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.create_inspection_template_draft(uuid, uuid, boolean, uuid) TO authenticated, service_role;
