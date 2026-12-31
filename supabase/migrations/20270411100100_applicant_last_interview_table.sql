-- Applicants line: a second interview keeps away from the table that did the interview (issue 721).
--
-- Before, the skip in applicant_call_next compared table_no, the table LAST CALLED TO. A no-show at the second table overwrote it and
-- cleared the second interview, so the person went back to their first interviewer. The interviewed table now has its own column.

ALTER TABLE public.applicant_visits ADD COLUMN interviewed_table_no smallint CHECK (interviewed_table_no BETWEEN 1 AND 20);
COMMENT ON COLUMN public.applicant_visits.interviewed_table_no IS
  'The table that last interviewed this visit; a second interview is not called there. table_no is only the table last called to, where the person may not have shown up.';

-- rows from before this column: table_no is the best record where the visit was interviewed or ended. A second interview counts only
-- while still waiting: a called or not_here one has been called again since, so its table_no did not interview them.
UPDATE public.applicant_visits
   SET interviewed_table_no = table_no
 WHERE started_at IS NOT NULL OR finished_at IS NOT NULL OR line_state IN ('with_interviewer', 'done') OR (second_interview AND line_state = 'waiting');

CREATE OR REPLACE FUNCTION public.applicant_call_next(p_table int)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_now       timestamptz;
  v_day       date;
  v_busy      int;
  v_visit     uuid;
  v_number    int;
  v_applicant uuid;
  v_rev       int;
BEGIN
  PERFORM public._applicant_require_edit();
  v_now := public._applicant_begin();
  v_day := public._applicant_day(v_now);
  IF p_table IS NULL THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  IF v_now >= public._applicant_cutoff(v_day) THEN
    RETURN jsonb_build_object('result', 'closed');
  END IF;
  IF p_table < 1 OR p_table > (SELECT s.table_count FROM public.applicant_line_settings s WHERE s.id) THEN
    RETURN jsonb_build_object('result', 'bad_table');
  END IF;
  SELECT v.number INTO v_busy FROM public.applicant_visits v
   WHERE v.visit_date = v_day AND v.table_no = p_table AND v.line_state IN ('called', 'with_interviewer');
  IF FOUND THEN
    RETURN jsonb_build_object('result', 'table_busy', 'number', v_busy);
  END IF;
  -- a second interview goes to another interviewer: skip the person at the table that last interviewed them
  SELECT v.id, v.number, v.applicant_id INTO v_visit, v_number, v_applicant FROM public.applicant_visits v
   WHERE v.visit_date = v_day AND v.line_state = 'waiting' AND NOT (v.second_interview AND v.interviewed_table_no IS NOT DISTINCT FROM p_table)
   ORDER BY v.number
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'no_one_waiting', 'skipped_second_interview',
      (SELECT count(*) FROM public.applicant_visits v
        WHERE v.visit_date = v_day AND v.line_state = 'waiting' AND v.second_interview AND v.interviewed_table_no IS NOT DISTINCT FROM p_table));
  END IF;
  UPDATE public.applicants a SET rev = a.rev + 1, updated_at = v_now WHERE a.id = v_applicant RETURNING a.rev INTO v_rev;
  UPDATE public.applicant_visits v
     SET line_state = 'called', table_no = p_table, called_at = v_now, called_by = (SELECT auth.uid()), started_at = NULL, finished_at = NULL, updated_at = v_now
   WHERE v.id = v_visit;
  RETURN jsonb_build_object('result', 'ok', 'visit_id', v_visit, 'number', v_number, 'rev', v_rev);
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_call_next(int) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_call_next(int) TO authenticated;

CREATE OR REPLACE FUNCTION public.applicant_line_move(p_visit uuid, p_rev int, p_to text, p_second_interview boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $fn$
DECLARE
  v_now       timestamptz;
  v_day       date;
  v_applicant uuid;
  v_rev       int;
  v_stage     text;
  v_visit     public.applicant_visits;
  v_second    boolean := COALESCE(p_second_interview, false);
  v_allowed   boolean;
BEGIN
  PERFORM public._applicant_require_edit();
  v_now := public._applicant_begin();
  v_day := public._applicant_day(v_now);
  SELECT v.applicant_id INTO v_applicant FROM public.applicant_visits v WHERE v.id = p_visit;
  IF v_applicant IS NULL OR p_rev IS NULL
     OR COALESCE(p_to, '') NOT IN ('waiting', 'called', 'with_interviewer', 'done', 'not_here', 'left')
     OR (v_second AND p_to <> 'waiting') THEN
    RETURN jsonb_build_object('result', 'invalid');
  END IF;
  SELECT a.rev, a.stage INTO v_rev, v_stage FROM public.applicants a WHERE a.id = v_applicant FOR UPDATE;
  SELECT * INTO v_visit FROM public.applicant_visits v WHERE v.id = p_visit FOR UPDATE;
  IF v_now >= public._applicant_cutoff(v_day) THEN
    RETURN jsonb_build_object('result', 'closed');
  END IF;
  IF v_visit.visit_date <> v_day THEN
    RETURN jsonb_build_object('result', 'not_today');
  END IF;
  IF v_rev <> p_rev THEN
    RETURN jsonb_build_object('result', 'changed');
  END IF;
  v_allowed := CASE v_visit.line_state
    WHEN 'called' THEN p_to IN ('with_interviewer', 'not_here', 'waiting', 'done')
    WHEN 'with_interviewer' THEN p_to IN ('done', 'waiting')
    WHEN 'not_here' THEN p_to = 'waiting'
    WHEN 'done' THEN p_to = 'waiting' AND v_stage IN ('new', 'requirement_completion', 'returned', 'passed')
    ELSE false
  END;
  IF NOT v_allowed THEN
    RETURN jsonb_build_object('result', 'not_allowed');
  END IF;
  UPDATE public.applicants a SET rev = a.rev + 1, updated_at = v_now WHERE a.id = v_applicant RETURNING a.rev INTO v_rev;
  -- table_no is the table last called to; interviewed_table_no is what a second interview must not go back to.
  -- A no-show or an undone call keeps the second interview; a first request made from 'called', without 'with interviewer', was
  -- interviewed at table_no. From 'done' the column is already right.
  UPDATE public.applicant_visits v
     SET line_state = p_to,
         second_interview = CASE WHEN p_to <> 'waiting' THEN v.second_interview
                                 WHEN v.line_state IN ('called', 'not_here') THEN v.second_interview OR v_second
                                 ELSE v_second END,
         interviewed_table_no = CASE
           WHEN p_to IN ('with_interviewer', 'done') OR (v_second AND NOT v.second_interview AND v.line_state = 'called') THEN v.table_no
           ELSE v.interviewed_table_no END,
         started_at = CASE p_to WHEN 'with_interviewer' THEN v_now WHEN 'waiting' THEN NULL ELSE v.started_at END,
         finished_at = CASE p_to WHEN 'done' THEN v_now WHEN 'waiting' THEN NULL ELSE v.finished_at END,
         updated_at = v_now
   WHERE v.id = p_visit;
  RETURN jsonb_build_object('result', 'ok', 'rev', v_rev);
END
$fn$;
REVOKE ALL ON FUNCTION public.applicant_line_move(uuid, int, text, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.applicant_line_move(uuid, int, text, boolean) TO authenticated;

-- a status that ends a called visit was given by the table that called: record it. Only that UPDATE's SET list is edited, in the
-- installed body (pg_get_functiondef carries SECURITY DEFINER and search_path; CREATE OR REPLACE keeps the grants).
DO $edit_set_stage$
DECLARE
  v_def text := pg_get_functiondef('public.applicant_set_stage(uuid, int, text, text, text[], uuid)'::regprocedure);
  v_old constant text := $a$SET line_state = 'done', finished_at = v_now, updated_at = v_now$a$;
BEGIN
  IF (length(v_def) - length(replace(v_def, v_old, ''))) IS DISTINCT FROM length(v_old) THEN
    RAISE EXCEPTION 'applicant last interview table: the visit update of applicant_set_stage is absent or appears more than once, nothing was touched';
  END IF;
  EXECUTE replace(v_def, v_old,
    $r$SET line_state = 'done', finished_at = v_now, updated_at = v_now,
           interviewed_table_no = CASE WHEN v.line_state = 'called' THEN v.table_no ELSE v.interviewed_table_no END$r$);
END
$edit_set_stage$;
