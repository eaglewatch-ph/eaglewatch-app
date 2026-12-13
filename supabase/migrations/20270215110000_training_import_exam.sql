-- supabase/migrations/20270215110000_training_import_exam.sql
--
-- training_import_exam: the exam import as ONE transaction.
--   * upserts the exam settings (training_exams on module_id), then locks that exam row FOR UPDATE, so two imports
--     of the same exam run one after the other (the second one retires the first one's new bank, never leaves two
--     banks active);
--   * retires every active question of the exam (active = false; never deleted: attempts keep drawn_question_ids
--     and grading / answer review look questions up by id);
--   * inserts the new questions from p_questions (a JSON array of { stem, options, correct_key, explanation?, hint? }).
-- Any error rolls the whole call back: the settings and the old bank stay exactly as they were.
--
-- SECURITY INVOKER, search_path pinned to '' (every name is schema-qualified). Only the service role calls it
-- (importExam, after its own admin-section gate); no session role may execute it.
CREATE OR REPLACE FUNCTION public.training_import_exam(
  p_module_id uuid, p_pass_pct integer, p_draw_count integer, p_attempts_before_alert integer,
  p_time_limit_seconds integer, p_show_answers_policy text, p_questions jsonb
) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  v_exam_id uuid;
  v_count integer;
BEGIN
  IF p_questions IS NULL OR jsonb_typeof(p_questions) <> 'array' OR jsonb_array_length(p_questions) = 0 THEN
    RAISE EXCEPTION 'training_import_exam: p_questions must be a non-empty array';
  END IF;

  INSERT INTO public.training_exams (module_id, pass_pct, draw_count, attempts_before_alert, time_limit_seconds, show_answers_policy)
  VALUES (p_module_id, p_pass_pct, p_draw_count, p_attempts_before_alert, p_time_limit_seconds, p_show_answers_policy)
  ON CONFLICT (module_id) DO UPDATE SET
    pass_pct = EXCLUDED.pass_pct, draw_count = EXCLUDED.draw_count,
    attempts_before_alert = EXCLUDED.attempts_before_alert, time_limit_seconds = EXCLUDED.time_limit_seconds,
    show_answers_policy = EXCLUDED.show_answers_policy
  RETURNING id INTO v_exam_id;

  -- serialise imports per exam
  PERFORM 1 FROM public.training_exams WHERE id = v_exam_id FOR UPDATE;

  UPDATE public.training_exam_questions SET active = false, updated_at = now()
   WHERE exam_id = v_exam_id AND active;

  INSERT INTO public.training_exam_questions (exam_id, position, stem, options, correct_key, explanation, hint, language, active)
  SELECT v_exam_id, (q.ord - 1)::integer, q.elem ->> 'stem', q.elem -> 'options', q.elem ->> 'correct_key',
         q.elem ->> 'explanation', q.elem ->> 'hint', 'en', true
    FROM jsonb_array_elements(p_questions) WITH ORDINALITY AS q(elem, ord);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$$;

REVOKE ALL ON FUNCTION public.training_import_exam(uuid, integer, integer, integer, integer, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.training_import_exam(uuid, integer, integer, integer, integer, text, jsonb) TO service_role;
