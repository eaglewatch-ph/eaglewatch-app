-- licence_posting_gap (every admin dashboard load) took ~5 s on prod: licence_posting_report called licence_posting_verdict per employee, and the
-- verdict called licence_renewal_pending (LANGUAGE sql, SET search_path = '', so never inlined) once per in-scope row, ~10k calls each with a
-- GUC save / restore and a five-table CTE. Here the pending-renewal set is built ONCE and left-joined, so the verdict is a CASE over the employee row.
-- Same rule as licence_renewal_pending (kept unchanged for its other callers): a security_license submission counts when its anchor (the earliest
-- created_at of this person's security_license submissions with the same old_expiry, NULLs equal each other) is within 14 PHT days of the day AND it is
-- 'pending' or is the record's pending_renewal_id marker. The verdict order is the one in licence_posting_verdict: out of scope / placeholder -> valid,
-- pending -> pending_renewal, no date -> missing, past date -> expired, else valid. Signature, result columns, SECURITY DEFINER, SET search_path and
-- grants are unchanged (CREATE OR REPLACE keeps the ACL; licence_posting_gap is untouched and still calls this).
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
           WHEN e.status = 'borrowed' THEN coalesce(l.applied_status = e.status AND l.applied_detachment_id IS NOT DISTINCT FROM e.detachment_id AND l.prior_status = 'on_duty' AND l.prior_detachment_id IS NOT NULL, false)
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
