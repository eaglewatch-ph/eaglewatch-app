-- v_training_required_complete: make the "last activity" lookup correlated.
--
-- Problem (Sentry EWIAPP-1N — 57014 statement timeout on
-- GET /dashboard/supervisors-portal/training):
--
-- The `last_act` CTE aggregated EVERY row of training_lesson_progress +
-- training_acknowledgements + training_exam_attempts (10,197 rows today),
-- grouped by employee, before joining. Postgres materialised it in full on
-- every call no matter how few enrollments the caller actually selected — so
-- a supervisor scoped to ONE detachment paid the same cost as a full-estate
-- admin read. EXPLAIN showed three sequential scans costing ~512ms of a
-- ~738ms total, and ~1GB of buffer traffic (shared hit=123,780). Warm it
-- survived; cold, or under concurrent load, it blew the statement timeout.
--
-- Fix: LEFT JOIN LATERAL correlated on en.employee_id. Each of the three
-- tables already carries an employee_id-prefixed index
-- (training_lesson_progress_employee_id_lesson_id_key,
--  training_acknowledgements_employee_id_lesson_id_content_ver_key,
--  training_exam_attempts_employee_exam_idx), so the aggregate becomes a
-- handful of index lookups per enrollment and — the point — the work now
-- scales with the filtered row count instead of with total table size.
--
-- Semantics are unchanged: still max() over the same three timestamp sources
-- per employee, independent of curriculum. Verified equivalent against the
-- previous definition on live data — 359 rows each, EXCEPT in both directions
-- returned 0.
--
-- Everything below the `last_act` change is copied verbatim from the previous
-- definition.

CREATE OR REPLACE VIEW public.v_training_required_complete
WITH (security_invoker = true) AS
 WITH req_mod AS (
         SELECT m.id AS module_id,
            m.curriculum_id
           FROM training_modules m
             JOIN training_curricula c ON c.id = m.curriculum_id AND c.active = true
          WHERE m.status = 'published'::text AND m.is_required = true
        ), per_emp_mod AS (
         SELECT e_1.employee_id,
            rm.curriculum_id,
            rm.module_id,
            ( SELECT count(*) AS count
                   FROM training_lessons l
                  WHERE l.module_id = rm.module_id) AS lessons_total,
            ( SELECT count(*) AS count
                   FROM training_lessons l
                  WHERE l.module_id = rm.module_id AND l.type = 'acknowledgement'::text AND l.ack_requires_signature = true) AS acks_total,
            ( SELECT count(*) AS count
                   FROM training_exams x
                  WHERE x.module_id = rm.module_id) AS has_exam,
            ( SELECT count(*) AS count
                   FROM training_lessons l
                     JOIN training_lesson_progress lp ON lp.lesson_id = l.id AND lp.employee_id = e_1.employee_id AND lp.status = 'completed'::text
                  WHERE l.module_id = rm.module_id) AS lessons_done,
            ( SELECT count(*) AS count
                   FROM training_lessons l
                     JOIN training_acknowledgements ta ON ta.lesson_id = l.id AND ta.employee_id = e_1.employee_id
                  WHERE l.module_id = rm.module_id AND l.type = 'acknowledgement'::text AND l.ack_requires_signature = true) AS acks_done,
            ( SELECT
                        CASE
                            WHEN (EXISTS ( SELECT 1
                               FROM training_exams x
                                 JOIN training_exam_attempts att ON att.exam_id = x.id AND att.employee_id = e_1.employee_id AND att.passed = true
                              WHERE x.module_id = rm.module_id)) THEN 1
                            ELSE 0
                        END AS "case") AS exam_done
           FROM ( SELECT DISTINCT training_enrollments.employee_id,
                    training_enrollments.curriculum_id
                   FROM training_enrollments) e_1
             JOIN req_mod rm ON rm.curriculum_id = e_1.curriculum_id
        ), per_emp_mod_calc AS (
         SELECT per_emp_mod.employee_id,
            per_emp_mod.curriculum_id,
            per_emp_mod.module_id,
            per_emp_mod.lessons_total + per_emp_mod.acks_total + per_emp_mod.has_exam AS steps_total,
            per_emp_mod.lessons_done + per_emp_mod.acks_done + per_emp_mod.exam_done AS steps_done,
                CASE
                    WHEN (per_emp_mod.lessons_total + per_emp_mod.acks_total + per_emp_mod.has_exam) = 0 THEN 1
                    WHEN (per_emp_mod.lessons_done + per_emp_mod.acks_done + per_emp_mod.exam_done) = (per_emp_mod.lessons_total + per_emp_mod.acks_total + per_emp_mod.has_exam) THEN 1
                    ELSE 0
                END AS module_complete
           FROM per_emp_mod
        ), agg AS (
         SELECT per_emp_mod_calc.employee_id,
            per_emp_mod_calc.curriculum_id,
            count(*) AS required_modules_total,
            sum(per_emp_mod_calc.module_complete) AS required_modules_complete,
            sum(per_emp_mod_calc.steps_total) AS required_steps_total,
            sum(per_emp_mod_calc.steps_done) AS required_steps_done,
            bool_and(per_emp_mod_calc.module_complete = 1) AS required_complete
           FROM per_emp_mod_calc
          GROUP BY per_emp_mod_calc.employee_id, per_emp_mod_calc.curriculum_id
        )
 SELECT en.employee_id,
    en.curriculum_id,
    en.status AS enrollment_status,
    en.assigned_at,
    en.completed_at,
    e.detachment_id,
    COALESCE(a.required_modules_total, 0::bigint) AS required_modules_total,
    COALESCE(a.required_modules_complete, 0::bigint) AS required_modules_complete,
    COALESCE(a.required_steps_total, 0::numeric) AS required_steps_total,
    COALESCE(a.required_steps_done, 0::numeric) AS required_steps_done,
        CASE
            WHEN COALESCE(a.required_steps_total, 0::numeric) = 0::numeric THEN 100
            ELSE round(COALESCE(a.required_steps_done, 0::numeric) / a.required_steps_total * 100::numeric)::integer
        END AS overall_pct,
    COALESCE(a.required_complete, true) AS required_complete,
    la.last_activity_at
   FROM training_enrollments en
     JOIN employees e ON e.id = en.employee_id
     LEFT JOIN agg a ON a.employee_id = en.employee_id AND a.curriculum_id = en.curriculum_id
     LEFT JOIN LATERAL (
         SELECT max(u.ts) AS last_activity_at
           FROM ( SELECT lp.last_activity_at AS ts
                    FROM training_lesson_progress lp
                   WHERE lp.employee_id = en.employee_id
                 UNION ALL
                  SELECT ta.ack_at
                    FROM training_acknowledgements ta
                   WHERE ta.employee_id = en.employee_id
                 UNION ALL
                  SELECT COALESCE(att.submitted_at, att.started_at)
                    FROM training_exam_attempts att
                   WHERE att.employee_id = en.employee_id) u
     ) la ON true;

-- Re-assert grants: CREATE OR REPLACE keeps them, but new-table/view
-- migrations must be explicit after the 2026-10-30 Supabase GRANT default
-- change (CLAUDE.md). anon is deliberately NOT granted.
GRANT SELECT ON public.v_training_required_complete TO authenticated;
GRANT ALL ON public.v_training_required_complete TO service_role;
