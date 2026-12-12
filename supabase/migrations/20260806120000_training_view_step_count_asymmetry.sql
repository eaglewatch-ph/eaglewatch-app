-- Fix the step-count asymmetries in v_training_required_complete that can make a
-- FINISHED required module report as unfinished.
--
-- The view decides per-module completeness by comparing a "steps done" tally to a
-- "steps total" denominator. Three places counted the two sides differently, so
-- `steps_done` could OVERSHOOT `steps_total` — and because the predicate was
-- `steps_done = steps_total`, an overshoot reads as INCOMPLETE. A guard who did
-- MORE than required would be reported as having done less.
--
--   1. acks_done counted `count(*)` over training_acknowledgements, but that table
--      is UNIQUE (employee_id, lesson_id, content_version) — one row PER CONTENT
--      VERSION. `acks_total` counts ack LESSONS (one each). So a guard who
--      re-acknowledges a lesson after its content is updated gets 2 rows against a
--      denominator of 1, and every module holding that lesson silently flips back
--      to "incomplete" for them. → count(DISTINCT lesson_id).
--
--   2. has_exam was `count(*)` of a module's exams, but the done side
--      (`exam_done`) contributes at most 1 (it is a DISTINCT employee×module
--      existence check). A module with two exams therefore had a denominator of 2
--      it could never reach, so it would read incomplete for EVERYONE, forever.
--      → cap at 1, matching what the done side can express.
--
--   3. lessons_done counted `count(*)` over training_lesson_progress. That table
--      IS unique on (employee_id, lesson_id) so it cannot currently double-count,
--      but it is the only one of the three relying on an external constraint for
--      correctness. → count(DISTINCT lesson_id), so all three sides are
--      structurally safe rather than incidentally safe.
--
-- Belt-and-braces: the predicate also becomes `>=` rather than `=`. With the
-- three dedupes above an overshoot is impossible, so this changes no row today;
-- it means a FUTURE counting change degrades to "completes slightly early"
-- instead of "silently un-completes finished guards", which is the far less
-- damaging failure.
--
-- Blast radius today: ZERO rows change. Verified before writing this migration —
-- 0 duplicate (employee, lesson) acknowledgement pairs, 0 modules with 2+ exams,
-- and 509/509 (employee, curriculum) pairs already agreed with the pre-fix
-- arithmetic. This is a latent-bug fix, not a data correction: it stops the next
-- content-version bump (a routine LMS edit) from mass-un-completing guards.
--
-- Rebuilt from the LIVE definition (pg_get_viewdef), NOT from
-- 20260727010000_training_view_lateral_last_activity.sql — that file's CTE shape
-- no longer matches production, so later SQL was applied directly without a
-- migration file. Reconstructing from the stale file would have silently reverted
-- whatever that unrecorded change did. Only the three counts + the predicate
-- differ from live.
--
-- security_invoker is restated explicitly: this view is one of the Supabase lint
-- 0010 fixes, and losing it here would silently re-grant definer rights.
-- CREATE OR REPLACE VIEW preserves existing grants (authenticated/service_role;
-- deliberately no anon), so they are not re-issued.

CREATE OR REPLACE VIEW public.v_training_required_complete
WITH (security_invoker = true) AS
 WITH req_mod AS (
         SELECT m.id AS module_id,
            m.curriculum_id
           FROM training_modules m
             JOIN training_curricula c ON c.id = m.curriculum_id AND c.active = true
          WHERE m.status = 'published'::text AND m.is_required = true
        ), mod_totals AS (
         SELECT rm.module_id,
            rm.curriculum_id,
            COALESCE(l.lessons_total, 0::bigint) AS lessons_total,
            COALESCE(l.acks_total, 0::bigint) AS acks_total,
            COALESCE(x.has_exam, 0::bigint) AS has_exam
           FROM req_mod rm
             LEFT JOIN ( SELECT tl.module_id,
                    count(DISTINCT tl.id) AS lessons_total,
                    count(DISTINCT tl.id) FILTER (WHERE tl.type = 'acknowledgement'::text AND tl.ack_requires_signature = true) AS acks_total
                   FROM training_lessons tl
                  GROUP BY tl.module_id) l ON l.module_id = rm.module_id
             LEFT JOIN ( SELECT tx.module_id,
                    -- Cap at 1: the done side is an existence check, so a
                    -- 2-exam module must not raise the denominator to 2.
                    LEAST(count(*), 1::bigint) AS has_exam
                   FROM training_exams tx
                  GROUP BY tx.module_id) x ON x.module_id = rm.module_id
        ), lesson_done_agg AS (
         SELECT lp.employee_id,
            l.module_id,
            count(DISTINCT lp.lesson_id) AS lessons_done
           FROM training_lesson_progress lp
             JOIN training_lessons l ON l.id = lp.lesson_id
          WHERE lp.status = 'completed'::text
          GROUP BY lp.employee_id, l.module_id
        ), ack_done_agg AS (
         SELECT ta.employee_id,
            l.module_id,
            -- DISTINCT lesson_id: one ack row per content_version must still
            -- count as ONE satisfied step (see note 1 above).
            count(DISTINCT ta.lesson_id) AS acks_done
           FROM training_acknowledgements ta
             JOIN training_lessons l ON l.id = ta.lesson_id
          WHERE l.type = 'acknowledgement'::text AND l.ack_requires_signature = true
          GROUP BY ta.employee_id, l.module_id
        ), exam_done_agg AS (
         SELECT DISTINCT att.employee_id,
            x.module_id
           FROM training_exam_attempts att
             JOIN training_exams x ON x.id = att.exam_id
          WHERE att.passed = true
        ), per_emp_mod_calc AS (
         SELECT e_1.employee_id,
            mt.curriculum_id,
            mt.module_id,
            mt.lessons_total + mt.acks_total + mt.has_exam AS steps_total,
            COALESCE(ld.lessons_done, 0::bigint) + COALESCE(ad.acks_done, 0::bigint) +
                CASE
                    WHEN xd.employee_id IS NOT NULL THEN 1
                    ELSE 0
                END AS steps_done,
                CASE
                    WHEN (mt.lessons_total + mt.acks_total + mt.has_exam) = 0 THEN 1
                    WHEN (COALESCE(ld.lessons_done, 0::bigint) + COALESCE(ad.acks_done, 0::bigint) +
                    CASE
                        WHEN xd.employee_id IS NOT NULL THEN 1
                        ELSE 0
                    END) >= (mt.lessons_total + mt.acks_total + mt.has_exam) THEN 1
                    ELSE 0
                END AS module_complete
           FROM ( SELECT DISTINCT training_enrollments.employee_id,
                    training_enrollments.curriculum_id
                   FROM training_enrollments) e_1
             JOIN mod_totals mt ON mt.curriculum_id = e_1.curriculum_id
             LEFT JOIN lesson_done_agg ld ON ld.employee_id = e_1.employee_id AND ld.module_id = mt.module_id
             LEFT JOIN ack_done_agg ad ON ad.employee_id = e_1.employee_id AND ad.module_id = mt.module_id
             LEFT JOIN exam_done_agg xd ON xd.employee_id = e_1.employee_id AND xd.module_id = mt.module_id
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
            -- LEAST(…,100): with `>=` completeness, an overshoot must not render
            -- a progress bar above 100%.
            ELSE LEAST(round(COALESCE(a.required_steps_done, 0::numeric) / a.required_steps_total * 100::numeric), 100::numeric)::integer
        END AS overall_pct,
    COALESCE(a.required_complete, true) AS required_complete,
    la.last_activity_at
   FROM training_enrollments en
     JOIN employees e ON e.id = en.employee_id
     LEFT JOIN agg a ON a.employee_id = en.employee_id AND a.curriculum_id = en.curriculum_id
     LEFT JOIN LATERAL ( SELECT max(u.ts) AS last_activity_at
           FROM ( SELECT lp.last_activity_at AS ts
                   FROM training_lesson_progress lp
                  WHERE lp.employee_id = en.employee_id
                UNION ALL
                 SELECT ta.ack_at
                   FROM training_acknowledgements ta
                  WHERE ta.employee_id = en.employee_id
                UNION ALL
                 SELECT COALESCE(att.submitted_at, att.started_at) AS "coalesce"
                   FROM training_exam_attempts att
                  WHERE att.employee_id = en.employee_id) u) la ON true;
