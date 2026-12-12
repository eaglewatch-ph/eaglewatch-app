-- 20260721160000_employees_view_experience_cols.sql
-- Append per-guard experience day-sums to the employees-list view so the new
-- Experience column can sort + band-facet SERVER-SIDE (list/page.tsx reads this
-- view). The aggregate CTEs mirror v_guard_experience_days (20260721150000)
-- EXACTLY — same interval-merge, terminal-aware fallback, and has_usable_start
-- rule — but are inlined here as LEFT JOINs keyed uniquely on employee_id so the
-- planner eliminates them when the query does not reference the experience
-- columns (the default list load).
--
-- Base shape (explicit column list + the `WHERE e.employee_type IS DISTINCT FROM
-- 'office'` containment filter) is carried FORWARD VERBATIM from the view's true
-- last definition, 20260710083517_admin_training_office_staff.sql (Admin Training
-- Access, PR #651) — NOT the older 20260610170100 (which used `SELECT e.*` and no
-- WHERE). Keeping the explicit list + the office filter is load-bearing: office /
-- office_staff records are hidden per-admin training identities that must stay out
-- of the HR masterlist, CSV export, bulk-action eligibility, and tier counts. A
-- `SELECT e.*` recreation would (a) leak those office rows into every consumer and
-- (b) re-expand to newer employees columns and shift positions.
--
-- DROP+CREATE (not CREATE OR REPLACE): the live view has a frozen explicit column
-- list; appending columns while re-asserting the exact leading list is cleanest
-- via drop+recreate, which also sidesteps the 42P16 "cannot change name of view
-- column" error. No DB object depends on this view (verified via pg_depend — app
-- code is the only consumer, all selecting explicit columns), so a clean
-- drop+recreate is safe and atomic (DDL is transactional). DROP is un-CASCADEd on
-- purpose: if a dependent ever appears, this should fail loudly. security_invoker
-- = true restores RLS-invoker semantics (advisor 0010).
DROP VIEW IF EXISTS public.v_employees_with_effective_detachment;
CREATE VIEW public.v_employees_with_effective_detachment
WITH (security_invoker = true) AS
WITH xparams AS (
  SELECT (now() AT TIME ZONE 'Asia/Manila')::date AS today
),
x_ew_ivals AS (
  SELECT ep.employee_id, ep.start_date AS s,
         CASE WHEN ep.exit_reason IS NULL THEN xp.today ELSE COALESCE(ep.end_date, xp.today) END AS e_end
  FROM public.employee_employment_episodes ep CROSS JOIN xparams xp
  WHERE ep.start_date IS NOT NULL
),
x_ew_ordered AS (
  SELECT employee_id, s, e_end,
         MAX(e_end) OVER (PARTITION BY employee_id ORDER BY s, e_end ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_max
  FROM x_ew_ivals
),
x_ew_grouped AS (
  SELECT employee_id, s, e_end,
         SUM(CASE WHEN prev_max IS NULL OR s > prev_max THEN 1 ELSE 0 END) OVER (PARTITION BY employee_id ORDER BY s, e_end) AS island
  FROM x_ew_ordered
),
x_ew_islands AS (
  SELECT employee_id, MIN(s) AS s, MAX(e_end) AS e_end FROM x_ew_grouped GROUP BY employee_id, island
),
x_ew_sum AS (
  SELECT employee_id, SUM(GREATEST(e_end - s, 0))::int AS ew_days FROM x_ew_islands GROUP BY employee_id
),
x_out_ivals AS (
  SELECT pe.employee_id, pe.start_date AS s, pe.end_date AS e_end
  FROM public.employee_prior_employment pe
  WHERE pe.start_date IS NOT NULL AND pe.end_date IS NOT NULL AND pe.end_date >= pe.start_date
),
x_out_ordered AS (
  SELECT employee_id, s, e_end,
         MAX(e_end) OVER (PARTITION BY employee_id ORDER BY s, e_end ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_max
  FROM x_out_ivals
),
x_out_grouped AS (
  SELECT employee_id, s, e_end,
         SUM(CASE WHEN prev_max IS NULL OR s > prev_max THEN 1 ELSE 0 END) OVER (PARTITION BY employee_id ORDER BY s, e_end) AS island
  FROM x_out_ordered
),
x_out_islands AS (
  SELECT employee_id, MIN(s) AS s, MAX(e_end) AS e_end FROM x_out_grouped GROUP BY employee_id, island
),
x_out_sum AS (
  SELECT employee_id, SUM(GREATEST(e_end - s, 0))::int AS out_days FROM x_out_islands GROUP BY employee_id
)
SELECT e.id, e.user_id, e.employee_type, e.guard_code, e.is_non_confirming,
    e.first_name, e.middle_name, e.last_name, e.suffix, e.full_name, e.gender,
    e.birth_date, e.height_feet, e.height_inches, e.civil_status, e.religion,
    e.educational_attainment, e.employment_type, e.photo_url, e.contact_number,
    e.street, e.barangay, e.city, e.province, e.postal_code, e.store_id,
    e.detachment_id, e."position", e.shift, e.gss_number, e.license_task_number,
    e.license_expiry_date, e.training_01b6_batch, e.training_01b6_win_batch,
    e.training_01b6_jgss_batch, e.training_bsoc_batch, e.training_cut_batch,
    e.date_changed_order, e.probation_order_date, e.interview_date,
    e.supervisor_training_date, e.rate, e.remarks, e.area, e.google_form_name,
    e.status, e.created_at, e.address_is_current, e.mode_of_transportation,
    e.travel_time, e.address_is_confirmed, e.build, e.personality, e.writing,
    e.temporary_residence, e.frequency_of_seeing_wife, e.father_name,
    e.father_occupation, e.mother_name, e.mother_occupation, e.sss_number,
    e.bir_tin, e.philhealth_prn, e.hdmf_id, e.atm_bank_name, e.atm_number,
    e.atm_card_number, e.start_date, e.end_date, e.net_worth, e.with_atm,
    e.latest_uniform_release, e.latest_vitamins_release, e.distance_from_home,
    e.pre_orientation_score, e.supervisor_appraisal_score, e.regularization_date,
    e.is_placeholder, e.email, e.person_group_id, e.emails, e.linked_user_ids,
    e.children_visit_frequency, e.spouse_visit_frequency,
    e.travel_time_to_detachment, e.travel_time_home, e.recruitment_benefit_used,
    e.language, e.skills, e.health, e.previous_guard_codes, e.awol_notice_sequence,
    e.address_street, e.address_barangay, e.address_city, e.address_postal_code,
    e.remarks_updated_at,
    COALESCE(e.detachment_id, lce.detachment_id) AS effective_detachment_id,
    COALESCE(dc.name, dl.name)                   AS effective_detachment_name,
    -- Experience columns (guard-only; NULL for non-guards). Fallback matches
    -- v_guard_experience_days: zero-episode guard with a start_date -> start->today
    -- (or ->end_date when terminal); else 0. Non-guards get NULL (no experience concept).
    CASE WHEN e.employee_type = 'guard' THEN COALESCE(
      xew.ew_days,
      CASE
        WHEN NOT EXISTS (SELECT 1 FROM public.employee_employment_episodes e2 WHERE e2.employee_id = e.id)
             AND e.start_date IS NOT NULL
        THEN GREATEST((CASE WHEN e.status IN ('dismissed','backout','resigned','awol_permanent','deceased')
                            THEN COALESCE(e.end_date, xp2.today) ELSE xp2.today END) - e.start_date, 0)
        ELSE 0
      END)::int
    END AS experience_ew_days,
    CASE WHEN e.employee_type = 'guard' THEN COALESCE(xout.out_days, 0)::int END AS experience_outside_days,
    CASE WHEN e.employee_type = 'guard' THEN
      (EXISTS (SELECT 1 FROM public.employee_employment_episodes e3 WHERE e3.employee_id = e.id AND e3.start_date IS NOT NULL)
       OR e.start_date IS NOT NULL)
    END AS experience_has_usable_start
FROM public.employees e
CROSS JOIN xparams xp2
LEFT JOIN public.detachments dc ON dc.id = e.detachment_id
LEFT JOIN LATERAL (
  SELECT ep.detachment_id
  FROM public.employee_employment_episodes ep
  WHERE ep.employee_id = e.id AND ep.exit_reason IS NOT NULL AND ep.detachment_id IS NOT NULL
  ORDER BY ep.end_date DESC NULLS LAST, ep.start_date DESC NULLS LAST, ep.created_at DESC
  LIMIT 1
) lce ON e.detachment_id IS NULL
LEFT JOIN public.detachments dl ON dl.id = lce.detachment_id
LEFT JOIN x_ew_sum  xew  ON xew.employee_id  = e.id
LEFT JOIN x_out_sum xout ON xout.employee_id = e.id
WHERE e.employee_type IS DISTINCT FROM 'office';

REVOKE ALL ON public.v_employees_with_effective_detachment FROM anon;
GRANT SELECT ON public.v_employees_with_effective_detachment TO authenticated;
GRANT ALL    ON public.v_employees_with_effective_detachment TO service_role;
