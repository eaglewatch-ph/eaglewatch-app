-- supabase/migrations/20270328100000_reopen_training_module_group.sql
--
-- reopen_training_module: reopen a published module for one guard or a group, as ONE transaction.
--   * The app did this one guard at a time, several calls each: a large group outran the page's time limit, and a cut
--     between retiring a cycle and creating the next one left a guard with no live cycle that a retry never picked up.
--   * Targets are live, completed cycles of the module, optionally one employee and/or one detachment.
--   * Returns the number of guards reopened; NULL when the module is missing or not published.
--   * p_bump_version raises the module version (voids signed acknowledgements) even when nobody is targeted.
--
-- SECURITY INVOKER, search_path pinned to ''. statement_timeout stays below the page's 60 s limit. Only the service role
-- calls it (retakeModule and forceRetakeModule, after their own checks); no session role may execute it.
CREATE OR REPLACE FUNCTION public.reopen_training_module(
  p_module_id uuid, p_source text, p_employee_id uuid DEFAULT NULL, p_detachment_id uuid DEFAULT NULL,
  p_bump_version boolean DEFAULT false
) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' SET statement_timeout = '45s'
AS $$
DECLARE
  v_curriculum_id uuid;
  v_scope text;
  v_reset_lessons boolean;
  v_ids uuid[];
  v_count integer;
BEGIN
  -- one reopen of a module at a time; NO KEY UPDATE so that rows referencing the module can still be inserted
  SELECT m.curriculum_id, m.refresher_scope INTO v_curriculum_id, v_scope
    FROM public.training_modules m
   WHERE m.id = p_module_id AND m.status = 'published'
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF p_bump_version THEN
    UPDATE public.training_modules SET version = coalesce(version, 1) + 1 WHERE id = p_module_id;
  END IF;

  -- lock the targets in one fixed order
  SELECT array_agg(t.id) INTO v_ids
    FROM (
      SELECT c.id
        FROM public.training_module_completions c
       WHERE c.module_id = p_module_id AND c.superseded_at IS NULL AND c.completed_at IS NOT NULL
         AND (p_employee_id IS NULL OR c.employee_id = p_employee_id)
         AND (p_detachment_id IS NULL OR EXISTS (
               SELECT 1 FROM public.employees e WHERE e.id = c.employee_id AND e.detachment_id = p_detachment_id))
       ORDER BY c.id
         FOR NO KEY UPDATE
    ) t;
  IF v_ids IS NULL THEN
    RETURN 0;
  END IF;

  -- retire first: only one live cycle per guard and module is allowed
  UPDATE public.training_module_completions SET superseded_at = now() WHERE id = ANY (v_ids);

  INSERT INTO public.training_module_completions
    (employee_id, module_id, curriculum_id, cycle, source, refresher_scope, started_at, completed_at, content_version)
  SELECT c.employee_id, p_module_id, v_curriculum_id,
         (SELECT max(h.cycle) FROM public.training_module_completions h
           WHERE h.employee_id = c.employee_id AND h.module_id = p_module_id) + 1,
         p_source, v_scope, now(), NULL, NULL
    FROM public.training_module_completions c
   WHERE c.id = ANY (v_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;

  -- an exam-only refresher keeps lesson progress, but only when there is an exam to redo (else it would re-complete at once)
  v_reset_lessons := v_scope <> 'exam_only'
    OR NOT EXISTS (SELECT 1 FROM public.training_exams x WHERE x.module_id = p_module_id);
  IF v_reset_lessons THEN
    -- acknowledgements stay: a new signature is only asked for when the module version changes
    DELETE FROM public.training_lesson_progress p
     USING public.training_module_completions c, public.training_lessons l
     WHERE c.id = ANY (v_ids) AND p.employee_id = c.employee_id
       AND p.lesson_id = l.id AND l.module_id = p_module_id AND l.type <> 'acknowledgement';
  END IF;

  UPDATE public.training_enrollments en SET status = 'in_progress', completed_at = NULL
    FROM public.training_module_completions c
   WHERE c.id = ANY (v_ids) AND en.employee_id = c.employee_id
     AND en.curriculum_id = v_curriculum_id AND en.status = 'complete';

  RETURN v_count;
END
$$;

REVOKE ALL ON FUNCTION public.reopen_training_module(uuid, text, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reopen_training_module(uuid, text, uuid, uuid, boolean) TO service_role;
