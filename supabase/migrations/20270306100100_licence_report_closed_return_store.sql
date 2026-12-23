-- #341: licence_posting_report no longer lists a drifted borrowed guard as missing provenance when the loan's return store has since closed.
--
-- BEFORE (20270304100100): a borrowed guard whose loan return store (guard_movement_reports.prior_detachment_id) differed from the ledger's prior store was reported without provenance whenever licence_is_posting(borrowed store ->
-- on_duty at the return store) was true. When that return store has CLOSED, the return cannot finish there: gm_return_borrowed (20270125100100) asks gm_closed_store_conflict(status, store, 'on_duty', return store) and can only finish as a
-- closed-store unassign with v_dest = NULL, which licence_grant_reversal_core treats as no posting (no proof), and cron_return_due_borrowed (20261227100100) takes it as not_moved. The report still listed the guard on Anomalies,
-- against 20270304100100's own rule that a return to no store is never missing provenance.
-- NOW: a loan whose return store is a terminated detachment is not counted as missing provenance: the lm subquery gains AND NOT EXISTS (SELECT 1 FROM public.detachments rd WHERE rd.id = lm.prior_detachment_id AND rd.status = 'terminated').
-- This is the rule of gm_closed_store_conflict(status, store, 'on_duty', return store), read inline so the whole report sees the detachments of ONE statement snapshot (that helper is VOLATILE plpgsql: called per guard from this
-- STABLE report it would read the store on a fresh snapshot each time, and it takes a FOR SHARE lock by default). It must be kept in step with the helper. Equivalent here because the new status is 'on_duty' (never permanently out),
-- the current status is 'borrowed' (never permanently out), a NULL or unknown return store is no conflict (no terminated row, and licence_is_posting is false for a NULL store), and a return store equal to the current store is no
-- conflict in the helper and no posting in licence_is_posting. The function is SECURITY DEFINER, so it reads detachments as its owner exactly as the helper did inside it. A return store that is still open is judged exactly as before.
-- Nothing else in the body changes.
-- Restated from the live body (md5 of prosrc equal to the 20270304100100 text before this file was written; no later migration redefines the function): signature, result columns, LANGUAGE sql STABLE SECURITY DEFINER,
-- SET search_path = public, pg_temp, and the grants (service_role only; CREATE OR REPLACE keeps the ACL, restated below).
-- BACKOUT: restate the 20270304100100 body of public.licence_posting_report(date).
-- EXPECTED EFFECT (read-only check after apply): pg_get_functiondef('public.licence_posting_report(date)'::regprocedure) contains 'rd.status = ''terminated'''; has_function_privilege('service_role', 'public.licence_posting_report(date)', 'EXECUTE')
-- is true and the same for authenticated / anon is false; and no row of licence_posting_report(NULL) is a borrowed guard with has_provenance = false whose live ledger row (licence_applied_ops, superseded_at IS NULL) has applied_status =
-- the guard's status, applied_detachment_id = the guard's store, prior_status = 'on_duty', a non-NULL prior_detachment_id and movement_id = a loan of this guard (guard_movement_reports, still 'borrowed') whose return store
-- (prior_detachment_id) is a terminated detachment other than the guard's current store. A guard with no live ledger row, a non-matching row, or a NULL ledger prior store correctly keeps has_provenance = false; a request-keyed row (movement_id NULL) is judged on the ledger conditions alone, as before.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.licence_posting_report(p_today date DEFAULT NULL)
RETURNS TABLE (employee_id uuid, guard_code text, full_name text, employee_type text, status text, detachment_id uuid,
               licence_state text, licence_expiry_date date, posted boolean, has_provenance boolean, stuck_day_off boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  WITH t AS (SELECT coalesce(p_today, public.licence_posting_today()) AS d),
  sub AS (
    SELECT s.id, s.employee_id, s.status,
           min(s.created_at) OVER (PARTITION BY s.employee_id, s.old_expiry) AS anchor_at
      FROM public.doc201_renewal_submissions s
      JOIN public.document_types sdt ON sdt.id = s.document_type_id
     WHERE sdt.key = 'security_license'),
  pend AS (
    SELECT DISTINCT c.employee_id
      FROM sub c CROSS JOIN t
     WHERE (c.anchor_at AT TIME ZONE 'Asia/Manila')::date >= t.d - 14
       AND (c.status = 'pending'
            OR EXISTS (SELECT 1
                         FROM public.employee_document_records pr
                         JOIN public.document_types pdt ON pdt.id = pr.document_type_id
                        WHERE pr.employee_id = c.employee_id AND pdt.key = 'security_license' AND pr.pending_renewal_id = c.id)))
  SELECT e.id, e.guard_code, e.full_name, e.employee_type, e.status, e.detachment_id, s.v, e.license_expiry_date,
         e.status IN ('on_duty', 'borrowed', 'issued_assignment_order'),
         CASE
           WHEN e.status IN ('on_duty', 'issued_assignment_order') THEN true
           WHEN e.status = 'borrowed' THEN coalesce(l.applied_status = e.status AND l.applied_detachment_id IS NOT DISTINCT FROM e.detachment_id AND l.prior_status = 'on_duty' AND l.prior_detachment_id IS NOT NULL
                  -- #303: the return writes the loan's own return store (guard_movement_reports.prior_detachment_id), and the reversal proof (licence_grant_reversal_core) needs the ledger's prior store to be that same store;
                  -- only when that return is a posting (a same-store or no-store return needs no proof), and a loan the nightly return stamped returned_at after the refusal still counts (the guard stayed borrowed)
                  AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports lm
                                   WHERE lm.id = l.movement_id AND lm.guard_id = e.id AND lm.movement_type = 'on_duty_borrowed' AND lm.review_status = 'borrowed'
                                     AND lm.prior_detachment_id IS DISTINCT FROM l.prior_detachment_id
                                     AND public.licence_is_posting(e.status, e.detachment_id, 'on_duty', lm.prior_detachment_id, false)
                                     -- #341: a return store that has since closed can only be finished as a closed-store unassign (store NULL), which is no posting; the nightly return takes it as not_moved.
                                     -- This is gm_closed_store_conflict's rule read inline (one statement snapshot, no per-guard volatile call): keep it in step with that helper
                                     AND NOT EXISTS (SELECT 1 FROM public.detachments rd WHERE rd.id = lm.prior_detachment_id AND rd.status = 'terminated')), false)
           ELSE coalesce(l.applied_status = e.status AND l.applied_detachment_id IS NOT DISTINCT FROM e.detachment_id AND l.prior_status = 'on_duty' AND l.prior_detachment_id IS NOT DISTINCT FROM e.detachment_id, false)
         END,
         coalesce((e.status = 'swap_day_off' AND EXISTS (SELECT 1 FROM public.guard_requests gr WHERE gr.subject_guard_id = e.id AND gr.request_type = 'swap_day_off' AND gr.status = 'approved' AND gr.start_date < t.d - 4))
                  OR (e.status = 'consecutive_day_off' AND EXISTS (SELECT 1 FROM public.guard_requests gr WHERE gr.subject_guard_id = e.id AND gr.request_type = 'consecutive_day_off' AND gr.status = 'approved' AND gr.start_date < t.d - 5)), false)
    FROM public.employees e
    CROSS JOIN t
    LEFT JOIN pend p ON p.employee_id = e.id
    CROSS JOIN LATERAL (SELECT CASE
        WHEN e.employee_type IS NULL OR e.employee_type NOT IN ('guard', 'supervisor', 'sa') OR coalesce(e.is_placeholder, false) THEN 'valid'
        WHEN p.employee_id IS NOT NULL THEN 'pending_renewal'
        WHEN e.license_expiry_date IS NULL THEN 'missing'
        WHEN e.license_expiry_date < t.d THEN 'expired'
        ELSE 'valid'
      END AS v) s
    LEFT JOIN public.licence_applied_ops l ON l.employee_id = e.id AND l.superseded_at IS NULL
   WHERE s.v IN ('expired', 'missing') AND NOT public.is_permanent_out_status(e.status)
$$;

-- ACL restated exactly as 20270304100100 left it (service_role only; the admin dashboard reaches it through licence_posting_gap).
REVOKE ALL ON FUNCTION public.licence_posting_report(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.licence_posting_report(date) TO service_role;
