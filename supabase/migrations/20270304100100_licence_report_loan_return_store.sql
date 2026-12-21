-- #303: licence_posting_report no longer counts a borrowed guard as having provenance when the loan will not return to the store the licence ledger proves.
--
-- BEFORE (20270127110000): a borrowed guard had provenance whenever its live ledger row was a loan (applied borrowed at the guard's store, prior on_duty) with some prior store. Since #275 (20270303100000) an undone transfer moves
-- the kept loan's return store (guard_movement_reports.prior_detachment_id) to the request's home store while the ledger row keeps its older prior store (a deliberate movement / ledger split). gm_return_borrowed then asks
-- licence_grant_reversal for the loan's return store, and the reversal proof (licence_grant_reversal_core) only passes when the ledger's prior store IS NOT DISTINCT FROM that store, so with an expired licence in enforce the
-- return is refused licence_unprovable while this report still said provable, and licence_posting_gap left the guard off the Anomalies card.
-- NOW: for a borrowed guard whose live ledger row belongs to a loan of this guard (l.movement_id = the loan, still 'borrowed'), the loan's return store must equal the ledger's prior store (IS NOT DISTINCT FROM, the comparison
-- the core makes), but only when the return would be a posting under licence_is_posting(borrowed store -> on_duty at the return store): a return to the store the guard is already at, or to no store, is no posting, needs
-- no proof and is never counted as missing provenance. The loan's returned_at is NOT filtered: in enforce mode cron_return_due_borrowed takes the refusal (EWL01) as 'not_moved', stamps returned_at and leaves the guard
-- borrowed with the same live ledger row, so the mismatch must keep showing after the automatic return gave up. A ledger row that does not point at a loan of this guard (a request-keyed row) is judged as before.
-- Restated from the live body (md5 of prosrc equal to the 20270127110000 text before this file was written): signature, result columns, LANGUAGE sql STABLE SECURITY DEFINER, SET search_path = public, pg_temp, and the grants
-- (service_role only; CREATE OR REPLACE keeps the ACL, restated below as 20270127110000 did).
-- BACKOUT: restate the 20270127110000 body of public.licence_posting_report(date).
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
                                     AND public.licence_is_posting(e.status, e.detachment_id, 'on_duty', lm.prior_detachment_id, false)), false)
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

-- ACL restated exactly as 20261227100000 left it (service_role only; the admin dashboard reaches it through licence_posting_gap).
REVOKE ALL ON FUNCTION public.licence_posting_report(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.licence_posting_report(date) TO service_role;
