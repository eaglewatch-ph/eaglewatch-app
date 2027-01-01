-- Applicants line: a second interview asked again straight from "called" records the table that just saw the person (issue 769).
--
-- Before, only the FIRST second-interview request made from 'called' did. A repeat one kept the older table, so applicant_call_next
-- handed the person straight back to the table that had just asked for somebody else. An undone call sends p_second_interview = false,
-- so it still leaves interviewed_table_no alone.
-- Only that condition is edited, in the installed body (pg_get_functiondef carries SECURITY DEFINER and search_path; CREATE OR REPLACE
-- keeps the grants).
DO $edit_line_move$
DECLARE
  v_def text := pg_get_functiondef('public.applicant_line_move(uuid, int, text, boolean)'::regprocedure);
  v_old constant text := $a$(v_second AND NOT v.second_interview AND v.line_state = 'called')$a$;
  v_new constant text := $r$(v_second AND v.line_state = 'called')$r$;
  v_note_old constant text := $a$a first request made from 'called'$a$;
  v_note_new constant text := $r$a request made from 'called'$r$;
BEGIN
  IF (length(v_def) - length(replace(v_def, v_old, ''))) IS DISTINCT FROM length(v_old)
     OR (length(v_def) - length(replace(v_def, v_note_old, ''))) IS DISTINCT FROM length(v_note_old) THEN
    RAISE EXCEPTION 'applicant repeat second interview: the table rule of applicant_line_move is absent or appears more than once, nothing was touched';
  END IF;
  EXECUTE replace(replace(v_def, v_old, v_new), v_note_old, v_note_new);
END
$edit_line_move$;
