-- v_training_required_complete: stop recomputing per-module constants and
-- per-employee progress counts once per (employee, module) pair.
--
-- WHY (Sentry EWIAPP-1N — 57014 statement timeout on
-- /dashboard/supervisors-portal/training):
--
-- The previous definition built `per_emp_mod` as a cross product of every
-- enrolled (employee, curriculum) against every required module, and then
-- attached EIGHT correlated scalar subqueries to each of those rows. Three of
-- the eight (`lessons_total`, `acks_total`, `has_exam`) depend only on the
-- module — there are ~12 modules and 386 enrollments, so those were being
-- recomputed 1,608 times to produce a dozen distinct answers.
--
-- That alone was survivable. What made it a timeout is that `agg` was a plain
-- (auto-inlined) CTE, so when the caller filters — which the training dashboard
-- does, by the supervisor's detachment list — the planner picked a Nested Loop
-- and re-ran the whole aggregate once per output row. Measured on prod against
-- the widest real supervisor scope ([name removed], 26 detachments, 62 output rows):
--
--   5,087 ms and 3,890,451 shared buffer hits, fully warm, for 62 rows.
--
-- `authenticated` carries statement_timeout=8s, and pg_stat_statements shows
-- this exact query shape peaking at 7,971 ms across its completed calls — the
-- ones that crossed 8s were killed and never recorded. Hence two bursts of
-- 57014 rather than constant failure.
--
-- PR #717 is not at fault and is not reverted here: it fixed the
-- `last_activity_at` aggregation (still LATERAL below, still cheap at ~1.1k
-- buffers). It simply addressed a different, smaller bottleneck.
--
-- THE FIX — precompute, don't correlate:
--   * `mod_totals` computes the per-module constants once per module.
--   * `lesson_done_agg` / `ack_done_agg` / `exam_done_agg` compute per-employee
--     progress in one grouped pass over each progress table, instead of a
--     correlated lookup per (employee, module).
-- `agg` stays a plain CTE deliberately. Marking it MATERIALIZED also cures the
-- 62x re-execution and is a one-line change, but it makes every caller pay for
-- the full aggregate regardless of filter — the single-employee lookup behind
-- the HR profile page went 1.9 ms -> 177 ms in testing, and that cost grows
-- with enrollment count. Removing the quadratic work instead leaves nothing
-- worth materializing and keeps EVERY access pattern faster:
--
--   pattern                       before            after
--   supervisor scope (26 dets)    5,762 ms / 3.91M  126 ms / 1,895 buf
--   single employee (HR profile)  1.2 ms  /   369   0.5 ms /    58 buf
--   admin unfiltered              193 ms  /  138k    32 ms / 7,578 buf
--   export, no ORDER BY           200 ms  /  138k    32 ms / 7,874 buf
--
-- STEP-COUNT SYMMETRY (folded in from PR #775, migration
-- 20260806120000_training_view_step_count_asymmetry.sql):
--
-- This file was originally written against the pre-#775 arithmetic, which
-- compared `steps_done = steps_total` with three counts that could OVERSHOOT the
-- denominator — an overshoot reads as INCOMPLETE, so a guard who did MORE than
-- required was reported as having done less. #775 fixed that on the live
-- database. Because this migration carries a full CREATE OR REPLACE of the same
-- view, leaving the old arithmetic here would silently REVERT #775 on any replay
-- or re-apply. The four corrections are therefore reproduced below verbatim:
--
--   * acks_done   -> count(DISTINCT ta.lesson_id) (training_acknowledgements is
--                    one row per content_version; acks_total counts LESSONS)
--   * has_exam    -> LEAST(count(*), 1) (the done side is an existence check)
--   * lessons_done-> count(DISTINCT lp.lesson_id) (structurally, not incidentally,
--                    safe — it no longer leans on an external unique constraint)
--   * predicate   -> `>=` rather than `=`, with LEAST(…, 100) on overall_pct so an
--                    overshoot can never render a bar above 100%
--
-- With those in place this file reproduces the live definition exactly, so it is
-- order-independent with respect to 20260806120000 — either can run last.
--
-- Semantics are unchanged — verified against the live view with a symmetric
-- EXCEPT ALL diff (0 rows differing in either direction, 388 rows each side)
-- and an information_schema column-name/type/position diff (also 0). In
-- particular the multiplicity of `acks_done` is preserved: an employee who
-- acknowledged two content versions of the same lesson still counts twice, as
-- the correlated join did.

-- `security_invoker = true` is restated deliberately. The live view carries it
-- (Supabase lint 0010, security_definer_view) and a bare CREATE OR REPLACE is
-- exactly the shape that quietly drops an option nobody re-checked. Grants are
-- preserved by REPLACE — the object is not dropped — and are asserted in the
-- verification query on the PR rather than re-GRANTed blindly here (`anon`
-- deliberately has no grant on this view).
CREATE OR REPLACE VIEW public.v_training_required_complete
WITH (security_invoker = true) AS
WITH req_mod AS (
  SELECT m.id AS module_id,
         m.curriculum_id
    FROM training_modules m
    JOIN training_curricula c ON c.id = m.curriculum_id AND c.active = true
   WHERE m.status = 'published'::text
     AND m.is_required = true
),
-- Per-module constants. Depend only on the module; the previous definition
-- recomputed each of these once per (employee, module) pair.
mod_totals AS (
  SELECT rm.module_id,
         rm.curriculum_id,
         COALESCE(l.lessons_total, 0::bigint) AS lessons_total,
         COALESCE(l.acks_total, 0::bigint)    AS acks_total,
         COALESCE(x.has_exam, 0::bigint)      AS has_exam
    FROM req_mod rm
    LEFT JOIN (
      SELECT tl.module_id,
             count(DISTINCT tl.id) AS lessons_total,
             count(DISTINCT tl.id) FILTER (
               WHERE tl.type = 'acknowledgement'::text AND tl.ack_requires_signature = true
             ) AS acks_total
        FROM training_lessons tl
       GROUP BY tl.module_id
    ) l ON l.module_id = rm.module_id
    LEFT JOIN (
      -- Cap at 1: the done side is an existence check, so a 2-exam module must
      -- not raise the denominator to 2 (see STEP-COUNT SYMMETRY note above).
      SELECT tx.module_id, LEAST(count(*), 1::bigint) AS has_exam
        FROM training_exams tx
       GROUP BY tx.module_id
    ) x ON x.module_id = rm.module_id
),
-- Per-employee progress, one grouped pass per progress table.
lesson_done_agg AS (
  SELECT lp.employee_id, l.module_id, count(DISTINCT lp.lesson_id) AS lessons_done
    FROM training_lesson_progress lp
    JOIN training_lessons l ON l.id = lp.lesson_id
   WHERE lp.status = 'completed'::text
   GROUP BY lp.employee_id, l.module_id
),
ack_done_agg AS (
  -- DISTINCT lesson_id: training_acknowledgements is UNIQUE on
  -- (employee_id, lesson_id, content_version), so a re-acknowledgement after a
  -- content bump must still count as ONE satisfied step.
  SELECT ta.employee_id, l.module_id, count(DISTINCT ta.lesson_id) AS acks_done
    FROM training_acknowledgements ta
    JOIN training_lessons l ON l.id = ta.lesson_id
   WHERE l.type = 'acknowledgement'::text
     AND l.ack_requires_signature = true
   GROUP BY ta.employee_id, l.module_id
),
exam_done_agg AS (
  SELECT DISTINCT att.employee_id, x.module_id
    FROM training_exam_attempts att
    JOIN training_exams x ON x.id = att.exam_id
   WHERE att.passed = true
),
per_emp_mod_calc AS (
  SELECT e.employee_id,
         mt.curriculum_id,
         mt.module_id,
         (mt.lessons_total + mt.acks_total + mt.has_exam) AS steps_total,
         (COALESCE(ld.lessons_done, 0::bigint)
          + COALESCE(ad.acks_done, 0::bigint)
          + CASE WHEN xd.employee_id IS NOT NULL THEN 1 ELSE 0 END) AS steps_done,
         CASE
           WHEN (mt.lessons_total + mt.acks_total + mt.has_exam) = 0 THEN 1
           WHEN (COALESCE(ld.lessons_done, 0::bigint)
                 + COALESCE(ad.acks_done, 0::bigint)
                 + CASE WHEN xd.employee_id IS NOT NULL THEN 1 ELSE 0 END)
                >= (mt.lessons_total + mt.acks_total + mt.has_exam) THEN 1
           ELSE 0
         END AS module_complete
    FROM (SELECT DISTINCT training_enrollments.employee_id,
                 training_enrollments.curriculum_id
            FROM training_enrollments) e
    JOIN mod_totals mt ON mt.curriculum_id = e.curriculum_id
    LEFT JOIN lesson_done_agg ld ON ld.employee_id = e.employee_id AND ld.module_id = mt.module_id
    LEFT JOIN ack_done_agg    ad ON ad.employee_id = e.employee_id AND ad.module_id = mt.module_id
    LEFT JOIN exam_done_agg   xd ON xd.employee_id = e.employee_id AND xd.module_id = mt.module_id
),
agg AS (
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
         -- LEAST(…,100): with `>=` completeness, an overshoot must not render a
         -- progress bar above 100%.
         ELSE LEAST(round(COALESCE(a.required_steps_done, 0::numeric) / a.required_steps_total * 100::numeric), 100::numeric)::integer
       END AS overall_pct,
       COALESCE(a.required_complete, true) AS required_complete,
       la.last_activity_at
  FROM training_enrollments en
  JOIN employees e ON e.id = en.employee_id
  LEFT JOIN agg a ON a.employee_id = en.employee_id AND a.curriculum_id = en.curriculum_id
  LEFT JOIN LATERAL (
    SELECT max(u.ts) AS last_activity_at
      FROM (
        SELECT lp.last_activity_at AS ts
          FROM training_lesson_progress lp
         WHERE lp.employee_id = en.employee_id
        UNION ALL
        SELECT ta.ack_at
          FROM training_acknowledgements ta
         WHERE ta.employee_id = en.employee_id
        UNION ALL
        SELECT COALESCE(att.submitted_at, att.started_at) AS "coalesce"
          FROM training_exam_attempts att
         WHERE att.employee_id = en.employee_id
      ) u
  ) la ON true;
